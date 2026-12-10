use std::{
    ffi::{CStr, CString},
    fs::{self, DirBuilder, File, OpenOptions, Permissions},
    io,
    os::{
        fd::AsRawFd,
        unix::{
            ffi::{OsStrExt, OsStringExt},
            fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
            net::{UnixListener, UnixStream},
        },
    },
    path::{Path, PathBuf},
};

pub(super) fn directory(path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute private directory",
        ));
    }
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => fs::set_permissions(path, Permissions::from_mode(0o700))?,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || metadata.mode() & 0o777 != 0o700 || metadata.uid() != uid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "expected a directory owned by this uid with mode 0700",
        ));
    }
    path.canonicalize()
}

pub(super) struct Workspace(pub PathBuf);

impl Workspace {
    pub fn create(parent: &Path) -> io::Result<Self> {
        let mut template = CString::new(parent.join("hXXXXXX").as_os_str().as_bytes())
            .map_err(io::Error::other)?
            .into_bytes_with_nul();
        let result = unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) };
        if result.is_null() {
            return Err(io::Error::last_os_error());
        }
        let path = PathBuf::from(std::ffi::OsString::from_vec(
            unsafe { CStr::from_ptr(result) }.to_bytes().to_vec(),
        ));
        let workspace = Self(path);
        fs::set_permissions(&workspace.0, Permissions::from_mode(0o700))?;
        Ok(workspace)
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

pub(super) struct Socket {
    pub listener: UnixListener,
    pub path: PathBuf,
    _lock: File,
}

impl Socket {
    pub fn bind(path: &Path) -> io::Result<Self> {
        let parent = directory(path.parent().expect("validated socket path"))?;
        let path = parent.join(path.file_name().expect("validated socket path"));
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path.with_extension("lock"))?;
        let metadata = lock.metadata()?;
        if !metadata.is_file() || metadata.uid() != uid() || metadata.mode() & 0o077 != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "invalid light socket lock",
            ));
        }
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } < 0 {
            let error = io::Error::last_os_error();
            return Err(if error.kind() == io::ErrorKind::WouldBlock {
                io::Error::new(io::ErrorKind::AddrInUse, "another lightd holds the light socket")
            } else {
                error
            });
        }
        match fs::symlink_metadata(&path) {
            Ok(metadata)
                if metadata.file_type().is_socket() && metadata.uid() == uid() && metadata.mode() & 0o077 == 0 =>
            {
                match UnixStream::connect(&path) {
                    Err(error) if error.kind() == io::ErrorKind::ConnectionRefused => fs::remove_file(&path)?,
                    Err(error) => return Err(error),
                    Ok(_) => return Err(io::Error::new(io::ErrorKind::AddrInUse, "light socket is active")),
                }
            }
            Ok(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "refusing to replace existing light socket path",
                ));
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        // Bound under another name and moved into place once it is 0600: a light that finds the socket while it still
        // has the umask's mode refuses it as not private.
        let binding = path.with_extension("binding");
        let _ = fs::remove_file(&binding);
        let listener = UnixListener::bind(&binding)?;
        if let Err(error) =
            fs::set_permissions(&binding, Permissions::from_mode(0o600)).and_then(|()| fs::rename(&binding, &path))
        {
            let _ = fs::remove_file(&binding);
            return Err(error);
        }
        let socket = Self {
            listener,
            path,
            _lock: lock,
        };
        socket.listener.set_nonblocking(true)?;
        Ok(socket)
    }

    pub fn parent(&self) -> &Path {
        self.path.parent().unwrap()
    }
}

impl Drop for Socket {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn uid() -> libc::uid_t {
    unsafe { libc::geteuid() }
}

#[cfg(target_os = "linux")]
pub(crate) fn own_peer(stream: &UnixStream) -> bool {
    let mut credentials: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of_val(&credentials) as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut credentials as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    result == 0 && len as usize == std::mem::size_of_val(&credentials) && credentials.uid == uid()
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn own_peer(stream: &UnixStream) -> bool {
    let (mut peer, mut group) = (0, 0);
    let result = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut peer, &mut group) };
    result == 0 && peer == uid()
}
