// End-to-end tests: a real lightd on a private temp socket, hosting tests/fixtures/stub-host.mjs.
use base64::{Engine, engine::general_purpose::STANDARD};
use light::wire;
use serde_json::{Value, json};
use std::fs::{self, DirBuilder, File};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(10);
const PINNED_NODE: &str = "/Users/jacob/.asdf/installs/nodejs/24.16.0/bin/node";
static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

fn node() -> PathBuf {
    if let Some(node) = std::env::var_os("LIGHT_NODE") { return node.into(); }
    if Path::new(PINNED_NODE).exists() { return PINNED_NODE.into(); }
    std::env::split_paths(&std::env::var_os("PATH").unwrap()).map(|dir| dir.join("node"))
        .find(|path| path.is_file()).expect("set LIGHT_NODE to a Node executable")
}

fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !predicate() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn alive(pid: u64) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

struct Daemon {
    dir: PathBuf,
    child: Option<Child>,
}

impl Daemon {
    fn dir(mode: u32) -> PathBuf {
        let dir = PathBuf::from(format!("/tmp/lb-{}-{}", std::process::id(), SEQUENCE.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&dir);
        DirBuilder::new().mode(mode).create(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(mode)).unwrap();
        dir
    }

    fn command(dir: &Path) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_lightd"));
        command.env_clear().env("LIGHT_SOCKET", dir.join("s")).env("LIGHT_NODE", node())
            .env("LIGHT_PI_HOST", Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-host.mjs"))
            .env("PATH", "/usr/bin:/bin").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        command
    }

    fn start() -> Self {
        let dir = Self::dir(0o700);
        let child = Self::command(&dir).spawn().unwrap();
        let daemon = Self { dir, child: Some(child) };
        // The socket file appears at bind(), slightly before listen() accepts connections.
        until("lightd socket", || UnixStream::connect(daemon.socket()).is_ok());
        daemon
    }

    fn socket(&self) -> PathBuf {
        self.dir.join("s")
    }

    fn connect(&self) -> Conn {
        let mut stream = UnixStream::connect(self.socket()).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        wire::write_frame(&mut stream, &json!({"op":"hello", "version":1})).unwrap();
        let mut conn = Conn { stream, epoch: 0 };
        assert_eq!(conn.next(), json!({"op":"hello", "version":1}));
        conn
    }

    fn create(&self, argv: &[&str], env: Value, cols: u16, rows: u16) -> (Conn, String, u64) {
        let mut conn = self.connect();
        conn.send(json!({"op":"create", "cwd":self.dir.canonicalize().unwrap(), "env":env, "argv":argv, "cols":cols, "rows":rows}));
        let grant = conn.next();
        assert_eq!(grant["op"], "grant", "{grant}");
        conn.epoch = grant["epoch"].as_u64().unwrap();
        conn.output_until(b"ready ");
        (conn, grant["id"].as_str().unwrap().to_owned(), grant["hostPid"].as_u64().unwrap())
    }

    fn attach(&self, id: &str, cols: u16, rows: u16) -> Conn {
        let mut conn = self.connect();
        conn.send(json!({"op":"attach", "id":id, "cols":cols, "rows":rows}));
        let grant = conn.next();
        assert_eq!((grant["op"].as_str(), grant["id"].as_str()), (Some("grant"), Some(id)), "{grant}");
        conn.epoch = grant["epoch"].as_u64().unwrap();
        conn
    }

    fn light(&self, args: &[&str]) -> Value {
        let output = Command::new(env!("CARGO_BIN_EXE_light")).env_clear().env("LIGHT_SOCKET", self.socket())
            .args(args).stdin(Stdio::null()).output().unwrap();
        assert!(output.status.success(), "light {args:?}: {}", String::from_utf8_lossy(&output.stderr));
        serde_json::from_slice(&output.stdout).unwrap()
    }

    fn list(&self) -> Vec<Value> {
        self.light(&["list"])["sessions"].as_array().unwrap().clone()
    }

    fn stop(&mut self) -> Output {
        let child = self.child.take().unwrap();
        unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
        child.wait_with_output().unwrap()
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
            let deadline = Instant::now() + WAIT;
            while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct Conn {
    stream: UnixStream,
    epoch: u64,
}

impl Conn {
    fn send(&mut self, frame: Value) {
        wire::write_frame(&mut self.stream, &frame).unwrap();
    }

    fn next(&mut self) -> Value {
        wire::read_frame(&mut self.stream).unwrap().expect("broker closed the connection")
    }

    fn input(&mut self, text: &str) {
        let epoch = self.epoch;
        self.send(json!({"op":"input", "epoch":epoch, "data":STANDARD.encode(text)}));
    }

    /// Collects output for this epoch until `token` appears; any other frame fails the test.
    fn output_until(&mut self, token: &[u8]) -> Vec<u8> {
        let mut output = Vec::new();
        while !output.windows(token.len()).any(|bytes| bytes == token) {
            let frame = self.next();
            assert_eq!((frame["op"].as_str(), frame["epoch"].as_u64()), (Some("output"), Some(self.epoch)),
                "while waiting for {:?} after {:?}: {frame}", String::from_utf8_lossy(token), String::from_utf8_lossy(&output));
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
        }
        output
    }

    /// Skips output frames and returns the first other frame.
    fn next_control(&mut self) -> Value {
        loop {
            let frame = self.next();
            if frame["op"] != "output" { return frame; }
        }
    }
}

fn find<'a>(sessions: &'a [Value], id: &str) -> Option<&'a Value> {
    sessions.iter().find(|session| session["id"] == id)
}

#[test]
fn create_relays_io_and_scrubs_host_environment() {
    let daemon = Daemon::start();
    let env = json!({"PATH":"/usr/bin:/bin", "STUB_KEPT":"yes", "LIGHT_SLOT_ID":"forged", "LIGHT_EXTRA":"x",
        "OSC7577_TOKEN":"secret", "NODE_OPTIONS":"--require /nonexistent"});
    let mut conn = daemon.connect();
    conn.send(json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":env, "argv":["--model", "a b", ""], "cols":91, "rows":33}));
    let grant = conn.next();
    let id = grant["id"].as_str().unwrap().to_owned();
    conn.epoch = grant["epoch"].as_u64().unwrap();
    assert!(alive(grant["hostPid"].as_u64().unwrap()));
    conn.output_until(br#"ready size 91x33 argv=["--model","a b",""]"#);

    conn.input("hello\r");
    conn.output_until(b"echo:hello");
    conn.input("env\r");
    // The PTY's ONLCR turns the stub's \r\n into \r\r\n.
    let output = conn.output_until(b"}\r");
    let line = String::from_utf8_lossy(&output);
    let report: Value = serde_json::from_str(line[line.find("env {").unwrap() + 4..].trim()).unwrap();
    let storage = daemon.dir.canonicalize().unwrap().join("storage").join(&id);
    assert_eq!(report["env"], json!({
        "STUB_KEPT":"yes",
        "LIGHT_SLOT_ID":id,
        "LIGHT_STORAGE_ROOT":storage,
        "LIGHT_HOST_CONTROL":report["env"]["LIGHT_HOST_CONTROL"],
    }));
    assert!(report["env"]["LIGHT_HOST_CONTROL"].as_str().unwrap().starts_with(daemon.dir.canonicalize().unwrap().to_str().unwrap()));
    assert_eq!(report["storageMode"], "700");
    assert_eq!(report["cwd"], json!(daemon.dir.canonicalize().unwrap()));
}

#[test]
fn reattach_redraws_before_revoking_previous_writer() {
    let daemon = Daemon::start();
    let (mut first, id, _) = daemon.create(&[], json!({}), 80, 24);

    let mut second = daemon.connect();
    second.send(json!({"op":"attach", "id":id, "cols":100, "rows":40}));
    // The first writer sees no redraw bytes, only its revocation.
    assert_eq!(first.next_control(), json!({"op":"revoke", "epoch":first.epoch, "reason":"replaced"}));
    let grant = second.next();
    assert_eq!(grant["op"], "grant");
    second.epoch = grant["epoch"].as_u64().unwrap();
    assert!(second.epoch > first.epoch);
    second.output_until(b"[redraw 1] size 100x40");

    // The revoked epoch can no longer write.
    first.input("stale\r");
    assert_eq!(first.next(), json!({"op":"error", "message":"stale attachment epoch"}));
    second.input("fresh\r");
    second.output_until(b"echo:fresh");

    // Detach keeps the host; a later attach redraws again.
    second.send(json!({"op":"detach"}));
    assert_eq!(second.next_control(), json!({"op":"ok", "id":id}));
    let session = daemon.list();
    assert_eq!(find(&session, &id).unwrap()["attached"], false);
    let mut third = daemon.attach(&id, 70, 20);
    third.output_until(b"[redraw 2] size 70x20");
}

#[test]
fn detach_from_another_client_revokes_writer() {
    let daemon = Daemon::start();
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(daemon.light(&["detach", &id]), json!({"op":"ok", "id":id}));
    assert_eq!(conn.next_control(), json!({"op":"revoke", "epoch":conn.epoch, "reason":"detached"}));
    assert!(alive(pid));
}

#[test]
fn resize_reaches_host_pty() {
    let daemon = Daemon::start();
    let (mut conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    let epoch = conn.epoch;
    conn.send(json!({"op":"resize", "epoch":epoch, "cols":132, "rows":43}));
    conn.output_until(b"size 132x43");
    conn.send(json!({"op":"resize", "epoch":epoch, "cols":0, "rows":43}));
    assert_eq!(conn.next_control(), json!({"op":"error", "message":"invalid terminal size"}));
}

#[test]
fn kill_quits_host_and_notifies_writer() {
    let daemon = Daemon::start();
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(daemon.light(&["kill", &id]), json!({"op":"ok", "id":id, "forced":false, "code":0}));
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    assert!(find(&daemon.list(), &id).is_none());
    until("host reaped", || !alive(pid));
}

#[test]
fn host_exit_propagates_and_cleans_up() {
    let daemon = Daemon::start();
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    conn.input("exit 7\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":7}));
    assert!(find(&daemon.list(), &id).is_none());
    until("host reaped", || !alive(pid));
    let control = fs::read_dir(daemon.dir.join(fs::read_dir(&daemon.dir).unwrap().map(|e| e.unwrap().file_name())
        .find(|name| name.to_string_lossy().starts_with('h')).unwrap())).unwrap().count();
    assert_eq!(control, 0, "control socket removed");
}

#[test]
fn list_status_and_nap_wake_relay_host_control() {
    let daemon = Daemon::start();
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    let entry = find(&daemon.list(), &id).cloned().unwrap();
    assert_eq!((entry["attached"].as_bool(), entry["renderer"].as_str()), (Some(true), Some("awake")));
    assert_eq!(entry["hostPid"].as_u64(), Some(pid));

    let status = daemon.light(&["status", &id]);
    assert_eq!((status["op"].as_str(), status["activity"].as_str(), status["reason"].as_str()), (Some("ok"), Some("idle"), Some("stub status")));
    assert_eq!(daemon.light(&["nap", &id])["renderer"], "napped");
    assert_eq!(find(&daemon.list(), &id).unwrap()["renderer"], "napped");
    assert_eq!(daemon.light(&["status", &id])["renderer"], "napped");

    // Typing into a napped session wakes it, then delivers the input.
    conn.input("typed\r");
    let output = conn.output_until(b"echo:typed");
    let output = String::from_utf8_lossy(&output);
    assert!(output.find("[woke]").unwrap() < output.find("echo:typed").unwrap(), "{output}");
    assert_eq!(find(&daemon.list(), &id).unwrap()["renderer"], "awake");

    daemon.light(&["nap", &id]);
    assert_eq!(daemon.light(&["wake", &id])["renderer"], "awake");
    conn.output_until(b"[woke]");
}

#[test]
fn input_while_napped_is_delivered_in_order_after_wake() {
    let daemon = Daemon::start();
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    daemon.light(&["nap", &id]);
    for chunk in ["one\r", "tw", "o\r", "three\r"] { conn.input(chunk); }
    let output = conn.output_until(b"echo:three");
    let output = String::from_utf8_lossy(&output);
    let at = |needle: &str| output.find(needle).unwrap_or_else(|| panic!("missing {needle}: {output}"));
    assert!(at("[woke]") < at("echo:one") && at("echo:one") < at("echo:two") && at("echo:two") < at("echo:three"), "{output}");
    assert_eq!(output.matches("[woke]").count(), 1, "{output}");
}

#[test]
fn session_survives_client_crash() {
    let daemon = Daemon::start();
    let (conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    drop(conn);
    until("broker notices the dropped client", || find(&daemon.list(), &id).unwrap()["attached"] == false);
    assert!(alive(pid));
    let mut conn = daemon.attach(&id, 80, 24);
    conn.input("again\r");
    conn.output_until(b"echo:again");
}

#[test]
fn oversized_frame_is_rejected_and_broker_keeps_serving() {
    let daemon = Daemon::start();
    let mut conn = daemon.connect();
    conn.stream.write_all(&((wire::MAX_FRAME + 1) as u32).to_be_bytes()).unwrap();
    assert_eq!(conn.next(), json!({"op":"error", "message":"invalid light frame"}));
    assert!(wire::read_frame(&mut conn.stream).unwrap().is_none());
    assert_eq!(daemon.list(), Vec::<Value>::new());
}

#[test]
fn refuses_shared_socket_directory() {
    let dir = Daemon::dir(0o755);
    let output = Daemon::command(&dir).output().unwrap();
    let _ = fs::remove_dir_all(&dir);
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("0700"), "{}", String::from_utf8_lossy(&output.stderr));
}

#[test]
fn sigterm_quits_hosts_and_removes_socket() {
    let mut daemon = Daemon::start();
    let (mut conn, _, pid) = daemon.create(&[], json!({}), 80, 24);
    let output = daemon.stop();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    assert!(!alive(pid));
    assert!(!daemon.socket().exists());
}

/// A terminal for the real `light` client, drained continuously so a dying client never blocks on it.
struct Pty {
    master: File,
    slave: File,
    output: Arc<Mutex<Vec<u8>>>,
}

impl Pty {
    fn open() -> Self {
        let (mut master, mut slave) = (-1, -1);
        let mut size = libc::winsize { ws_col: 77, ws_row: 22, ws_xpixel: 0, ws_ypixel: 0 };
        assert_eq!(unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) }, 0);
        for fd in [master, slave] {
            assert_ne!(unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) }, -1);
        }
        let master = unsafe { File::from_raw_fd(master) };
        let output = Arc::new(Mutex::new(Vec::new()));
        let (mut reader, sink) = (master.try_clone().unwrap(), output.clone());
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
            while let Ok(count @ 1..) = reader.read(&mut buf) {
                sink.lock().unwrap().extend(&buf[..count]);
            }
        });
        Self { master, slave: unsafe { File::from_raw_fd(slave) }, output }
    }

    fn spawn(&self, daemon: &Daemon, args: &[&str], id_fd: Option<RawFd>) -> Child {
        let mut command = Command::new(env!("CARGO_BIN_EXE_light"));
        command.env_clear().env("LIGHT_SOCKET", daemon.socket()).current_dir(&daemon.dir).args(args)
            .stdin(self.slave.try_clone().unwrap()).stdout(self.slave.try_clone().unwrap()).stderr(Stdio::piped());
        if id_fd.is_some() { command.env("LIGHT_ID_FD", "9"); }
        unsafe {
            command.pre_exec(move || {
                if libc::setsid() == -1 || libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) == -1
                    || id_fd.is_some_and(|fd| libc::dup2(fd, 9) == -1) {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        command.spawn().unwrap()
    }

    fn wait_for(&self, token: &str) {
        until(token, || String::from_utf8_lossy(&self.output.lock().unwrap()).contains(token));
    }

    fn type_keys(&mut self, keys: &[u8]) {
        self.master.write_all(keys).unwrap();
    }
}

fn finish(mut child: Child) -> Output {
    until("light client exit", || child.try_wait().unwrap().is_some());
    child.wait_with_output().unwrap()
}

#[test]
fn cli_new_detach_key_and_attach() {
    let daemon = Daemon::start();
    let mut pty = Pty::open();
    let (mut id_reader, id_writer) = UnixStream::pair().unwrap();
    id_reader.set_read_timeout(Some(WAIT)).unwrap();
    let client = pty.spawn(&daemon, &["new", "--", "--flag", "two words"], Some(id_writer.as_raw_fd()));
    drop(id_writer);
    let mut id = String::new();
    id_reader.read_to_string(&mut id).unwrap();
    let id = id.trim_end().to_owned();
    pty.wait_for(r#"ready size 77x22 argv=["--flag","two words"]"#);
    pty.type_keys(b"abc\r");
    pty.wait_for("echo:abc");
    pty.type_keys(b"\x1cd");
    let output = finish(client);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(find(&daemon.list(), &id).unwrap()["attached"], false);

    let mut pty = Pty::open();
    let client = pty.spawn(&daemon, &["attach", &id], None);
    pty.wait_for("[redraw 1] size 77x22");
    pty.type_keys(b"exit 3\r");
    assert_eq!(finish(client).status.code(), Some(3));
    assert!(find(&daemon.list(), &id).is_none());
}
