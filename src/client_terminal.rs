use super::client_input::{Decoder, Input};
use super::client_progress::Spinner;
use super::client_resume::Resume;
use base64::{Engine, engine::general_purpose::STANDARD};
use light::wire;
use serde_json::json;
use std::ffi::{CStr, OsStr};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering::Relaxed};
use std::time::{Duration, Instant};

/// Starts by clearing the program status (OSC 7501) as Pi does when it stops: a napped host leaves it, so that the tab
/// keeps Pi's icon, and a host that died could not clear it.
const RESET: &[u8] =
    b"\x1b]7501;state=clear\x1b\\\x1b[<16u\x1b[=0;1u\x1b[>4;0m\x1b[?2004;1000;1002;1003;1004;1006l\x1b[?2031l\x1b[?7;25h";
const ENABLE_FOCUS: &[u8] = b"\x1b[?1004h";
const INPUT_PREFIX_WAIT: Duration = Duration::from_millis(10);
const IO_TIMEOUT: Duration = Duration::from_secs(5);
static STOP: AtomicI32 = AtomicI32::new(0);
static RESIZE: AtomicBool = AtomicBool::new(true);
static SUSPEND: AtomicBool = AtomicBool::new(false);

extern "C" fn signal(signum: libc::c_int) {
    if signum == libc::SIGWINCH {
        RESIZE.store(true, Relaxed);
    } else if matches!(signum, libc::SIGTSTP | libc::SIGTTIN | libc::SIGTTOU) {
        SUSPEND.store(true, Relaxed);
    } else {
        let _ = STOP.compare_exchange(0, signum, Relaxed, Relaxed);
    }
}

pub(super) fn install_signals() -> io::Result<()> {
    // This runs only in the interactive CLI process, before touching termios.
    let mut action: libc::sigaction = unsafe { std::mem::zeroed() };
    action.sa_sigaction = signal as *const () as usize;
    unsafe { libc::sigemptyset(&mut action.sa_mask) };
    for signum in [
        libc::SIGWINCH,
        libc::SIGINT,
        libc::SIGHUP,
        libc::SIGTERM,
        libc::SIGQUIT,
        libc::SIGTSTP,
        libc::SIGTTIN,
        libc::SIGTTOU,
    ] {
        checked(unsafe { libc::sigaction(signum, &action, std::ptr::null_mut()) })?;
    }
    Ok(())
}

/// The terminal and its device path, which lightd checks to tell whether it is still open.
pub(super) struct Terminal(File, String);

type Size = (u16, u16);

/// Writes to the terminal, whose fd is non-blocking, waiting for room up to IO_TIMEOUT.
pub(super) struct TtyWriter(File);

