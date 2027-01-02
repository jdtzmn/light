//! lightd's side of shard recycling: shows the policy (`crate::recycle`) the shards, retires those it finds too large,
//! and asks the relocation engine for one session at a time to move, when that session has been idle a while.

use super::*;
use crate::footprint::footprint;
use crate::idle::Purpose;
use crate::recycle::{self, Limits, Recycler};
use crate::relocate::{Event, Request, Target};

/// The owner of the moves that empty a shard.
const RECYCLE: &str = "recycle";

/// How often the shards are looked at, at most: each look reads every shard's memory.
const LOOK_EVERY: Duration = Duration::from_secs(10);

/// How long a session is idle before it moves off a shard being emptied.
const IDLE: Duration = Duration::from_secs(10 * 60);

/// How long one ask waits for an idle point. The session is idle already, so a host that says no has a reason that
/// lasts (an unsent draft, say), and the next session gets its turn.
const ASK_FOR: Duration = Duration::from_secs(10);

/// The most a session's idle period doubles after asks that came to nothing: 32 × 10 min.
const MAX_DOUBLINGS: u32 = 5;

/// What recycling keeps of one session.
#[derive(Clone, Copy, Default)]
pub(super) struct Asked {
    at: Option<Instant>,
    /// Asks in a row that did not move it.
    times: u32,
}

impl Asked {
    /// Whether to ask now, at `now`, a session quiet for `quiet`. An ask that came to nothing is not repeated until
    /// another idle period has passed, twice as long each time, unless the session has been used since.
    fn due(&self, now: Instant, quiet: Duration, idle: Duration) -> bool {
        let Some(at) = self.at.filter(|at| now.saturating_duration_since(*at) <= quiet) else {
            return quiet >= idle;
        };
        now >= at + idle * 2u32.pow(self.times.saturating_sub(1).min(MAX_DOUBLINGS))
    }

    fn asked(&mut self, now: Instant, quiet: Duration) {
        let used = self.at.is_none_or(|at| now.saturating_duration_since(at) > quiet);
        self.times = if used { 1 } else { self.times.saturating_add(1) };
        self.at = Some(now);
    }
}

pub(super) struct Recycling {
    policy: Recycler,
    idle: Duration,
    every: Duration,
    looked: Option<Instant>,
    /// When a shard was last started for sessions that had nowhere to go, so one that fails is not started on and on.
    started: Option<Instant>,
}

impl Recycling {
    /// The defaults, which tests shorten.
    pub(super) fn from_env() -> Self {
        let mut limits = Limits::default();
        if let Some(held) = env_number("LIGHT_TEST_RECYCLE_SUSTAINED_MS").map(Duration::from_millis) {
            (limits.sustained, limits.settle) = (held, held);
        }
        if let Some(bytes) = env_number("LIGHT_TEST_RECYCLE_FOOTPRINT") {
            limits.footprint = bytes;
        }
        Self {
            every: LOOK_EVERY.min(limits.sustained / 4),
            policy: Recycler::new(limits),
            idle: env_number("LIGHT_TEST_RECYCLE_IDLE_MS").map_or(IDLE, Duration::from_millis),
            looked: None,
            started: None,
        }
    }

    /// The shard being merged away, which new sessions should avoid.
    pub(super) fn merging(&self) -> Option<ShardId> {
        self.policy.merging()
    }
}

