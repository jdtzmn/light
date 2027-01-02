pub mod broker;
pub mod config;
pub mod daemons;
pub mod footprint;
pub mod idle;
pub mod install;
pub mod recycle;
pub mod relocate;
pub mod wire;

use std::{env, ffi::OsString, io, path::PathBuf};

/// lightd's exit status when another lightd already holds the socket, so a starting `light` waits for it.
pub const ALREADY_RUNNING: i32 = 3;

/// This build's Light release, which names its installed host directory, `<prefix>/share/light/<release>`. Tests
/// run one build as several releases with LIGHT_RELEASE.
pub fn release() -> String {
    env::var("LIGHT_RELEASE")
        .ok()
        .filter(|name| !name.is_empty() && !name.starts_with('.') && !name.contains('/') && name != "host")
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into())
}

pub fn socket_path() -> io::Result<PathBuf> {
    let path = match env::var_os("LIGHT_SOCKET") {
        Some(path) => PathBuf::from(path),
        None => match env::var_os("XDG_RUNTIME_DIR") {
            Some(dir) => PathBuf::from(dir).join("light"),
            None => PathBuf::from(format!("/tmp/light-{}", unsafe { libc::geteuid() })),
        }
        // Each release has a socket of its own, so an upgrade starts a lightd beside the one still running.
        .join(format!("light-{}.sock", release())),
    };
    if !path.is_absolute() || path.file_name().is_none() || path.parent() == Some(std::path::Path::new("/")) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute light socket path in a private directory",
        ));
    }
    Ok(path)
}

/// Where the shared host keeps its on-disk transform cache (host/isolate/transform.mjs): an absolute `LIGHT_VM_CACHE`
/// (empty or relative counts as unset), else a per-user cache directory. Outside the install tree (the installer
/// replaces `share/light`) and not shared with other users, and entries are keyed by content, so daemons of
/// different versions can use one directory.
pub fn vm_cache_dir() -> Option<PathBuf> {
    vm_cache_dir_in(|name| env::var_os(name))
}

fn vm_cache_dir_in(var: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    let absolute = |name| var(name).map(PathBuf::from).filter(|path| path.is_absolute());
    if let Some(dir) = absolute("LIGHT_VM_CACHE") {
        return Some(dir);
    }
    let base = if cfg!(target_os = "macos") {
        absolute("HOME")?.join("Library/Caches")
    } else {
        absolute("XDG_CACHE_HOME").or_else(|| absolute("HOME").map(|home| home.join(".cache")))?
    };
    Some(base.join("light/vm-cache"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<OsString> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| OsString::from(value))
        }
    }

    #[test]
    fn the_cache_dir_is_explicit_or_per_user() {
        assert_eq!(
            vm_cache_dir_in(env_of(&[("LIGHT_VM_CACHE", "/x/cache"), ("HOME", "/home/a")])),
            Some(PathBuf::from("/x/cache"))
        );
        let default = vm_cache_dir_in(env_of(&[("HOME", "/home/a"), ("XDG_CACHE_HOME", "/xdg")])).unwrap();
        assert!(default.ends_with("light/vm-cache"));
        if cfg!(target_os = "macos") {
            assert_eq!(default, PathBuf::from("/home/a/Library/Caches/light/vm-cache"));
        } else {
            assert_eq!(default, PathBuf::from("/xdg/light/vm-cache"));
            let home_only = vm_cache_dir_in(env_of(&[("HOME", "/home/a")]));
            assert_eq!(home_only, Some(PathBuf::from("/home/a/.cache/light/vm-cache")));
        }
    }

    #[test]
    fn an_empty_or_relative_explicit_dir_is_ignored() {
        for explicit in ["", "relative/cache"] {
            let dir = vm_cache_dir_in(env_of(&[("LIGHT_VM_CACHE", explicit), ("HOME", "/home/a")])).unwrap();
            assert!(dir.is_absolute() && dir.ends_with("light/vm-cache"), "{explicit:?}");
        }
    }

    #[test]
    fn no_absolute_home_means_the_host_picks_its_own() {
        assert_eq!(vm_cache_dir_in(env_of(&[("HOME", "relative")])), None);
        assert_eq!(vm_cache_dir_in(env_of(&[])), None);
    }
}
