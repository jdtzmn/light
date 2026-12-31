use super::{private, pty::Size};
use crate::idle::{State, Update};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    os::unix::{
        fs::PermissionsExt,
        net::{SocketAddr, UnixStream},
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender, SyncSender, TryRecvError},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Deserialize)]
pub(super) struct Launch {
    cwd: PathBuf,
    env: BTreeMap<String, String>,
    argv: Vec<String>,
    #[serde(flatten)]
    pub size: Size,
}

/// A validated launch with the client environment scrubbed.
#[derive(Clone)]
pub(super) struct Prepared {
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub argv: Vec<String>,
    pub size: Size,
}

/// How sessions are hosted: one Node process on its own PTY each, or shared shard processes holding
/// several sessions each, as Node workers (host/worker-host.mjs) or all in one isolate routed by
/// AsyncLocalStorage (host/shared-host.mjs). Both shard kinds speak the same control protocol.
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Model {
    Dedicated,
    Worker,
    Shared,
}

impl Model {
    pub fn parse(name: &str) -> Option<Self> {
        match name {
            "dedicated" => Some(Model::Dedicated),
            "worker" => Some(Model::Worker),
            "shared" => Some(Model::Shared),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Model::Dedicated => "dedicated",
            Model::Worker => "worker",
            Model::Shared => "shared",
        }
    }
}

pub(super) struct Host {
    pub node: PathBuf,
    pub script: PathBuf,
    /// The dedicated host script, which a shared lightd runs for a session it moves out of its shard.
    pub dedicated: PathBuf,
    pub model: Model,
    pub per_shard: usize,
    /// The worker heap of the shards started next, in MB; None leaves the host's default.
    pub heap_mb: Option<u64>,
    /// This release's installed directory, held for as long as lightd runs (see `hold_release`).
    _release: Option<fs::File>,
    /// lightd's log says once that the host files are gone (see `present`).
    gone: AtomicBool,
}

/// The files a host starts from were removed under this lightd, as `brew upgrade` deletes the release a running
/// lightd started from: a host started now would fail to load them.
#[derive(Debug)]
struct Removed(String);

impl std::fmt::Display for Removed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Removed {}

/// Whether `error` is `Host::present` finding the host files gone.
pub(super) fn removed(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<Removed>())
}

