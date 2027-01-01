// End-to-end tests: a real lightd on a private temp socket, hosting tests/fixtures/stub-host.mjs.
use base64::{Engine, engine::general_purpose::STANDARD};
use light::{daemons, wire};
use serde_json::{Value, json};
use std::fs::{self, DirBuilder, File};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(10);
const RELEASE: &str = env!("CARGO_PKG_VERSION");
static SEQUENCE: AtomicUsize = AtomicUsize::new(0);

fn node() -> PathBuf {
    if let Some(node) = std::env::var_os("LIGHT_NODE") {
        return node.into();
    }
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("node"))
        .find(|path| path.is_file())
        .expect("set LIGHT_NODE to a Node executable")
}

fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !predicate() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(target_os = "macos")]
fn peer_pid(stream: &UnixStream) -> libc::pid_t {
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of_val(&pid) as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&raw mut pid).cast(),
            &mut len,
        )
    };
    assert_eq!(result, 0);
    pid
}

#[cfg(target_os = "linux")]
fn peer_pid(stream: &UnixStream) -> libc::pid_t {
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of_val(&cred) as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &mut len,
        )
    };
    assert_eq!(result, 0);
    cred.pid
}

fn alive(pid: u64) -> bool {
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

/// Every process but this one whose arguments or environment mention `dir`: a test's lightds, hosts and clients,
/// including the lightds that `light` starts, which no test holds a handle to. Exited ones show neither.
fn mentioning(dir: &Path) -> Vec<u64> {
    let needle = format!("{}/", dir.display());
    #[cfg(target_os = "linux")]
    let pids: Vec<u64> = fs::read_dir("/proc")
        .unwrap()
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse().ok()?;
            let mentions = |file| {
                fs::read(entry.path().join(file))
                    .is_ok_and(|bytes| bytes.windows(needle.len()).any(|window| window == needle.as_bytes()))
            };
            (mentions("cmdline") || mentions("environ")).then_some(pid)
        })
        .collect();
    // -E appends the environment of the user's own processes to the command.
    #[cfg(target_os = "macos")]
    let pids: Vec<u64> = {
        let ps = Command::new("ps")
            .args(["-axwwE", "-o", "pid=,command="])
            .output()
            .unwrap();
        String::from_utf8_lossy(&ps.stdout)
            .lines()
            .filter(|line| line.contains(&needle))
            .filter_map(|line| line.split_whitespace().next()?.parse().ok())
            .collect()
    };
    pids.into_iter()
        .filter(|&pid| pid != u64::from(std::process::id()))
        .collect()
}

/// Kills whatever still mentions `dir`, until nothing does: a `light` killed mid-start may have started a lightd.
fn sweep(dir: &Path) {
    let deadline = Instant::now() + WAIT;
    loop {
        let left = mentioning(dir);
        if left.is_empty() {
            return;
        }
        if Instant::now() >= deadline {
            eprintln!("could not end processes of {}: {left:?}", dir.display());
            return;
        }
        for pid in left {
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

struct Daemon {
    dir: PathBuf,
    model: String,
    socket: PathBuf,
    /// The release this lightd and the `light`s talking to it pretend to be (LIGHT_RELEASE).
    release: String,
    /// The lightd this test started; `None` when `light` starts its own.
    child: Option<Child>,
    /// `dir` belongs to another Daemon, which removes it.
    guest: bool,
}

impl Daemon {
    fn dir(mode: u32) -> PathBuf {
        let dir = PathBuf::from(format!(
            "/tmp/lb-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        DirBuilder::new().mode(mode).create(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(mode)).unwrap();
        dir
    }

    /// lightd hosting the stub as `model`: "dedicated" (stub-host.mjs on a PTY), "worker" (stub-shard.mjs)
    /// or "shared" (stub-shared.mjs).
    fn command(dir: &Path, model: &str) -> Command {
        let mut command = Command::new(env!("CARGO_BIN_EXE_lightd"));
        Self::environment(&mut command, dir, model)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        command
    }

    /// A clean environment configuring lightd, whether a test or `light` starts it. An empty `model`
    /// leaves LIGHT_HOST_MODEL unset.
    fn environment<'a>(command: &'a mut Command, dir: &Path, model: &str) -> &'a mut Command {
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        command.env_clear();
        if !model.is_empty() {
            command.env("LIGHT_HOST_MODEL", model);
        }
        command
            .env("LIGHT_SOCKET", dir.join("s.sock"))
            .env("LIGHT_NODE", node())
            .env("LIGHT_PI_HOST", fixtures.join("stub-host.mjs"))
            .env("LIGHT_WORKER_HOST", fixtures.join("stub-shard.mjs"))
            .env("LIGHT_SHARED_HOST", fixtures.join("stub-shared.mjs"))
            .env("PATH", "/usr/bin:/bin")
    }

    /// No lightd yet: the first `light` that needs one starts it.
    fn absent(model: &str) -> Self {
        let dir = Self::dir(0o700);
        Self {
            socket: dir.join("s.sock"),
            dir,
            model: model.to_owned(),
            release: RELEASE.to_owned(),
            child: None,
            guest: false,
        }
    }

    /// The pid of whichever lightd serves the socket, if one does.
    fn pid(&self) -> Option<libc::pid_t> {
        UnixStream::connect(self.socket()).ok().map(|stream| peer_pid(&stream))
    }

    fn start(model: &str) -> Self {
        Self::start_with(model, &[])
    }

    fn start_with(model: &str, env: &[(&str, &str)]) -> Self {
        let dir = Self::dir(0o700);
        let mut command = Self::command(&dir, model);
        command.envs(env.iter().copied());
        Self::launch(dir, model, command)
    }

    /// lightd from `command`, made by `Daemon::command(&dir, model)`.
    fn launch(dir: PathBuf, model: &str, mut command: Command) -> Self {
        let child = command.spawn().unwrap();
        let daemon = Self {
            socket: dir.join("s.sock"),
            dir,
            model: model.to_owned(),
            release: RELEASE.to_owned(),
            child: Some(child),
            guest: false,
        };
        // The socket file appears at bind(), slightly before listen() accepts connections.
        until("lightd socket", || UnixStream::connect(daemon.socket()).is_ok());
        daemon
    }

    /// lightd of `release` beside this one: in the same directory, as another release's would be.
    fn beside(&self, release: &str, model: &str) -> Self {
        let socket = self.dir.join(format!("light-{release}.sock"));
        let mut command = Self::command(&self.dir, model);
        command.env("LIGHT_SOCKET", &socket).env("LIGHT_RELEASE", release);
        let daemon = Self {
            dir: self.dir.clone(),
            model: model.to_owned(),
            socket,
            release: release.to_owned(),
            child: Some(command.spawn().unwrap()),
            guest: true,
        };
        until("lightd socket", || UnixStream::connect(daemon.socket()).is_ok());
        // A connection succeeds from the backlog before lightd serves; its hello reply says it does.
        daemon.connect();
        daemon
    }

    fn socket(&self) -> PathBuf {
        self.socket.clone()
    }

    fn log(&self) -> PathBuf {
        self.dir.join(format!("lightd-{}.log", self.release))
    }

    fn connect(&self) -> Conn {
        let mut stream = UnixStream::connect(self.socket()).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        wire::write_frame(&mut stream, &json!({"op":"hello", "version":wire::VERSION})).unwrap();
        let mut conn = Conn { stream, epoch: 0 };
        let hello = conn.next();
        assert_eq!(
            (&hello["op"], &hello["version"], &hello["model"], &hello["release"]),
            (
                &json!("hello"),
                &json!(wire::VERSION),
                &json!(self.model),
                &json!(self.release)
            )
        );
        assert!(hello["sessionsPerHost"].as_u64() > Some(0), "{hello}");
        conn
    }

    fn create(&self, argv: &[&str], env: Value, cols: u16, rows: u16) -> (Conn, String, u64) {
        self.create_in(&self.dir, argv, env, cols, rows)
    }

    fn create_in(&self, cwd: &Path, argv: &[&str], env: Value, cols: u16, rows: u16) -> (Conn, String, u64) {
        let mut conn = self.connect();
        conn.send(
            json!({"op":"create", "cwd":cwd.canonicalize().unwrap(), "env":env, "argv":argv, "cols":cols, "rows":rows}),
        );
        let grant = conn.next();
        assert_eq!(grant["op"], "grant", "{grant}");
        conn.epoch = grant["epoch"].as_u64().unwrap();
        conn.output_until(b"ready ");
        (
            conn,
            grant["id"].as_str().unwrap().to_owned(),
            grant["hostPid"].as_u64().unwrap(),
        )
    }

    fn light(&self, args: &[&str]) -> Value {
        serde_json::from_str(&self.light_text(args)).unwrap()
    }

    /// `light args` as this lightd's release, with no terminal.
    fn light_output(&self, args: &[&str]) -> Output {
        Command::new(env!("CARGO_BIN_EXE_light"))
            .env_clear()
            .env("LIGHT_SOCKET", self.socket())
            .env("LIGHT_RELEASE", &self.release)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap()
    }

    fn light_text(&self, args: &[&str]) -> String {
        let output = self.light_output(args);
        assert!(
            output.status.success(),
            "light {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    /// Sends one request on a fresh connection and returns the reply.
    fn request(&self, frame: Value) -> Value {
        let mut conn = self.connect();
        conn.send(frame);
        conn.next()
    }

    /// Asks lightd to apply these settings to the hosts it starts next; the reply as is.
    fn reload(&mut self, model: &str, per_host: u64, heap_mb: Option<u64>) -> Value {
        let mut conn = self.connect();
        conn.send(json!({"op":"reload", "model":model, "sessionsPerHost":per_host, "workerHeapMb":heap_mb}));
        let reply = conn.next();
        if reply["op"] == "reload" {
            self.model = model.to_owned();
        }
        reply
    }

    /// Sends the nap settings alone to lightd's `reload`, leaving the host settings as they are; the reply as is.
    fn reload_nap(&self, enabled: bool, after_idle_ms: u64) -> Value {
        self.request(json!({"op":"reload", "model":self.model,
            "sessionsPerHost":light::config::default_sessions_per_host(&self.model), "workerHeapMb":null,
            "nap":{"enabled":enabled, "afterIdleMs":after_idle_ms}}))
    }

    fn list(&self) -> Vec<Value> {
        self.light(&["ls", "--json"])["sessions"].as_array().unwrap().clone()
    }

    /// Host processes lightd has started (its direct children).
    fn hosts(&self) -> Vec<u64> {
        let pid = self.child.as_ref().unwrap().id().to_string();
        let output = Command::new("/usr/bin/pgrep").args(["-P", &pid]).output().unwrap();
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .map(|pid| pid.parse().unwrap())
            .collect()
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
            if std::thread::panicking()
                && let Some(mut stderr) = child.stderr.take()
            {
                // Shards inherit the pipe and may outlive lightd, so take what is there without waiting for EOF.
                unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
                let mut captured = Vec::new();
                let _ = stderr.read_to_end(&mut captured);
                eprintln!("lightd stderr:\n{}", String::from_utf8_lossy(&captured));
            }
        } else if let Some(pid) = self.pid() {
            unsafe { libc::kill(pid, libc::SIGTERM) };
            let deadline = Instant::now() + WAIT;
            while self.socket().exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        if !self.guest {
            // Whatever the test left, failing or not, ends with the directory it runs in.
            sweep(&self.dir);
            let _ = fs::remove_dir_all(&self.dir);
        }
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
        wire::read_frame(&mut self.stream)
            .unwrap()
            .expect("broker closed the connection")
    }

    fn input(&mut self, text: &str) {
        let epoch = self.epoch;
        self.send(json!({"op":"input", "epoch":epoch, "data":STANDARD.encode(text)}));
    }

    /// Collects output for this epoch until `token` appears; any other frame fails the test. Output after the
    /// token in the same frame is dropped, so a following call cannot find it.
    fn output_until(&mut self, token: &[u8]) -> Vec<u8> {
        let (mut output, mut searched) = (Vec::new(), 0);
        while !output[searched..].windows(token.len()).any(|bytes| bytes == token) {
            searched = output.len().saturating_sub(token.len() - 1);
            let frame = self.next();
            assert_eq!(
                (frame["op"].as_str(), frame["epoch"].as_u64()),
                (Some("output"), Some(self.epoch)),
                "while waiting for {:?} after {:?}: {frame}",
                String::from_utf8_lossy(token),
                String::from_utf8_lossy(&output)
            );
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
        }
        output
    }

    /// Collects output for this epoch until `token` has appeared `count` times. Unlike `output_until`, it finds tokens a
    /// stalled host wrote in one burst.
    fn output_until_count(&mut self, token: &[u8], count: usize) -> Vec<u8> {
        let mut output = Vec::new();
        while output.windows(token.len()).filter(|bytes| *bytes == token).count() < count {
            let frame = self.next();
            assert_eq!(
                (frame["op"].as_str(), frame["epoch"].as_u64()),
                (Some("output"), Some(self.epoch)),
                "while waiting for {:?} x{count} after {:?}: {frame}",
                String::from_utf8_lossy(token),
                String::from_utf8_lossy(&output)
            );
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
        }
        output
    }

    /// Skips output frames and returns the first other frame.
    fn next_control(&mut self) -> Value {
        loop {
            let frame = self.next();
            if frame["op"] != "output" {
                return frame;
            }
        }
    }
}

fn find<'a>(sessions: &'a [Value], id: &str) -> Option<&'a Value> {
    sessions.iter().find(|session| session["id"] == id)
}

fn create_relays_io_and_scrubs_host_environment(model: &str) {
    let daemon = Daemon::start(model);
    let sessions = daemon.dir.canonicalize().unwrap();
    let env = json!({"PATH":"/usr/bin:/bin", "STUB_KEPT":"yes", "LIGHT_SLOT_ID":"forged", "LIGHT_EXTRA":"x",
        "OSC7577_TOKEN":"secret", "NODE_OPTIONS":"--require /nonexistent", "PI_CODING_AGENT_SESSION_DIR":sessions});
    let mut conn = daemon.connect();
    conn.send(json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":env, "argv":["--model", "a b", ""], "cols":91, "rows":33}));
    let grant = conn.next();
    conn.epoch = grant["epoch"].as_u64().unwrap();
    assert!(alive(grant["hostPid"].as_u64().unwrap()));
    conn.output_until(br#"ready size 91x33 argv=["--model","a b",""]"#);

    conn.input("hello\r");
    conn.output_until(b"echo:hello");
    conn.input("env\r");
    // On a PTY, ONLCR turns the stub's \r\n into \r\r\n.
    let output = conn.output_until(b"}\r");
    let line = String::from_utf8_lossy(&output);
    let report: Value = serde_json::from_str(line[line.find("env {").unwrap() + 4..].trim()).unwrap();
    // Pi keeps the user's session directory: hosted sessions live where stock Pi's do.
    let mut expected = json!({"STUB_KEPT":"yes", "PI_CODING_AGENT_SESSION_DIR":sessions});
    // Only a dedicated host serves its own control socket and claims; a shard's are not the session's business.
    if model == "dedicated" {
        expected["LIGHT_HOST_CLAIMS"] = json!("1");
        expected["LIGHT_HOST_CONTROL"] = report["env"]["LIGHT_HOST_CONTROL"].clone();
        assert!(
            report["env"]["LIGHT_HOST_CONTROL"]
                .as_str()
                .unwrap()
                .starts_with(daemon.dir.canonicalize().unwrap().to_str().unwrap())
        );
    }
    assert_eq!(report["env"], expected);
    assert_eq!(report["cwd"], json!(daemon.dir.canonicalize().unwrap()));
}

fn resize_reaches_host_pty(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    let epoch = conn.epoch;
    conn.send(json!({"op":"resize", "epoch":epoch, "cols":132, "rows":43}));
    conn.output_until(b"size 132x43");
    conn.send(json!({"op":"resize", "epoch":epoch, "cols":0, "rows":43}));
    assert_eq!(
        conn.next_control(),
        json!({"op":"error", "message":"invalid terminal size"})
    );
}

fn kill_quits_host_and_notifies_writer(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(
        daemon.light(&["kill", &id]),
        json!({"op":"ok", "id":id, "forced":false, "code":0})
    );
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    assert!(find(&daemon.list(), &id).is_none());
    host_reaped_unless_spare(&daemon, model, pid);
}

/// lightd replies to `light kill` once the session has ended, which for a Pi that ignores the quit is after
/// it forces the host; the client waits for that rather than failing with a read timeout.
fn kill_waits_for_a_session_that_ignores_quit(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, id, pid) = daemon.create(&[], json!({"STUB_IGNORE_QUIT":"1"}), 80, 24);
    let start = Instant::now();
    let reply = daemon.light(&["kill", &id]);
    assert_eq!(
        (reply["op"].as_str(), reply["forced"].as_bool()),
        (Some("ok"), Some(true)),
        "{reply}"
    );
    assert!(
        start.elapsed() >= light::broker::QUIT_TIMEOUT,
        "forced after {:?}",
        start.elapsed()
    );
    assert_eq!(conn.next_control()["op"], "exit");
    assert!(find(&daemon.list(), &id).is_none());
    host_reaped_unless_spare(&daemon, model, pid);
}

/// The shared model keeps its last shard running as a spare; the others stop an emptied host.
fn host_reaped_unless_spare(daemon: &Daemon, model: &str, pid: u64) {
    if model == "shared" {
        assert_eq!(daemon.hosts(), [pid]);
    } else {
        until("host reaped", || !alive(pid));
    }
}

fn host_exit_propagates_and_cleans_up(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    conn.input("exit 7\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":7}));
    assert!(find(&daemon.list(), &id).is_none());
    host_reaped_unless_spare(&daemon, model, pid);
    let runtime = daemon.dir.join(
        fs::read_dir(&daemon.dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .find(|name| name.to_string_lossy().starts_with('h'))
            .unwrap(),
    );
    let list = || {
        let mut control: Vec<_> = fs::read_dir(&runtime)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        control.sort();
        control
    };
    // Only the spare shard's control socket, and its watchdog's, is left. The watchdog brings its socket up in its own
    // thread, so wait for that one (and only that one) to appear.
    let expected: Vec<String> = if model == "shared" {
        until("the spare's cut socket", || list().contains(&"w1.cut".into()));
        vec!["w1".into(), "w1.cut".into()]
    } else {
        vec![]
    };
    assert_eq!(list(), expected, "control socket removed");
}

fn focus(conn: &mut Conn, focused: bool) {
    conn.send(json!({"op":"terminal-focus", "epoch":conn.epoch, "focused":focused}));
}

/// A daemon whose sessions nap after a second and a half without output or input: short enough to wait for, long enough
/// that a slow runner finishes starting (and a wake) before the nap comes due.
fn quick_nap(model: &str) -> Daemon {
    Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "1500")])
}

fn napped(daemon: &Daemon, id: &str) {
    until("the session to nap", || renderer(daemon, id) == "napped");
}

fn list_status_and_terminal_focus_relay_host_control(model: &str) {
    let daemon = quick_nap(model);
    let (mut conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    let entry = find(&daemon.list(), &id).cloned().unwrap();
    assert_eq!(entry["renderer"], "awake");
    assert!(entry.get("attached").is_none());
    assert_eq!(entry["hostPid"].as_u64(), Some(pid));

    let status = daemon.light(&["status", &id]);
    assert_eq!(
        (
            status["op"].as_str(),
            status["activity"].as_str(),
            status["reason"].as_str()
        ),
        (Some("ok"), Some("idle"), Some("stub status"))
    );
    napped(&daemon, &id);
    assert_eq!(find(&daemon.list(), &id).unwrap()["renderer"], "napped");
    assert_eq!(daemon.light(&["status", &id])["renderer"], "napped");

    // Typing into a napped session wakes it, then delivers the input.
    conn.input("typed\r");
    let output = conn.output_until(b"echo:typed");
    let output = String::from_utf8_lossy(&output);
    assert!(
        output.find("[woke]").unwrap() < output.find("echo:typed").unwrap(),
        "{output}"
    );
    assert_eq!(find(&daemon.list(), &id).unwrap()["renderer"], "awake");
}

/// Which pane has focus decides nothing: a blurred pane does not nap and a focused napped pane does not wake.
fn terminal_focus_neither_naps_nor_wakes(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    focus(&mut conn, false);
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(renderer(&daemon, &id), "awake", "a blur is no reason to nap");

    let daemon = quick_nap(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    napped(&daemon, &id);
    focus(&mut conn, true);
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(renderer(&daemon, &id), "napped", "focus alone does not wake it");
    conn.input("x\r");
    conn.output_until(b"[woke]");
}

fn renderer(daemon: &Daemon, id: &str) -> String {
    find(&daemon.list(), id).unwrap()["renderer"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// A dialog or external editor makes the host refuse a nap; the broker asks again after the retry delay.
fn a_nap_the_host_defers_is_retried(model: &str) {
    let env = [("LIGHT_NAP_IDLE_MS", "200"), ("LIGHT_NAP_RETRY_MS", "300")];
    let daemon = Daemon::start_with(model, &env);
    let (mut conn, id, _) = daemon.create(&[], json!({"STUB_DEFER_NAPS":"2"}), 80, 24);
    conn.output_until_count(b"[nap deferred]", 2);
    until("the third attempt to nap", || renderer(&daemon, &id) == "napped");
}

/// `light ls` shows a session's activity without anyone asking its status: lightd asks the host itself, so a new
/// session's first state and every change after it reach the list.
fn list_shows_a_sessions_activity_as_it_changes(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    let activity = || {
        find(&daemon.list(), &id)
            .and_then(|entry| entry["activity"].as_str())
            .map(str::to_owned)
    };
    until("the session's first activity in list", || {
        activity().as_deref() == Some("idle")
    });
    conn.input("activity working\r");
    until("the new activity in list", || activity().as_deref() == Some("working"));
    conn.input("activity error\r");
    until("the error in list", || activity().as_deref() == Some("error"));
}

/// `nap.enabled: false` (LIGHT_NAP_ENABLED) keeps a session awake however long it stays quiet.
fn a_session_never_naps_with_napping_disabled(model: &str) {
    let env = [("LIGHT_NAP_ENABLED", "false"), ("LIGHT_NAP_IDLE_MS", "200")];
    let daemon = Daemon::start_with(model, &env);
    let (_conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    std::thread::sleep(Duration::from_millis(1000));
    assert_eq!(renderer(&daemon, &id), "awake", "five quiet periods and still awake");
}

/// `nap.afterIdleMs` (LIGHT_NAP_IDLE_MS) is how long a session has no output or input before it naps.
fn a_session_naps_after_the_configured_quiet_period(model: &str) {
    let daemon = Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "1500")]);
    let (_conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(renderer(&daemon, &id), "awake", "before the 1.5 s quiet period");
    until("the nap after the quiet period", || renderer(&daemon, &id) == "napped");
}

/// A reload's nap settings reach sessions that are already running, in both directions.
fn reload_changes_napping_for_a_running_session(model: &str) {
    let daemon = Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "2000")]);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    let reply = daemon.reload_nap(false, 2000);
    assert_eq!(reply["op"], "reload", "{reply}");
    assert_eq!(reply["changed"], json!({"nap.enabled":[true, false]}));
    assert_eq!(reply["nap"], json!({"enabled":false, "afterIdleMs":2000}));
    std::thread::sleep(Duration::from_millis(3000));
    assert_eq!(
        renderer(&daemon, &id),
        "awake",
        "napping was turned off while it was due"
    );

    let reply = daemon.reload_nap(true, 300);
    assert_eq!(
        reply["changed"],
        json!({"nap.enabled":[false, true], "nap.afterIdleMs":[2000, 300]})
    );
    napped(&daemon, &id);
    conn.input("x\r");
    conn.output_until(b"[woke]");
}

#[test]
fn reload_rejects_bad_nap_settings_and_changes_nothing() {
    let mut daemon = Daemon::start("dedicated");
    for nap in [
        json!({"enabled":"no", "afterIdleMs":900}),
        json!({"enabled":true, "afterIdleMs":0}),
        json!({"enabled":true}),
    ] {
        let reply = daemon.request(json!({"op":"reload", "model":"dedicated", "sessionsPerHost":2,
            "workerHeapMb":null, "nap":nap}));
        assert_eq!(reply["op"], "error", "{nap}: {reply}");
    }
    let reply = daemon.reload("dedicated", 5, None);
    assert_eq!(reply["changed"], json!({}), "a refused reload changed nothing: {reply}");
}

/// A session naps once its host has been quiet and its user idle, not while output is still streaming.
fn streaming_output_keeps_a_session_awake_until_it_goes_quiet(model: &str) {
    let daemon = Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "1000")]);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("tick 20\r");
    // Not "tick 20", which the terminal may echo back as the command is typed.
    conn.output_until(b"tick done");
    assert_eq!(
        renderer(&daemon, &id),
        "awake",
        "two seconds of output beat a one second idle limit"
    );
    until("the idle nap", || renderer(&daemon, &id) == "napped");
}

/// Typing keeps resetting the quiet period, wherever the focus is.
fn typing_keeps_a_session_awake(model: &str) {
    let daemon = Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "1000")]);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    for _ in 0..8 {
        std::thread::sleep(Duration::from_millis(200));
        conn.input("x");
    }
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(
        renderer(&daemon, &id),
        "awake",
        "1.6 s of typing outlasts a 1 s quiet period"
    );
}

