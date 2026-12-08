mod host;
mod private;
mod pty;
mod shard;

use crate::wire::{self, Decoder};
use base64::{Engine, engine::general_purpose::STANDARD};
use host::{Claim, Control, Host, Launch, Model, Prepared, Report};
pub use host::{PI_VALUE_FLAGS, pi_command};
use pty::{Pty, Size};
use serde_json::{Value, json};
use shard::{Remote, Shard};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::{self, Read, Write},
    os::{
        fd::{AsFd, AsRawFd, RawFd},
        unix::{fs::MetadataExt, net::UnixStream},
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{Receiver, TryRecvError},
    },
    time::{Duration, Instant},
};

const MAX_CLIENTS: usize = 128;
const MAX_SESSIONS: usize = 256;
/// Each session and client holds a few descriptors; the default soft limit (256 on macOS) is too low for the caps.
const OPEN_FILES: libc::rlim_t = 4096;
const INPUT_LIMIT: usize = 512 * 1024;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const REDRAW_LIMIT: usize = 512 * 1024;
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a session gets to quit gracefully before lightd kills it.
pub const QUIT_TIMEOUT: Duration = Duration::from_secs(5);
const IO_CHUNK: usize = 16 * 1024;
/// How long a broker that has had a session lingers with no sessions and no clients before it exits.
const IDLE_EXIT: Duration = Duration::from_secs(3);
static STOP_REQUESTS: AtomicUsize = AtomicUsize::new(0);

type ClientId = u64;
type SessionId = u64;
type ShardId = u64;

#[derive(Clone, Copy, PartialEq)]
struct Writer {
    client: ClientId,
    epoch: u64,
}

struct Packet {
    wire: Vec<u8>,
    sent: usize,
    epoch: Option<u64>,
}

struct Client {
    stream: UnixStream,
    decoder: Decoder,
    hello: bool,
    deadline: Option<Instant>,
    out: VecDeque<Packet>,
    queued: usize,
    attachment: Option<(SessionId, u64)>,
    pending_attach: bool,
    closing: bool,
    /// When the client last drained queued output (or the queue last became non-empty).
    progress: Instant,
}

impl Client {
    fn new(stream: UnixStream) -> Self {
        Self {
            stream,
            decoder: Decoder::default(),
            hello: false,
            deadline: Some(Instant::now() + FRAME_TIMEOUT),
            out: VecDeque::new(),
            queued: 0,
            attachment: None,
            pending_attach: false,
            closing: false,
            progress: Instant::now(),
        }
    }

    fn send(&mut self, value: Value, epoch: Option<u64>) -> bool {
        let Ok(wire) = wire::encode(&value) else {
            self.closing = true;
            return false;
        };
        if self.closing || self.queued + wire.len() > OUTPUT_LIMIT {
            self.closing = true;
            return false;
        }
        if self.out.is_empty() {
            self.progress = Instant::now();
        }
        self.queued += wire.len();
        self.out.push_back(Packet { wire, sent: 0, epoch });
        true
    }