impl Host {
    pub fn resolve() -> io::Result<Self> {
        let model = match env::var("LIGHT_HOST_MODEL") {
            Err(env::VarError::NotPresent) => Model::parse(crate::config::DEFAULT_MODEL),
            value => value.ok().and_then(|name| Model::parse(&name)),
        }
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "LIGHT_HOST_MODEL must be worker, shared or dedicated",
            )
        })?;
        let per_shard = match env::var("LIGHT_SESSIONS_PER_HOST") {
            Err(env::VarError::NotPresent) => crate::config::default_sessions_per_host(model.name()),
            value => value
                .ok()
                .and_then(|value| value.parse().ok())
                .filter(|&count| count > 0)
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "LIGHT_SESSIONS_PER_HOST must be a positive count",
                    )
                })?,
        };
        let heap_mb = match env::var("LIGHT_WORKER_HEAP_MB") {
            Err(env::VarError::NotPresent) => None,
            value => Some(
                value
                    .ok()
                    .and_then(|value| value.parse().ok())
                    .filter(|&mb| mb > 0)
                    .ok_or_else(|| {
                        io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "LIGHT_WORKER_HEAP_MB must be a positive count",
                        )
                    })?,
            ),
        };
        // Before the scripts are found: an install waits for this, or this for the install.
        let release = hold_release()?;
        let mut host = Self::new(model, per_shard, heap_mb)?;
        host._release = release;
        Ok(host)
    }

    /// Applies new settings to the hosts started from now on; the old ones stay as they were if any is unusable.
    pub fn reconfigure(&mut self, model: Model, per_shard: usize, heap_mb: Option<u64>) -> io::Result<()> {
        if model != self.model {
            let mut host = Self::new(model, per_shard, heap_mb)?;
            host._release = self._release.take();
            *self = host;
        } else {
            (self.per_shard, self.heap_mb) = (per_shard, heap_mb);
        }
        Ok(())
    }

    fn new(model: Model, per_shard: usize, heap_mb: Option<u64>) -> io::Result<Self> {
        let mut node = node()?;
        // The project host owns the pinned dependency; cwd and the client PATH do not select it.
        let (variable, default) = match model {
            Model::Dedicated => ("LIGHT_PI_HOST", "host/light-host.mjs"),
            Model::Worker => ("LIGHT_WORKER_HOST", "host/worker-host.mjs"),
            Model::Shared => ("LIGHT_SHARED_HOST", "host/shared-host.mjs"),
        };
        let dedicated = script("LIGHT_PI_HOST", "host/light-host.mjs")?;
        let script = script(variable, default)?;
        // Shards are launched with a scrubbed environment, so they need the real executable, not a shim.
        // An explicit LIGHT_NODE is taken as given, and dedicated hosts run in the client's environment.
        if model != Model::Dedicated && env::var_os("LIGHT_NODE").is_none() {
            match executable(&node, PROBE_TIMEOUT) {
                Ok(real) => node = real,
                Err(error) => eprintln!(
                    "lightd: could not resolve {} to its executable ({error}); shards will launch it directly. Set LIGHT_NODE to an absolute path if they fail to start",
                    node.display()
                ),
            }
        }
        Ok(Self {
            node,
            script,
            dedicated,
            model,
            per_shard,
            heap_mb,
            _release: None,
            gone: AtomicBool::new(false),
        })
    }

    pub fn prepare(&self, launch: Launch) -> io::Result<Prepared> {
        if !launch.cwd.is_absolute()
            || !launch.size.valid()
            || launch.argv.iter().any(|arg| arg.contains('\0'))
            || launch
                .env
                .iter()
                .any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0'))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid launch cwd, argv, environment, or terminal size",
            ));
        }
        let env: BTreeMap<_, _> = launch
            .env
            .into_iter()
            .filter(|(key, _)| {
                !matches!(key.as_str(), "OSC7577_TOKEN" | "NODE_OPTIONS" | "NODE_PATH")
                    && !["LIGHT_", "LD_", "DYLD_"].iter().any(|prefix| key.starts_with(prefix))
            })
            .collect();
        Ok(Prepared {
            cwd: launch.cwd,
            env,
            argv: launch.argv,
            size: launch.size,
        })
    }

    /// Fails, before a host is started from `script`, when it or Node is gone, saying how to get past this lightd. A
    /// host started from a removed file would only print Node's raw "Cannot find module" trace. Hosts already
    /// running keep their loaded code, so their sessions run on.
    pub fn present(&self, script: &Path) -> io::Result<()> {
        let (missing, what) = if !self.node.exists() {
            (self.node.as_path(), format!("Node at {}", self.node.display()))
        } else if !script.exists() {
            (script, format!("Light {}", crate::release()))
        } else {
            return Ok(());
        };
        if !self.gone.swap(true, Ordering::Relaxed) {
            eprintln!(
                "lightd: {} is gone; new hosts cannot start, so new sessions, moves and crash relaunches fail until this lightd exits",
                missing.display()
            );
        }
        Err(io::Error::new(io::ErrorKind::NotFound, Removed(gone_message(&what))))
    }

    /// The dedicated host for one session, to run on its own PTY.
    pub fn command(&self, launch: &Prepared, argv: &[String], control: &Path) -> io::Result<Command> {
        self.present(&self.dedicated)?;
        SocketAddr::from_pathname(control)?;
        let mut command = Command::new(&self.node);
        command
            .arg(&self.dedicated)
            .args(argv)
            .current_dir(&launch.cwd)
            .env_clear()
            .envs(&launch.env)
            .env("LIGHT_HOST_CONTROL", control)
            // The broker reads this host's session-file claims (host/session-claim.mjs).
            .env("LIGHT_HOST_CLAIMS", "1");
        Ok(command)
    }
}

