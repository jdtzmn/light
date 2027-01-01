//! lightd's side of relocation: moves a running session to another host at its next idle point.
//!
//! The rules live in `crate::relocate` (a state machine with no I/O). This file feeds it what lightd sees (the
//! host's answer to a `relocate` probe, the old host's exit, the new host's first output) and does what it asks:
//! quit the session through Pi, reopen it from its session file on the target host, or put it back where it ran.
//! Policies (`light reload` and move-back in policy.rs; draining and hibernating later) ask through
//! `Broker::relocate_session`.

use super::hibernation::HIBERNATE;
use super::*;
use crate::relocate::{self, Action as Step, Event, Outcome, Phase, Probe, Request, Resume, Settled, Target};

const OPEN_EVERY: Duration = Duration::from_millis(200);

/// Where a session ran when its relocation began.
#[derive(Clone, Copy)]
pub(super) struct Origin {
    pub shard: Option<ShardId>,
    pub model: Model,
}

impl Session {
    /// The session has quit or is reopening for a relocation, so input has nowhere to go.
    pub(super) fn relocating(&self) -> bool {
        self.relocation.as_ref().is_some_and(relocate::Relocation::active)
    }

    /// Its new host has been started and is not known to have the session open yet.
    pub(super) fn reopening(&self) -> bool {
        matches!(
            self.relocation.as_ref().map(relocate::Relocation::phase),
            Some(Phase::Reopening(_) | Phase::Restoring(..))
        )
    }

    /// What is typed must not reach the host while it may be about to quit: it waits for the answer to the idle
    /// question, and for the new host if the answer is yes.
    pub(super) fn fenced(&self) -> bool {
        self.relocating()
            || self
                .relocation
                .as_ref()
                .is_some_and(|relocation| relocation.asking_now() || relocation.uncertain())
            || matches!(
                &self.work,
                Some(Work {
                    action: Action::Probe,
                    ..
                })
            )
    }
}

/// Answers saying the host has read less than was sent, with the same count, before that count is taken as right.
const LAG_ANSWERS: u32 = 3;

fn resume_of(resume: super::host::Resume) -> Resume {
    Resume {
        file: resume.session.into(),
        args: resume.args,
    }
}

impl Session {
    /// Where the host last said the session could be resumed from (its file and relaunch arguments): the way to
    /// reopen it when the host exited without saying so for the move.
    fn last_resume(&mut self) -> Option<Resume> {
        let Term::Shard { remote, .. } = &mut self.term else {
            return None;
        };
        let (file, args) = remote.resume_point()?;
        Some(Resume { file, args })
    }

    /// How the host said, as it exited, to reopen the session: it quit because a relocation's commit reached it.
    fn relocated(&mut self) -> Option<super::host::Resume> {
        match &mut self.term {
            Term::Pty { events, .. } => {
                let mut said = None;
                while let Ok(resume) = events.relocated.try_recv() {
                    said = Some(resume);
                }
                // The host wrote it just before exiting; the events thread may not have read it yet.
                if said.is_none() {
                    let _ = events.done.recv_timeout(Duration::from_millis(500));
                    while let Ok(resume) = events.relocated.try_recv() {
                        said = Some(resume);
                    }
                }
                said
            }
            Term::Shard { remote, .. } => {
                remote.exit_code();
                remote.relocated.take()
            }
            Term::Starting { .. } => None,
        }
    }
}

