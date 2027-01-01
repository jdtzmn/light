use base64::{Engine, engine::general_purpose::STANDARD};
use light::wire;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, DirBuilder, File, Permissions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(4);
static SEQUENCE: AtomicUsize = AtomicUsize::new(0);
const NOTIFY_FD: RawFd = 97;

struct Broker {
    dir: PathBuf,
    listener: UnixListener,
}

impl Broker {
    fn fixture() -> Self {
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let dir = PathBuf::from(format!("/tmp/lt-{}-{sequence}", std::process::id()));
        DirBuilder::new().mode(0o700).create(&dir).unwrap();
        let listener = UnixListener::bind(dir.join("s")).unwrap();
        fs::set_permissions(dir.join("s"), Permissions::from_mode(0o600)).unwrap();
        Self { dir, listener }
    }

    fn client(&self, args: &[&str]) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_light"));
        command
            .env_clear()
            .env("LIGHT_SOCKET", self.dir.join("s"))
            .current_dir(&self.dir)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    fn accept(&self) -> UnixStream {
        ready(self.listener.as_raw_fd(), libc::POLLIN);
        let (stream, _) = self.listener.accept().unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        stream.set_write_timeout(Some(WAIT)).unwrap();
        stream
    }

    /// The request after a hello, the admin one for controls.
    fn request(&self) -> (UnixStream, Value) {
        let mut socket = self.accept();
        let mut hello = receive(&mut socket);
        let admin = hello.as_object_mut().unwrap().remove("admin");
        assert_eq!(hello, json!({"op":"hello", "version":wire::VERSION}));
        assert!(matches!(admin, None | Some(Value::Bool(_))), "{admin:?}");
        send(
            &mut socket,
            json!({"op":"hello", "version":wire::VERSION, "release":env!("CARGO_PKG_VERSION")}),
        );
        let request = receive(&mut socket);
        (socket, request)
    }

    /// Answers the list a control looks its session up in.
    fn list(&self, sessions: Value) {
        let (mut socket, request) = self.request();
        assert_eq!(request, json!({"op":"list"}));
        send(&mut socket, json!({"op":"list", "sessions":sessions}));
    }
}

impl Drop for Broker {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct Client(Option<Child>);

impl Client {
    fn spawn(cmd: &mut Command) -> Self {
        Self(Some(spawn(cmd)))
    }

    fn pid(&self) -> libc::pid_t {
        self.0.as_ref().unwrap().id() as libc::pid_t
    }

