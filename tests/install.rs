// `lightd install PREFIX`: versioned host directories beside the releases a running lightd still uses.
use base64::{Engine, engine::general_purpose::STANDARD};
use light::wire;
use serde_json::{Value, json};
use std::fs;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, symlink};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(10);
static SEQUENCE: AtomicUsize = AtomicUsize::new(0);
const HOSTS: [(&str, &str); 3] = [
    ("light-host.mjs", "stub-host.mjs"),
    ("worker-host.mjs", "stub-shard.mjs"),
    ("shared-host.mjs", "stub-shared.mjs"),
];

fn node() -> PathBuf {
    if let Some(node) = std::env::var_os("LIGHT_NODE") {
        return node.into();
    }
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|dir| dir.join("node"))
        .find(|path| path.is_file())
        .expect("set LIGHT_NODE to a Node executable")
}

/// Execs the script just written at `path` once and kills it, so no forked child still holds its write descriptor
/// when install.sh execs it. On Linux, another test's forked child briefly inherits that descriptor, and exec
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

fn until(what: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !predicate() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// A scratch directory under /tmp, short enough for a socket path; removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new() -> Self {
        let dir = PathBuf::from(format!(
            "/tmp/li-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Self(fs::canonicalize(dir).unwrap())
    }

    /// An extracted release archive: this build's binaries, and host scripts that run the test stubs.
    fn archive(&self, release: &str) -> PathBuf {
        let root = self.0.join(format!("archive-{release}"));
        // Made once: macOS kills a signed binary that was rewritten in place.
        if root.exists() {
            return root;
        }
        let host = root.join("share/light").join(release).join("host");
        fs::create_dir_all(&host).unwrap();
        fs::create_dir_all(root.join("bin")).unwrap();
        // Copied by cp, not here: a test forking meanwhile would inherit our write descriptor, and on Linux exec'ing
        // the copy then fails with "Text file busy".
        let copied = Command::new("cp")
            .args([env!("CARGO_BIN_EXE_light"), env!("CARGO_BIN_EXE_lightd")])
            .arg(root.join("bin"))
            .status()
            .unwrap();
        assert!(copied.success());
        let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        for (script, stub) in HOSTS {
            fs::write(host.join(script), format!("await import({:?});\n", fixtures.join(stub))).unwrap();
        }
        root
    }

    fn prefix(&self) -> PathBuf {
        self.0.join("prefix")
    }

    /// Installs `release` into the prefix, returning lightd's exit status and stderr.
    fn install_with(&self, release: &str, daemon: &str) -> (bool, String) {
        let output = install_command(&self.archive(release), &self.prefix(), release, daemon)
            .output()
            .unwrap();
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    }

    fn install(&self, release: &str) {
        let (success, stderr) = self.install_with(release, &self.daemon_name());
        assert!(success, "lightd install {release}: {stderr}");
    }

    /// A name no other process uses, standing in for "lightd" when looking for a running legacy lightd.
    fn daemon_name(&self) -> String {
        format!("lightd-{}", self.0.file_name().unwrap().to_string_lossy())
    }

    /// The prefix's share/light, without the install lock.
    fn installed(&self) -> Vec<String> {
        let mut names: Vec<_> = fs::read_dir(self.prefix().join("share/light"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name != ".install.lock")
            .collect();
        names.sort();
        names
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn install_command(archive: &Path, prefix: &Path, release: &str, daemon: &str) -> Command {
    let mut command = Command::new(archive.join("bin/lightd"));
    command
        .args(["install".as_ref(), prefix.as_os_str()])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("LIGHT_RELEASE", release)
        .env("LIGHT_DAEMON_NAME", daemon);
    command
}

/// The installed lightd running as `release` with worker shards of one session each, using only its installed host.
struct Daemon {
    child: Child,
    socket: PathBuf,
}

impl Daemon {
    fn start(scratch: &Scratch, release: &str) -> Self {
        let run = scratch.0.join("run");
        let _ = fs::DirBuilder::new().mode(0o700).create(&run);
        let socket = run.join("s");
        let child = Command::new(scratch.prefix().join("bin/lightd"))
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("LIGHT_RELEASE", release)
            .env("LIGHT_SOCKET", &socket)
            .env("LIGHT_NODE", node())
            .env("LIGHT_HOST_MODEL", "worker")
            .env("LIGHT_SESSIONS_PER_HOST", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        until("lightd socket", || UnixStream::connect(&socket).is_ok());
        Self { child, socket }
    }

    /// Starts a stub session, returning its connection (which keeps it open), its shard's pid and its epoch.
    fn create(&self, cwd: &Path) -> (UnixStream, u64, u64) {
        let mut stream = UnixStream::connect(&self.socket).unwrap();
        stream.set_read_timeout(Some(WAIT)).unwrap();
        wire::write_frame(&mut stream, &json!({"op":"hello", "version":wire::VERSION})).unwrap();
        assert_eq!(next(&mut stream)["op"], "hello");
        let create = json!({"op":"create", "cwd":cwd, "env":{}, "argv":[], "cols":80, "rows":24});
        wire::write_frame(&mut stream, &create).unwrap();
        let grant = next(&mut stream);
        assert_eq!(grant["op"], "grant", "{grant}");
        output_until(&mut stream, "ready ");
        (
            stream,
            grant["hostPid"].as_u64().unwrap(),
            grant["epoch"].as_u64().unwrap(),
        )
    }

    /// lightd's shards and their command lines.
    fn shards(&self) -> Vec<(u64, String)> {
        let output = Command::new("/usr/bin/pgrep")
            .args(["-P", &self.child.id().to_string()])
            .output()
            .unwrap();
        String::from_utf8(output.stdout)
            .unwrap()
            .lines()
            .filter_map(|pid| {
                let pid = pid.parse().unwrap();
                Some((pid, command_line(pid)?))
            })
            .collect()
    }

    fn stop(mut self) {
        unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM) };
        self.child.wait().unwrap();
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn next(stream: &mut UnixStream) -> Value {
    wire::read_frame(stream).unwrap().expect("lightd closed the connection")
}

fn output_until(stream: &mut UnixStream, token: &str) {
    let mut output = Vec::new();
    while !String::from_utf8_lossy(&output).contains(token) {
        let frame = next(stream);
        assert_eq!(frame["op"], "output", "{frame}");
        output.extend(STANDARD.decode(frame["data"].as_str().unwrap()).unwrap());
    }
}

fn command_line(pid: u64) -> Option<String> {
    let output = Command::new("ps")
        .args(["-o", "command=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn inode(path: &Path) -> u64 {
    fs::metadata(path).unwrap().ino()
}

#[test]
fn installs_each_release_in_its_own_directory() {
    let scratch = Scratch::new();
    scratch.install("1.0");
    let prefix = scratch.prefix();
    assert_eq!(scratch.installed(), ["1.0"]);
    for (script, _) in HOSTS {
        assert!(prefix.join("share/light/1.0/host").join(script).is_file(), "{script}");
    }
    let mut bin: Vec<_> = fs::read_dir(prefix.join("bin"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    bin.sort();
    assert_eq!(bin, ["light", "lightd"]);
}

#[test]
fn an_upgrade_leaves_a_running_lightd_its_own_host_and_prunes_it_after_exit() {
    let scratch = Scratch::new();
    scratch.install("1.0");
    let daemon = Daemon::start(&scratch, "1.0");
    let (mut first, shard, epoch) = daemon.create(&scratch.0);
    scratch.install("2.0");
    assert_eq!(scratch.installed(), ["1.0", "2.0"], "the running release stays");

    // A new shard, and the one relaunched after a crash, still start from the old release's files.
    let old = scratch.prefix().join("share/light/1.0/host/worker-host.mjs");
    let (_second, _, _) = daemon.create(&scratch.0);
    let input = json!({"op":"input", "epoch":epoch, "data":STANDARD.encode("remember\r")});
    wire::write_frame(&mut first, &input).unwrap();
    output_until(&mut first, "echo:remember");
    unsafe { libc::kill(shard as libc::pid_t, libc::SIGKILL) };
    let relaunched = loop {
        let frame = next(&mut first);
        if frame["op"] == "grant" {
            break frame["hostPid"].as_u64().unwrap();
        }
    };
    assert_ne!(relaunched, shard);
    output_until(&mut first, r#"history ["remember"]"#);
    let shards = daemon.shards();
    assert!(shards.iter().any(|&(pid, _)| pid == relaunched), "{shards:?}");
    // Spare shards may run too; every one of them is the old release's.
    for (_, line) in shards {
        assert!(line.contains(old.to_str().unwrap()), "{line}");
    }

    daemon.stop();
    scratch.install("2.0");
    assert_eq!(scratch.installed(), ["2.0"], "pruned once no lightd runs it");
}

#[test]
fn a_same_release_reinstall_replaces_the_directory_only_when_unused() {
    let scratch = Scratch::new();
    let dir = scratch.prefix().join("share/light/1.0");
    scratch.install("1.0");
    fs::write(dir.join("stale"), "").unwrap();
    let before = inode(&dir);
    scratch.install("1.0");
    assert_ne!(inode(&dir), before, "an unused directory is replaced");
    assert!(!dir.join("stale").exists());

    let daemon = Daemon::start(&scratch, "1.0");
    let before = inode(&dir);
    scratch.install("1.0");
    assert_eq!(inode(&dir), before, "a running lightd's directory is kept");
    assert_eq!(scratch.installed(), ["1.0"]);
    daemon.stop();
}

#[test]
fn an_interrupted_installs_leftovers_are_cleaned_up() {
    let scratch = Scratch::new();
    scratch.install("1.0");
    let prefix = scratch.prefix();
    fs::create_dir_all(prefix.join("share/light/.staging/host")).unwrap();
    fs::create_dir_all(prefix.join("share/light/.replaced/host")).unwrap();
    fs::write(prefix.join("bin/.lightd.install"), "").unwrap();
    scratch.install("2.0");
    assert_eq!(scratch.installed(), ["2.0"]);
    assert!(prefix.join("share/light/2.0/host/worker-host.mjs").is_file());
    let (success, stderr) = scratch.install_with("2.0", &scratch.daemon_name());
    assert!(success, "{stderr}");
    assert!(!prefix.join("bin/.lightd.install").exists());
}

#[test]
fn concurrent_installs_take_turns() {
    let scratch = Scratch::new();
    let (one, two) = (scratch.archive("1.0"), scratch.archive("2.0"));
    let name = scratch.daemon_name();
    let children: Vec<_> = [(one, "1.0"), (two, "2.0")]
        .iter()
        .map(|(archive, release)| {
            install_command(archive, &scratch.prefix(), release, &name)
                .spawn()
                .unwrap()
        })
        .collect();
    for mut child in children {
        assert!(child.wait().unwrap().success());
    }
    let installed = scratch.installed();
    assert_eq!(
        installed.len(),
        1,
        "the later install prunes the earlier one: {installed:?}"
    );
    assert!(
        scratch
            .prefix()
            .join("share/light")
            .join(&installed[0])
            .join("host/worker-host.mjs")
            .is_file()
    );
}

/// A lightd of a release before versioned directories, played by bash under the daemon name.
enum Legacy {
    None,
    /// Run from another prefix's bin.
    Elsewhere,
    /// Run from this prefix's bin.
    Running,
    /// Run from this prefix's bin, as the installer's ancestor (`light` running the install).
    Installing,
    /// Run by name from PATH.
    ByName,
    /// Run from a bin since removed, which cannot be told from this prefix's.
    Removed,
}

/// Whether the flat share/light/host of releases before versioned directories survives an install beside `legacy`.
fn legacy(scratch: &Scratch, legacy: Legacy) -> bool {
    let flat = scratch.prefix().join("share/light/host");
    fs::create_dir_all(&flat).unwrap();
    fs::write(flat.join("light-host.mjs"), "").unwrap();
    let bin = match legacy {
        Legacy::Elsewhere | Legacy::ByName | Legacy::Removed => scratch.0.join("elsewhere/bin"),
        _ => scratch.prefix().join("bin"),
    };
    fs::create_dir_all(&bin).unwrap();
    let fake = bin.join(scratch.daemon_name());
    symlink("/bin/bash", &fake).unwrap();
    let archive = scratch.archive("1.0");
    let mut running = None;
    let succeeded = match legacy {
        Legacy::Installing => {
            let install = install_command(&archive, &scratch.prefix(), "1.0", &scratch.daemon_name());
            // A list, not one command, so bash runs the install as its child rather than exec'ing it.
            let script = format!("{:?} install {:?}; exit $?", install.get_program(), scratch.prefix());
            let mut command = Command::new(&fake);
            command.args(["-c", &script]).env_clear().env("PATH", "/usr/bin:/bin");
            command.envs(install.get_envs().filter_map(|(key, value)| Some((key, value?))));
            command.status().unwrap().success()
        }
        Legacy::None => scratch.install_with("1.0", &scratch.daemon_name()).0,
        _ => {
            // By name, argv[0] is the bare name that PATH resolved.
            let program = match legacy {
                Legacy::ByName => PathBuf::from(scratch.daemon_name()),
                _ => fake.clone(),
            };
            // A builtin, so killing bash leaves nothing behind; it waits on stdin until then.
            let child = Command::new(program)
                .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
                .args(["-c", "read -r _"])
                .stdin(Stdio::piped())
                .spawn();
            running = Some(child.unwrap());
            if let Legacy::Removed = legacy {
                fs::remove_dir_all(&bin).unwrap();
            }
            scratch.install_with("1.0", &scratch.daemon_name()).0
        }
    };
    if let Some(mut child) = running {
        let _ = child.kill();
        let _ = child.wait();
    }
    assert!(succeeded);
    assert!(scratch.prefix().join("share/light/1.0/host/light-host.mjs").is_file());
    flat.exists()
}

#[test]
fn an_upgrade_from_the_flat_layout_removes_it_once_no_lightd_of_the_prefix_runs() {
    assert!(!legacy(&Scratch::new(), Legacy::None), "no lightd: removed");
    assert!(
        !legacy(&Scratch::new(), Legacy::Elsewhere),
        "only another prefix's lightd: removed"
    );
    assert!(legacy(&Scratch::new(), Legacy::Running), "kept for a running lightd");
    assert!(
        legacy(&Scratch::new(), Legacy::Installing),
        "kept for a running lightd that runs the install"
    );
    assert!(
        legacy(&Scratch::new(), Legacy::ByName),
        "kept for a lightd run from PATH, maybe this prefix's"
    );
    assert!(
        legacy(&Scratch::new(), Legacy::Removed),
        "kept for a lightd whose bin cannot be resolved"
    );
}

#[test]
fn install_sh_of_a_flat_release_leaves_the_versioned_directories() {
    let scratch = Scratch::new();
    scratch.install("1.0");
    // A flat archive as releases before versioned host directories shipped it, served by a fake `gh`.
    let name = "light-0.9-flat";
    let flat = scratch.0.join("flat");
    let host = flat.join(name).join("share/light/host");
    fs::create_dir_all(&host).unwrap();
    fs::create_dir_all(flat.join(name).join("bin")).unwrap();
    fs::write(host.join("light-host.mjs"), "").unwrap();
    for binary in ["light", "lightd"] {
        fs::write(flat.join(name).join("bin").join(binary), "flat\n").unwrap();
    }
    let tar = |args: &[&str]| {
        assert!(
            Command::new("tar")
                .current_dir(&flat)
                .args(args)
                .status()
                .unwrap()
                .success()
        )
    };
    tar(&["-czf", &format!("{name}.tar.gz"), name]);
    let sum = Command::new("shasum")
        .current_dir(&flat)
        .args(["-a", "256", &format!("{name}.tar.gz")])
        .output()
        .unwrap();
    fs::write(flat.join(format!("{name}.tar.gz.sha256")), sum.stdout).unwrap();
    let bin = scratch.0.join("fake-bin");
    fs::create_dir_all(&bin).unwrap();
    fs::write(
        bin.join("gh"),
        format!("#!/bin/sh\ncp {0:?}/*.tar.gz {0:?}/*.sha256 .\n", flat),
    )
    .unwrap();
    fs::set_permissions(bin.join("gh"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    settle(&bin.join("gh"));

    let output = Command::new("sh")
        .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("scripts/install.sh"))
        .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
        .env("PREFIX", scratch.prefix())
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(scratch.installed(), ["1.0", "host"]);
    assert!(scratch.prefix().join("share/light/1.0/host/light-host.mjs").is_file());
    assert_eq!(
        fs::read_to_string(scratch.prefix().join("bin/lightd")).unwrap(),
        "flat\n"
    );
}