/// The host installed beside the binary (`<prefix>/bin/lightd` → `<prefix>/share/light/<release>/host`), else this checkout's.
/// Stock Pi as the dedicated host runs it, for the commands that bypass the broker.
pub fn pi_command() -> io::Result<Command> {
    let mut command = Command::new(node()?);
    command.arg(script("LIGHT_PI_HOST", "host/light-host.mjs")?);
    // Inside a Light session these would turn the host script back into a managed host.
    for key in ["LIGHT_HOST_CONTROL", "LIGHT_HOST_CLAIMS", "OSC7577_TOKEN"] {
        command.env_remove(key);
    }
    Ok(command)
}

/// Why no host can start once `what` (this release, or its Node) was removed under lightd, worded as `light` words a
/// lightd from another release: the `light` installed now runs its own lightd.
fn gone_message(what: &str) -> String {
    format!(
        "{what} was removed (upgraded?) while this lightd ran; `light -r` resumes sessions with the Light installed now, and `pkill -x lightd` stops this lightd (its sessions quit as with /quit)"
    )
}

fn node() -> io::Result<PathBuf> {
    match env::var_os("LIGHT_NODE") {
        Some(path) => checked_path(&PathBuf::from(path), true),
        None => env::var_os("PATH")
            .iter()
            .flat_map(env::split_paths)
            .find_map(|dir| checked_path(&dir.join("node"), true).ok())
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    "no daemon Node executable; set LIGHT_NODE to an absolute path",
                )
            }),
    }
}

fn script(variable: &str, default: &str) -> io::Result<PathBuf> {
    checked_path(
        &env::var_os(variable)
            .map(PathBuf::from)
            .unwrap_or_else(|| default_script(env::current_exe().and_then(fs::canonicalize).ok(), default)),
        false,
    )
}

/// How long the launcher gets to report its executable before lightd falls back to the launcher itself.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// The executable behind a `node` launcher (a version-manager shim, say), as `process.execPath` reports it.
/// Shards run with a scrubbed environment, so a launcher that needs PATH or HOME to find its real Node
/// only works where this runs: lightd's own environment.
fn executable(launcher: &Path, timeout: Duration) -> io::Result<PathBuf> {
    let mut child = Command::new(launcher)
        .args(["-p", "process.execPath"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let stdout = child.stdout.take().expect("piped stdout");
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let mut output = Vec::new();
        let _ = stdout.take(4096).read_to_end(&mut output);
        let _ = sender.send(output);
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "did not report its executable in time",
            ));
        }
        thread::sleep(Duration::from_millis(10));
    };
    if !status.success() {
        return Err(io::Error::other(format!("exited with {status}")));
    }
    let output = receiver
        .recv_timeout(Duration::from_secs(1))
        .map_err(|_| io::Error::other("did not close its output"))?;
    let line = String::from_utf8(output)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "reported a non-UTF-8 path"))?;
    let line = line.strip_suffix('\n').unwrap_or(&line);
    if line.is_empty() || line.contains(['\n', '\0']) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "did not report a single path",
        ));
    }
    checked_path(Path::new(line), true)
}

/// This release's directory installed beside the binary, `<prefix>/share/light/<release>`, if there is one. A lightd
/// only ever runs its own release's host: never the files of a release installed after it started.
fn installed(exe: Option<PathBuf>) -> Option<PathBuf> {
    let dir = exe?.parent()?.parent()?.join("share/light").join(crate::release());
    dir.is_dir().then_some(dir)
}

fn default_script(exe: Option<PathBuf>, default: &str) -> PathBuf {
    installed(exe)
        .map(|dir| dir.join(default))
        .filter(|path| path.is_file())
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join(default))
}

