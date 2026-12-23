//! Policies that ask for relocations (`Broker::relocate_session`). The mechanism is in `relocation.rs` and
//! `crate::relocate`; this file only decides which sessions move, and where.

use super::*;
use crate::relocate::{Event, Request, Target};

/// The owner of the moves `light reload` asks for.
const RELOAD: &str = "reload";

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
}