impl Write for TtyWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        write_until(&mut self.0, bytes, IO_TIMEOUT, false)?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Terminal {
    pub(super) fn open() -> io::Result<Self> {
        fn name(fd: RawFd) -> io::Result<Vec<u8>> {
            let mut bytes = [0; libc::PATH_MAX as usize];
            if unsafe { libc::ttyname_r(fd, bytes.as_mut_ptr(), bytes.len()) } != 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "a session needs a terminal on stdin and stdout",
                ));
            }
            Ok(unsafe { CStr::from_ptr(bytes.as_ptr()) }.to_bytes().to_vec())
        }

        let path = name(libc::STDIN_FILENO)?;
        if path != name(libc::STDOUT_FILENO)? {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "stdin and stdout must refer to the same terminal",
            ));
        }
        // Don't set O_NONBLOCK on inherited descriptors shared with the shell.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
            .open(OsStr::from_bytes(&path))?;
        let tty = Self(file, String::from_utf8_lossy(&path).into_owned());
        tty.require_foreground()?;
        Ok(tty)
    }

    fn require_foreground(&self) -> io::Result<()> {
        let group = unsafe { libc::tcgetpgrp(self.0.as_raw_fd()) };
        if group == -1 && io::Error::last_os_error().raw_os_error() != Some(libc::ENOTTY) {
            return Err(io::Error::last_os_error());
        }
        if group >= 0 && group != unsafe { libc::getpgrp() } {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "light must run in the terminal foreground",
            ));
        }
        Ok(())
    }

    fn window(&self) -> io::Result<Size> {
        let mut size: libc::winsize = unsafe { std::mem::zeroed() };
        checked(unsafe { libc::ioctl(self.0.as_raw_fd(), libc::TIOCGWINSZ, &mut size) })?;
        Ok((size.ws_col, size.ws_row))
    }

    pub(super) fn path(&self) -> &str {
        &self.1
    }

    /// Asks a yes-or-no question, in the terminal's own line mode; no unless answered yes. A stop signal while it
    /// waits is an error, as during the session.
    pub(super) fn confirm(&mut self, question: &str) -> io::Result<bool> {
        write_until(&mut self.0, question.as_bytes(), IO_TIMEOUT, true)?;
        let mut line = Vec::new();
        loop {
            check_stop()?;
            let mut byte = [0];
            match self.0.read(&mut byte) {
                Ok(0) => break,
                Ok(_) if byte[0] == b'\n' => break,
                Ok(_) => line.push(byte[0]),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => poll(&mut [poll_fd(&self.0, libc::POLLIN)])?,
                Err(e) => return Err(e),
            }
        }
        let answer = String::from_utf8_lossy(&line).trim().to_ascii_lowercase();
        Ok(matches!(answer.as_str(), "y" | "yes"))
    }

    /// Another handle on the terminal, for the startup spinner.
    pub(super) fn writer(&self) -> io::Result<TtyWriter> {
        self.0.try_clone().map(TtyWriter)
    }

    pub(super) fn size(&self) -> io::Result<Size> {
        match self.window()? {
            (0, _) | (_, 0) => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal size is unavailable",
            )),
            size => Ok(size),
        }
    }

    fn raw(&mut self) -> io::Result<Raw<'_>> {
        self.require_foreground()?;
        let fd = self.0.as_raw_fd();
        let mut saved: libc::termios = unsafe { std::mem::zeroed() };
        checked(unsafe { libc::tcgetattr(fd, &mut saved) })?;
        set_termios(fd, &raw_mode(&saved))?;
        Ok(Raw {
            tty: &mut self.0,
            saved,
            screen: AlternateScreen::default(),
        })
    }
}

struct Raw<'a> {
    tty: &'a mut File,
    saved: libc::termios,
    screen: AlternateScreen,
}

impl Drop for Raw<'_> {
    fn drop(&mut self) {
        restore(self.tty, &self.saved, &mut self.screen);
    }
}

fn raw_mode(saved: &libc::termios) -> libc::termios {
    let mut raw = *saved;
    unsafe { libc::cfmakeraw(&mut raw) };
    // As in Node's raw mode, which Pi expects: a bare newline still returns the cursor to column 0.
    raw.c_oflag = saved.c_oflag | libc::OPOST | libc::ONLCR;
    raw
}

fn restore(tty: &mut File, saved: &libc::termios, screen: &mut AlternateScreen) {
    let fd = tty.as_raw_fd();
    // Discard unread input without waiting for terminal output to drain.
    unsafe { libc::tcflush(fd, libc::TCIFLUSH) };
    let _ = set_termios(fd, saved);
    let group = unsafe { libc::tcgetpgrp(fd) };
    if group < 0 || group == unsafe { libc::getpgrp() } {
        let _ = write_until(tty, &screen.reset(), Duration::from_millis(150), false);
    }
    *screen = AlternateScreen::default();
}

fn set_termios(fd: RawFd, mode: &libc::termios) -> io::Result<()> {
    // Restoration may follow a foreground-group change. Don't get stopped in tcsetattr.
    let mut mask: libc::sigset_t = unsafe { std::mem::zeroed() };
    let mut previous = mask;
    unsafe {
        libc::sigemptyset(&mut mask);
        libc::sigaddset(&mut mask, libc::SIGTTOU);
    }
    checked(unsafe { libc::sigprocmask(libc::SIG_BLOCK, &mask, &mut previous) })?;
    let result = loop {
        match checked(unsafe { libc::tcsetattr(fd, libc::TCSANOW, mode) }) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            result => break result,
        }
    };
    let unmask = checked(unsafe { libc::sigprocmask(libc::SIG_SETMASK, &previous, std::ptr::null_mut()) });
    result.and(unmask)
}

