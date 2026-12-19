//! Idle detection: is a session doing anything, and since when has it not?
//!
//! Napping, relocating a session at an idle point, recycling a shard, hibernation and upgrades all ask the same
//! question, so it lives here on its own. The module is pure: it does no I/O, reads no clock (every call takes
//! the `Instant` it happens at) and knows nothing of sessions, hosts or terminals. Callers feed it [`Event`]s as
//! they observe them and ask it questions.
//!
//! A session is **busy** while any of these holds, however long it has been since anything was drawn:
//!
//! - an agent turn is running ([`Event::TurnStarted`] without [`Event::TurnEnded`]),
//! - a tool is running (starts minus ends, see [`Event::ToolStarted`]),
//! - background work the session still waits on is running ([`Event::Background`]).
//!
//! Otherwise it is **idle** once `threshold` has passed since its last **activity**. Activity is:
//!
//! - the user typing ([`Event::Input`]),
//! - output that shows something ([`Output::Visible`]),
//! - the end of busy (the session just finished something, so the quiet period starts then),
//! - a new session, an error or a restart ([`Event::Errored`], [`Event::Restarted`]).
//!
//! Output that [`Output::Cosmetic`] only redraws what is on screen (the status line, a footer or a widget
//! rewritten with the same text, a cursor hide) is **not** activity: an extension that sets its status every
//! second must not keep a session from napping. [`Idle::output`] classifies raw terminal bytes.
//!
//! # Using it
//!
//! ```text
//! let mut idle = Idle::new(now, Duration::from_secs(60));
//! idle.input(now);                              // the user typed
//! idle.output(now, bytes);                      // Pi wrote to the terminal
//! idle.apply(now, Event::ToolStarted);          // a host reported a tool
//! idle.is_idle(now);                            // can the session be napped or moved?
//! idle.quiet_since();                           // when did it last do anything? None while busy
//! idle.due();                                   // when it becomes idle if nothing happens; None while busy
//! if let Some(Transition::Idle) = idle.poll(now) { /* it just went idle */ }
//! ```
//!
//! Transitions are edge-triggered and returned by every call that can cause one: [`Idle::apply`], [`Idle::input`],
//! [`Idle::output`] and [`Idle::poll`]. Time alone moves a session from busy to idle, so call `poll` when
//! [`Idle::due`] passes. An event stamped at exactly the instant the threshold is reached wins: the session is not
//! idle at `due` if activity happens at `due`, because the event is applied before the question is asked.

use std::time::{Duration, Instant};

/// What happened to a session. Hosts report the turn and tool events; lightd observes input and output itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Event {
    /// The agent began a turn.
    TurnStarted,
    /// The turn ended, whether it completed or was aborted.
    TurnEnded,
    /// A tool began running. Tools nest, and end in any order; each start needs an end.
    ToolStarted,
    /// A tool ended. An end with no start open is ignored.
    ToolEnded,
    /// How many background tasks the session is waiting on now. A level, not a change: `Background(0)` clears it.
    Background(u32),
    /// The user typed, resized or came back to the pane: whatever the host draws next is wanted.
    Input,
    /// Pi wrote to the terminal.
    Output(Output),
    /// The session errored. Its turn and tools are over and it waits for the user, so it is not busy; the error
    /// is activity, so the quiet period starts at it.
    Errored,
    /// The host behind the session was restarted or replaced: nothing it was doing survives, and the new host is
    /// fresh, so the quiet period starts over.
    Restarted,
}

/// What a write to the terminal changed on screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Output {
    /// Text appeared.
    Visible,
    /// Only escape sequences and control characters: a redraw that shows nothing new.
    Cosmetic,
}

/// An edge in whether a session is idle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Transition {
    /// Nothing is running and the threshold has passed since the last activity.
    Idle,
    /// Something happened to a session that was idle, or the idle session became busy.
    Busy,
}

/// The idle state of one session.
#[derive(Clone, Debug)]
pub struct Idle {
    threshold: Duration,
    last_activity: Instant,
    turn: bool,
    tools: u32,
    background: u32,
    /// What the last call reported, so each call returns only an edge.
    idle: bool,
    screen: Screen,
}