impl Broker {
    /// Moves one session as `request` says, the next time it is at an idle point: no turn running, no tool running,
    /// nothing queued, and no unsent draft. The terminal stays attached. A request from the owner of one waiting
    /// replaces it, and a higher priority one does too; one that has begun is refused. If the target cannot open the
    /// session, it goes back where it ran. How it ends is in `drain_outcomes`.
    pub(super) fn relocate_session(&mut self, slot: SessionId, request: Request) -> Result<(), String> {
        if self.stopping {
            return Err("lightd is stopping".into());
        }
        let session = self.sessions.get_mut(&slot).ok_or("no such session")?;
        if session.quit.is_some() {
            return Err("the session is closing".into());
        }
        if session.hibernated() || session.waking.is_some() {
            return Err("the session is hibernated".into());
        }
        let displaced =
            relocate::request(&mut session.relocation, request, Instant::now()).map_err(|refused| match refused {
                relocate::Refused::InProgress => "the session is already moving".to_string(),
                relocate::Refused::Taken(owner) => format!("{owner} has a move waiting"),
            })?;
        // The owner whose waiting request this replaced hears that it did.
        if let Some(displaced) = displaced {
            self.settled.push(displaced);
        }
        Ok(())
    }

    /// Starts keeping `owner`'s outcomes (a policy that reads them calls this once, then `drain_outcomes`); an owner
    /// that never does costs nothing.
    #[allow(dead_code)]
    pub(super) fn follow_outcomes(&mut self, owner: &str) {
        self.settled.follow(owner);
    }

    /// The relocations of `owner` that ended since the last call, the latest few hundred at most.
    #[allow(dead_code)]
    pub(super) fn drain_outcomes(&mut self, owner: &str) -> Vec<Settled> {
        self.settled.drain(owner)
    }

    /// Asks the hosts of the sessions waiting to move whether they are idle yet, within each request's pacing, and
    /// asks the reopened ones whether they are up.
    pub(super) fn probe_relocations(&mut self) {
        let now = Instant::now();
        let expired: Vec<_> = self
            .sessions
            .iter()
            .filter(|(_, session)| {
                session
                    .relocation
                    .as_ref()
                    .is_some_and(|relocation| relocation.expired(now))
            })
            .map(|(slot, session)| (*slot, session.relocation.as_ref().unwrap().owner.clone()))
            .collect();
        for (slot, owner) in expired {
            self.drive(slot, Event::Withdraw(owner, "its deadline passed".into()));
        }
        // A host still alive well after the time a quit takes did not commit: the question was lost, not the session.
        let stale: Vec<_> =
            self.sessions
                .iter()
                .filter(|(_, session)| {
                    session.relocation.as_ref().is_some_and(|relocation| {
                        relocation.uncertain_past(now, QUIT_TIMEOUT * 3 + Duration::from_secs(3))
                    }) && session.work.is_none()
                })
                .map(|(slot, _)| *slot)
                .collect();
        for slot in stale {
            self.drive(slot, Event::Probe(Probe::Busy("no answer from its host".into())));
        }
        let late: Vec<_> = self
            .sessions
            .iter()
            .filter(|(_, session)| session.waking_too_long(now))
            .map(|(slot, _)| *slot)
            .collect();
        for slot in late {
            self.woke(slot, now);
        }
        let mut active = self
            .sessions
            .values()
            .filter(|session| {
                session.relocating()
                    || matches!(
                        &session.work,
                        Some(Work {
                            action: Action::Probe,
                            ..
                        })
                    )
            })
            .count();
        let runtime = self.runtime.0.clone();
        for (slot, session) in self.sessions.iter_mut() {
            let free = session.work.is_none() && !session.starting() && !session.pty_closed;
            // A session resumed from hibernation is asked the same (src/broker/hibernation.rs, `woke`).
            if session.reopening() || session.waking.is_some() {
                if free && session.opening_asked.is_none_or(|at| now >= at + OPEN_EVERY) {
                    session.opening_asked = Some(now);
                    let _ = session.start(None, Action::Open, "status");
                }
                continue;
            }
            let Some(relocation) = session.relocation.as_mut() else {
                continue;
            };
            // Typed, quitting or moving by the host's own ask: not an idle point, and not this relocation's to take.
            // A question that went unanswered is asked again whatever is held: the host may have quit already.
            let quiet = (session.input.is_empty() || relocation.uncertain())
                && session.quit.is_none()
                && session.moving.is_none()
                && session.writer.is_some();
            if !free || !quiet || !relocation.probe_due(now, active) {
                continue;
            }
            let mut extra = json!({"commit": true, "sent": session.input_sent});
            // A host quitting to hibernate saves its draft and frame here first (src/broker/hibernation.rs).
            if relocation.owner == HIBERNATE {
                extra["hibernate"] = json!(super::hibernation::file(&runtime, *slot));
            }
            let asked = session.start_with(None, Action::Probe, "relocate", extra).is_ok();
            let relocation = session.relocation.as_mut().unwrap();
            if asked {
                relocation.asking(now);
                active += 1;
            } else {
                // Not put to the host at all: no question is out, so none can be left unanswered.
                relocation.later(now);
            }
        }
    }