pub(super) fn run(
    tty: &mut Terminal,
    size: Size,
    socket: UnixStream,
    epoch: u64,
    spinner: Spinner<TtyWriter>,
    resume: &mut Resume,
) -> io::Result<u8> {
    install_signals()?;
    socket.set_nonblocking(true)?;
    let result = {
        let mut raw = tty.raw()?;
        Relay {
            socket,
            tty: raw.tty,
            saved: raw.saved,
            screen: &mut raw.screen,
            size,
            epoch,
            frame_started: None,
            spinner: Some(spinner),
            resume,
            input: Decoder::default(),
            input_deadline: None,
        }
        .run()
    };
    if let Some(Taken(number)) = result.as_ref().err().and_then(|error| error.get_ref()?.downcast_ref()) {
        eprintln!("Session {number} moved to another terminal.");
        return Ok(0);
    }
    match STOP.load(Relaxed) {
        0 => result,
        signum => Ok((128 + signum) as u8),
    }
}

/// The session file is open in another session: numbered so, unless it is another lightd's that did not say. A
/// movable one is open in this lightd and can move to this terminal; `tty` is the one it is open in, if known.
#[derive(Debug)]
pub(super) struct Held {
    pub number: Option<u64>,
    pub id: String,
    pub tty: Option<String>,
    pub movable: bool,
}

impl std::fmt::Display for Held {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.number {
            Some(number) => write!(f, "this session is already open in light session {number}"),
            None => write!(f, "this session is already open in another light session"),
        }
    }
}

impl std::error::Error for Held {}

/// Another terminal took this one's session, numbered so.
#[derive(Debug)]
struct Taken(u64);

impl std::fmt::Display for Taken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "session {} moved to another terminal", self.0)
    }
}

impl std::error::Error for Taken {}

/// The exit status for the signal that stopped this client, if one has.
pub(super) fn interrupted() -> Option<u8> {
    match STOP.load(Relaxed) {
        0 => None,
        signum => Some((128 + signum) as u8),
    }
}

struct Relay<'a> {
    socket: UnixStream,
    tty: &'a mut File,
    /// The terminal's mode before raw mode, which a suspend restores.
    saved: libc::termios,
    screen: &'a mut AlternateScreen,
    size: Size,
    epoch: u64,
    frame_started: Option<Instant>,
    /// Shown until Pi's first output.
    spinner: Option<Spinner<TtyWriter>>,
    /// How the terminal is to bring this pane back.
    resume: &'a mut Resume,
    input: Decoder,
    input_deadline: Option<Instant>,
}

/// Where the session's output has left the terminal, followed across output frames: partway through a sequence or a
/// character or not (`between`), and on the alternate screen or not, and by which mode: the last `CSI ? Pm h/l` naming
/// mode 47, 1047 or 1049.
#[derive(Default)]
struct AlternateScreen {
    on: Option<u16>,
    focus_disabled: bool,
    /// Pi itself asked for focus reports, so they reach it as well as Light.
    pi_focus: bool,
    /// Pi switched bracketed paste off since the flag was last taken.
    paste_disabled: bool,
    escape: bool,
    /// The parameter and intermediate bytes of the control sequence being read.
    sequence: Option<Vec<u8>>,
    /// In an escape sequence with intermediate bytes, such as a character set's.
    intermediate: bool,
    string: bool,
    /// Continuation bytes the character being read still needs.
    utf8: u8,
}

