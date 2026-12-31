//! Policies that ask for relocations (`Broker::relocate_session`). The mechanism is in `relocation.rs` and
//! `crate::relocate`; this file only decides which sessions move, and where. A policy that acts on idle sessions
//! runs from `supervise` each tick, as `hibernate_idle` does, and reads idleness with `idle::Purpose::End` when what
//! it does ends the host.

use super::hibernation::HIBERNATE;
use super::*;
use crate::relocate::{Event, Request, Target};

/// The owner of the moves `light reload` asks for.
const RELOAD: &str = "reload";
/// Reload's moves replace a waiting hibernation, which may wait for hours on a session that keeps saying no.
const RELOAD_PRIORITY: u8 = 1;

/// The owner of the moves that take a session its shared host moved to its own process back to a shared one.
const MOVE_BACK: &str = "move-back";

/// How long a moved session is idle before it moves back. A dedicated process costs several times what a session in a
/// shard does, and the host moved it for what one turn did: once the session has been quiet this long, the turn that
/// harmed the others is long over. If it harms them again, its host moves it out again.
pub(super) const MOVE_BACK_IDLE: Duration = Duration::from_secs(10 * 60);

/// How long one ask to move back waits for an idle point before it is withdrawn.
const MOVE_BACK_WAIT: Duration = Duration::from_secs(60);

/// A session moved out again within this long of being asked back is a repeat: its next idle period doubles.
pub(super) const MOVE_BACK_STREAK: Duration = Duration::from_secs(60 * 60);

/// The most the idle period doubles for repeats: 8 × 10 min.
const MOVE_BACK_MAX_DOUBLINGS: u32 = 3;

/// How long a session moved out `streak` times in a row must be idle before it moves back: `idle`, doubled for each
/// repeat, up to `MOVE_BACK_MAX_DOUBLINGS` times. An extension that harms its neighbours on a timer, with nobody at the
/// terminal, would otherwise freeze them, and reload in the shard, once every period forever.
pub(super) fn move_back_after(idle: Duration, streak: u32) -> Duration {
    idle * 2u32.pow(streak.saturating_sub(1).min(MOVE_BACK_MAX_DOUBLINGS))
}

impl Broker {
    /// `light reload` changed the model: sessions on another one move to it when idle; those whose model it now
    /// is no longer need to. Returns how many sessions are moving, by the model they leave.
    pub(super) fn relocate_to_model(&mut self, model: Model, move_all: bool) -> serde_json::Map<String, Value> {
        let slots: Vec<_> = self.sessions.keys().copied().collect();
        let mut moving = serde_json::Map::new();
        for slot in slots {
            let session = self.sessions.get_mut(&slot).unwrap();
            let wrong = session.host_model != model;
            if !wrong {
                session.reload_again = false;
                // A question in flight is answered first (the engine holds the withdrawal until then); a yes finishes the
                // move to where the model now says.
                if session
                    .relocation
                    .as_ref()
                    .is_some_and(|relocation| relocation.pending() && relocation.owner == RELOAD)
                {
                    self.drive(
                        slot,
                        Event::Withdraw(RELOAD.into(), format!("host.model is {} again", model.name())),
                    );
                }
                continue;
            }
            let from = session.host_model.name();
            // A session moved to its own process on purpose stays there, and a dedicated one is not a shard's to move.
            if session.moved.is_some()
                || session.hibernated()
                || !(move_all
                    || session
                        .relocation
                        .as_ref()
                        .is_some_and(|relocation| relocation.owner == RELOAD))
            {
                continue;
            }
            let reason = format!("host.model is now {}", model.name());
            let mut request = Request::new(RELOAD, Target::Default, reason);
            request.priority = RELOAD_PRIORITY;
            match self.relocate_session(slot, request) {
                Ok(()) => {}
                // Already closing or reopening for an earlier move, which may end on another model, or waking from
                // hibernation on the model before this one: it is asked again once it is up (`reload_after_move`).
                Err(_) if self.sessions[&slot].relocating() || self.sessions[&slot].waking.is_some() => {
                    self.sessions.get_mut(&slot).unwrap().reload_again = true
                }
                Err(_) => continue,
            }
            let count = moving.entry(from).or_insert(json!(0));
            *count = json!(count.as_u64().unwrap() + 1);
        }
        moving
    }

    /// A move, or a resume from hibernation, that a reload found already under way is over, and the session is up where
    /// it ended: it moves again if that is not on the model now configured.
    pub(super) fn reload_after_move(&mut self, slot: SessionId) {
        let model = self.host.model;
        let session = &self.sessions[&slot];
        if session.host_model == model || session.moved.is_some() {
            return;
        }
        let mut request = Request::new(RELOAD, Target::Default, format!("host.model is now {}", model.name()));
        request.priority = RELOAD_PRIORITY;
        let _ = self.relocate_session(slot, request);
    }

