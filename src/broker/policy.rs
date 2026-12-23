//! Policies that ask for relocations (`Broker::relocate_session`). The mechanism is in `relocation.rs` and
//! `crate::relocate`; this file only decides which sessions move, and where.

use super::*;
use crate::relocate::{Event, Request, Target};

/// The owner of the moves `light reload` asks for.
const RELOAD: &str = "reload";

/// The owner of the moves that take a session its shared host moved to its own process back to a shared one.
const MOVE_BACK: &str = "move-back";

/// How long a moved session is idle before it moves back. A dedicated process costs several times what a session in a
/// shard does, and the host moved it for what one turn did: once the session has been quiet this long, the turn that
/// harmed the others is long over. If it harms them again, its host moves it out again.
pub(super) const MOVE_BACK_IDLE: Duration = Duration::from_secs(10 * 60);

/// How long one ask to move back waits for an idle point before it is withdrawn.
const MOVE_BACK_WAIT: Duration = Duration::from_secs(60);

impl Broker {
    /// `light reload` changed the model: sessions on another one move to it when idle; those whose model it now
    /// is no longer need to. Returns how many sessions are moving, by the model they leave.
    pub(super) fn relocate_to_model(&mut self, model: Model, move_all: bool) -> serde_json::Map<String, Value> {
        let slots: Vec<_> = self.sessions.keys().copied().collect();
        let mut moving = serde_json::Map::new();
        for slot in slots {
            let session = &self.sessions[&slot];
            let wrong = session.host_model != model;
            if !wrong {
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
                || !(move_all
                    || session
                        .relocation
                        .as_ref()
                        .is_some_and(|relocation| relocation.owner == RELOAD))
            {
                continue;
            }
            let reason = format!("host.model is now {}", model.name());
            if self
                .relocate_session(slot, Request::new(RELOAD, Target::Default, reason))
                .is_ok()
            {
                let count = moving.entry(from).or_insert(json!(0));
                *count = json!(count.as_u64().unwrap() + 1);
            }
        }
        moving
    }

    /// Asks for a session moved to its own process to go back to a shared host once it has been idle for
    /// `move_back_idle`, and withdraws a waiting ask when it is busy again: it moves at a quiet point, not as a turn
    /// ends. Only when lightd shares hosts: under the dedicated model every session has a process of its own.
    pub(super) fn move_back(&mut self) {
        if self.stopping || self.host.model == Model::Dedicated {
            return;
        }
        let now = Instant::now();
        let idle = self.move_back_idle;
        let mut ask = Vec::new();
        let mut withdraw = Vec::new();
        for (&slot, session) in &self.sessions {
            if session.moved.is_none() || session.host_model != Model::Dedicated {
                continue;
            }
            let quiet = session.auto_nap.activity.is_idle_for(now, idle);
            match &session.relocation {
                Some(relocation) if relocation.owner == MOVE_BACK && relocation.waiting() && !quiet => {
                    withdraw.push(slot)
                }
                Some(_) => {}
                None if quiet
                    && session.moving.is_none()
                    && session.quit.is_none()
                    && session.writer.is_some()
                    && !session.starting()
                    && session.moved_back_asked.is_none_or(|at| now >= at + idle) =>
                {
                    ask.push(slot)
                }
                None => {}
            }
        }
        for slot in withdraw {
            self.drive(slot, Event::Withdraw(MOVE_BACK.into(), "it is busy again".into()));
        }
        for slot in ask {
            let reason = format!("back to a shared host after {} idle in its own process", minutes(idle));
            let mut request = Request::new(MOVE_BACK, Target::Default, reason);
            // A session left with a draft, or a dialog open, has no idle point to move at: stop asking its host every
            // second, and try again once it has been idle another `move_back_idle`.
            request.pacing.deadline = Some(MOVE_BACK_WAIT);
            if self.relocate_session(slot, request).is_ok() {
                self.sessions.get_mut(&slot).unwrap().moved_back_asked = Some(now);
            }
        }
    }
}

/// `d` for a person: whole minutes, or seconds below one.
fn minutes(d: Duration) -> String {
    match d.as_secs() {
        s if s >= 60 => format!("{} min", s / 60),
        s => format!("{s} s"),
    }
}
