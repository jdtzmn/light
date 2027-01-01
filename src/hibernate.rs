//! Hibernation's rules, with no I/O: when an idle session is ended to free its memory, which input resumes it, and how
//! its pane looks meanwhile.
//!
//! A hibernated session has no host. lightd keeps its number, name, terminal and the way to reopen it, and its pane
//! keeps the last frame Pi drew, dimmed, with a line saying how to resume. The first key reopens it from its session
//! file and is not sent on: it is the user saying "resume", not text for Pi. What the terminal sends by itself (focus
//! and mouse reports, key releases, answers to queries) is not a key and resumes nothing.
//!
//! The broker carries this out (src/broker/hibernation.rs), through the relocation engine (src/relocate.rs).

use std::time::{Duration, Instant};

use unicode_width::UnicodeWidthChar;

use crate::idle::{Activity, Purpose};

/// How long a session is idle before it hibernates.
pub const IDLE: Duration = Duration::from_secs(8 * 60 * 60);
/// How long a session whose last turn failed is idle before it hibernates: an error is often left behind.
pub const ERRORED: Duration = Duration::from_secs(60 * 60);

/// What the pane's last line says while the session is hibernated.
pub const PROMPT: &str = "Hibernated, press any key to resume";
/// What the pane's last line says while the session reopens.
pub const RESUMING: &str = "Resuming…";

/// When sessions hibernate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Thresholds {
    pub idle: Duration,
    pub errored: Duration,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            idle: IDLE,
            errored: ERRORED,
        }
    }
}

/// Whether a session doing `activity` is due to hibernate at `now`. Work it left running keeps it awake: ending the
/// host would lose it. A busy word from the host that has lapsed reads as idle here; the host's own answer to the
/// relocation probe is asked before anything ends, and it refuses if the session is not between turns.
pub fn due(activity: &Activity, now: Instant, thresholds: Thresholds) -> bool {
    let threshold = if activity.errored() {
        thresholds.errored.min(thresholds.idle)
    } else {
        thresholds.idle
    };
    activity.is_idle_to(Purpose::End, now, threshold)
}

/// Whether input from a hibernated session's terminal is a key the user pressed (or text pasted), which resumes it.
/// Focus reports, mouse motion, scrolling and button releases, kitty key releases and the terminal's answers to queries
/// are not. An escape sequence cut off at the end is not a key either: the rest is on its way.
pub fn wakes(input: &[u8]) -> bool {
    scan(input).is_none()
}

/// `None` when `input` holds a key; else where the escape sequence cut off at its end begins (its length if none
/// is), so the caller can read that sequence again with the rest of it.
pub fn scan(input: &[u8]) -> Option<usize> {
    let mut at = 0;
    while at < input.len() {
        if input[at] != 0x1b {
            return None;
        }
        match sequence(&input[at..]) {
            Sequence::Key => return None,
            Sequence::Report(length) => at += length,
            Sequence::Partial => return Some(at),
        }
    }
    Some(input.len())
}

enum Sequence {
    /// A key, or text: resumes.
    Key,
    /// Something the terminal sent by itself, this many bytes long.
    Report(usize),
    /// Cut off.
    Partial,
}

/// Reads the escape sequence at the start of `input` (which starts with ESC).
fn sequence(input: &[u8]) -> Sequence {
    match input.get(1) {
        // A lone escape is the Escape key.
        None => Sequence::Key,
        Some(b'[') => csi(input),
        // OSC, DCS and APC: colour, capability and graphics answers, up to BEL or ST.
        Some(b']' | b'P' | b'_') => {
            for index in 2..input.len() {
                match input[index] {
                    0x07 => return Sequence::Report(index + 1),
                    0x1b if input.get(index + 1) == Some(&b'\\') => return Sequence::Report(index + 2),
                    0x1b if index + 1 == input.len() => return Sequence::Partial,
                    _ => {}
                }
            }
            Sequence::Partial
        }
        // Alt with a key, SS3 keys (arrows, F1–F4), and the rest.
        Some(_) => Sequence::Key,
    }
}