impl AlternateScreen {
    fn feed(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if byte == 0x1b {
                // Also ends a string: with a `\` it is the string's terminator, else the string was cut off, as by a
                // host that died.
                self.escape = true;
                self.string = false;
                self.sequence = None;
                self.intermediate = false;
                self.utf8 = 0;
            } else if self.string {
                self.string = !matches!(byte, 0x07 | 0x18 | 0x1a);
            } else if std::mem::take(&mut self.escape) {
                self.sequence = (byte == b'[').then(Vec::new);
                self.string = matches!(byte, b']' | b'P' | b'^' | b'_' | b'X');
                self.intermediate = matches!(byte, 0x20..=0x2f);
            } else if self.intermediate {
                self.intermediate = matches!(byte, 0x20..=0x2f);
            } else if let Some(sequence) = self.sequence.as_mut() {
                match byte {
                    // Too long to be a mode change, so no longer one.
                    0x20..=0x3f if sequence.len() >= 64 => sequence[0] = b' ',
                    0x20..=0x3f => sequence.push(byte),
                    0x40..=0x7e => {
                        if matches!(byte, b'h' | b'l')
                            && let Some(modes) = sequence.strip_prefix(b"?")
                        {
                            if let Some(mode) = dec_modes(modes).rfind(|mode| matches!(mode, 47 | 1047 | 1049)) {
                                self.on = (byte == b'h').then_some(mode);
                            }
                            if byte == b'l' && dec_modes(modes).any(|mode| mode == 2004) {
                                self.paste_disabled = true;
                            }
                            if dec_modes(modes).any(|mode| mode == 1004) {
                                self.focus_disabled = byte == b'l';
                                self.pi_focus = byte == b'h';
                            }
                        }
                        self.sequence = None;
                    }
                    // CAN and SUB cancel the sequence; other controls run inside it.
                    0x18 | 0x1a => self.sequence = None,
                    _ => {}
                }
            } else {
                self.utf8 = match byte {
                    0xc2..=0xdf => 1,
                    0xe0..=0xef => 2,
                    0xf0..=0xf4 => 3,
                    0x80..=0xbf => self.utf8.saturating_sub(1),
                    _ => 0,
                };
            }
        }
    }

    /// Whether Light can write a sequence of its own here: the session's output is not partway through one, or
    /// through a character.
    fn between(&self) -> bool {
        !self.string && !self.escape && !self.intermediate && self.sequence.is_none() && self.utf8 == 0
    }

    /// What restores the terminal after the session. Leaving the alternate screen by 1049 also restores the
    /// cursor, so it is sent only if the session is still there.
    fn reset(&self) -> Vec<u8> {
        let mut reset = RESET.to_vec();
        if let Some(mode) = self.on {
            reset.extend(format!("\x1b[?{mode}l").as_bytes());
        }
        reset
    }
}

fn dec_modes(modes: &[u8]) -> impl DoubleEndedIterator<Item = u16> {
    modes
        .split(|&byte| byte == b';')
        .filter_map(|mode| std::str::from_utf8(mode).ok()?.parse().ok())
}

