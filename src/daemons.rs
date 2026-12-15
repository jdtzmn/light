//! The lightds of several Light releases side by side. Each listens on its own socket in one private directory,
//! numbers its sessions from a counter they share there, and serves any release's `light` after an admin hello.

use crate::install::{flock, same, try_flock};
use crate::wire;
use serde_json::{Value, json};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek};
use std::os::unix::fs::{DirBuilderExt, FileExt, FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// What a lightd serves after an admin hello (`{"op":"hello","version":N,"admin":true}`), whatever version N is.
/// Frozen across releases: later ones may add ops and fields, never change these. Its hello reply carries `release`.
pub const ADMIN_OPS: [&str; 4] = ["list", "status", "kill", "owner"];
/// How long a `light` waits on a lightd's connection before giving up on it.
pub const TIMEOUT: Duration = Duration::from_secs(5);
/// How long a starting lightd waits on each other lightd's sessions. One starting beside it answers only once its
/// own wait is over, so one slower than this counts as running.
const STARTING: Duration = Duration::from_millis(300);
/// How long a lightd waits on the others to name the session that has a session file open: well inside the host's
/// wait for its claim (CLAIM_TIMEOUT in host/session-claim.mjs), however many of them hang. A claim none answers is
/// refused while the file stays held.
const OWNER_BUDGET: Duration = Duration::from_secs(3);

/// lightd's log, beside its socket.
pub fn log(socket: &Path) -> PathBuf {
    socket.with_file_name(format!("lightd-{}.log", crate::release()))
}

/// The other sockets in `own`'s directory, each another release's lightd unless it is gone.
pub fn siblings(own: &Path) -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = fs::read_dir(own.parent().expect("validated socket path"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path != own && path.extension().is_some_and(|extension| extension == "sock"))
        .collect();
    found.sort();
    found
}

/// Connects to the lightd at `path`, which must run as this user behind a private directory. No lightd there is
/// NotFound, whether the socket is missing or stale.
pub fn connect(path: &Path, timeout: Duration) -> io::Result<UnixStream> {
    let not_running = |error: io::Error| match error.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused => {
            io::Error::new(io::ErrorKind::NotFound, "lightd is not running")
        }
        _ => error,
    };
    let private =
        |metadata: &fs::Metadata| metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o077 == 0;
    let directory = fs::symlink_metadata(path.parent().expect("validated socket path")).map_err(not_running)?;
    let node = fs::symlink_metadata(path).map_err(not_running)?;
    if !directory.is_dir() || !private(&directory) || !node.file_type().is_socket() || !private(&node) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "light requires a same-user socket in a private directory",
        ));
    }
    let stream = UnixStream::connect(path).map_err(not_running)?;
    if !crate::broker::own_peer(&stream) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "light broker is not running as the current user",
        ));
    }
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    Ok(stream)
}

/// Sends one request and reads its reply.
pub fn ask(stream: &mut UnixStream, request: &Value) -> io::Result<Value> {
    wire::write_frame(stream, request)?;
    wire::read_frame(stream)?.ok_or_else(|| io::Error::new(io::ErrorKind::ConnectionAborted, "broker disconnected"))
}

/// Says the admin hello, or else this release's, to the lightd at `path`, returning the connection and the lightd's
/// release, which those from before releases had sockets of their own do not name.
pub fn hello(path: &Path, admin: bool, timeout: Duration) -> io::Result<(UnixStream, Option<String>)> {
    let mut stream = connect(path, timeout)?;
    let hello = ask(
        &mut stream,
        &json!({"op":"hello", "version":wire::VERSION, "admin":admin}),
    )?;
    if hello["op"] != "hello" {
        return Err(io::Error::other(format!(
            "lightd at {} is from a Light release that does not answer this light",
            path.display()
        )));
    }
    Ok((stream, hello["release"].as_str().map(String::from)))
}

/// The sessions of the lightd at `path`, each named by an ID, and its release.
pub fn list(path: &Path, timeout: Duration) -> io::Result<(Option<String>, Vec<Value>)> {
    let (mut stream, release) = hello(path, true, timeout)?;
    let reply = ask(&mut stream, &json!({"op":"list"}))?;
    if reply["op"] == "error" {
        return Err(io::Error::other(format!("broker error: {}", reply["message"])));
    }
    let sessions = reply["sessions"]
        .as_array()
        .filter(|sessions| {
            sessions
                .iter()
                .all(|session| session["id"].as_str().is_some_and(|id| !id.is_empty()))
        })
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "invalid sessions in list response"))?;
    Ok((release, sessions.clone()))
}

/// The session-number counter the lightds in `dir` share, locked until dropped.
struct Counter(File);