/// Holds this release's installed directory shared for as long as lightd runs, so `lightd install` never prunes
/// the host files its new shards and crash relaunches start from.
fn hold_release() -> io::Result<Option<fs::File>> {
    let Some(dir) = installed(env::current_exe().and_then(fs::canonicalize).ok()) else {
        return Ok(None);
    };
    loop {
        let held = fs::File::open(&dir)?;
        crate::install::flock(&held, libc::LOCK_SH)?;
        // A reinstall that swapped the directory while this waited leaves this holding the one it replaced.
        if crate::install::same(&held.metadata()?, &fs::metadata(&dir)?) {
            return Ok(Some(held));
        }
    }
}

fn checked_path(path: &Path, executable: bool) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "daemon launcher requires absolute paths",
        ));
    }
    let path = path.canonicalize()?;
    let metadata = fs::metadata(&path)?;
    if !metadata.is_file() || (executable && metadata.permissions().mode() & 0o111 == 0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid daemon launcher file",
        ));
    }
    Ok(path)
}

/// The session file and the arguments that reopen it.
#[derive(Clone, Deserialize)]
pub(super) struct Resume {
    pub session: String,
    pub args: Vec<String>,
}

#[derive(Clone, Deserialize)]
pub(super) struct Report {
    pub ok: bool,
    #[serde(default)]
    pub renderer: String,
    #[serde(default)]
    pub activity: String,
    /// Pi has started its terminal (before it has finished starting up).
    #[serde(default)]
    pub drawing: bool,
    pub reason: Option<String>,
    /// The answer to a `relocate` probe: the session is at an idle point and `resume` reopens it.
    #[serde(default)]
    pub idle: bool,
    /// With `idle`: the host also quit the session, in the same step, as the request asked.
    #[serde(default)]
    pub committed: bool,
    /// The host process says the session is gone (not that it refused): it may have quit for a move.
    #[serde(default)]
    pub gone: bool,
    /// The bytes of input the host has read (with `busy` "input is on its way", to compare with what lightd sent).
    #[serde(default)]
    pub input: Option<u64>,
    /// Whether Pi is reading its stdin (with "input is on its way"): a count that stays behind while it is not is no
    /// sign that a byte was eaten.
    #[serde(default)]
    pub flowing: bool,
    /// Why the session is not at an idle point yet.
    #[serde(default)]
    pub busy: Option<String>,
    #[serde(default)]
    pub resume: Option<Resume>,
    /// Why a napped host woke itself, while it stays awake from that wake: Pi asked to draw (`agent`, `dialog`,
    /// `notice`, `widget` or `render`; the last two with nothing else behind them are the extensions that tick).
    pub woke: Option<String>,
    /// A shared host's's tally of the event-loop stalls this session caused (host/shared-host.mjs).
    pub blocked: Option<Value>,
    /// What the host says the session is doing, its latest [`Update`] (see [`feed`]); absent from a host that
    /// sends none.
    pub feed: Option<Value>,
}

type Request = (Value, Option<SyncSender<io::Result<Report>>>);

/// A session's control requests, made in order on one thread so a resize lands before the redraw after it.
pub(super) struct Control {
    session: Option<String>,
    requests: Sender<Request>,
}

impl Control {
    /// Requests go to `path`, naming `session` when the host there runs several.
    pub fn new(path: PathBuf, session: Option<String>) -> io::Result<Self> {
        let (requests, receiver) = mpsc::channel::<Request>();
        thread::Builder::new()
            .name("light-host-control".into())
            .spawn(move || {
                for (request, reply) in receiver {
                    // Out of descriptors, a request that quits or kills the session is what frees some.
                    let report = super::reserve::borrow(|| exchange(&path, &request))
                        .and_then(|value| serde_json::from_value(value).map_err(io::Error::other));
                    match (reply, report) {
                        (Some(reply), report) => {
                            let _ = reply.send(report);
                        }
                        (None, Err(error)) => eprintln!("lightd: {request} to {} failed: {error}", path.display()),
                        (None, Ok(_)) => {}
                    }
                }
            })?;
        Ok(Self { session, requests })
    }