impl Relay<'_> {
    fn run(mut self) -> io::Result<u8> {
        self.enable_focus()?;
        loop {
            self.frame_started = None;
            let frame = match wire::read_frame(&mut self) {
                Ok(Some(frame)) => frame,
                Ok(None) => {
                    return Err(super::protocol("broker disconnected before announcing exit"));
                }
                Err(e) if e.kind() == io::ErrorKind::NotConnected => return Ok(0),
                Err(e) => return Err(e),
            };
            match frame["op"].as_str() {
                Some("output") => {
                    if frame["epoch"].as_u64() != Some(self.epoch) {
                        return Err(super::protocol("unexpected attachment epoch"));
                    }
                    let data = frame["data"]
                        .as_str()
                        .ok_or_else(|| super::protocol("invalid output data"))?;
                    let bytes = STANDARD
                        .decode(data)
                        .map_err(|_| super::protocol("invalid base64 output"))?;
                    // Dropping the spinner erases it, so it never mixes with Pi's screen.
                    self.spinner = None;
                    // Only what reached the terminal counts as its state.
                    let mut written = 0;
                    let result = write_counted(self.tty, &bytes, IO_TIMEOUT, true, &mut written);
                    self.screen.feed(&bytes[..written]);
                    if std::mem::take(&mut self.screen.paste_disabled) {
                        self.input.end_paste();
                    }
                    result?;
                    if self.screen.focus_disabled && self.screen.between() {
                        self.enable_focus()?;
                    }
                    self.report_resume()?;
                }
                // A new session's extension starting, before its first output.
                Some("progress") => {
                    if frame["epoch"].as_u64() != Some(self.epoch) {
                        return Err(super::protocol("unexpected attachment epoch"));
                    }
                    let (Some(index), Some(name)) = (frame["index"].as_u64(), frame["name"].as_str()) else {
                        return Err(super::protocol("invalid progress"));
                    };
                    if let Some(spinner) = self.spinner.as_mut() {
                        let name: String = name.chars().filter(|c| !c.is_control()).collect();
                        spinner.step(format!("Loading extensions ({index}) · {name}"));
                    }
                }
                // How to resume the session has changed.
                Some("programResume") => {
                    if frame["epoch"].as_u64() != Some(self.epoch) {
                        return Err(super::protocol("unexpected attachment epoch"));
                    }
                    self.resume.set(&frame["command"]);
                    self.report_resume()?;
                }
                // The session's host crashed and was relaunched: later frames carry the new epoch.
                Some("grant") => {
                    self.epoch = frame["epoch"]
                        .as_u64()
                        .filter(|&epoch| epoch > self.epoch)
                        .ok_or_else(|| super::protocol("invalid attachment grant"))?
                }
                Some("exit") => {
                    // The session writes no more, so a sequence it left open stays so.
                    self.write_resume()?;
                    return frame["code"]
                        .as_u64()
                        .and_then(|code| u8::try_from(code).ok())
                        .ok_or_else(|| super::protocol("invalid exit code"));
                }
                Some("error") => return Err(super::broker_error(&frame)),
                Some("held") => {
                    let text = |key: &str| frame[key].as_str().filter(|text| !text.chars().any(char::is_control));
                    return Err(io::Error::other(Held {
                        number: frame["number"].as_u64(),
                        id: text("id").unwrap_or_default().to_owned(),
                        tty: text("tty").map(str::to_owned),
                        movable: frame["movable"] == true && text("id").is_some(),
                    }));
                }
                Some("taken") => {
                    let number = frame["number"]
                        .as_u64()
                        .ok_or_else(|| super::protocol("invalid session number"))?;
                    self.resume.clear();
                    self.write_resume()?;
                    return Err(io::Error::other(Taken(number)));
                }
                _ => return Err(super::protocol("unexpected attachment frame")),
            }
        }
    }

    /// Reports how to resume the session if that changed, once the session's output is between sequences: output that
    /// is not ends one soon, and this is called again after it.
    fn report_resume(&mut self) -> io::Result<()> {
        if self.screen.between() {
            self.write_resume()?;
        }
        Ok(())
    }

    fn write_resume(&mut self) -> io::Result<()> {
        match self.resume.take() {
            Some(report) => write_until(self.tty, report.as_bytes(), IO_TIMEOUT, true),
            None => Ok(()),
        }
    }

    fn enable_focus(&mut self) -> io::Result<()> {
        write_until(self.tty, ENABLE_FOCUS, IO_TIMEOUT, true)?;
        self.screen.focus_disabled = false;
        Ok(())
    }

    fn send_input(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.send(json!({"op":"input", "epoch":self.epoch, "data":STANDARD.encode(bytes)}))
    }

    fn terminal_input(&mut self, bytes: &[u8]) -> io::Result<()> {
        let events = self.input.feed(bytes);
        self.input_deadline = self.input.pending().then(|| Instant::now() + INPUT_PREFIX_WAIT);
        for event in events {
            match event {
                Input::Bytes(bytes) => self.send_input(&bytes)?,
                Input::Focus(focused) => {
                    self.send(json!({"op":"terminal-focus", "epoch":self.epoch, "focused":focused}))?;
                    if self.screen.pi_focus {
                        let report: &[u8] = if focused { b"\x1b[I" } else { b"\x1b[O" };
                        // Marked so the broker does not take Pi's own focus report for typing.
                        self.send(
                            json!({"op":"input", "epoch":self.epoch, "data":STANDARD.encode(report), "focus":true}),
                        )?;
                    }
                }
            }
        }
        Ok(())
    }
    fn send(&mut self, frame: serde_json::Value) -> io::Result<()> {
        write_until(&mut self.socket, &wire::encode(&frame)?, IO_TIMEOUT, true)
    }

    fn resize(&mut self) -> io::Result<()> {
        let mut size: libc::winsize = unsafe { std::mem::zeroed() };
        checked(unsafe { libc::ioctl(self.tty.as_raw_fd(), libc::TIOCGWINSZ, &mut size) })?;
        let next = (size.ws_col, size.ws_row);
        if next.0 != 0 && next.1 != 0 && next != self.size {
            self.send(json!({"op":"resize", "epoch":self.epoch, "cols":next.0, "rows":next.1}))?;
            self.size = next;
            if let Some(spinner) = self.spinner.as_mut() {
                spinner.resize(next.0);
            }
        }
        Ok(())
    }

    /// Job control: give the shell the terminal back and stop, keeping the session. Once continued, take the
    /// terminal again and have Pi set it up anew, at its current size. Without a shell to continue it, a
    /// stopped client would hold its session after its terminal closed (#165), so then it does not stop.
    fn suspend(&mut self) -> io::Result<()> {
        if !job_control() {
            return Ok(());
        }
        // Whatever the decoder was holding, such as a lone Esc, was typed before the stop.
        let held = self.input.flush();
        if !held.is_empty() {
            self.send_input(&held)?;
        }
        restore(self.tty, &self.saved, self.screen);
        checked(unsafe { libc::raise(libc::SIGSTOP) })?;
        set_termios(self.tty.as_raw_fd(), &raw_mode(&self.saved))?;
        // A paste's start also belongs to before the stop; its end will not come.
        self.input = Decoder::default();
        self.input_deadline = None;
        self.enable_focus()?;
        self.resume.again();
        self.report_resume()?;
        self.resize()?;
        self.send(json!({"op":"redraw", "epoch":self.epoch}))
    }
}