    /// A host's answer to the question whether Pi has the session open.
    pub(super) fn opened(&mut self, slot: SessionId, report: Result<Report, String>) {
        // Awake, or at least drawing: Pi has started its terminal, so what is typed or asked of it is read.
        if matches!(report, Ok(Report { ok: true, ref renderer, drawing, .. }) if renderer == "awake" || drawing) {
            self.woke(slot, Instant::now());
            self.drive(slot, Event::Opened);
        }
    }

    /// A host's answer to a probe.
    pub(super) fn probed(&mut self, slot: SessionId, report: Result<Report, String>) {
        let session = self.sessions.get_mut(&slot).unwrap();
        // The host's count of the bytes it read stays below what lightd sent, with nothing more arriving: the two
        // disagree for good (a byte the terminal layer ate, say), so after a few answers the host's count is taken as
        // the baseline instead of leaving the session unable to move.
        if let Ok(Report {
            input: Some(read),
            flowing: true,
            ..
        }) = &report
            && *read != session.input_sent
        {
            let lag = match session.input_lag {
                Some((was, answers)) if was == *read => answers + 1,
                _ => 1,
            };
            session.input_lag = Some((*read, lag));
            if lag >= LAG_ANSWERS {
                eprintln!(
                    "lightd: {} read {read} bytes of the {} sent to it, and no more are coming: moving on from {read}",
                    session.label(),
                    session.input_sent
                );
                session.input_sent = *read;
                session.input_lag = None;
            }
        } else {
            session.input_lag = None;
        }
        let committed = matches!(&report, Ok(report) if report.ok && report.idle && report.committed);
        let probe = match report {
            Err(error) if error.contains("unknown op") => Probe::Unsupported(error),
            // A reply too big to read is not a commit's (those are small): the host did not quit.
            Err(error) if error.contains("too large") => Probe::Busy(error),
            Err(error) => Probe::Unavailable(error),
            // The host process answering for a session that is gone says nothing about whether it quit for the move.
            Ok(report) if !report.ok && report.gone => {
                Probe::Unavailable(report.reason.unwrap_or_else(|| "the session has exited".into()))
            }
            // A refusal is an answer: the host did not quit.
            Ok(report) if !report.ok => {
                let reason = report.reason.unwrap_or_else(|| "the host refused".into());
                if reason.contains("unknown op") {
                    Probe::Unsupported(format!("its host is too old to move sessions ({reason})"))
                } else {
                    Probe::Busy(reason)
                }
            }
            // The host quit the session in the same step as it found it idle, so nothing was typed in between.
            // Its resume may be missing (a reply too big to send): the host's exit then says how to reopen.
            Ok(report) if report.idle && committed => Probe::Idle(report.resume.map(resume_of)),
            Ok(report) if report.idle => Probe::Unsupported("its host cannot commit a move".into()),
            Ok(report) => Probe::Busy(report.busy.unwrap_or_else(|| "busy".into())),
        };
        // The host's own ask to move, or a quit, got there first: this relocation is not what ends the session.
        if !committed && (session.quit.is_some() || session.moving.is_some()) {
            return self.drive(
                slot,
                Event::Probe(Probe::Unsupported("the session is already leaving".into())),
            );
        }
        // The host has quit the session for this relocation, which now outranks a move it asked for.
        if committed {
            session.moving = None;
        }
        self.drive(slot, Event::Probe(probe));
    }

