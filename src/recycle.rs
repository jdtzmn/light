//! Shard recycling: which shared processes should be emptied, and where their sessions go.
//!
//! A shard keeps most of what its sessions ever used until its process exits, and it exits only when it is empty, so
//! one long-lived session can hold gigabytes for days. Recycling empties such a shard: each of its sessions moves to
//! another when it has next been idle a while, one at a time, and the shard exits after the last.
//!
//! This module is the policy and nothing else. It does no I/O and reads no clock: the caller (`Broker::recycle`,
//! src/broker/recycle.rs) shows it the shards every few seconds ([`Recycler::observe`]), asks where a session that is
//! due should go ([`Recycler::route`]), and moves it with the relocation engine (`crate::relocate`).
//!
//! A shard is emptied for one of two reasons:
//!
//! - **It is too large**: over [`Limits::footprint`], or over [`Limits::growth`] times its fresh size. This is for good:
//!   it takes no more sessions.
//! - **It holds few sessions** (1 to [`Limits::few`]) and the others have room for them, so two processes become one.
//!   This is given up if the room goes, and one shard at a time is merged away.
//!
//! Either must have held for [`Limits::sustained`], so neither the garbage of one long turn nor a session closed and
//! reopened sets it off.
//!
//! # Fresh size
//!
//! What a shard weighs "fresh" depends on how many sessions it holds and what extensions they load, which no constant
//! knows. So it is measured: the process as first seen, plus what it grew by while each session it holds was opening
//! ([`Limits::settle`] from its arrival). That is what the same sessions would weigh in a new shard.
//!
//! # No ping-pong
//!
//! Moving must pay for itself and must end:
//!
//! - A large shard is emptied only if it weighs at least half as much again as it would fresh. Sessions that are large
//!   in themselves (long conversations) would make the next shard just as large, and are left where they are.
//! - A merge needs a shard that already has sessions to merge into, and room there for every session that is on the
//!   move, so each one ends with a shard less. Sessions never go to a shard that is too large or is being emptied.

use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};

/// What an opened set of extensions costs once per process, in sessions: about 160 MiB for the first session and 36 MiB
/// for each more, measured with 32 extensions. A session that leaves takes its share of the fresh size, not of this.
const SHARED_WEIGHT: u64 = 5;

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    /// A shard over this many bytes is too large.
    pub footprint: u64,
    /// So is one over this many times its fresh size.
    pub growth: u64,
    /// A shard with this many sessions or fewer is merged into others with room.
    pub few: usize,
    /// How long either must hold before the shard is emptied.
    pub sustained: Duration,
    /// How long after a session arrives what the shard grows by is put down to it.
    pub settle: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            footprint: 1 << 30,
            growth: 3,
            few: 2,
            sustained: Duration::from_secs(10 * 60),
            settle: Duration::from_secs(3 * 60),
        }
    }
}

/// A running shard that holds sessions of the configured model, as the caller sees it now.
#[derive(Clone, Debug, Default)]
pub struct Shard {
    pub id: u64,
    pub sessions: BTreeSet<u64>,
    /// How many more sessions it may take.
    pub room: usize,
    /// Its memory in bytes, if it could be read.
    pub footprint: Option<u64>,
    /// It takes no new sessions: this policy, or its host, has retired it.
    pub retiring: bool,
}

#[derive(Debug)]
struct Size {
    /// The process as first seen.
    base: u64,
    fresh: u64,
    last: u64,
    /// The fresh size and the footprint when the latest arrivals began, and when they count as settled.
    settling: Option<(u64, u64, Instant)>,
}

#[derive(Debug, Default)]
struct Track {
    sessions: BTreeSet<u64>,
    size: Option<Size>,
    large_since: Option<Instant>,
    few_since: Option<Instant>,
}

/// Why a shard is too large, for the log and the sessions it moves.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Large {
    pub shard: u64,
    pub footprint: u64,
    pub fresh: u64,
}

/// What recycling remembers of the shards between looks at them.
#[derive(Debug, Default)]
pub struct Recycler {
    limits: Limits,
    tracks: BTreeMap<u64, Track>,
    merging: Option<u64>,
}