impl Counter {
    fn open(dir: &Path) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(dir.join("numbers"))?;
        flock(&file, libc::LOCK_EX)?;
        Ok(Self(file))
    }

    fn read(&mut self) -> io::Result<u64> {
        let mut text = String::new();
        self.0.rewind()?;
        self.0.read_to_string(&mut text)?;
        Ok(text.trim().parse().unwrap_or(0))
    }

    /// Overwrites the number in place, never truncating, so a lightd killed mid-write cannot leave the file empty.
    fn write(&mut self, number: u64) -> io::Result<()> {
        self.0.write_all_at(format!("{number:020}\n").as_bytes(), 0)
    }
}

/// Takes the next session number in `dir`.
pub fn number(dir: &Path) -> io::Result<u64> {
    let mut counter = Counter::open(dir)?;
    let number = counter.read()? + 1;
    counter.write(number)?;
    Ok(number)
}

/// The highest session number taken in `dir`.
pub fn numbered(dir: &Path) -> io::Result<u64> {
    Counter::open(dir)?.read()
}

/// Starts the numbers over when no other lightd runs beside the one at `own`, which has bound its socket, so a
/// lightd starting later counts on. Otherwise numbering goes on past every running session, including those of a
/// lightd from before the shared counter.
pub fn renumber(own: &Path) -> io::Result<()> {
    let (mut running, mut highest) = (false, 0);
    for path in siblings(own) {
        match list(&path, STARTING) {
            Ok((_, sessions)) => {
                running = true;
                highest = sessions
                    .iter()
                    .filter_map(|session| session["number"].as_u64())
                    .fold(highest, u64::max);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            // It may be a lightd, so numbering carries on.
            Err(_) => running = true,
        }
    }
    let mut counter = Counter::open(own.parent().expect("validated socket path"))?;
    let start = if running { counter.read()?.max(highest) } else { 0 };
    counter.write(start)
}

/// A session file one of this user's lightds has open. While it is held, the claim file named for it (see `claim`)
/// stays locked, and the lightds beside this one refuse their sessions the session file.
pub struct Held {
    pub file: PathBuf,
    lock: Option<(File, PathBuf)>,
}

impl Drop for Held {
    /// Removed while still locked, so whoever locks the path next has the one file there (`hold` checks).
    fn drop(&mut self) {
        if let Some((_, path)) = &self.lock {
            let _ = fs::remove_file(path);
        }
    }
}

/// Where a session file is, however it was spelled: resolved, or else its nearest existing ancestor resolved with the
/// rest appended, as Pi may not have made its directories yet. Frozen across releases with `claim`, which names claim
/// files by it.
pub fn canonical(file: &Path) -> PathBuf {
    let mut missing = Vec::new();
    for ancestor in file.ancestors() {
        if let Ok(mut resolved) = ancestor.canonicalize() {
            // Nothing is a link from here on (the resolved part has none, the rest does not exist), so a `..` is
            // the name before it, undone.
            for name in missing.into_iter().rev() {
                if name == ".." {
                    resolved.pop();
                } else {
                    resolved.push(name);
                }
            }
            return resolved;
        }
        match ancestor.components().next_back() {
            Some(Component::Normal(name)) => missing.push(name),
            Some(Component::ParentDir) => missing.push(OsStr::new("..")),
            _ => {}
        }
    }
    file.to_owned()
}

/// The claim file for `file`, a canonical path, in `<socket directory>/claims`: the FNV-1a 128-bit hash of its
/// bytes, in hex. Frozen across releases, as the claims of every release's lightd must meet there.
pub fn claim(own: &Path, file: &Path) -> PathBuf {
    let mut hash: u128 = 0x6c62272e07bb014262b821756295c58d;
    for &byte in file.as_os_str().as_encoded_bytes() {
        hash ^= u128::from(byte);
        hash = hash.wrapping_mul(0x0000000001000000000000000000013B);
    }
    own.with_file_name("claims").join(format!("{hash:032x}"))
}

/// Holds the session file `file` (a canonical path) for the lightd at `own`, or None while another lightd holds
/// it. A claim file that cannot be locked leaves the file held by this lightd alone, as before lightds shared them.
pub fn hold(own: &Path, file: PathBuf) -> Option<Held> {
    let path = claim(own, &file);
    match lock(&path) {
        Ok(Some(lock)) => Some(Held {
            file,
            lock: Some((lock, path)),
        }),
        Ok(None) => None,
        Err(error) => {
            eprintln!(
                "lightd: could not claim {} from other releases: {error}",
                file.display()
            );
            Some(Held { file, lock: None })
        }
    }
}

fn lock(path: &Path) -> io::Result<Option<File>> {
    match fs::DirBuilder::new().mode(0o700).create(path.parent().unwrap()) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => return Err(error),
        _ => {}
    }
    loop {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)?;
        if !try_flock(&file, libc::LOCK_EX)? {
            return Ok(None);
        }
        // Its holder may have removed it between the open and the lock.
        match fs::symlink_metadata(path) {
            Ok(metadata) if same(&metadata, &file.metadata()?) => return Ok(Some(file)),
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
}

/// The session that has `file` open in another lightd beside the one at `own`, as `(number, id)`. The lightds are
/// asked at once and given OWNER_BUDGET between them; one that has not answered by then names nobody.
pub fn owner(own: &Path, file: &Path) -> Option<(u64, String)> {
    let deadline = Instant::now() + OWNER_BUDGET;
    each(&siblings(own), |path| {
        let (mut stream, _) = hello(path, true, OWNER_BUDGET).ok()?;
        let left = deadline
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())?;
        stream.set_read_timeout(Some(left)).ok()?;
        stream.set_write_timeout(Some(left)).ok()?;
        let reply = ask(&mut stream, &json!({"op":"owner","file":file})).ok()?;
        let owner = &reply["owner"];
        Some((owner["number"].as_u64()?, owner["id"].as_str()?.to_string()))
    })
    .into_iter()
    .flatten()
    .next()
}