    /// Feeds an event to a session's relocation and does what it asks, until it asks for nothing more.
    pub(super) fn drive(&mut self, slot: SessionId, event: Event) {
        let mut next = Some(event);
        while let Some(event) = next.take() {
            let Some(session) = self.sessions.get_mut(&slot) else {
                return;
            };
            let Some(relocation) = session.relocation.as_mut() else {
                return;
            };
            let reason = relocation.reason.clone();
            let hibernating = relocation.owner == HIBERNATE;
            let step = relocation.on(event, Instant::now());
            let restoring = match relocation.phase() {
                Phase::Restoring(_, error) => Some(error.clone()),
                _ => None,
            };
            match step {
                Step::None => {}
                Step::Quit(_) => {
                    session.origin = Some(Origin {
                        shard: session.shard(),
                        model: session.host_model,
                    });
                    session.end(&format!("relocating: {reason}"));
                    // The host quit in answering the probe; no quit is left to ask for.
                    if let Some(quit) = session.quit.as_mut() {
                        quit.requested = true;
                    }
                }
                Step::Reopen(..) | Step::Restore(_) if !self.has_terminal(slot) => {
                    // A session lives as long as its terminal: with the client gone it ends instead of moving.
                    next = Some(Event::Kill("its terminal is gone".into()));
                }
                // Hibernating ends the host and opens nothing until a key.
                Step::Reopen(_, resume) if hibernating => self.hibernate(slot, resume),
                Step::Reopen(target, resume) => {
                    let notice = format!("moved to a new host ({reason})");
                    if let Err(error) = self.open(slot, &target, &resume, notice, false) {
                        next = Some(Event::OpenFailed(error));
                    }
                }
                Step::Restore(resume) => {
                    let error = restoring.unwrap_or_default();
                    let target = self.restore_target(slot);
                    let notice = format!("could not move this session: {error}; reopened where it was");
                    eprintln!("lightd: {} could not relocate: {error}", self.sessions[&slot].label());
                    if let Err(error) = self.open(slot, &target, &resume, notice, true) {
                        next = Some(Event::OpenFailed(error));
                    }
                }
                Step::Finish(outcome) => self.settle(slot, outcome),
            }
        }
    }

    fn has_terminal(&self, slot: SessionId) -> bool {
        self.sessions[&slot]
            .writer
            .is_some_and(|writer| self.clients.contains_key(&writer.client))
    }

    /// Where a session whose relocation failed goes back to: its old host if that still takes sessions, else a new
    /// a process of its own.
    fn restore_target(&self, slot: SessionId) -> Target {
        let session = &self.sessions[&slot];
        match session.origin {
            Some(Origin {
                shard: Some(shard),
                model,
            }) => match self.shards.get(&shard) {
                Some(host) if host.model() == model => Target::Shard(shard),
                // Its host is gone (it exited, or retired), and the target that failed may have been the default one:
                // a process of its own is the place a restore cannot depend on the model it just failed on.
                _ => Target::Dedicated,
            },
            Some(Origin { shard: None, .. }) => Target::Dedicated,
            None => Target::Default,
        }
    }

