#[path = "../client_cli.rs"]
mod client_cli;
#[path = "../client_input.rs"]
mod client_input;
#[path = "../client_progress.rs"]
mod client_progress;
#[path = "../client_resume.rs"]
mod client_resume;
#[path = "../client_table.rs"]
mod client_table;
#[path = "../client_terminal.rs"]
mod client_terminal;

use client_cli::{Route, Verb};
use client_progress::Spinner;
use client_resume::Resume;
use client_terminal::{Held, TtyWriter};
use light::{
    broker::{QUIT_TIMEOUT, pi_command},
    config::{Config, DEFAULT_MODEL, default_sessions_per_host},
    daemons, socket_path, wire,
};
use serde_json::{Map, Value, json};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, IsTerminal, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

/// How long `light` waits for a lightd it started to accept connections.
const START_TIMEOUT: Duration = Duration::from_secs(10);
/// A kill's reply comes once the session has ended, which can take until lightd forces the quit.
const KILL_TIMEOUT: Duration = QUIT_TIMEOUT.saturating_add(Duration::from_secs(5));

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            // A socket timeout surfaces as WouldBlock, which reads as "Resource temporarily unavailable (os error 35)".
            if error.kind() == io::ErrorKind::WouldBlock {
                eprintln!("light: timed out waiting for lightd");
            } else {
                eprintln!("light: {error}");
            }
            ExitCode::FAILURE
        }
    }
}

fn run() -> io::Result<u8> {
    let terminal = io::stdin().is_terminal() && io::stdout().is_terminal();
    let route = client_cli::route(env::args_os().skip(1).collect(), terminal).unwrap_or_else(|error| error.exit());
    let (op, session) = match route {
        Route::Help => {
            print!("{}", client_cli::help());
            return Ok(0);
        }
        Route::Version => return version(),
        Route::Pi(args) => {
            let error = pi_command()?.args(args).exec();
            return Err(io::Error::new(error.kind(), format!("could not run Pi: {error}")));
        }
        Route::New(args) => {
            if args.iter().any(|arg| opens_a_saved_session(&arg.to_string_lossy())) {
                warn_of_unchecked_lightds();
            }
            let request = launch(args)?;
            let config = Config::load(&env::current_dir()?)?;
            for warning in &config.warnings {
                eprintln!("light: {warning}");
            }
            return new(request, &config);
        }
        Route::Verb(Verb::Ls { json }) => {
            let mut sessions: Vec<Value> = daemons()?.into_iter().flat_map(|daemon| daemon.sessions).collect();
            sessions.sort_by_key(|session| session["number"].as_u64());
            if json {
                return print_json(&json!({"op":"list", "sessions":sessions}));
            }
            print_table(&sessions);
            return Ok(0);
        }
        Route::Verb(Verb::Reload) => return reload(),
        Route::Verb(Verb::Kill { session }) => ("kill", session),
        Route::Verb(Verb::Status { session }) => ("status", session),
    };
    print_json(&control(op, &session)?)
}

/// Sends lightd the daemon-wide settings a fresh launch from here would start it with, and says what changed.
fn reload() -> io::Result<u8> {
    let config = Config::load(&env::current_dir()?)?;
    for warning in &config.warnings {
        eprintln!("light: {warning}");
    }
    let settings = config.daemon()?;
    let request = json!({"op":"reload", "model":settings.model, "sessionsPerHost":settings.sessions_per_host,
        "workerHeapMb":settings.worker_heap_mb,
        "nap":{"enabled":settings.nap.enabled, "afterIdleMs":settings.nap.after_idle_ms},
        "hibernate":{"enabled":settings.hibernate}});
    // Only this release's lightd: settings are per daemon, and another release's has its own socket.
    let reply = daemons::hello(&socket_path()?, false, daemons::TIMEOUT).and_then(|(mut socket, _)| {
        let reply = daemons::ask(&mut socket, &request)?;
        expect(reply, "reload")
    });
    let reply = match reply {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            println!("lightd is not running; nothing to reload (settings are read when it starts)");
            return Ok(0);
        }
        // A lightd from before reload existed answers like this to any operation it lacks.
        Err(error) if error.to_string().contains("unknown light operation") => {
            return Err(io::Error::other(
                "lightd is too old to reload; stop it with `pkill -x lightd` (its sessions quit as with /quit)",
            ));
        }
        reply => reply?,
    };
    let lines = reload_lines(&reply);
    if lines.is_empty() {
        println!("lightd: settings unchanged");
    }
    for line in lines {
        println!("{line}");
    }
    Ok(0)
}