impl Recycler {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            ..Self::default()
        }
    }

    /// Takes a look at all the shards at `now`. Returns those that have become too large: the caller retires them, and
    /// shows them as `retiring` from then on.
    pub fn observe(&mut self, now: Instant, shards: &[Shard]) -> Vec<Large> {
        self.tracks.retain(|id, _| shards.iter().any(|shard| shard.id == *id));
        let mut large = Vec::new();
        for shard in shards {
            let track = self.tracks.entry(shard.id).or_default();
            track.observe(now, shard, &self.limits);
            if !shard.retiring
                && !shard.sessions.is_empty()
                && held(track.large_since, now, &self.limits)
                && let Some(size) = &track.size
            {
                large.push(Large {
                    shard: shard.id,
                    footprint: size.last,
                    fresh: size.fresh,
                });
            }
        }
        // The ones just found are on their way out, as if already retired.
        let mut shards = shards.to_vec();
        for shard in &mut shards {
            shard.retiring |= large.iter().any(|large| large.shard == shard.id);
        }
        self.merging = self.merge(now, &shards);
        large
    }

    /// The shard whose few sessions are moving in with others. New sessions should go elsewhere.
    pub fn merging(&self) -> Option<u64> {
        self.merging
    }

    /// Whether the sessions of `shard` are to move.
    pub fn draining(&self, shard: &Shard) -> bool {
        shard.retiring || self.merging == Some(shard.id)
    }

    /// Where the next session of `from` goes: the fullest shard with room, so that the others empty. `None` when only a
    /// new shard would do.
    pub fn route(&self, from: u64, shards: &[Shard]) -> Option<u64> {
        let merging = self.merging == Some(from);
        self.receivers(from, shards)
            .filter(|shard| !(merging && shard.sessions.is_empty()))
            .max_by_key(|shard| (shard.sessions.len(), std::cmp::Reverse(shard.id)))
            .map(|shard| shard.id)
    }

    /// An empty shard no longer needed: it was started for sessions that were to move and closed instead, and the
    /// shards in use have room for the next one.
    pub fn surplus(&self, shards: &[Shard]) -> Option<u64> {
        let in_use = |shard: &&Shard| !shard.sessions.is_empty();
        if shards.iter().filter(in_use).any(|shard| self.draining(shard)) {
            return None;
        }
        let room = shards.iter().filter(in_use).any(|shard| shard.room > 0);
        let empty = shards.iter().find(|shard| shard.sessions.is_empty() && !shard.retiring);
        empty.filter(|_| room).map(|shard| shard.id)
    }

    /// The shards a session of `from` may move to.
    fn receivers<'a>(&self, from: u64, shards: &'a [Shard]) -> impl Iterator<Item = &'a Shard> {
        shards.iter().filter(move |shard| {
            shard.id != from
                && shard.room > 0
                && !self.draining(shard)
                && self
                    .tracks
                    .get(&shard.id)
                    .is_none_or(|track| track.large_since.is_none())
        })
    }

    /// The shard to merge away: the one already being merged while that still fits, else the one with the fewest
    /// sessions, and of those the largest.
    fn merge(&self, now: Instant, shards: &[Shard]) -> Option<u64> {
        // What the shards being emptied still hold needs room too.
        let leaving: usize = shards
            .iter()
            .filter(|shard| shard.retiring)
            .map(|shard| shard.sessions.len())
            .sum();
        shards
            .iter()
            .filter(|shard| {
                let room: usize = self
                    .receivers(shard.id, shards)
                    .filter(|other| !other.sessions.is_empty())
                    .map(|other| other.room)
                    .sum();
                !shard.retiring
                    && held(self.tracks[&shard.id].few_since, now, &self.limits)
                    && room >= shard.sessions.len() + leaving
            })
            .min_by_key(|shard| {
                (
                    self.merging != Some(shard.id),
                    shard.sessions.len(),
                    std::cmp::Reverse(shard.footprint),
                    shard.id,
                )
            })
            .map(|shard| shard.id)
    }
}

fn held(since: Option<Instant>, now: Instant, limits: &Limits) -> bool {
    since.is_some_and(|since| now >= since + limits.sustained)
}