    fn body(&self, mut request: Value) -> Value {
        if let Some(session) = &self.session {
            request["session"] = json!(session);
        }
        request
    }

    /// A request that carries more than its op: `extra`'s fields.
    pub fn request_with(&self, op: &str, mut extra: Value) -> io::Result<Receiver<io::Result<Report>>> {
        extra["op"] = json!(op);
        let (sender, receiver) = mpsc::sync_channel(1);
        self.requests
            .send((self.body(extra), Some(sender)))
            .map_err(|_| io::Error::other("host control stopped"))?;
        Ok(receiver)
    }

    /// Fire and forget, still in order with the other requests.
    pub fn notify(&self, request: Value) {
        if self.requests.send((self.body(request), None)).is_err() {
            eprintln!("lightd: host control stopped; a notification was lost");
        }
    }
}

/// Pi flags that take the next argument whatever it is.
pub const PI_VALUE_FLAGS: [&str; 22] = [
    "--provider",
    "--model",
    "--api-key",
    "--system-prompt",
    "--append-system-prompt",
    "--name",
    "-n",
    "--session",
    "--session-id",
    "--fork",
    "--session-dir",
    "--models",
    "--tools",
    "-t",
    "--exclude-tools",
    "-xt",
    "--thinking",
    "--extension",
    "-e",
    "--skill",
    "--prompt-template",
    "--theme",
];

/// A host's report that its Pi opened a session file, `{"claim":{serial, file, attach, keep}}`. The broker answers
/// `{"op":"claimed", serial, owner}`, owner naming the live session that already has the file, if one does, as
/// `{number, id}`; both are null for a session of another lightd that does not say which it is. With
/// `attach` (the file Pi opened as it started), the claiming session's client is refused. A claim replaces
/// the files the session holds, unless `keep` (a switch not yet made) adds to them.
pub(super) struct Claim {
    pub serial: u64,
    pub file: PathBuf,
    pub attach: bool,
    pub keep: bool,
}

pub(super) fn claim(line: &Value) -> Option<Claim> {
    let claim = &line["claim"];
    Some(Claim {
        serial: claim["serial"].as_u64()?,
        file: claim["file"]
            .as_str()
            .filter(|file| Path::new(file).is_absolute())?
            .into(),
        attach: claim["attach"].as_bool()?,
        keep: claim["keep"].as_bool().unwrap_or(false),
    })
}

/// An extension a starting host is loading, the `index`th of its start: `{"progress":{index, name}}`.
pub(super) type Step = (u64, String);

pub(super) fn step(line: &Value) -> Option<Step> {
    const MAX_NAME: usize = 200;
    let progress = &line["progress"];
    let name = progress["name"].as_str()?.chars().take(MAX_NAME).collect();
    Some((progress["index"].as_u64()?, name))
}

/// A host's account of what its session is doing, `{"activity":{v, epoch, seq, turn, tools, background, tasks, dialog,
/// starting, ui, errors, errored}}`, pushed as it changes and answered in a `status` report's `feed`. Only version 1 is understood: a
/// host that sends another is read as one that sends none, and its session's output is classified instead.
pub(super) fn feed(value: &Value) -> Option<Update> {
    let count = |key: &str| u32::try_from(value[key].as_u64()?).ok();
    (value["v"] == 1).then_some(())?;
    Some(Update {
        epoch: value["epoch"].as_u64()?,
        seq: value["seq"].as_u64()?,
        state: State {
            turn: value["turn"].as_bool()?,
            tools: count("tools")?,
            background: count("background")?,
            // Optional, for a host from before it was sent.
            tasks: value.get("tasks").map_or(Some(0), |_| count("tasks"))?,
            dialog: value["dialog"].as_bool()?,
            // Optional too.
            starting: value["starting"].as_bool().unwrap_or(false),
            ui: value["ui"].as_bool()?,
            errors: count("errors")?,
            // Optional, for a host from before it was sent.
            errored: value["errored"].as_bool().unwrap_or(false),
        },
    })
}