    /// Starts the session's host at `target`, from its session file, and points the session at it. The old host's
    /// share is dropped once the new one holds the session. An error leaves the session as it was.
    pub(super) fn open(
        &mut self,
        slot: SessionId,
        target: &Target,
        resume: &Resume,
        notice: String,
        restoring: bool,
    ) -> Result<(), String> {
        let session = self.sessions.get_mut(&slot).unwrap();
        let writer = session
            .writer
            .filter(|writer| self.clients.contains_key(&writer.client));
        if writer.is_none() {
            return Err("its terminal is gone".into());
        }
        if self.stopping {
            return Err("lightd is stopping".into());
        }
        // A host a failed attempt left behind is dropped once the session is put back; the origin waits for the end.
        let old = session
            .shard()
            .filter(|shard| session.origin.is_none_or(|origin| origin.shard != Some(*shard)));
        if let Term::Pty { control, .. } = &session.term {
            // The new dedicated host listens where the old one did.
            let _ = fs::remove_file(control);
        }
        session.launch.env.insert(NOTICE.into(), notice);
        self.hand_draft(slot);
        let session = self.sessions.get_mut(&slot).unwrap();
        let (launch, id) = (session.launch.clone(), session.id.clone());
        let argv = &resume.args;
        let placed = match target {
            Target::Default => self
                .host_session(slot, &id, &launch, argv, None)
                .map(|placed| (placed, self.host.model)),
            Target::Dedicated => {
                let control = self.runtime.0.join(format!("{slot:x}"));
                dedicated(&self.host, &launch, argv, control).map(|placed| (placed, Model::Dedicated))
            }
            Target::Shard(shard) => match self.shards.get(shard) {
                Some(host) if restoring || !host.retiring() => {
                    let model = host.model();
                    self.place(&id, &launch, argv, Some(*shard))
                        .map(|placed| (placed, model))
                }
                _ => Err(io::Error::other("that host is gone")),
            },
        };
        let session = self.sessions.get_mut(&slot).unwrap();
        if !matches!(placed, Ok(((_, Term::Starting { spawning: None, .. }), _))) {
            session.launch.env.remove(NOTICE);
            session.launch.env.remove(super::hibernation::DRAFT);
        }
        match placed {
            Ok(((control, term), model)) => {
                session.quit = None;
                session.cause = None;
                session.pty_closed = false;
                session.moving = None;
                // A hibernated session has a host again: it is waking (src/broker/hibernation.rs), and its grant
                // names the new host.
                if let Some(mut hibernated) = session.hibernated.take() {
                    hibernated.resumed = Some(Instant::now());
                    session.waking = Some(hibernated);
                }
                self.rehost(slot, control, term, model, false);
                if let Some(old) = old {
                    self.vacate(old);
                }
                Ok(())
            }
            Err(error) => Err(launch_error(&error)),
        }
    }

    /// The host it was asked is gone: a client waiting on that request is told so, not left hanging.
    pub(super) fn abandon_work(&mut self, slot: SessionId) {
        if let Some(work) = self.sessions.get_mut(&slot).and_then(|session| session.work.take())
            && let Some(id) = work.client
        {
            self.error(id, "Pi host exited during request");
        }
    }

    /// A relocation is over.
    fn settle(&mut self, slot: SessionId, outcome: Outcome) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let (reason, owner) = session
            .relocation
            .take()
            .map(|relocation| (relocation.reason, relocation.owner))
            .unwrap_or_default();
        let origin = session.origin.take();
        let here = session.shard();
        let reload_again = std::mem::take(&mut session.reload_again);
        let up = matches!(outcome, Outcome::Moved | Outcome::Restored(_));
        let hibernating = owner == HIBERNATE;
        self.settled.push(Settled {
            owner,
            reason: reason.clone(),
            outcome: outcome.clone(),
        });
        // The host it left is empty now, unless it is where the session is.
        if let Some(shard) = origin
            .and_then(|origin| origin.shard)
            .filter(|shard| Some(*shard) != here)
        {
            self.vacate(shard);
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        match outcome {
            Outcome::Moved => {
                session.moved = None;
                eprintln!("lightd: {} relocated: {reason}", session.label());
            }
            Outcome::Restored(_) => {}
            Outcome::Aborted(why) => {
                eprintln!("lightd: {} not relocated: {why}", session.label());
                // Not asked again each tick: a host that cannot hibernate now is unlikely to a moment later.
                if hibernating {
                    let wait = super::hibernation::RETRY.min(self.hibernate.idle);
                    session.hibernate_after = Some(Instant::now() + wait);
                }
            }
            Outcome::Lost(first, second) => {
                let message = format!("could not move this session: {first}; could not reopen it: {second}");
                session.note_end(message.clone());
                if let Some(writer) = session.writer {
                    self.output(writer, format!("light: {message}\r\n").as_bytes());
                }
            }
        }
        if reload_again && up {
            self.reload_after_move(slot);
        }
    }