/// The focus reports the client also passes on to Pi are not the user typing, and do not wake a napped session.
fn focus_reports_for_pi_are_not_typing(model: &str) {
    let daemon = Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "300")]);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    let report = |conn: &mut Conn| {
        let data = STANDARD.encode("\x1b[O");
        conn.send(json!({"op":"input", "epoch":conn.epoch, "data":data, "focus":true}));
    };
    until("the nap", || renderer(&daemon, &id) == "napped");
    report(&mut conn);
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(renderer(&daemon, &id), "napped");
}

/// A focus-in that arrives while napped is held and reaches Pi, ahead of what the user types, once it wakes.
fn focus_in_for_pi_is_delivered_after_the_wake(model: &str) {
    let daemon = quick_nap(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    napped(&daemon, &id);
    focus(&mut conn, true);
    let data = STANDARD.encode("\x1b[I");
    conn.send(json!({"op":"input", "epoch":conn.epoch, "data":data, "focus":true}));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(renderer(&daemon, &id), "napped");
    conn.input("x\r");
    conn.output_until(b"echo:\x1b[Ix");
}

fn input_while_napped_is_delivered_in_order_after_wake(model: &str) {
    let daemon = quick_nap(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    napped(&daemon, &id);
    for chunk in ["one\r", "tw", "o\r", "three\r"] {
        conn.input(chunk);
    }
    let output = conn.output_until(b"echo:three");
    let output = String::from_utf8_lossy(&output);
    let at = |needle: &str| {
        output
            .find(needle)
            .unwrap_or_else(|| panic!("missing {needle}: {output}"))
    };
    assert!(
        at("[woke]") < at("echo:one") && at("echo:one") < at("echo:two") && at("echo:two") < at("echo:three"),
        "{output}"
    );
    assert_eq!(output.matches("[woke]").count(), 1, "{output}");
}

/// Pi drawing while it is napped has lightd check on it, with a `status` no client asked for. A key typed while that
/// check is in flight must still wake the session: nothing else will, however long it waits.
fn input_during_lightds_own_status_check_wakes_a_napped_session(model: &str) {
    let daemon = Daemon::start_with(model, &[("LIGHT_NAP_IDLE_MS", "1500")]);
    let (mut conn, id, _) = daemon.create(&[], json!({"STUB_STATUS_DELAY_MS":"2000"}), 80, 24);
    conn.input("draw 3000\r");
    napped(&daemon, &id);
    conn.output_until(b"[draw]");
    // Let lightd start its check, which the host holds for two seconds.
    std::thread::sleep(Duration::from_millis(300));
    conn.input("x\r");
    let output = conn.output_until(b"echo:x");
    let output = String::from_utf8_lossy(&output);
    assert!(output.contains("[woke]"), "{output}");
    until("the renderer to report awake", || renderer(&daemon, &id) == "awake");
}

/// A resize while napped wakes the pane: it must look exactly like an awake one at its new size.
fn a_resize_wakes_a_napped_session(model: &str) {
    let daemon = quick_nap(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    napped(&daemon, &id);
    conn.send(json!({"op":"resize", "epoch":conn.epoch, "cols":100, "rows":30}));
    conn.output_until(b"[woke]");
    until("the renderer to report awake", || renderer(&daemon, &id) == "awake");
}

/// A client that attaches again (back from a suspend) wakes a napped session before the host redraws.
fn a_client_coming_back_wakes_a_napped_session(model: &str) {
    let daemon = quick_nap(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    napped(&daemon, &id);
    conn.send(json!({"op":"redraw", "epoch":conn.epoch}));
    conn.output_until(b"[woke]");
    until("the renderer to report awake", || renderer(&daemon, &id) == "awake");
}

/// A host that wakes itself (a dialog, a warning, the agent) is logged with its reason, and a wake with nothing
/// behind it backs the next nap off instead of cycling every quiet period.
fn a_session_that_wakes_itself_is_logged_and_naps_again(model: &str) {
    let mut daemon = quick_nap(model);
    let mut stderr = daemon.child.as_mut().unwrap().stderr.take().unwrap();
    unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let mut log = Vec::new();
    let mut woke = |reason: &str| {
        let _ = stderr.read_to_end(&mut log);
        String::from_utf8_lossy(&log)
            .matches(&format!("woke itself ({reason})"))
            .count()
    };
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("selfwake 4000 notice\r");
    napped(&daemon, &id);
    conn.output_until(b"[self-woke]");
    until("the wake in lightd's log", || woke("notice") == 1);
    assert_eq!(renderer(&daemon, &id), "awake");
    // Nothing more to draw, so it naps again once it has been quiet.
    napped(&daemon, &id);
}

fn slow_writer_holds_back_output_instead_of_losing_it(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    // Far more than the broker's 1 MiB per-client queue, read only after it has piled up.
    conn.input("flood 3000000\r");
    std::thread::sleep(Duration::from_millis(500));
    let output = conn.output_until(b"<flood-end>");
    assert!(output.iter().filter(|&&byte| byte == b'x').count() >= 3_000_000);
    conn.input("after\r");
    conn.output_until(b"echo:after");
}

/// A session lives as long as its terminal: once its client is gone, lightd quits it through Pi.
fn ended_through_quit(daemon: &Daemon, model: &str, id: &str, pid: u64, since: Instant) {
    until("session ended", || find(&daemon.list(), id).is_none());
    // A forced end would take QUIT_TIMEOUT; Pi's own quit is what ended it.
    assert!(
        since.elapsed() < light::broker::QUIT_TIMEOUT,
        "forced after {:?}",
        since.elapsed()
    );
    host_reaped_unless_spare(daemon, model, pid);
    if model == "shared" {
        assert_eq!(shard_sessions(daemon, id), Some(0));
    }
}

fn client_disconnect_ends_the_session(model: &str) {
    let daemon = Daemon::start(model);
    let (conn, id, pid) = daemon.create(&[], json!({}), 80, 24);
    let since = Instant::now();
    drop(conn);
    ended_through_quit(&daemon, model, &id, pid, since);
}

/// `light` on a terminal that goes away, as a closed terminal hangs it up or as something kills it.
fn light_losing_its_terminal_ends_the_session(model: &str, signal: libc::c_int) {
    let daemon = Daemon::start(model);
    let pty = Pty::open();
    let client = pty.spawn(&daemon, &[], None);
    pty.wait_for("ready size 77x22");
    let session = daemon.list().pop().unwrap();
    let (id, pid) = (
        session["id"].as_str().unwrap().to_owned(),
        session["hostPid"].as_u64().unwrap(),
    );
    let since = Instant::now();
    unsafe { libc::kill(client.id() as libc::pid_t, signal) };
    let status = finish(client).status;
    if signal == libc::SIGHUP {
        assert_eq!(status.code(), Some(128 + libc::SIGHUP));
    }
    ended_through_quit(&daemon, model, &id, pid, since);
}

fn light_hangup_ends_the_session(model: &str) {
    light_losing_its_terminal_ends_the_session(model, libc::SIGHUP);
}

fn light_killed_ends_the_session(model: &str) {
    light_losing_its_terminal_ends_the_session(model, libc::SIGKILL);
}

fn oversized_frame_is_rejected_and_broker_keeps_serving(model: &str) {
    let daemon = Daemon::start(model);
    let mut conn = daemon.connect();
    conn.stream
        .write_all(&((wire::MAX_FRAME + 1) as u32).to_be_bytes())
        .unwrap();
    assert_eq!(conn.next(), json!({"op":"error", "message":"invalid light frame"}));
    assert!(wire::read_frame(&mut conn.stream).unwrap().is_none());
    assert_eq!(daemon.list(), Vec::<Value>::new());
}

fn sessions_are_numbered_and_resolved_by_reference(model: &str) {
    let daemon = Daemon::start(model);
    let (alpha, beta) = (daemon.dir.join("alpha"), daemon.dir.join("beta"));
    fs::create_dir(&alpha).unwrap();
    fs::create_dir(&beta).unwrap();
    let (_one, first, _) = daemon.create_in(&alpha, &["-n", "fixer"], json!({}), 80, 24);
    let (_two, second, _) = daemon.create_in(&beta, &["--name", "2"], json!({}), 80, 24);

    let sessions = daemon.list();
    let entry = find(&sessions, &first).unwrap();
    assert_eq!(
        (&entry["number"], &entry["name"], &entry["cwd"], &entry["model"]),
        (
            &json!(1),
            &json!("fixer"),
            &json!(alpha.canonicalize().unwrap()),
            &json!(model)
        ),
        "{entry}"
    );
    assert!(entry["age"].is_u64(), "{entry}");
    assert_eq!(find(&sessions, &second).unwrap()["number"], 2);
    let table = daemon.light_text(&["ls"]);
    let lines: Vec<&str> = table.lines().collect();
    assert_eq!(lines.len(), 3, "{table}");
    assert!(lines[0].starts_with("SESSION  "), "{table}");
    let line = |label: &str, folder: &str| {
        lines.iter().any(|line| {
            let columns: Vec<&str> = line.split("  ").filter(|cell| !cell.is_empty()).collect();
            columns[0].trim() == label && columns[1].trim().ends_with(folder) && columns[2].trim() == model
        })
    };
    assert!(line("1 fixer", "/alpha") && line("2 2", "/beta"), "{table}");

    let status = |reference: &str| daemon.request(json!({"op":"status", "id":reference}));
    assert_eq!(status(&first)["id"], first.as_str());
    assert_eq!(status("fixer")["id"], first.as_str());
    assert_eq!(status("alpha")["id"], first.as_str());
    assert_eq!(status("beta")["id"], second.as_str());
    // A number beats a name or folder that looks like one.
    assert_eq!(status("1")["id"], first.as_str());
    assert_eq!(status("2")["id"], second.as_str());
    assert_eq!(status("9")["message"], "unknown session \"9\"");
    // Both IDs share the daemon's runtime prefix.
    let prefix = &first[..first.find('-').unwrap() + 1];
    let ambiguous = status(prefix)["message"].as_str().unwrap().to_owned();
    assert!(
        ambiguous.starts_with(&format!("ambiguous session \"{prefix}\"")),
        "{ambiguous}"
    );
    assert!(ambiguous.contains(&first) && ambiguous.contains(&second), "{ambiguous}");

    // Numbers are never reused while the daemon runs.
    assert_eq!(daemon.request(json!({"op":"kill", "id":"1"}))["id"], first.as_str());
    let (_three, third, _) = daemon.create_in(&beta, &["-n", "alpha"], json!({}), 80, 24);
    let entry = find(&daemon.list(), &third).cloned().unwrap();
    assert_eq!((&entry["number"], &entry["name"]), (&json!(3), &json!("alpha")));

    // A name beats a folder; a reference is ambiguous only within one kind of match.
    assert_eq!(status("alpha")["id"], third.as_str());
    let ambiguous = status("beta")["message"].as_str().unwrap().to_owned();
    assert!(ambiguous.contains(&second) && ambiguous.contains(&third), "{ambiguous}");
    // An ended session's number names no other session, even one in a folder or with a name that matches.
    let one = daemon.dir.join("1");
    fs::create_dir(&one).unwrap();
    let (_four, fourth, _) = daemon.create_in(&one, &["-n", "1"], json!({}), 80, 24);
    assert_eq!(
        daemon.request(json!({"op":"kill", "id":"1"})),
        json!({"op":"error", "message":"session 1 has ended"})
    );
    assert!(find(&daemon.list(), &fourth).is_some());
}

/// The stubs claim their `--session` file as they start (and `claim FILE` claims one later), as a host reports the
/// session file its Pi opened.
fn opening_a_session_open_elsewhere_is_refused(model: &str) {
    let daemon = Daemon::start(model);
    let file = daemon.dir.join("open.jsonl");
    let file = file.to_str().unwrap();
    let (mut first, id, _) = daemon.create(&["--session", file], json!({}), 80, 24);

    // One terminal per session file (#88): a second open is told where it is and ends; the first keeps its terminal,
    // which this lightd can move to the second's (#165).
    for argv in [json!(["-c", "--session", file]), json!(["--resume", "--session", file])] {
        let mut second = daemon.connect();
        second.send(
            json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
            "argv":argv, "cols":90, "rows":30, "tty":"/light-test/second"}),
        );
        let grant = second.next();
        assert_eq!(grant["op"], "grant", "{grant}");
        assert_ne!(grant["id"], id.as_str());
        assert_eq!(
            second.next_control(),
            json!({"op":"held", "number":1, "id":id, "tty":null, "movable":true})
        );
        until("second session ended", || daemon.list().len() == 1);
    }
    first.input("kept\r");
    first.output_until(b"echo:kept");

    // Moved, the session is the new terminal's (one not under /dev, so never found hung up), and the one it left is told so.
    let mut moved = daemon.connect();
    moved.send(json!({"op":"take", "id":id, "cols":90, "rows":30, "tty":"/light-test/moved"}));
    let grant = moved.next();
    assert_eq!((&grant["op"], &grant["id"]), (&json!("grant"), &json!(id)), "{grant}");
    moved.epoch = grant["epoch"].as_u64().unwrap();
    assert_eq!(first.next_control(), json!({"op":"taken", "number":1}));
    let mut first = moved;
    first.input("moved\r");
    first.output_until(b"echo:moved");
    let mut third = daemon.connect();
    third.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
        "argv":["--session", file], "cols":90, "rows":30}),
    );
    assert_eq!(third.next()["op"], "grant");
    assert_eq!(
        third.next_control()["tty"],
        "/light-test/moved",
        "the refusal names the terminal it is open in"
    );
    until("third session ended", || daemon.list().len() == 1);
    // A taken session is gone from its old terminal: taking it again needs a free connection and a live session.
    let mut late = daemon.connect();
    late.send(json!({"op":"take", "id":"no-such-session", "cols":90, "rows":30}));
    assert_eq!(late.next(), json!({"op":"error", "message":"that session has ended"}));

    // Once the first session ends, the file is free again.
    first.input("exit 0\r");
    assert_eq!(first.next_control(), json!({"op":"exit", "code":0}));
    let (_, second, _) = daemon.create(&["--session", file], json!({}), 80, 24);
    assert_ne!(second, id);
}

/// Starts a session on `daemon` that opens `file` as it starts, which `number` has open: it is told so and ends.
fn refused_at_start(daemon: &Daemon, argv: Value, number: u64) {
    let mut conn = daemon.connect();
    conn.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{}, "argv":argv, "cols":80, "rows":24}),
    );
    assert_eq!(conn.next()["op"], "grant");
    let held = conn.next_control();
    assert_eq!(
        (&held["op"], &held["number"], &held["movable"]),
        (&json!("held"), &json!(number), &json!(false)),
        "{held}"
    );
}

/// A session whose terminal has hung up, as one left behind by a stopped light (#165), goes to the next terminal to
/// open its file, Pi and all.
fn a_session_whose_terminal_hung_up_goes_to_the_next_to_open_it(model: &str) {
    let daemon = Daemon::start(model);
    let file = daemon.dir.join("orphan.jsonl");
    let file = file.to_str().unwrap();
    let (mut master, mut slave) = (-1, -1);
    use std::ptr::null_mut;
    assert_eq!(
        unsafe { libc::openpty(&mut master, &mut slave, null_mut(), null_mut(), null_mut()) },
        0
    );
    let (master, slave) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
    for fd in [&master, &slave] {
        assert_eq!(
            unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) },
            0
        );
    }
    let name = unsafe { std::ffi::CStr::from_ptr(libc::ttyname(slave.as_raw_fd())) };
    let tty = PathBuf::from(name.to_str().unwrap());
    let mut first = daemon.connect();
    first.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
        "argv":["--session", file], "cols":80, "rows":24, "tty":tty}),
    );
    let grant = first.next();
    first.epoch = grant["epoch"].as_u64().unwrap();
    let id = grant["id"].as_str().unwrap().to_owned();
    first.output_until(b"ready ");
    first.input("before\r");
    first.output_until(b"echo:before");

    // While its terminal is there, the session is its own.
    refused_at(&daemon, file, &tty);
    drop(master);
    let mut second = daemon.connect();
    second.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
        "argv":["--session", file], "cols":90, "rows":30}),
    );
    assert_eq!(second.next()["op"], "grant");
    let grant = second.next_control();
    assert_eq!((&grant["op"], &grant["id"]), (&json!("grant"), &json!(id)), "{grant}");
    second.epoch = grant["epoch"].as_u64().unwrap();
    assert_eq!(first.next_control(), json!({"op":"taken", "number":1}));
    second.input("after\r");
    second.output_until(b"echo:after");
    until("only the resumed session", || daemon.list().len() == 1);
    drop(slave);
}

/// Opens `file`, which a session in the terminal `tty` has open, and checks it is told where.
fn refused_at(daemon: &Daemon, file: &str, tty: &Path) {
    let mut conn = daemon.connect();
    conn.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
        "argv":["--session", file], "cols":80, "rows":24}),
    );
    assert_eq!(conn.next()["op"], "grant");
    let held = conn.next_control();
    assert_eq!((&held["op"], &held["tty"]), (&json!("held"), &json!(tty)), "{held}");
    until("refused session ended", || daemon.list().len() == 1);
}

/// One writer per session file across releases (#94): each lightd refuses its sessions a file a session of the other
/// has open, naming that session, whether they open it as they start (`-c`, `--session`) or later (`/resume`).
fn lightds_side_by_side_refuse_each_others_session_files(model: &str) {
    let new = Daemon::start(model);
    let old = new.beside("0.9", model);
    let (first, second) = (new.dir.join("first.jsonl"), new.dir.join("second.jsonl"));
    let (first, second) = (first.to_str().unwrap(), second.to_str().unwrap());
    let (mut on_old, _, _) = old.create(&["--session", first], json!({}), 80, 24);
    let (mut on_new, _, _) = new.create(&["--session", second], json!({}), 80, 24);
    for (daemon, file, number) in [(&new, first, 1), (&old, second, 2)] {
        refused_at_start(daemon, json!(["-c", "--session", file]), number);
        refused_at_start(daemon, json!(["--session", file]), number);
        let (mut resuming, _, _) = daemon.create(&[], json!({}), 80, 24);
        resuming.input(&format!("claim {file}\r"));
        resuming.output_until(format!("verdict {number}").as_bytes());
    }
    on_old.input("kept\r");
    on_old.output_until(b"echo:kept");
    on_new.input("kept\r");
    on_new.output_until(b"echo:kept");

    // Once its session ends, the other lightd's sessions may open the file.
    on_old.input("exit 0\r");
    assert_eq!(on_old.next_control(), json!({"op":"exit", "code":0}));
    let (mut resuming, _, _) = new.create(&[], json!({}), 80, 24);
    resuming.input(&format!("claim {first}\r"));
    resuming.output_until(b"verdict none");
}

/// A client back from a suspend resends its size, then has the host set its terminal up anew.
fn a_resumed_client_has_the_host_redraw(model: &str) {
    let daemon = Daemon::start(model);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("ready\r");
    conn.output_until(b"echo:ready");
    conn.send(json!({"op":"resize", "epoch":conn.epoch, "cols":90, "rows":30}));
    conn.send(json!({"op":"redraw", "epoch":conn.epoch}));
    conn.output_until(b"[redraw 1] size 90x30");
    conn.input("still\r");
    conn.output_until(b"echo:still");
    assert!(find(&daemon.list(), &id).is_some());
}

fn switching_to_a_session_open_elsewhere_is_refused(model: &str) {
    let daemon = Daemon::start(model);
    let (first, second) = (daemon.dir.join("first.jsonl"), daemon.dir.join("second.jsonl"));
    let (_first, _, _) = daemon.create(&["--session", first.to_str().unwrap()], json!({}), 80, 24);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    // The host is told who has the file and keeps its own; the broker moves nobody.
    conn.input(&format!("claim {}\r", first.display()));
    conn.output_until(b"verdict 1");
    conn.input(&format!("claim {}\r", second.display()));
    conn.output_until(b"verdict none");
    // A file is matched by where it is, not how it is spelled.
    let spelled = daemon.dir.join(".").join("second.jsonl");
    let (mut other, _, _) = daemon.create(&[], json!({}), 80, 24);
    other.input(&format!("claim {}\r", spelled.display()));
    other.output_until(b"verdict 2");
    conn.input("still\r");
    conn.output_until(b"echo:still");
    assert!(find(&daemon.list(), &id).is_some());
}

fn a_session_holds_the_file_it_switches_to_until_it_settles(model: &str) {
    let daemon = Daemon::start(model);
    let (first, second) = (daemon.dir.join("first.jsonl"), daemon.dir.join("second.jsonl"));
    let (mut switching, _, _) = daemon.create(&["--session", first.to_str().unwrap()], json!({}), 80, 24);
    let (mut other, _, _) = daemon.create(&[], json!({}), 80, 24);
    // Mid-switch (`keep`), both the file it leaves and the one it goes to are taken.
    switching.input(&format!("keep {}\r", second.display()));
    switching.output_until(b"verdict none");
    other.input(&format!("claim {}\r", first.display()));
    other.output_until(b"verdict 1");
    other.input(&format!("claim {}\r", second.display()));
    other.output_until(b"verdict 1");
    // Settled on the second file, the first is free.
    switching.input(&format!("claim {}\r", second.display()));
    switching.output_until(b"verdict none");
    other.input(&format!("claim {}\r", first.display()));
    other.output_until(b"verdict none");
}

fn a_session_file_is_matched_through_symlinks(model: &str) {
    let daemon = Daemon::start(model);
    let (file, link) = (daemon.dir.join("open.jsonl"), daemon.dir.join("link.jsonl"));
    fs::write(&file, "").unwrap();
    std::os::unix::fs::symlink(&file, &link).unwrap();
    let (_first, _, _) = daemon.create(&["--session", file.to_str().unwrap()], json!({}), 80, 24);
    let (mut other, _, _) = daemon.create(&[], json!({}), 80, 24);
    other.input(&format!("claim {}\r", link.display()));
    other.output_until(b"verdict 1");
}

/// Pi 1.8 makes a session's directory when it first writes, not when it starts (#65): a file claimed before then,
/// spelled through a linked directory, is the one claimed after.
fn a_session_file_is_matched_before_and_after_pi_makes_its_directory(model: &str) {
    let daemon = Daemon::start(model);
    let (real, link) = (daemon.dir.join("real"), daemon.dir.join("link"));
    fs::create_dir(&real).unwrap();
    std::os::unix::fs::symlink(&real, &link).unwrap();
    let (spelled, resolved) = (link.join("sessions/x.jsonl"), real.join("sessions/x.jsonl"));
    let (_first, _, _) = daemon.create(&["--session", spelled.to_str().unwrap()], json!({}), 80, 24);
    let (mut other, _, _) = daemon.create(&[], json!({}), 80, 24);
    for file in [&spelled, &resolved] {
        other.input(&format!("claim {}\r", file.display()));
        other.output_until(b"verdict 1");
    }
    fs::create_dir(real.join("sessions")).unwrap();
    for file in [&spelled, &resolved] {
        other.input(&format!("claim {}\r", file.display()));
        other.output_until(b"verdict 1");
    }
    // A session file is its own, whatever is nearby.
    other.input(&format!("claim {}\r", link.join("sessions/y.jsonl").display()));
    other.output_until(b"verdict none");
}

/// A client that asks for progress hears each extension load until the first output; one that did not, nothing.
fn create_reports_startup_progress_to_a_client_that_asks(model: &str) {
    let daemon = Daemon::start(model);
    // The stub reports these loads, then stays quiet until input, so they surely come before any output.
    let env = json!({"STUB_PROGRESS":"alpha,beta"});
    let cwd = daemon.dir.canonicalize().unwrap();
    let mut conn = daemon.connect();
    conn.send(json!({"op":"create", "cwd":cwd, "env":env, "argv":[], "cols":80, "rows":24, "progress":true}));
    let grant = conn.next();
    conn.epoch = grant["epoch"].as_u64().unwrap();
    let epoch = conn.epoch;
    // A host repeats only the latest step to a broker that starts listening late.
    let mut steps = vec![conn.next()];
    if steps[0]["index"] == 1 {
        steps.push(conn.next());
    }
    assert_eq!(
        steps.last(),
        Some(&json!({"op":"progress", "epoch":epoch, "index":2, "name":"beta"})),
        "{steps:?}"
    );
    conn.input("hi\r");
    // Any output before this could have overtaken the loads.
    let first = conn.output_until(b"echo:hi");
    assert!(first.starts_with(b"echo:hi"), "{:?}", String::from_utf8_lossy(&first));
    // Pi has drawn: a later load (a /reload, say) is no start, and output_until takes only output.
    conn.input("late\r");
    conn.input("again\r");
    conn.output_until(b"echo:again");
    conn.input("more\r");
    conn.output_until(b"echo:more");

    let mut quiet = daemon.connect();
    quiet.send(json!({"op":"create", "cwd":cwd, "env":env, "argv":[], "cols":80, "rows":24}));
    quiet.epoch = quiet.next()["epoch"].as_u64().unwrap();
    quiet.input("hi\r");
    quiet.output_until(b"echo:hi");
}