impl Idle {
    /// A session that starts now: not idle until `threshold` passes with nothing happening.
    pub fn new(now: Instant, threshold: Duration) -> Self {
        Self {
            threshold,
            last_activity: now,
            turn: false,
            tools: 0,
            background: 0,
            idle: false,
            screen: Screen::default(),
        }
    }

    /// Applies an event that happened at `now`; returns the edge it caused, if any.
    pub fn apply(&mut self, now: Instant, event: Event) -> Option<Transition> {
        let was_busy = self.busy();
        match event {
            Event::TurnStarted => self.turn = true,
            Event::TurnEnded => self.turn = false,
            Event::ToolStarted => self.tools = self.tools.saturating_add(1),
            Event::ToolEnded => self.tools = self.tools.saturating_sub(1),
            Event::Background(count) => self.background = count,
            Event::Input | Event::Output(Output::Visible) => self.stamp(now),
            Event::Output(Output::Cosmetic) => {}
            Event::Errored => {
                self.turn = false;
                self.tools = 0;
                self.stamp(now);
            }
            Event::Restarted => {
                self.turn = false;
                self.tools = 0;
                self.background = 0;
                self.screen = Screen::default();
                self.stamp(now);
            }
        }
        if was_busy && !self.busy() {
            self.stamp(now);
        }
        self.settle(now)
    }

    /// The user typed.
    pub fn input(&mut self, now: Instant) -> Option<Transition> {
        self.apply(now, Event::Input)
    }

    /// Pi wrote `bytes` to the terminal: classifies them (a sequence split across calls is followed) and applies
    /// the result.
    pub fn output(&mut self, now: Instant, bytes: &[u8]) -> Option<Transition> {
        let output = self.screen.classify(bytes);
        self.apply(now, Event::Output(output))
    }

    /// Time has passed: reports the edge to idle if the threshold has been reached since the last call.
    pub fn poll(&mut self, now: Instant) -> Option<Transition> {
        self.settle(now)
    }

    /// Changes how long a quiet session takes to become idle. Timed from its last activity, so it can make an
    /// idle session busy again (a longer threshold) or idle (a shorter one): call [`Idle::poll`] afterwards.
    pub fn set_threshold(&mut self, threshold: Duration) {
        self.threshold = threshold;
    }

    /// The threshold now in force.
    pub fn threshold(&self) -> Duration {
        self.threshold
    }

    /// Whether something is running: a turn, a tool or background work, however long ago anything was drawn.
    pub fn busy(&self) -> bool {
        self.turn || self.tools > 0 || self.background > 0
    }

    /// Whether the session is idle at `now`: nothing is running and `threshold` has passed since its last
    /// activity. Exactly `threshold` after counts.
    pub fn is_idle(&self, now: Instant) -> bool {
        !self.busy() && now >= self.last_activity + self.threshold
    }

    /// When the session last did anything; `None` while something is running, since it is doing something now.
    /// An idle session has been idle since `quiet_since() + threshold`.
    pub fn quiet_since(&self) -> Option<Instant> {
        (!self.busy()).then_some(self.last_activity)
    }

    /// When the session becomes idle if nothing else happens; `None` while something is running, for then
    /// time alone will not do it.
    pub fn due(&self) -> Option<Instant> {
        (!self.busy()).then(|| self.last_activity + self.threshold)
    }

    fn stamp(&mut self, now: Instant) {
        // A clock that steps back must not push the quiet period into the past.
        self.last_activity = self.last_activity.max(now);
    }

    fn settle(&mut self, now: Instant) -> Option<Transition> {
        let idle = self.is_idle(now);
        if idle == self.idle {
            return None;
        }
        self.idle = idle;
        Some(if idle { Transition::Idle } else { Transition::Busy })
    }
}

