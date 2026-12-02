mod host;
mod private;
mod pty;

use crate::wire::{self, Decoder};
use base64::{Engine, engine::general_purpose::STANDARD};
use host::{Host, Launch, Report};
use pty::{Pty, Size};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::{self, Read, Write},
    os::{fd::AsRawFd, unix::net::UnixStream},
    path::PathBuf,
    sync::{atomic::{AtomicUsize, Ordering}, mpsc::{Receiver, TryRecvError}},
    time::{Duration, Instant},
};

const MAX_CLIENTS: usize = 64;
const MAX_SESSIONS: usize = 32;
const INPUT_LIMIT: usize = 512 * 1024;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const REDRAW_LIMIT: usize = 512 * 1024;
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
const QUIT_TIMEOUT: Duration = Duration::from_secs(5);
const IO_CHUNK: usize = 16 * 1024;
static STOP_REQUESTS: AtomicUsize = AtomicUsize::new(0);

type ClientId = u64;
type SessionId = u64;

#[derive(Clone, Copy, PartialEq)]
struct Writer { client: ClientId, epoch: u64 }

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
}

impl Client {
    fn new(stream: UnixStream) -> Self {
        Self { stream, decoder: Decoder::default(), hello: false, deadline: Some(Instant::now() + FRAME_TIMEOUT),
            out: VecDeque::new(), queued: 0, attachment: None, pending_attach: false, closing: false }
    }

    fn send(&mut self, value: Value, epoch: Option<u64>) -> bool {
        let Ok(wire) = wire::encode(&value) else { self.closing = true; return false };
        if self.closing || self.queued + wire.len() > OUTPUT_LIMIT {
            self.closing = true;
            return false;
        }
        self.queued += wire.len();
        self.out.push_back(Packet { wire, sent: 0, epoch });
        true
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut budget = IO_CHUNK * 4;
        while let Some(packet) = self.out.front_mut() {
            let remaining = &packet.wire[packet.sent..];
            if budget == 0 { break; }
            match self.stream.write(&remaining[..remaining.len().min(budget)]) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(written) => {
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
            } else { true }
        });
    }
}

enum Action {
    Attach { size: Size, redraw: Vec<Vec<u8>>, bytes: usize, overflow: bool },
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

struct Session {
    id: String,
    control: PathBuf,
    pty: Pty,
    writer: Option<Writer>,
    input: VecDeque<u8>,
    report: Report,
    work: Option<Work>,
    quit: Option<Quit>,
    pty_closed: bool,
}

impl Session {
    fn info(&self, op: &str) -> Value {
        let mut value = json!({"op":op,"id":self.id,"attached":self.writer.is_some(),
            "renderer":self.report.renderer,"activity":self.report.activity,"hostPid":self.pty.pid()});
        if let Some(reason) = &self.report.reason { value["reason"] = json!(reason); }
        value
    }

    fn start(&mut self, client: Option<ClientId>, action: Action, op: &'static str) -> io::Result<()> {
        if self.work.is_some() { return Err(io::Error::other("host control is busy; retry")); }
        self.work = Some(Work { client, action, result: host::request(self.control.clone(), op)? });
        Ok(())
    }
}

struct Broker {
    // Drop sessions before removing their runtime directory and releasing the socket lock.
    sessions: BTreeMap<SessionId, Session>,
    clients: BTreeMap<ClientId, Client>,
    host: Host,
    runtime: private::Workspace,
    socket: private::Socket,
    serial: u64,
    stopping: bool,
}

extern "C" fn stop(_: libc::c_int) { STOP_REQUESTS.fetch_add(1, Ordering::Relaxed); }

pub fn run() -> io::Result<()> {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        if unsafe { libc::signal(signal, stop as *const () as libc::sighandler_t) } == libc::SIG_ERR {
            return Err(io::Error::last_os_error());
        }
    }
    let socket = private::Socket::bind(&crate::socket_path()?)?;
    let host = Host::resolve(socket.parent())?;
    let runtime = private::Workspace::create(socket.parent())?;
    Broker { sessions: BTreeMap::new(), clients: BTreeMap::new(), host, runtime, socket, serial: 0, stopping: false }.event_loop()
}