/// One line per setting lightd changed, with where the change applies.
fn reload_lines(reply: &Value) -> Vec<String> {
    let change = |key: &str| {
        let pair = reply["changed"][key].as_array()?;
        let show = |value: &Value| match value {
            Value::Null => "default".into(),
            value => value.as_str().map_or_else(|| value.to_string(), str::to_owned),
        };
        Some((show(&pair[0]), show(&pair[1])))
    };
    let mut lines = Vec::new();
    if let Some((from, to)) = change("model") {
        let count = |key: &str, model: &str| reply[key][model].as_u64().unwrap_or(0);
        let mut notes = Vec::new();
        for (model, left) in reply["left"].as_object().into_iter().flatten() {
            let left = left.as_u64().unwrap_or(0);
            let moving = count("moving", model).min(left);
            let plural = |n: u64| if n == 1 { "" } else { "s" };
            if moving > 0 {
                notes.push(format!(
                    "{moving} running session{} on {model} hosts move{} when idle",
                    plural(moving),
                    if moving == 1 { "s" } else { "" }
                ));
            }
            let stay = left - moving;
            if stay > 0 {
                notes.push(format!(
                    "{stay} session{} on {model} hosts",
                    if stay == 1 { " stays" } else { "s stay" }
                ));
            }
        }
        let notes = if notes.is_empty() {
            String::new()
        } else {
            format!("; {}", notes.join(", "))
        };
        lines.push(format!(
            "lightd: host.model {from} → {to} (applies to new sessions{notes})"
        ));
    }
    if let Some((from, to)) = change("sessionsPerHost") {
        lines.push(format!(
            "lightd: host.sessionsPerShard {from} → {to} (applies to new hosts)"
        ));
    }
    if let Some((from, to)) = change("workerHeapMb") {
        lines.push(format!(
            "lightd: host.workerHeapMb {from} → {to} (applies to new worker hosts)"
        ));
    }
    for key in ["nap.enabled", "nap.afterIdleMs", "hibernate.enabled"] {
        if let Some((from, to)) = change(key) {
            lines.push(format!("lightd: {key} {from} → {to} (applies to running sessions too)"));
        }
    }
    if let Some(warning) = reply["spare"].as_str() {
        lines.push(format!("lightd: warning: {warning}; see lightd.log"));
    }
    lines
}

fn version() -> io::Result<u8> {
    println!("light {}", env!("CARGO_PKG_VERSION"));
    let output = pi_command()?.arg("--version").output()?;
    if !output.status.success() {
        return Err(io::Error::other(format!("Pi --version failed: {}", output.status)));
    }
    println!("pi {}", String::from_utf8_lossy(&output.stdout).trim());
    Ok(0)
}

/// Pi's flags that open a session file that may already be open.
fn opens_a_saved_session(arg: &str) -> bool {
    matches!(arg, "-c" | "--continue" | "-r" | "--resume" | "--session") || arg.starts_with("--session=")
}

/// lightds from before releases shared session-file claims (#94) neither take part in them nor are checked by them.
fn warn_of_unchecked_lightds() {
    let Ok(own) = socket_path() else { return };
    let siblings = daemons::siblings(&own);
    let listed = daemons::each(&siblings, |socket| daemons::list(socket, daemons::TIMEOUT));
    for (socket, listed) in siblings.iter().zip(listed) {
        if let Ok((None, _)) = listed {
            eprintln!(
                "light: the lightd at {} is from an older Light release; a session file open there can be opened here too",
                socket.display()
            );
        }
    }
}

/// A running lightd, ours or another release's, and its sessions, each marked with that release.
struct Daemon {
    socket: PathBuf,
    sessions: Vec<Value>,
}

