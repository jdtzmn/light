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
//! - background work the session still waits on is running ([`Event::Background`]),
//! - a dialog or chrome waits for the user ([`State::dialog`], [`State::ui`]).
//!
//! Some of that matters to one kind of consumer only, so busy is asked for a [`Purpose`]. A nap keeps the host
//! process, so tasks running in it ([`State::tasks`]) go on and do not keep it awake, while chrome holding the
//! terminal ([`State::ui`]) does. Ending the process (hibernation, a move to another host) is the reverse: it would
//! kill those tasks, while chrome is nothing to lose. The methods without a purpose answer for [`Purpose::Nap`].
//!
//! A host's word that it is busy holds for [`LEASE`] after it last spoke (hosts repeat it every 15 s), so a lost
//! "it ended" cannot hold a session awake for ever.
//!
//! Otherwise it is **idle** once `threshold` has passed since its last **activity**. Activity is:
//!
//! - the user typing ([`Event::Input`]),
//! - output that shows something ([`Output::Visible`]),
//! - the end of busy (the session just finished something, so the quiet period starts then),
//! - a new session, an error or a restart ([`Event::Errored`], [`Event::Restarted`]), or a dialog that opens.
//!
//! **Chrome is never activity.** Status, footer, widget and spinner text (even text that changes every second) says
//! nothing about whether the session is doing anything; only what the host reports as running counts. Work an
//! extension keeps private (a delegate it runs, a timer it counts) is busy only if the host can see it, and the
//! module does not try to detect it.
//!
//! [`Activity`] holds the facts about one session and takes no threshold, so nap, relocation and others can each ask
//! [`Activity::is_idle_for`] with their own, or follow an [`Edge`]. [`Idle`] is an `Activity` and one `Edge`.
//!
//! # Where the facts come from
//!
//! Terminal output alone cannot tell a session that is working from one whose extension rewrites its status text
//! every second: both write printable characters. So a host that can say what the session is doing does. It pushes
//! [`Update`]s (a numbered snapshot of [`State`]) as the session changes, and lightd applies them with
//! [`Event::Host`]. While the session is **fed** this way, terminal output is ignored and only input, going from busy
//! to idle, errors, restarts and dialogs count as activity. A session whose host sends none (an older host) is
//! never fed, and falls back to classifying output: it is not treated as idle for lack of news.
//!
//! The updates are full snapshots, so one that is lost is repaired by the next. A gap or an update out of order
//! still sets [`Idle::needs_resync`]: the caller asks the host for its current state and answers with
//! [`Event::Synced`].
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

use std::collections::BTreeMap;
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
    /// How many background tasks `source` has the session waiting on now. A level, not a change:
    /// `Background(source, 0)` clears it. Sources are kept apart, so two extensions' counts do not overwrite each other.
    Background(u32, u32),
    /// The user typed, resized or came back to the pane: whatever the host draws next is wanted.
    Input,
    /// Pi wrote to the terminal.
    Output(Output),
    /// The session errored. The error is activity, so the quiet period starts at it. It does not end a turn or its
    /// tools: Pi may retry, and the host says when the turn ends.
    Errored,
    /// The host behind the session was restarted or replaced: nothing it was doing survives, and the new host is
    /// fresh, so the quiet period starts over. It may be a host that sends no updates, so the session is unfed
    /// until it sends one.
    Restarted,
    /// lightd moved the session to a new host itself (relocation, a recycled shard). What the old host was running
    /// is gone, but the last activity stays, so a move does not restart a hibernation clock, and `errored` stays
    /// until the new host reports. Use [`Event::Restarted`] when the host died or was replaced for a reason the
    /// session may have noticed.
    Moved,
    /// The host pushed an update. The session is fed from now on; see [`Update`] for gaps and replays.
    Host(Update),
    /// The host's answer to a request for its state after a gap: `None` if it has none to give (it does not send
    /// updates), which unfeeds the session.
    Synced(Option<Update>),
}

/// What a consumer is going to do to an idle session, which decides what keeps it busy; see [`State::busy_for`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Purpose {
    /// Stop drawing it and keep the process: everything in it goes on.
    #[default]
    Nap,
    /// End the process (hibernate the session, move it to another host): whatever runs in it would be lost.
    End,
}

impl Purpose {
    pub const ALL: [Purpose; 2] = [Purpose::Nap, Purpose::End];
}

/// What a host says a session is doing now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct State {
    /// The agent is in a turn: streaming, compacting, retrying or has a message queued.
    pub turn: bool,
    /// Tools running now.
    pub tools: u32,
    /// Background tasks the session waits on now.
    pub background: u32,
    /// Work the session has running that the agent does not wait on and that ending the host would lose: processes its
    /// tool calls started, and what its extensions say they are doing (`host/background-work.mjs`). A nap leaves it
    /// running, so it keeps only [`Purpose::End`] busy.
    pub tasks: u32,
    /// A dialog (an extension's or Pi's promise) waits for the user's answer. Opening one is activity. A consumer that
    /// would destroy the session (hibernation, draining) must respect this and nothing weaker.
    pub dialog: bool,
    /// The host is still starting the session. Pi reports nothing yet and `session_start` may be waiting on the user,
    /// so nothing may end it, but a start is not the session doing something: neither its beginning nor its end is
    /// activity, or every move to a new host would start the quiet period over.
    pub starting: bool,
    /// Chrome has the terminal: an overlay or selector that takes focus, or focus moved off the editor. Nap refuses
    /// while it holds, but it is no reason to keep a session from being stopped ([`Purpose::End`]); it is not
    /// activity either.
    pub ui: bool,
    /// How many errors the session has had; a rise is an error, which is activity. Only the session's own count:
    /// an extension's error notice is not one.
    pub errors: u32,
    /// The session is in an error now (Pi's program status is `error`), as of this update. Hibernation reads it
    /// with [`Activity::quiet_for`] to tell "errored an hour ago" from "errored once yesterday".
    pub errored: bool,
}

impl State {
    /// Whether the host says anything is running or waits for the user, for any purpose: what its word is about,
    /// and what its lease holds.
    pub fn busy(&self) -> bool {
        self.busy_for(Purpose::Nap) || self.busy_for(Purpose::End)
    }

    /// Whether the host's state keeps the session from being idle for `purpose`.
    pub fn busy_for(&self, purpose: Purpose) -> bool {
        self.starting || self.active_for(purpose)
    }

