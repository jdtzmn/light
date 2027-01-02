//! The relocation engine: the rules for moving one running session to another host, as a state machine with no I/O.
//!
//! A relocation ends a session at an idle point and reopens it from its session file somewhere else, while its
//! terminal stays attached. This module is the mechanism and nothing else:
//!
//! - **Policy** (which sessions move, where, and when) lives with the callers. `light reload` asks for every session on
//!   a host of the old model to go to the default host, move-back asks for a moved session to return to it, and shard
//!   recycling asks for one to go to another shard; hibernation will ask the same way, through `Broker::relocate_session` (src/broker.rs), which wraps
//!   `request`.
//! - **Idleness** is not decided here. A caller feeds the answer of whatever detects it as `Event::Probe`. Today that
//!   is the host's `relocate` control op (host/controller.mjs, `relocation`), which also returns how to resume the
//!   session; any other detector that produces a `Probe` plugs in the same way, and tests use scripted ones.
//! - **Hosts** are not touched here either. The machine answers each event with one `Action` for the caller to carry
//!   out and reports the result as the next event, so the host can be a shard, a process of its own, or (later) a
//!   host of another lightd: nothing here assumes the target is in this process or built from this version.
//!
//! The invariants, which the tests check against a simulated world under random faults:
//!
//! - **Never duplicated**: at most one host has the session open at any time. The old host has quit before the
//!   machine asks anyone to reopen it (`Phase::Closing` → `Phase::Reopening`).
//! - **Never lost**: a target that fails to open the session is followed by one attempt to open it where it was
//!   (`Phase::Restoring`); only if that fails too does the session end, with its file intact and the error reported.
//! - **History never truncated**: the machine never writes the session file and the old host stops writing it before
//!   it quits (host/shared-session.mjs, `end`); the reopened session starts from the whole file.
//! - **One at a time**: a session has at most one relocation. A second request for one already closing is refused;
//!   for one still waiting for idle, it replaces it if it is from the same owner or of higher priority.
//!
//! Moving a session between lightds would add a `Target` variant and a handoff before `Reopen` (see the PR for what it
//! needs); the phases, events and invariants stay.

use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

/// How a policy wants its relocation paced. Each request carries its own, so a reload of every session and a drain of
/// one shard can differ.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pacing {
    /// How often a waiting relocation asks whether its session is idle.
    pub probe_every: Duration,
    /// The most relocations in this lightd that may be asking or closing or reopening at once for this one to ask, so a
    /// reload of many sessions does not end them all together.
    pub max_active: usize,
    /// How long to wait for an idle point before giving up (`Relocation::expired`); None waits as long as the session
    /// lives.
    pub deadline: Option<Duration>,
}

impl Default for Pacing {
    fn default() -> Self {
        Self {
            probe_every: Duration::from_secs(1),
            max_active: 2,
            deadline: None,
        }
    }
}

/// What a policy asks for.
#[derive(Clone, Debug)]
pub struct Request {
    pub target: Target,
    /// Why, for the terminal and the log.
    pub reason: String,
    /// Who asked. Only the owner withdraws a request, and settled outcomes name it.
    pub owner: String,
    /// A request for a session already waiting replaces the waiting one if it comes from the same owner or has a higher
    /// priority; otherwise it is refused.
    pub priority: u8,
    pub pacing: Pacing,
}

impl Request {
    pub fn new(owner: &str, target: Target, reason: impl Into<String>) -> Self {
        Self {
            target,
            reason: reason.into(),
            owner: owner.into(),
            priority: 0,
            pacing: Pacing::default(),
        }
    }
}

/// Where a session reopens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// A host of the model lightd is configured for when the session reopens: a shard with room, else a new one, or
    /// a process of its own for the dedicated model. It is resolved then, so a relocation that waits outlasts a reload.
    Default,
    /// A process of its own, whatever the configured model.
    Dedicated,
    /// This shard, which must still take sessions when the session reopens.
    Shard(u64),
}

/// How to open the session again: its session file, which must exist, and the arguments that resume it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Resume {
    pub file: PathBuf,
    pub args: Vec<String>,
}

/// The answer to "is this session at an idle point?": no turn running, no tool, nothing pending or typed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Probe {
    /// Now, and the host has already quit the session (the check and the quit were one step). It is to be reopened
    /// with this; a host whose answer was too big to carry it gives it when it exits (`Event::Closed`).
    Idle(Option<Resume>),
    /// Not yet, and why.
    Busy(String),
    /// The detector could not say (host busy or unreachable); it is asked again.
    Unavailable(String),
    /// The host cannot do this at all (it is older than the op): asking again would not change that.
    Unsupported(String),
}

/// How a relocation ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The session runs at its target.
    Moved,
    /// The target could not open it (the error); it runs where it was.
    Restored(String),
    /// Nothing moved: withdrawn, or the session ended or was killed first (why).
    Aborted(String),
    /// Neither the target nor the origin could open it; its file is intact. The errors, target's first.
    Lost(String, String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Waiting for an idle point; the session runs untouched.
    Waiting,
    /// The host has been asked whether the session is idle, and may already have quit it: nothing but the answer
    /// moves the relocation on. A withdrawal or a deadline that arrives now waits for the answer (`withdrawn`).
    Asking,
    /// A question went unanswered (the answer was lost, late, too big, or the host stalled): the host may have quit
    /// the session all the same, since its check and its quit are one step. What is typed stays held, a withdrawal
    /// waits, and the question is asked again (the host answers a repeat the same way) until the host answers or exits.
    Uncertain,
    /// Idle: the session is quitting in its host.
    Closing(Option<Resume>),
    /// Quit: the target is opening it. The session is open nowhere else.
    Reopening(Resume),
    /// The target failed, and the origin is opening it again.
    Restoring(Resume, String),
    Done(Outcome),
}

