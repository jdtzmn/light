//! The line `light` shows on the terminal while a new session starts, until Pi draws its first frame.
use std::io::Write;
use std::time::{Duration, Instant};
use unicode_width::UnicodeWidthChar;

/// A start faster than this shows nothing, so a quick one never flickers.
pub(super) const DELAY: Duration = Duration::from_millis(250);
const FRAME: Duration = Duration::from_millis(100);
const FRAMES: [char; 10] = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const CLEAR: &str = "\r\x1b[2K";

pub(super) struct Spinner<W: Write> {
    out: W,
    started: Instant,
    /// Columns the line may use; a wrapped line could not be cleared with one erase.
    width: usize,
    step: String,
    /// The line on screen, empty while none is.
    shown: String,
    done: bool,
}

impl<W: Write> Spinner<W> {
    pub fn new(out: W, started: Instant, width: u16, step: &str) -> Self {
        Self {
            out,
            started,
            width: width.into(),
            step: step.into(),
            shown: String::new(),
            done: false,
        }
    }

    pub fn step(&mut self, step: String) {
        self.step = step;
    }

    /// The terminal's new width, for the next draw. shortcut: a line already drawn that a reflowing terminal
    /// wraps when narrowed keeps its upper row; erasing rows above could take the shell's, so it stays.
    pub fn resize(&mut self, width: u16) {
        self.width = width.into();
    }

    /// Draws the current frame once the delay has passed; best effort, as it is only a hint.
    pub fn tick(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.started);
        if self.done || elapsed < DELAY {
            return;
        }
        let frame = FRAMES[(elapsed.as_millis() / FRAME.as_millis()) as usize % FRAMES.len()];
        let mut columns = 0;
        let line: String = format!("{frame} {}", self.step)
            .chars()
            .take_while(|c| {
                columns += c.width().unwrap_or(0);
                columns < self.width
            })
            .collect();
        if line != self.shown {
            let _ = write!(self.out, "{CLEAR}{line}").and_then(|()| self.out.flush());
            self.shown = line;
        }
    }

    /// Erases the line until the next tick, to make room for a message.
    pub fn clear(&mut self) {
        if !self.shown.is_empty() {
            let _ = self.out.write_all(CLEAR.as_bytes()).and_then(|()| self.out.flush());
            self.shown.clear();
        }
    }

    /// Erases the line for good, before anything else is written to the terminal.
    pub fn finish(&mut self) {
        self.clear();
        self.done = true;
    }
}

impl<W: Write> Drop for Spinner<W> {
    fn drop(&mut self) {
        self.finish();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(spinner: &mut Spinner<Vec<u8>>) -> String {
        String::from_utf8(std::mem::take(&mut spinner.out)).unwrap()
    }

    #[test]
    fn a_fast_start_writes_nothing() {
        let start = Instant::now();
        let mut spinner = Spinner::new(Vec::new(), start, 80, "Starting light…");
        spinner.tick(start + DELAY - Duration::from_millis(1));
        spinner.finish();
        assert_eq!(written(&mut spinner), "");
    }

    #[test]
    fn a_slow_start_shows_each_step_then_clears() {
        let start = Instant::now();
        let mut spinner = Spinner::new(Vec::new(), start, 80, "Starting light…");
        spinner.tick(start + DELAY);
        assert_eq!(written(&mut spinner), "\r\x1b[2K⠹ Starting light…");
        // Nothing changed: nothing is rewritten.
        spinner.tick(start + DELAY + Duration::from_millis(10));
        assert_eq!(written(&mut spinner), "");
        spinner.step("Loading extensions (2) · billion-context".into());
        spinner.tick(start + DELAY + FRAME);
        assert_eq!(
            written(&mut spinner),
            "\r\x1b[2K⠸ Loading extensions (2) · billion-context"
        );
        spinner.finish();
        assert_eq!(written(&mut spinner), "\r\x1b[2K");
        spinner.tick(start + DELAY * 4);
        assert_eq!(written(&mut spinner), "");
    }

    #[test]
    fn the_line_fits_the_terminal() {
        let start = Instant::now();
        let mut spinner = Spinner::new(Vec::new(), start, 10, "Starting light…");
        spinner.tick(start + DELAY);
        assert_eq!(written(&mut spinner), "\r\x1b[2K⠹ Startin");
    }

    #[test]
    fn the_line_fits_by_display_width_and_follows_resizes() {
        let start = Instant::now();
        let mut spinner = Spinner::new(Vec::new(), start, 12, "Loading 拡張機能");
        spinner.tick(start + DELAY);
        // Each of these characters takes two columns; "⠹ Loading " takes 10 of the 11 the line may use.
        assert_eq!(written(&mut spinner), "\r\x1b[2K⠹ Loading ");
        spinner.resize(15);
        spinner.tick(start + DELAY);
        assert_eq!(written(&mut spinner), "\r\x1b[2K⠹ Loading 拡張");
    }
}