    /// [`State::busy_for`] without the start: what is activity when it ends.
    fn active_for(&self, purpose: Purpose) -> bool {
        let working = self.turn || self.tools > 0 || self.background > 0 || self.dialog;
        working
            || match purpose {
                Purpose::Nap => self.ui,
                Purpose::End => self.tasks > 0,
            }
    }

    /// A dialog or chrome waits for the user: nap's refusal. See [`State::dialog`] and [`State::ui`].
    pub fn blocked(&self) -> bool {
        self.dialog || self.ui
    }
}

/// A host's numbered snapshot of a session's [`State`]. `epoch` names the host process (a new one starts its
/// `seq` over), `seq` counts the updates it sent, from 1.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Update {
    pub epoch: u64,
    pub seq: u64,
    pub state: State,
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

/// How long a host's word that a session is busy holds without being said again. A host repeats its state about
/// every 15 s while it is busy, so a lost "it ended" cannot keep a session from idling for more than this.
pub const LEASE: Duration = Duration::from_secs(60);

/// What one session is doing and when it last did anything. One per session, fed once, so every consumer (nap,
/// relocation, draining, hibernation) reads the same facts and the same output classifier. It holds no threshold:
/// ask [`Activity::is_idle_for`] with the consumer's own, or follow one with an [`Edge`].
#[derive(Clone, Debug)]
pub struct Activity {
    last_activity: Instant,
    last_input: Option<Instant>,
    /// The latest time any call carried, so a caller that passes an earlier one does not step the session back.
    latest: Instant,
    turn: bool,
    tools: u32,
    background: BTreeMap<u32, u32>,
    screen: Screen,
    /// A host feeds this session (see [`Update`]): output is not read, and `hosted` is the host's word.
    fed: bool,
    hosted: State,
    /// `errored` as the last host said it, kept across [`Event::Moved`] until the new host speaks.
    moved_errored: bool,
    /// What the host last said, kept when `hosted` is dropped on a lapse.
    said: State,
    /// When the host last said anything: its busy states hold for [`LEASE`] from then.
    leased_at: Instant,
    /// The last update taken: the host and its number.
    epoch: u64,
    seq: u64,
    errors: u32,
    /// The host's busy word ran out unrepeated (see [`LEASE`]): what the session is doing is not known.
    lapsed: bool,
    /// An update was missed or arrived late since the host last said everything.
    resync: bool,
}

/// What a session is doing at some instant, as far as time alone decides it.
struct View {
    busy: bool,
    last: Instant,
    /// When the host's word that it is busy runs out, if that is all that keeps the session busy.
    lease_end: Option<Instant>,
}

impl Activity {
    /// A session that starts now.
    pub fn new(now: Instant) -> Self {
        Self {
            last_activity: now,
            last_input: None,
            latest: now,
            turn: false,
            tools: 0,
            background: BTreeMap::new(),
            screen: Screen::default(),
            fed: false,
            hosted: State::default(),
            moved_errored: false,
            said: State::default(),
            leased_at: now,
            epoch: 0,
            seq: 0,
            errors: 0,
            lapsed: false,
            resync: false,
        }
    }

    /// Applies an event that happened at `now`.
    pub fn apply(&mut self, now: Instant, event: Event) {
        self.expire(now);
        self.latest = self.latest.max(now);
        let now = self.latest;
        let was_active = Purpose::ALL.map(|purpose| self.active_to(purpose));
        match event {
            Event::TurnStarted => self.turn = true,
            Event::TurnEnded => self.turn = false,
            Event::ToolStarted => self.tools = self.tools.saturating_add(1),
            Event::ToolEnded => self.tools = self.tools.saturating_sub(1),
            Event::Background(source, level) => {
                if level == 0 {
                    self.background.remove(&source);
                } else {
                    self.background.insert(source, level);
                }
            }
            Event::Input => {
                // The user is here and sees the pane: an error kept across a move is theirs to deal with.
                self.moved_errored = false;
                self.last_input = Some(now);
                self.stamp(now);
            }
            // A fed session's host says what it is doing; what it draws is no news.
            Event::Output(Output::Visible) if !self.fed => self.stamp(now),
            Event::Output(_) => {}
            // Pi may retry after an error, so the turn goes on until the host says it ended.
            Event::Errored => self.stamp(now),
            Event::Restarted => {
                self.turn = false;
                self.tools = 0;
                self.background.clear();
                self.screen = Screen::default();
                self.unfeed();
                self.stamp(now);
            }
            Event::Moved => {
                let errored = self.errored();
                self.turn = false;
                self.tools = 0;
                self.background.clear();
                self.screen = Screen::default();
                self.unfeed();
                self.moved_errored = errored;
                // Ask the new host: a host that says nothing clears the kept error.
                self.resync = errored;
            }
            Event::Host(update) => self.take_update(now, update, false),
            Event::Synced(Some(update)) => {
                self.take_update(now, update, true);
                self.resync = false;
            }
            Event::Synced(None) => {
                self.unfeed();
                self.resync = false;
            }
        }
        // The end of busy, for either purpose, is the session finishing something (a start excepted).
        if Purpose::ALL
            .iter()
            .zip(was_active)
            .any(|(purpose, was)| was && !self.active_to(*purpose))
        {
            self.stamp(now);
        }
    }

    /// Pi wrote `bytes` to the terminal: classifies them (a sequence split across calls is followed) and applies
    /// the result.
    pub fn output(&mut self, now: Instant, bytes: &[u8]) {
        let output = self.screen.classify(bytes);
        self.apply(now, Event::Output(output));
    }

    /// Time has passed: a host's word that has run out ends, and the quiet period starts then.
    pub fn tick(&mut self, now: Instant) {
        self.expire(now);
        self.latest = self.latest.max(now);
    }

    /// Pi wrote `bytes` that are to be followed but not counted: a sequence split across calls stays whole.
    pub fn screen_only(&mut self, bytes: &[u8]) {
        self.screen.classify(bytes);
    }

    /// Whether a host feeds this session, so that output is ignored.
    pub fn fed(&self) -> bool {
        self.fed
    }

    /// Whether the host should be asked for its state: an update was missed or arrived late.
    pub fn needs_resync(&self) -> bool {
        self.resync
    }