impl Read for Relay<'_> {
    fn read(&mut self, target: &mut [u8]) -> io::Result<usize> {
        loop {
            check_stop()?;
            if self
                .frame_started
                .is_some_and(|started| started.elapsed() >= IO_TIMEOUT)
            {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "incomplete broker frame"));
            }
            if SUSPEND.swap(false, Relaxed) {
                self.suspend()?;
            }
            if RESIZE.swap(false, Relaxed) {
                self.resize()?;
            }
            if let Some(spinner) = self.spinner.as_mut() {
                spinner.tick(Instant::now());
            }
            let mut fds = [poll_fd(&self.socket, libc::POLLIN), poll_fd(self.tty, libc::POLLIN)];
            poll_for(&mut fds, if self.input_deadline.is_some() { 10 } else { 100 })?;
            check_stop()?;
            if fds[1].revents != 0 {
                let mut bytes = [0; 8192];
                match self.tty.read(&mut bytes) {
                    Ok(0) => return Err(io::Error::new(io::ErrorKind::NotConnected, "terminal closed")),
                    Ok(count) => self.terminal_input(&bytes[..count])?,
                    // Interrupted: read in the background, whose SIGTTIN asks for a suspend.
                    Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
                    Err(e) if e.raw_os_error() == Some(libc::EIO) && fds[1].revents & libc::POLLHUP != 0 => {
                        return Err(io::Error::new(io::ErrorKind::NotConnected, "terminal hung up"));
                    }
                    Err(e) => return Err(e),
                }
            }
            if self.input_deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                self.input_deadline = None;
                let bytes = self.input.flush();
                self.send_input(&bytes)?;
            }
            if fds[0].revents != 0 {
                match self.socket.read(target) {
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                    Ok(count) => {
                        if count != 0 {
                            self.frame_started.get_or_insert_with(Instant::now);
                        }
                        return Ok(count);
                    }
                    Err(e) => return Err(e),
                }
            }
        }
    }
}

/// Whether a shell can continue this process once it stops: its parent is in the same session, in another
/// process group. Otherwise the process group is orphaned, as when a terminal app runs `light` directly, and
/// nothing sends the SIGCONT; not even the hangup when the terminal closes, which waits for it.
fn job_control() -> bool {
    let parent = unsafe { libc::getppid() };
    let group = unsafe { libc::getpgid(parent) };
    group != -1 && group != unsafe { libc::getpgrp() } && unsafe { libc::getsid(parent) == libc::getsid(0) }
}

fn write_until(fd: &mut (impl Write + AsRawFd), bytes: &[u8], timeout: Duration, stop: bool) -> io::Result<()> {
    write_counted(fd, bytes, timeout, stop, &mut 0)
}