/// Every lightd in the socket's directory, ours first, asked all at once so one that hangs delays the rest by its
/// timeout at most. One gone since its socket was made is skipped; one that fails to answer is reported and skipped,
/// unless it is ours.
fn daemons() -> io::Result<Vec<Daemon>> {
    let own = socket_path()?;
    let sockets: Vec<PathBuf> = std::iter::once(own.clone()).chain(daemons::siblings(&own)).collect();
    let listed = daemons::each(&sockets, |socket| daemons::list(socket, daemons::TIMEOUT));
    let mut daemons = Vec::new();
    for (socket, listed) in sockets.into_iter().zip(listed) {
        let (release, mut sessions) = match listed {
            Ok(listed) => listed,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) if socket == own => return Err(error),
            Err(error) => {
                eprintln!("light: skipped {}: {error}", socket.display());
                continue;
            }
        };
        for session in &mut sessions {
            session["release"] = json!(release);
        }
        daemons.push(Daemon { socket, sessions });
    }
    Ok(daemons)
}

/// Sends a control to whichever lightd runs the session `reference` names among all of theirs.
fn control(op: &str, reference: &str) -> io::Result<Value> {
    let daemons = daemons()?;
    if daemons.is_empty() {
        return Err(io::Error::new(io::ErrorKind::NotFound, "lightd is not running"));
    }
    let sessions: Vec<(&Daemon, &Value)> = daemons
        .iter()
        .flat_map(|daemon| daemon.sessions.iter().map(move |session| (daemon, session)))
        .collect();
    // A session file names its session however the path is spelled.
    let canonical = |path: &str| fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
    let files: Vec<_> = sessions
        .iter()
        .map(|(_, session)| session["sessionFile"].as_str().map(canonical))
        .collect();
    let named: Vec<_> = sessions
        .iter()
        .zip(&files)
        .map(|((_, session), file)| daemons::Named {
            id: session["id"].as_str().unwrap(),
            number: session["number"].as_u64().unwrap_or(0),
            name: session["name"].as_str(),
            cwd: Path::new(session["cwd"].as_str().unwrap_or("")),
            file: file.as_deref(),
            pi_id: session["piSessionId"].as_str(),
        })
        .collect();
    let numbered = daemons::numbered(socket_path()?.parent().expect("validated socket path"))?;
    // Only a path that is there is canonical, so a reference that is not a path stays as it was.
    let reference = match fs::canonicalize(reference) {
        Ok(path) if reference.contains('/') || Path::new(reference).is_file() => path.to_string_lossy().into_owned(),
        _ => reference.to_owned(),
    };
    let found = daemons::resolve(&reference, &named, |number| number <= numbered).map_err(io::Error::other)?;
    let (daemon, session) = sessions[found];
    send(&daemon.socket, &json!({"op":op, "id":session["id"]}))
}

/// Sends a control to the lightd at `path`, after the admin hello, retrying while another control holds the session.
fn send(path: &Path, request: &Value) -> io::Result<Value> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let (mut socket, _) = daemons::hello(path, true, daemons::TIMEOUT)?;
        if request["op"] == "kill" {
            socket.set_read_timeout(Some(KILL_TIMEOUT))?;
        }
        let reply = daemons::ask(&mut socket, request)?;
        if reply["op"] == "error" && reply["message"] == wire::BUSY && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        return expect(reply, "ok");
    }
}

fn print_table(sessions: &[Value]) {
    for line in client_table::lines(sessions, env::var("HOME").ok().as_deref(), &light::release()) {
        println!("{line}");
    }
}

fn print_json(value: &Value) -> io::Result<u8> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, value)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(0)
}