impl Broker {
    /// Empties the shards that are too large or hold few sessions (`crate::recycle`), and those their hosts retired: each
    /// session moves once it has been idle for ten minutes, one at a time, whatever the others on its shard are doing.
    /// A shard that is empty exits as any other does (`vacate`, `retire`).
    pub(super) fn recycle(&mut self) {
        if self.stopping || self.host.model == Model::Dedicated {
            return;
        }
        let now = Instant::now();
        // One ask at a time: while it waits, its session may be used again, or its place be taken.
        let asked = self.sessions.iter().find_map(|(&slot, session)| {
            let relocation = session.relocation.as_ref()?;
            (relocation.owner == RECYCLE).then_some((slot, session, relocation))
        });
        if let Some((slot, session, relocation)) = asked {
            let used = self.quiet(session, now).is_none_or(|quiet| quiet < self.recycling.idle);
            let full = match relocation.target() {
                Target::Shard(to) => self.shards.get(to).is_none_or(Shard::retiring) || self.room(*to) == 0,
                _ => false,
            };
            let why = if relocation.pending() && used {
                "it is busy again"
            } else if relocation.waiting() && full {
                "the shard it was to join has no room now"
            } else {
                return;
            };
            self.drive(slot, Event::Withdraw(RECYCLE.into(), why.into()));
            return;
        }
        if self.recycling.looked.is_some_and(|at| now < at + self.recycling.every) {
            return;
        }
        self.recycling.looked = Some(now);
        let mut shards = self.recyclable();
        for large in self.recycling.policy.observe(now, &shards) {
            let shard = &self.shards[&large.shard];
            eprintln!(
                "lightd: shard {} is too large ({} MiB; {} MiB fresh): its sessions move as they go idle, and it exits",
                shard.pid(),
                large.footprint >> 20,
                large.fresh >> 20,
            );
            shard.retire();
            for seen in shards.iter_mut().filter(|seen| seen.id == large.shard) {
                seen.retiring = true;
            }
            // The next session does not wait for a shard to start, nor does the first to move.
            self.replace_spare();
        }
        // Nothing is on its way there: only the moves asked for here name a shard, and none is under way.
        if let Some(empty) = self.recycling.policy.surplus(&shards)
            && self.load(empty) == 0
        {
            self.shards.remove(&empty);
            return;
        }
        let due = shards
            .iter()
            .filter(|shard| self.recycling.policy.draining(shard))
            .flat_map(|shard| shard.sessions.iter().map(move |&slot| (shard, slot)))
            .filter_map(|(shard, slot)| {
                let session = &self.sessions[&slot];
                let quiet = self.quiet(session, now)?;
                let free = session.relocation.is_none() && session.shard() == Some(shard.id);
                (free && session.recycled.due(now, quiet, self.recycling.idle)).then_some((quiet, slot, shard))
            })
            .max_by_key(|&(quiet, slot, _)| (quiet, slot));
        let Some((quiet, slot, shard)) = due else { return };
        let Some(to) = self.recycling.policy.route(shard.id, &shards) else {
            // Ready before the session closes, so its terminal is not blank while a process starts.
            let starting = self
                .shards
                .values()
                .any(|shard| !shard.ready && shard.model() == self.host.model);
            if !starting && self.recycling.started.is_none_or(|at| now >= at + self.recycling.idle) {
                self.recycling.started = Some(now);
                let _ = self.start_spare();
            }
            return;
        };
        let reason = if shard.retiring {
            "its old one is being replaced to free memory"
        } else {
            "its old one held few sessions, which are joining others to free memory"
        };
        let mut request = Request::new(RECYCLE, Target::Shard(to), reason);
        request.pacing.max_active = 1;
        request.pacing.deadline = Some(ASK_FOR.min(self.recycling.idle));
        if self.relocate_session(slot, request).is_ok() {
            self.sessions.get_mut(&slot).unwrap().recycled.asked(now, quiet);
        }
    }

    /// How long a session that could move has been idle; `None` for one that is in use or on its way somewhere.
    fn quiet(&self, session: &Session, now: Instant) -> Option<Duration> {
        let activity = &session.auto_nap.activity;
        let movable = session.moving.is_none()
            && session.quit.is_none()
            && session.writer.is_some()
            && !session.starting()
            // A host that went silent while busy may be stuck, and would leave the ask unanswered with the input held.
            && !activity.lease_lapsed(now);
        // Moving ends the session's process, so work left running in it counts as busy.
        movable.then(|| activity.quiet_to(Purpose::End, now)).flatten()
    }

    /// The running shards of the configured model, as the policy sees them. Those of another model are `light reload`'s
    /// to empty.
    fn recyclable(&self) -> Vec<recycle::Shard> {
        self.shards
            .iter()
            .filter(|(_, shard)| shard.ready && shard.model() == self.host.model)
            .map(|(&id, shard)| recycle::Shard {
                id,
                sessions: self
                    .sessions
                    .iter()
                    .filter(|(_, session)| session.on(id))
                    .map(|(&slot, _)| slot)
                    .collect(),
                room: self.room(id),
                footprint: footprint(shard.pid()),
                retiring: shard.retiring(),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_that_cannot_move_is_asked_less_and_less_until_it_is_used() {
        let minutes = |n: u64| Duration::from_secs(n * 60);
        let start = Instant::now();
        let mut asked = Asked::default();
        assert!(!asked.due(start + minutes(9), minutes(9), IDLE));
        let (mut times, mut now) = (Vec::new(), 0);
        while times.len() < 8 {
            now += 1;
            let at = start + minutes(now);
            if asked.due(at, minutes(now), IDLE) {
                asked.asked(at, minutes(now));
                times.push(now);
            }
        }
        assert_eq!(times, [10, 20, 40, 80, 160, 320, 640, 960]);
        // Used at 961: ten idle minutes are enough again.
        assert!(!asked.due(start + minutes(970), minutes(9), IDLE));
        assert!(asked.due(start + minutes(971), minutes(10), IDLE));
        asked.asked(start + minutes(971), minutes(10));
        assert!(asked.due(start + minutes(981), minutes(20), IDLE));
    }
}