/// `ask` of each of `paths` at once, so one that hangs holds up the rest by its own timeout at most; in their order.
pub fn each<T: Send>(paths: &[PathBuf], ask: impl Fn(&Path) -> T + Sync) -> Vec<T> {
    std::thread::scope(|scope| {
        let asked: Vec<_> = paths.iter().map(|path| scope.spawn(|| ask(path))).collect();
        asked
            .into_iter()
            .map(|thread| thread.join().expect("asking thread"))
            .collect()
    })
}

/// A session as references name it.
pub struct Named<'a> {
    pub id: &'a str,
    pub number: u64,
    pub name: Option<&'a str>,
    pub cwd: &'a Path,
    /// The session file Pi has open, if any, and the ID Pi gave that session.
    pub file: Option<&'a Path>,
    pub pi_id: Option<&'a str>,
}

/// The ID Pi gave the session in `file`: its header's, or for a file not yet written, the one Pi names it after
/// (`<timestamp>_<id>.jsonl`).
pub fn pi_session_id(file: &Path) -> Option<String> {
    let mut line = String::new();
    if let Ok(opened) = File::open(file) {
        // A header is one short line; a longer one is not a header.
        let _ = io::BufRead::read_line(&mut io::BufReader::new(opened.take(64 * 1024)), &mut line);
    }
    match serde_json::from_str::<Value>(&line) {
        Ok(header) if header["type"] == "session" => header["id"].as_str().map(str::to_owned),
        _ if !line.is_empty() => None,
        _ => {
            let stem = file.file_stem()?.to_str()?;
            let (_, id) = stem.split_once('_')?;
            (!id.is_empty()).then(|| id.to_owned())
        }
    }
}