/// Only a client that asks hears how the session is resumed: an older one ends on a frame it does not know.
#[test]
fn resume_commands_go_to_a_client_that_asks() {
    let daemon = Daemon::start("dedicated");
    let cwd = daemon.dir.canonicalize().unwrap();
    let mut create = json!({"op":"create", "cwd":cwd, "env":{}, "argv":[], "cols":80, "rows":24});
    let mut quiet = daemon.connect();
    quiet.send(create.clone());
    create["programResume"] = true.into();
    let mut asking = daemon.connect();
    asking.send(create);
    for conn in [&mut quiet, &mut asking] {
        conn.epoch = conn.next()["epoch"].as_u64().unwrap();
        conn.output_until(b"ready");
        conn.input("resume 5\r");
    }
    let told = |command: Value| json!({"op":"programResume", "epoch":asking.epoch, "command":command});
    let (short, none) = (told(json!({"argv":["xxxxx"], "cwd":"/"})), told(Value::Null));
    assert_eq!(asking.next_control(), short);
    asking.input("resume 9000\r");
    assert_eq!(asking.next_control(), none, "far too long to report");
    // lightd passes on the last its host said before it says that the session ended.
    quiet.input("exit 0\r");
    assert_eq!(quiet.next_control()["op"], "exit");
}

/// Every dedicated and worker session says it when Pi's bundle has drifted; lightd's log needs it once.
fn a_host_warning_reaches_lightds_log_once(model: &str) {
    let mut daemon = Daemon::start(model);
    let mut stderr = daemon.child.as_mut().unwrap().stderr.take().unwrap();
    unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let mut log = Vec::new();
    let mut read = || {
        let _ = stderr.read_to_end(&mut log);
        String::from_utf8_lossy(&log).matches("lightd: Pi changed").count()
    };
    let env = json!({"STUB_WARNING":"Pi changed"});
    let (mut first, ..) = daemon.create(&[], env.clone(), 80, 24);
    until("the warning in lightd's log", || read() == 1);
    let (mut second, ..) = daemon.create(&[], env, 80, 24);
    for conn in [&mut first, &mut second] {
        conn.input("hi\r");
        conn.output_until(b"echo:hi");
    }
    assert_eq!(read(), 1, "{}", String::from_utf8_lossy(&log));
}

#[test]
fn a_dedicated_host_warning_reaches_lightds_log_once() {
    a_host_warning_reaches_lightds_log_once("dedicated");
}

#[test]
fn a_worker_host_warning_reaches_lightds_log_once() {
    a_host_warning_reaches_lightds_log_once("worker");
}

/// An upgrade leaves the older release's lightd running its sessions; the new release's `light` starts its own beside
/// it, and either release's `light ls` lists both.
fn a_new_release_runs_beside_the_older_lightd(model: &str) {
    let new = Daemon::absent(model);
    let old = new.beside("0.9", model);
    let (mut conn, old_id, _) = old.create(&[], json!({}), 80, 24);
    let mut pty = Pty::open();
    let client = pty.spawn(&new, &[], None);
    pty.wait_for("ready size 77x22");
    assert!(new.pid().is_some_and(|pid| Some(pid) != old.pid()));

    conn.input("still here\r");
    conn.output_until(b"echo:still here");
    pty.type_keys(b"typed\r");
    pty.wait_for("echo:typed");
    for daemon in [&old, &new] {
        let listed: Vec<_> = daemon
            .list()
            .iter()
            .map(|session| (session["number"].clone(), session["release"].clone()))
            .collect();
        assert_eq!(listed, [(json!(1), json!("0.9")), (json!(2), json!(RELEASE))]);
    }
    let table = new.light_text(&["ls"]);
    assert!(
        table.starts_with("SESSION ") && table.lines().next().unwrap().ends_with("RELEASE"),
        "{table}"
    );

    // The older lightd exits after its last session, as any lightd does; the new one carries on.
    conn.input("exit 0\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    drop(conn);
    until("the older lightd to exit", || !old.socket().exists());
    assert!(find(&new.list(), &old_id).is_none());
    pty.type_keys(b"again\r");
    pty.wait_for("echo:again");
    pty.type_keys(b"exit 0\r");
    let output = finish(client);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}

/// lightd keeps its own log bounded: once it passes the limit its oldest lines are dropped and new ones still
/// land at the end, which shards and hosts inherit as their stderr.
#[test]
fn a_long_lived_lightd_keeps_its_log_bounded() {
    let dir = Daemon::dir(0o700);
    let log = dir.join(format!("lightd-{}.log", RELEASE));
    let stderr = fs::OpenOptions::new().append(true).create(true).open(&log).unwrap();
    let mut command = Daemon::command(&dir, "dedicated");
    command
        .env("LIGHT_TEST_LOG_LIMIT", "2000")
        .env("LIGHT_TEST_LOG_CHECK_MS", "50")
        .stderr(Stdio::from(stderr));
    let daemon = Daemon::launch(dir, "dedicated", command);
    // A reply means lightd has emptied its log at start, so nothing written after it is lost to that.
    daemon.list();
    let lines: String = (0..200).map(|n| format!("line {n:04} of the log\n")).collect();
    let mut file = fs::OpenOptions::new().append(true).open(&log).unwrap();
    file.write_all(lines.as_bytes()).unwrap();
    until("the log to be cut", || fs::metadata(&log).unwrap().len() <= 1100);
    let text = fs::read_to_string(&log).unwrap();
    assert!(text.starts_with("line "), "{text:?}");
    assert!(text.contains("line 0199 of the log\n"), "{text:?}");
    assert!(text.ends_with("dropped its oldest lines\n"), "{text:?}");
    drop(daemon);
}

/// A lightd whose stderr is its log but not opened to append (`lightd 2> log`) writes at its own offset, so a cut
/// would leave its next lines past the end with a hole of NULs before them. Its log is left whole.
#[test]
fn a_log_lightd_does_not_append_to_is_not_cut() {
    let dir = Daemon::dir(0o700);
    let log = dir.join(format!("lightd-{}.log", RELEASE));
    let stderr = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&log)
        .unwrap();
    let mut command = Daemon::command(&dir, "dedicated");
    command
        .env("LIGHT_TEST_LOG_LIMIT", "2000")
        .env("LIGHT_TEST_LOG_CHECK_MS", "50")
        .stderr(Stdio::from(stderr));
    let daemon = Daemon::launch(dir, "dedicated", command);
    daemon.list();
    let lines: String = (0..200).map(|n| format!("line {n:04} of the log\n")).collect();
    let mut file = fs::OpenOptions::new().append(true).open(&log).unwrap();
    file.write_all(lines.as_bytes()).unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let text = fs::read_to_string(&log).unwrap();
    assert!(text.starts_with("line 0000 of the log\n"), "{text:?}");
    assert!(!text.contains("dropped its oldest lines"), "{text:?}");
    drop(daemon);
}

macro_rules! all_hosts {
    ($($name:ident),* $(,)?) => {$(
        mod $name {
            #[test] fn dedicated() { super::$name("dedicated") }
            #[test] fn worker() { super::$name("worker") }
            #[test] fn shared() { super::$name("shared") }
        }
    )*};
}

all_hosts!(
    create_reports_startup_progress_to_a_client_that_asks,
    slow_writer_holds_back_output_instead_of_losing_it,
    create_relays_io_and_scrubs_host_environment,
    resize_reaches_host_pty,
    kill_quits_host_and_notifies_writer,
    kill_waits_for_a_session_that_ignores_quit,
    host_exit_propagates_and_cleans_up,
    list_status_and_terminal_focus_relay_host_control,
    terminal_focus_neither_naps_nor_wakes,
    a_nap_the_host_defers_is_retried,
    a_session_never_naps_with_napping_disabled,
    list_shows_a_sessions_activity_as_it_changes,
    a_session_naps_after_the_configured_quiet_period,
    reload_changes_napping_for_a_running_session,
    streaming_output_keeps_a_session_awake_until_it_goes_quiet,
    typing_keeps_a_session_awake,
    focus_reports_for_pi_are_not_typing,
    focus_in_for_pi_is_delivered_after_the_wake,
    input_while_napped_is_delivered_in_order_after_wake,
    input_during_lightds_own_status_check_wakes_a_napped_session,
    a_resize_wakes_a_napped_session,
    a_client_coming_back_wakes_a_napped_session,
    a_session_that_wakes_itself_is_logged_and_naps_again,
    client_disconnect_ends_the_session,
    ended_session_is_logged,
    pi_quit_is_logged,
    light_kill_is_logged,
    a_forced_kill_is_logged,
    a_hosts_reason_for_ending_is_logged,
    light_hangup_ends_the_session,
    light_killed_ends_the_session,
    oversized_frame_is_rejected_and_broker_keeps_serving,
    sigterm_quits_hosts_and_removes_socket,
    hosts_exit_when_lightd_is_killed_and_light_restarts_it,
    cli_new_runs_a_session_in_the_terminal,
    final_burst_reaches_the_terminal,
    sessions_are_numbered_and_resolved_by_reference,
    a_new_release_runs_beside_the_older_lightd,
    lightd_exits_after_its_last_session,
    light_starts_lightd_and_numbering_restarts_with_it,
    opening_a_session_open_elsewhere_is_refused,
    a_session_whose_terminal_hung_up_goes_to_the_next_to_open_it,
    a_resumed_client_has_the_host_redraw,
    switching_to_a_session_open_elsewhere_is_refused,
    a_session_holds_the_file_it_switches_to_until_it_settles,
    a_session_file_is_matched_through_symlinks,
    a_session_file_is_matched_before_and_after_pi_makes_its_directory,
    lightds_side_by_side_refuse_each_others_session_files,
);

#[test]
fn a_light_from_another_version_is_told_how_to_get_past_this_lightd() {
    let daemon = Daemon::start("dedicated");
    let mut stream = UnixStream::connect(daemon.socket()).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    wire::write_frame(&mut stream, &json!({"op":"hello", "version":1})).unwrap();
    let mut conn = Conn { stream, epoch: 0 };
    assert_eq!(conn.next(), json!({"op":"error", "message":wire::HELLO_REFUSED}));
}

