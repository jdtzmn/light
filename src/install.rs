//! `lightd install PREFIX`: installs the release this lightd was extracted with beside older releases that are still
//! running. Each release's host lives in `<prefix>/share/light/<release>`, which its running lightds hold locked
//! shared; an install removes only the release directories nothing holds.

use std::{
    env,
    fs::{self, File},
    io,
    os::unix::{fs::MetadataExt, io::AsRawFd},
    path::{Path, PathBuf},
    process::Command,
};

const STAGING: &str = ".staging";
const REPLACED: &str = ".replaced";

pub fn run(prefix: &Path) -> io::Result<()> {
    let release = crate::release();
    let exe = fs::canonicalize(env::current_exe()?)?;
    let source = exe
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| io::Error::other("lightd is not in an extracted release"))?;
    let host = source.join("share/light").join(&release);
    if !host.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("no {} beside {}", host.display(), exe.display()),
        ));
    }
    let share = prefix.join("share/light");
    let bin = prefix.join("bin");
    fs::create_dir_all(&share)?;
    fs::create_dir_all(&bin)?;
    // Installs take turns, so the fixed scratch names below are this install's, left over only by an interrupted one.
    let lock = File::create(share.join(".install.lock"))?;
    flock(&lock, libc::LOCK_EX)?;
    remove(&share.join(STAGING))?;
    remove(&share.join(REPLACED))?;

    copy(&host, &share.join(STAGING))?;
    let target = share.join(&release);
    match File::open(&target) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => fs::rename(share.join(STAGING), &target)?,
        Err(error) => return Err(error),
        // A lightd of this same release is running from these files, which are this release's anyway.
        Ok(held) if !try_flock(&held, libc::LOCK_EX)? => remove(&share.join(STAGING))?,
        // Held until swapped, so a lightd starting meanwhile waits and then holds the new directory.
        Ok(_held) => {
            fs::rename(&target, share.join(REPLACED))?;
            fs::rename(share.join(STAGING), &target)?;
            remove(&share.join(REPLACED))?;
        }
    }

    // The host goes first, so a new binary never starts without its release's files.
    for name in ["light", "lightd"] {
        let scratch = bin.join(format!(".{name}.install"));
        fs::copy(source.join("bin").join(name), &scratch)?;
        fs::rename(&scratch, bin.join(name))?;
    }

    for entry in fs::read_dir(&share)? {
        let entry = entry?;
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') || name == *release || !entry.file_type()?.is_dir() {
            continue;
        }
        let path = entry.path();
        if name == "host" {
            // The flat layout of releases before versioned directories: its lightd holds no lock to test.
            if !legacy_daemon_running(&bin) {
                remove(&path)?;
            }
        } else {
            // Held through the removal, so a lightd of that release starting meanwhile fails loudly on the missing
            // directory rather than losing its files later.
            let held = File::open(&path)?;
            if try_flock(&held, libc::LOCK_EX)? {
                remove(&path)?;
            }
        }
    }
    Ok(())
}

/// Whether a lightd other than this one runs from `bin`, which could be a release that used the flat
/// `share/light/host`. Those releases start lightd by its canonical path beside `light`; one run by name from
/// PATH, or by a relative path, counts too, since it may be this prefix's.
fn legacy_daemon_running(bin: &Path) -> bool {
    let name = env::var("LIGHT_DAEMON_NAME").unwrap_or_else(|_| "lightd".into());
    let Ok(bin) = fs::canonicalize(bin) else {
        return true;
    };
    let ours = |argv0: &Path| {
        argv0.file_name().is_some_and(|base| *base == *name)
            && argv0
                .parent()
                // One that cannot be resolved may be this prefix's, so it counts.
                .is_none_or(|dir| !dir.is_absolute() || fs::canonicalize(dir).ok().is_none_or(|dir| dir == bin))
    };
    // Not pgrep: on macOS it never matches its own ancestors, and an install can run under a lightd. Not
    // `comm`: Linux truncates it to 15 bytes. argv[0] may hold spaces, so any space-ended prefix of the command
    // line counts; a false match only keeps the flat directory until a later install.
    let Ok(output) = Command::new("ps").args(["-ax", "-o", "pid=,args="]).output() else {
        return true;
    };
    if !output.status.success() {
        return true;
    }
    String::from_utf8_lossy(&output.stdout).lines().any(|line| {
        let mut fields = line.trim_start().splitn(2, ' ');
        let pid = fields.next().and_then(|pid| pid.parse::<u32>().ok());
        let command = fields.next().unwrap_or("").trim();
        pid.is_some_and(|pid| pid != std::process::id())
            && command
                .match_indices(' ')
                .map(|(end, _)| &command[..end])
                .chain([command])
                .any(|argv0| ours(Path::new(argv0)))
    })
}

fn copy(from: &Path, to: &Path) -> io::Result<()> {
    let status = Command::new("cp").arg("-RP").arg(from).arg(to).status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "could not copy {} ({status})",
            from.display()
        )))
    }
}

fn remove(path: &PathBuf) -> io::Result<()> {
    match fs::remove_dir_all(path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

pub(crate) fn flock(file: &File, op: libc::c_int) -> io::Result<()> {
    loop {
        if unsafe { libc::flock(file.as_raw_fd(), op) } == 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
}

/// Takes the lock if no one else holds it, without waiting.
pub(crate) fn try_flock(file: &File, op: libc::c_int) -> io::Result<bool> {
    match flock(file, op | libc::LOCK_NB) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(false),
        Err(error) => Err(error),
    }
}

/// Whether two metadata describe the same file.
pub(crate) fn same(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    a.dev() == b.dev() && a.ino() == b.ino()
}