/// Sends a create request and relays the granted session to this terminal. If the session file it opens is open in
/// another terminal, says where, and offers to move that session here.
fn new(mut request: Value, config: &Config) -> io::Result<u8> {
    let id_fd = id_fd()?;
    let mut resume = Resume::from_env();
    if resume.wanted() {
        request["programResume"] = json!(true);
    }
    let mut tty = client_terminal::Terminal::open()?;
    let size @ (cols, rows) = tty.size()?;
    request["cols"] = json!(cols);
    request["rows"] = json!(rows);
    request["tty"] = json!(tty.path());
    // Now, so that Ctrl-C while lightd starts leaves through the spinner's erase.
    client_terminal::install_signals()?;
    let spinner = Spinner::new(tty.writer()?, Instant::now(), cols, "Starting light…");
    let held = match relay(&mut tty, size, &request, spinner, config, id_fd, &mut resume) {
        Err(error) => error.downcast::<Held>()?,
        result => return result,
    };
    eprintln!("{}", where_held(&held));
    let moving = held.movable && io::stdin().is_terminal() && io::stdout().is_terminal();
    let moving = moving
        && tty
            .confirm("Move it here? [y/N] ")
            .or_else(|error| match client_terminal::interrupted() {
                Some(_) => Ok(false),
                None => Err(error),
            })?;
    if let Some(code) = client_terminal::interrupted() {
        return Ok(code);
    }
    if !moving {
        return Ok(1);
    }
    let size @ (cols, rows) = tty.size()?;
    let mut request = json!({"op":"take", "id":held.id, "cols":cols, "rows":rows, "tty":tty.path()});
    if resume.wanted() {
        request["programResume"] = json!(true);
    }
    let spinner = Spinner::new(tty.writer()?, Instant::now(), cols, "Moving the session here…");
    relay(&mut tty, size, &request, spinner, config, None, &mut resume)
}

/// Sends `request`, a create or a take, and relays the session it is granted to the terminal; the grant's session
/// ID goes to `id_fd`.
fn relay(
    tty: &mut client_terminal::Terminal,
    size: (u16, u16),
    request: &Value,
    mut spinner: Spinner<TtyWriter>,
    config: &Config,
    id_fd: Option<fs::File>,
    resume: &mut Resume,
) -> io::Result<u8> {
    let (socket, grant) = match create(request, &mut spinner, config) {
        Ok(granted) => granted,
        Err(error) => return client_terminal::interrupted().ok_or(error),
    };
    let id = grant["id"]
        .as_str()
        .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))
        .ok_or_else(|| protocol("invalid session ID in grant"))?;
    let epoch = grant["epoch"].as_u64().ok_or_else(|| protocol("invalid grant epoch"))?;
    if let Some(mut fd) = id_fd {
        fd.write_all(format!("{id}\n").as_bytes())?;
    }
    spinner.step("Loading Pi…".into());
    client_terminal::run(tty, size, socket, epoch, spinner, resume)
}

/// Where a session file this terminal opened is open already, and how to free it.
fn where_held(held: &Held) -> String {
    let Some(number) = held.number else {
        return "This session is open in another light session.".into();
    };
    let tty = held.tty.as_ref().map(|tty| format!(" ({tty})")).unwrap_or_default();
    format!("Session {number} is open in another terminal{tty}. Run `light kill {number}` to quit it there.")
}

fn launch(args: Vec<OsString>) -> io::Result<Value> {
    fn utf8(value: OsString) -> io::Result<String> {
        value.into_string().map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "launch cwd, arguments and environment must be UTF-8",
            )
        })
    }

    let argv = args.into_iter().map(utf8).collect::<io::Result<Vec<_>>>()?;
    let cwd = utf8(env::current_dir()?.into_os_string())?;
    let mut environment = Map::new();
    for (key, value) in env::vars_os() {
        if key != client_resume::TOKEN && key != "LIGHT_ID_FD" {
            environment.insert(utf8(key)?, Value::String(utf8(value)?));
        }
    }
    Ok(json!({"op":"create", "cwd":cwd, "env":environment, "argv":argv, "progress":true}))
}

fn id_fd() -> io::Result<Option<fs::File>> {
    let Some(value) = env::var_os("LIGHT_ID_FD") else {
        return Ok(None);
    };
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "LIGHT_ID_FD must name an open, writable, non-terminal fd >= 3",
        )
    };
    let fd: RawFd = value
        .to_str()
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse().ok())
        .filter(|&fd| fd >= 3)
        .ok_or_else(invalid)?;
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    let access = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || access == -1 || access & libc::O_ACCMODE == libc::O_RDONLY || unsafe { libc::isatty(fd) } == 1 {
        return Err(invalid());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) } == -1 {
        return Err(io::Error::last_os_error());
    }
    // The caller dedicates this inherited descriptor to one grant notification.
    Ok(Some(unsafe { fs::File::from_raw_fd(fd) }))
}