/// How the terminal brings a session back after it restarts, as its host last said (host/program-resume.mjs):
/// `{"programResume":{"command":{argv, cwd}}}`, the command null when there is nothing to resume. lightd only passes it
/// on to the client. A command far past what a report can carry (src/client_resume.rs) counts as none, so that it does
/// not overrun the client's queue.
pub(super) fn program_resume(line: &Value) -> Option<Value> {
    const MAX_COMMAND: usize = 8192;
    let command = line.get("programResume")?.get("command")?;
    let fits = command.to_string().len() <= MAX_COMMAND;
    Some(if fits { command.clone() } else { Value::Null })
}

/// The update in a host's pushed line, if it is one.
pub(super) fn activity(line: &Value) -> Option<Update> {
    feed(&line["activity"])
}

/// Logs a host's `{"warning"}` line, once per lightd: every host would say the same.
pub(super) fn warn(line: &Value) -> bool {
    static WARNED: AtomicBool = AtomicBool::new(false);
    let Some(warning) = line["warning"].as_str() else {
        return false;
    };
    if !WARNED.swap(true, Ordering::Relaxed) {
        eprintln!("lightd: {warning}");
    }
    true
}

/// What a dedicated host reports, streamed from its control socket (`{"op":"events"}`) from when it listens
/// until it exits. Dropping it stops the wait for the host to listen.
pub(super) struct Events {
    pub steps: Receiver<Step>,
    pub claims: Receiver<Claim>,
    /// What the host says the session is doing (see [`activity`]).
    pub activity: Receiver<Update>,
    /// How the terminal resumes the session (see [`program_resume`]).
    pub resumes: Receiver<Value>,
    /// Reasons the host gave for its exit (`{"end": reason}`), before it exits.
    pub ends: Receiver<String>,
    /// How to reopen the session, said when a relocation's commit made the host quit (`{"relocated": {...}}`).
    pub relocated: Receiver<Resume>,
    /// Disconnected once the events thread has read everything the host wrote before it exited.
    pub done: Receiver<()>,
    _session: Sender<()>,
}

pub(super) fn events(path: PathBuf) -> io::Result<Events> {
    // A host loads Pi before it listens; one that takes longer than this never reports.
    const START_TIMEOUT: Duration = Duration::from_secs(60);
    let (sender, claims) = mpsc::channel();
    let (updates, fed) = mpsc::channel();
    let (steps, progress) = mpsc::channel();
    let (ends, end_reasons) = mpsc::channel();
    let (commands, resumes) = mpsc::channel();
    let (said, relocated) = mpsc::channel();
    let (done, events_done) = mpsc::channel::<()>();
    let (session, ended) = mpsc::channel::<()>();
    thread::Builder::new().name("light-host-events".into()).spawn(move || {
        // Dropped when the thread ends, so a waiter hears that everything the host wrote has been read.
        let _done = done;
        let deadline = Instant::now() + START_TIMEOUT;
        let stream = loop {
            match UnixStream::connect(&path) {
                Ok(stream) => break stream,
                // Not listening yet.
                Err(error)
                    if matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused)
                        && Instant::now() < deadline =>
                {
                    // A session that ended before its host listened has nothing to report.
                    if ended.try_recv() != Err(TryRecvError::Empty) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(20));
                }
                Err(error) => return unchecked(&path, &error.to_string()),
            }
        };
        if !private::own_peer(&stream) {
            return unchecked(&path, "not our own host");
        }
        if let Err(error) = writeln!(&stream, "{}", json!({"op":"events"})) {
            return unchecked(&path, &error.to_string());
        }
        for line in BufReader::new(stream).lines() {
            let Ok(line) = line else { break };
            let Ok(line) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if let Some(claim) = claim(&line)
                && sender.send(claim).is_err()
            {
                break;
            }
            if let Some(update) = activity(&line) {
                let _ = updates.send(update);
            }
            if let Some(step) = step(&line) {
                // Only a client watching the start wants these.
                let _ = steps.send(step);
            }
            if let Some(command) = program_resume(&line) {
                let _ = commands.send(command);
            }
            if let Some(resume) = resume(&line["relocated"]) {
                let _ = said.send(resume);
            }
            if let Some(reason) = line["end"].as_str() {
                let _ = ends.send(reason.to_owned());
            }
            warn(&line);
            // Something about this session alone, such as a quit Light had to end (host/controller.mjs).
            if let Some(log) = line["log"].as_str() {
                eprintln!("lightd: {log}");
            }
        }
    })?;
    Ok(Events {
        steps: progress,
        claims,
        activity: fed,
        resumes,
        ends: end_reasons,
        relocated,
        done: events_done,
        _session: session,
    })
}

