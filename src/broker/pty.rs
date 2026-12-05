use std::{
    fs::File,
    io,
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::process::{CommandExt, ExitStatusExt},
    },
    process::{Child, Command, Stdio},
};

#[derive(Clone, Copy, serde::Deserialize)]
pub(super) struct Size {
    pub cols: u16,
    pub rows: u16,
}

impl Size {
    fn winsize(self) -> libc::winsize {
        libc::winsize {
            ws_col: self.cols,
            ws_row: self.rows,
            ws_xpixel: 0,
            ws_ypixel: 0,
        }
    }

    pub fn valid(self) -> bool {
        self.cols != 0 && self.rows != 0
    }
}

pub(super) struct Pty {
    pub master: File,
    child: Child,
    exit: Option<i32>,
}

impl Pty {
    pub fn spawn(mut command: Command, size: Size) -> io::Result<Self> {
        let (mut master, mut slave) = (-1, -1);
        let mut size = size.winsize();
        check(unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                // A raw pointer fits both signatures: macOS takes `*mut winsize`, glibc `*const winsize`.
                &raw mut size,
            )
        })?;
        let (master, slave) = unsafe { (File::from_raw_fd(master), File::from_raw_fd(slave)) };
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            check(unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) })?;
        }
        let flags = check(unsafe { libc::fcntl(master.as_raw_fd(), libc::F_GETFL) })?;
        check(unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, flags | libc::O_NONBLOCK) })?;
        command
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        // The stdio dup happens before pre_exec: fd 0 is the slave for this new session.
        unsafe {
            command.pre_exec(|| {
                check(libc::setsid())?;
                check(libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as libc::c_ulong, 0))?;
                Ok(())
            });
        }
        let child = command.spawn()?;
        Ok(Self {
            master,
            child,
            exit: None,
        })
    }

    pub fn resize(&self, size: Size) -> io::Result<()> {
        check(unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size.winsize()) }).map(|_| ())
    }

    pub fn pid(&self) -> u32 {
        self.child.id()
    }

    pub fn exit_code(&mut self) -> io::Result<Option<i32>> {
        if self.exit.is_none()
            && let Some(status) = self.child.try_wait()?
        {
            self.exit = Some(status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0)));
        }
        Ok(self.exit)
    }

    /// Has the host shut down as if lightd had died, which makes the kernel send it SIGHUP.
    pub fn hang_up(&mut self) {
        if matches!(self.exit_code(), Ok(None)) {
            unsafe { libc::kill(self.child.id() as libc::pid_t, libc::SIGHUP) };
        }
    }

    pub fn force(&mut self) {
        if self.exit.is_some() {
            return;
        }
        let pid = self.child.id() as libc::pid_t;
        let foreground = unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) };
        // The terminal may have a different foreground job than the Pi host group.
        unsafe {
            if foreground > 1 && foreground != pid && foreground != libc::getpgrp() {
                libc::kill(-foreground, libc::SIGKILL);
            }
            libc::kill(-pid, libc::SIGKILL);
        }
        let _ = self.child.kill();
    }
}

impl Drop for Pty {
    fn drop(&mut self) {
        self.force();
        let _ = self.child.wait();
    }
}

fn check(result: libc::c_int) -> io::Result<libc::c_int> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(result)
    }
}