/// Sends a create request to this release's lightd, started first when none is running, and returns the grant;
/// with the config's daemon-wide settings; the spinner shows lightd and the host starting.
fn create(request: &Value, spinner: &mut Spinner<TtyWriter>, config: &Config) -> io::Result<(UnixStream, Value)> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut socket = start_or_connect(spinner, config)?;
        let hello = match daemons::ask(&mut socket, &json!({"op":"hello", "version":wire::VERSION})) {
            // A lightd exiting idle closes connections it never answered; the next try starts another.
            Err(error) if gone(&error) && Instant::now() < deadline => continue,
            hello => hello?,
        };
        // Only at a LIGHT_SOCKET path can another release's lightd answer: older ones refuse this hello as
        // "expected hello version 1", and later ones name their release.
        let refused = hello["op"] == "error"
            && hello["message"]
                .as_str()
                .is_some_and(|message| message.starts_with("expected hello version"));
        let ours = hello["version"].as_u64() == Some(wire::VERSION) && hello["release"] == light::release().as_str();
        if refused || (hello["op"] == "hello" && !ours) {
            spinner.clear();
            return Err(other_release(hello["release"].as_str()));
        }
        let hello = expect(hello, "hello")?;
        let differences = hello_differences(&hello, config);
        if !differences.is_empty() {
            spinner.clear();
            // lightd takes its settings from whichever `light` started it.
            eprintln!(
                "light: lightd is running {}; run light reload to apply",
                differences.join(" and ")
            );
        }
        wire::write_frame(&mut socket, request)?;
        // A create's reply waits for its host to start, which the spinner shows too.
        await_reply(&socket, spinner)?;
        let reply = wire::read_frame(&mut socket)?.ok_or_else(disconnected)?;
        // Once the stopping lightd exits, the next try starts another.
        if reply["message"] == wire::STOPPING && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }
        return Ok((socket, expect(reply, "grant")?));
    }
}

/// How the running lightd differs from what this `light` would have started, as phrases for a warning.
fn hello_differences(hello: &Value, config: &Config) -> Vec<String> {
    let wanted = config.get("LIGHT_HOST_MODEL").unwrap_or_else(|| DEFAULT_MODEL.into());
    let mut differences = Vec::new();
    let running = hello["model"].as_str();
    if let Some(running) = running.filter(|&running| running != wanted) {
        differences.push(format!("{running} hosts, not {wanted} (host.model, LIGHT_HOST_MODEL)"));
    }
    // Dedicated hosts hold one session each, and a count only matters beside the model it was for.
    if running != Some(wanted.as_str()) || wanted == "dedicated" {
        return differences;
    }
    // An invalid count is for lightd to refuse, as it always has.
    let wanted = config
        .get("LIGHT_SESSIONS_PER_HOST")
        .and_then(|count| count.parse::<u64>().ok())
        .or_else(|| Some(default_sessions_per_host(&wanted) as u64));
    if let Some(running) = hello["sessionsPerHost"]
        .as_u64()
        .filter(|&running| Some(running) != wanted)
    {
        differences.push(format!(
            "{running} sessions per host, not {} (host.sessionsPerShard, LIGHT_SESSIONS_PER_HOST)",
            wanted.unwrap()
        ));
    }
    differences
}

/// Another release's lightd holds the LIGHT_SOCKET path, which stays its until it exits.
fn other_release(release: Option<&str>) -> io::Error {
    let path = socket_path().map(|path| path.display().to_string()).unwrap_or_default();
    let release = release.map_or("another Light release".into(), |release| format!("Light {release}"));
    io::Error::other(format!(
        "lightd at {path} is from {release}; set LIGHT_SOCKET to another path, use the light installed with it, \
         or stop it with `pkill -x lightd` (its sessions quit as with /quit; `light -r` resumes them)"
    ))
}

/// Turns the spinner until the socket has something to read; the read that follows reports any error.
fn await_reply(socket: &UnixStream, spinner: &mut Spinner<TtyWriter>) -> io::Result<()> {
    let mut poll = libc::pollfd {
        fd: socket.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    };
    loop {
        match unsafe { libc::poll(&mut poll, 1, 20) } {
            0 => {}
            -1 if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted => {}
            _ => return Ok(()),
        }
        spinner.tick(Instant::now());
        client_terminal::check_stop()?;
    }
}