    /// Asks for a session moved to its own process to go back to a shared host once it has been idle there for
    /// `move_back_idle` (longer for repeats, `move_back_after`), and withdraws a waiting ask when it is busy again: it
    /// moves at a quiet point, not as a turn ends. Only when lightd shares hosts: under the dedicated model every
    /// session has a process of its own, so an ask made before a reload to it is withdrawn. (One already put to the
    /// host is answered first; a yes then reopens the session in a process of its own again.)
    pub(super) fn move_back(&mut self) {
        if self.stopping {
            return;
        }
        let shared = self.host.model != Model::Dedicated;
        let now = Instant::now();
        let mut ask = Vec::new();
        let mut withdraw = Vec::new();
        for (&slot, session) in &self.sessions {
            // A hibernated session has no host to move; it resumes where `moved` says (hibernation.rs).
            if session.moved.is_none()
                || session.host_model != Model::Dedicated
                || session.hibernated()
                || session.waking.is_some()
            {
                continue;
            }
            let activity = &session.auto_nap.activity;
            let idle = move_back_after(self.move_back_idle, session.moved_streak);
            // A host whose busy report lapsed may be stuck, and a stuck host leaves a probe unanswered, holding what is
            // typed (Ctrl-C too) until the relocation gives up on it: wait for the host's next word instead.
            let quiet = shared && activity.is_idle_for(now, idle) && !activity.lease_lapsed(now);
            match &session.relocation {
                Some(relocation) if relocation.owner == MOVE_BACK && relocation.pending() && !quiet => {
                    let why = if shared {
                        "it is busy again"
                    } else {
                        "host.model is dedicated"
                    };
                    withdraw.push((slot, why))
                }
                Some(_) => {}
                None if quiet
                    && session.moving.is_none()
                    && session.quit.is_none()
                    && session.writer.is_some()
                    && !session.starting()
                    // Idle time from before it was moved out does not count here. A move back that failed reopened the
                    // session in a process of its own again, and one that found no idle point was withdrawn: ask again
                    // only after another idle period.
                    && session.evicted_at.max(session.moved_back_asked).is_none_or(|at| now >= at + idle) =>
                {
                    ask.push(slot)
                }
                None => {}
            }
        }
        for (slot, why) in withdraw {
            self.drive(slot, Event::Withdraw(MOVE_BACK.into(), why.into()));
        }
        for slot in ask {
            let idle = move_back_after(self.move_back_idle, self.sessions[&slot].moved_streak);
            let reason = format!("back to a shared host after {} idle in its own process", minutes(idle));
            let mut request = Request::new(MOVE_BACK, Target::Default, reason);
            // A session left with an unsent draft has no idle point to move at (a dialog makes it busy, so it is not
            // asked at all): stop asking its host every second, and try again after another idle period.
            request.pacing.deadline = Some(MOVE_BACK_WAIT);
            if self.relocate_session(slot, request).is_ok() {
                self.sessions.get_mut(&slot).unwrap().moved_back_asked = Some(now);
            }
        }
    }
}

impl Broker {
    /// Sessions idle long enough hibernate (src/broker/hibernation.rs): asked to through the relocation engine, so
    /// the host is asked at an idle point and can refuse. One that is busy again before its host is asked stays.
    pub(super) fn hibernate_idle(&mut self) {
        if self.stopping {
            return;
        }
        let now = Instant::now();
        let thresholds = self.hibernate;
        let slots: Vec<_> = self.sessions.keys().copied().collect();
        for slot in slots {
            let session = &self.sessions[&slot];
            if session.hibernated()
                || session.waking.is_some()
                || session.quit.is_some()
                || session.moving.is_some()
                || session.writer.is_none()
                || session.starting()
                || session.hibernate_after.is_some_and(|after| now < after)
            {
                continue;
            }
            let due = self.hibernate_enabled && crate::hibernate::due(&session.auto_nap.activity, now, thresholds);
            match &session.relocation {
                Some(relocation) if relocation.owner == HIBERNATE => {
                    if !due && relocation.pending() {
                        let why = if self.hibernate_enabled {
                            "it is busy again"
                        } else {
                            "hibernation was turned off"
                        };
                        self.drive(slot, Event::Withdraw(HIBERNATE.into(), why.into()));
                    }
                }
                Some(_) => {}
                None if due => {
                    let idle = if session.auto_nap.activity.errored() {
                        thresholds.errored.min(thresholds.idle)
                    } else {
                        thresholds.idle
                    };
                    let reason = format!("idle for {}", crate::hibernate::slept(idle));
                    let mut request = Request::new(HIBERNATE, Target::Default, reason);
                    // Asked again while it says no (a turn, a dialog): not as often as a move someone waits for.
                    request.pacing.probe_every = Duration::from_secs(30).min(thresholds.idle);
                    let _ = self.relocate_session(slot, request);
                }
                None => {}
            }
        }
    }
}

/// `d` for a person: whole minutes, else whole seconds, else milliseconds.
fn minutes(d: Duration) -> String {
    match d.as_millis() {
        ms if ms >= 60_000 => format!("{} min", ms / 60_000),
        ms if ms >= 1_000 => format!("{} s", ms / 1_000),
        ms => format!("{ms} ms"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repeat_waits_twice_as_long_up_to_eight_times() {
        let after: Vec<u64> = (0..=6)
            .map(|streak| move_back_after(MOVE_BACK_IDLE, streak).as_secs() / 60)
            .collect();
        // A first move (streak 0 or 1) waits 10 min; each repeat doubles that, to 80 min at most.
        assert_eq!(after, [10, 10, 20, 40, 80, 80, 80]);
    }

    #[test]
    fn periods_read_in_the_largest_whole_unit() {
        let cases = [(600_000, "10 min"), (90_000, "1 min"), (2_500, "2 s"), (600, "600 ms")];
        for (ms, text) in cases {
            assert_eq!(minutes(Duration::from_millis(ms)), text);
        }
    }
}