fn csi(input: &[u8]) -> Sequence {
    // X10 mouse: CSI M and three bytes, the first the button plus 32.
    if input.get(2) == Some(&b'M') {
        return match input.get(3) {
            Some(&button) if input.len() >= 6 => mouse(button.wrapping_sub(32), b'M', 6),
            _ => Sequence::Partial,
        };
    }
    let Some(end) = input[2..].iter().position(|byte| (0x40..=0x7e).contains(byte)) else {
        return Sequence::Partial;
    };
    let length = 2 + end + 1;
    let params = &input[2..2 + end];
    let last = input[2 + end];
    match (params.first(), last) {
        // Focus in and out.
        (None, b'I' | b'O') => Sequence::Report(length),
        // Bracketed paste: pasted text resumes like a key.
        (_, b'~') if params == b"200" => Sequence::Key,
        // SGR mouse: CSI < button ; x ; y, M for a press or motion and m for a release.
        (Some(b'<'), b'M' | b'm') => {
            let button = params[1..]
                .split(|&byte| byte == b';')
                .next()
                .and_then(|value| std::str::from_utf8(value).ok()?.parse::<u32>().ok());
            match button {
                Some(button) => mouse(u8::try_from(button).unwrap_or(u8::MAX), last, length),
                None => Sequence::Key,
            }
        }
        // Answers: device attributes (CSI ? … c, CSI > … c), mode and keyboard-flag reports (CSI ? … $y, CSI ? … u),
        // cursor and status reports (CSI ? … R, CSI ? … n), XTVERSION-style (CSI > … ).
        (Some(b'?' | b'>' | b'='), _) => Sequence::Report(length),
        // Status (CSI 0 n) and window reports (CSI 4 ; h ; w t).
        (_, b'n' | b't') => Sequence::Report(length),
        // Kitty keys: CSI code ; modifiers:event … with event 3 for a release (2 is a repeat, which is a key).
        _ if release(params) => Sequence::Report(length),
        _ => Sequence::Key,
    }
}

/// A mouse report whose button byte is `button` (without X10's offset): motion and the wheel are no keys, and
/// neither is a release; a press is.
fn mouse(button: u8, last: u8, length: usize) -> Sequence {
    let motion = button & 32 != 0;
    let wheel = button & 64 != 0;
    // X10 reports a release as button 3.
    let release = last == b'm' || (last == b'M' && length == 6 && button & 3 == 3 && !wheel);
    if motion || wheel || release {
        Sequence::Report(length)
    } else {
        Sequence::Key
    }
}

/// A kitty keyboard protocol key release: the second parameter's event type is 3.
fn release(params: &[u8]) -> bool {
    params
        .split(|&byte| byte == b';')
        .nth(1)
        .and_then(|modifiers| modifiers.split(|&byte| byte == b':').nth(1))
        == Some(b"3")
}

/// What to write to paint a hibernated pane of `columns` × `rows`: the last frame, dimmed and cut to fit, with `line`
/// at the bottom, cursor hidden. Lines wider than the pane are cut, not wrapped (autowrap is off until the session
/// reopens: `restore`).
pub fn paint(frame: &[String], columns: u16, rows: u16, line: &str) -> Vec<u8> {
    let (columns, rows) = (usize::from(columns.max(1)), usize::from(rows.max(1)));
    let mut out = String::from("\x1b[0m\x1b[?25l\x1b[?7l\x1b[H\x1b[2J");
    // The frame's top lines go when the pane is shorter: the bottom, where the prompt and editor are, stays.
    let shown = rows - 1;
    let skip = frame.len().saturating_sub(shown);
    for (row, text) in frame.iter().skip(skip).enumerate() {
        out.push_str(&format!("\x1b[{};1H\x1b[2m", row + 1));
        out.push_str(&dim(text));
        out.push_str("\x1b[0m");
    }
    out.push_str(&format!("\x1b[{rows};1H\x1b[2K\x1b[1m{}\x1b[0m", cut(line, columns)));
    out.into_bytes()
}

/// What to write before a hibernated session's host draws again: what `paint` set, put back.
pub fn restore() -> &'static [u8] {
    b"\x1b[0m\x1b[?7h\x1b[?25h\x1b[H\x1b[2J"
}