/// Connects to lightd, starting it when none is running; of several starting at once, one wins the socket.
fn start_or_connect(spinner: &mut Spinner<TtyWriter>, config: &Config) -> io::Result<UnixStream> {
    let deadline = Instant::now() + START_TIMEOUT;
    let log = daemons::log(&socket_path()?);
    let mut daemon: Option<Child> = None;
    loop {
        match connect() {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            connected => return connected,
        }
        let starting = match daemon.as_mut().map(Child::try_wait).transpose()? {
            Some(None) => true,
            Some(Some(status)) if status.code() != Some(light::ALREADY_RUNNING) => {
                return Err(start_failed(
                    io::ErrorKind::Other,
                    format!("lightd exited ({status}) before accepting connections"),
                    &log,
                ));
            }
            // None started yet, or another lightd held the socket and may since have exited.
            _ => false,
        };
        if Instant::now() >= deadline {
            return Err(start_failed(
                io::ErrorKind::TimedOut,
                "lightd did not start in time".into(),
                &log,
            ));
        }
        if !starting {
            daemon = Some(spawn_daemon(&log, config)?);
        }
        spinner.tick(Instant::now());
        std::thread::sleep(Duration::from_millis(20));
        client_terminal::check_stop()?;
    }
}

/// Starts lightd beside this binary, detached from this terminal so it outlives the client, with its
/// stderr appended to a log beside the socket, which the lightd that wins the socket empties.
fn spawn_daemon(log: &Path, config: &Config) -> io::Result<Child> {
    let parent = log.parent().expect("validated socket parent");
    match fs::DirBuilder::new().mode(0o700).create(parent) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    if !private(&fs::symlink_metadata(parent)?) {
        return Err(insecure());
    }
    // Appending keeps the lines of lightds racing to start whole.
    let stderr = fs::OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(log)?;
    // Beside the real binary, so a `light` symlinked onto PATH still finds it.
    let path = fs::canonicalize(env::current_exe()?)?.with_file_name("lightd");
    let mut command = Command::new(&path);
    command
        .current_dir("/")
        .env_remove(client_resume::TOKEN)
        .env_remove("LIGHT_ID_FD")
        .envs(config.daemon_vars())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr);
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    command
        .spawn()
        .map_err(|error| io::Error::new(error.kind(), format!("could not start {}: {error}", path.display())))
}

/// A start failure, with the end of lightd's log when it said why.
fn start_failed(kind: io::ErrorKind, message: String, log: &Path) -> io::Error {
    let text = fs::read_to_string(log).unwrap_or_default();
    let lines: Vec<&str> = text.lines().collect();
    let tail = lines[lines.len().saturating_sub(10)..].join("\n");
    if tail.is_empty() {
        io::Error::new(kind, message)
    } else {
        io::Error::new(kind, format!("{message}; {}:\n{tail}", log.display()))
    }
}

/// Owned by this user and closed to everyone else.
fn private(metadata: &fs::Metadata) -> bool {
    metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o077 == 0
}

fn insecure() -> io::Error {
    io::Error::new(
        io::ErrorKind::PermissionDenied,
        "light requires a same-user socket in a private directory",
    )
}

fn connect() -> io::Result<UnixStream> {
    daemons::connect(&socket_path()?, daemons::TIMEOUT)
}

fn expect(frame: Value, expected: &str) -> io::Result<Value> {
    match frame["op"].as_str() {
        Some(op) if op == expected => Ok(frame),
        Some("error") => Err(broker_error(&frame)),
        _ => Err(protocol("unexpected broker response")),
    }
}

fn broker_error(frame: &Value) -> io::Error {
    match frame["message"].as_str() {
        Some(message) => io::Error::other(format!("broker error: {message:?}")),
        None => protocol("invalid broker error"),
    }
}

fn disconnected() -> io::Error {
    io::Error::new(io::ErrorKind::ConnectionAborted, "broker disconnected")
}

fn gone(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::ConnectionAborted | io::ErrorKind::ConnectionReset | io::ErrorKind::BrokenPipe
    )
}

fn protocol(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}
