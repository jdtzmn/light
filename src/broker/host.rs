use super::{private, pty::Size};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read, Write},
    os::unix::{fs::PermissionsExt, net::{SocketAddr, UnixStream}},
    path::{Path, PathBuf},
    process::Command,
    sync::mpsc::{self, Receiver},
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

pub(super) struct Host {
    node: PathBuf,
    script: PathBuf,
    storage: PathBuf,
}

impl Host {
    pub fn resolve(parent: &Path) -> io::Result<Self> {
        let node = match env::var_os("LIGHT_NODE") {
            Some(path) => checked_path(&PathBuf::from(path), true)?,
            None => env::var_os("PATH").iter().flat_map(env::split_paths)
                .find_map(|dir| checked_path(&dir.join("node"), true).ok())
                .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no daemon Node executable; set LIGHT_NODE to an absolute path"))?,
        };
        // The project host owns the pinned dependency; cwd and the client PATH do not select it.
        let script = checked_path(&env::var_os("LIGHT_PI_HOST").map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("host/light-host.mjs")), false)?;
        let storage = private::directory(&env::var_os("LIGHT_STORAGE_ROOT").map(PathBuf::from)
            .unwrap_or_else(|| parent.join("storage")))?;
        Ok(Self { node, script, storage })
    }

    pub fn command(&self, launch: Launch, control: &Path, id: &str) -> io::Result<Command> {
        if !launch.cwd.is_absolute() || !launch.size.valid()
            || launch.argv.iter().any(|arg| arg.contains('\0'))
            || launch.env.iter().any(|(key, value)| key.is_empty() || key.contains(['=', '\0']) || value.contains('\0')) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid launch cwd, argv, environment, or terminal size"));
        }
        SocketAddr::from_pathname(control)?;
        use std::os::unix::fs::DirBuilderExt;
        let storage = self.storage.join(id);
        fs::DirBuilder::new().mode(0o700).create(&storage)?;
        fs::set_permissions(&storage, fs::Permissions::from_mode(0o700))?;
        let mut command = Command::new(&self.node);
        command.arg(&self.script).args(launch.argv).current_dir(launch.cwd).env_clear()
            .envs(launch.env.into_iter().filter(|(key, _)| !matches!(key.as_str(), "OSC7577_TOKEN" | "NODE_OPTIONS" | "NODE_PATH")
                && !["LIGHT_", "LD_", "DYLD_"].iter().any(|prefix| key.starts_with(prefix))))
            .env("LIGHT_HOST_CONTROL", control)
            .env("LIGHT_STORAGE_ROOT", &storage)
            .env("LIGHT_SLOT_ID", id);
        Ok(command)
    }
}

fn checked_path(path: &Path, executable: bool) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "daemon launcher requires absolute paths"));
    }
    let path = path.canonicalize()?;
    let metadata = fs::metadata(&path)?;
    if !metadata.is_file() || (executable && metadata.permissions().mode() & 0o111 == 0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "invalid daemon launcher file"));
    }
    Ok(path)
}

#[derive(Clone, Deserialize)]
pub(super) struct Report {
    pub ok: bool,
    #[serde(default)]
    pub renderer: String,
    #[serde(default)]
    pub activity: String,
    pub reason: Option<String>,
}

pub(super) fn request(path: PathBuf, op: &'static str) -> io::Result<Receiver<io::Result<Report>>> {
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::Builder::new().name("light-host-control".into()).spawn(move || {
        let _ = sender.send(exchange(&path, op));
    })?;
    Ok(receiver)
}

fn exchange(path: &Path, op: &str) -> io::Result<Report> {
    const TIMEOUT: Duration = Duration::from_secs(2);
    const MAX_RESPONSE: usize = 4096;
    let mut stream = UnixStream::connect(path)?;
    if !private::own_peer(&stream) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, "invalid host socket peer"));
    }
    stream.set_write_timeout(Some(TIMEOUT))?;
    writeln!(stream, "{}", json!({"op": op}))?;
    let deadline = Instant::now() + TIMEOUT;
    let mut response = Vec::new();
    let mut bytes = [0; 1024];
    loop {
        let timeout = deadline.saturating_duration_since(Instant::now());
        if timeout.is_zero() {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "host control timed out"));
        }
        stream.set_read_timeout(Some(timeout))?;
        let count = stream.read(&mut bytes)?;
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
