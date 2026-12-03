#[path = "../client_terminal.rs"]
mod client_terminal;

use light::{socket_path, wire};
use serde_json::{Map, Value, json};
use std::env;
use std::ffi::OsString;
use std::fs;
use std::io::{self, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixStream;
use std::process::ExitCode;
use std::time::{Duration, Instant};

const USAGE: &str = "usage: light new -- [pi args...] | light attach ID | light list | light {status,detach,kill,nap,wake} ID\n\
    while attached, press Ctrl-\\ then d to detach (Ctrl-\\ twice sends one Ctrl-\\)";

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(code),
        Err(error) => {
            eprintln!("light: {error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> io::Result<u8> {
    let mut args = env::args_os().skip(1);
    let op = args.next().and_then(|arg| arg.into_string().ok());
    let mut request = match op.as_deref() {
        Some("new") if args.next().as_deref() == Some("--".as_ref()) => launch(args)?,
        Some("list") if args.next().is_none() => json!({"op":"list"}),
        Some(op @ ("attach" | "status" | "detach" | "kill" | "nap" | "wake")) => {
            let id = args.next().and_then(|arg| arg.into_string().ok());
            match id {
                Some(id) if !id.is_empty() && args.next().is_none() => json!({"op":op, "id":id}),
                _ => return Err(usage()),
            }
        }
        _ => return Err(usage()),
    };

    let attachment = if matches!(op.as_deref(), Some("new" | "attach")) {
        let id_fd = id_fd()?;
        let tty = client_terminal::Terminal::open()?;
        let (cols, rows) = tty.size()?;
        request["cols"] = json!(cols);
        request["rows"] = json!(rows);
        Some((tty, (cols, rows), id_fd))
    } else {
        None
    };

    let expected = match op.as_deref() {
        Some("new" | "attach") => "grant",
        Some("list") => "list",
        _ => "ok",
    };
    let (socket, response) = exchange(&request, expected)?;
    if let Some((tty, size, id_fd)) = attachment {
        let grant = response;
        let id = grant["id"]
            .as_str()
            .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))
            .ok_or_else(|| protocol("invalid attachment ID in grant"))?;
        if op.as_deref() == Some("attach") && Some(id) != request["id"].as_str() {
            return Err(protocol("unexpected attachment ID in grant"));
        }
        let epoch = grant["epoch"].as_u64().ok_or_else(|| protocol("invalid grant epoch"))?;
        if let Some(mut fd) = id_fd {
            fd.write_all(format!("{id}\n").as_bytes())?;
        }
        return client_terminal::run(tty, size, socket, epoch);
    }

    if op.as_deref() == Some("list") {
        let valid = response["sessions"].as_array().is_some_and(|sessions| {
            sessions
                .iter()
                .all(|session| session["id"].as_str().is_some_and(|id| !id.is_empty()))
        });
        if !valid {
            return Err(protocol("invalid sessions in list response"));
        }
    }
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &response)?;
    stdout.write_all(b"\n")?;
    stdout.flush()?;
    Ok(0)
}

fn launch(args: impl Iterator<Item = OsString>) -> io::Result<Value> {
    fn utf8(value: OsString) -> io::Result<String> {
        value.into_string().map_err(|_| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "launch cwd, arguments and environment must be UTF-8",
            )
        })
    }

    let argv = args.map(utf8).collect::<io::Result<Vec<_>>>()?;
    let cwd = utf8(env::current_dir()?.into_os_string())?;
    let mut environment = Map::new();
    for (key, value) in env::vars_os() {
        if key != "OSC7577_TOKEN" && key != "LIGHT_ID_FD" {
            environment.insert(utf8(key)?, Value::String(utf8(value)?));
        }
    }
    Ok(json!({"op":"create", "cwd":cwd, "env":environment, "argv":argv}))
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
fn exchange(request: &Value, expected: &str) -> io::Result<(UnixStream, Value)> {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let mut socket = connect()?;
        wire::write_frame(&mut socket, &json!({"op":"hello", "version":wire::VERSION}))?;
        let hello = response(&mut socket, "hello")?;
        if hello["version"].as_u64() != Some(wire::VERSION) {
            return Err(protocol("unsupported broker protocol version"));
        }
        wire::write_frame(&mut socket, request)?;
        let reply = wire::read_frame(&mut socket)?.ok_or_else(|| protocol("broker disconnected"))?;
        if reply["op"] == "error" && reply["message"] == wire::BUSY && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        return Ok((socket, expect(reply, expected)?));
    }
}

fn connect() -> io::Result<UnixStream> {
    let path = socket_path()?;
    let directory = fs::symlink_metadata(path.parent().expect("validated socket parent"))?;
    let node = fs::symlink_metadata(&path)?;
    let uid = unsafe { libc::geteuid() };
    if !directory.is_dir()
        || directory.uid() != uid
        || directory.mode() & 0o077 != 0
        || !node.file_type().is_socket()
        || node.uid() != uid
        || node.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "light requires a same-user socket in a private directory",
        ));
    }
    let socket = UnixStream::connect(&path)?;
    if peer_uid(&socket)? != uid {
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
    expect(
        wire::read_frame(socket)?.ok_or_else(|| protocol("broker disconnected"))?,
        expected,
    )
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

fn protocol(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn usage() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, USAGE)
}
