//! A shard process running several sessions: one Node worker each (host/worker-host.mjs), or all on
//! one thread (host/shared-host.mjs). Both speak the same control protocol.
use super::host::{self, Host, Model, Prepared};
use crate::idle::Update;
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, BufRead, BufReader, PipeWriter, Read},
    os::{
        fd::AsRawFd,
        unix::{
            net::{SocketAddr, UnixStream},
            process::CommandExt,
        },
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    thread,
    time::{Duration, Instant},
};

/// A starting host that reports nothing for this long is taken as hung. The shared host reports progress while it
/// loads Pi (host/start-progress.mjs), which a cold first start of a new install needs well over this for.
const START_TIMEOUT: Duration = Duration::from_secs(10);
/// Shortens START_TIMEOUT, in milliseconds, so tests of a hung or slow start need not wait it out.
const START_TIMEOUT_VAR: &str = "LIGHT_TEST_START_TIMEOUT_MS";
/// However steadily it reports progress, a host that does not listen within this is reported.
const START_LIMIT: Duration = Duration::from_secs(120);
/// How long a session's spawn may wait on a running shard: a shared host answers between other sessions' work,
/// and a session loading its extensions holds it for seconds, longer under load. Giving up loses the session.
const SPAWN_TIMEOUT: Duration = Duration::from_secs(60);
/// The shard's end of its lifeline, which reaches end of file once lightd is gone, however it died.
const LIFELINE_FD: libc::c_int = 3;
/// How long a cut-off may take to answer: the watchdog answers within about 4 s (host/stall-watch.mjs), its 3.5 s
/// deadline and the 0.5 s a termination sent just before it has to land, with the rest as slack for a loaded machine.
const CUT_TIMEOUT: Duration = Duration::from_secs(6);
/// How long a hung-up shard may take to end its sessions: the hosts' own 5 s deadline, and a second to exit.
pub const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(6);

pub(super) struct Shard {
    child: Child,
    /// Whether `exited` has reaped the shard: its pid, and with it the group it led, may then be someone else's.
    reaped: bool,
    pub control: PathBuf,
    /// Listening on `control`; until then the broker holds the shard's sessions (see `poll`).
    pub ready: bool,
    model: Model,
    started: Instant,
    /// How long it may report nothing before it is taken as hung.
    timeout: Duration,
    deadline: Instant,
    lifeline: Option<PipeWriter>,
    /// A message per line the host writes to stdout while it starts.
    progress: Receiver<()>,
    /// The host wrote `retire` on stdout: it holds what its closed sessions left behind, so it takes no new
    /// sessions and stops once its last one ends (host/shared-host.mjs).
    retiring: Arc<AtomicBool>,
}