    /// Whether the host said the session was busy and then went silent for [`LEASE`]: it may be stuck or still
    /// working, and nothing says which. Reads as idle for [`Activity::is_idle_for`], which is right for nap; a
    /// consumer that cannot undo its act (hibernation, draining) should ask the host again first. Ends with the
    /// host's next word.
    pub fn lease_lapsed(&self, now: Instant) -> bool {
        self.lapsed
            || (self.fed && self.hosted.busy() && self.lease_end().is_some_and(|end| now.max(self.latest) >= end))
    }

    /// Whether the host says the session is in an error now; `false` for a session no host feeds.
    pub fn errored(&self) -> bool {
        if self.fed {
            self.hosted.errored
        } else {
            self.moved_errored
        }
    }

    /// When the user last typed or came back, if they have.
    pub fn last_input(&self) -> Option<Instant> {
        self.last_input
    }

    /// Whether something is running at `now`: a turn, a tool, background work or a dialog, however long ago anything
    /// was drawn. A host's word that it is busy lapses [`LEASE`] after it last spoke. For [`Purpose::Nap`]; see
    /// [`Activity::busy_to`].
    pub fn busy_at(&self, now: Instant) -> bool {
        self.busy_to(Purpose::Nap, now)
    }

    /// [`Activity::busy_at`] for `purpose`.
    pub fn busy_to(&self, purpose: Purpose, now: Instant) -> bool {
        self.view(now, purpose).busy
    }

    /// How long the session has been quiet at `now`; `None` while something is running. For [`Purpose::Nap`].
    pub fn quiet_for(&self, now: Instant) -> Option<Duration> {
        self.quiet_to(Purpose::Nap, now)
    }

    /// [`Activity::quiet_for`] for `purpose`.
    pub fn quiet_to(&self, purpose: Purpose, now: Instant) -> Option<Duration> {
        let now = now.max(self.latest);
        let view = self.view(now, purpose);
        (!view.busy).then(|| now.saturating_duration_since(view.last))
    }

    /// When the session last did anything; `None` while something is running, since it is doing something now. For
    /// [`Purpose::Nap`].
    pub fn quiet_since(&self) -> Option<Instant> {
        let view = self.view(self.latest, Purpose::Nap);
        (!view.busy).then_some(view.last)
    }

    /// Whether the session is idle at `now` for a consumer that wants `threshold` of quiet: nothing is running and
    /// the threshold has passed since the last activity. Exactly `threshold` after counts, but never at the
    /// instant of the activity itself, so a threshold of zero means "strictly after". A threshold too large to
    /// add is never reached. For [`Purpose::Nap`].
    pub fn is_idle_for(&self, now: Instant, threshold: Duration) -> bool {
        self.is_idle_to(Purpose::Nap, now, threshold)
    }

    /// [`Activity::is_idle_for`] for `purpose`.
    pub fn is_idle_to(&self, purpose: Purpose, now: Instant, threshold: Duration) -> bool {
        let now = now.max(self.latest);
        let view = self.view(now, purpose);
        !view.busy
            && view
                .last
                .checked_add(threshold)
                .is_some_and(|due| now >= due && now > view.last)
    }

    /// When the session becomes idle for `threshold` if nothing happens; `None` while something that time alone
    /// does not end is running, and for a threshold too large to add ("never"). For [`Purpose::Nap`].
    pub fn due_for(&self, threshold: Duration) -> Option<Instant> {
        self.due_to(Purpose::Nap, threshold)
    }

    /// [`Activity::due_for`] for `purpose`.
    pub fn due_to(&self, purpose: Purpose, threshold: Duration) -> Option<Instant> {
        let view = self.view(self.latest, purpose);
        let from = if view.busy { view.lease_end? } else { view.last };
        let due = from.checked_add(threshold)?;
        // A zero threshold is met one instant after the activity.
        Some(if threshold.is_zero() {
            due.checked_add(Duration::from_nanos(1))?
        } else {
            due
        })
    }

    fn other_busy(&self) -> bool {
        self.turn || self.tools > 0 || self.background.values().any(|level| *level > 0)
    }

    /// Whether the session is doing something at `latest`, a start aside. For use after [`Activity::expire`], which
    /// drops a host's word that has lapsed.
    fn active_to(&self, purpose: Purpose) -> bool {
        self.other_busy() || self.fed && self.hosted.active_for(purpose)
    }

    fn lease_end(&self) -> Option<Instant> {
        self.leased_at.checked_add(LEASE)
    }

    fn view(&self, now: Instant, purpose: Purpose) -> View {
        let now = now.max(self.latest);
        let hosted = self.fed && self.hosted.busy_for(purpose);
        let end = self.lease_end();
        // With no end to the lease, the host's word holds for ever.
        let lapsed = hosted && end.is_some_and(|end| now >= end);
        let held = hosted && !lapsed;
        View {
            busy: self.other_busy() || held,
            last: match end {
                Some(end) if lapsed => self.last_activity.max(end),
                _ => self.last_activity,
            },
            lease_end: if !self.other_busy() && held { end } else { None },
        }
    }

    /// Takes a host's snapshot as the session's state. A new `epoch` is a new host, with nothing missed; the same
    /// one numbers its updates in order, so a jump is a gap and a number seen already is late: its snapshot is
    /// older than the one taken, so it is not.
    fn take_update(&mut self, now: Instant, update: Update, asked: bool) {
        if self.fed && update.epoch == self.epoch {
            // The same snapshot again is no gap: a status reply carries the one just pushed. It is the host speaking
            // now, so the lease is renewed.
            // The lease renews only if `asked`: a push may be a cached copy replayed (a worker host replays its last
            // snapshot to a new listener), which says nothing of the host being alive.
            if update.seq == self.seq && update.state == self.said {
                if asked {
                    self.hosted = self.said;
                    self.lapsed = false;
                    self.leased_at = now;
                }
                return;
            }
            if update.seq <= self.seq {
                self.resync = true;
                return;
            }
            self.resync |= update.seq > self.seq + 1;
        } else {
            self.errors = 0;
            self.resync = false;
        }
        let state = update.state;
        if state.errors > self.errors || (state.dialog && !self.hosted.dialog) {
            self.stamp(now);
        }
        self.fed = true;
        self.moved_errored = false;
        (self.epoch, self.seq) = (update.epoch, update.seq);
        self.errors = state.errors;
        self.hosted = state;
        self.said = state;
        self.lapsed = false;
        self.leased_at = now;
    }