    /// A writer that is behind but still reading: stop reading its host so output waits upstream, the way a
    /// PTY blocks its writer. One stalled past FRAME_TIMEOUT is no longer waited for and overflows as before.
    fn backlogged(&self) -> bool {
        self.queued > OUTPUT_LIMIT / 2 && self.progress.elapsed() < FRAME_TIMEOUT
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut budget = IO_CHUNK * 4;
        while let Some(packet) = self.out.front_mut() {
            let remaining = &packet.wire[packet.sent..];
            if budget == 0 {
                break;
            }
            match self.stream.write(&remaining[..remaining.len().min(budget)]) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(written) => {
                    self.progress = Instant::now();
                    packet.sent += written;
                    budget -= written;
                    if packet.sent == packet.wire.len() {
                        self.queued -= packet.wire.len();
                        self.out.pop_front();
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn discard_epoch(&mut self, epoch: u64) {
        self.out.retain(|packet| {
            if packet.epoch == Some(epoch) && packet.sent == 0 {
                self.queued -= packet.wire.len();
                false
            } else {
                true
            }
        });
    }
}

enum Action {
    Attach {
        size: Size,
        redraw: Vec<Vec<u8>>,
        bytes: usize,
        overflow: bool,
    },
    Control,
    Quit,
}

struct Work {
    client: Option<ClientId>,
    action: Action,
    result: Receiver<io::Result<Report>>,
}

struct Quit {
    client: Option<ClientId>,
    deadline: Instant,
    requested: bool,
    forced: bool,
}

/// Where a session's Pi runs: its own host process on a PTY, or a worker in a shard. A session waits
/// in Starting, keeping its input, until its shard listens and then until the shard answers its spawn.
enum Term {
    Pty {
        pty: Pty,
        control: PathBuf,
        /// What the host reports on its `events` stream.
        events: host::Events,
    },
    Shard {
        shard: ShardId,
        pid: u32,
        remote: Remote,
    },
    Starting {
        shard: ShardId,
        pid: u32,
        argv: Vec<String>,
        /// The spawn in flight and the size it carries; dropping it kills the session in the shard.
        spawning: Option<(Receiver<io::Result<Remote>>, Size)>,
    },
}

impl Term {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        match self {
            Term::Pty { pty, .. } => pty.master.write(bytes),
            Term::Shard { remote, .. } => remote.stream.write(bytes),
            Term::Starting { .. } => Err(io::ErrorKind::WouldBlock.into()),
        }
    }
}

struct Session {
    id: String,
    /// Per-daemon, starting at 1 and never reused while lightd runs.
    number: u64,
    /// Pi's `--name` from the launch arguments.
    name: Option<String>,
    started: Instant,
    launch: Prepared,
    control: Control,
    term: Term,
    writer: Option<Writer>,
    input: VecDeque<u8>,
    report: Report,
    work: Option<Work>,
    quit: Option<Quit>,
    pty_closed: bool,
    /// The session files Pi has open, as its host claimed them: one, or two while it switches.
    files: Vec<PathBuf>,
    /// The grant of the client that asked to hear the start, until Pi first draws; another attachment (or a
    /// regrant) never hears of it.
    progress: Option<u64>,
}

impl Session {
    fn info(&self, op: &str) -> Value {
        let mut value = json!({"op":op,"id":self.id,"number":self.number,"name":self.name,
            "cwd":self.launch.cwd,"age":self.started.elapsed().as_secs(),"attached":self.writer.is_some(),
            "renderer":self.report.renderer,"activity":self.report.activity,"hostPid":self.pid()});
        if let Some(reason) = &self.report.reason {
            value["reason"] = json!(reason);
        }
        if let Some(blocked) = &self.report.blocked {
            value["blocked"] = blocked.clone();
        }
        value
    }

    fn start(&mut self, client: Option<ClientId>, action: Action, op: &'static str) -> io::Result<()> {
        if self.work.is_some() || self.starting() {
            return Err(io::Error::other(wire::BUSY));
        }
        self.work = Some(Work {
            client,
            action,
            result: self.control.request(op)?,
        });
        Ok(())
    }

    fn starting(&self) -> bool {
        matches!(self.term, Term::Starting { .. })
    }

    /// Quit the session through Pi, as `/quit` does, unless it is already closing.
    fn end(&mut self) {
        self.quit.get_or_insert(Quit {
            client: None,
            deadline: Instant::now() + QUIT_TIMEOUT,
            requested: false,
            forced: false,
        });
    }

    fn pid(&self) -> u32 {
        match &self.term {
            Term::Pty { pty, .. } => pty.pid(),
            Term::Shard { pid, .. } | Term::Starting { pid, .. } => *pid,
        }
    }

    fn fd(&self) -> RawFd {
        match &self.term {
            Term::Pty { pty, .. } => pty.master.as_raw_fd(),
            Term::Shard { remote, .. } => remote.stream.as_raw_fd(),
            // poll(2) skips negative descriptors.
            Term::Starting { .. } => -1,
        }
    }

    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match &mut self.term {
            Term::Pty { pty, .. } => pty.master.read(buffer),
            Term::Shard { remote, .. } => remote.stream.read(buffer),
            Term::Starting { .. } => Err(io::ErrorKind::WouldBlock.into()),
        }
    }

    fn resize(&mut self, size: Size) -> io::Result<()> {
        self.launch.size = size;
        match &self.term {
            Term::Pty { pty, .. } => pty.resize(size),
            Term::Shard { .. } => {
                self.control
                    .notify(json!({"op":"resize","columns":size.cols,"rows":size.rows}));
                Ok(())
            }
            // The spawn carries the size.
            Term::Starting { .. } => Ok(()),
        }
    }

    fn exit_code(&mut self) -> io::Result<Option<i32>> {
        match &mut self.term {
            Term::Pty { pty, .. } => pty.exit_code(),
            // The host ends the terminal connection at exit; finish only once its last bytes are read.
            Term::Shard { remote, .. } => Ok(remote.exit_code().filter(|_| self.pty_closed)),
            Term::Starting { .. } => Ok(None),
        }
    }

    fn force(&mut self) {
        match &mut self.term {
            Term::Pty { pty, .. } => pty.force(),
            Term::Shard { .. } => self.control.notify(json!({"op":"kill"})),
            Term::Starting { .. } => {}
        }
    }

    fn claims(&mut self) -> Vec<Claim> {
        match &mut self.term {
            Term::Pty { events, .. } => events.claims.try_iter().collect(),
            Term::Shard { remote, .. } => remote.claims(),
            Term::Starting { .. } => Vec::new(),
        }
    }

    fn shard(&self) -> Option<ShardId> {
        match self.term {
            Term::Shard { shard, .. } | Term::Starting { shard, .. } => Some(shard),
            Term::Pty { .. } => None,
        }
    }
}

struct Broker {
    // Drop sessions before removing their runtime directory and releasing the socket lock.
    sessions: BTreeMap<SessionId, Session>,
    shards: BTreeMap<ShardId, Shard>,
    clients: BTreeMap<ClientId, Client>,
    host: Host,
    runtime: private::Workspace,
    socket: private::Socket,
    serial: u64,
    numbers: u64,
    stopping: bool,
    // Set by the first create, so a hand-started lightd waits for its first session.
    used: bool,
    idle_since: Option<Instant>,
}

impl Drop for Broker {
    /// However lightd ends (an error or a panic, as well as a stop), hosts still running sessions end them
    /// through Pi before any is killed: Pi's `!` commands have process groups of their own.
    fn drop(&mut self) {
        let busy: Vec<ShardId> = self
            .shards
            .keys()
            .copied()
            .filter(|&shard| self.load(shard) > 0)
            .collect();
        let mut busy: Vec<Shard> = busy.iter().filter_map(|shard| self.shards.remove(shard)).collect();
        for shard in &mut busy {
            shard.hang_up();
        }
        let mut ptys: Vec<&mut Pty> = self
            .sessions
            .values_mut()
            .filter_map(|session| match &mut session.term {
                Term::Pty { pty, .. } => Some(pty),
                _ => None,
            })
            .collect();
        for pty in &mut ptys {
            pty.hang_up();
        }
        let deadline = Instant::now() + shard::SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline
            && (busy.iter_mut().any(|shard| shard.exited().is_none())
                || ptys.iter_mut().any(|pty| matches!(pty.exit_code(), Ok(None))))
        {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

extern "C" fn stop(_: libc::c_int) {
    STOP_REQUESTS.fetch_add(1, Ordering::Relaxed);
}

pub fn run() -> io::Result<()> {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        if unsafe { libc::signal(signal, stop as *const () as libc::sighandler_t) } == libc::SIG_ERR {
            return Err(io::Error::last_os_error());
        }
    }
    let path = crate::socket_path()?;
    // Configuration errors come before the socket appears, so a `light` starting lightd sees it exit.
    let host = Host::resolve()?;
    let socket = private::Socket::bind(&path)?;
    restart_log(&path.with_file_name("lightd.log"));
    // Tests that run lightd out of descriptors on purpose set this so the raise doesn't undo their limit.
    if std::env::var_os("LIGHT_KEEP_OPEN_FILE_LIMIT").is_none()
        && let Err(error) = raise_open_files()
    {
        eprintln!("lightd: could not raise the open file limit: {error}");
    }
    let runtime = private::Workspace::create(socket.parent())?;
    let mut broker = Broker {
        sessions: BTreeMap::new(),
        shards: BTreeMap::new(),
        clients: BTreeMap::new(),
        host,
        runtime,
        socket,
        serial: 0,
        numbers: 0,
        stopping: false,
        used: false,
        idle_since: None,
    };
    if broker.host.model == Model::Shared {
        broker.start_spare();
    }
    broker.event_loop()
}

/// Raises the soft open-file limit toward `OPEN_FILES`, as far as the hard limit allows.
fn raise_open_files() -> io::Result<()> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let wanted = OPEN_FILES.min(limit.rlim_max);
    if limit.rlim_cur < wanted {
        limit.rlim_cur = wanted;
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Empties the log `light` sends lightd's stderr to, once this lightd owns the socket: every starter
/// appends, so one that loses a race to start cannot wipe the winner's lines.
fn restart_log(log: &Path) {
    let Ok(stderr) = io::stderr().as_fd().try_clone_to_owned().map(fs::File::from) else {
        return;
    };
    if let (Ok(ours), Ok(log)) = (stderr.metadata(), fs::metadata(log))
        && (ours.dev(), ours.ino()) == (log.dev(), log.ino())
    {
        let _ = stderr.set_len(0);
    }
}

#[derive(Clone, Copy)]
enum Source {
    Listener,
    Client(ClientId),
    Pty(SessionId),
}

impl Broker {
    fn next_id(&mut self) -> u64 {
        self.serial = self.serial.checked_add(1).expect("light id space exhausted");
        self.serial
    }

    fn event_loop(&mut self) -> io::Result<()> {
        loop {
            let stops = STOP_REQUESTS.load(Ordering::Relaxed);
            if stops != 0 && !self.stopping {
                self.stopping = true;
                for session in self.sessions.values_mut() {
                    session.end();
                }
            }
            if self.stopping && self.sessions.is_empty() {
                for client in self.clients.values_mut() {
                    let _ = client.flush();
                }
                return Ok(());
            }
            if self.idle()? {
                return Ok(());
            }
            let mut poll = Vec::new();
            let mut sources = Vec::new();
            let mut watch = |source, fd, events| {
                poll.push(libc::pollfd { fd, events, revents: 0 });
                sources.push(source);
            };
            if !self.stopping {
                watch(Source::Listener, self.socket.listener.as_raw_fd(), libc::POLLIN);
            }
            for (&id, client) in &self.clients {
                let mut events = libc::POLLIN;
                if !client.out.is_empty() {
                    events |= libc::POLLOUT;
                }
                watch(Source::Client(id), client.stream.as_raw_fd(), events);
            }
            for (&id, session) in &self.sessions {
                if session.pty_closed {
                    continue;
                }
                let backlogged = session
                    .writer
                    .and_then(|writer| self.clients.get(&writer.client))
                    .is_some_and(Client::backlogged);
                let mut events = if backlogged { 0 } else { libc::POLLIN };
                // Input typed into a napped host waits for the wake it triggered.
                if !session.input.is_empty() && session.report.renderer != "napped" {
                    events |= libc::POLLOUT;
                }
                watch(Source::Pty(id), session.fd(), events);
            }
            let n = unsafe { libc::poll(poll.as_mut_ptr(), poll.len() as libc::nfds_t, 20) };
            if n < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            // Before the output read below, which ends the start these report.
            self.forward_progress();
            for (source, fd) in sources.into_iter().zip(poll) {
                if fd.revents == 0 {
                    continue;
                }
                match source {
                    Source::Listener => self.accept()?,
                    Source::Client(id) => {
                        if fd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                            self.read_client(id);
                        }
                        if fd.revents & libc::POLLOUT != 0
                            && let Some(client) = self.clients.get_mut(&id)
                            && !client.closing
                            && client.flush().is_err()
                        {
                            client.closing = true;
                        }
                    }
                    Source::Pty(id) => self.pty_event(id, fd.revents),
                }
            }
            self.reap_clients();
            self.supervise(stops > 1);
        }
    }

    /// Whether the broker has sat unused for `IDLE_EXIT`; exiting also stops the spare shard.
    fn idle(&mut self) -> io::Result<bool> {
        if !self.used || !self.sessions.is_empty() || !self.clients.is_empty() {
            self.idle_since = None;
            return Ok(false);
        }
        let since = *self.idle_since.get_or_insert_with(Instant::now);
        if since.elapsed() < IDLE_EXIT {
            return Ok(false);
        }
        // A client that connected just now keeps the broker alive.
        self.accept()?;
        Ok(self.clients.is_empty())
    }

    fn accept(&mut self) -> io::Result<()> {
        for _ in 0..16 {
            match self.socket.listener.accept() {
                Ok((stream, _)) => {
                    if self.clients.len() < MAX_CLIENTS && private::own_peer(&stream) {
                        stream.set_nonblocking(true)?;
                        let id = self.next_id();
                        self.clients.insert(id, Client::new(stream));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error)
                    if error.kind() == io::ErrorKind::Interrupted
                        || error.kind() == io::ErrorKind::ConnectionAborted =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn read_client(&mut self, id: ClientId) {
        let mut buffer = [0; IO_CHUNK];
        let client = self.clients.get_mut(&id).unwrap();
        if client.closing {
            return;
        }
        let count = match client.stream.read(&mut buffer) {
            Ok(0) => {
                client.closing = true;
                return;
            }
            Ok(count) => count,
            Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => return,
            Err(_) => {
                client.closing = true;
                return;
            }
        };
        let mut bytes = &buffer[..count];
        while !bytes.is_empty() {
            let client = self.clients.get_mut(&id).unwrap();
            if client.closing {
                return;
            }
            match client.decoder.read(&mut bytes) {
                Ok(Some(frame)) => {
                    client.deadline = None;
                    self.handle(id, frame);
                }
                Ok(None) => {
                    if client.decoder.partial() {
                        client.deadline.get_or_insert(Instant::now() + FRAME_TIMEOUT);
                    }
                }
                Err(_) => {
                    client.send(json!({"op":"error","message":"invalid light frame"}), None);
                    let _ = client.flush();
                    client.closing = true;
                    return;
                }
            }
        }
    }

    fn reap_clients(&mut self) {
        let now = Instant::now();
        let dead: Vec<_> = self
            .clients
            .iter()
            .filter_map(|(&id, c)| (c.closing || c.deadline.is_some_and(|deadline| deadline <= now)).then_some(id))
            .collect();
        for id in dead {
            let client = self.clients.remove(&id).unwrap();
            // A session lives as long as its terminal: losing the client ends it.
            if let Some((slot, _)) = client.attachment {
                self.release(slot, None);
                if let Some(session) = self.sessions.get_mut(&slot) {
                    session.end();
                }
            }
        }
    }

    fn error(&mut self, id: ClientId, message: impl AsRef<str>) {
        self.send(id, json!({"op":"error","message":message.as_ref()}));
    }

    fn send(&mut self, id: ClientId, frame: Value) -> bool {
        self.clients.get_mut(&id).is_some_and(|client| client.send(frame, None))
    }

    fn handle(&mut self, client: ClientId, frame: Value) {
        let op = frame["op"].as_str().unwrap();
        let model = self.host.model.name();
        let peer = self.clients.get_mut(&client).unwrap();
        if !peer.hello {
            if op == "hello" && frame["version"].as_u64() == Some(wire::VERSION) {
                peer.hello = true;
                peer.send(json!({"op":"hello","version":wire::VERSION,"model":model}), None);
            } else {
                peer.send(json!({"op":"error","message":"expected hello version 1"}), None);
                let _ = peer.flush();
                peer.closing = true;
            }
            return;
        }
        let result = match op {
            "create" if !self.stopping => {
                self.used = true;
                self.create(client, frame)
            }
            "attach" if !self.stopping => self.attach(client, &frame),
            "create" | "attach" => Err("broker is shutting down".into()),
            "input" | "resize" => self.terminal(client, op, &frame),
            "detach" => self.detach(client, &frame),
            "list" => {
                let sessions: Vec<_> = self
                    .sessions
                    .values()
                    .map(|s| {
                        let mut entry = s.info("status");
                        entry.as_object_mut().unwrap().remove("op");
                        entry["model"] = json!(self.host.model.name());
                        entry
                    })
                    .collect();
                self.send(client, json!({"op":"list","sessions":sessions}));
                Ok(())
            }
            "status" => self.control(client, &frame, "status"),
            "nap" => self.control(client, &frame, "nap"),
            "wake" => self.control(client, &frame, "wake"),
            "focus" => self.control(client, &frame, "focus"),
            "kill" => self.kill(client, &frame),
            _ => Err("unknown light operation".into()),
        };
        if let Err(reason) = result {
            self.error(client, reason);
        }
    }

    fn available(&self, client: ClientId) -> Result<(), String> {
        let client = &self.clients[&client];
        if client.attachment.is_some() || client.pending_attach {
            Err("detach before requesting another attachment".into())
        } else if client.queued > OUTPUT_LIMIT / 4 {
            Err("read queued replies before requesting an attachment".into())
        } else {
            Ok(())
        }
    }

    fn create(&mut self, client: ClientId, frame: Value) -> Result<(), String> {
        self.available(client)?;
        if self.sessions.len() >= MAX_SESSIONS {
            return Err("session limit reached".into());
        }
        let progress = frame["progress"] == true;
        let launch: Launch = serde_json::from_value(frame).map_err(|_| "invalid launch request")?;
        let slot = self.next_id();
        let id = format!("{}-{slot:x}", self.runtime.0.file_name().unwrap().to_string_lossy());
        let launch = self
            .host
            .prepare(launch)
            .map_err(|_| "invalid or unavailable launch configuration")?;
        let launched = match self.host.model {
            Model::Dedicated => {
                let control = self.runtime.0.join(format!("{slot:x}"));
                let command = self
                    .host
                    .command(&launch, &control)
                    .map_err(|_| "invalid or unavailable launch configuration")?;
                Pty::spawn(command, launch.size).and_then(|pty| {
                    let events = host::events(control.clone())?;
                    Ok((Control::new(control.clone(), None)?, Term::Pty { pty, control, events }))
                })
            }
            Model::Worker | Model::Shared => {
                let shard = self
                    .shards
                    .keys()
                    .copied()
                    .find(|&shard| self.load(shard) < self.host.per_shard);
                self.place(&id, &launch, &launch.argv, shard)
            }
        };
        let (control, term) = launched.map_err(|error| format!("could not launch Pi host: {error}"))?;
        self.numbers += 1;
        self.sessions.insert(
            slot,
            Session {
                id,
                number: self.numbers,
                name: name(&launch.argv),
                started: Instant::now(),
                launch,
                control,
                term,
                writer: None,
                input: VecDeque::new(),
                report: Report {
                    ok: true,
                    renderer: "awake".into(),
                    activity: "unknown".into(),
                    reason: None,
                    blocked: None,
                },
                work: None,
                quit: None,
                pty_closed: false,
                files: Vec::new(),
                progress: None,
            },
        );
        let epoch = self.grant(client, slot);
        if progress {
            self.sessions.get_mut(&slot).unwrap().progress = Some(epoch);
        }
        Ok(())
    }

    fn load(&self, shard: ShardId) -> usize {
        self.sessions
            .values()
            .filter(|session| session.shard() == Some(shard))
            .count()
    }

    /// Starts a session in `shard`, or in a new shard when that is None.
    fn place(
        &mut self,
        id: &str,
        launch: &Prepared,
        argv: &[String],
        shard: Option<ShardId>,
    ) -> io::Result<(Control, Term)> {
        let shard = match shard {
            Some(shard) => shard,
            None => {
                let shard = self.next_id();
                self.shards.insert(
                    shard,
                    Shard::start(&self.host, self.runtime.0.join(format!("w{shard:x}")))?,
                );
                shard
            }
        };
        let host = &self.shards[&shard];
        let placed = Control::new(host.control.clone(), Some(id.into())).and_then(|control| {
            let spawning = match host.ready {
                true => Some((host.spawn(id, launch, argv)?, launch.size)),
                false => None,
            };
            Ok((
                control,
                Term::Starting {
                    shard,
                    pid: host.pid(),
                    argv: argv.to_vec(),
                    spawning,
                },
            ))
        });
        if placed.is_err() && self.load(shard) == 0 {
            self.shards.remove(&shard);
        }
        placed
    }

    /// Starts a shard ahead of demand, so the first session skips the shared host's load time. Without
    /// it, shards start on demand.
    fn start_spare(&mut self) {
        let shard = self.next_id();
        match Shard::start(&self.host, self.runtime.0.join(format!("w{shard:x}"))) {
            Ok(spare) => {
                self.shards.insert(shard, spare);
            }
            Err(error) => eprintln!("lightd: spare shard did not start: {error}"),
        }
    }

    /// Spawns the sessions waiting on shards that have started listening, and connects those whose spawn
    /// the shard answered; a shard that never listens is killed, and recovery ends its sessions.
    fn start_shards(&mut self) {
        let mut ready = Vec::new();
        for (&id, shard) in &mut self.shards {
            match shard.poll() {
                Ok(true) => ready.push(id),
                Ok(false) => {}
                Err(_) => shard.kill(),
            }
        }
        let mut failed = Vec::new();
        for (&slot, session) in &mut self.sessions {
            let Term::Starting {
                shard,
                pid,
                argv,
                spawning,
            } = &mut session.term
            else {
                continue;
            };
            let (shard, pid) = (*shard, *pid);
            let Some((receiver, size)) = spawning else {
                if ready.contains(&shard) {
                    match self.shards[&shard].spawn(&session.id, &session.launch, argv) {
                        Ok(receiver) => *spawning = Some((receiver, session.launch.size)),
                        Err(error) => failed.push((slot, error)),
                    }
                }
                continue;
            };
            let remote = match receiver.try_recv() {
                Err(TryRecvError::Empty) => continue,
                Err(TryRecvError::Disconnected) => Err(io::Error::other(format!(
                    "{} host did not answer",
                    self.host.model.name()
                ))),
                Ok(result) => result,
            };
            match remote {
                Ok(remote) => {
                    let sent = (size.cols, size.rows);
                    session.term = Term::Shard { shard, pid, remote };
                    if sent != (session.launch.size.cols, session.launch.size.rows) {
                        let _ = session.resize(session.launch.size);
                    }
                }
                Err(error) => failed.push((slot, error)),
            }
        }
        for (slot, error) in failed {
            if let Some(writer) = self.sessions[&slot].writer {
                self.output(
                    writer,
                    format!("light: could not launch Pi host: {error}\r\n").as_bytes(),
                );
            }
            self.finish(slot, 1);
        }
    }

    /// The session a request names by ID, number, name, folder name or ID prefix, in that order, else the
    /// client's attachment. A reference that matches several sessions of the first kind it matches is ambiguous,
    /// and an ended session's number is an error rather than a name or folder.
    fn target(&self, client: ClientId, frame: &Value) -> Result<SessionId, String> {
        if let Some(reference) = frame.get("id") {
            let reference = reference.as_str().ok_or("invalid session id")?;
            let find = |matches: &dyn Fn(&Session) -> bool| {
                self.sessions
                    .iter()
                    .filter(|(_, session)| matches(session))
                    .map(|(&slot, _)| slot)
                    .collect::<Vec<_>>()
            };
            // A number that named a session never names another.
            if let Ok(number) = reference.parse::<u64>()
                && (1..=self.numbers).contains(&number)
                && !self.sessions.values().any(|s| s.number == number)
            {
                return Err(format!("session {number} has ended"));
            }
            // The first kind of match with any sessions decides.
            let kinds: [&dyn Fn(&Session) -> bool; 5] = [
                &|s| s.id == reference,
                &|s| reference.parse() == Ok(s.number),
                &|s| s.name.as_deref() == Some(reference),
                &|s| s.launch.cwd.file_name().is_some_and(|folder| folder == reference),
                &|s| !reference.is_empty() && s.id.starts_with(reference),
            ];
            let found = kinds
                .iter()
                .map(|kind| find(kind))
                .find(|found| !found.is_empty())
                .unwrap_or_default();
            return match found[..] {
                [slot] => Ok(slot),
                [] => Err(format!("unknown session {reference:?}")),
                _ => Err(format!(
                    "ambiguous session {reference:?} matches: {}",
                    found
                        .iter()
                        .map(|slot| {
                            let s = &self.sessions[slot];
                            format!("{} {} {}", s.number, s.id, s.launch.cwd.display())
                        })
                        .collect::<Vec<_>>()
                        .join("; ")
                )),
            };
        }
        self.clients[&client]
            .attachment
            .map(|(id, _)| id)
            .ok_or_else(|| "expected a session id".into())
    }

    fn attach(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        self.available(client)?;
        let slot = self.target(client, frame)?;
        self.begin_attach(client, slot, size(frame)?)
    }

    /// Hands `slot` to `client` at `size`: at once while its host starts, else once the host has redrawn.
    fn begin_attach(&mut self, client: ClientId, slot: SessionId, size: Size) -> Result<(), String> {
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() || session.pty_closed {
            return Err("session is closing".into());
        }
        if session.starting() {
            // Nothing drawn yet to redraw: hand the session over, at the new size.
            let _ = session.resize(size);
            self.release(slot, Some("replaced"));
            self.grant(client, slot);
            return Ok(());
        }
        // Resize before asking for the redraw so the host repaints at the new geometry; completion
        // resizes again (and reports failure) in case the old writer resized meanwhile.
        if session.work.is_none() {
            let _ = session.resize(size);
        }
        let action = Action::Attach {
            size,
            redraw: Vec::new(),
            bytes: 0,
            overflow: false,
        };
        session
            .start(Some(client), action, "redraw")
            .map_err(|error| error.to_string())?;
        self.clients.get_mut(&client).unwrap().pending_attach = true;
        Ok(())
    }

    fn grant(&mut self, client: ClientId, slot: SessionId) -> u64 {
        let epoch = self.next_id();
        let session = self.sessions.get_mut(&slot).unwrap();
        session.writer = Some(Writer { client, epoch });
        self.clients.get_mut(&client).unwrap().attachment = Some((slot, epoch));
        let reply = json!({"op":"grant","id":session.id,"epoch":epoch,"hostPid":session.pid()});
        self.send(client, reply);
        epoch
    }

    fn release(&mut self, slot: SessionId, reason: Option<&str>) {
        if let Some(session) = self.sessions.get_mut(&slot) {
            let old = session.writer.take();
            session.input.clear();
            if let Some(old) = old
                && let Some(client) = self.clients.get_mut(&old.client)
            {
                client.attachment = None;
                client.discard_epoch(old.epoch);
                if let Some(reason) = reason {
                    client.send(json!({"op":"revoke","epoch":old.epoch,"reason":reason}), None);
                }
            }
        }
    }

    fn terminal(&mut self, client: ClientId, op: &str, frame: &Value) -> Result<(), String> {
        let client = &self.clients[&client];
        let Some((slot, epoch)) = client.attachment else {
            // Moving to the session that has its file (see `claim`): the old epoch's input is dropped.
            return if client.pending_attach {
                Ok(())
            } else {
                Err("stale attachment epoch".into())
            };
        };
        match frame["epoch"].as_u64() {
            Some(sent) if sent == epoch => {}
            // Sent before a crash relaunch regranted this writer; the old host is gone, so drop it.
            Some(sent) if sent < epoch => return Ok(()),
            _ => return Err("stale attachment epoch".into()),
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.pty_closed || session.quit.is_some() {
            return Err("session is closing".into());
        }
        if op == "resize" {
            session.resize(size(frame)?).map_err(|_| "could not resize PTY")?;
        } else {
            let data = frame["data"].as_str().ok_or("expected base64 input")?;
            if data.len() > INPUT_LIMIT.div_ceil(3) * 4 {
                return Err("input frame too large".into());
            }
            let decoded = STANDARD.decode(data).map_err(|_| "invalid base64 input")?;
            if decoded.len() + session.input.len() > INPUT_LIMIT {
                session.end();
                self.release(slot, Some("input queue exceeded"));
                return Err("input queue exceeded; session ended".into());
            }
            session.input.extend(decoded);
            if session.report.renderer == "napped" && session.work.is_none() {
                session
                    .start(None, Action::Control, "wake")
                    .map_err(|_| "could not wake the Pi host")?;
            }
        }
        Ok(())
    }

    fn detach(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = &self.sessions[&slot];
        if let Some(epoch) = frame.get("epoch")
            && session.writer.map(|w| (w.client, w.epoch)) != epoch.as_u64().map(|e| (client, e))
        {
            return Err("stale attachment epoch".into());
        }
        let same = session.writer.is_some_and(|writer| writer.client == client);
        let reply = json!({"op":"ok","id":session.id});
        self.release(slot, (!same).then_some("detached"));
        self.send(client, reply);
        Ok(())
    }

    fn control(&mut self, client: ClientId, frame: &Value, op: &'static str) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() {
            return Err("session is closing".into());
        }
        if let Some(epoch) = frame.get("epoch")
            && session.writer.map(|w| (w.client, w.epoch)) != epoch.as_u64().map(|e| (client, e))
        {
            return Err("stale attachment epoch".into());
        }
        if op == "status" && session.starting() {
            let info = session.info("ok");
            self.send(client, info);
            return Ok(());
        }
        session
            .start(Some(client), Action::Control, op)
            .map_err(|error| error.to_string())
    }

    fn kill(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() {
            return Err("session is already closing".into());
        }
        session.quit = Some(Quit {
            client: Some(client),
            deadline: Instant::now() + QUIT_TIMEOUT,
            requested: false,
            forced: false,
        });
        Ok(())
    }

    fn forward_progress(&mut self) {
        for session in self.sessions.values_mut() {
            let events = match &session.term {
                Term::Pty { events, .. } => &events.steps,
                Term::Shard { remote, .. } => &remote.progress,
                Term::Starting { .. } => continue,
            };
            // Drained either way: a host reports only while it starts, but nobody may be listening.
            while let Ok((index, name)) = events.try_recv() {
                if let Some(epoch) = session.progress
                    && let Some(writer) = session.writer.filter(|writer| writer.epoch == epoch)
                    && let Some(client) = self.clients.get_mut(&writer.client)
                {
                    client.send(
                        json!({"op":"progress","epoch":epoch,"index":index,"name":name}),
                        Some(epoch),
                    );
                }
            }
        }
    }

    fn output(&mut self, writer: Writer, data: &[u8]) {
        if let Some(client) = self.clients.get_mut(&writer.client) {
            client.send(
                json!({"op":"output","epoch":writer.epoch,"data":STANDARD.encode(data)}),
                Some(writer.epoch),
            );
        }
    }

    fn drain_pty(&mut self, slot: SessionId) -> bool {
        let mut buffer = [0; IO_CHUNK];
        for _ in 0..4 {
            let session = self.sessions.get_mut(&slot).unwrap();
            if session.pty_closed {
                return true;
            }
            let read = match session.read(&mut buffer) {
                Ok(0) => {
                    session.pty_closed = true;
                    return true;
                }
                Ok(read) => read,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    session.pty_closed = true;
                    return true;
                }
            };
            if let Some(Work {
                action:
                    Action::Attach {
                        redraw,
                        bytes,
                        overflow,
                        ..
                    },
                ..
            }) = session.work.as_mut()
            {
                if !*overflow && *bytes + read <= REDRAW_LIMIT {
                    *bytes += read;
                    redraw.push(buffer[..read].to_vec());
                } else {
                    *overflow = true;
                }
            }
            // Pi has drawn: whatever was starting is done.
            session.progress = None;
            if let Some(writer) = session.writer {
                self.output(writer, &buffer[..read]);
            }
        }
        false
    }

    fn pty_event(&mut self, slot: SessionId, events: libc::c_short) {
        if events & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
            self.drain_pty(slot);
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        if events & libc::POLLOUT != 0 && !session.pty_closed && !session.input.is_empty() {
            let (first, _) = session.input.as_slices();
            match session.term.write(first) {
                Ok(written) => {
                    session.input.drain(..written);
                }
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
                Err(_) => {
                    session.pty_closed = true;
                }
            }
        }
    }

    fn supervise(&mut self, force: bool) {
        // A second stop signal gives up on graceful quits; a shard dying takes its sessions with it below.
        if force {
            for shard in self.shards.values_mut() {
                shard.kill();
            }
        }
        let dead: Vec<_> = self
            .shards
            .iter_mut()
            .filter_map(|(&id, shard)| shard.exited().map(|code| (id, code)))
            .collect();
        for (shard, code) in dead {
            if self.load(shard) == 0 {
                eprintln!("lightd: spare shard exited with status {code}; shards now start on demand");
            }
            self.recover(shard, code);
        }
        self.start_shards();
        let slots: Vec<_> = self.sessions.keys().copied().collect();
        for slot in slots {
            for claim in self.sessions.get_mut(&slot).unwrap().claims() {
                self.claim(slot, claim);
            }
            let session = self.sessions.get_mut(&slot).unwrap();
            // No Pi yet to quit gracefully.
            if session.quit.is_some() && session.starting() {
                self.finish(slot, 1);
                continue;
            }
            if let Some(quit) = session.quit.as_mut() {
                if force || Instant::now() >= quit.deadline {
                    if !quit.forced {
                        quit.forced = true;
                        session.force();
                    }
                } else if !quit.requested && session.work.is_none() {
                    quit.requested = true;
                    let _ = session.start(None, Action::Quit, "quit");
                }
            }
            match session.exit_code() {
                Ok(Some(code)) => {
                    if self.drain_pty(slot) {
                        self.finish(slot, code);
                    }
                    continue;
                }
                Err(_) => {
                    self.finish(slot, 1);
                    continue;
                }
                Ok(None) => {}
            }
            let Some(work) = session.work.as_ref() else { continue };
            let result = match work.result.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => continue,
                Err(TryRecvError::Disconnected) => Err(io::Error::other("host control stopped")),
            };
            // Drain bytes written synchronously by redraw before assigning its output to the new epoch.
            if matches!(work.action, Action::Attach { .. }) {
                self.drain_pty(slot);
            }
            self.complete(slot, result);
        }
    }

    /// One writer per session file: a session that opens a file another live session has is told which one; if it
    /// opened it as it started, its client moves to that session and it ends (its host exits on hearing the owner).
    fn claim(
        &mut self,
        slot: SessionId,
        Claim {
            serial,
            file,
            attach,
            keep,
        }: Claim,
    ) {
        let file = canonical(&file);
        // A session keeps its files until it is removed, unless its dedicated host is gone (a shard session whose
        // terminal closed may yet be relaunched).
        let owner = self
            .sessions
            .iter()
            .find(|&(&other, session)| {
                other != slot
                    && session.files.contains(&file)
                    && !(session.pty_closed && matches!(session.term, Term::Pty { .. }))
            })
            .map(|(&other, session)| (other, session.number, session.id.clone()));
        let session = self.sessions.get_mut(&slot).unwrap();
        let Some((owner, number, id)) = owner else {
            if !keep {
                session.files.clear();
            }
            if !session.files.contains(&file) {
                session.files.push(file);
            }
            session
                .control
                .notify(json!({"op":"claimed","serial":serial,"owner":null}));
            return;
        };
        session
            .control
            .notify(json!({"op":"claimed","serial":serial,"owner":{"number":number,"id":id}}));
        if !attach {
            return;
        }
        let Some(writer) = session.writer else {
            eprintln!(
                "lightd: session {} opened {}, already open in session {number}; it ends with no client to move",
                session.number,
                file.display()
            );
            return;
        };
        let (size, (flags, prompt)) = (session.launch.size, unapplied(&session.launch.argv));
        // Quietly: to the client this is one attachment that changes session, as after a crash relaunch.
        self.release(slot, None);
        let mut text = format!("this session was already open in light session {number}, so you joined it");
        if !flags.is_empty() {
            text += &format!("; not applied: {}", flags.join(" "));
        }
        if !prompt.is_empty() {
            text += &format!("; prompt not sent: {}", prompt.join(" "));
        }
        if !flags.is_empty() || !prompt.is_empty() {
            self.sessions[&owner].control.notify(json!({"op":"notice","text":text}));
        }
        self.clients.get_mut(&writer.client).unwrap().pending_attach = true;
        if let Err(error) = self.begin_attach(writer.client, owner, size) {
            self.clients.get_mut(&writer.client).unwrap().pending_attach = false;
            self.error(
                writer.client,
                format!("this session is open in session {number} ({error}); run `light attach {number}`"),
            );
        }
    }

    fn complete(&mut self, slot: SessionId, result: io::Result<Report>) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let work = session.work.take().unwrap();
        let report = match result {
            Ok(report) => {
                if report.ok {
                    session.report = report.clone();
                }
                Ok(report)
            }
            Err(_) => Err("Pi host control unavailable or timed out".to_string()),
        };
        // Input typed into a napped host while other work was in flight still needs its wake.
        if work.client.is_some()
            && session.report.renderer == "napped"
            && !session.input.is_empty()
            && session.quit.is_none()
        {
            let _ = session.start(None, Action::Control, "wake");
        }
        let Some(id) = work.client else { return };
        let Some(client) = self.clients.get_mut(&id) else {
            return;
        };
        if matches!(work.action, Action::Attach { .. }) {
            client.pending_attach = false;
        }
        let report = match report {
            Ok(report) if report.ok => report,
            Ok(report) => {
                self.error(id, report.reason.as_deref().unwrap_or("Pi host refused operation"));
                return;
            }
            Err(error) => {
                self.error(id, error);
                return;
            }
        };
        match work.action {
            Action::Attach {
                size,
                redraw,
                bytes,
                overflow,
            } => {
                if client.closing
                    || overflow
                    || client.queued + bytes.div_ceil(3) * 4 + redraw.len() * 80 + 256 > OUTPUT_LIMIT
                {
                    self.error(id, "redraw output exceeded attachment limit");
                    return;
                }
                if session.quit.is_some() || session.pty_closed || session.resize(size).is_err() {
                    self.error(id, "Pi host is no longer attachable");
                    return;
                }
                self.release(slot, Some("replaced"));
                let epoch = self.grant(id, slot);
                for bytes in redraw {
                    self.output(Writer { client: id, epoch }, &bytes);
                }
            }
            Action::Control => {
                drop(report);
                let info = session.info("ok");
                self.send(id, info);
            }
            Action::Quit => {}
        }
    }

    fn finish(&mut self, slot: SessionId, code: i32) {
        let mut session = self.sessions.remove(&slot).unwrap();
        if let Some(work) = session.work.take()
            && let Some(id) = work.client
        {
            if let Some(client) = self.clients.get_mut(&id) {
                client.pending_attach = false;
            }
            self.error(id, "Pi host exited during request");
        }
        if let Some(writer) = session.writer.take()
            && let Some(client) = self.clients.get_mut(&writer.client)
        {
            client.attachment = None;
            client.send(json!({"op":"exit","code":code}), None);
        }
        if let Some(quit) = session.quit.take()
            && let Some(client) = quit.client
        {
            self.send(
                client,
                json!({"op":"ok","id":session.id,"forced":quit.forced,"code":code}),
            );
        }
        match session.term {
            Term::Pty { pty, control, .. } => {
                drop(pty);
                let _ = fs::remove_file(control);
            }
            // The shared model keeps its last shard as a loaded spare.
            Term::Shard { shard, .. } | Term::Starting { shard, .. } => {
                let spare = self.host.model == Model::Shared && self.shards.len() == 1;
                if self.load(shard) == 0 && !spare {
                    self.shards.remove(&shard);
                }
            }
        }
    }

    /// A shard process died: relaunch each of its sessions that has a session file in one new shard,
    /// with a fresh grant for its writer; the rest exit with the shard's status.
    fn recover(&mut self, dead: ShardId, code: i32) {
        self.shards.remove(&dead);
        let slots: Vec<_> = self
            .sessions
            .iter()
            .filter_map(|(&slot, session)| (session.shard() == Some(dead)).then_some(slot))
            .collect();
        let mut target = None;
        for slot in slots {
            // Relay what the shard sent before it died.
            while !self.drain_pty(slot) {}
            let session = self.sessions.get_mut(&slot).unwrap();
            let Term::Shard { remote, .. } = &mut session.term else {
                // Its shard never started, or died before the session's handshake finished.
                let model = self.host.model.name();
                let message = if matches!(session.term, Term::Starting { spawning: Some(_), .. }) {
                    format!(
                        "light: could not launch Pi host: {model} host exited before the session started; see lightd.log\r\n"
                    )
                } else {
                    format!("light: could not launch Pi host: {model} host did not start; see lightd.log\r\n")
                };
                if let Some(writer) = session.writer {
                    self.output(writer, message.as_bytes());
                }
                self.finish(slot, code);
                continue;
            };
            let args = remote
                .resumable()
                .filter(|_| !self.stopping && session.quit.is_none())
                .map(<[String]>::to_vec);
            let Some(args) = args else {
                self.finish(slot, code);
                continue;
            };
            let (id, launch) = (session.id.clone(), session.launch.clone());
            let Ok((control, term)) = self.place(&id, &launch, &args, target) else {
                self.finish(slot, code);
                continue;
            };
            let session = self.sessions.get_mut(&slot).unwrap();
            target = match term {
                Term::Shard { shard, .. } | Term::Starting { shard, .. } => Some(shard),
                Term::Pty { .. } => None,
            };
            session.control = control;
            session.term = term;
            session.pty_closed = false;
            session.input.clear();
            session.report = Report {
                ok: true,
                renderer: "awake".into(),
                activity: "unknown".into(),
                reason: None,
                blocked: None,
            };
            if let Some(work) = session.work.take()
                && let Some(id) = work.client
            {
                if let Some(client) = self.clients.get_mut(&id) {
                    client.pending_attach = false;
                }
                self.error(id, "Pi host restarted during request");
            }
            if let Some(writer) = self.sessions[&slot].writer
                && self.clients.contains_key(&writer.client)
            {
                // The new host draws the resumed session from a clean screen under a new epoch.
                let epoch = self.grant(writer.client, slot);
                self.output(
                    Writer {
                        client: writer.client,
                        epoch,
                    },
                    b"\x1b[H\x1b[2J",
                );
            }
        }
    }
}

/// Where a session file is, however it was spelled: resolved, or its directory resolved when Pi has not created it
/// yet.
fn canonical(file: &Path) -> PathBuf {
    file.canonicalize().unwrap_or_else(|_| {
        file.parent()
            .and_then(|parent| parent.canonicalize().ok())
            .zip(file.file_name())
            .map_or_else(|| file.to_owned(), |(parent, name)| parent.join(name))
    })
}

/// Pi 1.7.0's long flags that take no value (dist/cli/args.js).
const PI_SWITCHES: [&str; 14] = [
    "--no-session",
    "--no-tools",
    "--no-builtin-tools",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--verbose",
    "--approve",
    "--no-approve",
    "--offline",
    "--print",
];

/// The launch arguments that do not just pick a session to open, which joining another session's Pi leaves out:
/// (flags with their values, prompt words), read as `PiFlags` in the client reads them.
fn unapplied(argv: &[String]) -> (Vec<String>, Vec<String>) {
    let (mut flags, mut prompt) = (Vec::new(), Vec::new());
    let mut args = argv.iter().peekable();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--" => prompt.extend(args.by_ref().cloned()),
            "-c" | "--continue" | "-r" | "--resume" => {}
            "--session" | "--session-dir" => {
                args.next();
            }
            arg if arg.starts_with("--session=") || arg.starts_with("--session-dir=") => {}
            flag if PI_VALUE_FLAGS.contains(&flag) => {
                flags.push(arg.clone());
                flags.extend(args.next().cloned());
            }
            // Pi gives an unknown long flag (an extension's) the next plain argument.
            flag if flag.starts_with("--") && !flag.contains('=') && !PI_SWITCHES.contains(&flag) => {
                flags.push(arg.clone());
                flags.extend(
                    args.next_if(|next| !next.starts_with('-') && !next.starts_with('@'))
                        .cloned(),
                );
            }
            flag if flag.starts_with('-') => flags.push(arg.clone()),
            _ => prompt.push(arg.clone()),
        }
    }
    (flags, prompt)
}

/// Pi's session display name, from the last `--name NAME` or `-n NAME` before any `--`.
fn name(argv: &[String]) -> Option<String> {
    // Pi keeps the last one.
    let mut name = None;
    let mut args = argv.iter().take_while(|arg| *arg != "--");
    while let Some(arg) = args.next() {
        if arg == "--name" || arg == "-n" {
            name = args.next().cloned().or(name);
        }
    }
    name
}

fn size(frame: &Value) -> Result<Size, String> {
    let size: Size = serde_json::from_value(frame.clone()).map_err(|_| "invalid terminal size")?;
    if !size.valid() {
        return Err("invalid terminal size".into());
    }
    Ok(size)
}
