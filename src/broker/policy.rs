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
                || session.hibernated()
                || session.waking.is_some()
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
            if self.relocate_session(slot, request).is_ok() {
                let count = moving.entry(from).or_insert(json!(0));
                *count = json!(count.as_u64().unwrap() + 1);
            }
        }
        moving
    }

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
            let due = crate::hibernate::due(&session.auto_nap.activity, now, thresholds);
            match &session.relocation {
                Some(relocation) if relocation.owner == HIBERNATE => {
                    if !due && relocation.pending() {
                        self.drive(slot, Event::Withdraw(HIBERNATE.into(), "it is busy again".into()));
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