impl Track {
    fn observe(&mut self, now: Instant, shard: &Shard, limits: &Limits) {
        if let Some(footprint) = shard.footprint {
            let size = self.size.get_or_insert(Size {
                base: footprint,
                fresh: footprint,
                last: footprint,
                settling: Some((footprint, footprint, now + limits.settle)),
            });
            size.observe(now, footprint, &self.sessions, &shard.sessions, limits);
        }
        let large = self.size.as_ref().is_some_and(|size| size.large(limits));
        self.large_since = large.then(|| self.large_since.unwrap_or(now));
        let few = (1..=limits.few).contains(&shard.sessions.len());
        self.few_since = few.then(|| self.few_since.unwrap_or(now));
        self.sessions.clone_from(&shard.sessions);
    }
}

impl Size {
    fn observe(
        &mut self,
        now: Instant,
        footprint: u64,
        before: &BTreeSet<u64>,
        sessions: &BTreeSet<u64>,
        limits: &Limits,
    ) {
        let left = before.difference(sessions).count() as u64;
        if left > 0 {
            let weight = before.len() as u64 + SHARED_WEIGHT;
            let stays = |fresh: u64| (fresh * (weight - left) / weight).max(self.base);
            self.fresh = stays(self.fresh);
            if let Some((fresh, _, _)) = &mut self.settling {
                *fresh = stays(*fresh);
            }
        }
        if !sessions.is_subset(before) {
            let (fresh, from) = self
                .settling
                .map_or((self.fresh, self.last), |(fresh, from, _)| (fresh, from));
            self.settling = Some((fresh, from, now + limits.settle));
        }
        // The size at the end of the window counts, so what opening leaves for the collector does not.
        if let Some((fresh, from, until)) = self.settling {
            self.fresh = fresh + footprint.saturating_sub(from);
            if now >= until {
                self.settling = None;
            }
        }
        self.last = footprint;
    }

