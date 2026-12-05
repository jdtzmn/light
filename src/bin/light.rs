#[path = "../client_cli.rs"]
mod client_cli;
#[path = "../client_picker.rs"]
mod client_picker;
#[path = "../client_progress.rs"]
mod client_progress;
#[path = "../client_table.rs"]
mod client_table;
#[path = "../client_terminal.rs"]
mod client_terminal;

use client_cli::{Route, Verb};
use client_progress::Spinner;
use client_terminal::TtyWriter;
use light::{
    broker::{QUIT_TIMEOUT, pi_command},
    socket_path, wire,
};
use serde_json::{Map, Value, json};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, IsTerminal, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::Path;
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
        Route::New(args) => return attach(launch(args)?),
        Route::Verb(Verb::Attach { session }) => {
            let id = match session {
                Some(session) => session,
                None => match pick_session()? {
                    Some(id) => id,
                    None => return Ok(1),
                },
            };
            return attach(json!({"op":"attach", "id":id}));
        }
        Route::Verb(Verb::Ls { json: true }) => return print_json(&sessions()?),
        Route::Verb(Verb::Ls { json: false }) => {
            print_table(sessions()?["sessions"].as_array().unwrap());
            return Ok(0);
        }
        Route::Verb(Verb::Kill { session }) => ("kill", session),
        Route::Verb(Verb::Detach { session }) => ("detach", session),
        Route::Verb(Verb::Nap { session }) => ("nap", session),
        Route::Verb(Verb::Wake { session }) => ("wake", session),
        Route::Verb(Verb::Status { session }) => ("status", session),
    };
    let (_, response) = exchange(&json!({"op":op, "id":session}), "ok", None)?;
    print_json(&response)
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

/// The broker's session list, checked to name every session.
fn sessions() -> io::Result<Value> {
    let (_, response) = match exchange(&json!({"op":"list"}), "list", None) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(json!({"op":"list", "sessions":[]})),
        exchanged => exchanged?,
    };
    let valid = response["sessions"].as_array().is_some_and(|sessions| {
        sessions
            .iter()
            .all(|session| session["id"].as_str().is_some_and(|id| !id.is_empty()))
    });
    if !valid {
        return Err(protocol("invalid sessions in list response"));
    }
    Ok(response)
}

/// The session a bare `light attach` means: the only one, or the one picked in a terminal.
fn pick_session() -> io::Result<Option<String>> {
    let list = sessions()?;
    let sessions = list["sessions"].as_array().unwrap();
    match sessions.as_slice() {
        [] => Err(io::Error::new(io::ErrorKind::NotFound, "no sessions to attach")),
        [session] => Ok(Some(session["id"].as_str().unwrap().to_owned())),
        _ if io::stdin().is_terminal() && io::stdout().is_terminal() => {
            client_picker::pick(sessions, env::var("HOME").ok().as_deref())
        }
        _ => {
            print_table(sessions);
            Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "several sessions; name one: light attach SESSION",
            ))
        }
    }
}