/// Tells output that shows text from output that only redraws. It follows escape sequences across reads, so a
/// sequence split between two reads does not pass for text.
#[derive(Clone, Copy, Debug, Default)]
struct Screen {
    state: Scan,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Scan {
    #[default]
    Text,
    /// After ESC.
    Esc,
    /// Inside CSI (`ESC [`), until its final byte.
    Csi,
    /// Inside a string (OSC, DCS, ...), until BEL or ST.
    Str,
    /// After ESC inside a string: `\` ends it.
    StrEsc,
}

impl Screen {
    fn classify(&mut self, bytes: &[u8]) -> Output {
        let mut visible = false;
        for &byte in bytes {
            self.state = match (self.state, byte) {
                (Scan::Text, 0x1b) => Scan::Esc,
                (Scan::Text, 0x00..=0x1f | 0x7f) => Scan::Text,
                (Scan::Text, _) => {
                    visible = true;
                    Scan::Text
                }
                (Scan::Esc, b'[') => Scan::Csi,
                (Scan::Esc, b']' | b'P' | b'X' | b'^' | b'_') => Scan::Str,
                (Scan::Esc, 0x1b) => Scan::Esc,
                // Two-byte sequences (ESC 7, ESC M, ...) are not text either.
                (Scan::Esc, _) => Scan::Text,
                (Scan::Csi, 0x40..=0x7e) => Scan::Text,
                (Scan::Csi, 0x1b) => Scan::Esc,
                (Scan::Csi, _) => Scan::Csi,
                (Scan::Str, 0x07) => Scan::Text,
                (Scan::Str, 0x1b) => Scan::StrEsc,
                (Scan::Str, _) => Scan::Str,
                (Scan::StrEsc, b'\\') => Scan::Text,
                (Scan::StrEsc, _) => Scan::Str,
            };
        }
        if visible { Output::Visible } else { Output::Cosmetic }
    }
}

#[cfg(test)]
mod tests {
    use super::{Event, Idle, Output, Transition};
    use std::time::{Duration, Instant};

    const THRESHOLD: Duration = Duration::from_secs(60);

    /// A clock the tests move by hand.
    struct Clock(Instant);

    impl Clock {
        fn new() -> Self {
            Self(Instant::now())
        }
        fn at(&self, seconds: u64) -> Instant {
            self.0 + Duration::from_secs(seconds)
        }
    }

    /// One step of a scripted session: what happens, at which second, and the edge it must cause.
    #[derive(Clone, Copy)]
    enum Step {
        Event(u64, Event, Option<Transition>),
        Bytes(u64, &'static [u8], Option<Transition>),
        Poll(u64, Option<Transition>),
        Idle(u64, bool),
        Due(Option<u64>),
    }
    use Step::{Bytes, Due, Event as Ev, Idle as IsIdle, Poll};
    use Transition::{Busy, Idle as Idles};

    const REDRAW: &[u8] = b"\x1b[?2026h\x1b[26;1H\x1b[?25l\x1b[?2026l";

    fn run(name: &str, steps: &[Step]) {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        for (number, step) in steps.iter().enumerate() {
            let at = format!("{name}, step {number}");
            match *step {
                Step::Event(second, event, edge) => {
                    assert_eq!(idle.apply(clock.at(second), event), edge, "{at}: {event:?} at {second}");
                }
                Step::Bytes(second, bytes, edge) => {
                    assert_eq!(idle.output(clock.at(second), bytes), edge, "{at}: output at {second}");
                }
                Step::Poll(second, edge) => assert_eq!(idle.poll(clock.at(second)), edge, "{at}: poll at {second}"),
                Step::Idle(second, expected) => {
                    assert_eq!(idle.is_idle(clock.at(second)), expected, "{at}: idle at {second}");
                }
                Step::Due(second) => assert_eq!(idle.due(), second.map(|s| clock.at(s)), "{at}: due"),
            }
        }
    }