#[test]
fn refuses_shared_socket_directory() {
    let dir = Daemon::dir(0o755);
    let output = Daemon::command(&dir, "worker").output().unwrap();
    let _ = fs::remove_dir_all(&dir);
    assert!(!output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("0700"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn pi_commands_and_non_interactive_modes_run_pi_directly() {
    let dir = Daemon::dir(0o700);
    let pi_with = |args: &[&str], env: &[(&str, &str)]| {
        Command::new(env!("CARGO_BIN_EXE_light"))
            .env_clear()
            .env("LIGHT_SOCKET", dir.join("s.sock"))
            .env("LIGHT_NODE", node())
            .env(
                "LIGHT_PI_HOST",
                Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-pi.mjs"),
            )
            .env("LIGHT_HOST_CONTROL", dir.join("control"))
            .env("LIGHT_HOST_CLAIMS", "1")
            .envs(env.iter().copied())
            .current_dir(&dir)
            .args(args)
            .stdin(Stdio::null())
            .output()
            .unwrap()
    };
    let pi = |args: &[&str]| pi_with(args, &[]);
    let report = |output: Output| -> Value {
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        serde_json::from_slice(&output.stdout).unwrap()
    };
    for (args, argv) in [
        (&["-p", "hi"][..], &["-p", "hi"][..]),
        (&["list"], &["list"]),
        (&["--mode", "json", "go"], &["--mode", "json", "go"]),
        (&["--", "attach", "1"], &["attach", "1"]),
        // Without a terminal Pi prints, so it never needs a session.
        (&["fix it"], &["fix it"]),
        (&[], &[]),
    ] {
        let output = pi(args);
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
            json!({"argv":argv, "cwd":dir.canonicalize().unwrap(), "control":null, "claims":null, "sessionDir":null,
                "token":null}),
            "{args:?}"
        );
    }
    // Inside a session Pi run directly keeps the user's session directory, and the session's token stays behind.
    let inside = report(pi_with(
        &["-p", "x"],
        &[("PI_CODING_AGENT_SESSION_DIR", "/mine"), ("OSC7577_TOKEN", "secret")],
    ));
    assert_eq!(
        (&inside["sessionDir"], &inside["token"]),
        (&json!("/mine"), &Value::Null)
    );
    assert_eq!(pi(&["-p", "fail"]).status.code(), Some(3));
    let output = pi(&["--version"]);
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("light {}\npi 9.9.9\n", env!("CARGO_PKG_VERSION"))
    );
    assert!(
        !dir.join("s.sock").exists(),
        "running Pi directly must not start lightd"
    );
    let _ = fs::remove_dir_all(&dir);
}

fn lightd_exits_after_its_last_session(model: &str) {
    let mut daemon = Daemon::start(model);
    // Clients that only look, such as `light ls` against a hand-started lightd, do not start the countdown.
    assert_eq!(daemon.list(), Vec::<Value>::new());
    std::thread::sleep(Duration::from_millis(3500));
    assert!(daemon.child.as_mut().unwrap().try_wait().unwrap().is_none());
    let (conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    let hosts = daemon.hosts();
    assert!(!hosts.is_empty());
    let killed = daemon.light(&["kill", "1"]);
    assert_eq!(killed["op"], "ok", "{killed}");
    drop(conn);
    let child = daemon.child.as_mut().unwrap();
    until("lightd to exit", || child.try_wait().unwrap().is_some());
    let output = daemon.child.take().unwrap().wait_with_output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert!(!daemon.socket().exists());
    for pid in hosts {
        assert!(!alive(pid), "host {pid} outlived lightd");
    }
}

fn sigterm_quits_hosts_and_removes_socket(model: &str) {
    let mut daemon = Daemon::start(model);
    let (mut conn, _, pid) = daemon.create(&[], json!({}), 80, 24);
    let output = daemon.stop();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    assert!(!alive(pid));
    assert!(!daemon.socket().exists());
}

/// Waits for `pids` to exit now that lightd is dead, killing any that do not (with the process groups they lead).
fn outlive_none(pids: &[u64]) {
    // kill(pid, 0) also finds a zombie, which has exited, and ps finds nothing once it has been reaped.
    let running = |pid: u64| {
        alive(pid) && {
            let ps = Command::new("ps")
                .args(["-o", "stat=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            let stat = ps.stdout.trim_ascii();
            !stat.is_empty() && !stat.starts_with(b"Z")
        }
    };
    let deadline = Instant::now() + WAIT;
    let survivors = loop {
        let survivors: Vec<u64> = pids.iter().copied().filter(|&pid| running(pid)).collect();
        if survivors.is_empty() || Instant::now() >= deadline {
            break survivors;
        }
        std::thread::sleep(Duration::from_millis(50));
    };
    for &pid in &survivors {
        let pid = pid as libc::pid_t;
        let leader = unsafe { libc::getpgid(pid) } == pid;
        unsafe { libc::kill(if leader { -pid } else { pid }, libc::SIGKILL) };
    }
    assert!(survivors.is_empty(), "{survivors:?} outlived lightd");
}

fn hosts_exit_when_lightd_is_killed_and_light_restarts_it(model: &str) {
    let mut daemon = Daemon::start(model);
    let (_conn, _, pid) = daemon.create(&[], json!({}), 80, 24);
    let hosts = daemon.hosts();
    assert!(hosts.contains(&pid), "{hosts:?}");
    let mut lightd = daemon.child.take().unwrap();
    lightd.kill().unwrap();
    lightd.wait().unwrap();
    outlive_none(&hosts);

    // The dead lightd's socket does not stop the next `light` from starting another.
    let mut pty = Pty::open();
    let client = pty.spawn(&daemon, &[], None);
    pty.wait_for("ready size 77x22");
    assert_ne!(daemon.pid(), Some(lightd.id() as libc::pid_t));
    pty.type_keys(b"exit 0\r");
    let output = finish(client);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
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
        let mut size = libc::winsize {
            ws_col: 77,
            ws_row: 22,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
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
        let output = Arc::new(Mutex::new(Vec::new()));
        let (mut reader, sink) = (master.try_clone().unwrap(), output.clone());
        std::thread::spawn(move || {
            let mut buf = [0; 4096];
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

    fn spawn(&self, daemon: &Daemon, args: &[&str], id_fd: Option<RawFd>) -> Child {
        self.spawn_light(Path::new(env!("CARGO_BIN_EXE_light")), daemon, args, id_fd, &[])
    }

    fn spawn_light(
        &self,
        light: &Path,
        daemon: &Daemon,
        args: &[&str],
        id_fd: Option<RawFd>,
        env: &[(&str, &str)],
    ) -> Child {
        let mut command = Command::new(light);
        Daemon::environment(&mut command, &daemon.dir, &daemon.model)
            .env("LIGHT_SOCKET", daemon.socket())
            .env("LIGHT_RELEASE", &daemon.release)
            .current_dir(&daemon.dir)
            .envs(env.iter().copied())
            .args(args)
            .stdin(self.slave.try_clone().unwrap())
            .stdout(self.slave.try_clone().unwrap())
            .stderr(Stdio::piped());
        if id_fd.is_some() {
            command.env("LIGHT_ID_FD", "9");
        }
        unsafe {
            command.pre_exec(move || {
                if libc::setsid() == -1
                    || libc::ioctl(0, libc::TIOCSCTTY as libc::c_ulong, 0) == -1
                    || id_fd.is_some_and(|fd| inherit(fd, 9) == -1)
                {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        command.spawn().unwrap()
    }

    fn wait_for(&self, token: &str) {
        self.wait_until(token, |output| output.contains(token));
    }

    fn wait_until(&self, what: &str, done: impl Fn(&str) -> bool) {
        let deadline = Instant::now() + WAIT;
        loop {
            let output = String::from_utf8_lossy(&self.output.lock().unwrap()).into_owned();
            if done(&output) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for {what}; the terminal shows {output:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn type_keys(&mut self, keys: &[u8]) {
        self.master.write_all(keys).unwrap();
    }
}

fn finish(mut child: Child) -> Output {
    until("light client exit", || child.try_wait().unwrap().is_some());
    child.wait_with_output().unwrap()
}

fn light_starts_lightd_and_numbering_restarts_with_it(model: &str) {
    let daemon = Daemon::absent(model);
    assert_eq!(daemon.list(), Vec::<Value>::new());
    let output = Command::new(env!("CARGO_BIN_EXE_light"))
        .env_clear()
        .env("LIGHT_SOCKET", daemon.socket())
        .args(["kill", "1"])
        .output()
        .unwrap();
    assert!(String::from_utf8_lossy(&output.stderr).contains("lightd is not running"));
    assert!(!daemon.socket().exists(), "only a new session starts lightd");
    let log = daemon.log();
    for _ in 0..2 {
        fs::write(&log, "lightd: stale\n").unwrap();
        let pty = Pty::open();
        let client = pty.spawn(&daemon, &[], None);
        pty.wait_for("ready size 77x22");
        let pid = daemon.pid().unwrap();
        // The lightd that owns the socket starts its log afresh.
        assert_eq!(fs::read_to_string(&log).unwrap(), "");
        let sessions = daemon.list();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0]["number"], 1);
        assert_eq!(daemon.light(&["kill", "1"])["op"], "ok");
        finish(client);
        until("lightd to exit", || !alive(pid as u64));
        assert!(!daemon.socket().exists());
    }
}

#[test]
fn a_light_whose_lightd_loses_the_race_keeps_the_winners_log() {
    let daemon = Daemon::absent("dedicated");
    let log = daemon.log();
    fs::write(&log, "lightd: the winner's error\n").unwrap();
    // Another lightd owns the socket but has not bound it yet.
    let lock = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(daemon.dir.join("s.lock"))
        .unwrap();
    assert_eq!(unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) }, 0);
    let mut pty = Pty::open();
    let client = pty.spawn(&daemon, &[], None);
    until("a lightd to lose", || {
        fs::read_to_string(&log)
            .unwrap()
            .contains("another lightd holds the light socket")
    });
    let text = fs::read_to_string(&log).unwrap();
    assert!(text.starts_with("lightd: the winner's error\n"), "{text}");
    drop(lock);
    pty.wait_for("ready size 77x22");
    pty.type_keys(b"exit 0\r");
    let output = finish(client);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}

#[test]
fn a_symlinked_light_starts_the_lightd_beside_its_target() {
    let daemon = Daemon::absent("dedicated");
    let link = daemon.dir.join("light");
    std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_light"), &link).unwrap();
    let mut pty = Pty::open();
    let client = pty.spawn_light(&link, &daemon, &[], None, &[]);
    pty.wait_for("ready size 77x22");
    pty.type_keys(b"exit 0\r");
    let output = finish(client);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
}

#[test]
fn concurrent_lights_share_the_lightd_one_of_them_starts() {
    let daemon = Daemon::absent("dedicated");
    let mut ptys: Vec<Pty> = (0..4).map(|_| Pty::open()).collect();
    let clients: Vec<Child> = ptys.iter().map(|pty| pty.spawn(&daemon, &[], None)).collect();
    let ready = |pty: &Pty| String::from_utf8_lossy(&pty.output.lock().unwrap()).contains("ready size 77x22");
    let deadline = Instant::now() + WAIT;
    while !ptys.iter().all(ready) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    if !ptys.iter().all(ready) {
        let mut report = String::new();
        for (pty, mut client) in ptys.iter().zip(clients) {
            let running = client.try_wait().unwrap().is_none();
            let _ = client.kill();
            let output = client.wait_with_output().unwrap();
            report += &format!(
                "\nready={} running={running} {} terminal={:?} stderr={:?}",
                ready(pty),
                output.status,
                String::from_utf8_lossy(&pty.output.lock().unwrap()),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        let log = fs::read_to_string(daemon.log()).unwrap_or_default();
        panic!("not every light started:{report}\nlightd.log: {log}");
    }
    let mut numbers: Vec<_> = daemon.list().iter().map(|session| session["number"].as_u64()).collect();
    numbers.sort();
    assert_eq!(numbers, [Some(1), Some(2), Some(3), Some(4)]);
    for pty in &mut ptys {
        pty.type_keys(b"exit 0\r");
    }
    for client in clients {
        let output = finish(client);
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }
    until("lightd to exit", || !daemon.socket().exists());
}

#[test]
fn light_reports_why_lightd_did_not_start() {
    let daemon = Daemon::absent("bogus");
    let pty = Pty::open();
    let output = finish(pty.spawn(&daemon, &[], None));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!output.status.success());
    assert!(stderr.contains("lightd exited"), "{stderr}");
    assert!(stderr.contains(&format!("lightd-{RELEASE}.log")), "{stderr}");
    assert!(stderr.contains("LIGHT_HOST_MODEL must be"), "{stderr}");
}

#[test]
fn light_warns_when_lightd_runs_another_host_model() {
    let mut daemon = Daemon::start("dedicated");
    // Unset means shared hosts.
    daemon.model = String::new();
    let mut pty = Pty::open();
    let client = pty.spawn(&daemon, &[], None);
    pty.wait_for("ready size 77x22");
    pty.type_keys(b"exit 0\r");
    let output = finish(client);
    assert!(output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("lightd is running dedicated hosts, not shared "),
        "{stderr}"
    );
}

/// The user config reaches the lightd `light` starts, which then reports it in its hello.
#[test]
fn light_starts_lightd_with_the_user_config() {
    let daemon = Daemon::absent("");
    let home = daemon.dir.join("home");
    fs::create_dir_all(home.join(".config/light")).unwrap();
    fs::write(
        home.join(".config/light/config.json"),
        r#"{"host":{"model":"worker","sessionsPerShard":2}}"#,
    )
    .unwrap();
    let pty = Pty::open();
    let client = pty.spawn_light(
        Path::new(env!("CARGO_BIN_EXE_light")),
        &daemon,
        &[],
        None,
        &[("HOME", home.to_str().unwrap())],
    );
    pty.wait_for("ready size 77x22");
    let mut stream = UnixStream::connect(daemon.socket()).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    wire::write_frame(&mut stream, &json!({"op":"hello", "version":wire::VERSION})).unwrap();
    let hello = wire::read_frame(&mut stream).unwrap().unwrap();
    assert_eq!(
        (&hello["model"], &hello["sessionsPerHost"]),
        (&json!("worker"), &json!(2))
    );
    assert_eq!(daemon.light(&["kill", "1"])["op"], "ok");
    finish(client);
}

fn cli_new_runs_a_session_in_the_terminal(model: &str) {
    let daemon = Daemon::start(model);
    let mut pty = Pty::open();
    let (mut id_reader, id_writer) = UnixStream::pair().unwrap();
    id_reader.set_read_timeout(Some(WAIT)).unwrap();
    let client = pty.spawn(&daemon, &["--flag", "two words"], Some(id_writer.as_raw_fd()));
    drop(id_writer);
    let mut id = String::new();
    id_reader.read_to_string(&mut id).unwrap();
    let id = id.trim_end().to_owned();
    if id.is_empty() {
        let output = finish(client);
        panic!(
            "light gave no id: {} {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
    }
    pty.wait_for(r#"ready size 77x22 argv=["--flag","two words"]"#);
    pty.type_keys(b"abc\r");
    pty.wait_for("echo:abc");
    assert!(find(&daemon.list(), &id).is_some());
    pty.type_keys(b"exit 3\r");
    assert_eq!(finish(client).status.code(), Some(3));
    assert!(find(&daemon.list(), &id).is_none());
}

/// A session's last bytes, written just before its host exits (as Pi's resume hint is, #52), all reach the
/// user's terminal before `light` exits.
fn final_burst_reaches_the_terminal(model: &str) {
    let daemon = Daemon::start(model);
    let mut pty = Pty::open();
    let client = pty.spawn(&daemon, &[], None);
    pty.wait_for("ready size 77x22");
    pty.type_keys(b"burst 65536\r");
    let output = finish(client);
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    // Line by line, as on a terminal the session ran on directly. A dedicated host's own PTY already adds a `\r`.
    let lines = format!("{}\r\n<burst-end>\r\n", "x".repeat(65536));
    pty.wait_until("the burst", |output| output.replace("\r\r\n", "\r\n").contains(&lines));
}

fn grant_of(conn: &mut Conn, id: &str) -> u64 {
    let grant = conn.next_control();
    assert_eq!(
        (grant["op"].as_str(), grant["id"].as_str()),
        (Some("grant"), Some(id)),
        "{grant}"
    );
    let epoch = grant["epoch"].as_u64().unwrap();
    assert!(epoch > conn.epoch, "{grant}");
    conn.epoch = epoch;
    grant["hostPid"].as_u64().unwrap()
}

#[test]
fn creates_more_sessions_than_the_old_limit_of_32() {
    let dir = Daemon::dir(0o700);
    let mut command = Daemon::command(&dir, "dedicated");
    // 40 sessions with their clients need more than 64 descriptors: lightd raises its own soft limit.
    unsafe {
        command.pre_exec(|| {
            let mut limit: libc::rlimit = std::mem::zeroed();
            if libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            limit.rlim_cur = 64;
            if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let daemon = Daemon::launch(dir, "dedicated", command);
    // Each conn stays open, so every session is live at once.
    let sessions: Vec<_> = (0..40).map(|_| daemon.create(&[], json!({}), 80, 24)).collect();
    assert_eq!(sessions.len(), 40);
}

/// CPU time lightd has used, from `ps`, so a busy machine does not skew it.
fn cpu_time(pid: u32) -> Duration {
    let output = Command::new("/bin/ps")
        .args(["-o", "time=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    let text = String::from_utf8(output.stdout).unwrap();
    // [[HH:]MM:]SS[.cc]
    let seconds = text
        .trim()
        .split(':')
        .try_fold(0.0, |total, part| Some(total * 60.0 + part.parse::<f64>().ok()?));
    Duration::from_secs_f64(seconds.unwrap_or_else(|| panic!("ps time {text:?}")))
}

/// Out of descriptors lightd refuses a new session or client with a clear error, leaves the sessions it has
/// alone, and idles: no limit on sessions, only on what the process can open. Only the dedicated model: a
/// shard inherits the same limit and runs out itself, which is a different failure from lightd's.
#[test]
fn lightd_refuses_new_sessions_out_of_descriptors() {
    let model = "dedicated";
    let dir = Daemon::dir(0o700);
    let mut command = Daemon::command(&dir, model);
    // A hard limit, which lightd's own raise cannot lift.
    unsafe {
        command.pre_exec(|| {
            let limit = libc::rlimit {
                rlim_cur: 48,
                rlim_max: 48,
            };
            if libc::setrlimit(libc::RLIMIT_NOFILE, &limit) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let daemon = Daemon::launch(dir, model, command);
    let lightd = daemon.child.as_ref().unwrap().id();
    let try_create = |daemon: &Daemon| -> Result<(Conn, u64, String), String> {
        let mut stream = UnixStream::connect(daemon.socket()).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        // A lightd out of descriptors may refuse the client before it says hello, and close on it.
        let _ = wire::write_frame(&mut stream, &json!({"op":"hello", "version":wire::VERSION}));
        let mut conn = Conn { stream, epoch: 0 };
        let hello = conn.next();
        if hello["op"] != "hello" {
            assert_eq!(hello["op"], "error", "{hello}");
            return Err(hello["message"].as_str().unwrap().to_owned());
        }
        conn.send(
            json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{}, "argv":[], "cols":80, "rows":24}),
        );
        let grant = conn.next();
        if grant["op"] != "grant" {
            assert_eq!(grant["op"], "error", "{grant}");
            return Err(grant["message"].as_str().unwrap().to_owned());
        }
        conn.epoch = grant["epoch"].as_u64().unwrap();
        // A session whose host cannot start answers with its failure and an exit instead of "ready".
        let mut output = Vec::new();
        loop {
            let frame = conn.next();
            if frame["op"] != "output" {
                return Err(format!("{frame}: {}", String::from_utf8_lossy(&output)));
            }
            output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
            if output.windows(6).any(|bytes| bytes == b"ready ") {
                return Ok((
                    conn,
                    grant["hostPid"].as_u64().unwrap(),
                    grant["id"].as_str().unwrap().to_owned(),
                ));
            }
        }
    };

    let mut sessions = Vec::new();
    let refusal = loop {
        assert!(sessions.len() < 40, "no refusal with {} sessions", sessions.len());
        match try_create(&daemon) {
            Ok(session) => sessions.push(session),
            Err(error) => break error,
        }
    };
    assert!(!sessions.is_empty());
    assert!(refusal.contains("too many open files"), "{refusal}");

    // The sessions made so far keep working.
    for (conn, _, _) in &mut sessions {
        conn.input("still\r");
        conn.output_until(b"echo:still");
    }

    // A client that connects now is refused at once, whatever it sends, instead of waiting for room.
    let started = Instant::now();
    let mut clients: Vec<_> = (0..64).flat_map(|_| UnixStream::connect(daemon.socket())).collect();
    let last = clients.last_mut().unwrap();
    last.set_read_timeout(Some(WAIT)).unwrap();
    let frame = wire::read_frame(last)
        .unwrap()
        .expect("refused client sees a closed connection");
    assert_eq!(frame["op"], "error", "{frame}");
    assert!(
        frame["message"].as_str().unwrap().contains("too many open files"),
        "{frame}"
    );
    assert!(started.elapsed() < WAIT);

    // And lightd stays idle while it is out of descriptors.
    let before = cpu_time(lightd);
    std::thread::sleep(Duration::from_secs(2));
    let used = cpu_time(lightd) - before;
    assert!(
        used < Duration::from_millis(500),
        "lightd used {used:?} of CPU in 2s while out of descriptors"
    );
    assert!(daemon.child.is_some() && alive(u64::from(lightd)));

    // A kill still works out of descriptors, and gracefully: lightd asks the host to quit with a descriptor it
    // held back.
    drop(clients);
    let (mut killed, _, id) = sessions.pop().unwrap();
    // The clients' descriptors come back as lightd sees them leave; the reserve is refilled with them.
    let mut reply = Value::Null;
    until("the kill to be served", || {
        // Still refused, with the client's own hello unanswered, until lightd has seen the clients leave.
        let mut stream = UnixStream::connect(daemon.socket()).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        let _ = wire::write_frame(&mut stream, &json!({"op":"hello", "version":wire::VERSION}));
        let _ = wire::write_frame(&mut stream, &json!({"op":"kill", "id":id}));
        reply = loop {
            match wire::read_frame(&mut stream) {
                Ok(Some(frame)) if frame["op"] == "hello" => {}
                Ok(Some(frame)) => break frame,
                _ => break Value::Null,
            }
        };
        reply["op"] == "ok"
    });
    assert_eq!(reply, json!({"op":"ok", "id":id, "forced":false, "code":0}));
    assert_eq!(killed.next_control(), json!({"op":"exit", "code":0}));
    drop(killed);
    // One session's descriptors are not always enough for a launch, which briefly needs more than a session keeps.
    sessions.truncate(sessions.len() / 2);
    let mut again = None;
    until("a new session once there is room", || {
        again = try_create(&daemon).ok();
        again.is_some()
    });
}

#[test]
fn shard_pool_fills_grows_and_stops_empty_shards() {
    let daemon = Daemon::start_with("worker", &[("LIGHT_SESSIONS_PER_HOST", "2")]);
    let (mut first, _, shard) = daemon.create(&[], json!({}), 80, 24);
    let (mut second, _, same) = daemon.create(&[], json!({}), 80, 24);
    let (mut third, _, grown) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(same, shard);
    assert_ne!(grown, shard);

    // An exit ends only its own session; the emptied shard stops.
    third.input("exit 4\r");
    assert_eq!(third.next_control(), json!({"op":"exit", "code":4}));
    until("empty shard stopped", || !alive(grown));
    first.input("exit 5\r");
    assert_eq!(first.next_control(), json!({"op":"exit", "code":5}));
    second.input("neighbour\r");
    second.output_until(b"echo:neighbour");
    assert!(alive(shard));

    // The freed place is reused before a new shard starts.
    let (_, _, reused) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(reused, shard);
}

#[test]
fn shared_model_starts_a_spare_shard_and_keeps_the_last_one() {
    let slow = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-shared-slow.mjs");
    let daemon = Daemon::start_with("shared", &[("LIGHT_SHARED_HOST", slow.to_str().unwrap())]);
    until("spare shard", || daemon.hosts().len() == 1);
    let spare = daemon.hosts()[0];

    // A session arriving while the spare still loads waits on it instead of starting another shard.
    let (mut conn, _, pid) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(pid, spare);
    assert_eq!(daemon.hosts(), [spare]);

    // The only shard stays up when its last session ends, and takes the next one.
    conn.input("exit 3\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":3}));
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(daemon.hosts(), [spare]);
    let (_, _, again) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(again, spare);
}

#[test]
fn retiring_shard_takes_no_new_sessions_and_stops_when_empty() {
    let retiring = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-shared-retiring.mjs");
    let daemon = Daemon::start_with("shared", &[("LIGHT_SHARED_HOST", retiring.to_str().unwrap())]);
    let (mut first, _, shard) = daemon.create(&[], json!({}), 80, 24);
    let (mut second, _, same) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(same, shard);

    // A close retires the shard: the next session starts in a new one, and the retiring one keeps its session.
    first.input("exit 0\r");
    assert_eq!(first.next_control(), json!({"op":"exit", "code":0}));
    // The host retires before it reports the exit, but lightd reads the retirement on another thread.
    std::thread::sleep(Duration::from_millis(200));
    let (mut third, _, fresh) = daemon.create(&[], json!({}), 80, 24);
    assert_ne!(fresh, shard);
    second.input("neighbour\r");
    second.output_until(b"echo:neighbour");

    // Its last session gone, the retiring shard stops.
    second.input("exit 0\r");
    assert_eq!(second.next_control(), json!({"op":"exit", "code":0}));
    until("retired shard stopped", || !alive(shard));
    assert_eq!(daemon.hosts(), [fresh]);

    // The last shard retiring is replaced by a fresh spare.
    third.input("exit 0\r");
    assert_eq!(third.next_control(), json!({"op":"exit", "code":0}));
    until("spare replaced", || !alive(fresh) && daemon.hosts().len() == 1);
}

#[test]
fn dead_spare_falls_back_to_on_demand_shards() {
    let mut daemon = Daemon::start("shared");
    until("spare shard", || daemon.hosts().len() == 1);
    let spare = daemon.hosts()[0];
    unsafe { libc::kill(spare as libc::pid_t, libc::SIGKILL) };
    until("spare reaped", || daemon.hosts().is_empty());
    let (_, _, shard) = daemon.create(&[], json!({}), 80, 24);
    assert_ne!(shard, spare);
    let output = daemon.stop();
    assert!(output.status.success());
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("lightd: spare shard"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// A session that holds a shard's event loop is named in lightd's log, and its status counts the stalls.
#[test]
fn shared_host_reports_a_session_that_blocks_its_shard() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("spin 800\r");
    conn.output_until(b"spun");
    let mut blocked = Value::Null;
    until("stall in status", || {
        blocked = daemon.light(&["status", &id])["blocked"].clone();
        blocked["count"].as_u64() >= Some(1)
    });
    assert!(blocked["worstMs"].as_u64() >= Some(600), "{blocked}");
    let output = daemon.stop();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("shared-host: event loop blocked") && stderr.contains(&format!("by Pi in session {id};")),
        "{stderr}"
    );
}

#[test]
fn loading_spare_exits_when_lightd_is_killed() {
    let slow = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-shared-slow.mjs");
    let mut daemon = Daemon::start_with("shared", &[("LIGHT_SHARED_HOST", slow.to_str().unwrap())]);
    until("spare shard", || daemon.hosts().len() == 1);
    let spare = daemon.hosts()[0];
    let mut lightd = daemon.child.take().unwrap();
    lightd.kill().unwrap();
    lightd.wait().unwrap();
    outlive_none(&[spare]);
}

#[test]
fn only_the_shared_model_starts_a_spare() {
    for model in ["dedicated", "worker"] {
        let daemon = Daemon::start(model);
        std::thread::sleep(Duration::from_millis(300));
        assert!(daemon.hosts().is_empty(), "{model}");
    }
}

#[test]
fn broker_serves_while_a_shard_starts() {
    let slow = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/slow-shard.mjs");
    let daemon = Daemon::start_with("worker", &[("LIGHT_WORKER_HOST", slow.to_str().unwrap())]);
    let started = Instant::now();
    let mut conn = daemon.connect();
    conn.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{}, "argv":[], "cols":80, "rows":24}),
    );
    let grant = conn.next();
    assert_eq!(grant["op"], "grant", "{grant}");
    conn.epoch = grant["epoch"].as_u64().unwrap();
    let id = grant["id"].as_str().unwrap();

    // Granted, listed and typed into while the shard is still starting (it blocks for 2 s).
    assert!(find(&daemon.list(), id).is_some());
    assert_eq!(daemon.light(&["status", id])["activity"], "unknown");
    conn.input("early\r");
    assert!(started.elapsed() < Duration::from_secs(1), "{:?}", started.elapsed());
    // One read: a slow broker can relay the start and the echo in a single frame.
    let output = conn.output_until(b"echo:early");
    let output = String::from_utf8_lossy(&output);
    let ready = output.find("ready ").expect(&output);
    assert!(ready < output.find("echo:early").unwrap(), "{output}");
}

/// Sends a create for a session in the daemon's folder and returns the granted connection.
fn create_waiting(daemon: &Daemon) -> Conn {
    let mut conn = daemon.connect();
    conn.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{}, "argv":[], "cols":80, "rows":24}),
    );
    let grant = conn.next();
    assert_eq!(grant["op"], "grant", "{grant}");
    conn.epoch = grant["epoch"].as_u64().unwrap();
    conn.stream.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
    conn
}

#[test]
fn shard_reporting_progress_may_start_slower_than_the_start_timeout() {
    let cold = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-shared-cold.mjs");
    let started = Instant::now();
    let daemon = Daemon::start_with(
        "shared",
        &[
            ("LIGHT_SHARED_HOST", cold.to_str().unwrap()),
            ("LIGHT_TEST_START_TIMEOUT_MS", "2000"),
        ],
    );
    // The spare shard reports its session program's loads for 4 s, twice the start timeout, then listens.
    create_waiting(&daemon).output_until(b"ready ");
    assert!(started.elapsed() > Duration::from_secs(4), "{:?}", started.elapsed());
}

#[test]
fn silent_shard_is_reported_after_the_start_timeout() {
    let silent = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/silent-shard.mjs");
    let daemon = Daemon::start_with(
        "worker",
        &[
            ("LIGHT_WORKER_HOST", silent.to_str().unwrap()),
            ("LIGHT_TEST_START_TIMEOUT_MS", "2000"),
        ],
    );
    let started = Instant::now();
    let mut conn = create_waiting(&daemon);
    conn.output_until(b"light: could not launch Pi host: worker host did not start");
    assert_eq!(conn.next_control()["op"], "exit");
    // The start timeout is 2 s here; the rest is a margin for a loaded machine.
    let elapsed = started.elapsed();
    assert!(
        elapsed > Duration::from_secs(1) && elapsed < Duration::from_secs(10),
        "{elapsed:?}"
    );
}

/// A `node` launcher on PATH that needs something else on PATH to find Node, as a version manager's shim does (#77).
/// The shards' scrubbed environment has no PATH, so they must run the executable the launcher resolves to.
fn shim_dir(dir: &Path) -> PathBuf {
    let shims = dir.join("shims");
    fs::create_dir(&shims).unwrap();
    for (name, body) in [
        ("node", "exec fakevm \"$@\"".to_owned()),
        ("fakevm", format!("exec {} \"$@\"", node().display())),
    ] {
        let path = shims.join(name);
        fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        settle(&path);
    }
    shims
}

/// Execs the script just written at `path` once and kills it, so no forked child still holds its write descriptor
/// when lightd execs it. On Linux, another test's forked child briefly inherits that descriptor, and exec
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
            Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            result => break result.unwrap(),
        }
    };
    let _ = child.kill();
    child.wait().unwrap();
}

#[test]
fn shards_run_the_real_node_behind_a_launcher_shim() {
    for model in ["worker", "shared"] {
        let dir = Daemon::dir(0o700);
        let shims = shim_dir(&dir);
        let mut command = Daemon::command(&dir, model);
        command
            .env_remove("LIGHT_NODE")
            .env("PATH", format!("{}:/usr/bin:/bin", shims.display()));
        let daemon = Daemon::launch(dir, model, command);
        create_waiting(&daemon).output_until(b"ready ");
    }
}

#[test]
fn a_shard_that_cannot_start_names_its_model_and_the_log() {
    let silent = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/silent-shard.mjs");
    let daemon = Daemon::start_with(
        "shared",
        &[
            ("LIGHT_SHARED_HOST", silent.to_str().unwrap()),
            ("LIGHT_TEST_START_TIMEOUT_MS", "1000"),
        ],
    );
    create_waiting(&daemon).output_until(b"light: could not launch Pi host: shared host did not start; see lightd-");
}

fn create_frame(daemon: &Daemon, argv: &[&str]) -> Value {
    json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{}, "argv":argv, "cols":80, "rows":24})
}

/// How many sessions the shared host of session `id` runs, by its own count; None while a socket does not answer.
fn shard_sessions(daemon: &Daemon, id: &str) -> Option<usize> {
    let runtime = daemon.dir.join(id.split('-').next().unwrap());
    fs::read_dir(runtime)
        .ok()?
        .flatten()
        // A shared shard's control socket, not its watchdog's (`.cut`).
        .filter(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            name.starts_with('w') && !name.ends_with(".cut")
        })
        .map(|entry| {
            let mut stream = UnixStream::connect(entry.path()).ok()?;
            writeln!(stream, "{}", json!({"op":"list"})).ok()?;
            let mut reply = String::new();
            stream.read_to_string(&mut reply).ok()?;
            serde_json::from_str::<Value>(&reply).ok()?["sessions"]
                .as_array()
                .map(Vec::len)
        })
        .sum()
}

/// A session loading its extensions holds the shared host's one event loop for seconds (#51). A create meanwhile is
/// granted at once, keeps its input, and starts once the host is free; one opening a file open elsewhere still joins.
#[test]
fn shared_create_is_granted_while_the_host_is_busy() {
    let daemon = Daemon::start("shared");
    let file = daemon.dir.join("open.jsonl");
    let file = file.to_str().unwrap();
    let (_owner, _, _) = daemon.create(&["--session", file], json!({}), 80, 24);
    let (mut busy, _, _) = daemon.create(&[], json!({}), 80, 24);
    busy.input("block 5000\r");
    busy.output_until(b"blocking");

    let started = Instant::now();
    let (mut fresh, mut joining) = (daemon.connect(), daemon.connect());
    fresh.send(create_frame(&daemon, &[]));
    joining.send(create_frame(&daemon, &["--session", file]));
    for conn in [&mut fresh, &mut joining] {
        let grant = conn.next();
        assert_eq!(grant["op"], "grant", "{grant}");
        conn.epoch = grant["epoch"].as_u64().unwrap();
    }
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    fresh.input("early\r");
    let output = fresh.output_until(b"echo:early");
    assert!(String::from_utf8_lossy(&output).contains("ready size 80x24"));
    // Granted early, then refused once the host finds the file open in the first session.
    let held = joining.next_control();
    assert_eq!((&held["op"], &held["number"]), (&json!("held"), &json!(1)), "{held}");
}

/// A shared create is granted before its spawn is answered, so a start that fails afterwards reaches the client as
/// the reason it could not launch and an exit, not a pane that never draws (#51).
#[test]
fn shared_start_failing_after_its_grant_tells_the_client() {
    let daemon = Daemon::start("shared");
    let mut conn = daemon.connect();
    conn.send(create_frame(&daemon, &["--exit-at-start"]));
    let grant = conn.next();
    assert_eq!(grant["op"], "grant", "{grant}");
    conn.epoch = grant["epoch"].as_u64().unwrap();
    conn.output_until(b"light: could not launch Pi host: shared host refused attach");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":1}));
    assert!(daemon.list().is_empty());
}

/// Sessions killed while the busy shared host has not answered their spawn end at once, and in the host once it
/// answers: the host runs no session lightd does not know, which would load extensions and starve it further (#51).
#[test]
fn spawns_given_up_on_leave_no_session_in_the_shared_host() {
    let daemon = Daemon::start("shared");
    let (mut busy, _, _) = daemon.create(&[], json!({}), 80, 24);
    busy.input("block 3000\r");
    busy.output_until(b"blocking");
    for _ in 0..3 {
        let mut starting = daemon.connect();
        starting.send(create_frame(&daemon, &[]));
        let grant = starting.next();
        assert_eq!(grant["op"], "grant", "{grant}");
        let id = grant["id"].as_str().unwrap();
        assert_eq!(daemon.request(json!({"op":"kill", "id":id}))["id"], id);
        assert_eq!(starting.next_control(), json!({"op":"exit", "code":1}));
    }
    let list = daemon.list();
    assert_eq!(list.len(), 1);
    let id = list[0]["id"].as_str().unwrap();
    until("the host to end what lightd gave up on", || {
        shard_sessions(&daemon, id) == Some(1)
    });
    busy.input("still\r");
    busy.output_until(b"echo:still");
}

/// A shared session resized while its spawn is pending starts at its create's size, then takes the new one.
#[test]
fn shared_session_resized_while_starting_takes_the_new_size() {
    let daemon = Daemon::start("shared");
    let (mut busy, _, _) = daemon.create(&[], json!({}), 80, 24);
    busy.input("block 3000\r");
    busy.output_until(b"blocking");
    let mut conn = daemon.connect();
    conn.send(create_frame(&daemon, &[]));
    let grant = conn.next();
    assert_eq!(grant["op"], "grant", "{grant}");
    conn.epoch = grant["epoch"].as_u64().unwrap();
    conn.send(json!({"op":"resize", "epoch":conn.epoch, "cols":100, "rows":30}));
    let output = conn.output_until(b"\r\nsize 100x30");
    assert!(String::from_utf8_lossy(&output).contains("ready size 80x24"));
}

#[test]
fn killed_shard_relaunches_its_sessions_from_their_transcripts() {
    let daemon = Daemon::start_with("worker", &[("LIGHT_SESSIONS_PER_HOST", "3")]);
    let (mut resumed, resumed_id, shard) = daemon.create(&["--flag"], json!({}), 80, 24);
    let (mut kept, kept_id, _) = daemon.create(&[], json!({}), 90, 30);
    let (mut fresh, fresh_id, _) = daemon.create(&[], json!({}), 80, 24);
    resumed.input("remember\r");
    resumed.output_until(b"echo:remember");
    kept.input("kept\r");
    kept.output_until(b"echo:kept");
    let fillers: Vec<_> = (0..2).map(|_| daemon.create(&[], json!({}), 80, 24)).collect();
    let (mut bystander, bystander_id, other) = daemon.create(&[], json!({}), 80, 24);
    assert!(fillers.iter().all(|filler| filler.2 != shard));
    assert_ne!(other, shard);
    bystander.input("before\r");
    bystander.output_until(b"echo:before");
    let stale = resumed.epoch;

    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };

    // The writer is regranted and sees the relaunched session resume its transcript.
    let relaunched = grant_of(&mut resumed, &resumed_id);
    assert!(relaunched != shard && relaunched != other && alive(relaunched));
    let output = resumed.output_until(br#"history ["remember"]"#);
    let output = String::from_utf8_lossy(&output);
    assert!(output.contains("\x1b[H\x1b[2J"), "{output}");
    assert!(output.contains(r#"argv=["--flag","--session","#), "{output}");
    // Input sent under the old epoch is dropped, not an error.
    resumed.send(json!({"op":"input", "epoch":stale, "data":STANDARD.encode("lost\r")}));
    resumed.input("again\r");
    resumed.output_until(b"echo:again");

    // A session that never wrote its transcript cannot resume and exits with the shard's status.
    assert_eq!(fresh.next_control(), json!({"op":"exit", "code":137}));
    let sessions = daemon.list();
    assert!(find(&sessions, &fresh_id).is_none());
    assert_eq!(find(&sessions, &bystander_id).unwrap()["hostPid"].as_u64(), Some(other));

    // Every resumable session in the shard relaunches into the same new shard.
    assert_eq!(grant_of(&mut kept, &kept_id), relaunched);
    kept.output_until(br#"history ["kept"]"#);
    kept.input("still\r");
    kept.output_until(b"echo:still");

    // Other shards are untouched.
    bystander.input("after\r");
    bystander.output_until(b"echo:after");
    assert!(alive(other));
}

/// A session its shared host asks to move (host/harm.mjs) quits there and reopens from its session file in a dedicated
/// host on its own PTY, keeping its slot and client; the rest of the shard runs on.
#[test]
fn shared_session_moves_to_its_own_process_when_its_host_asks() {
    let daemon = Daemon::start("shared");
    let (mut moved, moved_id, shard) = daemon.create(&["--flag"], json!({}), 90, 30);
    let (mut kept, kept_id, other) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(other, shard);
    moved.input("remember\r");
    moved.output_until(b"echo:remember");

    moved.input("move testing\r");
    let pid = grant_of(&mut moved, &moved_id);
    assert!(pid != shard && alive(pid));
    // Its dedicated host resumes it from its session file, at its size, on a clean screen.
    let output = moved.output_until(br#"argv=["--flag","--session","#);
    let output = String::from_utf8_lossy(&output);
    assert!(
        output.contains("\x1b[H\x1b[2J") && output.contains("ready size 90x30"),
        "{output}"
    );
    moved.input("env\r");
    let output = moved.output_until(br#""cwd":"#);
    let message = "light moved this session to its own process: testing";
    assert!(String::from_utf8_lossy(&output).contains(&format!(r#""LIGHT_HOST_NOTICE":"{message}""#)));
    moved.input("again\r");
    moved.output_until(b"echo:again");

    let sessions = daemon.list();
    let entry = find(&sessions, &moved_id).unwrap();
    assert_eq!(
        (entry["hostPid"].as_u64(), entry["moved"].as_str()),
        (Some(pid), Some(message))
    );
    assert_eq!(find(&sessions, &kept_id).unwrap()["hostPid"].as_u64(), Some(shard));
    kept.input("still\r");
    // The message is the moved session's alone.
    let output = kept.output_until(b"echo:still");
    assert!(!String::from_utf8_lossy(&output).contains("moved"));

    // It ends as any dedicated session does.
    moved.input("exit 4\r");
    assert_eq!(moved.next_control(), json!({"op":"exit", "code":4}));
    assert!(alive(shard));
}

/// A moved session in lightd with `idle_ms` as its move-back idle period, with history, in its own process: the
/// connection, its id, the shard it left and its own host.
fn moved_session(idle_ms: &str) -> (Daemon, Conn, String, u64, u64) {
    let daemon = Daemon::start_with("shared", &[("LIGHT_TEST_MOVE_BACK_IDLE_MS", idle_ms)]);
    let (mut conn, id, shard) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("move testing\r");
    let own = grant_of(&mut conn, &id);
    assert!(own != shard && alive(own));
    conn.output_until(br#"history ["remember"]"#);
    (daemon, conn, id, shard, own)
}

/// A session its shared host moved to its own process goes back to a shared host once it has been idle, with its
/// history and terminal, says why, and no longer shows as moved; its own process ends.
#[test]
fn a_moved_session_moves_back_to_a_shared_host_when_idle() {
    let (daemon, mut conn, id, _, own) = moved_session("3000");
    let entry = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(entry["model"], "dedicated", "{entry}");

    let back = grant_of(&mut conn, &id);
    assert_ne!(back, own);
    let output = String::from_utf8_lossy(&conn.output_until(br#"history ["remember"]"#)).into_owned();
    assert!(
        output.contains("notice moved to a new host (back to a shared host after"),
        "{output}"
    );
    // It shows as moved until the shared host has it up.
    until("moved cleared", || {
        find(&daemon.list(), &id).unwrap().get("moved").is_none()
    });
    let entry = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(
        (&entry["model"], &entry["hostPid"]),
        (&json!("shared"), &json!(back)),
        "{entry}"
    );
    until("its own process ended", || !alive(own));
    conn.input("again\r");
    conn.output_until(b"echo:again");
    // Back in a shard, it stays there.
    std::thread::sleep(Duration::from_millis(2000));
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], back);
}

/// A session moved out again soon after it came back waits twice as long before its next move back.
#[test]
fn a_session_moved_out_again_waits_longer_to_move_back() {
    let (daemon, mut conn, id, _, own) = moved_session("2000");
    let back = grant_of(&mut conn, &id);
    assert_ne!(back, own);
    conn.output_until(br#"history ["remember"]"#);
    until("moved cleared", || {
        find(&daemon.list(), &id).unwrap().get("moved").is_none()
    });

    conn.input("move again\r");
    let again = grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
    assert_eq!(model_of(&daemon, &id), "dedicated");
    // Past one idle period from the last input, short of two.
    conn.input("ping\r");
    conn.output_until(b"echo:ping");
    std::thread::sleep(Duration::from_millis(3000));
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], again);
    let last = grant_of(&mut conn, &id);
    assert_ne!(last, again);
    assert_eq!(model_of(&daemon, &id), "shared");
}

/// A session its shared host keeps moving out does not start its idle time over each time: it hibernates when it has
/// been idle long enough since the last input.
#[test]
fn a_session_moved_out_again_and_again_still_hibernates_on_time() {
    let daemon = Daemon::start_with(
        "shared",
        &[
            ("LIGHT_TEST_MOVE_BACK_IDLE_MS", "1000"),
            ("LIGHT_HIBERNATE_IDLE_MS", "6000"),
        ],
    );
    let mut env = sessions_env(&daemon);
    env["STUB_EVICT_MS"] = json!("300");
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    // Out, back and out again, with no input.
    grant_of(&mut conn, &id);
    assert_eq!(model_of(&daemon, &id), "dedicated");
    grant_of(&mut conn, &id);
    grant_of(&mut conn, &id);
    let moved_out = Instant::now();
    assert_eq!(model_of(&daemon, &id), "dedicated");
    hibernated(&daemon, &id);
    let since = moved_out.elapsed();
    assert!(
        since < Duration::from_millis(7000),
        "its idle time started over when it was moved out: hibernated {since:?} later"
    );
}

/// A session idle for longer than the move-back period when its shared host moves it out still spends that period in
/// its own process.
#[test]
fn a_long_idle_session_moved_out_waits_the_full_period_to_move_back() {
    let daemon = Daemon::start_with("shared", &[("LIGHT_TEST_MOVE_BACK_IDLE_MS", "3000")]);
    let mut env = sessions_env(&daemon);
    env["STUB_EVICT_MS"] = json!("4000");
    let (mut conn, id, shard) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let own = grant_of(&mut conn, &id);
    let moved_out = Instant::now();
    assert_ne!(own, shard);
    let back = grant_of(&mut conn, &id);
    let stayed = moved_out.elapsed();
    assert_ne!(back, own);
    assert!(stayed >= Duration::from_millis(2500), "it went back after {stayed:?}");
}

/// A moved session someone keeps typing into is not idle, so it stays in its own process; it moves back once quiet.
#[test]
fn a_moved_session_in_use_stays_in_its_own_process() {
    let (daemon, mut conn, id, _, own) = moved_session("3000");
    // Typing for longer than its idle period.
    for line in 0..18 {
        conn.input(&format!("line{line}\r"));
        conn.output_until(format!("echo:line{line}").as_bytes());
        std::thread::sleep(Duration::from_millis(250));
    }
    let entry = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(
        (&entry["model"], &entry["hostPid"]),
        (&json!("dedicated"), &json!(own)),
        "{entry}"
    );

    let back = grant_of(&mut conn, &id);
    assert_ne!(back, own);
    assert_eq!(model_of(&daemon, &id), "shared");
}

/// A moved session in a turn stays in its own process until the turn ends.
#[test]
fn a_moved_session_in_a_turn_moves_back_only_when_it_ends() {
    let (daemon, mut conn, id, _, own) = moved_session("3000");
    conn.input("working\r");
    // Past its idle period, the turn holds it.
    std::thread::sleep(Duration::from_millis(4500));
    let entry = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(
        (&entry["model"], &entry["hostPid"]),
        (&json!("dedicated"), &json!(own)),
        "{entry}"
    );

    conn.input("done\r");
    let back = grant_of(&mut conn, &id);
    assert_ne!(back, own);
    conn.output_until(br#"history ["remember"]"#);
    assert_eq!(model_of(&daemon, &id), "shared");
}

/// Under the dedicated model every session has its own process, so a moved one has nowhere better to go.
#[test]
fn a_moved_session_stays_put_when_lightd_no_longer_shares_hosts() {
    let (mut daemon, mut conn, id, _, own) = moved_session("3000");
    let reply = daemon.reload("dedicated", 5, None);
    assert_eq!(reply["op"], "reload", "{reply}");
    // Past its idle period, nothing moves it.
    std::thread::sleep(Duration::from_millis(4500));
    let entry = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(&entry["hostPid"], &json!(own), "{entry}");
    assert!(entry["moved"].is_string(), "{entry}");
    conn.input("still\r");
    conn.output_until(b"echo:still");
}

/// A session its shared host restarts (it lost work it was waiting on) reopens from its session file in another shared
/// host, which takes it and later sessions; the old host retires, and its other sessions run on in it untouched.
#[test]
fn shared_session_restarts_in_another_shard_when_its_host_asks() {
    let daemon = Daemon::start("shared");
    let (mut restarted, restarted_id, shard) = daemon.create(&[], json!({}), 90, 30);
    let (mut kept, kept_id, other) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(other, shard);
    restarted.input("remember\r");
    restarted.output_until(b"echo:remember");

    restarted.input("restart testing\r");
    let pid = grant_of(&mut restarted, &restarted_id);
    assert!(pid != shard && alive(pid));
    // It resumes from its session file, with its history, at its size, and says why: the stub prints the history
    // right after the notice, so both may come in one frame.
    let output = restarted.output_until(br#"history ["remember"]"#);
    let output = String::from_utf8_lossy(&output);
    assert!(
        output.contains(r#""--session","#)
            && output.contains("ready size 90x30")
            && output.contains("notice light restarted this session: testing"),
        "{output}"
    );
    restarted.input("again\r");
    restarted.output_until(b"echo:again");

    let sessions = daemon.list();
    assert_eq!(find(&sessions, &restarted_id).unwrap()["hostPid"].as_u64(), Some(pid));
    assert_eq!(find(&sessions, &kept_id).unwrap()["hostPid"].as_u64(), Some(shard));
    kept.input("still\r");
    let output = kept.output_until(b"echo:still");
    assert!(!String::from_utf8_lossy(&output).contains("restarted"));

    // The retiring shard takes no new session.
    let (_new, _, placed) = daemon.create(&[], json!({}), 80, 24);
    assert!(placed != shard && alive(shard));
    // It leaves with its last session.
    kept.input("exit 0\r");
    assert_eq!(kept.next_control(), json!({"op":"exit", "code":0}));
    until("the retired shard to exit", || !alive(shard));
}

/// A kill while a restart is pending wins, as during a move; so does a session ending by itself first.
#[test]
fn shared_session_ended_during_its_restart_stays_ended() {
    let daemon = Daemon::start("shared");
    let (mut conn, id, _) = daemon.create(&[], json!({"STUB_IGNORE_QUIT":"1"}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("restart testing\r");
    conn.output_until(b"quit ignored");
    let reply = daemon.request(json!({"op":"kill", "id":id}));
    assert_eq!(reply["op"], "ok", "{reply}");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":1}));
    assert!(daemon.list().is_empty());

    let (mut conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("restart-exit 4\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":4}));
    assert!(daemon.list().is_empty());
}

/// A session with no session file to reopen from cannot restart, and ends.
#[test]
fn shared_session_with_no_file_ends_when_its_host_restarts_it() {
    let daemon = Daemon::start("shared");
    let (mut conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("restart testing\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    assert!(daemon.list().is_empty());
}

/// A kill while a move is pending wins: the session ends rather than reopening in its own process.
#[test]
fn shared_kill_during_a_move_ends_the_session() {
    let daemon = Daemon::start("shared");
    let (mut conn, id, shard) = daemon.create(&[], json!({"STUB_IGNORE_QUIT":"1"}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("move testing\r");
    // lightd has taken the move, and asked the session to quit in the shard.
    conn.output_until(b"quit ignored");
    let reply = daemon.request(json!({"op":"kill", "id":id}));
    assert_eq!(reply["op"], "ok", "{reply}");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":1}));
    assert!(daemon.list().is_empty());
    assert!(alive(shard));
}

/// A session that ends by itself before lightd quits it for its move stays ended, with its own exit code.
#[test]
fn shared_session_that_ends_during_its_move_stays_ended() {
    let daemon = Daemon::start("shared");
    let (mut conn, _, shard) = daemon.create(&[], json!({}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("move-exit 4\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":4}));
    assert!(daemon.list().is_empty());
    assert!(alive(shard));
}

/// A session whose shard dies while its move is pending still moves; its neighbour relaunches as after any crash.
#[test]
fn shared_session_whose_shard_dies_during_its_move_still_moves() {
    let daemon = Daemon::start("shared");
    let (mut moving, moving_id, shard) = daemon.create(&[], json!({"STUB_IGNORE_QUIT":"1"}), 80, 24);
    let (mut kept, kept_id, other) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(other, shard);
    moving.input("remember\r");
    moving.output_until(b"echo:remember");
    kept.input("kept\r");
    kept.output_until(b"echo:kept");
    moving.input("move testing\r");
    moving.output_until(b"quit ignored");

    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };

    let pid = grant_of(&mut moving, &moving_id);
    assert!(pid != shard && alive(pid));
    // Its dedicated host resumes it from its session file.
    moving.output_until(br#"argv=["--session","#);
    let message = "light moved this session to its own process: testing";
    assert_eq!(
        find(&daemon.list(), &moving_id).unwrap()["moved"].as_str(),
        Some(message)
    );
    let relaunched = grant_of(&mut kept, &kept_id);
    assert!(relaunched != shard && relaunched != pid);
    let output = kept.output_until(br#"history ["kept"]"#);
    assert!(!String::from_utf8_lossy(&output).contains("moved"));
    assert_eq!(find(&daemon.list(), &kept_id).unwrap()["moved"], Value::Null);
}

/// A shared shard reads no kill while a stall holds it, so a forced quit cuts the stall off (host/stall-watch.mjs). One
/// that is another session's is named to the client; one the host will not cut (the stub is no extension code) is
/// left running, and the client told why, with the shard and its other sessions kept.
#[test]
fn shared_kill_leaves_a_stall_it_cannot_cut_off_running() {
    let daemon = Daemon::start("shared");
    let (mut target, target_id, shard) = daemon.create(&[], json!({}), 80, 24);
    let (mut blocker, blocker_id, other) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(other, shard);
    // The stub's own code, which no extension loaded: the shard cannot tell what a cut-off would drop.
    blocker.input("spin 20000\r");
    let (stuck, waiting) = std::thread::scope(|scope| {
        let stuck = scope.spawn(|| daemon.request(json!({"op":"kill", "id":blocker_id})));
        // Forced while the shard still tries to cut off session 2: its first cut-offs find that one running, and
        // only a later one finds the stall.
        std::thread::sleep(Duration::from_secs(1));
        let waiting = daemon.request(json!({"op":"kill", "id":target_id}));
        (stuck.join().unwrap(), waiting)
    });
    let message = stuck["message"].as_str().unwrap_or_default();
    assert!(
        message.starts_with("session 2 could not be ended: it is stuck under ")
            && message.ends_with("; it is left running"),
        "{stuck}"
    );
    assert_eq!(
        waiting,
        json!({"op":"error",
            "message":"session 1 is waiting to end: its shard is blocked by session 2; light kill 2 \
                (lightd keeps trying for a minute and logs the outcome in lightd.log)"})
    );
    assert!(alive(shard));
    // The stall ends, and with it both sessions: the kills reach the host.
    assert_eq!(target.next_control()["op"], "exit");
    assert_eq!(blocker.next_control()["op"], "exit");
    assert!(alive(shard));
    assert!(daemon.list().is_empty());
}

#[test]
fn real_worker_host_resumes_pi_after_shard_crash() {
    real_host_resumes_pi_after_shard_crash("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs");
}

#[test]
fn real_shared_host_resumes_pi_after_shard_crash() {
    real_host_resumes_pi_after_shard_crash("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs");
}

/// Real Pi in a real shard host.
fn real_host_resumes_pi_after_shard_crash(model: &str, variable: &str, script: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let daemon = Daemon::start_with(model, &[(variable, root.join(script).to_str().unwrap())]);
    let (dir, mut conn, id, shard) = real_pi(&daemon);
    let events = || fs::read_to_string(dir.join("control/events.jsonl")).unwrap_or_default();
    conn.input("fixture fast M1");
    std::thread::sleep(Duration::from_millis(100));
    conn.input("\r");
    until("fixture reply", || events().contains(r#""completed","marker":"M1""#));
    conn.output_until(b"M1-complete");

    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    let relaunched = grant_of(&mut conn, &id);
    assert_ne!(relaunched, shard);
    // Pi resumes the same transcript and renders the earlier reply.
    conn.output_until(b"M1-complete");
    until("second session start", || {
        events().matches("session-start").count() == 2
    });
    let starts: Vec<Value> = events()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|event| event["type"] == "session-start")
        .collect();
    assert_eq!(starts[0]["historyPath"], starts[1]["historyPath"]);
    conn.input("fixture fast M2");
    std::thread::sleep(Duration::from_millis(100));
    conn.input("\r");
    until("reply after relaunch", || {
        events().contains(r#""completed","marker":"M2""#)
    });
}

#[test]
fn real_dedicated_host_ends_commands_when_lightd_is_killed() {
    real_host_ends_commands_when_lightd_is_killed("dedicated", "LIGHT_PI_HOST", "host/light-host.mjs");
}

#[test]
fn real_worker_host_ends_commands_when_lightd_is_killed() {
    real_host_ends_commands_when_lightd_is_killed("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs");
}

#[test]
fn real_shared_host_ends_commands_when_lightd_is_killed() {
    real_host_ends_commands_when_lightd_is_killed("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs");
}

/// Pi's `!` commands run in process groups of their own, so only Pi's shutdown ends them.
fn real_host_ends_commands_when_lightd_is_killed(model: &str, variable: &str, script: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut daemon = Daemon::start_with(model, &[(variable, root.join(script).to_str().unwrap())]);
    let (dir, mut conn, _, _) = real_pi(&daemon);
    let command = run_sleep(&dir, &mut conn);
    let mut pids = daemon.hosts();
    pids.push(command);
    let mut lightd = daemon.child.take().unwrap();
    lightd.kill().unwrap();
    lightd.wait().unwrap();
    outlive_none(&pids);
}

/// A real shard whose session starts a child process and never finishes shutting down; returns the session's id,
/// the child's pid, and the session's client, which keeps the session open.
fn leaky_session(daemon: &Daemon) -> (String, u64, Conn) {
    let leaky = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/leaky-extension.mjs");
    let (dir, conn, id, _) = real_pi_with(daemon, &["--extension", leaky.to_str().unwrap()]);
    let file = dir.join("control/child.pid");
    until("extension child", || {
        fs::read_to_string(&file).is_ok_and(|pid| pid.ends_with('\n'))
    });
    let child = fs::read_to_string(&file).unwrap().trim().parse().unwrap();
    assert!(alive(child));
    (id, child, conn)
}

#[test]
fn real_worker_host_ends_extension_children_when_a_session_is_forced_to_quit() {
    real_host_ends_extension_children("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs", "kill");
}

#[test]
fn real_shared_host_ends_extension_children_when_a_session_is_forced_to_quit() {
    real_host_ends_extension_children("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs", "kill");
}

#[test]
fn real_worker_host_ends_extension_children_when_lightd_stops() {
    real_host_ends_extension_children("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs", "stop");
}

#[test]
fn real_shared_host_ends_extension_children_when_lightd_stops() {
    real_host_ends_extension_children("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs", "stop");
}

#[test]
fn real_worker_host_ends_extension_children_when_lightd_is_killed() {
    real_host_ends_extension_children("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs", "sigkill");
}

#[test]
fn real_shared_host_ends_extension_children_when_lightd_is_killed() {
    real_host_ends_extension_children("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs", "sigkill");
}

/// A process an extension starts shares its shard's process group, so a shard that is killed or exits past its
/// deadline must end the group: the child would otherwise outlive the session, the shard and lightd (#71).
fn real_host_ends_extension_children(model: &str, variable: &str, script: &str, ending: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut daemon = Daemon::start_with(model, &[(variable, root.join(script).to_str().unwrap())]);
    let (id, child, conn) = leaky_session(&daemon);
    match ending {
        // lightd forces the quit once its deadline passes, then drops the shard that no longer has a session.
        "kill" => assert_eq!(daemon.light(&["kill", &id])["forced"], true),
        "stop" => {
            daemon.stop();
        }
        _ => {
            let mut lightd = daemon.child.take().unwrap();
            lightd.kill().unwrap();
            lightd.wait().unwrap();
        }
    }
    // As light leaves once its session exits; a shared lightd then idles out and stops its spare shard.
    drop(conn);
    outlive_none(&[child]);
}

#[test]
fn real_dedicated_host_ends_commands_when_lightd_fails() {
    real_host_ends_commands_when_lightd_fails("dedicated", "LIGHT_PI_HOST", "host/light-host.mjs");
}

#[test]
fn real_worker_host_ends_commands_when_lightd_fails() {
    real_host_ends_commands_when_lightd_fails("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs");
}

#[test]
fn real_shared_host_ends_commands_when_lightd_fails() {
    real_host_ends_commands_when_lightd_fails("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs");
}

/// lightd failing on an error, here one asked for by a test-only file, still has its hosts end Pi's commands:
/// its event loop returns the error and the broker shuts its hosts down as it drops. Killing lightd outright,
/// which skips that, is covered by the `..._when_lightd_is_killed` tests.
fn real_host_ends_commands_when_lightd_fails(model: &str, variable: &str, script: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = Daemon::dir(0o700);
    let fail = dir.join("fail");
    let mut command = Daemon::command(&dir, model);
    command.env(variable, root.join(script));
    command.env("LIGHT_TEST_FAIL_WHEN_EXISTS", &fail);
    let mut daemon = Daemon::launch(dir, model, command);
    let (dir, mut conn, _, _) = real_pi(&daemon);
    let command = run_sleep(&dir, &mut conn);
    let mut pids = daemon.hosts();
    pids.push(command);
    File::create(&fail).unwrap();
    let lightd = daemon.child.as_mut().unwrap();
    until("lightd to fail", || lightd.try_wait().unwrap().is_some());
    outlive_none(&pids);
    // Read once the shards, which share lightd's stderr, are gone.
    let mut stderr = String::new();
    lightd.stderr.take().unwrap().read_to_string(&mut stderr).unwrap();
    assert!(
        stderr.contains("failure requested by LIGHT_TEST_FAIL_WHEN_EXISTS"),
        "{stderr}"
    );
}

/// Runs `!sleep` in the session, returning its pid once it runs.
fn run_sleep(dir: &Path, conn: &mut Conn) -> u64 {
    conn.input("!echo $$ > sleep.pid; exec sleep 30");
    std::thread::sleep(Duration::from_millis(100));
    conn.input("\r");
    let file = dir.join("sleep.pid");
    until("command start", || {
        fs::read_to_string(&file).is_ok_and(|pid| pid.ends_with('\n'))
    });
    fs::read_to_string(&file).unwrap().trim().parse().unwrap()
}

/// A new session of real Pi, answering from tests/fixtures/provider.mjs, once it has started: its dir, a
/// writer on it, its id and its host's pid.
fn real_pi(daemon: &Daemon) -> (PathBuf, Conn, String, u64) {
    real_pi_with(daemon, &[])
}

/// `real_pi` with more of Pi's flags; the same daemon's later sessions share its home and agent dir.
fn real_pi_with(daemon: &Daemon, extra: &[&str]) -> (PathBuf, Conn, String, u64) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = daemon.dir.canonicalize().unwrap();
    for name in ["home", "agent", "control"] {
        fs::create_dir_all(dir.join(name)).unwrap();
    }
    let starts = fs::read_to_string(dir.join("control/events.jsonl"))
        .unwrap_or_default()
        .matches("session-start")
        .count();
    let env = json!({"PATH":"/usr/bin:/bin", "TERM":"xterm-256color", "HOME":dir.join("home"), "PI_CODING_AGENT_DIR":dir.join("agent"),
        "PI_TEST_CONTROL":dir.join("control"), "PI_OFFLINE":"1", "PI_SKIP_VERSION_CHECK":"1"});
    let provider = root.join("tests/fixtures/provider.mjs");
    let mut argv = vec![
        "--offline",
        "--no-extensions",
        "--extension",
        provider.to_str().unwrap(),
        "--provider",
        "light-fixture",
        "--model",
        "synthetic-v1",
    ];
    argv.extend(extra);
    let mut conn = daemon.connect();
    conn.send(json!({"op":"create", "cwd":dir, "env":env, "argv":argv, "cols":100, "rows":30}));
    let grant = conn.next();
    assert_eq!(grant["op"], "grant", "{grant}");
    let (id, shard) = (
        grant["id"].as_str().unwrap().to_owned(),
        grant["hostPid"].as_u64().unwrap(),
    );
    conn.epoch = grant["epoch"].as_u64().unwrap();
    let events = dir.join("control/events.jsonl");
    until("Pi session start", || {
        fs::read_to_string(&events).is_ok_and(|events| events.matches("session-start").count() > starts)
    });
    (dir, conn, id, shard)
}

#[test]
fn real_dedicated_session_ends_with_its_terminal_and_resumes() {
    real_session_ends_with_its_terminal_and_resumes("dedicated", "LIGHT_PI_HOST", "host/light-host.mjs");
}

#[test]
fn real_worker_session_ends_with_its_terminal_and_resumes() {
    real_session_ends_with_its_terminal_and_resumes("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs");
}

#[test]
fn real_shared_session_ends_with_its_terminal_and_resumes() {
    real_session_ends_with_its_terminal_and_resumes("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs");
}

/// Losing the client quits Pi as `/quit` does (#88): its session file is whole, and `--session` and `-c` resume it.
fn real_session_ends_with_its_terminal_and_resumes(model: &str, variable: &str, script: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let daemon = Daemon::start_with(model, &[(variable, root.join(script).to_str().unwrap())]);
    // Kept open so lightd does not exit between sessions.
    let _keep = real_pi(&daemon);
    let (dir, mut conn, id, _) = real_pi(&daemon);
    let events = || fs::read_to_string(dir.join("control/events.jsonl")).unwrap_or_default();
    let prompt = |conn: &mut Conn, marker: &str| {
        conn.input(&format!("fixture fast {marker}"));
        std::thread::sleep(Duration::from_millis(100));
        conn.input("\r");
        until("fixture reply", || {
            events().contains(&format!(r#""completed","marker":"{marker}""#))
        });
    };
    prompt(&mut conn, "M1");
    let file = events()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .rfind(|event| event["type"] == "session-start")
        .unwrap()["historyPath"]
        .as_str()
        .unwrap()
        .to_owned();

    drop(conn);
    until("session ended", || find(&daemon.list(), &id).is_none());
    assert_eq!(events().matches("shutdown").count(), 1, "Pi's quit ran: {}", events());
    let entries: Vec<Value> = fs::read_to_string(&file)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert!(
        entries.iter().any(|entry| entry.to_string().contains("M1")),
        "{entries:?}"
    );

    for resume in [vec!["--session", file.as_str()], vec!["-c"]] {
        let (_, mut conn, id, _) = real_pi_with(&daemon, &resume);
        conn.output_until(b"M1-complete");
        let start = events()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .rfind(|event| event["type"] == "session-start")
            .unwrap();
        assert_eq!(start["historyPath"], file.as_str(), "{resume:?}");
        prompt(&mut conn, &format!("M{}", resume.len() + 1));
        drop(conn);
        until("resumed session ended", || find(&daemon.list(), &id).is_none());
    }
}

/// A relaunched session reclaims its own file, and keeps it from the others.
fn crash_relaunch_keeps_the_session_file(model: &str) {
    let daemon = Daemon::start(model);
    let file = daemon.dir.join("kept.jsonl");
    let file = file.to_str().unwrap();
    let (mut conn, id, shard) = daemon.create(&["--session", file], json!({}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    let relaunched = grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);

    let mut other = daemon.connect();
    other.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
        "argv":["--session", file], "cols":80, "rows":24}),
    );
    // The relaunched session still holds its file.
    assert_eq!(other.next()["op"], "grant");
    let held = other.next_control();
    assert_eq!((&held["op"], &held["number"]), (&json!("held"), &json!(1)), "{held}");
    conn.input("again\r");
    conn.output_until(b"echo:again");
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], relaunched);
}

#[test]
fn worker_crash_relaunch_keeps_the_session_file() {
    crash_relaunch_keeps_the_session_file("worker");
}

#[test]
fn shared_crash_relaunch_keeps_the_session_file() {
    crash_relaunch_keeps_the_session_file("shared");
}

#[test]
fn cli_client_follows_a_crash_relaunch() {
    let daemon = Daemon::start("worker");
    let mut pty = Pty::open();
    let client = pty.spawn(&daemon, &[], None);
    pty.wait_for("ready size 77x22");
    pty.type_keys(b"noted\r");
    pty.wait_for("echo:noted");
    let shard = daemon.list()[0]["hostPid"].as_u64().unwrap();
    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    pty.wait_for(r#"history ["noted"]"#);
    pty.type_keys(b"exit 6\r");
    assert_eq!(finish(client).status.code(), Some(6));
}

/// lightd running copies of the stub hosts in `<dir>/keg`, which the test removes as `brew upgrade` removes the keg of
/// the release a running lightd started from (#144). The copies load host/ through a symlink, as a keg's would.
fn keg_daemon(model: &str) -> (Daemon, PathBuf) {
    let source = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dir = Daemon::dir(0o700);
    let keg = dir.join("keg");
    let fixtures = keg.join("tests/fixtures");
    fs::create_dir_all(&fixtures).unwrap();
    for name in [
        "stub-host.mjs",
        "stub-shard.mjs",
        "stub-session.mjs",
        "stub-shared.mjs",
        "stub-shared-session.mjs",
    ] {
        fs::copy(source.join("tests/fixtures").join(name), fixtures.join(name)).unwrap();
    }
    std::os::unix::fs::symlink(source.join("host"), keg.join("host")).unwrap();
    let mut command = Daemon::command(&dir, model);
    command
        .env("LIGHT_PI_HOST", fixtures.join("stub-host.mjs"))
        .env("LIGHT_WORKER_HOST", fixtures.join("stub-shard.mjs"))
        .env("LIGHT_SHARED_HOST", fixtures.join("stub-shared.mjs"));
    (Daemon::launch(dir, model, command), keg)
}

/// What a session that cannot start, move or relaunch says once its release's files are gone.
fn says_the_release_was_removed(output: &[u8], what: &str) {
    let output = String::from_utf8_lossy(output);
    let message = format!(
        "light: could not {what}: Light {RELEASE} was removed (upgraded?) while this lightd ran; `light -r` resumes sessions with the Light installed now, and `pkill -x lightd` stops this lightd (its sessions quit as with /quit)\r\n"
    );
    assert!(output.contains(&message), "{output}");
    assert!(
        !output.contains("Cannot find module") && !output.contains("MODULE_NOT_FOUND"),
        "{output}"
    );
}

/// A session that ends on removed release files, waiting for its message and exit.
fn ended_on_removed_release(conn: &mut Conn, what: &str) {
    let output = conn.output_until(b"(its sessions quit as with /quit)\r\n");
    says_the_release_was_removed(&output, what);
    assert_eq!(conn.next_control()["op"], "exit");
}

/// Every way lightd starts a host fails with a message saying how to get past it, never Node's raw trace, once the
/// release it started from is removed; running sessions run on, and those that end resume in the new release's lightd.
fn removed_release(model: &str) {
    let (mut daemon, keg) = keg_daemon(model);
    let mut stderr = daemon.child.as_mut().unwrap().stderr.take().unwrap();
    unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let file = |name: &str| daemon.dir.join(name).to_str().unwrap().to_owned();
    let (first, second) = (file("first.jsonl"), file("second.jsonl"));
    let (mut running, _, host) = daemon.create(&["--session", &first], json!({}), 80, 24);
    running.input("remember\r");
    running.output_until(b"echo:remember");

    fs::remove_dir_all(&keg).unwrap();
    running.input("still\r");
    running.output_until(b"echo:still");

    // A new session: a running shared shard has Pi loaded and takes it; any other needs files that are gone.
    let mut other = daemon.connect();
    other.send(
        json!({"op":"create", "cwd":daemon.dir.canonicalize().unwrap(), "env":{},
        "argv":["--session", &second], "cols":80, "rows":24}),
    );
    let reply = other.next();
    let mut resumed = vec![first.clone()];
    if model != "shared" {
        assert_eq!(reply["op"], "error", "{reply}");
        let message = format!("light: {}\r\n", reply["message"].as_str().unwrap());
        says_the_release_was_removed(message.as_bytes(), "launch Pi host");
    }
    match model {
        // A dedicated host that dies ends its session; nothing relaunches it.
        "dedicated" => resumed.clear(),
        "worker" => {
            // A crash relaunch needs a new shard.
            unsafe { libc::kill(host as libc::pid_t, libc::SIGKILL) };
            ended_on_removed_release(&mut running, "restart this session");
        }
        _ => {
            assert_eq!(reply["op"], "grant", "{reply}");
            other.epoch = reply["epoch"].as_u64().unwrap();
            assert_eq!(reply["hostPid"].as_u64(), Some(host));
            other.output_until(b"ready ");
            other.input("kept\r");
            other.output_until(b"echo:kept");
            // A move needs the dedicated host's files.
            running.input("move testing\r");
            ended_on_removed_release(&mut running, "move this session to its own process");
            // A crash relaunch needs a new shard.
            unsafe { libc::kill(host as libc::pid_t, libc::SIGKILL) };
            ended_on_removed_release(&mut other, "restart this session");
            resumed.push(second.clone());
        }
    }

    // lightd's log says why once, however many hosts did not start.
    let mut log = Vec::new();
    let _ = stderr.read_to_end(&mut log);
    let log = String::from_utf8_lossy(&log);
    assert_eq!(log.matches("is gone; new hosts cannot start").count(), 1, "{log}");
    assert!(
        !log.contains("Cannot find module") && !log.contains("spare shard did not start"),
        "{log}"
    );

    // The new release's lightd resumes what ended (`light -r` picks the file; the stubs take it as --session).
    let new = daemon.beside("9.9.9", model);
    for (file, line) in resumed.iter().zip(["remember", "kept"]) {
        let mut conn = new.connect();
        conn.send(json!({"op":"create", "cwd":new.dir.canonicalize().unwrap(), "env":{},
            "argv":["--session", file], "cols":80, "rows":24}));
        let grant = conn.next();
        assert_eq!(grant["op"], "grant", "{grant}");
        conn.epoch = grant["epoch"].as_u64().unwrap();
        conn.output_until(format!(r#"history ["{line}""#).as_bytes());
    }
}

#[test]
fn a_dedicated_lightd_whose_release_was_removed_says_so() {
    removed_release("dedicated");
}

#[test]
fn a_worker_lightd_whose_release_was_removed_says_so() {
    removed_release("worker");
}

#[test]
fn a_shared_lightd_whose_release_was_removed_says_so() {
    removed_release("shared");
}

/// Makes `fd` the child's `target`. dup2 onto itself is a no-op that leaves FD_CLOEXEC set, so the
/// child would lose the descriptor whenever the test's socket happens to already be `target`.
fn inherit(fd: RawFd, target: RawFd) -> libc::c_int {
    if fd == target {
        unsafe { libc::fcntl(fd, libc::F_SETFD, 0) }
    } else {
        unsafe { libc::dup2(fd, target) }
    }
}

#[test]
fn controls_reach_a_session_whichever_lightd_runs_it() {
    let new = Daemon::start("dedicated");
    let old = new.beside("0.9", "worker");
    let (alpha, beta) = (new.dir.join("alpha"), new.dir.join("beta"));
    fs::create_dir(&alpha).unwrap();
    fs::create_dir(&beta).unwrap();
    let (mut fixer, first, _) = old.create_in(&alpha, &["-n", "fixer"], json!({}), 80, 24);
    let (_two, second, _) = new.create_in(&beta, &[], json!({}), 80, 24);
    let (_three, third, _) = old.create_in(&beta, &[], json!({}), 80, 24);

    // References resolve over every lightd's sessions, from either release's `light`.
    for daemon in [&new, &old] {
        let status = |reference: &str| daemon.light(&["status", reference])["id"].clone();
        assert_eq!(status("fixer"), first.as_str());
        assert_eq!(status("alpha"), first.as_str());
        assert_eq!(status("2"), second.as_str());
        assert_eq!(status("3"), third.as_str());
        assert_eq!(status(&second[..second.find('-').unwrap() + 1]), second.as_str());
        let failure = |reference: &str| String::from_utf8(daemon.light_output(&["status", reference]).stderr).unwrap();
        let ambiguous = failure("beta");
        assert!(
            ambiguous.starts_with("light: ambiguous session \"beta\"")
                && ambiguous.contains(&second)
                && ambiguous.contains(&third),
            "{ambiguous}"
        );
        assert_eq!(failure("9"), "light: unknown session \"9\"\n");
    }

    // kill goes to the lightd that runs the session, whichever light sends it.
    assert_eq!(new.light(&["kill", "fixer"])["id"], first.as_str());
    assert_eq!(fixer.next_control()["op"], "exit");
    assert_eq!(old.light(&["kill", "2"])["id"], second.as_str());
    let ended = String::from_utf8(new.light_output(&["status", "1"]).stderr).unwrap();
    assert_eq!(ended, "light: session 1 has ended\n");
    let left: Vec<_> = new.list().iter().map(|session| session["id"].clone()).collect();
    assert_eq!(left, [json!(third)]);
}

/// A failing test leaves nothing running: not a lightd that `light` started, nor one that a stop does not end.
#[test]
fn a_failing_test_leaves_nothing_running() {
    let mut dir = PathBuf::new();
    let mut started = Vec::new();
    let mut client = None;
    let failed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let daemon = Daemon::absent("shared");
        dir = daemon.dir.clone();
        let pty = Pty::open();
        let light = Path::new(env!("CARGO_BIN_EXE_light"));
        let hang = daemon.dir.join("quit");
        let hang = [("STUB_HANG_ON_QUIT", hang.to_str().unwrap())];
        client = Some(pty.spawn_light(light, &daemon, &[], None, &hang));
        pty.wait_for("ready size 77x22");
        started = mentioning(&daemon.dir);
        let lightd = daemon.pid().unwrap() as u64;
        assert!(started.contains(&lightd), "{started:?} has lightd {lightd}");
        assert!(started.len() >= 3, "light, lightd and the host: {started:?}");
        panic!("failing on purpose");
    }));
    assert!(failed.is_err());
    outlive_none(&started);
    assert_eq!(mentioning(&dir), Vec::<u64>::new());
    client.unwrap().wait().unwrap();
}

/// A stopping lightd still has the session files of the sessions it is ending, until their hosts exit.
#[test]
fn a_stopping_lightd_keeps_its_session_files_until_its_hosts_exit() {
    let new = Daemon::start("dedicated");
    let mut old = new.beside("0.9", "shared");
    let file = new.dir.join("open.jsonl");
    let file = file.to_str().unwrap();
    // The shared host hangs at the quit, so it misses the kill after the quit deadline too, and only a second stop
    // ends it.
    let quit = new.dir.join("quit");
    let (_on_old, _, _) = old.create(&["--session", file], json!({"STUB_HANG_ON_QUIT":quit}), 80, 24);
    let pid = old.child.as_ref().unwrap().id() as libc::pid_t;
    unsafe { libc::kill(pid, libc::SIGTERM) };
    // lightd asks its sessions to quit once it is stopping.
    until("the older lightd stopping", || quit.exists());
    assert_eq!(
        old.request(json!({"op":"create", "cwd":old.dir, "env":{}, "argv":[], "cols":80, "rows":24})),
        json!({"op":"error", "message":wire::STOPPING})
    );
    // Nor does `light` open a session there: it tries until lightd should have exited, then says why it could not.
    let output = finish(Pty::open().spawn(&old, &["--session", file], None));
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        String::from_utf8_lossy(&output.stderr),
        format!("light: broker error: {:?}\n", wire::STOPPING)
    );
    refused_at_start(&new, json!(["--session", file]), 1);
    let (mut resuming, _, _) = new.create(&[], json!({}), 80, 24);
    resuming.input(&format!("claim {file}\r"));
    resuming.output_until(b"verdict 1");

    unsafe { libc::kill(pid, libc::SIGTERM) };
    old.child.take().unwrap().wait().unwrap();
    resuming.input(&format!("claim {file}\r"));
    resuming.output_until(b"verdict none");
}

/// The host waits 15 s for a claim's verdict and then writes anyway, so lightds beside that never answer must not
/// hold the verdict up that long, however many there are.
#[test]
fn a_claim_the_lightds_beside_never_answer_is_refused_in_good_time() {
    let daemon = Daemon::start("dedicated");
    let _hung = ["light-0.8.sock", "light-0.9.sock"].map(|name| private_listener(&daemon.dir.join(name)));
    let file = daemon.dir.join("open.jsonl");
    fs::write(&file, "").unwrap();
    // Held by another lightd, which neither of these names.
    let _held = daemons::hold(&daemon.dir.join("light-0.7.sock"), daemons::canonical(&file)).unwrap();
    let (mut conn, _, _) = daemon.create(&[], json!({}), 80, 24);
    let started = Instant::now();
    conn.input(&format!("claim {}\r", file.display()));
    conn.output_until(b"verdict unnamed");
    // Asked one after another, they would take twice the 5 s a light waits on a lightd.
    assert!(started.elapsed() < Duration::from_secs(6), "{:?}", started.elapsed());
}

#[test]
fn a_crashed_older_lightd_leaves_the_new_one_serving() {
    let new = Daemon::start("dedicated");
    let mut old = new.beside("0.9", "dedicated");
    let file = new.dir.join("open.jsonl");
    let file = file.to_str().unwrap();
    let (_one, _, _) = old.create(&["--session", file], json!({}), 80, 24);
    let (mut two, second, _) = new.create(&[], json!({}), 80, 24);
    two.input(&format!("claim {file}\r"));
    two.output_until(b"verdict 1");
    let mut child = old.child.take().unwrap();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(old.socket().exists(), "a crash leaves its socket behind");

    let output = new.light_output(&["ls", "--json"]);
    assert!(output.stderr.is_empty(), "{}", String::from_utf8_lossy(&output.stderr));
    let listed: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(listed["sessions"].as_array().unwrap().len(), 1, "{listed}");
    assert_eq!(listed["sessions"][0]["id"], second.as_str());
    let (_three, third, _) = new.create(&[], json!({}), 80, 24);
    assert_eq!(find(&new.list(), &third).unwrap()["number"], 3);
    // The crash let go of its session files.
    two.input(&format!("claim {file}\r"));
    two.output_until(b"verdict none");
}

#[test]
fn numbering_restarts_past_a_stale_socket_but_not_beside_a_running_lightd() {
    let new = Daemon::absent("dedicated");
    // A crashed lightd's socket, which nothing answers, and the counter it left.
    drop(private_listener(&new.dir.join("light-0.8.sock")));
    fs::write(new.dir.join("numbers"), "7\n").unwrap();
    let session = |expected: u64| {
        let mut pty = Pty::open();
        let client = pty.spawn(&new, &[], None);
        pty.wait_for("ready size 77x22");
        assert_eq!(
            new.list()
                .iter()
                .map(|session| session["number"].clone())
                .collect::<Vec<_>>(),
            [json!(expected)]
        );
        pty.type_keys(b"exit 0\r");
        assert!(finish(client).status.success());
        until("lightd to exit", || !new.socket().exists());
    };
    session(1);
    assert!(
        new.dir.join("light-0.8.sock").exists(),
        "light never removes another lightd's socket"
    );

    // A lightd that exits beside one still running leaves numbering to continue.
    let old = new.beside("0.9", "dedicated");
    let (_one, _, _) = old.create(&[], json!({}), 80, 24);
    let mut pty = Pty::open();
    let client = pty.spawn(&new, &[], None);
    pty.wait_for("ready size 77x22");
    pty.type_keys(b"exit 0\r");
    assert!(finish(client).status.success());
    until("lightd to exit", || !new.socket().exists());
    let mut pty = Pty::open();
    let client = pty.spawn(&new, &[], None);
    pty.wait_for("ready size 77x22");
    let numbers: Vec<_> = new.list().iter().map(|session| session["number"].clone()).collect();
    // The older lightd started alone and restarted numbering; the new one's second session is 3, not 1.
    assert_eq!(numbers, [json!(1), json!(3)]);
    pty.type_keys(b"exit 0\r");
    assert!(finish(client).status.success());
}

/// A listening socket only its user may use, as lightd's is.
fn private_listener(path: &Path) -> std::os::unix::net::UnixListener {
    let listener = std::os::unix::net::UnixListener::bind(path).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    listener
}

/// A lightd from before releases had their own sockets: light.sock, a plain hello, its own numbering.
fn legacy_lightd(dir: &Path, number: u64) {
    let listener = private_listener(&dir.join("light.sock"));
    let cwd = dir.to_owned();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            let cwd = cwd.clone();
            std::thread::spawn(move || {
                while let Ok(Some(frame)) = wire::read_frame(&mut stream) {
                    let reply = match frame["op"].as_str() {
                        Some("hello") => json!({"op":"hello", "version":wire::VERSION, "model":"dedicated"}),
                        Some("list") => json!({"op":"list", "sessions":[{
                            "id":"legacy-1", "number":number, "cwd":cwd, "age":1, "renderer":"awake",
                            "activity":"idle", "hostPid":1, "model":"dedicated"
                        }]}),
                        _ => json!({"op":"ok", "id":"legacy-1"}),
                    };
                    if wire::write_frame(&mut stream, &reply).is_err() {
                        break;
                    }
                }
            });
        }
    });
}

#[test]
fn sessions_of_a_legacy_lightd_are_listed_and_numbered_past() {
    let new = Daemon::absent("dedicated");
    legacy_lightd(&new.dir, 4);
    let mut pty = Pty::open();
    // Its sessions take no part in session-file claims, so a session that may open one of their files hears so.
    let client = pty.spawn(&new, &["-c"], None);
    pty.wait_for("ready size 77x22");
    let listed: Vec<_> = new
        .list()
        .iter()
        .map(|session| (session["number"].clone(), session["release"].clone()))
        .collect();
    assert_eq!(listed, [(json!(4), Value::Null), (json!(5), json!(RELEASE))]);
    let table = new.light_text(&["ls"]);
    assert!(table.lines().nth(1).unwrap().ends_with("legacy"), "{table}");
    assert_eq!(new.light(&["status", "4"])["id"], "legacy-1");
    pty.type_keys(b"exit 0\r");
    let output = finish(client);
    assert!(output.status.success());
    let warning = format!(
        "light: the lightd at {} is from an older Light release; a session file open there can be opened here too\n",
        new.dir.join("light.sock").display()
    );
    assert_eq!(String::from_utf8_lossy(&output.stderr), warning);
}

#[test]
fn lightds_beside_that_never_answer_hold_up_start_and_ls_by_one_timeout_at_most() {
    let new = Daemon::absent("dedicated");
    // Connections to these succeed from the backlog and then hear nothing, as from a lightd that is itself starting.
    let _hung = ["light-0.8.sock", "light-0.9.sock"].map(|name| private_listener(&new.dir.join(name)));
    let started = Instant::now();
    let mut pty = Pty::open();
    let client = pty.spawn(&new, &[], None);
    pty.wait_for("ready size 77x22");
    assert!(
        started.elapsed() < daemons::TIMEOUT,
        "start took {:?}",
        started.elapsed()
    );
    let started = Instant::now();
    let output = new.light_output(&["ls"]);
    // Asked one after another, they would take twice the timeout.
    assert!(
        started.elapsed() < daemons::TIMEOUT * 8 / 5,
        "ls took {:?}",
        started.elapsed()
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(stderr.matches("light: skipped").count(), 2, "{stderr}");
    assert_eq!(String::from_utf8_lossy(&output.stdout).lines().count(), 2);
    pty.type_keys(b"exit 0\r");
    assert!(finish(client).status.success());
}

#[test]
fn a_pinned_socket_of_another_release_is_refused_with_its_release() {
    let daemon = Daemon::start_with("dedicated", &[("LIGHT_RELEASE", "0.9")]);
    let pty = Pty::open();
    let output = finish(pty.spawn(&daemon, &[], None));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(1), "{stderr}");
    assert!(
        stderr.contains("is from Light 0.9; set LIGHT_SOCKET to another path"),
        "{stderr}"
    );
}

fn model_of(daemon: &Daemon, id: &str) -> Value {
    find(&daemon.list(), id).unwrap()["model"].clone()
}

/// After a reload to `to`, running sessions stay on their `from` host, new ones go to `to` hosts, and ls says which.
fn reload_changes_the_model_for_new_sessions_only(from: &str, to: &str) {
    let mut daemon = Daemon::start(from);
    let (mut old, old_id, old_host) = daemon.create(&[], json!({}), 80, 24);
    let reply = daemon.reload(to, 5, None);
    assert_eq!(reply["op"], "reload", "{reply}");
    assert_eq!(reply["changed"]["model"], json!([from, to]), "{reply}");
    assert_eq!(reply["left"], json!({ from: 1 }), "{reply}");

    let (mut new, new_id, new_host) = daemon.create(&[], json!({}), 80, 24);
    assert_ne!(new_host, old_host, "a new session joined a {from} host");
    assert_eq!(
        (model_of(&daemon, &old_id), model_of(&daemon, &new_id)),
        (json!(from), json!(to))
    );
    old.input("old\r");
    old.output_until(b"echo:old");
    new.input("new\r");
    new.output_until(b"echo:new");
    assert_eq!(daemon.light(&["status", &old_id])["model"], from);

    // The old host stops when its last session ends; the new one is untouched.
    assert_eq!(daemon.light(&["kill", &old_id])["op"], "ok");
    assert_eq!(old.next_control()["op"], "exit");
    until("old host stopped", || !alive(old_host));
    assert!(alive(new_host));
    new.input("still\r");
    new.output_until(b"echo:still");
}

#[test]
fn reload_worker_to_shared() {
    reload_changes_the_model_for_new_sessions_only("worker", "shared");
}

#[test]
fn reload_shared_to_worker() {
    reload_changes_the_model_for_new_sessions_only("shared", "worker");
}

#[test]
fn reload_worker_to_dedicated() {
    reload_changes_the_model_for_new_sessions_only("worker", "dedicated");
}

#[test]
fn reload_shared_to_dedicated() {
    reload_changes_the_model_for_new_sessions_only("shared", "dedicated");
}

#[test]
fn reload_dedicated_to_worker() {
    reload_changes_the_model_for_new_sessions_only("dedicated", "worker");
}

/// A process's environment as text; the stub sessions do not see the shard's own LIGHT_WORKER_HEAP_MB.
fn environment_of(pid: u64) -> Option<String> {
    #[cfg(target_os = "linux")]
    return fs::read(format!("/proc/{pid}/environ"))
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).replace('\0', " "));
    #[cfg(not(target_os = "linux"))]
    Command::new("/bin/ps")
        .args(["-E", "-ww", "-o", "command=", "-p", &pid.to_string()])
        .output()
        .ok()
        .filter(|output| output.status.success() && !output.stdout.is_empty())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[test]
fn reload_changes_hosts_per_shard_and_worker_heap_for_new_hosts() {
    let mut daemon = Daemon::start_with(
        "worker",
        &[("LIGHT_SESSIONS_PER_HOST", "2"), ("LIGHT_WORKER_HEAP_MB", "300")],
    );
    let (_first, _, first_host) = daemon.create(&[], json!({}), 80, 24);
    let (_second, _, second_host) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(first_host, second_host);
    let Some(environment) = environment_of(first_host) else {
        eprintln!("skipped: this system does not show a process's environment");
        return;
    };
    assert!(environment.contains("LIGHT_WORKER_HEAP_MB=300"), "{environment}");

    let reply = daemon.reload("worker", 1, Some(512));
    assert_eq!(
        reply["changed"],
        json!({"sessionsPerHost":[2, 1], "workerHeapMb":[300, 512]}),
        "{reply}"
    );
    assert_eq!(reply["left"], json!({}), "{reply}");
    let (_third, _, third_host) = daemon.create(&[], json!({}), 80, 24);
    assert_ne!(third_host, first_host);
    assert!(
        environment_of(third_host).unwrap().contains("LIGHT_WORKER_HEAP_MB=512"),
        "{}",
        environment_of(third_host).unwrap()
    );
    // A shard keeps the heap it started with.
    assert!(environment_of(first_host).unwrap().contains("LIGHT_WORKER_HEAP_MB=300"));

    // Back to what lightd would start with no setting.
    let reply = daemon.reload("worker", 1, None);
    assert_eq!(reply["changed"], json!({"workerHeapMb":[512, null]}), "{reply}");
    let (_fourth, _, fourth_host) = daemon.create(&[], json!({}), 80, 24);
    assert!(!environment_of(fourth_host).unwrap().contains("LIGHT_WORKER_HEAP_MB"));
}

#[test]
fn reload_with_nothing_changed_reports_nothing_and_a_bad_one_changes_nothing() {
    let mut daemon = Daemon::start_with("worker", &[("LIGHT_SESSIONS_PER_HOST", "4")]);
    let reply = daemon.reload("worker", 4, None);
    assert_eq!(reply["changed"], json!({}), "{reply}");

    // Each request changes a valid setting (a new sessionsPerHost) along with the bad one.
    let mut conn = daemon.connect();
    for bad in [
        json!({"op":"reload", "model":"nonsense", "sessionsPerHost":2, "workerHeapMb":null}),
        json!({"op":"reload", "model":"worker", "sessionsPerHost":0, "workerHeapMb":null}),
        json!({"op":"reload", "model":"worker", "sessionsPerHost":2, "workerHeapMb":"big"}),
        json!({"op":"reload", "model":"worker", "sessionsPerHost":2, "workerHeapMb":0}),
        json!({"op":"reload", "sessionsPerHost":2}),
    ] {
        conn.send(bad);
        let reply = conn.next();
        assert_eq!(reply["op"], "error", "{reply}");
    }
    // Nothing applied, not even what was valid in the rejected requests.
    let reply = daemon.reload("worker", 4, None);
    assert_eq!(reply["changed"], json!({}), "{reply}");
}

#[test]
fn lightd_refuses_a_worker_heap_that_is_not_a_positive_count() {
    for bad in ["0", "big", "-1"] {
        let dir = Daemon::dir(0o700);
        let output = Daemon::command(&dir, "worker")
            .env("LIGHT_WORKER_HEAP_MB", bad)
            .output()
            .unwrap();
        assert!(!output.status.success(), "{bad}");
        assert!(
            String::from_utf8_lossy(&output.stderr).contains("LIGHT_WORKER_HEAP_MB must be a positive count"),
            "{bad}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn reload_starts_a_spare_when_the_only_shared_shard_is_retiring() {
    let retiring = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/stub-shared-retiring.mjs");
    let mut daemon = Daemon::start_with("shared", &[("LIGHT_SHARED_HOST", retiring.to_str().unwrap())]);
    let (mut first, _, shard) = daemon.create(&[], json!({}), 80, 24);
    let (_second, _, same) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(same, shard);
    first.input("exit 0\r");
    assert_eq!(first.next_control(), json!({"op":"exit", "code":0}));
    // The host retires before it reports the exit, but lightd reads the retirement on another thread.
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(daemon.hosts(), [shard]);

    // Nothing else changes, but the retiring shard is no spare: the next session would pay a cold start.
    daemon.reload("shared", 10, None);
    until("spare started", || daemon.hosts().len() == 2);
    let spare = *daemon.hosts().iter().find(|&&host| host != shard).unwrap();
    let (_third, _, placed) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(placed, spare);
}

#[test]
fn reload_to_shared_starts_a_spare_and_away_from_it_drops_the_idle_one() {
    let mut daemon = Daemon::start("worker");
    assert!(daemon.hosts().is_empty());
    daemon.reload("shared", 10, None);
    until("spare started", || daemon.hosts().len() == 1);
    daemon.reload("worker", 5, None);
    until("spare dropped", || daemon.hosts().is_empty());
}

#[test]
fn a_session_relaunched_after_a_reload_runs_on_the_new_model() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, shard) = daemon.create(&[], json!({}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    // Busy, so the reload leaves it where it is for the host to be killed under it.
    conn.input("working\r");
    daemon.reload("dedicated", 5, None);
    assert_eq!(model_of(&daemon, &id), "shared");

    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    let relaunched = grant_of(&mut conn, &id);
    assert!(relaunched != shard && alive(relaunched));
    conn.output_until(b"ready ");
    assert_eq!(model_of(&daemon, &id), "dedicated");
    conn.input("again\r");
    conn.output_until(b"echo:again");
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], relaunched);
}

#[test]
fn a_session_relaunched_after_a_reload_between_shard_models_moves_to_a_new_shard() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, shard) = daemon.create(&[], json!({}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    // Busy, so the reload leaves it where it is for the host to be killed under it.
    conn.input("working\r");
    daemon.reload("worker", 5, None);
    // The shared spare of the old model is not where a session of the new one goes.
    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    let relaunched = grant_of(&mut conn, &id);
    assert!(relaunched != shard && alive(relaunched));
    conn.output_until(b"ready ");
    assert_eq!(model_of(&daemon, &id), "worker");
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], relaunched);
}

#[test]
fn light_reload_applies_what_a_fresh_launch_would_start_and_reports_it() {
    let daemon = Daemon::start_with("worker", &[("LIGHT_SESSIONS_PER_HOST", "2")]);
    let (_conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    // `light` here has no config and no environment: what it would start is shared hosts, 10 to a host.
    assert_eq!(
        daemon.light_text(&["reload"]),
        "lightd: host.model worker → shared (applies to new sessions; 1 running session on worker hosts moves when idle)\n\
         lightd: host.sessionsPerShard 2 → 10 (applies to new hosts)\n"
    );
    assert_eq!(daemon.light_text(&["reload"]), "lightd: settings unchanged\n");
    assert_eq!(model_of(&daemon, &id), "worker");
}

/// lightd's stderr as it is written, for checking its log lines.
struct Log {
    stderr: std::process::ChildStderr,
    buffer: Vec<u8>,
}

impl Log {
    fn new(daemon: &mut Daemon) -> Self {
        let stderr = daemon.child.as_mut().unwrap().stderr.take().unwrap();
        unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
        Self {
            stderr,
            buffer: Vec::new(),
        }
    }

    fn text(&mut self) -> String {
        let _ = self.stderr.read_to_end(&mut self.buffer);
        String::from_utf8_lossy(&self.buffer).into_owned()
    }

    fn wait_for(&mut self, needle: &str) -> String {
        let deadline = Instant::now() + WAIT;
        while Instant::now() < deadline {
            let text = self.text();
            if text.contains(needle) {
                return text;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("lightd's log never said {needle:?}:\n{}", self.text());
    }
}

/// Every ended session gets one lightd.log line naming its number, Light ID, cwd and why it ended.
fn ended_session_is_logged(model: &str) {
    let mut daemon = Daemon::start(model);
    let mut log = Log::new(&mut daemon);
    let (conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    let number = daemon.list()[0]["number"].as_u64().unwrap();
    drop(conn);
    let text = log.wait_for("ended: client disconnected");
    let cwd = daemon.dir.canonicalize().unwrap();
    let line = text
        .lines()
        .find(|line| line.contains(&id) && line.contains("ended:"))
        .unwrap_or_else(|| panic!("no ended line for {id} in:\n{text}"));
    assert!(line.starts_with(&format!("lightd: session {number} ({id}, ")), "{line}");
    assert!(line.contains(&cwd.display().to_string()), "{line}");
    assert!(line.ends_with("ended: client disconnected"), "{line}");
}

/// `/quit`, Ctrl+D and the like end with status 0 that lightd did not ask for.
fn pi_quit_is_logged(model: &str) {
    let mut daemon = Daemon::start(model);
    let mut log = Log::new(&mut daemon);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    conn.input("exit 0\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    let text = log.wait_for("ended: Pi quit");
    assert!(text.contains(&id), "{text}");
}

/// `light kill` ends the session through Pi, and lightd.log says so.
fn light_kill_is_logged(model: &str) {
    let mut daemon = Daemon::start(model);
    let mut log = Log::new(&mut daemon);
    let (_conn, id, _) = daemon.create(&[], json!({}), 80, 24);
    assert_eq!(daemon.light(&["kill", &id])["forced"], false);
    let text = log.wait_for("ended: light kill");
    let line = text
        .lines()
        .find(|line| line.contains(&id) && line.contains("ended:"))
        .unwrap();
    assert!(line.ends_with("ended: light kill"), "{line}");
}

/// A session that ignores the quit is forced after the quit deadline, and the line says so.
fn a_forced_kill_is_logged(model: &str) {
    let mut daemon = Daemon::start(model);
    let mut log = Log::new(&mut daemon);
    let (mut conn, id, _) = daemon.create(&[], json!({"STUB_IGNORE_QUIT":"1"}), 80, 24);
    assert_eq!(daemon.light(&["kill", &id])["forced"], true);
    assert_eq!(conn.next_control()["op"], "exit");
    let text = log.wait_for("ended: light kill; forced after 5 s");
    assert!(text.contains(&id), "{text}");
}

/// The reason the host gives for its exit (Pi's terminal-lost path, a crash) is part of the line.
fn a_hosts_reason_for_ending_is_logged(model: &str) {
    let mut daemon = Daemon::start(model);
    let mut log = Log::new(&mut daemon);
    let (mut conn, id, _) = daemon.create(&[], json!({"STUB_END_REASON":"terminal lost (EPIPE)"}), 80, 24);
    conn.input("exit 129\r");
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":129}));
    let text = log.wait_for("ended: terminal lost (EPIPE)");
    let line = text
        .lines()
        .find(|line| line.contains(&id) && line.contains("ended:"))
        .unwrap();
    assert!(line.ends_with("ended: terminal lost (EPIPE)"), "{line}");
}

/// A session moved to its own process is logged as moved, not as ended, and ends only when it later exits.
#[test]
fn moving_a_session_is_logged_as_moved_not_ended() {
    let mut daemon = Daemon::start("shared");
    let mut log = Log::new(&mut daemon);
    let (mut conn, id, _) = daemon.create(&[], json!({}), 90, 30);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("move testing\r");
    grant_of(&mut conn, &id);
    conn.output_until(br#"argv=["#);
    let text = log.wait_for("moved: light moved this session to its own process: testing");
    assert!(text.contains(&id), "{text}");
    assert!(!text.contains("ended:"), "{text}");
    conn.input("exit 4\r");
    let text = log.wait_for("ended: exited with status 4");
    assert_eq!(text.matches("ended:").count(), 1, "{text}");
}

/// A shard crash is logged for each session it takes down; one that reopens says it restarted.
#[test]
fn a_shard_crash_is_logged_for_each_session() {
    let mut daemon = Daemon::start("shared");
    let mut log = Log::new(&mut daemon);
    let (mut conn, id, shard) = daemon.create(&[], json!({}), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    grant_of(&mut conn, &id);
    conn.output_until(b"ready ");
    let text = log.wait_for("restarted: its host exited with status 137");
    assert!(text.contains(&id), "{text}");
}

/// An extension that sets its status every second makes Pi redraw. `ticker` is what it sets (see the fixture) and
/// `tui` Pi's renderer, inline (`regular`) or `fullscreen`, which write different bytes. Text that is the same each
/// tick leaves a napped pane asleep; text that changes wakes it each time, so it must only nap once it has been quiet.
fn real_pi_with_a_status_ticker_naps(model: &str, variable: &str, script: &str, ticker: &str, tui: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let host = root.join(script);
    let env = [
        (variable, host.to_str().unwrap()),
        ("LIGHT_NAP_IDLE_MS", "4000"),
        ("LIGHT_TICKER", ticker),
    ];
    let daemon = Daemon::start_with(model, &env);
    let fixture = root.join("tests/fixtures/status-ticker-extension.mjs");
    let (_dir, _conn, id, _) = real_pi_with(&daemon, &["--extension", fixture.to_str().unwrap(), "--tui-mode", tui]);
    until("the nap despite the status ticks", || {
        renderer(&daemon, &id) == "napped"
    });
    if ticker == "constant" {
        std::thread::sleep(Duration::from_secs(3));
        assert_eq!(
            renderer(&daemon, &id),
            "napped",
            "ticks that show nothing do not wake it"
        );
    }
}

/// A real turn that streams output, then quiet, then a status ticking: the session naps once the quiet period passes.
fn real_pi_naps_after_a_turn_with_a_status_ticker(model: &str, variable: &str, script: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let host = root.join(script);
    let env = [
        (variable, host.to_str().unwrap()),
        ("LIGHT_NAP_IDLE_MS", "4000"),
        ("LIGHT_TICKER", "changing"),
    ];
    let daemon = Daemon::start_with(model, &env);
    let fixture = root.join("tests/fixtures/status-ticker-extension.mjs");
    let (dir, mut conn, id, _) = real_pi_with(&daemon, &["--extension", fixture.to_str().unwrap()]);
    conn.input("fixture fast N1");
    std::thread::sleep(Duration::from_millis(100));
    conn.input("\r");
    let events = dir.join("control/events.jsonl");
    until("fixture reply", || {
        fs::read_to_string(&events).is_ok_and(|text| text.contains(r#""completed","marker":"N1""#))
    });
    until("the nap after the turn", || renderer(&daemon, &id) == "napped");
}

/// A session that is mid-turn or running a tool never naps, however quiet its terminal is or whatever its extension
/// redraws: `prompt` parks the reply (`park`, text streamed then held) or a tool that writes nothing (`quiet`), the
/// session stays awake for several quiet periods, and naps once the turn is released.
fn real_pi_never_naps_mid_turn(model: &str, variable: &str, script: &str, prompt: &str, marker: &str, event: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let host = root.join(script);
    let env = [
        (variable, host.to_str().unwrap()),
        ("LIGHT_NAP_IDLE_MS", "1500"),
        ("LIGHT_TICKER", "changing"),
    ];
    let mut daemon = Daemon::start_with(model, &env);
    let mut stderr = daemon.child.as_mut().unwrap().stderr.take().unwrap();
    unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let mut log = Vec::new();
    let fixture = root.join("tests/fixtures/status-ticker-extension.mjs");
    let (dir, mut conn, id, _) = real_pi_with(&daemon, &["--extension", fixture.to_str().unwrap()]);
    conn.input(prompt);
    std::thread::sleep(Duration::from_millis(100));
    conn.input("\r");
    let events = dir.join("control/events.jsonl");
    until("the turn is held", || {
        fs::read_to_string(&events).is_ok_and(|text| text.contains(event))
    });
    // Whatever lightd asked while the session sat idle before the prompt is not the question.
    let _ = stderr.read_to_end(&mut log);
    let before = String::from_utf8_lossy(&log).matches("asks its host to nap").count();
    // Five quiet periods with the turn held: the ticker redraws, nothing else moves.
    std::thread::sleep(Duration::from_millis(7500));
    assert_ne!(renderer(&daemon, &id), "napped", "a session mid-turn does not nap");
    // The host would refuse anyway; lightd must not have asked, because what it was told says the session is busy.
    let _ = stderr.read_to_end(&mut log);
    let asked = |log: &[u8]| String::from_utf8_lossy(log).matches("asks its host to nap").count();
    assert_eq!(
        asked(&log),
        before,
        "lightd asked for a nap mid-turn:\n{}",
        String::from_utf8_lossy(&log)
    );
    fs::write(dir.join("control").join(format!("release-{marker}")), "").unwrap();
    until("the nap after the turn ends", || renderer(&daemon, &id) == "napped");
    // The log does say when lightd asks, so its silence above means something.
    let _ = stderr.read_to_end(&mut log);
    assert!(asked(&log) > before);
}

#[test]
fn real_worker_host_never_naps_mid_turn() {
    real_pi_never_naps_mid_turn(
        "worker",
        "LIGHT_WORKER_HOST",
        "host/worker-host.mjs",
        "fixture park P1",
        "P1",
        r#""parked","marker":"P1""#,
    );
}

#[test]
fn real_worker_host_never_naps_while_a_tool_writes_nothing() {
    real_pi_never_naps_mid_turn(
        "worker",
        "LIGHT_WORKER_HOST",
        "host/worker-host.mjs",
        "fixture quiet Q1",
        "Q1",
        r#""tool-running","marker":"Q1""#,
    );
}

#[test]
fn real_shared_host_never_naps_mid_turn() {
    real_pi_never_naps_mid_turn(
        "shared",
        "LIGHT_SHARED_HOST",
        "host/shared-host.mjs",
        "fixture park P2",
        "P2",
        r#""parked","marker":"P2""#,
    );
}

#[test]
fn real_shared_host_never_naps_while_a_tool_writes_nothing() {
    real_pi_never_naps_mid_turn(
        "shared",
        "LIGHT_SHARED_HOST",
        "host/shared-host.mjs",
        "fixture quiet Q2",
        "Q2",
        r#""tool-running","marker":"Q2""#,
    );
}

#[test]
fn real_worker_host_naps_with_a_constant_status_ticker_in_regular_mode() {
    real_pi_with_a_status_ticker_naps(
        "worker",
        "LIGHT_WORKER_HOST",
        "host/worker-host.mjs",
        "constant",
        "regular",
    );
}

#[test]
fn real_worker_host_naps_with_a_constant_status_ticker_in_fullscreen_mode() {
    real_pi_with_a_status_ticker_naps(
        "worker",
        "LIGHT_WORKER_HOST",
        "host/worker-host.mjs",
        "constant",
        "fullscreen",
    );
}

#[test]
fn real_worker_host_naps_with_a_changing_status_ticker_in_regular_mode() {
    real_pi_with_a_status_ticker_naps(
        "worker",
        "LIGHT_WORKER_HOST",
        "host/worker-host.mjs",
        "changing",
        "regular",
    );
}

#[test]
fn real_worker_host_naps_with_a_changing_status_ticker_in_fullscreen_mode() {
    real_pi_with_a_status_ticker_naps(
        "worker",
        "LIGHT_WORKER_HOST",
        "host/worker-host.mjs",
        "changing",
        "fullscreen",
    );
}

#[test]
fn real_worker_host_naps_after_a_turn_with_a_status_ticker() {
    real_pi_naps_after_a_turn_with_a_status_ticker("worker", "LIGHT_WORKER_HOST", "host/worker-host.mjs");
}

#[test]
fn real_shared_host_naps_with_a_constant_status_ticker_in_regular_mode() {
    real_pi_with_a_status_ticker_naps(
        "shared",
        "LIGHT_SHARED_HOST",
        "host/shared-host.mjs",
        "constant",
        "regular",
    );
}

#[test]
fn real_shared_host_naps_with_a_constant_status_ticker_in_fullscreen_mode() {
    real_pi_with_a_status_ticker_naps(
        "shared",
        "LIGHT_SHARED_HOST",
        "host/shared-host.mjs",
        "constant",
        "fullscreen",
    );
}

#[test]
fn real_shared_host_naps_with_a_changing_status_ticker_in_regular_mode() {
    real_pi_with_a_status_ticker_naps(
        "shared",
        "LIGHT_SHARED_HOST",
        "host/shared-host.mjs",
        "changing",
        "regular",
    );
}

#[test]
fn real_shared_host_naps_with_a_changing_status_ticker_in_fullscreen_mode() {
    real_pi_with_a_status_ticker_naps(
        "shared",
        "LIGHT_SHARED_HOST",
        "host/shared-host.mjs",
        "changing",
        "fullscreen",
    );
}

#[test]
fn real_shared_host_naps_after_a_turn_with_a_status_ticker() {
    real_pi_naps_after_a_turn_with_a_status_ticker("shared", "LIGHT_SHARED_HOST", "host/shared-host.mjs");
}

/// The session file the stubs keep in `daemon.dir` (the directory the test points Pi's sessions at).
fn transcript_in(daemon: &Daemon) -> PathBuf {
    let dir = daemon.dir.canonicalize().unwrap();
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect();
    assert_eq!(files.len(), 1, "{files:?}");
    files.remove(0)
}

fn sessions_env(daemon: &Daemon) -> Value {
    json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap()})
}

/// A session of another host model moves to the configured one at its next idle point, with its history and
/// its terminal; it says so, and `ls` shows the new model.
fn reload_moves_an_idle_session_to_the_new_model(from: &str, to: &str) {
    let mut daemon = Daemon::start(from);
    let (mut conn, id, old_host) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let reply = daemon.reload(to, 5, None);
    assert_eq!(reply["moving"], json!({ from: 1 }), "{reply}");

    let new_host = grant_of(&mut conn, &id);
    assert_ne!(new_host, old_host);
    let output = String::from_utf8_lossy(&conn.output_until(br#"history ["remember"]"#)).into_owned();
    assert!(output.contains("notice moved to a new host"), "{output}");
    assert_eq!(model_of(&daemon, &id), to);
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], new_host);
    conn.input("again\r");
    conn.output_until(b"echo:again");
    if from != "shared" {
        until("old host stopped", || !alive(old_host));
    }
    // It moved once: no further grant arrives for an idle session.
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], new_host);
}

#[test]
fn reload_moves_an_idle_session_shared_to_worker() {
    reload_moves_an_idle_session_to_the_new_model("shared", "worker");
}

#[test]
fn reload_moves_an_idle_session_shared_to_dedicated() {
    reload_moves_an_idle_session_to_the_new_model("shared", "dedicated");
}

#[test]
fn reload_moves_an_idle_session_worker_to_shared() {
    reload_moves_an_idle_session_to_the_new_model("worker", "shared");
}

#[test]
fn reload_moves_an_idle_session_dedicated_to_shared() {
    reload_moves_an_idle_session_to_the_new_model("dedicated", "shared");
}

/// A session in a turn stays put until the turn ends, and then moves.
#[test]
fn a_session_in_a_turn_moves_only_when_the_turn_ends() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, host) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("working\r");
    daemon.reload("dedicated", 5, None);
    std::thread::sleep(Duration::from_millis(2500));
    let row = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(
        (&row["model"], &row["hostPid"]),
        (&json!("shared"), &json!(host)),
        "{row}"
    );

    conn.input("done\r");
    let new_host = grant_of(&mut conn, &id);
    assert_ne!(new_host, host);
    conn.output_until(br#"history ["remember"]"#);
    assert_eq!(model_of(&daemon, &id), "dedicated");
}

/// A reload that changes no model moves nothing.
#[test]
fn a_reload_that_changes_no_model_moves_nothing() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, host) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let reply = daemon.reload("shared", 7, None);
    assert_eq!(reply["moving"], json!({}), "{reply}");
    std::thread::sleep(Duration::from_millis(2500));
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], host);
    conn.input("still\r");
    conn.output_until(b"echo:still");
}

/// A session that ends before it is idle is not reopened.
#[test]
fn a_session_killed_while_waiting_to_move_is_not_reopened() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("working\r");
    daemon.reload("dedicated", 5, None);
    assert_eq!(daemon.light(&["kill", &id])["op"], "ok");
    assert_eq!(conn.next_control()["op"], "exit");
    conn.input("done\r");
    std::thread::sleep(Duration::from_millis(2500));
    assert!(find(&daemon.list(), &id).is_none());
    assert!(daemon.hosts().iter().all(|pid| alive(*pid)));
}

/// A host that cannot open the session leaves it where it was, history and all, and says so.
#[test]
fn a_move_whose_new_host_fails_restores_the_session_where_it_was() {
    let mut daemon = Daemon::start("dedicated");
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let file = transcript_in(&daemon);
    std::fs::write(format!("{}.fail", file.display()), "1").unwrap();
    daemon.reload("worker", 5, None);

    // One grant for the host that failed to open it, one for the place it came back to.
    grant_of(&mut conn, &id);
    grant_of(&mut conn, &id);
    let output = String::from_utf8_lossy(&conn.output_until(br#"history ["remember"]"#)).into_owned();
    assert!(output.contains("could not move this session"), "{output}");
    assert!(output.contains("reopened where it was"), "{output}");
    assert_eq!(model_of(&daemon, &id), "dedicated");
    conn.input("again\r");
    conn.output_until(b"echo:again");
}

/// If the old place cannot reopen it either, the session ends, with its file intact.
#[test]
fn a_move_that_cannot_be_undone_ends_the_session_and_keeps_its_file() {
    let mut daemon = Daemon::start("dedicated");
    let mut log = Log::new(&mut daemon);
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let file = transcript_in(&daemon);
    std::fs::write(format!("{}.fail", file.display()), "2").unwrap();
    daemon.reload("worker", 5, None);
    let text = log.wait_for("could not reopen it");
    assert!(text.contains("could not move this session"), "{text}");
    loop {
        if conn.next_control()["op"] == "exit" {
            break;
        }
    }
    until("session gone", || find(&daemon.list(), &id).is_none());
    assert!(std::fs::read_to_string(&file).unwrap().contains("remember"));
}

/// Typing, resizing and focus changes while the host quits for a move keep the pane open, and what was typed
/// reaches the session on its new host.
#[test]
fn a_pane_stays_usable_while_its_session_is_moving() {
    let mut daemon = Daemon::start("shared");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_QUIT_DELAY_MS": "2500"});
    let (mut conn, id, old_host) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    // The host has answered the idle question and is quitting, slowly.
    std::thread::sleep(Duration::from_millis(1200));
    conn.input("typed-while-moving\r");
    conn.send(json!({"op":"resize", "epoch":conn.epoch, "cols":100, "rows":30}));
    focus(&mut conn, true);
    assert_ne!(grant_of(&mut conn, &id), old_host);
    conn.output_until(br#"history ["remember"]"#);
    conn.output_until(b"echo:typed-while-moving");
    assert_eq!(find(&daemon.list(), &id).unwrap()["model"], "dedicated");
}

/// The host's exit says how to reopen the session, so an answer that is lost, or too big to read, does not end it.
#[test]
fn a_move_survives_a_commit_answer_that_is_lost_or_too_big() {
    for (name, env) in [("big", "STUB_BIG_RESUME"), ("lost", "STUB_LOSE_ANSWER")] {
        let mut daemon = Daemon::start("shared");
        let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), env: "1"});
        let (mut conn, id, old_host) = daemon.create(&[], env, 80, 24);
        conn.input("remember\r");
        conn.output_until(b"echo:remember");
        daemon.reload("dedicated", 5, None);
        assert_ne!(grant_of(&mut conn, &id), old_host, "{name}");
        conn.output_until(br#"history ["remember"]"#);
        conn.input("again\r");
        conn.output_until(b"echo:again");
        assert_eq!(model_of(&daemon, &id), "dedicated", "{name}");
    }
}

/// A reload back while the old host is shutting down after a commit whose answer never came does not end the session:
/// the host may already have quit, so the move is held as uncertain and finishes on the host's exit.
#[test]
fn a_reload_back_during_a_lost_commit_answer_does_not_end_the_session() {
    for gone in [false, true] {
        let mut daemon = Daemon::start("shared");
        // The answer is lost for longer than a request waits, so the move is uncertain, and a re-ask of the host may be
        // told the session is gone (which is no answer to "did you quit it for me").
        let mut env =
            json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_LOSE_ANSWER": "3500"});
        if gone {
            env["STUB_LOSE_GONE"] = json!("1");
        }
        let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
        conn.input("remember\r");
        conn.output_until(b"echo:remember");
        daemon.reload("dedicated", 5, None);
        // Past the request timeout the move is uncertain; the user changes their mind meanwhile.
        std::thread::sleep(Duration::from_millis(2800));
        daemon.reload("shared", 5, None);
        // It is reopened (in a shared host), not ended.
        grant_of(&mut conn, &id);
        conn.output_until(br#"history ["remember"]"#);
        conn.input("again\r");
        conn.output_until(b"echo:again");
        assert_eq!(model_of(&daemon, &id), "shared", "gone={gone}");
    }
}

/// A host that quit for a move later than lightd's limit for waiting on its answer (so the move was given up and then
/// withdrawn) still does not end the session: the host says `relocated` only after a commit, so lightd reopens it.
#[test]
fn a_host_that_quits_for_a_move_after_it_was_given_up_still_reopens_the_session() {
    let mut daemon = Daemon::start("shared");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_LOSE_ANSWER": "9000", "STUB_LOSE_BUSY": "1"});
    let mut stderr = daemon.child.as_mut().unwrap().stderr.take().unwrap();
    unsafe { libc::fcntl(stderr.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) };
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    // Re-asks are refused, so the move is back to waiting, and the user's reload back withdraws it.
    std::thread::sleep(Duration::from_secs(5));
    daemon.reload("shared", 5, None);
    // (Re-asks are refused at once, so the withdrawal aborts the move well before the host exits.)
    grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
    conn.input("again\r");
    conn.output_until(b"echo:again");
    let mut log = Vec::new();
    let _ = stderr.read_to_end(&mut log);
    let log = String::from_utf8_lossy(&log).into_owned();
    assert!(log.contains("not relocated: host.model is shared again"), "{log}");
    assert!(
        log.contains("relocated: its host quit for a move that had been withdrawn"),
        "{log}"
    );
}

/// A refusal with a reason far over what lightd reads is a refusal, not a lost answer: the pane is not frozen.
#[test]
fn an_oversize_refusal_does_not_freeze_the_pane() {
    let mut daemon = Daemon::start("shared");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_BIG_BUSY": "1"});
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    std::thread::sleep(Duration::from_millis(2500));
    conn.input("again\r");
    conn.output_until(b"echo:again");
    assert_eq!(model_of(&daemon, &id), "shared");
}

/// A shard that dies while the idle question is out with it leaves no question asked: the session restarts elsewhere
/// and its move goes on from there, rather than waiting for an answer that cannot come.
#[test]
fn a_shard_dying_while_a_probe_is_out_does_not_strand_the_move() {
    let mut daemon = Daemon::start("shared");
    let env =
        json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_RELOCATE_DELAY_MS": "30000"});
    let (mut conn, id, shard) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    // The question is out (the stub holds its answer); the shard dies under it.
    std::thread::sleep(Duration::from_millis(1500));
    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    let restarted = grant_of(&mut conn, &id);
    assert_ne!(restarted, shard);
    conn.output_until(br#"history ["remember"]"#);
    conn.input("again\r");
    conn.output_until(b"echo:again");
    // Still wanted on the dedicated model: the move is asked again of the restarted host (whose answers are slow too,
    // so it stays where the restart put it), and the session is alive and typing, not stuck in a question.
    let row = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(row["hostPid"].as_u64(), Some(restarted), "{row}");
}

/// A kill while the new host is still opening the session ends it for good: nothing restores or reopens it again.
#[test]
fn a_kill_while_the_new_host_is_opening_ends_the_session() {
    let mut daemon = Daemon::start("dedicated");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_OPEN_DELAY_MS": "4000"});
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("worker", 5, None);
    // The new host is up but still opening when the kill comes.
    grant_of(&mut conn, &id);
    assert_eq!(daemon.light(&["kill", &id])["op"], "ok");
    assert_eq!(conn.next_control()["op"], "exit");
    std::thread::sleep(Duration::from_millis(1500));
    assert!(find(&daemon.list(), &id).is_none());
}

/// A napped session is woken for the question and moves like any other, history intact.
#[test]
fn a_napped_session_moves_when_idle() {
    let mut daemon = quick_nap("shared");
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    napped(&daemon, &id);
    daemon.reload("dedicated", 5, None);
    grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
    assert_eq!(model_of(&daemon, &id), "dedicated");
}

/// Another session cannot take the file of one that is moving: the claim is held through the move.
#[test]
fn a_session_file_stays_claimed_while_its_session_moves() {
    let mut daemon = Daemon::start("shared");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_QUIT_DELAY_MS": "2500"});
    let file = daemon.dir.join("held.jsonl");
    let (mut conn, id, _) = daemon.create(&["--session", file.to_str().unwrap()], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    std::thread::sleep(Duration::from_millis(1200));
    let (mut other, _, _) = daemon.create(&[], json!({}), 80, 24);
    other.input(&format!("claim {}\r", file.display()));
    other.output_until(b"verdict 1");
    grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
}

/// A host that cannot do `relocate` (older than lightd) is not asked again, and the session stays where it is.
#[test]
fn a_session_on_a_host_without_the_relocate_op_stays_put() {
    let mut daemon = Daemon::start("shared");
    let mut log = Log::new(&mut daemon);
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_NO_RELOCATE": "1"});
    let (mut conn, id, host) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("worker", 5, None);
    let text = log.wait_for("not relocated");
    assert!(text.contains("unknown op relocate"), "{text}");
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], host);
    conn.input("still\r");
    conn.output_until(b"echo:still");
}

/// A kill while the old host is quitting for a move ends the session and nothing reopens it.
#[test]
fn a_kill_while_the_old_host_quits_for_a_move_ends_the_session() {
    let mut daemon = Daemon::start("shared");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_QUIT_DELAY_MS": "2500"});
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    std::thread::sleep(Duration::from_millis(1200));
    assert_eq!(daemon.light(&["kill", &id])["op"], "ok");
    assert_eq!(conn.next_control()["op"], "exit");
    std::thread::sleep(Duration::from_millis(1500));
    assert!(find(&daemon.list(), &id).is_none());
}

/// A reload back to the model a session is on withdraws the move that waits for its turn to end.
#[test]
fn a_reload_back_withdraws_a_waiting_move() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, host) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("working\r");
    daemon.reload("dedicated", 5, None);
    daemon.reload("shared", 5, None);
    conn.input("done\r");
    std::thread::sleep(Duration::from_millis(2500));
    let row = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(
        (&row["model"], &row["hostPid"]),
        (&json!("shared"), &json!(host)),
        "{row}"
    );
}

/// A reload to another model while a session is reopening for the previous one is not lost: once the session is up, it
/// moves again, to the model the second reload set (#208).
#[test]
fn a_reload_while_a_session_reopens_moves_it_again_once_it_is_up() {
    let mut daemon = Daemon::start("shared");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_OPEN_DELAY_MS": "2000"});
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    daemon.reload("dedicated", 5, None);
    // Reopened on a dedicated host, which is not up for another 2 s when the second reload comes.
    grant_of(&mut conn, &id);
    let reply = daemon.reload("worker", 5, None);
    until("the move to worker", || model_of(&daemon, &id) == "worker");
    let moved = grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
    let row = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(
        (&row["model"], row["hostPid"].as_u64()),
        (&json!("worker"), Some(moved)),
        "{row}"
    );
    // `light reload` says it moves, not that it stays.
    assert_eq!(reply["moving"], json!({"dedicated": 1}), "{reply}");
}

/// A target that prints and then dies before it is up has not opened the session: it goes back where it was, a
/// shard (which still holds its other session).
#[test]
fn a_target_that_fails_after_printing_returns_the_session_to_its_shard() {
    let mut daemon = Daemon::start("shared");
    let (mut conn, id, shard) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let file = transcript_in(&daemon);
    std::fs::write(format!("{}.crash", file.display()), "").unwrap();
    daemon.reload("worker", 5, None);
    grant_of(&mut conn, &id);
    let restored = grant_of(&mut conn, &id);
    let output = String::from_utf8_lossy(&conn.output_until(br#"history ["remember"]"#)).into_owned();
    assert!(output.contains("reopened where it was"), "{output}");
    assert_eq!(restored, shard);
    assert_eq!(find(&daemon.list(), &id).unwrap()["model"], "shared");
    conn.input("again\r");
    conn.output_until(b"echo:again");
}

/// Several sessions move one after another, whatever their order, and each keeps its history.
#[test]
fn several_sessions_all_move_and_keep_their_history() {
    let mut daemon = Daemon::start("dedicated");
    let mut sessions = Vec::new();
    for n in 0..4 {
        let dir = daemon.dir.join(format!("s{n}"));
        std::fs::create_dir_all(&dir).unwrap();
        let env = json!({"PI_CODING_AGENT_SESSION_DIR": dir.canonicalize().unwrap()});
        let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
        conn.input(&format!("mark{n}\r"));
        conn.output_until(format!("echo:mark{n}").as_bytes());
        sessions.push((conn, id, n));
    }
    let reply = daemon.reload("worker", 5, None);
    assert_eq!(reply["moving"], json!({"dedicated": 4}), "{reply}");
    for (conn, id, n) in &mut sessions {
        grant_of(conn, id);
        conn.output_until(format!("history [\"mark{n}\"]").as_bytes());
        assert_eq!(model_of(&daemon, id), "worker");
    }
}

/// A seeded random mix of turns, typing, kills and reloads over three sessions against the real lightd: whatever
/// the order, no session is lost or duplicated, and each one that was not killed ends on the last model with
/// every line it was ever given.
#[test]
fn random_turns_kills_and_reloads_never_lose_or_duplicate_a_session() {
    for seed in [3u64, 11] {
        let mut state = seed;
        let mut next = move |n: u64| {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (state >> 33) % n
        };
        let mut daemon = Daemon::start("shared");
        let mut sessions = Vec::new();
        for n in 0..3 {
            let dir = daemon.dir.join(format!("r{n}"));
            std::fs::create_dir_all(&dir).unwrap();
            let env = json!({"PI_CODING_AGENT_SESSION_DIR": dir.canonicalize().unwrap()});
            let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
            conn.input("line0\r");
            conn.output_until(b"echo:line0");
            sessions.push((conn, id, 1u32, true));
        }
        let models = ["worker", "dedicated", "shared"];
        let mut model = "shared";
        for step in 0..6 {
            let pick = next(3) as usize;
            let (conn, id, lines, alive_) = &mut sessions[pick];
            if *alive_ {
                match next(4) {
                    0 => {
                        follow_grants(conn);
                        conn.input("working\r");
                    }
                    1 => {
                        follow_grants(conn);
                        conn.input("done\r");
                    }
                    2 if step > 3 => {
                        let _ = daemon.light(&["kill", id]);
                        *alive_ = false;
                    }
                    _ => {
                        follow_grants(conn);
                        conn.input(&format!("line{lines}\r"));
                        *lines += 1;
                    }
                }
            }
            let to = models[next(3) as usize];
            if to != model {
                daemon.reload(to, 5, None);
                model = to;
            }
            std::thread::sleep(Duration::from_millis(300 + next(500)));
        }
        // Every turn ends, so every relocation can finish.
        until("sessions settle", || {
            // A client follows a grant before it types, so each try ends a turn that a move had paused.
            for (conn, _, _, alive_) in &mut sessions {
                if *alive_ {
                    follow_grants(conn);
                    conn.input("done\r");
                }
            }
            let rows = daemon.list();
            sessions.iter().all(|(_, id, _, alive_)| {
                let row = find(&rows, id);
                if *alive_ {
                    row.is_some_and(|row| row["model"] == model)
                } else {
                    row.is_none()
                }
            })
        });
        let rows = daemon.list();
        let count = |id: &str| rows.iter().filter(|row| row["id"] == id).count();
        for (n, (conn, id, lines, alive_)) in sessions.iter_mut().enumerate() {
            assert_eq!(count(id), usize::from(*alive_), "seed {seed}: {id}");
            if *alive_ {
                conn.input("check\r");
                loop {
                    let frame = conn.next();
                    if frame["op"] == "grant" {
                        conn.epoch = frame["epoch"].as_u64().unwrap();
                        conn.input("check\r");
                    } else if frame["op"] == "output"
                        && String::from_utf8_lossy(&STANDARD.decode(frame["data"].as_str().unwrap()).unwrap())
                            .contains("echo:check")
                    {
                        break;
                    }
                }
            }
            // Its file holds every line it was given, once, in order, whatever moved it.
            let dir = daemon.dir.join(format!("r{n}"));
            let file = std::fs::read_dir(&dir)
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .find(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
                .unwrap();
            let text = std::fs::read_to_string(file).unwrap();
            let mut expected: Vec<String> = (0..*lines).map(|n| format!("line{n}")).collect();
            if !*alive_ {
                // A kill may land before its last lines do; what is there is still in order and once.
                expected.retain(|line| text.contains(&format!("{line}\n")));
            }
            let got: Vec<&str> = text.lines().filter(|line| line.starts_with("line")).collect();
            assert_eq!(got, expected, "seed {seed}: session {n} history");
        }
    }
}

/// Takes the new epoch of any grant that arrived since the client last read, as a real client does before it types:
/// input under an old epoch is dropped on purpose.
fn follow_grants(conn: &mut Conn) {
    conn.stream.set_read_timeout(Some(Duration::from_millis(20))).unwrap();
    while let Ok(Some(frame)) = wire::read_frame(&mut conn.stream) {
        if frame["op"] == "grant" {
            conn.epoch = frame["epoch"].as_u64().unwrap();
        }
    }
    conn.stream.set_read_timeout(None).unwrap();
}

/// A daemon whose sessions hibernate after a second and a half idle.
fn quick_hibernate(model: &str) -> Daemon {
    Daemon::start_with(model, &[("LIGHT_HIBERNATE_IDLE_MS", "1500")])
}

fn hibernated(daemon: &Daemon, id: &str) {
    until("the session to hibernate", || renderer(daemon, id) == "hibernated");
}

/// An idle session hibernates: its host ends, the pane is dimmed with the prompt, and `ls` says so with no host.
/// The first key resumes it without reaching Pi, with its history, and later keys do.
fn an_idle_session_hibernates_and_the_first_key_resumes_it(model: &str) {
    let daemon = quick_hibernate(model);
    let (mut conn, id, old_host) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    let output = String::from_utf8_lossy(&conn.output_until(b"press any key to resume")).into_owned();
    assert!(output.contains("\x1b[2m"), "{output:?}");
    hibernated(&daemon, &id);
    let entry = find(&daemon.list(), &id).unwrap().clone();
    assert_eq!(entry["activity"], "hibernated", "{entry}");
    assert!(entry["hostPid"].is_null(), "{entry}");
    if model == "dedicated" {
        until("old host stopped", || !alive(old_host));
    }
    // Focus reports and mouse motion don't resume it.
    focus(&mut conn, true);
    conn.input("\x1b[I\x1b[<35;10;5M");
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(renderer(&daemon, &id), "hibernated");

    conn.input("x");
    let new_host = grant_of(&mut conn, &id);
    if model != "shared" {
        assert_ne!(new_host, old_host);
    }
    let output = String::from_utf8_lossy(&conn.output_until(br#"history ["remember"]"#)).into_owned();
    assert!(output.contains("notice Resumed after"), "{output}");
    conn.input("again\r");
    let output = String::from_utf8_lossy(&conn.output_until(b"echo:again")).into_owned();
    assert!(!output.contains("echo:xagain"), "the waking key reached Pi: {output}");
    assert_eq!(find(&daemon.list(), &id).unwrap()["hostPid"], new_host);
}

/// A reload to another model while a hibernated session is waking is not lost: once Pi is up, the session moves to the
/// model the reload set.
#[test]
fn a_reload_while_a_hibernated_session_wakes_moves_it_once_it_is_up() {
    let mut daemon = quick_hibernate("dedicated");
    let env = json!({"PI_CODING_AGENT_SESSION_DIR": daemon.dir.canonicalize().unwrap(), "STUB_OPEN_DELAY_MS": "2000"});
    let (mut conn, id, _) = daemon.create(&[], env, 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    hibernated(&daemon, &id);
    conn.input("x");
    // Resumed on a dedicated host, which is not up for another 2 s when the reload comes.
    grant_of(&mut conn, &id);
    let reply = daemon.reload("worker", 5, None);
    until("the move to worker", || model_of(&daemon, &id) == "worker");
    grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
    // `light reload` says it moves, not that it stays.
    assert_eq!(reply["moving"], json!({"dedicated": 1}), "{reply}");
}

/// The unsent draft is saved when the session hibernates and comes back when it resumes.
#[test]
fn a_hibernated_sessions_draft_comes_back() {
    let daemon = quick_hibernate("dedicated");
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("draft half a thought\r");
    let output = String::from_utf8_lossy(&conn.output_until(b"press any key to resume")).into_owned();
    assert!(
        output.contains("saved half a thought"),
        "the last frame is shown: {output:?}"
    );
    hibernated(&daemon, &id);
    conn.input("\r");
    grant_of(&mut conn, &id);
    conn.output_until(b"draft half a thought");
    let runtime = daemon.dir.join(id.split('-').next().unwrap());
    let leftovers: Vec<_> = fs::read_dir(runtime)
        .unwrap()
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.ends_with(".hibernate") || name.ends_with(".draft")
        })
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

/// `light kill` ends a hibernated session at once.
fn kill_ends_a_hibernated_session(model: &str) {
    let daemon = quick_hibernate(model);
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    hibernated(&daemon, &id);
    assert_eq!(
        daemon.light(&["kill", &id]),
        json!({"op":"ok", "id":id, "forced":false, "code":0})
    );
    assert_eq!(conn.next_control(), json!({"op":"exit", "code":0}));
    assert!(find(&daemon.list(), &id).is_none());
}

/// A session in a turn doesn't hibernate until the turn ends.
#[test]
fn a_session_in_a_turn_does_not_hibernate() {
    let daemon = quick_hibernate("dedicated");
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.input("working\r");
    std::thread::sleep(Duration::from_millis(3500));
    assert_ne!(renderer(&daemon, &id), "hibernated");
    conn.input("done\r");
    hibernated(&daemon, &id);
}

/// `hibernate.enabled: false` (LIGHT_HIBERNATE_ENABLED) keeps every session running however long it is idle, and a
/// reload turns it on and off for running sessions.
#[test]
fn nothing_hibernates_with_hibernation_off() {
    let env = [("LIGHT_HIBERNATE_ENABLED", "false"), ("LIGHT_HIBERNATE_IDLE_MS", "300")];
    let daemon = Daemon::start_with("shared", &env);
    let (mut conn, id, _) = daemon.create(&[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    std::thread::sleep(Duration::from_millis(3000));
    assert_ne!(
        renderer(&daemon, &id),
        "hibernated",
        "ten idle periods and still running"
    );
    let reload = |enabled: bool| {
        daemon.request(
            json!({"op":"reload", "model":"shared", "sessionsPerHost":10, "workerHeapMb":null,
            "hibernate":{"enabled":enabled}}),
        )
    };
    let reply = reload(true);
    assert_eq!(reply["changed"], json!({"hibernate.enabled":[false, true]}), "{reply}");
    assert_eq!(reply["hibernate"], json!({"enabled":true}));
    hibernated(&daemon, &id);
    conn.input("q");
    grant_of(&mut conn, &id);
    conn.output_until(b"notice Resumed after");
    let reply = reload(false);
    assert_eq!(reply["changed"], json!({"hibernate.enabled":[true, false]}), "{reply}");
    std::thread::sleep(Duration::from_millis(3000));
    assert_ne!(
        renderer(&daemon, &id),
        "hibernated",
        "turned off again while it was due"
    );
}

#[test]
fn reload_rejects_a_bad_hibernate_setting() {
    let daemon = Daemon::start("shared");
    let reply = daemon.request(
        json!({"op":"reload", "model":"shared", "sessionsPerHost":10, "workerHeapMb":null,
        "hibernate":{"enabled":"no"}}),
    );
    assert_eq!(reply["op"], "error", "{reply}");
    assert!(
        reply.to_string().contains("hibernate.enabled must be true or false"),
        "{reply}"
    );
}

all_hosts!(
    an_idle_session_hibernates_and_the_first_key_resumes_it,
    kill_ends_a_hibernated_session,
);

/// A resume that fails leaves the session hibernated, saying why, and the next key tries again.
#[test]
fn a_resume_that_fails_says_why_and_a_key_tries_again() {
    let daemon = quick_hibernate("shared");
    let cwd = daemon.dir.join("project");
    fs::create_dir(&cwd).unwrap();
    let (mut conn, id, _) = daemon.create_in(&cwd, &[], sessions_env(&daemon), 80, 24);
    conn.input("remember\r");
    conn.output_until(b"echo:remember");
    conn.output_until(b"press any key to resume");
    hibernated(&daemon, &id);
    let moved = daemon.dir.join("project-moved");
    fs::rename(&cwd, &moved).unwrap();
    conn.input("x");
    conn.output_until(b"is gone. Press any key to try again");
    assert_eq!(renderer(&daemon, &id), "hibernated");
    fs::rename(&moved, &cwd).unwrap();
    conn.input("x");
    grant_of(&mut conn, &id);
    conn.output_until(br#"history ["remember"]"#);
}