fn print_table(sessions: &[Value]) {
    for line in client_table::lines(sessions, env::var("HOME").ok().as_deref()) {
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

/// Sends a create or attach request and relays the granted session to this terminal.
fn attach(mut request: Value) -> io::Result<u8> {
    let id_fd = id_fd()?;
    let tty = client_terminal::Terminal::open()?;
    let size @ (cols, rows) = tty.size()?;
    request["cols"] = json!(cols);
    request["rows"] = json!(rows);
    // Only a new session starts lightd, and only its start is worth watching; reattaching is quick.
    let mut spinner = match request["op"] == "create" {
        true => {
            // Now, so that Ctrl-C while lightd starts leaves through the spinner's erase.
            client_terminal::install_signals()?;
            Some(Spinner::new(tty.writer()?, Instant::now(), cols, "Starting light…"))
        }
        false => None,
    };
    let (socket, grant) = match exchange(&request, "grant", spinner.as_mut()) {
        Ok(granted) => granted,
        Err(error) => return client_terminal::interrupted().ok_or(error),
    };
    let id = grant["id"]
        .as_str()
        .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))
        .ok_or_else(|| protocol("invalid attachment ID in grant"))?;
    let epoch = grant["epoch"].as_u64().ok_or_else(|| protocol("invalid grant epoch"))?;
    if let Some(mut fd) = id_fd {
        fd.write_all(format!("{id}\n").as_bytes())?;
    }
    if let Some(spinner) = spinner.as_mut() {
        spinner.step("Loading Pi…".into());
    }
    client_terminal::run(tty, size, socket, epoch, spinner)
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
        if key != "OSC7577_TOKEN" && key != "LIGHT_ID_FD" {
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

/// Sends one request and returns its first reply, retrying while another control holds the session.
/// With a spinner, a missing lightd is started first, and the spinner shows it starting.
fn exchange(
    request: &Value,
    expected: &str,
    mut spinner: Option<&mut Spinner<TtyWriter>>,
) -> io::Result<(UnixStream, Value)> {
    let start = spinner.is_some();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut socket = match spinner.as_deref_mut() {
            Some(spinner) => start_or_connect(spinner)?,
            None => connect()?,
        };
        let greeting = wire::write_frame(&mut socket, &json!({"op":"hello", "version":wire::VERSION}))
            .and_then(|()| response(&mut socket, "hello"));
        let hello = match greeting {
            // A lightd exiting idle closes connections it never answered; the next try starts another.
            Err(error) if start && gone(&error) && Instant::now() < deadline => continue,
            greeting => greeting?,
        };
        if hello["version"].as_u64() != Some(wire::VERSION) {
            return Err(protocol("unsupported broker protocol version"));
        }
        // lightd takes its settings from whichever `light` started it.
        let wanted = env::var("LIGHT_HOST_MODEL").unwrap_or_else(|_| "dedicated".into());
        if start
            && let Some(running) = hello["model"].as_str()
            && running != wanted
        {
            if let Some(spinner) = spinner.as_deref_mut() {
                spinner.clear();
            }
            eprintln!(
                "light: lightd is running {running} hosts, not {wanted}; LIGHT_HOST_MODEL and other lightd settings apply when it next starts"
            );
        }
        wire::write_frame(&mut socket, request)?;
        if request["op"] == "kill" {
            socket.set_read_timeout(Some(KILL_TIMEOUT))?;
        }
        if let Some(spinner) = spinner.as_deref_mut() {
            // A create's reply waits for its host to start, which the spinner shows too.
            await_reply(&socket, spinner)?;
        }
        let reply = wire::read_frame(&mut socket)?.ok_or_else(disconnected)?;
        if reply["op"] == "error" && reply["message"] == wire::BUSY && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        return Ok((socket, expect(reply, expected)?));
    }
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
fn start_or_connect(spinner: &mut Spinner<TtyWriter>) -> io::Result<UnixStream> {
    let deadline = Instant::now() + START_TIMEOUT;
    let log = socket_path()?.with_file_name("lightd.log");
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
            daemon = Some(spawn_daemon(&log)?);
        }
        spinner.tick(Instant::now());
        std::thread::sleep(Duration::from_millis(20));
        client_terminal::check_stop()?;
    }
}

/// Starts lightd beside this binary, detached from this terminal so it outlives the client, with its
/// stderr appended to a log beside the socket, which the lightd that wins the socket empties.
fn spawn_daemon(log: &Path) -> io::Result<Child> {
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
        .env_remove("OSC7577_TOKEN")
        .env_remove("LIGHT_ID_FD")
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
    let not_running = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => {
            io::Error::new(io::ErrorKind::NotFound, "lightd is not running")
        }
        _ => error,
    };
    let path = socket_path()?;
    let directory = fs::symlink_metadata(path.parent().expect("validated socket parent")).map_err(not_running)?;
    let node = fs::symlink_metadata(&path).map_err(not_running)?;
    if !directory.is_dir() || !private(&directory) || !node.file_type().is_socket() || !private(&node) {
        return Err(insecure());
    }
    let socket = UnixStream::connect(&path).map_err(not_running)?;
    if peer_uid(&socket)? != unsafe { libc::geteuid() } {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "light broker is not running as the current user",
        ));
    }
    let timeout = Some(Duration::from_secs(5));
    socket.set_read_timeout(timeout)?;
    socket.set_write_timeout(timeout)?;
    Ok(socket)
}

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
fn peer_uid(socket: &UnixStream) -> io::Result<libc::uid_t> {
    let (mut uid, mut gid) = (0, 0);
    if unsafe { libc::getpeereid(socket.as_raw_fd(), &mut uid, &mut gid) } == -1 {
        return Err(io::Error::last_os_error());
    }
    Ok(uid)
}

#[cfg(target_os = "linux")]
fn peer_uid(socket: &UnixStream) -> io::Result<libc::uid_t> {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
    if unsafe {
        libc::getsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    } == -1
    {
        return Err(io::Error::last_os_error());
    }
    if len as usize != std::mem::size_of_val(&cred) {
        return Err(protocol("invalid broker peer credentials"));
    }
    Ok(cred.uid)
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
)))]
fn peer_uid(_: &UnixStream) -> io::Result<libc::uid_t> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "cannot authenticate a local broker on this platform",
    ))
}

fn response(socket: &mut UnixStream, expected: &str) -> io::Result<Value> {
    expect(wire::read_frame(socket)?.ok_or_else(disconnected)?, expected)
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