/// write_until, adding to `written` what was written, also when it fails partway.
fn write_counted(
    fd: &mut (impl Write + AsRawFd),
    mut bytes: &[u8],
    timeout: Duration,
    stop: bool,
    written: &mut usize,
) -> io::Result<()> {
    let deadline = Instant::now() + timeout;
    while !bytes.is_empty() {
        if stop {
            check_stop()?;
        }
        if Instant::now() >= deadline {
            return Err(io::Error::new(io::ErrorKind::TimedOut, "attachment output stalled"));
        }
        match fd.write(bytes) {
            Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
            Ok(count) => {
                *written += count;
                bytes = &bytes[count..];
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => poll(&mut [poll_fd(fd, libc::POLLOUT)])?,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub(super) fn check_stop() -> io::Result<()> {
    if STOP.load(Relaxed) == 0 {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::ConnectionAborted,
            "attachment interrupted",
        ))
    }
}

fn poll_fd(fd: &impl AsRawFd, events: libc::c_short) -> libc::pollfd {
    libc::pollfd {
        fd: fd.as_raw_fd(),
        events,
        revents: 0,
    }
}

fn poll(fds: &mut [libc::pollfd]) -> io::Result<()> {
    poll_for(fds, 100)
}

fn poll_for(fds: &mut [libc::pollfd], timeout_ms: i32) -> io::Result<()> {
    match checked(unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) }) {
        Err(e) if e.kind() == io::ErrorKind::Interrupted => Ok(()),
        result => result,
    }
}

fn checked(result: libc::c_int) -> io::Result<()> {
    if result < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::AlternateScreen;

    #[test]
    fn alternate_screen_follows_mode_changes_split_across_frames() {
        let mut screen = AlternateScreen::default();
        screen.feed(b"text\x1b[?2004h\x1b[?10");
        assert_eq!(screen.on, None);
        screen.feed(b"49h");
        assert_eq!(screen.on, Some(1049), "a mode change split across frames");
        screen.feed(b"\x1b[?2004;1049");
        screen.feed(b"l");
        assert_eq!(screen.on, None, "a mode among others");
        for (mode, on) in [
            (&b"\x1b[?1047h"[..], Some(1047)),
            (b"\x1b[?47l", None),
            (b"\x1b[?47h", Some(47)),
            (b"\x1b[?01049h", Some(1049)),
        ] {
            screen.feed(mode);
            assert_eq!(screen.on, on, "{mode:?}");
        }
        screen.feed(b"\x1b[1049l\x1b[?10491l\x1b]0;?1049l\x07\x1b[?1049\x18l");
        assert_eq!(
            screen.on,
            Some(1049),
            "not DEC private, other modes, text and cancelled sequences leave it alone"
        );
        screen.feed(b"\x1b[?1049\x1b[?1049l");
        assert_eq!(screen.on, None, "an escape restarts the sequence");
    }

    #[test]
    fn output_is_between_sequences_only_once_each_has_ended() {
        let long = format!("\x1b[{}m", "38;2;255;255;255;".repeat(8));
        for text in [
            "\x1b[1;31m",
            "\x1b(B",
            "\x1b]0;title\x07",
            "\x1b]8;;https://x\x1b\\",
            "\x1b7",
            "é",
            "表",
            "🎉",
            &long,
        ] {
            let mut screen = AlternateScreen::default();
            let (last, first) = text.as_bytes().split_last().unwrap();
            for byte in first {
                screen.feed(&[*byte]);
                assert!(!screen.between(), "partway through {text:?}");
            }
            screen.feed(&[*last]);
            assert!(screen.between(), "after {text:?}");
        }
        let mut screen = AlternateScreen::default();
        screen.feed(b"\x1b]0;cut off\x1b[?1049h");
        assert!(screen.between(), "an escape sequence ends a string cut off");
        assert_eq!(screen.on, Some(1049), "and counts itself");
        let mut screen = AlternateScreen::default();
        screen.feed(format!("\x1b[?{}1049h", "0;".repeat(40)).as_bytes());
        assert_eq!(screen.on, None, "too long for a mode change");
    }

    #[test]
    fn reset_leaves_the_alternate_screen_only_if_the_session_is_on_it() {
        let mut screen = AlternateScreen::default();
        screen.feed(b"To resume this session:\n");
        assert_eq!(screen.reset(), super::RESET, "the normal screen keeps its cursor");
        screen.feed(b"\x1b[?1049h\x1b[2J");
        assert!(screen.reset().ends_with(b"\x1b[?1049l"));
        screen.feed(b"\x1b[?1049l\x1b[?1047h");
        assert!(screen.reset().ends_with(b"\x1b[?1047l"), "by the mode it entered with");
        screen.feed(b"\x1b[?1047l");
        assert_eq!(screen.reset(), super::RESET);
    }
}