    /// A host's word that has run out ends: the quiet period starts then, and the word is dropped.
    fn expire(&mut self, now: Instant) {
        let now = now.max(self.latest);
        if let Some(end) = self.lease_end()
            && self.fed
            && self.hosted.busy()
            && now >= end
        {
            self.last_activity = self.last_activity.max(end);
            self.hosted = State {
                errored: self.hosted.errored,
                ..State::default()
            };
            self.lapsed = true;
            // Ask the host: a lost "it ended" is told by a status round trip, and so is a host still busy.
            self.resync = true;
        }
    }

    /// Back to reading output: no host is known to say what the session does.
    fn unfeed(&mut self) {
        self.moved_errored = false;
        self.fed = false;
        self.hosted = State::default();
        (self.epoch, self.seq, self.errors) = (0, 0, 0);
        self.lapsed = false;
        self.resync = false;
    }

    fn stamp(&mut self, now: Instant) {
        // A clock that steps back must not push the quiet period into the past.
        self.latest = self.latest.max(now);
        self.last_activity = self.last_activity.max(now);
    }
}

/// Follows whether a session is idle for one consumer's threshold, reporting each edge once.
#[derive(Clone, Copy, Debug)]
pub struct Edge {
    purpose: Purpose,
    threshold: Duration,
    idle: bool,
}

impl Edge {
    /// An edge tracker for a session that is not idle yet, for [`Purpose::Nap`].
    pub fn new(threshold: Duration) -> Self {
        Self::to(Purpose::Nap, threshold)
    }

    /// An edge tracker for `purpose`.
    pub fn to(purpose: Purpose, threshold: Duration) -> Self {
        Self {
            purpose,
            threshold,
            idle: false,
        }
    }

    /// The threshold now in force.
    pub fn threshold(&self) -> Duration {
        self.threshold
    }

    /// Reports the edge, if the session has become idle or busy since the last call.
    pub fn poll(&mut self, activity: &Activity, now: Instant) -> Option<Transition> {
        let idle = activity.is_idle_to(self.purpose, now, self.threshold);
        if idle == self.idle {
            return None;
        }
        self.idle = idle;
        Some(if idle { Transition::Idle } else { Transition::Busy })
    }

    /// Changes the threshold, timed from the last activity: a longer one can make an idle session busy and a shorter
    /// one idle, and the edge that causes is returned.
    pub fn set_threshold(&mut self, activity: &Activity, now: Instant, threshold: Duration) -> Option<Transition> {
        self.threshold = threshold;
        self.poll(activity, now)
    }
}

/// The idle state of one session for one consumer: an [`Activity`] and an [`Edge`] on it. Consumers that share a
/// session's activity keep one [`Activity`] and an [`Edge`] each instead.
#[derive(Clone, Debug)]
pub struct Idle {
    activity: Activity,
    edge: Edge,
}

impl Idle {
    /// A session that starts now: not idle until `threshold` passes with nothing happening.
    pub fn new(now: Instant, threshold: Duration) -> Self {
        Self {
            activity: Activity::new(now),
            edge: Edge::new(threshold),
        }
    }

    /// The facts about the session, for queries with another threshold.
    pub fn activity(&self) -> &Activity {
        &self.activity
    }

    /// Applies an event that happened at `now`; returns the edge it caused, if any.
    pub fn apply(&mut self, now: Instant, event: Event) -> Option<Transition> {
        self.activity.apply(now, event);
        self.edge.poll(&self.activity, now)
    }

    /// The user typed.
    pub fn input(&mut self, now: Instant) -> Option<Transition> {
        self.apply(now, Event::Input)
    }

    /// Pi wrote `bytes` to the terminal; see [`Activity::output`].
    pub fn output(&mut self, now: Instant, bytes: &[u8]) -> Option<Transition> {
        self.activity.output(now, bytes);
        self.edge.poll(&self.activity, now)
    }

    /// Time has passed: reports the edge to idle if the threshold has been reached since the last call.
    pub fn poll(&mut self, now: Instant) -> Option<Transition> {
        self.activity.tick(now);
        self.edge.poll(&self.activity, now)
    }

    /// Changes how long a quiet session takes to become idle; see [`Edge::set_threshold`].
    pub fn set_threshold(&mut self, now: Instant, threshold: Duration) -> Option<Transition> {
        self.edge.set_threshold(&self.activity, now, threshold)
    }

    /// The threshold now in force.
    pub fn threshold(&self) -> Duration {
        self.edge.threshold()
    }

    /// Whether a host feeds this session, so that output is ignored.
    pub fn fed(&self) -> bool {
        self.activity.fed()
    }

    /// Whether the host should be asked for its state.
    pub fn needs_resync(&self) -> bool {
        self.activity.needs_resync()
    }

    /// Whether something is running as of the latest call.
    pub fn busy(&self) -> bool {
        self.activity.busy_at(self.activity.latest)
    }

    /// Whether the session is idle at `now`.
    pub fn is_idle(&self, now: Instant) -> bool {
        self.activity.is_idle_for(now, self.edge.threshold())
    }

    /// When the session last did anything; `None` while something is running.
    pub fn quiet_since(&self) -> Option<Instant> {
        self.activity.quiet_since()
    }