    #[test]
    fn scripted_sessions() {
        use Event::*;
        let visible = super::Output::Visible;
        let cases: &[(&str, &[Step])] = &[
            (
                "a new session is idle after the threshold",
                &[
                    IsIdle(59, false),
                    Due(Some(60)),
                    Poll(59, None),
                    Poll(60, Some(Idles)),
                    IsIdle(60, true),
                ],
            ),
            (
                "a status redraw every second never resets the quiet period",
                &[
                    Bytes(10, REDRAW, None),
                    Bytes(30, REDRAW, None),
                    Bytes(59, REDRAW, None),
                    Due(Some(60)),
                    Bytes(60, REDRAW, Some(Idles)),
                    Bytes(61, REDRAW, None),
                    IsIdle(3600, true),
                ],
            ),
            (
                "visible output resets it",
                &[
                    Bytes(30, b"hello", None),
                    Due(Some(90)),
                    Poll(89, None),
                    Poll(90, Some(Idles)),
                ],
            ),
            (
                "input resets it, and wakes an idle session",
                &[
                    Ev(40, Input, None),
                    Due(Some(100)),
                    Poll(100, Some(Idles)),
                    Ev(101, Input, Some(Busy)),
                    Due(Some(161)),
                ],
            ),
            (
                "input exactly at the threshold wins over the poll that would find it idle",
                &[Ev(60, Input, None), Poll(60, None), Due(Some(120)), IsIdle(60, false)],
            ),
            (
                "input just after the idle edge is a busy edge",
                &[Poll(60, Some(Idles)), Ev(60, Input, Some(Busy)), IsIdle(60, false)],
            ),
            (
                "a turn keeps it busy however long it is quiet",
                &[
                    Ev(1, TurnStarted, None),
                    Due(None),
                    Poll(10_000, None),
                    IsIdle(10_000, false),
                    Ev(10_001, TurnEnded, None),
                    Due(Some(10_061)),
                    Poll(10_061, Some(Idles)),
                ],
            ),
            (
                "a turn that starts on an idle session makes it busy",
                &[
                    Poll(60, Some(Idles)),
                    Ev(100, TurnStarted, Some(Busy)),
                    Poll(1000, None),
                ],
            ),
            (
                "tools nest and each needs its end",
                &[
                    Ev(1, ToolStarted, None),
                    Ev(2, ToolStarted, None),
                    Ev(3, ToolEnded, None),
                    IsIdle(1000, false),
                    Ev(1000, ToolEnded, None),
                    IsIdle(1000, false),
                    Due(Some(1060)),
                    IsIdle(1060, true),
                ],
            ),
            (
                "a tool end with no start is ignored",
                &[
                    Ev(1, ToolEnded, None),
                    Ev(2, ToolStarted, None),
                    IsIdle(1000, false),
                    Ev(3, ToolEnded, None),
                    Due(Some(63)),
                ],
            ),
            (
                "a tool inside a turn: the turn alone keeps it busy after the tool ends",
                &[
                    Ev(1, TurnStarted, None),
                    Ev(2, ToolStarted, None),
                    Ev(3, ToolEnded, None),
                    IsIdle(1000, false),
                ],
            ),
            (
                "background work keeps it busy until cleared",
                &[
                    Ev(1, Background(2), None),
                    IsIdle(1000, false),
                    Ev(1000, Background(1), None),
                    Due(None),
                    Ev(2000, Background(0), None),
                    Due(Some(2060)),
                ],
            ),
            (
                "an error mid-turn ends the turn and the tools, and starts the quiet period",
                &[
                    Ev(5, TurnStarted, None),
                    Ev(6, ToolStarted, None),
                    Ev(100, Errored, None),
                    Due(Some(160)),
                    Poll(160, Some(Idles)),
                ],
            ),
            (
                "an error on an idle session wakes it",
                &[Poll(60, Some(Idles)), Ev(70, Errored, Some(Busy)), Due(Some(130))],
            ),
            (
                "a restart clears a turn, tools and background work, and starts over",
                &[
                    Ev(5, TurnStarted, None),
                    Ev(6, ToolStarted, None),
                    Ev(7, Background(3), None),
                    Ev(500, Restarted, None),
                    Due(Some(560)),
                    Poll(560, Some(Idles)),
                ],
            ),
            (
                "a restart in the middle of an escape sequence does not leave the filter half way",
                &[
                    Bytes(1, b"\x1b[38;5", None),
                    Ev(2, Restarted, None),
                    Bytes(3, b"hello", None),
                    Due(Some(63)),
                ],
            ),
            (
                "the end of a turn starts the quiet period then, not at its last output",
                &[
                    Ev(1, TurnStarted, None),
                    Bytes(2, b"streamed", None),
                    Ev(300, TurnEnded, None),
                    Due(Some(360)),
                ],
            ),
            (
                "output while a turn runs does not matter once it ends: the end is the activity",
                &[
                    Ev(1, TurnStarted, None),
                    Bytes(1000, REDRAW, None),
                    Ev(1000, TurnEnded, None),
                    Due(Some(1060)),
                ],
            ),
            (
                "a visible output event counts the same as bytes",
                &[Ev(30, Output(visible), None), Due(Some(90))],
            ),
        ];
        for (name, steps) in cases {
            run(name, steps);
        }
    }