    fn large(&self, limits: &Limits) -> bool {
        let over = self.last > limits.footprint || self.last > self.fresh.saturating_mul(limits.growth);
        // A new shard with the same sessions must be well smaller, or they would only move on again.
        over && self.last >= self.fresh + self.fresh / 2
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1 << 20;
    const MINUTE: Duration = Duration::from_secs(60);
    const CAP: usize = 10;

    fn shard(id: u64, sessions: impl IntoIterator<Item = u64>, mib: u64) -> Shard {
        let sessions: BTreeSet<u64> = sessions.into_iter().collect();
        Shard {
            id,
            room: CAP - sessions.len(),
            sessions,
            footprint: Some(mib * MIB),
            retiring: false,
        }
    }

    /// Looks at the same shards each minute for `minutes`, and returns what the last look found.
    fn look(recycler: &mut Recycler, now: &mut Instant, minutes: u32, shards: &[Shard]) -> Vec<Large> {
        let mut found = Vec::new();
        for _ in 0..minutes {
            *now += MINUTE;
            found = recycler.observe(*now, shards);
        }
        found
    }

    fn ids(large: &[Large]) -> Vec<u64> {
        large.iter().map(|large| large.shard).collect()
    }

    /// A recycler that has seen shard 1 settle with five sessions at `mib`.
    fn settled(mib: u64) -> (Recycler, Instant) {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        look(&mut recycler, &mut now, 5, &[shard(1, 0..5, mib)]);
        (recycler, now)
    }

    #[test]
    fn a_shard_over_a_gibibyte_is_emptied_once_it_has_been_for_ten_minutes() {
        let (mut recycler, mut now) = settled(400);
        assert!(look(&mut recycler, &mut now, 30, &[shard(1, 0..5, 1024)]).is_empty());
        let over = [shard(1, 0..5, 1025)];
        assert!(look(&mut recycler, &mut now, 10, &over).is_empty());
        let found = look(&mut recycler, &mut now, 1, &over);
        assert_eq!(
            found,
            [Large {
                shard: 1,
                footprint: 1025 * MIB,
                fresh: 400 * MIB
            }]
        );
    }

    #[test]
    fn a_shard_over_three_times_its_fresh_size_is_emptied() {
        let (mut recycler, mut now) = settled(200);
        assert!(look(&mut recycler, &mut now, 30, &[shard(1, 0..5, 600)]).is_empty());
        assert_eq!(ids(&look(&mut recycler, &mut now, 11, &[shard(1, 0..5, 601)])), [1]);
    }

    #[test]
    fn a_peak_that_is_collected_within_ten_minutes_does_not_count() {
        let (mut recycler, mut now) = settled(400);
        for _ in 0..10 {
            assert!(look(&mut recycler, &mut now, 9, &[shard(1, 0..5, 1500)]).is_empty());
            assert!(look(&mut recycler, &mut now, 1, &[shard(1, 0..5, 700)]).is_empty());
        }
    }

    #[test]
    fn a_shard_large_because_its_sessions_are_is_left_alone() {
        // Five long conversations moved in: a new shard would weigh the same.
        let (mut recycler, mut now) = settled(1100);
        assert!(look(&mut recycler, &mut now, 60, &[shard(1, 0..5, 1300)]).is_empty());
        assert_eq!(ids(&look(&mut recycler, &mut now, 11, &[shard(1, 0..5, 1650)])), [1]);
    }

    #[test]
    fn the_fresh_size_grows_with_each_session_and_not_with_what_they_do_later() {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        let fresh = |recycler: &Recycler| recycler.tracks[&1].size.as_ref().unwrap().fresh / MIB;
        look(&mut recycler, &mut now, 5, &[shard(1, [], 100)]);
        assert_eq!(fresh(&recycler), 100);
        // The first session opens, peaks, and is collected within the settling time.
        look(&mut recycler, &mut now, 1, &[shard(1, 0..1, 400)]);
        look(&mut recycler, &mut now, 4, &[shard(1, 0..1, 260)]);
        assert_eq!(fresh(&recycler), 260);
        // It works for an hour: growth, not freshness.
        look(&mut recycler, &mut now, 60, &[shard(1, 0..1, 500)]);
        assert_eq!(fresh(&recycler), 260);
        // Another opens in the grown shard: only what it added counts.
        look(&mut recycler, &mut now, 5, &[shard(1, 0..2, 540)]);
        assert_eq!(fresh(&recycler), 300);
    }

    #[test]
    fn sessions_that_come_and_go_do_not_add_up_in_the_fresh_size() {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        look(&mut recycler, &mut now, 5, &[shard(1, 0..3, 330)]);
        // Eighty sessions open and close, each leaving 2 MiB behind.
        for n in 0..80 {
            let kept = 330 + 2 * n;
            look(
                &mut recycler,
                &mut now,
                5,
                &[shard(1, (0..3).chain([100 + n]), kept + 36)],
            );
            look(&mut recycler, &mut now, 5, &[shard(1, 0..3, kept)]);
        }
        let fresh = recycler.tracks[&1].size.as_ref().unwrap().fresh / MIB;
        assert!((250..=400).contains(&fresh), "{fresh}");
    }

    #[test]
    fn a_shard_whose_memory_cannot_be_read_is_never_too_large() {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        let mut unread = shard(1, 0..5, 0);
        unread.footprint = None;
        assert!(look(&mut recycler, &mut now, 60, &[unread]).is_empty());
    }

    #[test]
    fn a_retiring_shard_is_not_reported_again_and_an_empty_one_never() {
        let (mut recycler, mut now) = settled(200);
        let mut retiring = shard(1, 0..5, 2000);
        retiring.retiring = true;
        assert!(look(&mut recycler, &mut now, 30, &[retiring.clone()]).is_empty());
        assert!(recycler.draining(&retiring));
        assert!(look(&mut recycler, &mut now, 30, &[shard(1, [], 2000)]).is_empty());
    }

    #[test]
    fn a_shard_with_two_sessions_merges_into_one_with_room() {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        let shards = [shard(1, 0..2, 300), shard(2, 10..18, 500)];
        look(&mut recycler, &mut now, 10, &shards);
        assert_eq!(recycler.merging(), None, "not before it has held for ten minutes");
        look(&mut recycler, &mut now, 1, &shards);
        assert_eq!(recycler.merging(), Some(1));
        assert_eq!(recycler.route(1, &shards), Some(2));
    }

    #[test]
    fn a_shard_with_three_sessions_or_no_room_elsewhere_does_not_merge() {
        for shards in [
            // Three sessions are not few.
            vec![shard(1, 0..3, 300), shard(2, 10..15, 500)],
            // Room for one of the two.
            vec![shard(1, 0..2, 300), shard(2, 10..19, 500)],
            // Nothing else, or only an empty spare: moving there would save nothing.
            vec![shard(1, 0..2, 300)],
            vec![shard(1, 0..2, 300), shard(2, [], 100)],
        ] {
            let (mut recycler, mut now) = (Recycler::default(), Instant::now());
            look(&mut recycler, &mut now, 60, &shards);
            assert_eq!(recycler.merging(), None, "{shards:?}");
        }
    }

    #[test]
    fn one_shard_merges_at_a_time_and_stops_if_the_room_goes() {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        let mut shards = vec![shard(1, 0..1, 300), shard(2, 10..11, 400), shard(3, 20..25, 400)];
        look(&mut recycler, &mut now, 11, &shards);
        // Both have one session: the larger goes first, and stays the one though the other outgrows it.
        assert_eq!(recycler.merging(), Some(2));
        shards[0] = shard(1, 0..1, 800);
        look(&mut recycler, &mut now, 1, &shards);
        assert_eq!(recycler.merging(), Some(2));
        assert_eq!(recycler.route(2, &shards), Some(3), "the fullest");
        // The others fill up: it is a shard like any other again.
        shards[0] = shard(1, 0..10, 800);
        shards[2] = shard(3, 20..30, 400);
        look(&mut recycler, &mut now, 1, &shards);
        assert_eq!(recycler.merging(), None);
    }

    #[test]
    fn a_merge_leaves_room_for_the_sessions_of_shards_being_emptied() {
        let (mut recycler, mut now) = (Recycler::default(), Instant::now());
        let mut large = shard(1, 0..6, 2000);
        large.retiring = true;
        // Shard 3 has room for the large one's six, or for shard 2's one, not both.
        let shards = [large.clone(), shard(2, 10..11, 300), shard(3, 20..24, 400)];
        look(&mut recycler, &mut now, 30, &shards);
        assert_eq!(recycler.merging(), None);
        large.sessions.pop_last();
        look(
            &mut recycler,
            &mut now,
            1,
            &[large, shards[1].clone(), shards[2].clone()],
        );
        assert_eq!(recycler.merging(), Some(2));
    }

    #[test]
    fn nothing_goes_to_a_shard_that_is_large_or_emptying() {
        let (mut recycler, mut now) = settled(400);
        let mut from = shard(9, 50..55, 2000);
        from.retiring = true;
        let mut retiring = shard(2, 10..15, 300);
        retiring.retiring = true;
        let shards = [shard(1, 0..5, 1500), retiring, shard(3, 20..30, 400), from];
        look(&mut recycler, &mut now, 1, &shards);
        assert_eq!(recycler.route(9, &shards), None, "a new shard");
        let mut shards = shards.to_vec();
        shards.push(shard(4, [], 100));
        assert_eq!(recycler.route(9, &shards), Some(4));
    }

    #[test]
    fn an_empty_shard_is_surplus_once_nothing_is_to_move_and_the_others_have_room() {
        let recycler = Recycler::default();
        let (empty, full, roomy) = (shard(1, [], 100), shard(2, 0..10, 500), shard(3, 20..25, 400));
        let mut emptying = shard(4, 30..32, 2000);
        emptying.retiring = true;
        // The only shard, or the only one with room, is the spare.
        assert_eq!(recycler.surplus(std::slice::from_ref(&empty)), None);
        assert_eq!(recycler.surplus(&[empty.clone(), full.clone()]), None);
        // A session still to move may need it.
        assert_eq!(recycler.surplus(&[empty.clone(), roomy.clone(), emptying]), None);
        assert_eq!(recycler.surplus(&[empty, full, roomy]), Some(1));
    }

    /// Shards as a simulated lightd runs them: what each process retains, and its sessions' own sizes.
    struct World {
        recycler: Recycler,
        now: Instant,
        shards: Vec<(Shard, u64)>,
        /// Each session's live size in MiB, which moves with it.
        sizes: BTreeMap<u64, u64>,
        next: u64,
        moves: BTreeMap<u64, u32>,
    }

    impl World {
        fn new(shards: Vec<Vec<u64>>, retained: u64) -> Self {
            let mut world = World {
                recycler: Recycler::default(),
                now: Instant::now(),
                shards: Vec::new(),
                sizes: BTreeMap::new(),
                next: 100,
                moves: BTreeMap::new(),
            };
            for sizes in shards {
                let first = world.sizes.len() as u64;
                let ids: Vec<u64> = (first..first + sizes.len() as u64).collect();
                world.sizes.extend(ids.iter().copied().zip(sizes));
                world.next += 1;
                world.shards.push((shard(world.next, ids, 0), 0));
            }
            // They settle fresh, then grow.
            world.run(5);
            for (_, kept) in &mut world.shards {
                *kept = retained;
            }
            world
        }

        /// A minute at a time: measure, decide, and move one idle session.
        fn run(&mut self, minutes: u32) {
            for _ in 0..minutes {
                self.now += MINUTE;
                for (shard, kept) in &mut self.shards {
                    let live: u64 = shard.sessions.iter().map(|id| self.sizes[id]).sum();
                    shard.footprint = Some((220 + live + *kept) * MIB);
                    shard.room = CAP - shard.sessions.len();
                }
                let view: Vec<Shard> = self.shards.iter().map(|(shard, _)| shard.clone()).collect();
                for large in self.recycler.observe(self.now, &view) {
                    let index = self.shards.iter().position(|(shard, _)| shard.id == large.shard);
                    self.shards[index.unwrap()].0.retiring = true;
                }
                let view: Vec<Shard> = self.shards.iter().map(|(shard, _)| shard.clone()).collect();
                let due = view.iter().find_map(|shard| {
                    Some((
                        shard.id,
                        *shard.sessions.first().filter(|_| self.recycler.draining(shard))?,
                    ))
                });
                let Some((from, session)) = due else { continue };
                let to = self.recycler.route(from, &view).unwrap_or_else(|| {
                    self.next += 1;
                    self.shards.push((shard(self.next, [], 100), 0));
                    self.next
                });
                for (shard, kept) in &mut self.shards {
                    if shard.id == from {
                        shard.sessions.remove(&session);
                        *kept += self.sizes[&session];
                    } else if shard.id == to {
                        assert!(shard.sessions.len() < CAP && !shard.retiring);
                        shard.sessions.insert(session);
                    }
                }
                *self.moves.entry(session).or_default() += 1;
                self.shards.retain(|(shard, _)| !shard.sessions.is_empty());
            }
        }

        fn total(&self) -> u64 {
            self.shards.iter().filter_map(|(shard, _)| shard.footprint).sum::<u64>() / MIB
        }
    }

    #[test]
    fn a_fleet_settles_and_then_nothing_moves() {
        // The shape of a work computer after a week: 4, 10, 1, 6 and 1 sessions.
        let layouts: [(Vec<usize>, u64); 5] = [
            (vec![4, 10, 1, 6, 1], 1400),
            (vec![10, 10, 10], 1400),
            (vec![1; 9], 0),
            (vec![2, 2, 2, 9, 9], 300),
            (vec![1], 1400),
        ];
        // Sessions of one size, and a mix with long conversations.
        for heavy in [36, 90, 250] {
            for (counts, retained) in &layouts {
                let sizes = counts
                    .iter()
                    .map(|&n| (0..n).map(|i| if i % 3 == 0 { heavy } else { 36 }).collect());
                let mut world = World::new(sizes.collect(), *retained);
                let sessions: usize = counts.iter().sum();
                let before = world.shards.len();
                world.run(600);
                let held: usize = world.shards.iter().map(|(shard, _)| shard.sessions.len()).sum();
                assert_eq!(held, sessions, "no session is lost");
                assert!(world.shards.len() <= before);
                let (moves, total) = (world.moves.clone(), world.total());
                let most = moves.values().max().copied().unwrap_or(0);
                assert!(most <= 4, "{counts:?} {heavy}: a session moved {most} times");
                if *retained >= 1400 {
                    assert!(
                        total < 1700 + sessions as u64 * heavy,
                        "{counts:?} {heavy}: {total} MiB"
                    );
                }
                world.run(60 * 24);
                assert_eq!(world.moves, moves, "{counts:?} {heavy}: a day of quiet moves nothing");
            }
        }
    }
}