    /// When the session becomes idle if nothing happens; `None` while something is running or never.
    pub fn due(&self) -> Option<Instant> {
        self.activity.due_for(self.edge.threshold())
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
    /// After ESC and intermediate bytes (`ESC ( B`, `ESC # 8`): the next byte ends the sequence.
    EscIntermediate,
    /// Inside CSI (`ESC [`), until its final byte.
    Csi,
    /// Inside a string (OSC, DCS, ...), until BEL or ST.
    Str,
    /// After ESC inside a string: `\` ends it, anything else aborts it and begins a new sequence.
    StrEsc,
}

impl Screen {
    fn classify(&mut self, bytes: &[u8]) -> Output {
        let mut visible = false;
        for &byte in bytes {
            let mut state = self.state;
            // An ESC in a string that is not ST aborts the string; the byte then starts the new sequence.
            if state == Scan::StrEsc && byte != b'\\' {
                state = Scan::Esc;
            }
            self.state = match (state, byte) {
                (Scan::Text, 0x1b) => Scan::Esc,
                (Scan::Text, 0x00..=0x1f | 0x7f) => Scan::Text,
                (Scan::Text, _) => {
                    visible = true;
                    Scan::Text
                }
                (Scan::Esc, b'[') => Scan::Csi,
                (Scan::Esc, b']' | b'P' | b'X' | b'^' | b'_') => Scan::Str,
                (Scan::Esc, 0x1b) => Scan::Esc,
                (Scan::Esc | Scan::EscIntermediate, 0x20..=0x2f) => Scan::EscIntermediate,
                // Two-byte sequences (ESC 7, ESC M, ...) are not text either.
                (Scan::Esc | Scan::EscIntermediate, _) => Scan::Text,
                (Scan::Csi, 0x40..=0x7e) => Scan::Text,
                (Scan::Csi, 0x1b) => Scan::Esc,
                (Scan::Csi, _) => Scan::Csi,
                (Scan::Str, 0x07) => Scan::Text,
                (Scan::Str, 0x1b) => Scan::StrEsc,
                (Scan::Str, _) => Scan::Str,
                (Scan::StrEsc, _) => Scan::Text,
            };
        }
        if visible { Output::Visible } else { Output::Cosmetic }
    }
}

#[cfg(test)]
mod tests {
    use super::{Activity, Edge, Event, Idle, LEASE, Output, Purpose, State, Transition, Update};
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
                    Ev(1, Background(0, 2), None),
                    IsIdle(1000, false),
                    Ev(1000, Background(0, 1), None),
                    Due(None),
                    Ev(2000, Background(0, 0), None),
                    Due(Some(2060)),
                ],
            ),
            (
                "an error mid-turn is activity but does not end the turn: Pi may retry",
                &[
                    Ev(5, TurnStarted, None),
                    Ev(6, ToolStarted, None),
                    Ev(100, Errored, None),
                    Due(None),
                    Ev(110, ToolEnded, None),
                    Ev(120, TurnEnded, None),
                    Due(Some(180)),
                    Poll(180, Some(Idles)),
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
                    Ev(7, Background(0, 3), None),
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
        assert_eq!(
            idle.set_threshold(clock.at(60), THRESHOLD * 2),
            Some(Transition::Busy),
            "a longer threshold is not met yet, and the change says so"
        );
        assert_eq!(idle.poll(clock.at(120)), Some(Transition::Idle));
        assert_eq!(idle.set_threshold(clock.at(120), Duration::from_secs(10)), None);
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
                    4 => (Some(Event::Background(0, random.next(3) as u32)), None),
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
                    Some(Event::Background(_, count)) => background = count,
                    Some(Event::Input) => last_visible = second,
                    Some(Event::Errored) => {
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

    /// What hosts say. `EPOCH` names the host; `at(n, state)` is its nth update.
    const EPOCH: u64 = 7;
    const TICKING: &[u8] = b"elapsed 41s\x1b[2K working |";

    fn update(seq: u64, state: State) -> Event {
        Event::Host(Update {
            epoch: EPOCH,
            seq,
            state,
        })
    }

    fn working() -> State {
        State {
            turn: true,
            ..State::default()
        }
    }

    #[test]
    fn a_fed_session_ignores_what_it_draws() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        assert!(!idle.fed());
        idle.apply(clock.at(1), update(1, State::default()));
        assert!(idle.fed());
        // Text that changes every second, as an elapsed counter or a spinner does, is not activity once fed.
        for second in 2..=100 {
            idle.output(clock.at(second), TICKING);
            idle.apply(clock.at(second), Event::Output(Output::Visible));
        }
        assert!(idle.is_idle(clock.at(100)));
        assert_eq!(idle.quiet_since(), Some(clock.at(0)));
    }

    #[test]
    fn an_unfed_session_still_reads_what_it_draws() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        idle.output(clock.at(50), TICKING);
        assert_eq!(idle.due(), Some(clock.at(110)));
        assert!(!idle.fed() && !idle.needs_resync());
    }

    #[test]
    fn a_turn_a_tool_and_background_work_are_busy_however_quiet() {
        let clock = Clock::new();
        let busy = [
            working(),
            State {
                tools: 1,
                ..State::default()
            },
            State {
                background: 2,
                ..State::default()
            },
            State {
                dialog: true,
                ..State::default()
            },
        ];
        for state in busy {
            let mut idle = Idle::new(clock.at(0), THRESHOLD);
            idle.apply(clock.at(1), update(1, state));
            for second in [10, 30, 59] {
                idle.output(clock.at(second), REDRAW);
                assert_eq!(idle.poll(clock.at(second)), None, "{state:?}");
                assert!(!idle.is_idle(clock.at(second)), "{state:?} at {second}");
            }
            // Only the host's word runs out, at the lease, and then the quiet period counts from there.
            assert_eq!(idle.due(), Some(clock.at(1) + LEASE + THRESHOLD), "{state:?}");
            // The end of it starts the quiet period.
            assert_eq!(idle.apply(clock.at(59), update(2, State::default())), None);
            assert_eq!(idle.due(), Some(clock.at(119)), "{state:?}");
            assert_eq!(idle.poll(clock.at(119)), Some(Transition::Idle));
        }
    }

    #[test]
    fn a_hosts_busy_word_lapses_unless_it_is_repeated() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        let working = State {
            turn: true,
            ..State::default()
        };
        idle.apply(clock.at(1), update(1, working));
        assert!(idle.busy());
        // A heartbeat with the same state and a new number keeps it busy.
        idle.apply(clock.at(50), update(2, working));
        assert_eq!(idle.poll(clock.at(109)), None);
        assert!(idle.busy());
        // Silence ends it at the lease, and the quiet period starts there.
        assert_eq!(idle.due(), Some(clock.at(50) + LEASE + THRESHOLD));
        assert_eq!(idle.poll(clock.at(110)), None);
        assert!(!idle.busy());
        assert_eq!(idle.quiet_since(), Some(clock.at(110)));
        assert_eq!(idle.poll(clock.at(170)), Some(Transition::Idle));
    }

    #[test]
    fn a_lapsed_lease_is_its_own_state_until_the_host_speaks_again() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(0));
        let working = State {
            turn: true,
            ..State::default()
        };
        let busy = |seq| Update {
            epoch: EPOCH,
            seq,
            state: working,
        };
        assert!(!activity.lease_lapsed(clock.at(1)), "nothing was said");
        activity.apply(clock.at(1), Event::Host(busy(1)));
        assert!(!activity.lease_lapsed(clock.at(60)));
        assert!(activity.lease_lapsed(clock.at(61)), "before anything applied the lapse");
        assert!(!activity.busy_at(clock.at(61)));
        activity.tick(clock.at(100));
        assert!(activity.lease_lapsed(clock.at(100)), "and after");
        assert!(activity.needs_resync(), "a lapse asks the host where it is");
        assert!(
            activity.is_idle_for(clock.at(200), THRESHOLD),
            "nap may take it as idle"
        );
        activity.apply(clock.at(101), Event::Host(busy(2)));
        assert!(!activity.lease_lapsed(clock.at(102)));
        // A host that said idle and fell silent has nothing to lapse.
        activity.apply(clock.at(103), update(3, State::default()));
        assert!(!activity.lease_lapsed(clock.at(500)));
    }

    #[test]
    fn a_replayed_snapshot_does_not_renew_the_lease_but_a_status_reply_does() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(0));
        let snapshot = Update {
            epoch: EPOCH,
            seq: 1,
            state: working(),
        };
        activity.apply(clock.at(1), Event::Host(snapshot));
        // A worker host replays its cached snapshot to a new listener at 50: it says nothing about being alive.
        activity.apply(clock.at(50), Event::Host(snapshot));
        assert!(activity.lease_lapsed(clock.at(61)));
        let mut asked = Activity::new(clock.at(0));
        asked.apply(clock.at(1), Event::Host(snapshot));
        asked.apply(clock.at(50), Event::Synced(Some(snapshot)));
        assert!(!asked.lease_lapsed(clock.at(61)));
    }

    #[test]
    fn a_dialog_is_activity_and_chrome_is_not_but_both_hold_busy() {
        let clock = Clock::new();
        let ui = State {
            ui: true,
            ..State::default()
        };
        let dialog = State {
            dialog: true,
            ..State::default()
        };
        let mut activity = Activity::new(clock.at(0));
        activity.apply(clock.at(1), update(1, State::default()));
        activity.apply(clock.at(30), update(2, ui));
        assert!(activity.busy_at(clock.at(31)), "chrome holds the terminal");
        activity.apply(clock.at(40), update(3, State::default()));
        assert_eq!(
            activity.quiet_for(clock.at(45)),
            Some(Duration::from_secs(5)),
            "its end starts the quiet"
        );
        // A dialog opening is activity itself, even when the session was about to be quiet enough.
        let mut quiet = Activity::new(clock.at(0));
        quiet.apply(clock.at(1), update(1, State::default()));
        quiet.apply(clock.at(50), update(2, dialog));
        assert!(quiet.busy_at(clock.at(51)));
        quiet.apply(clock.at(70), update(3, State::default()));
        assert_eq!(quiet.quiet_for(clock.at(75)), Some(Duration::from_secs(5)));
        assert!(!State::default().busy() && ui.blocked() && dialog.blocked() && ui.busy() && dialog.busy());
    }

    #[test]
    fn chrome_holds_only_a_nap_and_tasks_only_an_end() {
        let clock = Clock::new();
        let ui = State {
            ui: true,
            ..State::default()
        };
        let tasks = State {
            tasks: 2,
            ..State::default()
        };
        for (state, nap, end) in [(ui, true, false), (tasks, false, true), (working(), true, true)] {
            assert_eq!(state.busy_for(Purpose::Nap), nap, "{state:?}");
            assert_eq!(state.busy_for(Purpose::End), end, "{state:?}");
            assert!(state.busy(), "{state:?}: the host's word is about it either way");
            let mut activity = Activity::new(clock.at(0));
            activity.apply(clock.at(1), update(1, state));
            for (purpose, busy) in [(Purpose::Nap, nap), (Purpose::End, end)] {
                assert_eq!(activity.busy_to(purpose, clock.at(30)), busy, "{state:?} {purpose:?}");
                assert_eq!(
                    activity.is_idle_to(purpose, clock.at(30), Duration::from_secs(20)),
                    !busy
                );
                let due = activity.due_to(purpose, THRESHOLD);
                assert_eq!(
                    due,
                    Some(if busy {
                        clock.at(1) + LEASE + THRESHOLD
                    } else {
                        clock.at(60)
                    })
                );
            }
            // Its end is the session finishing something, for both: the quiet starts over.
            activity.apply(clock.at(40), update(2, State::default()));
            for purpose in Purpose::ALL {
                assert_eq!(
                    activity.quiet_to(purpose, clock.at(45)),
                    Some(Duration::from_secs(5)),
                    "{purpose:?}"
                );
            }
        }
        // An edge follows its purpose: background tasks keep a session from idling to end, and not to nap.
        let mut activity = Activity::new(clock.at(0));
        let (mut nap, mut end) = (Edge::new(THRESHOLD), Edge::to(Purpose::End, THRESHOLD));
        activity.apply(clock.at(1), update(1, tasks));
        activity.apply(clock.at(50), update(2, tasks));
        assert_eq!(nap.poll(&activity, clock.at(60)), Some(Transition::Idle));
        assert_eq!(end.poll(&activity, clock.at(60)), None);
        activity.apply(clock.at(70), update(3, State::default()));
        assert_eq!(end.poll(&activity, clock.at(129)), None);
        assert_eq!(end.poll(&activity, clock.at(130)), Some(Transition::Idle));
    }

    /// A new host says it is starting, then that it is up: the session is busy until then, and no less quiet after.
    #[test]
    fn a_start_is_busy_but_no_activity() {
        let clock = Clock::new();
        let starting = State {
            starting: true,
            ..State::default()
        };
        let from_new_host = |seq, state| {
            Event::Host(Update {
                epoch: EPOCH + 1,
                seq,
                state,
            })
        };
        let mut moved = Activity::new(clock.at(0));
        moved.apply(clock.at(10), update(1, State::default()));
        moved.apply(clock.at(50), Event::Moved);
        moved.apply(clock.at(51), from_new_host(1, starting));
        for purpose in Purpose::ALL {
            assert!(moved.busy_to(purpose, clock.at(52)), "{purpose:?}");
        }
        moved.apply(clock.at(55), from_new_host(2, State::default()));
        assert_eq!(moved.quiet_for(clock.at(100)), Some(Duration::from_secs(100)));
        // What the session does as it starts still counts, from when it ends.
        moved.apply(clock.at(110), from_new_host(3, starting));
        moved.apply(
            clock.at(112),
            from_new_host(
                4,
                State {
                    dialog: true,
                    ..starting
                },
            ),
        );
        moved.apply(clock.at(115), from_new_host(5, starting));
        moved.apply(clock.at(118), from_new_host(6, State::default()));
        assert_eq!(moved.quiet_for(clock.at(120)), Some(Duration::from_secs(5)));
        // A turn the start interrupts ends there.
        moved.apply(clock.at(130), from_new_host(7, working()));
        moved.apply(clock.at(140), from_new_host(8, starting));
        moved.apply(clock.at(150), from_new_host(9, State::default()));
        assert_eq!(moved.quiet_for(clock.at(160)), Some(Duration::from_secs(20)));
    }

    #[test]
    fn a_move_keeps_the_last_activity_and_the_error_until_the_new_host_speaks() {
        let clock = Clock::new();
        let errored = State {
            errors: 1,
            errored: true,
            ..State::default()
        };
        let mut moved = Activity::new(clock.at(0));
        moved.apply(clock.at(10), update(1, errored));
        moved.apply(clock.at(50), Event::Moved);
        assert_eq!(moved.quiet_for(clock.at(100)), Some(Duration::from_secs(90)));
        assert!(moved.errored());
        assert!(!moved.fed());
        moved.apply(
            clock.at(101),
            Event::Host(Update {
                epoch: EPOCH + 1,
                seq: 1,
                state: State::default(),
            }),
        );
        assert!(!moved.errored());
        // Restarted is the host dying: the quiet period starts over.
        let mut restarted = Activity::new(clock.at(0));
        restarted.apply(clock.at(10), update(1, errored));
        restarted.apply(clock.at(50), Event::Restarted);
        assert_eq!(restarted.quiet_for(clock.at(100)), Some(Duration::from_secs(50)));
        assert!(!restarted.errored());
    }

    #[test]
    fn the_same_snapshot_twice_is_no_gap() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(0));
        let snapshot = Update {
            epoch: EPOCH,
            seq: 1,
            state: working(),
        };
        activity.apply(clock.at(1), Event::Host(snapshot));
        activity.apply(clock.at(2), Event::Host(snapshot));
        assert!(!activity.needs_resync(), "a status reply repeats the push");
        // A different snapshot under an old number is still late.
        let older = Update {
            seq: 1,
            state: State::default(),
            ..snapshot
        };
        activity.apply(clock.at(3), Event::Host(older));
        assert!(activity.needs_resync());
    }

    #[test]
    fn errored_is_the_hosts_word_for_now_and_clears_with_its_next() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(0));
        assert!(!activity.errored());
        let errored = State {
            errored: true,
            errors: 1,
            ..State::default()
        };
        activity.apply(
            clock.at(1),
            Event::Host(Update {
                epoch: EPOCH,
                seq: 1,
                state: errored,
            }),
        );
        assert!(activity.errored());
        assert_eq!(activity.quiet_for(clock.at(3)), Some(Duration::from_secs(2)));
        let recovered = State {
            errored: false,
            errors: 1,
            ..State::default()
        };
        activity.apply(
            clock.at(4),
            Event::Host(Update {
                epoch: EPOCH,
                seq: 2,
                state: recovered,
            }),
        );
        assert!(!activity.errored());
        // The same count again is not a new error.
        assert_eq!(activity.quiet_for(clock.at(6)), Some(Duration::from_secs(5)));
    }

    #[test]
    fn stale_times_and_thresholds_that_overflow_are_safe() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(10));
        activity.apply(clock.at(100), Event::Input);
        // An earlier time does not step the session back.
        activity.apply(clock.at(20), Event::Errored);
        assert_eq!(activity.quiet_for(clock.at(50)), Some(Duration::ZERO));
        assert!(activity.is_idle_for(clock.at(160), THRESHOLD));
        // Zero means strictly after the last activity.
        assert!(!activity.is_idle_for(clock.at(100), Duration::ZERO));
        assert!(activity.is_idle_for(clock.at(101), Duration::ZERO));
        // A threshold too large to add is never reached.
        assert!(!activity.is_idle_for(clock.at(1_000_000), Duration::MAX));
        assert_eq!(activity.due_for(Duration::MAX), None);
    }

    #[test]
    fn background_work_is_counted_per_source() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(0));
        activity.apply(clock.at(1), Event::Background(1, 2));
        activity.apply(clock.at(2), Event::Background(2, 1));
        activity.apply(clock.at(3), Event::Background(1, 0));
        assert!(activity.busy_at(clock.at(4)), "the other source still has work");
        activity.apply(clock.at(5), Event::Background(2, 0));
        assert!(!activity.busy_at(clock.at(6)));
    }

    #[test]
    fn an_escape_inside_a_string_aborts_it_and_intermediates_are_not_text() {
        let clock = Clock::new();
        let mut activity = Activity::new(clock.at(0));
        // An OSC cut short by ESC [ ...: the CSI is a sequence, not text.
        activity.output(clock.at(1), b"\x1b]0;title\x1b[2K");
        assert_eq!(activity.quiet_for(clock.at(2)), Some(Duration::from_secs(2)));
        // ESC ( B selects a charset: no text.
        activity.output(clock.at(3), b"\x1b(B");
        assert_eq!(activity.quiet_for(clock.at(4)), Some(Duration::from_secs(4)));
        // But the text after it is text.
        activity.output(clock.at(5), b"hi");
        assert_eq!(activity.quiet_for(clock.at(6)), Some(Duration::from_secs(1)));
    }

    #[test]
    fn an_error_and_a_new_dialog_are_activity() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        idle.apply(clock.at(1), update(1, State::default()));
        assert_eq!(idle.poll(clock.at(60)), Some(Transition::Idle));
        let error = State {
            errors: 1,
            ..State::default()
        };
        assert_eq!(idle.apply(clock.at(70), update(2, error)), Some(Transition::Busy));
        assert_eq!(idle.due(), Some(clock.at(130)));
        // The same count again is no new error.
        idle.apply(clock.at(80), update(3, error));
        assert_eq!(idle.due(), Some(clock.at(130)));
        // A dialog opens and is answered: busy while it is open, a fresh quiet period after.
        let prompt = State { dialog: true, ..error };
        idle.apply(clock.at(90), update(4, prompt));
        assert!(idle.busy());
        idle.apply(clock.at(95), update(5, error));
        assert_eq!(idle.due(), Some(clock.at(155)));
    }

    #[test]
    fn an_update_that_skips_or_arrives_late_asks_for_a_resync() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        // The first update, whatever its number, is not a gap: a host that was already running says where it is.
        idle.apply(clock.at(1), update(41, State::default()));
        idle.apply(clock.at(2), update(42, State::default()));
        assert!(!idle.needs_resync());
        // 43 and 44 were lost: 45 is applied, since it is a full snapshot, and a resync is asked for.
        idle.apply(clock.at(3), update(45, working()));
        assert!(idle.needs_resync());
        assert!(idle.busy(), "the newer snapshot is taken even with a gap");
        // A late update is older than what is known: not applied.
        idle.apply(clock.at(4), update(44, State::default()));
        assert!(idle.busy());
        assert!(idle.needs_resync());
        // The host's answer settles it.
        idle.apply(
            clock.at(5),
            Event::Synced(Some(Update {
                epoch: EPOCH,
                seq: 46,
                state: State::default(),
            })),
        );
        assert!(!idle.needs_resync() && !idle.busy());
        assert_eq!(idle.due(), Some(clock.at(65)), "ending busy starts the quiet period");
    }

    #[test]
    fn a_resync_that_finds_nothing_falls_back_to_reading_output() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        idle.apply(clock.at(1), update(1, State::default()));
        idle.apply(clock.at(2), update(3, State::default()));
        assert!(idle.needs_resync());
        idle.apply(clock.at(3), Event::Synced(None));
        assert!(!idle.fed() && !idle.needs_resync());
        idle.output(clock.at(10), TICKING);
        assert_eq!(idle.due(), Some(clock.at(70)));
    }

    #[test]
    fn a_new_host_starts_its_numbers_over_without_a_gap() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        idle.apply(clock.at(1), update(900, working()));
        let fresh = Event::Host(Update {
            epoch: EPOCH + 1,
            seq: 1,
            state: State::default(),
        });
        idle.apply(clock.at(2), fresh);
        assert!(!idle.needs_resync() && !idle.busy());
        // Its error count starts over too: a lower count is not a rise, a higher one is.
        idle.apply(
            clock.at(3),
            Event::Host(Update {
                epoch: EPOCH + 1,
                seq: 2,
                state: State {
                    errors: 2,
                    ..State::default()
                },
            }),
        );
        assert_eq!(idle.due(), Some(clock.at(63)));
    }

    #[test]
    fn a_restart_unfeeds_the_session_until_the_new_host_speaks() {
        let clock = Clock::new();
        let mut idle = Idle::new(clock.at(0), THRESHOLD);
        idle.apply(clock.at(1), update(1, working()));
        idle.apply(clock.at(2), Event::Restarted);
        assert!(!idle.fed() && !idle.busy());
        idle.output(clock.at(10), TICKING);
        assert_eq!(
            idle.due(),
            Some(clock.at(70)),
            "an old host's session is read by its output"
        );
        idle.apply(clock.at(11), update(1, State::default()));
        assert!(idle.fed());
    }

    /// Random host updates, output and input against a model: while fed, only input, busy ending, an error or a
    /// dialog opening moves the quiet period, and nothing is idle while something runs.
    #[test]
    fn a_fed_session_follows_the_host_over_random_runs() {
        let clock = Clock::new();
        let working = |state: &State| state.turn || state.tools > 0 || state.background > 0 || state.dialog;
        let nap = |state: &State| working(state) || state.ui;
        let end = |state: &State| working(state) || state.tasks > 0;
        for seed in 1..=300u64 {
            let mut random = Random(seed.wrapping_mul(0x2545_f491_4f6c_dd1d) | 1);
            let mut idle = Idle::new(clock.at(0), THRESHOLD);
            let (mut second, mut seq, mut state) = (0u64, 0u64, State::default());
            let mut fed = false;
            let mut last = 0u64;
            let mut leased = 0u64;
            for step in 0..400 {
                second += random.next(40);
                let at = clock.at(second);
                // The host's word that it is busy lapses when it stops repeating it.
                if fed && (nap(&state) || end(&state)) && second >= leased + LEASE.as_secs() {
                    last = last.max(leased + LEASE.as_secs());
                    state = State {
                        errors: state.errors,
                        ..State::default()
                    };
                }
                let busy_before = (nap(&state), end(&state));
                let mut note = String::new();
                match random.next(8) {
                    0 | 1 => {
                        let next = State {
                            turn: random.next(2) == 0,
                            tools: random.next(3) as u32,
                            background: random.next(2) as u32,
                            tasks: u32::from(random.next(4) == 0),
                            dialog: random.next(6) == 0,
                            ui: random.next(9) == 0,
                            starting: false,
                            errors: state.errors + u32::from(random.next(12) == 0),
                            errored: false,
                        };
                        seq += 1;
                        // Some updates are lost on the way: the host's numbers jump.
                        if random.next(5) == 0 {
                            seq += 1;
                        }
                        idle.apply(at, update(seq, next));
                        if next.errors > state.errors || next.dialog && !state.dialog {
                            last = second;
                        }
                        state = next;
                        fed = true;
                        leased = second;
                        note = format!("update {seq}");
                        // The end of busy for either purpose starts the quiet.
                        if busy_before.0 && !nap(&state) || busy_before.1 && !end(&state) {
                            last = second;
                        }
                    }
                    2 => {
                        idle.input(at);
                        last = second;
                    }
                    3 | 4 => {
                        idle.output(at, TICKING);
                        if !fed {
                            last = second;
                        }
                    }
                    5 => {
                        idle.output(at, REDRAW);
                    }
                    _ => {
                        idle.poll(at);
                    }
                }
                let busy = fed && nap(&state);
                let at_step = format!("seed {seed}, step {step}, second {second}, {note}");
                assert_eq!(idle.fed(), fed, "{at_step}");
                assert_eq!(idle.busy(), busy, "{at_step}");
                if busy {
                    assert!(!idle.is_idle(at), "{at_step}: idle while the host says it works");
                } else {
                    assert_eq!(idle.is_idle(at), second >= last + 60, "{at_step}");
                }
                let ending = idle.activity().is_idle_to(Purpose::End, at, THRESHOLD);
                if fed && end(&state) {
                    assert!(!ending, "{at_step}: idle to end while the host says it works");
                } else {
                    assert_eq!(ending, second >= last + 60, "{at_step}: to end");
                }
            }
        }
    }
}