    #[test]
    fn the_filter_tells_text_from_redraws() {
        let cases: &[(&str, &[u8], Output)] = &[
            ("the status redraw", REDRAW, Output::Cosmetic),
            ("empty", b"", Output::Cosmetic),
            ("controls", b"\r\n\x08\x07\t", Output::Cosmetic),
            ("a title", b"\x1b]0;title\x07", Output::Cosmetic),
            ("a link closed with ST", b"\x1b]8;;http://x\x1b\\", Output::Cosmetic),
            ("save and restore cursor", b"\x1b7\x1b8", Output::Cosmetic),
            ("colors", b"\x1b[38;2;1;2;3m\x1b[0m", Output::Cosmetic),
            ("a plain letter", b"a", Output::Visible),
            ("a space", b" ", Output::Visible),
            ("text after a sequence", b"\x1b[1mhi\x1b[0m", Output::Visible),
            ("multibyte text", "\u{2713}".as_bytes(), Output::Visible),
            (
                "text inside a title is not drawn",
                b"\x1b]0;a title\x07",
                Output::Cosmetic,
            ),
        ];
        for (name, bytes, expected) in cases {
            let now = Instant::now();
            let mut idle = Idle::new(now, THRESHOLD);
            let before = idle.due();
            idle.output(now + Duration::from_secs(1), bytes);
            let moved = idle.due() != before;
            assert_eq!(moved, *expected == Output::Visible, "{name}");
        }
    }

    #[test]
    fn a_sequence_split_across_reads_is_still_a_sequence() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        // Every split of a redraw, and of an OSC string, shows nothing.
        let sequences: [&[u8]; 2] = [REDRAW, b"\x1b]8;;http://x\x1b\\\x1b[1m"];
        for sequence in sequences {
            for cut in 0..=sequence.len() {
                idle.output(clock.at(5), &sequence[..cut]);
                idle.output(clock.at(5), &sequence[cut..]);
                assert_eq!(idle.due(), Some(clock.at(60)), "split at {cut} of {sequence:?}");
            }
        }
        idle.output(clock.at(5), b"\x1b[3");
        idle.output(clock.at(5), b"8;5;1mx");
        assert_eq!(
            idle.due(),
            Some(clock.at(65)),
            "text after the rest of the sequence counts"
        );
    }

    #[test]
    fn a_threshold_change_applies_to_the_last_activity() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        assert_eq!(idle.poll(clock.at(60)), Some(Transition::Idle));
        idle.set_threshold(THRESHOLD * 2);
        assert_eq!(
            idle.poll(clock.at(61)),
            Some(Transition::Busy),
            "a longer threshold is not met yet"
        );
        assert_eq!(idle.poll(clock.at(120)), Some(Transition::Idle));
        idle.set_threshold(Duration::from_secs(10));
        assert_eq!(idle.threshold(), Duration::from_secs(10));
        assert_eq!(
            idle.poll(clock.at(121)),
            None,
            "a shorter one leaves an idle session idle"
        );
    }