/// A line as drawn, faint: every style change is followed by faint again, since a reset (SGR 0) or a change of
/// intensity (SGR 1, 22) would end it. Control characters other than escape sequences are dropped.
fn dim(line: &str) -> String {
    let mut out = String::with_capacity(line.len() + 16);
    let mut chars = line.char_indices().peekable();
    while let Some((start, char)) = chars.next() {
        if char == '\x1b' {
            let rest = &line[start..];
            let length = escape_length(rest);
            let escape = &rest[..length];
            out.push_str(escape);
            if escape.starts_with("\x1b[") && escape.ends_with('m') {
                out.push_str("\x1b[2m");
            }
            while chars.peek().is_some_and(|(index, _)| *index < start + length) {
                chars.next();
            }
        } else if !char.is_control() {
            out.push(char);
        }
    }
    out
}

/// The length in bytes of the escape sequence at the start of `text`: CSI up to its final byte, OSC, DCS and APC up to
/// BEL or ST, anything else two characters. A sequence cut off takes the rest.
fn escape_length(text: &str) -> usize {
    let bytes = text.as_bytes();
    match bytes.get(1) {
        Some(b'[') => bytes[2..]
            .iter()
            .position(|byte| (0x40..=0x7e).contains(byte))
            .map_or(bytes.len(), |end| end + 3),
        Some(b']' | b'P' | b'_') => {
            let mut index = 2;
            while index < bytes.len() {
                match bytes[index] {
                    0x07 => return index + 1,
                    0x1b if bytes.get(index + 1) == Some(&b'\\') => return index + 2,
                    _ => index += 1,
                }
            }
            bytes.len()
        }
        Some(_) => 1 + text[1..].chars().next().map_or(0, char::len_utf8),
        None => 1,
    }
}

/// `text` cut to `columns` cells.
fn cut(text: &str, columns: usize) -> String {
    let mut width = 0;
    text.chars()
        .take_while(|char| {
            width += char.width().unwrap_or(0);
            width <= columns
        })
        .collect()
}