    /// A host's session ended. True when that was the quit of a relocation, and the session is now reopening: the
    /// caller then leaves it alone. Otherwise the relocation (if any) is over and the session ends as it would.
    pub(super) fn relocation_ended(&mut self, slot: SessionId, code: i32) -> bool {
        let stopping = self.stopping;
        let Some(session) = self.sessions.get_mut(&slot) else {
            return false;
        };
        if session.relocation.is_none() {
            // The move was settled or withdrawn while the host's answer was out, and the host had quit all the same:
            // it says `relocated` only after a commit, so the session must not end with it. Reopen it by default.
            // (Not one that was killed or is quitting at the user's request: that ends it.)
            if stopping || session.quit.is_some() || session.moving.is_some() || session.cause.is_some() {
                return false;
            }
            let Some(said) = session.relocated() else {
                return false;
            };
            let request = Request::new(
                "lightd",
                Target::Default,
                "its host quit for a move that had been withdrawn",
            );
            if relocate::request(&mut session.relocation, request, Instant::now()).is_err() {
                return false;
            }
            self.abandon_work(slot);
            self.drive(slot, Event::Probe(Probe::Idle(Some(resume_of(said.clone())))));
            self.drive(slot, Event::Closed(Some(resume_of(said))));
            return self
                .sessions
                .get(&slot)
                .is_some_and(|session| session.relocation.is_some());
        }
        let relocation = session.relocation.as_ref().unwrap();
        // A host that quits as it answers the probe may be seen to exit before the answer is read.
        if (relocation.asking_now() || relocation.uncertain())
            && let Some(Work {
                action: Action::Probe,
                result,
                ..
            }) = session.work.as_ref()
            && let Ok(answer) = result.recv_timeout(Duration::from_millis(200))
        {
            session.work = None;
            self.probed(slot, answer.map_err(|error| error.to_string()));
        }
        let Some(session) = self.sessions.get_mut(&slot) else {
            return false;
        };
        if session.relocation.is_none() {
            return false;
        }
        let why = format!("its host exited with status {code}");
        if stopping {
            session.relocation = None;
            return false;
        }
        // A host that committed to the move says so as it exits, so an answer that was lost, late or too big to read
        // does not turn the move into the session's end.
        let said = session.relocated();
        // (An answer that failed to arrive left it uncertain.)
        if session
            .relocation
            .as_ref()
            .is_some_and(|relocation| relocation.asking_now() || relocation.uncertain() || relocation.waiting())
            && said.is_some()
        {
            self.abandon_work(slot);
            self.drive(slot, Event::Probe(Probe::Idle(None)));
        }
        let session = self.sessions.get(&slot).unwrap();
        let event = match session.relocation.as_ref().map(|relocation| relocation.phase()) {
            Some(Phase::Closing(_)) => Event::Closed(
                said.map(resume_of)
                    .or_else(|| self.sessions.get_mut(&slot)?.last_resume()),
            ),
            _ => Event::HostGone(why),
        };
        self.drive(slot, event);
        // Still relocating: reopened (or put back) and waiting to draw, or hibernated. Otherwise it is over, and so is
        // the session.
        self.sessions
            .get(&slot)
            .is_some_and(|session| session.relocation.is_some() || session.hibernated() || session.waking.is_some())
    }
}