/// What happened, as the caller reports it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Probe(Probe),
    /// The old host ended after being asked to quit, with the way to reopen the session if its exit said.
    Closed(Option<Resume>),
    /// The session's host ended other than for this relocation: it quit by itself, crashed, or lost its terminal.
    HostGone(String),
    /// The new host has the session open.
    Opened,
    /// The new host did not open it, or ended before it did.
    OpenFailed(String),
    /// The policy no longer wants the move: its owner, and why. Only a relocation still waiting honours it, and only
    /// from the owner that asked: one that has quit goes on.
    Withdraw(String, String),
    /// The session is being killed: whatever phase, the relocation stops and the session ends.
    Kill(String),
}

/// What the caller does next.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Action {
    /// Nothing; wait for the next event.
    None,
    /// The host is quitting the session (the idle point is held: keep what is typed, send none of it), then report
    /// `Closed`.
    Quit(Option<Resume>),
    /// Open the session from `Resume` at the target, then report `Opened` or `OpenFailed`.
    Reopen(Target, Resume),
    /// Open it again where it was, then report `Opened` or `OpenFailed`.
    Restore(Resume),
    /// The relocation is over; say how, and free what it held.
    Finish(Outcome),
}

/// One session's relocation.
#[derive(Clone, Debug)]
pub struct Relocation {
    target: Target,
    phase: Phase,
    /// Why, for the terminal and the log.
    pub reason: String,
    pub owner: String,
    priority: u8,
    pacing: Pacing,
    since: Instant,
    next_probe: Instant,
    uncertain_at: Option<Instant>,
    /// The owner withdrew while the question was out: a no is final, a yes goes on (the host has quit).
    withdrawn: Option<String>,
}

/// A relocation that ended, for the policy that asked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Settled {
    pub owner: String,
    pub reason: String,
    pub outcome: Outcome,
}

/// The outcomes owners follow, so one that never reads them costs nothing. Each owner's queue keeps the latest `LIMIT`.
#[derive(Debug, Default)]
pub struct Outcomes {
    queues: std::collections::BTreeMap<String, std::collections::VecDeque<Settled>>,
}

impl Outcomes {
    const LIMIT: usize = 256;

    /// Starts keeping `owner`'s outcomes until it drains them.
    pub fn follow(&mut self, owner: &str) {
        self.queues.entry(owner.to_owned()).or_default();
    }

    /// Keeps `settled` for its owner if it follows, dropping the oldest if the owner has let too many pile up.
    pub fn push(&mut self, settled: Settled) {
        if let Some(queue) = self.queues.get_mut(&settled.owner) {
            if queue.len() == Self::LIMIT {
                queue.pop_front();
            }
            queue.push_back(settled);
        }
    }

    pub fn drain(&mut self, owner: &str) -> Vec<Settled> {
        self.queues
            .get_mut(owner)
            .map(|queue| queue.drain(..).collect())
            .unwrap_or_default()
    }
}

/// Why a request was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refused {
    /// The session is already closing or reopening.
    InProgress,
    /// A request from another owner, of the same or higher priority, is waiting.
    Taken(String),
}

/// Starts a relocation in `slot`, or replaces one still waiting (or being asked about) if `request` may: same owner,
/// or higher priority. A replacement starts its timing afresh, and the owner it displaced is returned as settled, so
/// it knows. A relocation that has begun to close is not disturbed: the caller may ask again once it is over.
pub fn request(slot: &mut Option<Relocation>, request: Request, now: Instant) -> Result<Option<Settled>, Refused> {
    match slot {
        Some(existing) if existing.pending() => {
            if existing.owner != request.owner && request.priority <= existing.priority {
                return Err(Refused::Taken(existing.owner.clone()));
            }
            let displaced = (existing.owner != request.owner).then(|| Settled {
                owner: existing.owner.clone(),
                reason: existing.reason.clone(),
                outcome: Outcome::Aborted(format!("replaced by {}", request.owner)),
            });
            existing.target = request.target;
            existing.reason = request.reason;
            existing.owner = request.owner;
            existing.priority = request.priority;
            existing.pacing = request.pacing;
            existing.since = now;
            // A question already out stays out; otherwise the new request is asked at once.
            if existing.waiting() || existing.uncertain() {
                existing.next_probe = now;
            }
            existing.withdrawn = None;
            Ok(displaced)
        }
        Some(existing) if !existing.finished() => Err(Refused::InProgress),
        _ => {
            *slot = Some(Relocation {
                target: request.target,
                phase: Phase::Waiting,
                reason: request.reason,
                owner: request.owner,
                priority: request.priority,
                pacing: request.pacing,
                since: now,
                next_probe: now,
                uncertain_at: None,
                withdrawn: None,
            });
            Ok(None)
        }
    }
}

impl Relocation {
    pub fn target(&self) -> &Target {
        &self.target
    }

    pub fn phase(&self) -> &Phase {
        &self.phase
    }

    pub fn finished(&self) -> bool {
        matches!(self.phase, Phase::Done(_))
    }