/// How long a session was hibernated, for the notice it reopens with.
pub fn slept(duration: Duration) -> String {
    let minutes = duration.as_secs() / 60;
    match minutes {
        0 => "under a minute".into(),
        1 => "1 minute".into(),
        2..60 => format!("{minutes} minutes"),
        _ => {
            let hours = (minutes + 30) / 60;
            if hours == 1 {
                "1 hour".into()
            } else {
                format!("{hours} hours")
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::idle::{Event, State, Update};

    #[test]
    fn keys_and_pastes_resume() {
        for input in [
            &b"a"[..],
            b"\r",
            b"\x1b",
            b"\x1b[A",
            b"\x1bOP",
            b"\x1bx",
            b"\x1b[97u",
            b"\x1b[97;5u",
            b"\x1b[97;1:1u",
            b"\x1b[97;1:2u",
            b"\x1b[3~",
            b"\x1b[200~text\x1b[201~",
            b"\x1b[<0;10;5M",
            b"\x1b[M !!",
            b"\x1b[Ix",
            b"\xc3\xa9",
        ] {
            assert!(wakes(input), "{input:?}");
        }
    }

    #[test]
    fn what_the_terminal_sends_by_itself_does_not() {
        for input in [
            &b""[..],
            b"\x1b[I",
            b"\x1b[O",
            b"\x1b[I\x1b[O",
            b"\x1b[97;1:3u",
            b"\x1b[97;5:3u",
            b"\x1b[1;1:3A",
            b"\x1b[<35;10;5M",
            b"\x1b[<64;10;5M",
            b"\x1b[<65;10;5M",
            b"\x1b[<0;10;5m",
            b"\x1b[M#!!",
            b"\x1b[MC!!",
            b"\x1b[M`!!",
            b"\x1b[?62;22c",
            b"\x1b[>1;10;0c",
            b"\x1b[?1u",
            b"\x1b[?2004;1$y",
            b"\x1b[0n",
            b"\x1b[4;600;800t",
            b"\x1b]11;rgb:0000/0000/0000\x07",
            b"\x1b]10;rgb:ffff/ffff/ffff\x1b\\",
            b"\x1bP1+r544e\x1b\\",
            b"\x1b_Gi=1;OK\x1b\\",
            // Cut off: the rest comes in the next frame.
            b"\x1b[",
            b"\x1b[<35;10",
            b"\x1b]11;rgb:00",
            b"\x1b[M",
        ] {
            assert!(!wakes(input), "{input:?}");
        }
    }

    #[test]
    fn a_cut_off_sequence_is_where_the_next_frame_goes_on() {
        assert_eq!(scan(b"\x1b[I\x1b[<35;10"), Some(3));
        assert_eq!(scan(b"\x1b[I"), Some(3));
        assert_eq!(scan(b"x\x1b["), None);
        // Its end, read alone, would be text.
        assert!(wakes(b";5M"));
        assert!(!wakes(b"\x1b[<35;10;5M"));
    }

    #[test]
    fn a_key_after_reports_resumes() {
        assert!(wakes(b"\x1b[I\x1b[<35;1;1Mq"));
        assert!(wakes(b"\x1b[97;1:3u\x1b[98u"));
    }

    #[test]
    fn the_frame_is_dimmed_cut_and_ends_with_the_prompt() {
        let frame = vec!["one".to_string(), "\x1b[1mtwo\x1b[0m end".into(), "three\x07".into()];
        let painted = String::from_utf8(paint(&frame, 20, 3, PROMPT)).unwrap();
        // Two rows for the frame: its first line goes.
        assert!(!painted.contains("one"));
        assert!(painted.contains("\x1b[1;1H\x1b[2m\x1b[1m\x1b[2mtwo\x1b[0m\x1b[2m end\x1b[0m"));
        assert!(painted.contains("\x1b[2;1H\x1b[2mthree\x1b[0m"));
        assert!(painted.ends_with("\x1b[3;1H\x1b[2K\x1b[1mHibernated, press an\x1b[0m"));
        assert!(painted.starts_with("\x1b[0m\x1b[?25l\x1b[?7l"));
    }

    #[test]
    fn links_and_unknown_escapes_pass_through_whole() {
        let line = "\x1b]8;;https://x\x07link\x1b]8;;\x07 \x1b(B\x1b[38;5;1mred";
        assert_eq!(
            dim(line),
            "\x1b]8;;https://x\x07link\x1b]8;;\x07 \x1b(B\x1b[38;5;1m\x1b[2mred"
        );
        assert_eq!(dim("cut \x1b[3"), "cut \x1b[3");
    }

    #[test]
    fn a_tiny_pane_still_shows_the_prompt() {
        let painted = String::from_utf8(paint(&["frame".into()], 0, 0, "Hibernated")).unwrap();
        assert!(!painted.contains("frame"));
        assert!(painted.ends_with("\x1b[1;1H\x1b[2K\x1b[1mH\x1b[0m"));
    }

    #[test]
    fn durations_read_as_people_say_them() {
        assert_eq!(slept(Duration::from_secs(20)), "under a minute");
        assert_eq!(slept(Duration::from_secs(60)), "1 minute");
        assert_eq!(slept(Duration::from_secs(59 * 60)), "59 minutes");
        assert_eq!(slept(Duration::from_secs(80 * 60)), "1 hour");
        assert_eq!(slept(Duration::from_secs(9 * 3600 + 100)), "9 hours");
    }

    fn fed(at: Instant, errored: bool, tasks: u32) -> Activity {
        let mut activity = Activity::new(at);
        let state = State {
            errored,
            tasks,
            ..State::default()
        };
        activity.apply(
            at,
            Event::Host(Update {
                epoch: 1,
                seq: 1,
                state,
            }),
        );
        activity
    }

    #[test]
    fn a_session_hibernates_after_eight_hours_or_one_with_an_error_and_never_with_tasks() {
        let start = Instant::now();
        let thresholds = Thresholds::default();
        let idle = fed(start, false, 0);
        assert!(!due(&idle, start + Duration::from_secs(7 * 3600), thresholds));
        assert!(due(&idle, start + IDLE, thresholds));
        let errored = fed(start, true, 0);
        assert!(!due(&errored, start + Duration::from_secs(59 * 60), thresholds));
        assert!(due(&errored, start + ERRORED, thresholds));
        // The host repeats its busy word while tasks run; the lease that would let a silent one lapse never does.
        let mut tasks = fed(start, false, 1);
        let late = start + IDLE * 3;
        let state = State {
            tasks: 1,
            ..State::default()
        };
        tasks.apply(
            late,
            Event::Host(Update {
                epoch: 1,
                seq: 2,
                state,
            }),
        );
        assert!(!due(&tasks, late, thresholds));
    }
}