#[derive(Clone, Copy)]
enum Source { Listener, Client(ClientId), Pty(SessionId) }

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
                    session.quit.get_or_insert(Quit { client: None, deadline: Instant::now() + QUIT_TIMEOUT,
                        requested: false, forced: false });
                }
            }
            if self.stopping && self.sessions.is_empty() {
                for client in self.clients.values_mut() { let _ = client.flush(); }
                return Ok(());
            }
            let mut poll = Vec::new();
            let mut sources = Vec::new();
            let mut watch = |source, fd, events| {
                poll.push(libc::pollfd { fd, events, revents: 0 });
                sources.push(source);
            };
            if !self.stopping { watch(Source::Listener, self.socket.listener.as_raw_fd(), libc::POLLIN); }
            for (&id, client) in &self.clients {
                let mut events = libc::POLLIN;
                if !client.out.is_empty() { events |= libc::POLLOUT; }
                watch(Source::Client(id), client.stream.as_raw_fd(), events);
            }
            for (&id, session) in &self.sessions {
                if session.pty_closed { continue; }
                let mut events = libc::POLLIN;
                // Input typed into a napped host waits for the wake it triggered.
                if !session.input.is_empty() && session.report.renderer != "napped" { events |= libc::POLLOUT; }
                watch(Source::Pty(id), session.pty.master.as_raw_fd(), events);
            }
            let n = unsafe { libc::poll(poll.as_mut_ptr(), poll.len() as libc::nfds_t, 20) };
            if n < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted { continue; }
                return Err(error);
            }
            for (source, fd) in sources.into_iter().zip(poll) {
                if fd.revents == 0 { continue; }
                match source {
                    Source::Listener => self.accept()?,
                    Source::Client(id) => {
                        if fd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 { self.read_client(id); }
                        if fd.revents & libc::POLLOUT != 0 && let Some(client) = self.clients.get_mut(&id)
                            && !client.closing && client.flush().is_err() { client.closing = true; }
                    }
                    Source::Pty(id) => self.pty_event(id, fd.revents),
                }
            }
            self.reap_clients();
            self.supervise(stops > 1);
        }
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
                Err(error) if error.kind() == io::ErrorKind::Interrupted || error.kind() == io::ErrorKind::ConnectionAborted => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn read_client(&mut self, id: ClientId) {
        let mut buffer = [0; IO_CHUNK];
        let client = self.clients.get_mut(&id).unwrap();
        if client.closing { return; }
        let count = match client.stream.read(&mut buffer) {
            Ok(0) => { client.closing = true; return; }
            Ok(count) => count,
            Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => return,
            Err(_) => { client.closing = true; return; }
        };
        let mut bytes = &buffer[..count];
        while !bytes.is_empty() {
            let client = self.clients.get_mut(&id).unwrap();
            if client.closing { return; }
            match client.decoder.read(&mut bytes) {
                Ok(Some(frame)) => {
                    client.deadline = None;
                    self.handle(id, frame);
                }
                Ok(None) => {
                    if client.decoder.partial() { client.deadline.get_or_insert(Instant::now() + FRAME_TIMEOUT); }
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
        let dead: Vec<_> = self.clients.iter().filter_map(|(&id, c)|
            (c.closing || c.deadline.is_some_and(|deadline| deadline <= now)).then_some(id)).collect();
        for id in dead {
            let client = self.clients.remove(&id).unwrap();
            if let Some((session, _)) = client.attachment { self.release(session, None); }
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
        let peer = self.clients.get_mut(&client).unwrap();
        if !peer.hello {
            if op == "hello" && frame["version"].as_u64() == Some(wire::VERSION) {
                peer.hello = true;
                peer.send(json!({"op":"hello","version":wire::VERSION}), None);
            } else {
                peer.send(json!({"op":"error","message":"expected hello version 1"}), None);
                let _ = peer.flush();
                peer.closing = true;
            }
            return;
        }
        let result = match op {
            "create" if !self.stopping => self.create(client, frame),
            "attach" if !self.stopping => self.attach(client, &frame),
            "create" | "attach" => Err("broker is shutting down".into()),
            "input" | "resize" => self.terminal(client, op, &frame),
            "detach" => self.detach(client, &frame),
            "list" => {
                let sessions: Vec<_> = self.sessions.values().map(|s| {
                    let mut entry = s.info("status");
                    entry.as_object_mut().unwrap().remove("op");
                    entry
                }).collect();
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
        if let Err(reason) = result { self.error(client, reason); }
    }

    fn available(&self, client: ClientId) -> Result<(), String> {
        let client = &self.clients[&client];
        if client.attachment.is_some() || client.pending_attach { Err("detach before requesting another attachment".into()) }
        else if client.queued > OUTPUT_LIMIT / 4 { Err("read queued replies before requesting an attachment".into()) }
        else { Ok(()) }
    }

    fn create(&mut self, client: ClientId, frame: Value) -> Result<(), String> {
        self.available(client)?;
        if self.sessions.len() >= MAX_SESSIONS { return Err("session limit reached".into()); }
        let launch: Launch = serde_json::from_value(frame).map_err(|_| "invalid launch request")?;
        let size = launch.size;
        let slot = self.next_id();
        let id = format!("{}-{slot:x}", self.runtime.0.file_name().unwrap().to_string_lossy());
        let control = self.runtime.0.join(format!("{slot:x}"));
        let command = self.host.command(launch, &control, &id).map_err(|_| "invalid or unavailable launch configuration")?;
        let pty = Pty::spawn(command, size).map_err(|error| format!("could not launch Pi host: {error}"))?;
        self.sessions.insert(slot, Session { id, control, pty, writer: None, input: VecDeque::new(),
            report: Report { ok: true, renderer: "awake".into(), activity: "unknown".into(), reason: None },
            work: None, quit: None, pty_closed: false });
        self.grant(client, slot);
        Ok(())
    }

    fn target(&self, client: ClientId, frame: &Value) -> Result<SessionId, String> {
        if let Some(id) = frame.get("id") {
            let id = id.as_str().ok_or("invalid session id")?;
            return self.sessions.iter().find_map(|(&slot, s)| (s.id == id).then_some(slot)).ok_or_else(|| "unknown session".into());
        }
        self.clients[&client].attachment.map(|(id, _)| id).ok_or_else(|| "expected a session id".into())
    }

    fn attach(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        self.available(client)?;
        let slot = self.target(client, frame)?;
        let size = size(frame)?;
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() || session.pty_closed { return Err("session is closing".into()); }
        // Resize before asking for the redraw so the host repaints at the new geometry; completion
        // resizes again (and reports failure) in case the old writer resized meanwhile.
        if session.work.is_none() { let _ = session.pty.resize(size); }
        let action = Action::Attach { size, redraw: Vec::new(), bytes: 0, overflow: false };
        session.start(Some(client), action, "redraw").map_err(|error| error.to_string())?;
        self.clients.get_mut(&client).unwrap().pending_attach = true;
        Ok(())
    }

    fn grant(&mut self, client: ClientId, slot: SessionId) -> u64 {
        let epoch = self.next_id();
        let session = self.sessions.get_mut(&slot).unwrap();
        session.writer = Some(Writer { client, epoch });
        self.clients.get_mut(&client).unwrap().attachment = Some((slot, epoch));
        let reply = json!({"op":"grant","id":session.id,"epoch":epoch,"hostPid":session.pty.pid()});
        self.send(client, reply);
        epoch
    }

    fn release(&mut self, slot: SessionId, reason: Option<&str>) {
        if let Some(session) = self.sessions.get_mut(&slot) {
            let old = session.writer.take();
            session.input.clear();
            if let Some(old) = old && let Some(client) = self.clients.get_mut(&old.client) {
                client.attachment = None;
                client.discard_epoch(old.epoch);
                if let Some(reason) = reason {
                    client.send(json!({"op":"revoke","epoch":old.epoch,"reason":reason}), None);
                }
            }
        }
    }

    fn terminal(&mut self, client: ClientId, op: &str, frame: &Value) -> Result<(), String> {
        let (slot, epoch) = self.clients[&client].attachment.ok_or("stale attachment epoch")?;
        if frame["epoch"].as_u64() != Some(epoch) { return Err("stale attachment epoch".into()); }
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.pty_closed || session.quit.is_some() { return Err("session is closing".into()); }
        if op == "resize" {
            session.pty.resize(size(frame)?).map_err(|_| "could not resize PTY")?;
        } else {
            let data = frame["data"].as_str().ok_or("expected base64 input")?;
            if data.len() > INPUT_LIMIT.div_ceil(3) * 4 { return Err("input frame too large".into()); }
            let decoded = STANDARD.decode(data).map_err(|_| "invalid base64 input")?;
            if decoded.len() + session.input.len() > INPUT_LIMIT {
                self.release(slot, Some("input queue exceeded"));
                return Err("input queue exceeded; reattach to resume".into());
            }
            session.input.extend(decoded);
            if session.report.renderer == "napped" && session.work.is_none() {
                session.start(None, Action::Control, "wake").map_err(|_| "could not wake the Pi host")?;
            }
        }
        Ok(())
    }

    fn detach(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = &self.sessions[&slot];
        if let Some(epoch) = frame.get("epoch")
            && session.writer.map(|w| (w.client, w.epoch)) != epoch.as_u64().map(|e| (client, e)) {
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
        if session.quit.is_some() { return Err("session is closing".into()); }
        if let Some(epoch) = frame.get("epoch")
            && session.writer.map(|w| (w.client, w.epoch)) != epoch.as_u64().map(|e| (client, e)) {
            return Err("stale attachment epoch".into());
        }
        session.start(Some(client), Action::Control, op).map_err(|error| error.to_string())
    }

    fn kill(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() { return Err("session is already closing".into()); }
        session.quit = Some(Quit { client: Some(client), deadline: Instant::now() + QUIT_TIMEOUT,
            requested: false, forced: false });
        Ok(())
    }

    fn output(&mut self, writer: Writer, data: &[u8]) {
        if let Some(client) = self.clients.get_mut(&writer.client) {
            client.send(json!({"op":"output","epoch":writer.epoch,"data":STANDARD.encode(data)}), Some(writer.epoch));
        }
    }

    fn drain_pty(&mut self, slot: SessionId) -> bool {
        let mut buffer = [0; IO_CHUNK];
        for _ in 0..4 {
            let session = self.sessions.get_mut(&slot).unwrap();
            if session.pty_closed { return true; }
            let read = match session.pty.master.read(&mut buffer) {
                Ok(0) => { session.pty_closed = true; return true; }
                Ok(read) => read,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => { session.pty_closed = true; return true; }
            };
            if let Some(Work { action: Action::Attach { redraw, bytes, overflow, .. }, .. }) = session.work.as_mut() {
                if !*overflow && *bytes + read <= REDRAW_LIMIT {
                    *bytes += read;
                    redraw.push(buffer[..read].to_vec());
                } else { *overflow = true; }
            }
            if let Some(writer) = session.writer { self.output(writer, &buffer[..read]); }
        }
        false
    }

    fn pty_event(&mut self, slot: SessionId, events: libc::c_short) {
        if events & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 { self.drain_pty(slot); }
        let session = self.sessions.get_mut(&slot).unwrap();
        if events & libc::POLLOUT != 0 && !session.pty_closed && !session.input.is_empty() {
            let (first, _) = session.input.as_slices();
            match session.pty.master.write(first) {
                Ok(written) => { session.input.drain(..written); }
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
                Err(_) => { session.pty_closed = true; }
            }
        }
    }

    fn supervise(&mut self, force: bool) {
        let slots: Vec<_> = self.sessions.keys().copied().collect();
        for slot in slots {
            let session = self.sessions.get_mut(&slot).unwrap();
            if let Some(quit) = session.quit.as_mut() {
                if force || Instant::now() >= quit.deadline {
                    if !quit.forced { session.pty.force(); quit.forced = true; }
                } else if !quit.requested && session.work.is_none() {
                    quit.requested = true;
                    let _ = session.start(None, Action::Quit, "quit");
                }
            }
            match session.pty.exit_code() {
                Ok(Some(code)) => { if self.drain_pty(slot) { self.finish(slot, code); } continue; }
                Err(_) => { self.finish(slot, 1); continue; }
                Ok(None) => {}
            }
            let Some(work) = session.work.as_ref() else { continue };
            let result = match work.result.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => continue,
                Err(TryRecvError::Disconnected) => Err(io::Error::other("host control stopped")),
            };
            // Drain bytes written synchronously by redraw before assigning its output to the new epoch.
            if matches!(work.action, Action::Attach { .. }) { self.drain_pty(slot); }
            self.complete(slot, result);
        }
    }

    fn complete(&mut self, slot: SessionId, result: io::Result<Report>) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let work = session.work.take().unwrap();
        let report = match result {
            Ok(report) => {
                if report.ok { session.report = report.clone(); }
                Ok(report)
            }
            Err(_) => Err("Pi host control unavailable or timed out".to_string()),
        };
        // Input typed into a napped host while other work was in flight still needs its wake.
        if work.client.is_some() && session.report.renderer == "napped" && !session.input.is_empty() && session.quit.is_none() {
            let _ = session.start(None, Action::Control, "wake");
        }
        let Some(id) = work.client else { return };
        let Some(client) = self.clients.get_mut(&id) else { return };
        if matches!(work.action, Action::Attach { .. }) { client.pending_attach = false; }
        let report = match report {
            Ok(report) if report.ok => report,
            Ok(report) => { self.error(id, report.reason.as_deref().unwrap_or("Pi host refused operation")); return; }
            Err(error) => { self.error(id, error); return; }
        };
        match work.action {
            Action::Attach { size, redraw, bytes, overflow } => {
                if client.closing || overflow || client.queued + bytes.div_ceil(3) * 4 + redraw.len() * 80 + 256 > OUTPUT_LIMIT {
                    self.error(id, "redraw output exceeded attachment limit");
                    return;
                }
                if session.quit.is_some() || session.pty_closed || session.pty.resize(size).is_err() {
                    self.error(id, "Pi host is no longer attachable");
                    return;
                }
                self.release(slot, Some("replaced"));
                let epoch = self.grant(id, slot);
                for bytes in redraw { self.output(Writer { client: id, epoch }, &bytes); }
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
        if let Some(work) = session.work.take() && let Some(id) = work.client {
            if let Some(client) = self.clients.get_mut(&id) { client.pending_attach = false; }
            self.error(id, "Pi host exited during request");
        }
        if let Some(writer) = session.writer.take() && let Some(client) = self.clients.get_mut(&writer.client) {
            client.attachment = None;
            client.send(json!({"op":"exit","code":code}), None);
        }
        if let Some(quit) = session.quit.take() && let Some(client) = quit.client {
            self.send(client, json!({"op":"ok","id":session.id,"forced":quit.forced,"code":code}));
        }
        drop(session.pty);
        let _ = fs::remove_file(session.control);
    }
}

fn size(frame: &Value) -> Result<Size, String> {
    let size: Size = serde_json::from_value(frame.clone()).map_err(|_| "invalid terminal size")?;
    if !size.valid() { return Err("invalid terminal size".into()); }
    Ok(size)
}