    /// Waiting for an idle point, with no question out.
    pub fn waiting(&self) -> bool {
        matches!(self.phase, Phase::Waiting)
    }

    /// A question went unanswered and the host may have quit: input stays held, and it is asked again.
    pub fn uncertain(&self) -> bool {
        matches!(self.phase, Phase::Uncertain)
    }

    /// The host has been asked and has not answered.
    pub fn asking_now(&self) -> bool {
        matches!(self.phase, Phase::Asking)
    }

    /// Still before the idle point: waiting or asking.
    pub fn pending(&self) -> bool {
        matches!(self.phase, Phase::Waiting | Phase::Asking | Phase::Uncertain)
    }

    /// Past the idle point: counts against `Pacing::max_active` and holds the session's input.
    pub fn active(&self) -> bool {
        matches!(
            self.phase,
            Phase::Closing(_) | Phase::Reopening(_) | Phase::Restoring(..)
        )
    }

    /// Whether to ask now whether the session is idle, given how many relocations are active.
    /// `active` counts every relocation past its idle point and every question in flight, this one's not included.
    pub fn probe_due(&self, now: Instant, active: usize) -> bool {
        // An uncertain move is asked again whatever else is moving: its session's input is held until it is settled.
        (self.waiting() || self.uncertain())
            && now >= self.next_probe
            && (self.uncertain() || active < self.pacing.max_active)
    }

    /// Uncertain for longer than `limit`: a host that is still alive after that long did not commit.
    pub fn uncertain_past(&self, now: Instant, limit: Duration) -> bool {
        self.uncertain() && self.uncertain_at.is_some_and(|at| now >= at + limit)
    }

    /// The question is being asked: no withdrawal or deadline ends the relocation until the answer is in.
    pub fn asking(&mut self, now: Instant) {
        self.next_probe = now + self.pacing.probe_every;
        if self.waiting() || self.uncertain() {
            self.phase = Phase::Asking;
        }
    }

    /// The question could not be put to the host after all: ask again later.
    pub fn later(&mut self, now: Instant) {
        self.next_probe = now + self.pacing.probe_every;
    }

    /// The session's host was replaced while the question was out (its shard died and the session was restarted
    /// elsewhere, or its work was dropped): the new host has not quit it, so the relocation waits again. The
    /// withdrawal it held, if any, is returned as (owner, why) for the caller to deliver now.
    pub fn host_replaced(&mut self, now: Instant) -> Option<(String, String)> {
        if !self.pending() {
            return None;
        }
        self.phase = Phase::Waiting;
        self.uncertain_at = None;
        // Not at once: the restarted host is still starting, and draws its screen first.
        self.next_probe = now + self.pacing.probe_every;
        self.withdrawn.take().map(|why| (self.owner.clone(), why))
    }

    /// A relocation still waiting (no question out) whose deadline has passed: the caller withdraws it as its owner.
    pub fn expired(&self, now: Instant) -> bool {
        self.waiting()
            && self
                .pacing
                .deadline
                .is_some_and(|deadline| now >= self.since + deadline)
    }

    pub fn outcome(&self) -> Option<&Outcome> {
        match &self.phase {
            Phase::Done(outcome) => Some(outcome),
            _ => None,
        }
    }

    /// The transition table: the next action for `event`. An event that makes no sense in the phase (a late probe
    /// reply, a duplicate close) is ignored.
    pub fn on(&mut self, event: Event, now: Instant) -> Action {
        use Phase::*;
        let phase = std::mem::replace(&mut self.phase, Waiting);
        let (next, action) = match (phase, event) {
            (done @ Done(_), _) => (done, Action::None),

            (_, Event::Kill(why)) => finish(Outcome::Aborted(why)),
            (Waiting | Asking | Uncertain | Closing(_), Event::HostGone(why)) => finish(Outcome::Aborted(why)),
            (phase @ (Reopening(_) | Restoring(..)), Event::HostGone(why)) => failed(phase, why),

            // A yes means the host has quit: a withdrawal that came while it was asked is too late to matter.
            (Waiting | Asking | Uncertain, Event::Probe(Probe::Idle(resume))) => {
                (Closing(resume.clone()), Action::Quit(resume))
            }
            // The host's exit says it quit for this relocation though its answer never arrived: that was a yes.
            (Waiting | Asking | Uncertain, Event::Probe(Probe::Unsupported(why))) => finish(Outcome::Aborted(why)),
            (Waiting, Event::Withdraw(owner, why)) if owner == self.owner => finish(Outcome::Aborted(why)),
            // The question is out: the answer decides. A no after a withdrawal ends it; a yes goes on.
            (phase @ (Asking | Uncertain), Event::Withdraw(owner, why)) if owner == self.owner => {
                self.withdrawn = Some(why);
                (phase, Action::None)
            }
            // No answer: the host may have quit, so neither a withdrawal nor the input fence is let go of.
            (Asking | Uncertain, Event::Probe(Probe::Unavailable(_))) => (Uncertain, Action::None),
            // A no is final: the host did not quit.
            (Asking | Uncertain, Event::Probe(Probe::Busy(_))) => match self.withdrawn.take() {
                Some(why) => finish(Outcome::Aborted(why)),
                None => (Waiting, Action::None),
            },
            (Closing(resume), Event::Closed(exited)) => match exited.or(resume) {
                Some(resume) => (Reopening(resume.clone()), Action::Reopen(self.target.clone(), resume)),
                None => finish(Outcome::Aborted("nothing says how to reopen it".into())),
            },
            (Reopening(_), Event::Opened) => finish(Outcome::Moved),
            (Restoring(_, error), Event::Opened) => finish(Outcome::Restored(error)),
            (phase @ (Reopening(_) | Restoring(..)), Event::OpenFailed(why)) => failed(phase, why),

            // Everything else is stale: a probe answered after the idle point was taken or after the end, a withdrawal
            // of a move that has already quit, a close or an open that no one is waiting for.
            (phase, _) => (phase, Action::None),
        };
        // The clock runs from when the move first became uncertain, through any re-ask (Asking) and a held withdrawal;
        // it stops only when the phase leaves both.
        match next {
            Phase::Uncertain => {
                self.uncertain_at.get_or_insert(now);
            }
            Phase::Asking => {}
            _ => self.uncertain_at = None,
        }
        self.phase = next;
        action
    }
}