    fn finish(mut self) -> Output {
        until(|| self.0.as_mut().unwrap().try_wait().unwrap().is_some());
        self.0.take().unwrap().wait_with_output().unwrap()
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

struct Pty {
    master: File,
    slave: File,
    output: Arc<Mutex<Vec<u8>>>,
}

impl Pty {
    fn open() -> Self {
        let (mut master, mut slave) = (-1, -1);
        let mut size = window(84, 26);
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    &raw mut size,
                )
            },
            0
        );
        for fd in [master, slave] {
            assert_ne!(unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) }, -1);
        }
        let master = unsafe { File::from_raw_fd(master) };
        // macOS blocks a dying client on tty close until its output drains, so drain continuously.
        let output = Arc::new(Mutex::new(Vec::new()));
        let (mut reader, sink) = (master.try_clone().unwrap(), output.clone());
        std::thread::spawn(move || {
            let mut buf = [0; 1024];
            while let Ok(count @ 1..) = reader.read(&mut buf) {
                sink.lock().unwrap().extend(&buf[..count]);
            }
        });
        Self {
            master,
            slave: unsafe { File::from_raw_fd(slave) },
            output,
        }
    }

    fn spawn(&self, cmd: &mut Command, notification: Option<RawFd>) -> Client {
        cmd.stdin(self.slave.try_clone().unwrap())
            .stdout(self.slave.try_clone().unwrap());
        if notification.is_some() {
            cmd.env("LIGHT_ID_FD", NOTIFY_FD.to_string());
        }
        unsafe {
            cmd.pre_exec(move || {
                if libc::setsid() == -1 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as libc::c_ulong, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                // dup2 onto itself would leave FD_CLOEXEC set, losing the descriptor at exec.
                if let Some(fd) = notification
                    && (if fd == NOTIFY_FD {
                        libc::fcntl(fd, libc::F_SETFD, 0)
                    } else {
                        libc::dup2(fd, NOTIFY_FD)
                    }) == -1
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        Client::spawn(cmd)
    }

    /// Runs `cmd` as a shell's job: a stand-in shell leads the terminal's session and waits, ignoring stops,
    /// while `light` runs in its own foreground process group; `job` finds light's pid.
    fn spawn_job(&self, cmd: &mut Command) -> Client {
        cmd.stdin(self.slave.try_clone().unwrap())
            .stdout(self.slave.try_clone().unwrap());
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as libc::c_ulong, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                let job = libc::fork();
                if job == -1 {
                    return Err(io::Error::last_os_error());
                }
                if job == 0 {
                    libc::signal(libc::SIGTTOU, libc::SIG_IGN);
                    if libc::setpgid(0, 0) == -1 || libc::tcsetpgrp(libc::STDIN_FILENO, libc::getpid()) == -1 {
                        return Err(io::Error::last_os_error());
                    }
                    libc::signal(libc::SIGTTOU, libc::SIG_DFL);
                    return Ok(());
                }
                // Close spawn's exec-status pipe, among the rest, or spawn would wait for this shell to exit.
                for fd in 3..1024 {
                    libc::close(fd);
                }
                let mut status = 0;
                while libc::waitpid(job, &mut status, 0) == -1 {
                    if io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                        libc::_exit(127);
                    }
                }
                libc::_exit(if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else {
                    128 + libc::WTERMSIG(status)
                });
            });
        }
        Client::spawn(cmd)
    }

    fn mode(&self) -> libc::termios {
        let mut mode = unsafe { std::mem::zeroed() };
        // macOS revokes the slave when the client session leader exits; the master stays readable.
        assert_eq!(unsafe { libc::tcgetattr(self.master.as_raw_fd(), &mut mode) }, 0);
        mode
    }

    fn raw(&self) {
        until(|| self.mode().c_lflag & (libc::ICANON | libc::ISIG | libc::ECHO) == 0);
    }

    fn assert_restored(&self, saved: libc::termios) {
        let mode = self.mode();
        // The kernel sets PENDIN when canonical mode is restored; it is not part of the saved mode.
        assert_eq!(
            (
                mode.c_iflag,
                mode.c_oflag,
                mode.c_cflag,
                mode.c_lflag & !libc::PENDIN,
                mode.c_cc
            ),
            (
                saved.c_iflag,
                saved.c_oflag,
                saved.c_cflag,
                saved.c_lflag & !libc::PENDIN,
                saved.c_cc
            )
        );
    }

    fn resize(&self, cols: u16, rows: u16) {
        assert_eq!(
            unsafe { libc::ioctl(self.slave.as_raw_fd(), libc::TIOCSWINSZ, &window(cols, rows)) },
            0
        );
    }

    /// The output still to come, once none has arrived for a while.
    fn settled_output(&mut self) -> Vec<u8> {
        let mut seen = usize::MAX;
        loop {
            let length = self.output.lock().unwrap().len();
            if length == seen {
                return self.output.lock().unwrap().drain(..).collect();
            }
            seen = length;
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    fn output_through(&mut self, token: &[u8]) -> Vec<u8> {
        let deadline = Instant::now() + WAIT;
        loop {
            let mut output = self.output.lock().unwrap();
            if let Some(end) = output.windows(token.len()).position(|bytes| bytes == token) {
                return output.drain(..end + token.len()).collect();
            }
            drop(output);
            assert!(Instant::now() < deadline, "missing expected PTY output");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

fn window(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_col: cols,
        ws_row: rows,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

fn ready(fd: RawFd, events: libc::c_short) {
    let mut fd = libc::pollfd { fd, events, revents: 0 };
    assert_eq!(
        unsafe { libc::poll(&mut fd, 1, WAIT.as_millis() as i32) },
        1,
        "fixture I/O deadline"
    );
}

/// Spawns `cmd`, retrying while exec fails with "Text file busy": on Linux, another test's forked child briefly
/// inherits the write descriptor of an executable a test has just written (#124).
fn spawn(cmd: &mut Command) -> Child {
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match cmd.spawn() {
            Err(error) if error.kind() == io::ErrorKind::ExecutableFileBusy && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            result => return result.unwrap(),
        }
    }
}

/// Execs the executable just written at `path` once and kills it, so no forked child is left holding its write
/// descriptor when another process execs it: one exec succeeding means none was.
fn settle(path: &Path) {
    let mut command = Command::new(path);
    command
        .current_dir(path.parent().unwrap())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = spawn(&mut command);
    let _ = child.kill();
    child.wait().unwrap();
}

fn until(mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !predicate() {
        assert!(Instant::now() < deadline, "fixture deadline");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn send(socket: &mut UnixStream, frame: Value) {
    wire::write_frame(socket, &frame).unwrap();
}

fn receive(socket: &mut UnixStream) -> Value {
    wire::read_frame(socket).unwrap().expect("expected a client frame")
}

fn grant(socket: &mut UnixStream) {
    send(socket, json!({"op":"grant", "id":"slot-A", "epoch":42}));
}

fn code(output: Output, expected: i32) {
    assert_eq!(
        output.status.code(),
        Some(expected),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn list_and_every_control_keep_broker_json() {
    let broker = Broker::fixture();
    for op in ["list", "status", "kill"] {
        let (args, request, reply) = if op == "list" {
            (
                vec!["ls", "--json"],
                json!({"op":op}),
                json!({"op":"list", "sessions":[{"id":"slot-A", "renderer":"awake"}]}),
            )
        } else {
            (
                vec![op, "slot-A"],
                json!({"op":op, "id":"slot-A"}),
                json!({"op":"ok", "id":"slot-A", "detail":"retained"}),
            )
        };
        let client = Client::spawn(&mut broker.client(&args));
        // nap and wake go straight to this release's lightd.
        if matches!(op, "status" | "kill") {
            broker.list(json!([{"id":"slot-A", "number":1}]));
        }
        let (mut socket, received) = broker.request();
        assert_eq!(received, request);
        send(&mut socket, reply.clone());
        let output = client.finish();
        let mut printed: Value = serde_json::from_slice(&output.stdout).unwrap();
        if op == "list" {
            // Each session names the release of the lightd running it.
            assert_eq!(printed["sessions"][0]["release"], env!("CARGO_PKG_VERSION"));
            printed["sessions"][0].as_object_mut().unwrap().remove("release");
        }
        assert_eq!(printed, reply);
        code(output, 0);
    }
}

#[test]
fn rejects_invalid_invocation_or_insecure_socket_before_connecting() {
    let broker = Broker::fixture();
    for args in [&["kill"][..], &["ls", "extra"]] {
        code(Client::spawn(&mut broker.client(args)).finish(), 2);
    }
    let pty = Pty::open();
    let client = pty.spawn(&mut broker.client(&[]), Some(libc::STDOUT_FILENO));
    let output = client.finish();
    assert!(String::from_utf8_lossy(&output.stderr).contains("LIGHT_ID_FD"));
    code(output, 1);
    fs::set_permissions(broker.dir.join("s"), Permissions::from_mode(0o666)).unwrap();
    let output = Client::spawn(&mut broker.client(&["ls"])).finish();
    assert!(String::from_utf8_lossy(&output.stderr).contains("private directory"));
    code(output, 1);
    broker.listener.set_nonblocking(true).unwrap();
    assert_eq!(broker.listener.accept().unwrap_err().kind(), io::ErrorKind::WouldBlock);
}

#[test]
fn admin_requests_reach_any_wire_version_and_report_refusal_oversize_or_broker_error() {
    let broker = Broker::fixture();
    let admin = json!({"op":"hello", "version":wire::VERSION, "admin":true});
    // A later release's lightd serves the admin ops at whatever wire version it speaks.
    let client = Client::spawn(&mut broker.client(&["ls", "--json"]));
    let mut socket = broker.accept();
    assert_eq!(receive(&mut socket), admin);
    send(
        &mut socket,
        json!({"op":"hello", "version":wire::VERSION + 1, "release":"9.0"}),
    );
    assert_eq!(receive(&mut socket), json!({"op":"list"}));
    send(&mut socket, json!({"op":"list", "sessions":[{"id":"slot-A"}]}));
    let output = client.finish();
    let printed: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(printed["sessions"], json!([{"id":"slot-A", "release":"9.0"}]));
    code(output, 0);
    // The beta.1 lightd refuses every hello but its own.
    for reply in [Some(json!({"op":"error", "message":"expected hello version 1"})), None] {
        let client = Client::spawn(&mut broker.client(&["ls"]));
        let mut socket = broker.accept();
        assert_eq!(receive(&mut socket), admin);
        let refused = reply.is_some();
        if let Some(reply) = reply {
            send(&mut socket, reply);
        } else {
            socket.write_all(&((wire::MAX_FRAME + 1) as u32).to_be_bytes()).unwrap();
        }
        let output = client.finish();
        if refused {
            assert_eq!(
                String::from_utf8_lossy(&output.stderr),
                format!(
                    "light: lightd at {} is from a Light release that does not answer this light\n",
                    broker.dir.join("s").display()
                )
            );
        }
        code(output, 1);
        assert!(wire::read_frame(&mut socket).unwrap().is_none());
    }
    let client = Client::spawn(&mut broker.client(&["status", "slot-A"]));
    let (mut socket, _) = broker.request();
    send(&mut socket, json!({"op":"error", "message":"status unsupported"}));
    let output = client.finish();
    assert!(String::from_utf8_lossy(&output.stderr).contains("status unsupported"));
    assert!(output.stdout.is_empty());
    code(output, 1);
}

#[test]
fn a_reply_that_never_comes_reports_a_timeout() {
    let broker = Broker::fixture();
    let mut client = Client::spawn(&mut broker.client(&["status", "1"]));
    broker.list(json!([{"id":"slot-A", "number":1}]));
    let (_socket, request) = broker.request();
    assert_eq!(request, json!({"op":"status", "id":"slot-A"}));
    let output = client.0.take().unwrap().wait_with_output().unwrap();
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        "light: timed out waiting for lightd\n"
    );
    assert_eq!(output.status.code(), Some(1));
}

#[test]
fn busy_host_control_is_retried() {
    let broker = Broker::fixture();
    let client = Client::spawn(&mut broker.client(&["status", "slot-A"]));
    broker.list(json!([{"id":"slot-A", "number":1}]));
    let (mut socket, _) = broker.request();
    send(&mut socket, json!({"op":"error", "message":wire::BUSY}));
    let (mut socket, request) = broker.request();
    assert_eq!(request, json!({"op":"status", "id":"slot-A"}));
    let reply = json!({"op":"ok", "id":"slot-A"});
    send(&mut socket, reply.clone());
    let output = client.finish();
    assert_eq!(serde_json::from_slice::<Value>(&output.stdout).unwrap(), reply);
    code(output, 0);
}

#[test]
fn new_keeps_argv_and_bytes_sizes_and_id_notification_separate() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let saved = pty.mode();
    let (mut id_reader, id_writer) = UnixStream::pair().unwrap();
    id_reader.set_read_timeout(Some(WAIT)).unwrap();
    let mut cmd = broker.client(&["--model", "fixture model", "", "--", "@one"]);
    cmd.env("OSC7577_TOKEN", "synthetic-local-only")
        .env("SYNTHETIC_ENV", "launch value");
    let client = pty.spawn(&mut cmd, Some(id_writer.as_raw_fd()));
    drop(id_writer);
    let (mut socket, request) = broker.request();
    assert_eq!(request["op"], "create");
    assert_eq!(request["cwd"], broker.dir.canonicalize().unwrap().to_str().unwrap());
    assert_eq!(request["argv"], json!(["--model", "fixture model", "", "--", "@one"]));
    assert_eq!(
        (request["cols"].as_u64(), request["rows"].as_u64()),
        (Some(84), Some(26))
    );
    let env = request["env"].as_object().unwrap();
    assert_eq!(env["SYNTHETIC_ENV"], "launch value");
    assert!(!env.contains_key("OSC7577_TOKEN"));
    assert!(!env.contains_key("LIGHT_ID_FD"));

    // A resize during the blocking handshake must not be missed.
    pty.resize(96, 31);
    grant(&mut socket);
    let mut id = String::new();
    id_reader.read_to_string(&mut id).unwrap();
    assert_eq!(id, "slot-A\n");
    pty.raw();
    assert_eq!(
        receive(&mut socket),
        json!({"op":"resize", "epoch":42, "cols":96, "rows":31})
    );
    pty.resize(101, 32);
    assert_eq!(
        receive(&mut socket),
        json!({"op":"resize", "epoch":42, "cols":101, "rows":32})
    );

    let input = b"\x1bx\x03\x1a\x13\x00\xff\r\x1b[200~p\n\x1b[201~";
    pty.master.write_all(input).unwrap();
    let mut received = Vec::new();
    while received.len() < input.len() {
        let frame = receive(&mut socket);
        assert_eq!(frame["op"], "input");
        assert_eq!(frame["epoch"], 42);
        received.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
    }
    assert_eq!(received, input);

    let rendered = b"screen>\n\xff";
    let frame = wire::encode(&json!({"op":"output", "epoch":42, "data":STANDARD.encode(rendered)})).unwrap();
    socket.write_all(&frame[..2]).unwrap();
    socket.write_all(&frame[2..7]).unwrap();
    socket.write_all(&frame[7..]).unwrap();
    // Like Node's raw mode, the client keeps ONLCR so a bare \n starts a new line.
    assert_eq!(
        pty.output_through(b"screen>\r\n\xff"),
        b"\x1b[?1004hscreen>\r\n\xff",
        "focus reports are asked for once, before Pi's output"
    );
    send(&mut socket, json!({"op":"exit", "code":17}));
    code(client.finish(), 17);
    pty.assert_restored(saved);
    let mut cleanup = pty.output_through(b"\x1b[?7;25h");
    assert!(cleanup.windows(8).any(|bytes| bytes == b"\x1b[?2031l"));
    // On the normal screen, leaving the alternate screen would move the cursor back over Pi's last lines.
    cleanup.extend(pty.settled_output());
    assert!(!cleanup.windows(8).any(|bytes| bytes == b"\x1b[?1049l"));
}

#[test]
fn focus_reporting_survives_renderer_stop_without_losing_input() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let client = pty.spawn(&mut broker.client(&[]), None);
    let (mut socket, request) = broker.request();
    assert_eq!(request["op"], "create");
    grant(&mut socket);
    pty.output_through(b"\x1b[?1004h");

    // The host's terminal cleanup may be split across output frames.
    let output = |socket: &mut UnixStream, bytes: &[u8]| {
        send(
            socket,
            json!({"op":"output", "epoch":42, "data":STANDARD.encode(bytes)}),
        );
    };
    output(&mut socket, b"\x1b[?2004;100");
    output(&mut socket, b"4l\x1b[");
    output(&mut socket, b"0m");
    assert!(
        pty.output_through(b"\x1b[?1004h")
            .ends_with(b"\x1b[?2004;1004l\x1b[0m\x1b[?1004h")
    );

    pty.master.write_all(b"\x1b[Ox\x1b[I").unwrap();
    let focus = |focused| json!({"op":"terminal-focus", "epoch":42, "focused":focused});
    assert_eq!(receive(&mut socket), focus(false));
    assert_eq!(receive(&mut socket), json!({"op":"input", "epoch":42, "data":"eA=="}));
    assert_eq!(receive(&mut socket), focus(true));

    // Once Pi itself asks for focus reports, they reach it as well as Light.
    output(&mut socket, b"\x1b[?1004h");
    pty.output_through(b"\x1b[?1004h");
    pty.master.write_all(b"\x1b[O").unwrap();
    assert_eq!(receive(&mut socket), focus(false));
    assert_eq!(
        receive(&mut socket),
        json!({"op":"input", "epoch":42, "data":STANDARD.encode(b"\x1b[O"), "focus":true})
    );
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(client.finish(), 0);
}

/// A paste whose end marker never comes must not hide focus reports for the rest of the session.
#[test]
fn turning_bracketed_paste_off_ends_a_paste_the_client_was_in() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let client = pty.spawn(&mut broker.client(&[]), None);
    let (mut socket, _) = broker.request();
    grant(&mut socket);
    pty.output_through(b"\x1b[?1004h");

    let started = b"\x1b[200~ab";
    pty.master.write_all(started).unwrap();
    let mut received = Vec::new();
    while received.len() < started.len() {
        let frame = receive(&mut socket);
        assert_eq!(frame["op"], "input");
        received.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
    }
    assert_eq!(received, started);

    send(
        &mut socket,
        json!({"op":"output", "epoch":42, "data":STANDARD.encode(b"\x1b[?2004l")}),
    );
    pty.output_through(b"\x1b[?2004l");
    pty.master.write_all(b"\x1b[I").unwrap();
    assert_eq!(
        receive(&mut socket),
        json!({"op":"terminal-focus", "epoch":42, "focused":true})
    );
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(client.finish(), 0);
}

#[test]
fn new_shows_startup_progress_until_the_first_output() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let saved = pty.mode();
    let client = pty.spawn(&mut broker.client(&[]), None);
    let (mut socket, request) = broker.request();
    assert_eq!((&request["op"], &request["progress"]), (&json!("create"), &json!(true)));
    // Until the grant, light is still starting; after it, Pi is.
    pty.output_through("Starting light…".as_bytes());
    grant(&mut socket);
    pty.output_through("Loading Pi…".as_bytes());
    send(
        &mut socket,
        json!({"op":"progress", "epoch":42, "index":3, "name":"alpha\x1b[2J"}),
    );
    let line = "Loading extensions (3) · alpha[2J".as_bytes();
    pty.output_through(line);
    send(
        &mut socket,
        json!({"op":"output", "epoch":42, "data":STANDARD.encode(b"screen>")}),
    );
    // The spinner's line is erased before the first output and never drawn again.
    assert!(pty.output_through(b"screen>").ends_with(b"\r\x1b[2Kscreen>"));
    send(
        &mut socket,
        json!({"op":"progress", "epoch":42, "index":4, "name":"late"}),
    );
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(client.finish(), 0);
    pty.assert_restored(saved);
    let cleanup = pty.output_through(b"\x1b[?7;25h");
    assert!(!cleanup.windows(4).any(|bytes| bytes == b"late"));
}

#[test]
fn resizes_while_a_new_session_starts_are_harmless() {
    let broker = Broker::fixture();
    let pty = Pty::open();
    let client = pty.spawn(&mut broker.client(&[]), None);
    let pid = client.pid();
    let winch = || {
        for _ in 0..20 {
            unsafe { libc::kill(pid, libc::SIGWINCH) };
            std::thread::sleep(Duration::from_millis(5));
        }
    };
    // Mid-exchange: before the hello reply, and before the grant.
    let mut socket = broker.accept();
    assert_eq!(receive(&mut socket), json!({"op":"hello", "version":wire::VERSION}));
    winch();
    send(
        &mut socket,
        json!({"op":"hello", "version":wire::VERSION, "release":env!("CARGO_PKG_VERSION")}),
    );
    assert_eq!(receive(&mut socket)["op"], "create");
    winch();
    grant(&mut socket);
    send(
        &mut socket,
        json!({"op":"output", "epoch":42, "data":STANDARD.encode(b"screen>")}),
    );
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(client.finish(), 0);
}

#[test]
fn ctrl_c_while_lightd_starts_erases_the_spinner() {
    let broker = Broker::fixture();
    // `light` starts the lightd beside it; this one never listens.
    let bin = broker.dir.join("bin");
    DirBuilder::new().create(&bin).unwrap();
    fs::copy(env!("CARGO_BIN_EXE_light"), bin.join("light")).unwrap();
    fs::write(bin.join("lightd"), "#!/bin/sh\nexec sleep 5\n").unwrap();
    fs::set_permissions(bin.join("lightd"), Permissions::from_mode(0o755)).unwrap();
    // `light` execs it, where the test cannot retry.
    settle(&bin.join("lightd"));
    let mut pty = Pty::open();
    let mut command = Command::new(bin.join("light"));
    command
        .env_clear()
        .env("LIGHT_SOCKET", broker.dir.join("absent/s"))
        .current_dir(&broker.dir)
        .stderr(Stdio::piped());
    let client = pty.spawn(&mut command, None);
    pty.output_through("Starting light…".as_bytes());
    // The terminal is not raw yet, so this is SIGINT.
    pty.master.write_all(b"\x03").unwrap();
    let output = client.finish();
    assert_eq!(
        output.status.code(),
        Some(130),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    // The last thing on the terminal erases the spinner's line.
    until(|| pty.output.lock().unwrap().ends_with(b"\r\x1b[2K"));
}

/// Withdraws the program status (OSC 7501) that a tab shows an icon and state from.
const CLEAR_STATUS: &[u8] = b"\x1b]7501;state=clear\x1b\\";

#[test]
fn a_session_restores_on_bad_epoch_eof_and_term() {
    let broker = Broker::fixture();
    for action in ["stale", "eof", "term"] {
        let mut pty = Pty::open();
        let saved = pty.mode();
        let client = pty.spawn(&mut broker.client(&[]), None);
        let (mut socket, request) = broker.request();
        assert_eq!(request["op"], "create");
        grant(&mut socket);
        pty.raw();
        let expected = match action {
            "stale" => {
                send(
                    &mut socket,
                    json!({"op":"output", "epoch":41, "data":STANDARD.encode(b"stale")}),
                );
                1
            }
            "eof" => {
                socket.shutdown(std::net::Shutdown::Both).unwrap();
                1
            }
            "term" => {
                assert_eq!(unsafe { libc::kill(client.pid(), libc::SIGTERM) }, 0);
                128 + libc::SIGTERM
            }
            _ => unreachable!(),
        };
        code(client.finish(), expected);
        pty.assert_restored(saved);
        let cleanup = pty.output_through(b"\x1b[?7;25h");
        assert!(!cleanup.windows(5).any(|bytes| bytes == b"stale"));
        // Or the tab would keep Pi's icon and state: a napped host leaves them, and a host that died could not clear them.
        assert!(cleanup.windows(CLEAR_STATUS.len()).any(|bytes| bytes == CLEAR_STATUS));
        if action != "eof" {
            assert!(wire::read_frame(&mut socket).unwrap().is_none());
        }
    }
}

/// The `light` a stand-in shell from `Pty::spawn_job` runs.
fn job(shell: &Client) -> libc::pid_t {
    let mut job = 0;
    until(|| {
        let children = Command::new("pgrep")
            .args(["-P", &shell.pid().to_string()])
            .output()
            .unwrap();
        job = String::from_utf8_lossy(&children.stdout).trim().parse().unwrap_or(0);
        job != 0
    });
    job
}

/// What `ps` says of `pid`'s state, such as "T" for stopped.
fn state(pid: libc::pid_t) -> String {
    let output = Command::new("ps")
        .args(["-o", "stat=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout).trim().to_owned()
}

#[test]
fn suspend_restores_the_terminal_and_keeps_the_session() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let saved = pty.mode();
    let shell = pty.spawn_job(&mut broker.client(&[]));
    let (mut socket, _) = broker.request();
    let client = job(&shell);
    grant(&mut socket);
    let screen = b"\x1b[?1049hscreen";
    send(
        &mut socket,
        json!({"op":"output", "epoch":42, "data":STANDARD.encode(screen)}),
    );
    pty.output_through(screen);
    pty.raw();
    assert_eq!(unsafe { libc::kill(client, libc::SIGTSTP) }, 0);
    until(|| state(client).starts_with('T'));
    pty.assert_restored(saved);
    // The shell gets its screen back.
    let cleanup = pty.output_through(b"\x1b[?7;25h\x1b[?1049l");
    assert!(cleanup.windows(CLEAR_STATUS.len()).any(|bytes| bytes == CLEAR_STATUS));

    // Continued at another size: raw again, and Pi resized and asked to set the terminal up anew.
    pty.resize(90, 30);
    assert_eq!(unsafe { libc::kill(client, libc::SIGCONT) }, 0);
    assert_eq!(
        receive(&mut socket),
        json!({"op":"resize", "epoch":42, "cols":90, "rows":30})
    );
    assert_eq!(receive(&mut socket), json!({"op":"redraw", "epoch":42}));
    pty.raw();
    pty.master.write_all(b"hi").unwrap();
    let frame = receive(&mut socket);
    assert_eq!(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap(), b"hi");
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(shell.finish(), 0);
    pty.assert_restored(saved);
}

/// #165: run straight from a terminal app, with no shell to continue it, a stopped client would hold its
/// session past the terminal's close. It stays attached instead.
#[test]
fn without_job_control_a_suspend_is_ignored() {
    let broker = Broker::fixture();
    let pty = Pty::open();
    let client = pty.spawn(&mut broker.client(&[]), None);
    let (mut socket, _) = broker.request();
    grant(&mut socket);
    pty.raw();
    assert_eq!(unsafe { libc::kill(client.pid(), libc::SIGTSTP) }, 0);
    let mut master = pty.master.try_clone().unwrap();
    master.write_all(b"hi").unwrap();
    let frame = receive(&mut socket);
    assert_eq!(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap(), b"hi");
    assert!(!state(client.pid()).starts_with('T'));
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(client.finish(), 0);
}

const TOKEN: &str = "synthetic-local-only";

/// Reads the terminal through its next resume report (OSC 7577), which must be `pid`'s, made now and sealed with TOKEN:
/// what came before it, and its keys between those and the seal.
fn resume_report(pty: &mut Pty, pid: libc::pid_t) -> (Vec<u8>, String) {
    let mut before = pty.output_through(b"\x1b]7577;");
    before.truncate(before.len() - 7);
    let report = String::from_utf8(pty.output_through(b"\x1b\\")).unwrap();
    let (body, mac) = report.strip_suffix("\x1b\\").unwrap().rsplit_once(":mac=").unwrap();
    let digest = Sha256::digest(format!("{body}:{TOKEN}"));
    assert_eq!(mac, digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>());
    let keys: Vec<_> = body.splitn(3, ':').collect();
    assert_eq!(keys[0], format!("pid={pid}"));
    let time: u64 = keys[1].strip_prefix("time=").unwrap().parse().unwrap();
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs();
    assert!((now - 5..=now).contains(&time), "{time} at {now}");
    (before, keys[2].to_owned())
}

fn resume_frame(command: Value) -> Value {
    json!({"op":"programResume", "epoch":42, "command":command})
}

fn resume_command() -> (Value, String) {
    let keys = ["light", "--session", "0198"].map(|arg| STANDARD.encode(arg)).join(",");
    (
        json!({"argv":["light", "--session", "0198"], "cwd":"/a b"}),
        format!("argv={keys}:cwd={}", STANDARD.encode("/a b")),
    )
}

#[test]
fn the_terminal_hears_how_to_resume_the_session_between_sequences_and_when_it_cannot() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let client = pty.spawn(broker.client(&[]).env("OSC7577_TOKEN", TOKEN), None);
    let (mut socket, request) = broker.request();
    assert_eq!(request["programResume"], true);
    assert!(!request.to_string().contains(TOKEN));
    grant(&mut socket);
    let output = |socket: &mut UnixStream, bytes: &[u8]| {
        send(
            socket,
            json!({"op":"output", "epoch":42, "data":STANDARD.encode(bytes)}),
        );
    };
    let (command, keys) = resume_command();
    // Partway through a title, then through a character.
    output(&mut socket, b"\x1b]0;ti");
    send(&mut socket, resume_frame(command.clone()));
    output(&mut socket, b"tle\x07\xe8\xa1");
    output(&mut socket, b"\xa8after");
    let (before, reported) = resume_report(&mut pty, client.pid());
    assert!(
        before.ends_with("\x1b]0;title\x07表after".as_bytes()),
        "{}",
        before.escape_ascii()
    );
    assert_eq!(reported, keys);

    // A session with nothing to resume yet, such as after /new, and one with something again.
    send(&mut socket, resume_frame(Value::Null));
    assert_eq!(resume_report(&mut pty, client.pid()), (vec![], "clear=1".into()));
    send(&mut socket, resume_frame(command));
    assert_eq!(resume_report(&mut pty, client.pid()), (vec![], keys));
    // The user's quit, whose clear lands even if Pi's last output is cut short, before the terminal is restored.
    output(&mut socket, b"\x1b[");
    send(&mut socket, resume_frame(Value::Null));
    send(&mut socket, json!({"op":"exit", "code":0}));
    assert_eq!(
        resume_report(&mut pty, client.pid()),
        (b"\x1b[".to_vec(), "clear=1".into())
    );
    code(client.finish(), 0);
}

#[test]
fn the_terminal_keeps_its_way_to_resume_unless_the_session_leaves_it() {
    let (command, keys) = resume_command();
    for ending in ["SIGTERM", "SIGHUP", "exit", "lightd gone", "taken"] {
        let broker = Broker::fixture();
        let mut pty = Pty::open();
        let client = pty.spawn(broker.client(&[]).env("OSC7577_TOKEN", TOKEN), None);
        let (mut socket, _) = broker.request();
        grant(&mut socket);
        send(&mut socket, resume_frame(command.clone()));
        assert_eq!(resume_report(&mut pty, client.pid()).1, keys);
        let pid = client.pid();
        match ending {
            "SIGTERM" => assert_eq!(unsafe { libc::kill(pid, libc::SIGTERM) }, 0),
            "SIGHUP" => assert_eq!(unsafe { libc::kill(pid, libc::SIGHUP) }, 0),
            // As when lightd is stopped, or the session crashes: the host says nothing of the command.
            "exit" => send(&mut socket, json!({"op":"exit", "code":0})),
            "lightd gone" => drop(socket),
            _ => {
                send(&mut socket, json!({"op":"taken", "number":1}));
                assert_eq!(resume_report(&mut pty, pid).1, "clear=1");
            }
        }
        client.finish();
        let rest = String::from_utf8_lossy(&pty.settled_output()).into_owned();
        assert!(!rest.contains("]7577;"), "{ending}: {rest:?}");
    }
}

#[test]
fn a_continued_client_reports_again_how_to_resume() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let shell = pty.spawn_job(broker.client(&[]).env("OSC7577_TOKEN", TOKEN));
    let (mut socket, _) = broker.request();
    let client = job(&shell);
    grant(&mut socket);
    let (command, keys) = resume_command();
    send(&mut socket, resume_frame(command));
    assert_eq!(resume_report(&mut pty, client).1, keys);
    assert_eq!(unsafe { libc::kill(client, libc::SIGTSTP) }, 0);
    until(|| state(client).starts_with('T'));
    assert_eq!(unsafe { libc::kill(client, libc::SIGCONT) }, 0);
    assert_eq!(resume_report(&mut pty, client).1, keys);
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(shell.finish(), 0);
}

#[test]
fn without_a_token_nothing_is_asked_or_reported() {
    let broker = Broker::fixture();
    let mut pty = Pty::open();
    let client = pty.spawn(&mut broker.client(&[]), None);
    let (mut socket, request) = broker.request();
    assert!(request.get("programResume").is_none());
    grant(&mut socket);
    send(&mut socket, resume_frame(resume_command().0));
    send(&mut socket, json!({"op":"exit", "code":0}));
    code(client.finish(), 0);
    let output = String::from_utf8_lossy(&pty.settled_output()).into_owned();
    assert!(!output.contains("7577"), "{output:?}");
}

fn write_config(path: PathBuf, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A new session against a lightd that reports `model` hosts of `per_host` sessions, with `broker.dir` as
/// both HOME and the project directory, and `env` set; returns what `light` said on stderr.
fn new_against_lightd(broker: &Broker, model: &str, per_host: u64, env: &[(&str, &str)]) -> String {
    let pty = Pty::open();
    let client = pty.spawn(
        broker.client(&[]).env("HOME", &broker.dir).envs(env.iter().copied()),
        None,
    );
    let mut socket = broker.accept();
    receive(&mut socket);
    send(
        &mut socket,
        json!({"op":"hello", "version":wire::VERSION, "model":model, "sessionsPerHost":per_host, "release":env!("CARGO_PKG_VERSION")}),
    );
    assert_eq!(receive(&mut socket)["op"], "create");
    grant(&mut socket);
    send(&mut socket, json!({"op":"exit", "code":0}));
    let output = client.finish();
    code(output.clone(), 0);
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn config_files_set_what_light_expects_of_lightd_and_the_project_cannot() {
    let broker = Broker::fixture();
    write_config(
        broker.dir.join(".config/light/config.json"),
        r#"{"host":{"model":"worker","sessionsPerShard":3}}"#,
    );
    write_config(
        broker.dir.join(".light/config.json"),
        r#"{"host":{"model":"shared"},"unknown":1}"#,
    );
    let stderr = new_against_lightd(&broker, "worker", 5, &[]);
    assert!(
        stderr
            .contains("lightd is running 5 sessions per host, not 3 (host.sessionsPerShard, LIGHT_SESSIONS_PER_HOST)"),
        "{stderr}"
    );
    assert!(!stderr.contains("hosts, not"), "{stderr}");
    assert!(stderr.contains(".light/config.json: host.model is ignored"), "{stderr}");
    assert!(
        stderr.contains("unknown key unknown is ignored; valid keys: host"),
        "{stderr}"
    );
}

#[test]
fn the_environment_beats_the_config_files() {
    let broker = Broker::fixture();
    write_config(
        broker.dir.join(".config/light/config.json"),
        r#"{"host":{"model":"worker","sessionsPerShard":3}}"#,
    );
    let stderr = new_against_lightd(
        &broker,
        "shared",
        7,
        &[("LIGHT_HOST_MODEL", "shared"), ("LIGHT_SESSIONS_PER_HOST", "7")],
    );
    assert!(!stderr.contains("lightd is running"), "{stderr}");
}

#[test]
fn a_bad_config_stops_light_before_it_connects() {
    let broker = Broker::fixture();
    let file = broker.dir.join("xdg/light/config.json");
    write_config(file.clone(), r#"{"host":{"model":"mixed"}}"#);
    let pty = Pty::open();
    let client = pty.spawn(
        broker
            .client(&[])
            .env("HOME", &broker.dir)
            .env("XDG_CONFIG_HOME", broker.dir.join("xdg")),
        None,
    );
    let output = client.finish();
    assert_eq!(output.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(&format!(
            "light: {}: host.model must be dedicated, worker or shared",
            file.display()
        )),
        "{stderr}"
    );
    broker.listener.set_nonblocking(true).unwrap();
    assert_eq!(broker.listener.accept().unwrap_err().kind(), io::ErrorKind::WouldBlock);
}

/// `light reload` against a fake lightd that answers with `reply`; returns the request it got and the output.
fn reload_against(broker: &Broker, env: &[(&str, &str)], reply: Value) -> (Value, Output) {
    let client = Client::spawn(
        broker
            .client(&["reload"])
            .env("HOME", &broker.dir)
            .envs(env.iter().copied()),
    );
    let (mut socket, request) = broker.request();
    send(&mut socket, reply);
    (request, client.finish())
}

#[test]
fn reload_sends_the_resolved_settings_and_says_what_changed() {
    let broker = Broker::fixture();
    write_config(
        broker.dir.join(".config/light/config.json"),
        r#"{"host":{"model":"worker","sessionsPerShard":3,"workerHeapMb":512},"nap":{"enabled":false,"afterIdleMs":90000},"hibernate":{"enabled":false}}"#,
    );
    write_config(broker.dir.join(".light/config.json"), r#"{"host":{"model":"shared"}}"#);
    // The environment beats the user file; the project file cannot set a daemon-wide key.
    let (request, output) = reload_against(
        &broker,
        &[("LIGHT_SESSIONS_PER_HOST", "9")],
        json!({"op":"reload", "changed":{"model":["shared", "worker"], "sessionsPerHost":[10, 9], "workerHeapMb":[null, 512],
            "nap.enabled":[true, false], "nap.afterIdleMs":[60000, 90000], "hibernate.enabled":[true, false]},
            "left":{"shared":12}}),
    );
    assert_eq!(
        request,
        json!({"op":"reload", "model":"worker", "sessionsPerHost":9, "workerHeapMb":512,
            "nap":{"enabled":false, "afterIdleMs":90_000}, "hibernate":{"enabled":false}})
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        stdout,
        "lightd: host.model shared → worker (applies to new sessions; 12 sessions stay on shared hosts)\n\
         lightd: host.sessionsPerShard 10 → 9 (applies to new hosts)\n\
         lightd: host.workerHeapMb default → 512 (applies to new worker hosts)\n\
         lightd: nap.enabled true → false (applies to running sessions too)\n\
         lightd: nap.afterIdleMs 60000 → 90000 (applies to running sessions too)\n\
         lightd: hibernate.enabled true → false (applies to running sessions too)\n"
    );
    assert!(
        String::from_utf8_lossy(&output.stderr).contains(".light/config.json: host.model is ignored"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    code(output, 0);
}

#[test]
fn reload_with_no_defaults_asks_for_the_defaults_and_reports_no_change() {
    let broker = Broker::fixture();
    let (request, output) = reload_against(&broker, &[], json!({"op":"reload", "changed":{}, "left":{}}));
    assert_eq!(
        request,
        json!({"op":"reload", "model":"shared", "sessionsPerHost":10, "workerHeapMb":null,
            "nap":{"enabled":true, "afterIdleMs":60_000}, "hibernate":{"enabled":true}})
    );
    assert_eq!(String::from_utf8_lossy(&output.stdout), "lightd: settings unchanged\n");
    code(output, 0);
}

#[test]
fn reload_without_a_lightd_says_so_and_starts_nothing() {
    let broker = Broker::fixture();
    let missing = broker.dir.join("none/s");
    let mut command = broker.client(&["reload"]);
    command.env("LIGHT_SOCKET", &missing).env("HOME", &broker.dir);
    DirBuilder::new().mode(0o700).create(broker.dir.join("none")).unwrap();
    let output = Client::spawn(&mut command).finish();
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "lightd is not running; nothing to reload (settings are read when it starts)\n"
    );
    assert!(!missing.exists());
    code(output, 0);
}

#[test]
fn reload_with_a_bad_config_fails_before_connecting() {
    let broker = Broker::fixture();
    for (env, message) in [
        (&[][..], "host.model must be dedicated, worker or shared"),
        (
            &[("LIGHT_HOST_MODEL", "worker"), ("LIGHT_WORKER_HEAP_MB", "big")][..],
            "LIGHT_WORKER_HEAP_MB must be a positive integer",
        ),
    ] {
        write_config(
            broker.dir.join(".config/light/config.json"),
            if env.is_empty() {
                r#"{"host":{"model":"mixed"}}"#
            } else {
                "{}"
            },
        );
        let output = Client::spawn(
            broker
                .client(&["reload"])
                .env("HOME", &broker.dir)
                .envs(env.iter().copied()),
        )
        .finish();
        assert!(
            String::from_utf8_lossy(&output.stderr).contains(message),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(output.stdout.is_empty());
        code(output, 1);
    }
    broker.listener.set_nonblocking(true).unwrap();
    assert_eq!(broker.listener.accept().unwrap_err().kind(), io::ErrorKind::WouldBlock);
}

#[test]
fn reload_says_when_the_spare_host_did_not_start() {
    let broker = Broker::fixture();
    let (_, output) = reload_against(
        &broker,
        &[],
        json!({"op":"reload", "changed":{}, "left":{}, "spare":"spare host did not start: out of memory"}),
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "lightd: warning: spare host did not start: out of memory; see lightd.log\n"
    );
    code(output, 0);
}

#[test]
fn reload_against_a_lightd_that_predates_it_says_to_restart() {
    let broker = Broker::fixture();
    let (_, output) = reload_against(&broker, &[], json!({"op":"error", "message":"unknown light operation"}));
    assert!(String::from_utf8_lossy(&output.stderr).contains("lightd is too old to reload"));
    code(output, 1);
}

#[test]
fn the_mismatch_warning_points_to_reload() {
    let broker = Broker::fixture();
    let stderr = new_against_lightd(&broker, "worker", 5, &[("LIGHT_HOST_MODEL", "shared")]);
    assert!(
        stderr.contains(
            "lightd is running worker hosts, not shared (host.model, LIGHT_HOST_MODEL); run light reload to apply"
        ),
        "{stderr}"
    );
}
