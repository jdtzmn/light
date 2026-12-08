pub mod broker;
pub mod config;
pub mod wire;

use std::{env, io, path::PathBuf};

/// lightd's exit status when another lightd already holds the socket, so a starting `light` waits for it.
pub const ALREADY_RUNNING: i32 = 3;

pub fn socket_path() -> io::Result<PathBuf> {
    let path = match env::var_os("LIGHT_SOCKET") {
        Some(path) => PathBuf::from(path),
        None => match env::var_os("XDG_RUNTIME_DIR") {
            Some(dir) => PathBuf::from(dir).join("light/light.sock"),
            None => PathBuf::from(format!("/tmp/light-{}/light.sock", unsafe { libc::geteuid() })),
        },
    };
    if !path.is_absolute() || path.file_name().is_none() || path.parent() == Some(std::path::Path::new("/")) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute light socket path in a private directory",
        ));
    }
    Ok(path)
}