/// Which of `sessions` a reference names: by ID, number, name, folder name, ID prefix, session file or Pi session ID
/// (prefix), in that order. A reference that matches several sessions of the first kind it matches is ambiguous, and
/// the number of an ended session, one `taken` but not among `sessions`, is an error rather than a name or folder.
/// The kinds that came later keep every reference an earlier kind resolves resolving as it did.
pub fn resolve(reference: &str, sessions: &[Named], taken: impl Fn(u64) -> bool) -> Result<usize, String> {
    // A number that named a session never names another.
    if let Ok(number) = reference.parse::<u64>()
        && number > 0
        && taken(number)
        && !sessions.iter().any(|s| s.number == number)
    {
        return Err(format!("session {number} has ended"));
    }
    // The first kind of match with any sessions decides.
    let kinds: [&dyn Fn(&Named) -> bool; 7] = [
        &|s| s.id == reference,
        &|s| reference.parse() == Ok(s.number),
        &|s| s.name == Some(reference),
        &|s| s.cwd.file_name().is_some_and(|folder| folder == reference),
        &|s| !reference.is_empty() && s.id.starts_with(reference),
        &|s| s.file == Some(Path::new(reference)),
        &|s| !reference.is_empty() && s.pi_id.is_some_and(|id| id.starts_with(reference)),
    ];
    let found = kinds
        .iter()
        .map(|kind| (0..sessions.len()).filter(|&i| kind(&sessions[i])).collect::<Vec<_>>())
        .find(|found| !found.is_empty())
        .unwrap_or_default();
    match found[..] {
        [index] => Ok(index),
        [] => Err(format!("unknown session {reference:?}")),
        _ => Err(format!(
            "ambiguous session {reference:?} matches: {}",
            found
                .iter()
                .map(|&i| format!(
                    "{} {} {}",
                    sessions[i].number,
                    sessions[i].id,
                    sessions[i].cwd.display()
                ))
                .collect::<Vec<_>>()
                .join("; ")
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::ffi::OsStrExt;

    #[test]
    fn a_held_session_file_is_refused_until_dropped() {
        let dir = std::env::temp_dir().join(format!("light-claims-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let own = dir.join("light-a.sock");
        let file = PathBuf::from("/tmp/a.jsonl");
        // Every release names the claim file the same way.
        assert_eq!(claim(&own, &file), dir.join("claims/c28b7ef5d971fc817e98506272835d57"));
        let held = hold(&own, file.clone()).expect("free");
        assert!(held.lock.is_some());
        assert!(hold(&dir.join("light-b.sock"), file.clone()).is_none());
        drop(held);
        assert!(!claim(&own, &file).exists());
        assert!(hold(&own, file).is_some());
        fs::remove_dir_all(dir).unwrap();
    }

    fn named<'a>(id: &'a str, number: u64, name: Option<&'a str>, cwd: &'a str) -> Named<'a> {
        Named {
            id,
            number,
            name,
            cwd: Path::new(cwd),
            file: None,
            pi_id: None,
        }
    }

    /// Every release's lightd must name a session file's claim file alike, or two of them could both write it.
    #[test]
    fn claim_files_are_named_alike_in_every_release() {
        let dir = std::env::temp_dir().join(format!("light-claim-names-{}", std::process::id()));
        fs::create_dir_all(dir.join("real")).unwrap();
        std::os::unix::fs::symlink("real", dir.join("link")).unwrap();
        fs::write(dir.join("real/open.jsonl"), "").unwrap();
        let real = dir.canonicalize().unwrap().join("real");
        // Resolved through links, and by its directory before Pi has made it.
        assert_eq!(canonical(&dir.join("link/open.jsonl")), real.join("open.jsonl"));
        assert_eq!(canonical(&dir.join("link/./new.jsonl")), real.join("new.jsonl"));
        // Likewise when no directory on the way exists yet, however many, or it is named through a `..`.
        assert_eq!(canonical(&dir.join("link/a/b/new.jsonl")), real.join("a/b/new.jsonl"));
        assert_eq!(canonical(&dir.join("link/a/../new.jsonl")), real.join("new.jsonl"));
        assert_eq!(
            canonical(&dir.join("link/a/b/../../../new.jsonl")),
            dir.canonicalize().unwrap().join("new.jsonl")
        );
        assert_eq!(canonical(&dir.join("link/real/../new.jsonl")), real.join("new.jsonl"));
        assert_eq!(canonical(&dir.join("link/../real/open.jsonl")), real.join("open.jsonl"));
        assert_eq!(
            canonical(Path::new("/no/such/dir/x.jsonl")),
            Path::new("/no/such/dir/x.jsonl")
        );
        fs::remove_dir_all(&dir).unwrap();

        // FNV-1a 128 of the path's bytes, e.g. "a" is d228cb696f1a8caf78912b704e4a8964.
        let own = Path::new("/run/light/light-1.0.sock");
        let named = |file: &[u8]| claim(own, Path::new(std::ffi::OsStr::from_bytes(file)));
        for (file, name) in [
            (&b"a"[..], "d228cb696f1a8caf78912b704e4a8964"),
            (
                b"/Users/me/.pi/agent/sessions/--Users-me-src--/2026-12-09T05-00-00-000Z_0b5c.jsonl",
                "be3c4ce440429333adaa37dab643e57e",
            ),
            ("\u{e9}/sess.jsonl".as_bytes(), "18d56c21f143a4657097b14f5cebe908"),
            (b"/tmp/a\xffb.jsonl", "389a13df8fd7a77cb41c4b14426b4de2"),
        ] {
            assert_eq!(named(file), Path::new("/run/light/claims").join(name));
        }
    }

    #[test]
    fn the_counter_overwrites_its_number_in_place() {
        let dir = std::env::temp_dir().join(format!("light-counter-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        // Written by an earlier build, without the padding.
        fs::write(dir.join("numbers"), "41\n").unwrap();
        assert_eq!(number(&dir).unwrap(), 42);
        assert_eq!(
            fs::read_to_string(dir.join("numbers")).unwrap(),
            format!("{:020}\n", 42)
        );
        Counter::open(&dir).unwrap().write(0).unwrap();
        assert_eq!(numbered(&dir).unwrap(), 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn references_resolve_over_every_lightds_sessions_in_order_of_kind() {
        // Two lightds' sessions, `h1-…` from one and `h2-…` from the other, numbered from one counter.
        let sessions = [
            named("h1-1", 1, Some("fixer"), "/src/alpha"),
            named("h2-2", 2, None, "/src/beta"),
            named("h1-4", 4, Some("4"), "/src/2"),
            named("h2-5", 5, Some("beta"), "/src/gamma"),
        ];
        let taken = |n| n <= 5;
        let resolve = |reference| resolve(reference, &sessions, taken);
        assert_eq!(resolve("h2-2"), Ok(1));
        assert_eq!(resolve("fixer"), Ok(0));
        assert_eq!(resolve("alpha"), Ok(0));
        // A number beats a name or folder that looks like one; a name beats a folder.
        assert_eq!(resolve("2"), Ok(1));
        assert_eq!(resolve("4"), Ok(2));
        assert_eq!(resolve("beta"), Ok(3));
        assert_eq!(resolve("h2-5"), Ok(3));
        assert_eq!(resolve("3"), Err("session 3 has ended".into()));
        assert_eq!(resolve("9"), Err("unknown session \"9\"".into()));
        assert_eq!(resolve(""), Err("unknown session \"\"".into()));
        // An ambiguous prefix lists the matches from both lightds.
        let ambiguous = resolve("h").unwrap_err();
        assert!(
            ambiguous.starts_with("ambiguous session \"h\" matches: 1 h1-1 /src/alpha; 2 h2-2"),
            "{ambiguous}"
        );
        assert_eq!(
            resolve("h1"),
            Err("ambiguous session \"h1\" matches: 1 h1-1 /src/alpha; 4 h1-4 /src/2".into())
        );
    }

    #[test]
    fn a_session_file_or_pi_session_id_names_its_session_after_every_other_kind() {
        let files = ["/s/a_7a9b2c.jsonl", "/s/b_7a9c7d.jsonl", "/s/c_h1ffee.jsonl"];
        let ids = ["7a9b2c", "7a9c7d", "h1ffee"];
        let mut sessions = vec![
            named("h1-1", 1, None, "/src/alpha"),
            named("h2-2", 2, None, "/src/beta"),
            named("h1-3", 3, Some("7a"), "/src/gamma"),
        ];
        for (session, (file, id)) in sessions.iter_mut().zip(files.iter().zip(ids)) {
            session.file = Some(Path::new(file));
            session.pi_id = Some(id);
        }
        let resolve = |reference| resolve(reference, &sessions, |n| n <= 3);
        assert_eq!(resolve("/s/b_7a9c7d.jsonl"), Ok(1));
        assert_eq!(resolve("7a9c7d"), Ok(1));
        assert_eq!(resolve("7a9c"), Ok(1));
        // Earlier kinds keep what they named: a name, then a Light ID prefix, before a Pi session ID.
        assert_eq!(resolve("7a"), Ok(2));
        assert_eq!(
            resolve("h1"),
            Err("ambiguous session \"h1\" matches: 1 h1-1 /src/alpha; 3 h1-3 /src/gamma".into())
        );
        assert_eq!(
            resolve("7a9"),
            Err("ambiguous session \"7a9\" matches: 1 h1-1 /src/alpha; 2 h2-2 /src/beta".into())
        );
        assert_eq!(
            resolve("/s/other.jsonl"),
            Err("unknown session \"/s/other.jsonl\"".into())
        );
    }

    #[test]
    fn a_pi_session_id_comes_from_the_header_or_the_file_name() {
        let dir = std::env::temp_dir().join(format!("light-pi-id-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let written = dir.join("2026-01-01T00-00-00-000Z_from-name.jsonl");
        fs::write(
            &written,
            "{\"type\":\"session\",\"version\":3,\"id\":\"from-header\"}\n{}\n",
        )
        .unwrap();
        assert_eq!(pi_session_id(&written).as_deref(), Some("from-header"));
        let unwritten = dir.join("2026-01-01T00-00-00-000Z_0199aa.jsonl");
        assert_eq!(pi_session_id(&unwritten).as_deref(), Some("0199aa"));
        let foreign = dir.join("notes_x.jsonl");
        fs::write(&foreign, "{\"type\":\"message\"}\n").unwrap();
        assert_eq!(pi_session_id(&foreign), None);
        assert_eq!(pi_session_id(&dir.join("plain.jsonl")), None);
        fs::remove_dir_all(dir).unwrap();
    }
}