/// The target, or the origin after it, did not open the session.
fn failed(phase: Phase, why: String) -> (Phase, Action) {
    match phase {
        Phase::Reopening(resume) => (Phase::Restoring(resume.clone(), why), Action::Restore(resume)),
        Phase::Restoring(_, first) => finish(Outcome::Lost(first, why)),
        other => (other, Action::None),
    }
}

fn finish(outcome: Outcome) -> (Phase, Action) {
    (Phase::Done(outcome.clone()), Action::Finish(outcome))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resume() -> Resume {
        Resume {
            file: "/s/session.jsonl".into(),
            args: vec!["--session".into(), "/s/session.jsonl".into()],
        }
    }

    fn started(target: Target) -> Relocation {
        let mut slot = None;
        request(&mut slot, Request::new("test", target, "test"), Instant::now()).unwrap();
        slot.unwrap()
    }

    fn in_phase(name: &str) -> Relocation {
        let mut relocation = started(Target::Default);
        match name {
            "waiting" => {}
            "closing" => {
                relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now());
            }
            "reopening" => {
                relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now());
                relocation.on(Event::Closed(None), Instant::now());
            }
            "restoring" => {
                relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now());
                relocation.on(Event::Closed(None), Instant::now());
                relocation.on(Event::OpenFailed("no room".into()), Instant::now());
            }
            "done" => {
                relocation.on(Event::Kill("killed".into()), Instant::now());
            }
            _ => unreachable!(),
        }
        relocation
    }

    fn events() -> Vec<Event> {
        vec![
            Event::Probe(Probe::Idle(Some(resume()))),
            Event::Probe(Probe::Busy("a turn is running".into())),
            Event::Probe(Probe::Unavailable("host busy".into())),
            Event::Probe(Probe::Unsupported("old host".into())),
            Event::Closed(None),
            Event::HostGone("exited".into()),
            Event::Opened,
            Event::OpenFailed("refused".into()),
            Event::Withdraw("test".into(), "model is back".into()),
            Event::Kill("light kill".into()),
        ]
    }

    #[test]
    fn a_session_that_goes_idle_quits_closes_and_reopens_at_the_target() {
        let mut relocation = started(Target::Shard(7));
        assert_eq!(
            relocation.on(Event::Probe(Probe::Busy("turn".into())), Instant::now()),
            Action::None
        );
        assert!(relocation.waiting());
        assert_eq!(
            relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now()),
            Action::Quit(Some(resume()))
        );
        assert!(relocation.active());
        assert_eq!(
            relocation.on(Event::Closed(None), Instant::now()),
            Action::Reopen(Target::Shard(7), resume())
        );
        assert_eq!(
            relocation.on(Event::Opened, Instant::now()),
            Action::Finish(Outcome::Moved)
        );
        assert_eq!(relocation.outcome(), Some(&Outcome::Moved));
        assert!(!relocation.active());
    }

    #[test]
    fn a_target_that_fails_is_followed_by_the_origin() {
        let mut relocation = in_phase("reopening");
        assert_eq!(
            relocation.on(Event::OpenFailed("full".into()), Instant::now()),
            Action::Restore(resume())
        );
        assert_eq!(
            relocation.on(Event::Opened, Instant::now()),
            Action::Finish(Outcome::Restored("full".into()))
        );
    }

    #[test]
    fn a_target_that_dies_mid_open_counts_as_failing_to_open() {
        let mut relocation = in_phase("reopening");
        assert_eq!(
            relocation.on(Event::HostGone("crashed".into()), Instant::now()),
            Action::Restore(resume())
        );
    }

    #[test]
    fn a_session_neither_host_can_open_ends_with_both_errors() {
        let mut relocation = in_phase("restoring");
        assert_eq!(
            relocation.on(Event::OpenFailed("origin gone".into()), Instant::now()),
            Action::Finish(Outcome::Lost("no room".into(), "origin gone".into()))
        );
    }

    #[test]
    fn the_old_host_ending_before_the_move_ends_the_session_not_the_move() {
        for phase in ["waiting", "closing"] {
            let mut relocation = in_phase(phase);
            assert_eq!(
                relocation.on(Event::HostGone("exited".into()), Instant::now()),
                Action::Finish(Outcome::Aborted("exited".into())),
                "{phase}"
            );
        }
    }

    #[test]
    fn withdrawing_works_only_while_waiting() {
        let mut waiting = in_phase("waiting");
        assert_eq!(
            waiting.on(Event::Withdraw("test".into(), "back".into()), Instant::now()),
            Action::Finish(Outcome::Aborted("back".into()))
        );
        for phase in ["closing", "reopening", "restoring"] {
            let mut relocation = in_phase(phase);
            let before = relocation.phase().clone();
            assert_eq!(
                relocation.on(Event::Withdraw("test".into(), "back".into()), Instant::now()),
                Action::None,
                "{phase}"
            );
            assert_eq!(relocation.phase(), &before, "{phase}");
        }
    }

    #[test]
    fn a_kill_ends_a_relocation_in_any_phase() {
        for phase in ["waiting", "closing", "reopening", "restoring"] {
            let mut relocation = in_phase(phase);
            assert_eq!(
                relocation.on(Event::Kill("light kill".into()), Instant::now()),
                Action::Finish(Outcome::Aborted("light kill".into())),
                "{phase}"
            );
        }
    }

    #[test]
    fn a_finished_relocation_ignores_everything() {
        for event in events() {
            let mut relocation = in_phase("done");
            let before = relocation.phase().clone();
            assert_eq!(relocation.on(event, Instant::now()), Action::None);
            assert_eq!(relocation.phase(), &before);
        }
    }

    #[test]
    fn every_event_in_every_phase_leaves_a_valid_phase_and_never_reopens_twice() {
        for phase in ["waiting", "closing", "reopening", "restoring", "done"] {
            for event in events() {
                let mut relocation = in_phase(phase);
                let action = relocation.on(event.clone(), Instant::now());
                // A reopen is asked only straight after the old host closed.
                if matches!(action, Action::Reopen(..)) {
                    assert!(phase == "closing" && event == Event::Closed(None), "{phase} {event:?}");
                }
                // A quit only from waiting, on an idle probe.
                if matches!(action, Action::Quit(_)) {
                    assert!(phase == "waiting" && matches!(event, Event::Probe(Probe::Idle(_))));
                }
                // A restore only after a reopen failed.
                if matches!(action, Action::Restore(_)) {
                    assert!(phase == "reopening", "{phase} {event:?}");
                }
                // A finish always leaves it finished, and only then.
                assert_eq!(
                    matches!(action, Action::Finish(_)),
                    relocation.finished() && phase != "done"
                );
            }
        }
    }

    #[test]
    fn stale_answers_do_nothing() {
        let mut relocation = in_phase("closing");
        assert_eq!(
            relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now()),
            Action::None
        );
        assert_eq!(relocation.on(Event::Opened, Instant::now()), Action::None);
        let mut relocation = in_phase("reopening");
        assert_eq!(relocation.on(Event::Closed(None), Instant::now()), Action::None);
        assert_eq!(
            relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now()),
            Action::None
        );
    }

    fn ask(
        slot: &mut Option<Relocation>,
        owner: &str,
        priority: u8,
        target: Target,
        why: &str,
    ) -> Result<Option<Settled>, Refused> {
        let mut asked = Request::new(owner, target, why);
        asked.priority = priority;
        request(slot, asked, Instant::now())
    }

    #[test]
    fn a_second_request_retargets_a_waiting_relocation_and_is_refused_once_it_has_begun() {
        let mut slot = None;
        ask(&mut slot, "reload", 0, Target::Default, "reload").unwrap();
        ask(&mut slot, "reload", 0, Target::Dedicated, "reload again").unwrap();
        assert_eq!(slot.as_ref().unwrap().target(), &Target::Dedicated);
        assert_eq!(slot.as_ref().unwrap().reason, "reload again");
        slot.as_mut()
            .unwrap()
            .on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now());
        assert_eq!(
            ask(&mut slot, "reload", 0, Target::Default, "x"),
            Err(Refused::InProgress)
        );
        assert_eq!(slot.as_ref().unwrap().target(), &Target::Dedicated);
        // Once it is over, a new one may start.
        slot.as_mut().unwrap().on(Event::Kill("killed".into()), Instant::now());
        assert!(ask(&mut slot, "reload", 0, Target::Default, "x").is_ok());
        assert!(slot.unwrap().waiting());
    }

    #[test]
    fn another_owner_replaces_a_waiting_request_only_with_a_higher_priority_and_only_the_owner_withdraws() {
        let mut slot = None;
        ask(&mut slot, "reload", 1, Target::Default, "reload").unwrap();
        assert_eq!(
            ask(&mut slot, "drain", 1, Target::Shard(3), "drain"),
            Err(Refused::Taken("reload".into()))
        );
        assert_eq!(slot.as_ref().unwrap().owner, "reload");
        let relocation = slot.as_mut().unwrap();
        assert_eq!(
            relocation.on(Event::Withdraw("drain".into(), "no".into()), Instant::now()),
            Action::None
        );
        assert!(relocation.waiting(), "another owner cannot withdraw it");
        ask(&mut slot, "drain", 2, Target::Shard(3), "drain").unwrap();
        assert_eq!(slot.as_ref().unwrap().owner, "drain");
        assert_eq!(slot.as_ref().unwrap().target(), &Target::Shard(3));
        assert_eq!(
            slot.as_mut()
                .unwrap()
                .on(Event::Withdraw("drain".into(), "done".into()), Instant::now()),
            Action::Finish(Outcome::Aborted("done".into()))
        );
    }

    #[test]
    fn a_host_that_cannot_relocate_ends_the_relocation_for_good() {
        let mut relocation = started(Target::Default);
        assert_eq!(
            relocation.on(Event::Probe(Probe::Unsupported("old host".into())), Instant::now()),
            Action::Finish(Outcome::Aborted("old host".into()))
        );
    }

    #[test]
    fn pacing_is_per_request() {
        let now = Instant::now();
        let mut slot = None;
        let mut asked = Request::new("t", Target::Default, "t");
        asked.pacing = Pacing {
            probe_every: Duration::from_secs(5),
            max_active: 1,
            deadline: Some(Duration::from_secs(60)),
        };
        request(&mut slot, asked, now).unwrap();
        let mut relocation = slot.unwrap();
        assert!(relocation.probe_due(now, 0));
        assert!(!relocation.probe_due(now, 1), "this request allows one at a time");
        relocation.asking(now);
        relocation.on(Event::Probe(Probe::Busy("a turn".into())), Instant::now());
        assert!(!relocation.probe_due(now + Duration::from_secs(4), 0));
        assert!(relocation.probe_due(now + Duration::from_secs(5), 0));
        assert!(!relocation.expired(now + Duration::from_secs(59)));
        assert!(relocation.expired(now + Duration::from_secs(60)));
        let mut default = started(Target::Default);
        assert!(
            !default.expired(now + Duration::from_secs(10_000)),
            "no deadline by default"
        );
        default.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now());
        assert!(
            !default.probe_due(now + Duration::from_secs(10_000), 0),
            "no more probes once it has quit"
        );
    }

    /// A session and its two hosts, simulated: what the real ones must not break.
    #[derive(Default)]
    struct World {
        /// The session file: entries only ever appended.
        file: Vec<u32>,
        /// Which hosts have it open: the origin, then whichever opened it since.
        open: Vec<&'static str>,
        written_by_closed_host: bool,
    }

    impl World {
        fn append(&mut self, host: &'static str, entry: u32) {
            if !self.open.contains(&host) {
                self.written_by_closed_host = true;
            }
            self.file.push(entry);
        }
    }

    /// Drives one relocation with a seeded generator of events and faults, checking the invariants after every step.
    fn run(seed: u64) -> Outcome {
        let mut random = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut next = move |bound: u64| {
            random ^= random << 13;
            random ^= random >> 7;
            random ^= random << 17;
            random % bound
        };
        let mut world = World {
            file: (0..5).collect(),
            open: vec!["origin"],
            ..World::default()
        };
        let target = match next(3) {
            0 => Target::Default,
            1 => Target::Dedicated,
            _ => Target::Shard(1),
        };
        let mut relocation = started(target);
        let mut quit_sent = false;
        let mut entries = 100;
        let mut steps = 0;
        while !relocation.finished() {
            steps += 1;
            assert!(steps < 200, "seed {seed}: the relocation did not end");
            let fault = next(10) == 0;
            let history = world.file.len();
            if relocation.waiting() && next(2) == 0 {
                relocation.asking(Instant::now());
            }
            let event = match relocation.phase().clone() {
                Phase::Waiting | Phase::Asking | Phase::Uncertain => {
                    // The user types or a turn runs: the session writes entries, and is busy until it stops.
                    if next(3) == 0 {
                        entries += 1;
                        world.append("origin", entries);
                        Event::Probe(Probe::Busy("a turn is running".into()))
                    } else if next(8) == 0 {
                        Event::Probe(Probe::Unavailable("host busy".into()))
                    } else if fault && next(2) == 0 {
                        // Pi quits by itself, or the host crashes.
                        world.open.clear();
                        Event::HostGone("exited".into())
                    } else if fault {
                        Event::Withdraw("test".into(), "back on the old model".into())
                    } else {
                        Event::Probe(Probe::Idle(Some(resume())))
                    }
                }
                Phase::Closing(_) => {
                    if fault && next(2) == 0 {
                        // The old host crashes mid-quit or the user kills the session.
                        world.open.clear();
                        Event::HostGone("crashed".into())
                    } else if fault {
                        world.open.clear();
                        Event::Kill("light kill".into())
                    } else if next(4) == 0 {
                        // A late answer to an earlier probe, or a withdrawal that comes too late.
                        Event::Withdraw("test".into(), "too late".into())
                    } else {
                        // Pi finishes what it was writing, then exits: nothing more is written.
                        world.open.clear();
                        Event::Closed(None)
                    }
                }
                Phase::Reopening(_) | Phase::Restoring(..) => {
                    let restoring = matches!(relocation.phase(), Phase::Restoring(..));
                    let host = if restoring { "origin" } else { "target" };
                    if fault && next(3) == 0 {
                        Event::Kill("light kill".into())
                    } else if fault {
                        Event::OpenFailed("refused".into())
                    } else if next(6) == 0 {
                        Event::HostGone("crashed".into())
                    } else {
                        // It opens the whole file; the user may type as soon as it draws.
                        world.open.push(if restoring { "origin" } else { "target" });
                        assert_eq!(world.open.len(), 1, "seed {seed}: the session is open twice");
                        let _ = host;
                        Event::Opened
                    }
                }
                Phase::Done(_) => unreachable!(),
            };
            let action = relocation.on(event, Instant::now());
            match action {
                Action::Quit(_) => quit_sent = true,
                Action::Reopen(..) | Action::Restore(_) => {
                    assert!(quit_sent, "seed {seed}: reopened before the old host quit");
                    assert!(world.open.is_empty(), "seed {seed}: reopened while it was open");
                }
                Action::Finish(_) | Action::None => {}
            }
            assert!(world.open.len() <= 1, "seed {seed}: duplicated");
            assert!(world.file.len() >= history, "seed {seed}: history shrank");
            assert!(!world.written_by_closed_host);
        }
        let outcome = relocation.outcome().unwrap().clone();
        assert!(
            world.file.starts_with(&(0..5).collect::<Vec<_>>()),
            "seed {seed}: history lost"
        );
        match &outcome {
            Outcome::Moved | Outcome::Restored(_) => assert_eq!(world.open.len(), 1, "seed {seed}: lost"),
            // The session ended or never moved: nothing may be left running that this relocation opened.
            Outcome::Aborted(_) | Outcome::Lost(..) => {
                assert!(
                    world.open.is_empty() || !quit_sent,
                    "seed {seed}: {outcome:?} with {:?}",
                    world.open
                )
            }
        }
        outcome
    }

    #[test]
    fn a_thousand_random_relocations_never_lose_or_duplicate_a_session() {
        let mut seen = std::collections::BTreeSet::new();
        for seed in 1..=1000 {
            seen.insert(match run(seed) {
                Outcome::Moved => "moved",
                Outcome::Restored(_) => "restored",
                Outcome::Aborted(_) => "aborted",
                Outcome::Lost(..) => "lost",
            });
        }
        assert_eq!(seen.len(), 4, "every outcome is reached: {seen:?}");
    }

    #[test]
    fn a_question_in_flight_cannot_be_ended_by_a_withdrawal_or_a_deadline() {
        let now = Instant::now();
        let mut slot = None;
        let mut asked = Request::new("reload", Target::Default, "t");
        asked.pacing.deadline = Some(Duration::from_secs(5));
        request(&mut slot, asked, now).unwrap();
        let relocation = slot.as_mut().unwrap();
        relocation.asking(now);
        assert!(relocation.asking_now() && !relocation.waiting());
        assert!(
            !relocation.expired(now + Duration::from_secs(60)),
            "no deadline while asked"
        );
        // A withdrawal waits for the answer: a yes goes on (the host has quit), a no ends it.
        assert_eq!(
            relocation.on(Event::Withdraw("reload".into(), "back".into()), Instant::now()),
            Action::None
        );
        assert!(relocation.asking_now());
        assert_eq!(
            relocation.on(Event::Probe(Probe::Idle(Some(resume()))), Instant::now()),
            Action::Quit(Some(resume()))
        );
        let mut again = started(Target::Default);
        again.asking(now);
        again.on(Event::Withdraw("test".into(), "back".into()), Instant::now());
        assert_eq!(
            again.on(Event::Probe(Probe::Busy("a turn".into())), Instant::now()),
            Action::Finish(Outcome::Aborted("back".into()))
        );
        let mut plain = started(Target::Default);
        plain.asking(now);
        assert_eq!(
            plain.on(Event::Probe(Probe::Busy("a turn".into())), Instant::now()),
            Action::None
        );
        assert!(plain.waiting(), "a no without a withdrawal goes back to waiting");
    }

    #[test]
    fn an_uncertain_move_is_asked_again_past_the_cap_and_is_stale_after_the_limit() {
        let now = Instant::now();
        let mut relocation = started(Target::Default);
        relocation.asking(now);
        relocation.on(Event::Probe(Probe::Unavailable("lost".into())), Instant::now());
        let later = now + Duration::from_secs(2);
        // A waiting move honours the cap; an uncertain one does not.
        assert!(!started(Target::Default).probe_due(later, 2));
        assert!(relocation.probe_due(later, 2));
        assert!(!relocation.uncertain_past(now + Duration::from_secs(1), Duration::from_secs(10)));
        assert!(relocation.uncertain_past(now + Duration::from_secs(11), Duration::from_secs(10)));
        // Asking again does not restart the clock; a definite answer clears it.
        relocation.asking(later);
        relocation.on(Event::Probe(Probe::Unavailable("lost".into())), Instant::now());
        assert!(relocation.uncertain_past(now + Duration::from_secs(11), Duration::from_secs(10)));
        relocation.asking(later);
        relocation.on(Event::Probe(Probe::Busy("a turn".into())), Instant::now());
        assert!(!relocation.uncertain_past(now + Duration::from_secs(60), Duration::from_secs(10)));
    }

    #[test]
    fn the_uncertain_clock_survives_a_withdrawal_and_a_re_ask_and_dies_with_a_replaced_host() {
        let now = Instant::now();
        let limit = Duration::from_secs(10);
        let mut relocation = started(Target::Default);
        relocation.asking(now);
        relocation.on(Event::Probe(Probe::Unavailable("lost".into())), now);
        // A withdrawal during a re-ask is held and does not restart the clock.
        let later = now + Duration::from_secs(8);
        relocation.asking(later);
        relocation.on(Event::Withdraw("test".into(), "back".into()), later);
        assert!(relocation.uncertain_at.is_some());
        assert!(relocation.uncertain_at == Some(now) && !relocation.uncertain_past(later, limit));
        relocation.on(Event::Probe(Probe::Unavailable("lost".into())), later);
        assert!(relocation.uncertain_past(now + Duration::from_secs(11), limit));
        // A replaced host cannot have quit: the clock is gone with the question.
        relocation.host_replaced(later);
        assert!(relocation.uncertain_at.is_none());
        assert!(!relocation.uncertain_past(now + Duration::from_secs(60), limit));
    }

    #[test]
    fn an_unanswered_commit_leaves_the_move_uncertain_until_the_host_exits_or_answers() {
        let now = Instant::now();
        let mut slot = None;
        let mut asked = Request::new("reload", Target::Default, "t");
        asked.pacing.deadline = Some(Duration::from_secs(5));
        request(&mut slot, asked, now).unwrap();
        let relocation = slot.as_mut().unwrap();
        relocation.asking(now);
        assert_eq!(
            relocation.on(Event::Probe(Probe::Unavailable("lost".into())), Instant::now()),
            Action::None
        );
        assert!(relocation.uncertain() && relocation.pending() && !relocation.finished());
        // The host may have quit: no deadline, and a withdrawal is held, not honoured.
        assert!(!relocation.expired(now + Duration::from_secs(60)));
        assert_eq!(
            relocation.on(Event::Withdraw("reload".into(), "back".into()), Instant::now()),
            Action::None
        );
        assert!(relocation.uncertain());
        // Asked again, and the answer is no: the held withdrawal ends it.
        relocation.asking(now);
        assert_eq!(
            relocation.on(Event::Probe(Probe::Busy("a turn".into())), Instant::now()),
            Action::Finish(Outcome::Aborted("back".into()))
        );
        // Asked again, and a yes (or the host's exit, as Idle(None)) goes on to the move whatever was held.
        let mut moving = started(Target::Default);
        moving.asking(now);
        moving.on(Event::Probe(Probe::Unavailable("lost".into())), Instant::now());
        moving.on(Event::Withdraw("test".into(), "back".into()), Instant::now());
        assert_eq!(
            moving.on(Event::Probe(Probe::Idle(None)), Instant::now()),
            Action::Quit(None)
        );
        // A replaced host (its shard died) cannot have quit: waiting again, and the held withdrawal comes back.
        let mut replaced = started(Target::Default);
        replaced.asking(now);
        replaced.on(Event::Probe(Probe::Unavailable("lost".into())), Instant::now());
        replaced.on(Event::Withdraw("test".into(), "back".into()), Instant::now());
        assert_eq!(replaced.host_replaced(now), Some(("test".into(), "back".into())));
        assert!(replaced.waiting());
    }

    #[test]
    fn a_host_that_exited_for_the_move_says_how_to_reopen_even_if_its_answer_was_lost() {
        let mut relocation = started(Target::Default);
        relocation.asking(Instant::now());
        // The answer never came; the host's exit carried the way to reopen.
        assert_eq!(
            relocation.on(Event::Probe(Probe::Idle(None)), Instant::now()),
            Action::Quit(None)
        );
        assert_eq!(
            relocation.on(Event::Closed(Some(resume())), Instant::now()),
            Action::Reopen(Target::Default, resume())
        );
        let mut nothing = started(Target::Default);
        nothing.on(Event::Probe(Probe::Idle(None)), Instant::now());
        assert!(matches!(
            nothing.on(Event::Closed(None), Instant::now()),
            Action::Finish(Outcome::Aborted(_))
        ));
    }

    #[test]
    fn a_replacement_has_fresh_timing_and_the_owner_it_displaced_hears_of_it() {
        let now = Instant::now();
        let mut slot = None;
        let mut first = Request::new("reload", Target::Default, "reload");
        first.pacing.deadline = Some(Duration::from_secs(10));
        first.priority = 1;
        request(&mut slot, first, now).unwrap();
        let later = now + Duration::from_secs(9);
        let mut second = Request::new("drain", Target::Shard(2), "drain");
        second.priority = 2;
        second.pacing.deadline = Some(Duration::from_secs(10));
        let displaced = request(&mut slot, second, later).unwrap();
        assert_eq!(
            displaced,
            Some(Settled {
                owner: "reload".into(),
                reason: "reload".into(),
                outcome: Outcome::Aborted("replaced by drain".into())
            })
        );
        let relocation = slot.as_ref().unwrap();
        assert!(
            !relocation.expired(later + Duration::from_secs(5)),
            "its clock started at the replacement"
        );
        assert!(relocation.expired(later + Duration::from_secs(10)));
        assert!(relocation.probe_due(later, 0));
    }

    #[test]
    fn the_default_pacing_lets_two_relocations_be_active_and_no_more() {
        let relocation = started(Target::Default);
        let now = Instant::now();
        assert!(relocation.probe_due(now, 0));
        assert!(relocation.probe_due(now, 1));
        assert!(!relocation.probe_due(now, 2));
    }

    #[test]
    fn outcomes_are_kept_only_for_owners_that_follow_them_and_only_the_latest() {
        let settled = |owner: &str, n: usize| Settled {
            owner: owner.into(),
            reason: n.to_string(),
            outcome: Outcome::Moved,
        };
        let mut outcomes = Outcomes::default();
        outcomes.push(settled("reload", 0));
        assert!(
            outcomes.drain("reload").is_empty(),
            "nobody follows reload: nothing is kept"
        );
        outcomes.follow("drain");
        for n in 0..300 {
            outcomes.push(settled("drain", n));
        }
        let kept = outcomes.drain("drain");
        assert_eq!(kept.len(), 256);
        assert_eq!(kept[0].reason, "44", "the oldest are dropped");
        assert!(outcomes.drain("drain").is_empty());
    }
}