fn unchecked(path: &Path, reason: &str) {
    eprintln!(
        "lightd: no session file claims from host {}: {reason}; its session is not checked for a second writer",
        path.display()
    );
}

pub(super) fn exchange(path: &Path, request: &Value) -> io::Result<Value> {
    exchange_by(path, request, Instant::now() + Duration::from_secs(2))
}

/// One request and its one-line reply, given up on at `deadline`.
pub(super) fn exchange_by(path: &Path, request: &Value, deadline: Instant) -> io::Result<Value> {
    const MAX_RESPONSE: usize = 4096;
    let mut stream = connect(path, request, deadline)?;
    let mut response = Vec::new();
    let mut bytes = [0; 1024];
    loop {
        stream.set_read_timeout(Some(remaining(deadline)?))?;
        let count = stream.read(&mut bytes).map_err(timed_out)?;
        if count == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "incomplete host response"));
        }
        let line_end = bytes[..count].iter().position(|&byte| byte == b'\n');
        let len = line_end.unwrap_or(count);
        if response.len() + len > MAX_RESPONSE {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "host response is too large"));
        }
        response.extend_from_slice(&bytes[..len]);
        if line_end.is_some() {
            return serde_json::from_slice(&response).map_err(io::Error::other);
        }
    }
}

/// A connection to the host at `path` with `request` sent, reads timing out at `deadline`.
pub(super) fn connect(path: &Path, request: &Value, deadline: Instant) -> io::Result<UnixStream> {
    let mut stream = UnixStream::connect(path)?;
    if !private::own_peer(&stream) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "invalid host socket peer",
        ));
    }
    stream.set_read_timeout(Some(remaining(deadline)?))?;
    stream.set_write_timeout(Some(remaining(deadline)?))?;
    writeln!(stream, "{request}").map_err(timed_out)?;
    Ok(stream)
}

fn remaining(deadline: Instant) -> io::Result<Duration> {
    Some(deadline.saturating_duration_since(Instant::now()))
        .filter(|left| !left.is_zero())
        .ok_or_else(|| timed_out(io::ErrorKind::WouldBlock.into()))
}

/// A socket timeout surfaces as WouldBlock, which reads as "Resource temporarily unavailable (os error 35)".
pub(super) fn timed_out(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::WouldBlock {
        io::Error::new(io::ErrorKind::TimedOut, "host control timed out")
    } else {
        error
    }
}