    #[test]
    fn a_clock_that_steps_back_does_not_pull_the_quiet_period_into_the_past() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(100), THRESHOLD);
        idle.input(clock.at(50));
        assert_eq!(idle.quiet_since(), Some(clock.at(100)));
    }

    /// A tiny deterministic generator, so randomized runs repeat. The repo takes no dependency for this.
    struct Random(u64);

    impl Random {
        fn next(&mut self, below: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % below
        }
    }

    /// Runs random event sequences against a model of what the invariants say and checks them at every step.
    #[test]
    fn invariants_hold_over_random_event_sequences() {
        let clock = Clock::new();
        for seed in 1..=300u64 {
            let mut random = Random(seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1);
            let mut idle = Idle::new(clock.at(0), THRESHOLD);
            let (mut second, mut turn, mut tools, mut background) = (0u64, false, 0u32, 0u32);
            let mut last_visible: u64 = 0; // the model's last activity, as far as the events can tell
            let mut reported_idle = false;
            for step in 0..400 {
                second += random.next(40);
                let at = clock.at(second);
                let was_busy = turn || tools > 0 || background > 0;
                let (event, bytes): (Option<Event>, Option<&[u8]>) = match random.next(12) {
                    0 => (Some(Event::TurnStarted), None),
                    1 => (Some(Event::TurnEnded), None),
                    2 => (Some(Event::ToolStarted), None),
                    3 => (Some(Event::ToolEnded), None),
                    4 => (Some(Event::Background(random.next(3) as u32)), None),
                    5 => (Some(Event::Input), None),
                    6 => (Some(Event::Errored), None),
                    7 if random.next(10) == 0 => (Some(Event::Restarted), None),
                    8 | 9 => (None, Some(REDRAW)),
                    10 => (None, Some(b"text")),
                    _ => (None, None),
                };
                let before = idle.is_idle(at);
                let edge = match (event, bytes) {
                    (Some(event), _) => idle.apply(at, event),
                    (None, Some(bytes)) => idle.output(at, bytes),
                    (None, None) => idle.poll(at),
                };
                match event {
                    Some(Event::TurnStarted) => turn = true,
                    Some(Event::TurnEnded) => turn = false,
                    Some(Event::ToolStarted) => tools += 1,
                    Some(Event::ToolEnded) => tools = tools.saturating_sub(1),
                    Some(Event::Background(count)) => background = count,
                    Some(Event::Input) => last_visible = second,
                    Some(Event::Errored) => {
                        turn = false;
                        tools = 0;
                        last_visible = second;
                    }
                    Some(Event::Restarted) => {
                        (turn, tools, background) = (false, 0, 0);
                        last_visible = second;
                    }
                    _ if bytes == Some(b"text") => last_visible = second,
                    _ => {}
                }
                let busy = turn || tools > 0 || background > 0;
                if was_busy && !busy {
                    last_visible = second;
                }
                let at_step = format!("seed {seed}, step {step}, second {second}, event {event:?}");
                assert_eq!(idle.busy(), busy, "{at_step}: busy matches the running work");
                // Never idle while a turn, a tool or background work is running.
                if busy {
                    assert!(!idle.is_idle(at), "{at_step}: idle while something runs");
                    assert_eq!(idle.due(), None, "{at_step}");
                    assert_eq!(idle.quiet_since(), None, "{at_step}");
                } else {
                    // Idle exactly when the threshold has passed since the last activity: cosmetic output
                    // never moved it.
                    assert_eq!(
                        idle.is_idle(at),
                        second >= last_visible + 60,
                        "{at_step}: idle follows activity"
                    );
                    assert_eq!(idle.due(), Some(clock.at(last_visible + 60)), "{at_step}");
                }
                // Cosmetic output never causes an edge by itself on a session that was not about to change.
                if bytes == Some(REDRAW) && !was_busy {
                    assert_eq!(idle.is_idle(at), before || second >= last_visible + 60, "{at_step}");
                }
                // Edges are reported once and match the state.
                match edge {
                    Some(Transition::Idle) => {
                        assert!(!reported_idle && idle.is_idle(at), "{at_step}: a false idle edge");
                        reported_idle = true;
                    }
                    Some(Transition::Busy) => {
                        assert!(reported_idle && !idle.is_idle(at), "{at_step}: a false busy edge");
                        reported_idle = false;
                    }
                    None => assert_eq!(reported_idle, idle.is_idle(at), "{at_step}: a missed edge"),
                }
            }
        }
    }

    #[test]
    fn cosmetic_output_alone_never_resets_the_quiet_period() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        for second in 1..=10_000 {
            idle.output(clock.at(second), REDRAW);
        }
        assert!(idle.is_idle(clock.at(10_000)));
        assert_eq!(idle.quiet_since(), Some(clock.at(0)));
    }
}