impl Shard {
    pub fn start(host: &Host, control: PathBuf) -> io::Result<Self> {
        host.present(&host.script)?;
        SocketAddr::from_pathname(&control)?;
        let mut command = Command::new(&host.node);
        // The shared host's extension isolation (host/isolate/index.mjs) needs these Node flags.
        if host.model == Model::Shared {
            command.args([
                "--experimental-vm-modules",
                "--experimental-import-meta-resolve",
                "--no-warnings=ExperimentalWarning",
                // A cut-off leaves Node's async id stack unbalanced (host/stall-watch.mjs), which these checks abort on.
                "--no-force-async-hooks-checks",
            ]);
        }
        // Its own process group: a terminal signal aimed at lightd does not reach the sessions.
        command
            .arg(&host.script)
            .env_clear()
            .env("LIGHT_HOST_CONTROL", &control)
            .env("LIGHT_HOST_CLAIMS", "1")
            .env("LIGHT_HOST_LIFELINE", LIFELINE_FD.to_string())
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        if let Some(mb) = host.heap_mb {
            command.env("LIGHT_WORKER_HEAP_MB", mb.to_string());
        }
        // The shared host's on-disk transform cache (host/isolate/transform.mjs); the scrubbed environment has
        // no HOME or XDG_CACHE_HOME for the host to find a per-user directory itself.
        if let Some(dir) = crate::vm_cache_dir() {
            command.env("LIGHT_VM_CACHE", dir);
        }
        // Shorten when a session moves to its own process (host/harm.mjs), for tests.
        for key in ["LIGHT_TEST_HARM_LIMIT", "LIGHT_TEST_STUCK_MS"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        // Both ends are close-on-exec, so only this shard inherits the read end and no other process the write end.
        // macOS sets that flag just after pipe(), so lightd must keep spawning from its main thread only.
        let (reader, lifeline) = io::pipe()?;
        let fd = reader.as_raw_fd();
        unsafe {
            command.pre_exec(move || {
                // dup2 onto itself would leave FD_CLOEXEC set, losing the descriptor at exec.
                let result = if fd == LIFELINE_FD {
                    libc::fcntl(fd, libc::F_SETFD, 0)
                } else {
                    libc::dup2(fd, LIFELINE_FD)
                };
                if result == -1 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        // Not waited for here: the shared host loads Pi before it listens, seconds the broker keeps serving through.
        let mut child = command.spawn()?;
        let stdout = child.stdout.take().expect("piped stdout");
        let (sender, progress) = mpsc::sync_channel(1);
        let retiring = Arc::new(AtomicBool::new(false));
        let retire = retiring.clone();
        // Read to the end, after start too, so the host never blocks on a full pipe.
        thread::Builder::new()
            .name("light-shard-stdout".into())
            .spawn(move || {
                for line in BufReader::new(stdout).split(b'\n') {
                    if line.is_ok_and(|line| line == b"retire") {
                        retire.store(true, Ordering::Relaxed);
                    }
                    let _ = sender.try_send(());
                }
            })?;
        let started = Instant::now();
        let timeout = std::env::var(START_TIMEOUT_VAR)
            .ok()
            .and_then(|millis| millis.parse().ok())
            .map_or(START_TIMEOUT, Duration::from_millis);
        Ok(Self {
            child,
            reaped: false,
            control,
            ready: false,
            model: host.model,
            started,
            timeout,
            deadline: started + timeout,
            lifeline: Some(lifeline),
            progress,
            retiring,
        })
    }

    /// Whether the shard listens yet; an error once it has reported no progress for its start timeout, or not
    /// listened within START_LIMIT.
    pub fn poll(&mut self) -> io::Result<bool> {
        if self.ready || UnixStream::connect(&self.control).is_ok() {
            self.ready = true;
            return Ok(true);
        }
        let now = Instant::now();
        if self.progress.try_iter().count() > 0 {
            self.deadline = (now + self.timeout).min(self.started + START_LIMIT);
        }
        if now >= self.deadline {
            return Err(io::Error::other(format!(
                "{} host did not start; see lightd-{}.log",
                self.model.name(),
                crate::release()
            )));
        }
        Ok(false)
    }

    pub fn model(&self) -> Model {
        self.model
    }

    pub fn retiring(&self) -> bool {
        self.retiring.load(Ordering::Relaxed)
    }

    /// Takes no new sessions from now on, as when the host asks to retire.
    pub fn retire(&self) {
        self.retiring.store(true, Ordering::Relaxed);
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    /// The shard's exit status once it has died; signals map to 128 + signal like a shell.
    pub fn exited(&mut self) -> Option<i32> {
        use std::os::unix::process::ExitStatusExt;
        let status = self.child.try_wait();
        self.reaped |= !matches!(status, Ok(None));
        match status {
            Ok(None) => None,
            Ok(Some(status)) => Some(status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0))),
            Err(_) => Some(1),
        }
    }

    /// Kills the shard and everything in its group: the processes its extensions started would otherwise outlive
    /// it, adopted by init. The group is its own (see `start`), and is only signalled while the shard is unreaped.
    pub fn kill(&mut self) {
        if !self.reaped {
            unsafe { libc::kill(-(self.child.id() as libc::pid_t), libc::SIGKILL) };
        }
        let _ = self.child.kill();
    }

    /// Has the shard shut down as if lightd had died, ending its sessions through Pi.
    pub fn hang_up(&mut self) {
        self.lifeline = None;
    }

    /// Starts a session in this shard and connects its terminal and exit reports, off the broker's loop: the
    /// host answers between other sessions' work, and a session loading its extensions holds the host for
    /// seconds. The result arrives on the returned channel by SPAWN_TIMEOUT. A session given up on (the
    /// channel dropped, or the handshake failed) is killed in the host after its spawn, so the host runs no
    /// session the broker does not know.
    pub fn spawn(&self, id: &str, launch: &Prepared, argv: &[String]) -> io::Result<Receiver<io::Result<Remote>>> {
        let (control, id, model) = (self.control.clone(), id.to_owned(), self.model);
        let request = json!({"op":"spawn", "session":id, "args":argv, "cwd":launch.cwd,
            "env":launch.env, "columns":launch.size.cols, "rows":launch.size.rows});
        // A rendezvous, so a result the broker never takes counts as given up on.
        let (sender, receiver) = mpsc::sync_channel(0);
        thread::Builder::new().name("light-shard-spawn".into()).spawn(move || {
            let deadline = Instant::now() + SPAWN_TIMEOUT;
            let result = handshake(&control, &id, &request, deadline, model);
            let failed = result.is_err();
            let timed_out = matches!(&result, Err(error) if error.kind() == io::ErrorKind::TimedOut);
            if sender.send(result).is_err() || failed {
                let kill = json!({"op":"kill", "session":id});
                // A spawn that timed out may still reach the host after this kill, which then finds no session.
                for retry in 0..if timed_out { 3 } else { 1 } {
                    if retry > 0 {
                        thread::sleep(Duration::from_secs(1));
                    }
                    match host::exchange_by(&control, &kill, Instant::now() + SPAWN_TIMEOUT) {
                        Ok(reply) if reply["ok"] != true => continue,
                        _ => break,
                    }
                }
            }
        })?;
        Ok(receiver)
    }

    /// Asks the shared host's watchdog to cut off session `id`, if a stall of its holds the host (host/stall-watch.mjs).
    /// The reply arrives on the returned channel, off the broker's loop: `{cut}`, `{idle}` when nothing stalls, `{busy,
    /// extension}` when another session's stall does, `{pending}` while another cut-off runs, `{stuck: reason}` when it
    /// cannot be cut off. None for other models.
    pub fn cut(&self, id: &str) -> Option<Receiver<io::Result<Value>>> {
        if self.model != Model::Shared {
            return None;
        }
        let (socket, request) = (cut_socket(&self.control), json!({"op":"cut", "session":id}));
        let (sender, receiver) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("light-shard-cut".into())
            .spawn(move || {
                let _ = sender.send(host::exchange_by(&socket, &request, Instant::now() + CUT_TIMEOUT));
            })
            .ok()?;
        Some(receiver)
    }
}

/// The spawn, wait and attach requests that start session `id`, each on its own connection, by `deadline`.
fn handshake(control: &Path, id: &str, request: &Value, deadline: Instant, model: Model) -> io::Result<Remote> {
    let reply = host::exchange_by(control, request, deadline)?;
    if reply["ok"] != true {
        return Err(io::Error::other(
            reply["reason"]
                .as_str()
                .map_or_else(|| format!("{} host refused spawn", model.name()), str::to_owned),
        ));
    }
    // Ask for the exit report before attaching: the host has the wait request before any input that ends the
    // session, which would otherwise race it and leave the wait for an unknown session.
    let wait = host::connect(control, &json!({"op":"wait", "session":id}), deadline)?;
    wait.set_read_timeout(None)?;
    let stream = host::connect(control, &json!({"op":"attach", "session":id}), deadline)?;
    // The reply is one line; read it a byte at a time so terminal bytes after it stay in the socket.
    let mut line = Vec::new();
    let mut byte = [0];
    while byte[0] != b'\n' {
        if (&stream).read(&mut byte).map_err(host::timed_out)? == 0 || line.len() > 4096 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        line.push(byte[0]);
    }
    if serde_json::from_slice::<Value>(&line).map_err(io::Error::other)?["ok"] != true {
        return Err(io::Error::other(format!("{} host refused attach", model.name())));
    }
    stream.set_read_timeout(None)?;
    stream.set_nonblocking(true)?;
    let (sender, events) = mpsc::channel();
    let (steps, progress) = mpsc::channel();
    thread::Builder::new().name("light-shard-wait".into()).spawn(move || {
        for line in BufReader::new(wait).lines() {
            let Ok(value) = line.and_then(|line| serde_json::from_str::<Value>(&line).map_err(io::Error::other)) else {
                break;
            };
            if let Some(claim) = host::claim(&value) {
                if sender.send(Event::Claim(claim)).is_err() {
                    break;
                }
                continue;
            }
            if let Some(update) = host::activity(&value) {
                if sender.send(Event::Activity(update)).is_err() {
                    break;
                }
                continue;
            }
            if let Some(command) = host::program_resume(&value) {
                if sender.send(Event::ProgramResume(command)).is_err() {
                    break;
                }
                continue;
            }
            if let Some(step) = host::step(&value) {
                // Only a client watching the start wants these.
                let _ = steps.send(step);
                continue;
            }
            if host::warn(&value) {
                continue;
            }
            if let Some(message) = value["move"]["message"].as_str() {
                let to = Move {
                    message: message.into(),
                    restart: value["move"]["restart"] == true,
                };
                if sender.send(Event::Move(to)).is_err() {
                    break;
                }
                continue;
            }
            let event = match (&value["relaunch"], value["exitCode"].as_i64()) {
                (Value::Object(relaunch), _) => match (
                    relaunch.get("session").and_then(Value::as_str),
                    serde_json::from_value(relaunch["args"].clone()),
                ) {
                    (Some(session), Ok(args)) => Event::Relaunch(session.into(), args),
                    _ => continue,
                },
                (_, Some(code)) => Event::Exit(
                    code as i32,
                    value["moved"] == true,
                    value["reason"].as_str().map(str::to_owned),
                    host::resume(&value["relocated"]),
                ),
                _ => Event::Exit(1, false, None, None),
            };
            if sender.send(event).is_err() {
                break;
            }
        }
    })?;
    Ok(Remote {
        stream,
        events,
        progress,
        relaunch: None,
        claims: Vec::new(),
        activity: Vec::new(),
        program_resume: None,
        moving: None,
        exit: None,
        reason: None,
        relocated: None,
        left: false,
    })
}

impl Drop for Shard {
    fn drop(&mut self) {
        // Only an empty or dead shard is dropped while lightd runs, so nothing graceful is lost.
        self.kill();
        let _ = self.child.wait();
        let _ = fs::remove_file(&self.control);
        let _ = fs::remove_file(cut_socket(&self.control));
    }
}

/// Where the shared host's watchdog takes cut-off requests.
fn cut_socket(control: &Path) -> PathBuf {
    let mut path = control.as_os_str().to_owned();
    path.push(".cut");
    path.into()
}

/// A host's ask to reopen a session elsewhere from its session file, once lightd has ended it there.
pub(super) struct Move {
    /// What the session's terminal shows once it is reopened.
    pub message: String,
    /// Into a shard that takes sessions, as it was, rather than into its own process: the host lost work the
    /// session was waiting on (host/shared-host.mjs, cutOff), and retires.
    pub restart: bool,
}

enum Event {
    Relaunch(PathBuf, Vec<String>),
    Claim(host::Claim),
    /// What the host says the session is doing now.
    Activity(Update),
    /// How the terminal resumes the session now (`host::program_resume`).
    ProgramResume(Value),
    Move(Move),
    /// The exit code, and whether the session ended for the move it asked for.
    /// The exit code, whether the session ended for the move it asked for, and the host's reason if it gave one.
    Exit(i32, bool, Option<String>, Option<host::Resume>),
}

/// One session in a shard: its terminal connection and what its host reported about it.
pub(super) struct Remote {
    pub stream: UnixStream,
    events: Receiver<Event>,
    /// The extensions the session loads as it starts.
    pub progress: Receiver<host::Step>,
    /// The session file and argv that resume this session, once Pi has one.
    pub relaunch: Option<(PathBuf, Vec<String>)>,
    claims: Vec<host::Claim>,
    activity: Vec<Update>,
    /// The latest the host said of how the terminal resumes the session, until taken.
    program_resume: Option<Value>,
    /// The move the host asks for (host/harm.mjs, host/shared-host.mjs), until taken.
    moving: Option<Move>,
    exit: Option<i32>,
    /// It ended for the move it asked for (lightd ended it, or a cut-off did), not by itself.
    pub left: bool,
    /// Why the host said the session ended, if it said.
    pub reason: Option<String>,
    /// How to reopen it, if it exited because lightd's relocation committed (whether or not the answer got through).
    pub relocated: Option<host::Resume>,
}

impl Remote {
    /// The exit code once the session's worker has exited.
    pub fn exit_code(&mut self) -> Option<i32> {
        while self.exit.is_none() {
            match self.events.try_recv() {
                Ok(Event::Relaunch(session, args)) => self.relaunch = Some((session, args)),
                Ok(Event::Claim(claim)) => self.claims.push(claim),
                Ok(Event::Activity(update)) => self.activity.push(update),
                Ok(Event::ProgramResume(command)) => self.program_resume = Some(command),
                Ok(Event::Move(message)) => self.moving = Some(message),
                Ok(Event::Exit(code, left, reason, relocated)) => {
                    self.reason = reason;
                    self.relocated = relocated;
                    (self.exit, self.left) = (Some(code), left);
                }
                // A lost wait means the shard died; its sessions are relaunched, not exited.
                Err(TryRecvError::Empty | TryRecvError::Disconnected) => break,
            }
        }
        self.exit
    }

    /// The session files the host has claimed since last asked.
    pub fn claims(&mut self) -> Vec<host::Claim> {
        self.exit_code();
        std::mem::take(&mut self.claims)
    }

    /// What the host has said the session is doing since last asked, in order.
    pub fn activity(&mut self) -> Vec<Update> {
        self.exit_code();
        std::mem::take(&mut self.activity)
    }

    /// How the terminal resumes the session, if the host has said anew since last asked.
    pub fn program_resume(&mut self) -> Option<Value> {
        self.exit_code();
        self.program_resume.take()
    }

    /// The move the host asks for, once, if it has since last asked.
    pub fn moving(&mut self) -> Option<Move> {
        self.exit_code();
        self.moving.take()
    }

    /// The session file and relaunch argv the host last reported, if the file is on disk: the way to reopen a session
    /// whose host exited without saying (relocation's fallback).
    pub fn resume_point(&mut self) -> Option<(PathBuf, Vec<String>)> {
        self.exit_code();
        self.relaunch
            .clone()
            .filter(|(session, _)| Path::new(session).is_file())
    }

    /// The relaunch argv, if the session has a file on disk to resume from.
    pub fn resumable(&mut self) -> Option<&[String]> {
        self.exit_code();
        self.relaunch
            .as_ref()
            .filter(|(session, _)| Path::new(session).is_file())
            .map(|(_, args)| args.as_slice())
    }
}