/// The `resume` a host reports, from the `relocated` of its exit or events line.
pub(super) fn resume(value: &Value) -> Option<Resume> {
    serde_json::from_value(value.clone()).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_feed_reads_tasks_and_takes_a_host_without_them_for_none() {
        let line = json!({"v":1, "epoch":3, "seq":4, "turn":false, "tools":0, "background":0, "tasks":2,
            "dialog":false, "ui":true, "errors":1, "errored":true});
        let update = feed(&line).unwrap();
        assert_eq!((update.epoch, update.seq), (3, 4));
        assert_eq!(
            update.state,
            State {
                tasks: 2,
                ui: true,
                errors: 1,
                errored: true,
                ..State::default()
            }
        );
        let mut older = line.clone();
        older.as_object_mut().unwrap().remove("tasks");
        assert_eq!(feed(&older).unwrap().state.tasks, 0);
        older["tasks"] = json!("two");
        assert_eq!(feed(&older), None, "a word it cannot read is no feed");
    }

    #[test]
    fn a_host_that_does_not_answer_in_time_times_out() {
        let path = env::temp_dir().join(format!("light-exchange-test-{}", std::process::id()));
        let _ = fs::remove_file(&path);
        let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let error = exchange_by(
            &path,
            &json!({"op":"spawn"}),
            Instant::now() + Duration::from_millis(100),
        )
        .unwrap_err();
        drop(listener);
        fs::remove_file(&path).unwrap();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert_eq!(error.to_string(), "host control timed out");
    }

    #[test]
    fn default_script_prefers_the_host_installed_beside_the_binary() {
        let prefix = env::temp_dir().join(format!("light-host-test-{}", std::process::id()));
        let release = prefix.join("share/light").join(crate::release());
        fs::create_dir_all(release.join("host")).unwrap();
        fs::create_dir_all(prefix.join("share/light/host")).unwrap();
        let exe = prefix.join("bin/lightd");
        let checkout = Path::new(env!("CARGO_MANIFEST_DIR")).join("host/light-host.mjs");
        // The flat layout of releases before versioned directories is never this release's host.
        fs::write(prefix.join("share/light/host/light-host.mjs"), "").unwrap();
        assert_eq!(default_script(Some(exe.clone()), "host/light-host.mjs"), checkout);
        fs::write(release.join("host/light-host.mjs"), "").unwrap();
        assert_eq!(
            default_script(Some(exe), "host/light-host.mjs"),
            release.join("host/light-host.mjs")
        );
        assert_eq!(default_script(None, "host/light-host.mjs"), checkout);
        fs::remove_dir_all(prefix).unwrap();
    }

    /// A `node` launcher that runs `body` in place of Node, in a directory of its own.
    fn launcher(name: &str, body: &str) -> (PathBuf, PathBuf) {
        let dir = env::temp_dir().join(format!("light-probe-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("node");
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        settle(&path);
        (dir, path)
    }

    /// Execs the script just written at `path` once and kills it, so no forked child still holds its write descriptor
    /// when `executable` execs it. On Linux, another test's forked child briefly inherits that descriptor, and exec
    /// fails with "Text file busy" until it is gone (#124); one exec succeeding means it is.
    fn settle(path: &Path) {
        let deadline = Instant::now() + Duration::from_secs(1);
        let mut command = Command::new(path);
        command
            .current_dir(path.parent().unwrap())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = loop {
            match command.spawn() {
                Err(error) if error.kind() == io::ErrorKind::ExecutableFileBusy && Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                result => break result.unwrap(),
            }
        };
        let _ = child.kill();
        child.wait().unwrap();
    }

    #[test]
    fn the_launcher_is_asked_for_its_executable() {
        let (dir, path) = launcher("real", "echo \"$(dirname \"$0\")/real\"");
        let real = dir.join("real");
        fs::write(&real, "").unwrap();
        fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();
        let expected = real.canonicalize().unwrap();
        assert_eq!(executable(&path, Duration::from_secs(5)).unwrap(), expected);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_unusable_probe_answer_is_rejected() {
        for (name, body) in [
            ("relative", "echo node"),
            ("empty", "true"),
            ("two-lines", "echo /bin/sh; echo /bin/sh"),
            ("missing", "echo /nonexistent/node"),
            ("failed", "echo /bin/sh; exit 3"),
        ] {
            let (dir, path) = launcher(name, body);
            assert!(executable(&path, Duration::from_secs(5)).is_err(), "{name}");
            fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn a_launcher_that_never_exits_is_given_up_on() {
        let (dir, path) = launcher("hang", "exec sleep 30");
        let started = Instant::now();
        let error = executable(&path, Duration::from_millis(200)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
        fs::remove_dir_all(dir).unwrap();
    }
}
