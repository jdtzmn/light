//! lightd's side of hibernation (#171): a session idle for hours is ended to free its memory and reopened from its
//! session file at the first key. The rules (when, which input, how the pane looks) are in `crate::hibernate`.
//!
//! Hibernating is a relocation whose owner is `HIBERNATE` (src/broker/policy.rs asks for it): the host is probed and
//! quits at an idle point as for any move, but writes its unsent draft and last frame to `Broker::hibernation_file`
//! first, and the session is not reopened. It stays in lightd with its number, terminal and session file claim, and its
//! pane shows the frame dimmed. A key reopens it through `open`, which hands the new host the draft.

use super::*;
use crate::hibernate;
use crate::relocate::{Outcome, Resume, Settled, Target};

/// The owner of the relocations that hibernate sessions.
pub(super) const HIBERNATE: &str = "hibernate";
/// The file a reopened host takes its unsent draft from (host/controller.mjs).
pub(super) const DRAFT: &str = "LIGHT_DRAFT_FILE";
/// The most of an escape sequence cut off at the end of an input frame kept for the next one; a longer one is not a
/// terminal's answer to anything Pi asks.
const PENDING_LIMIT: usize = 256;
/// How long a resumed session's host has to say Pi is up. After that, a host that ends ends the session, as any
/// other does, instead of hibernating it again.
const WAKE_LIMIT: Duration = Duration::from_secs(120);
/// How long after an aborted hibernation the session is asked again.
pub(super) const RETRY: Duration = Duration::from_secs(5 * 60);

/// Where the host of the session in `slot` writes its draft and frame as it quits to hibernate, under lightd's
/// runtime directory.
pub(super) fn file(runtime: &Path, slot: SessionId) -> PathBuf {
    runtime.join(format!("{slot:x}.hibernate"))
}

/// A session with no host, waiting for a key.
pub(super) struct Hibernated {
    /// How to reopen it.
    resume: Resume,
    since: Instant,
    /// The last frame Pi drew, as its lines.
    frame: Vec<String>,
    /// The pane's last line.
    line: String,
    /// The start of an escape sequence the last input frame ended in.
    pending: Vec<u8>,
    /// When its new host was started, while it is waking.
    pub(super) resumed: Option<Instant>,
    /// Pi has written to the pane since it was resumed (and the pane's modes were put back first).
    drawn: bool,
}

/// What the host writes to `Broker::hibernation_file` as it quits to hibernate.
#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct Saved {
    draft: String,
    frame: Vec<String>,
}

impl Session {
    /// It has no host: its `term` is the one it hibernated from, and is gone.
    pub(super) fn hibernated(&self) -> bool {
        self.hibernated.is_some()
    }

    /// Resumed, and its host has not said Pi is up in `WAKE_LIMIT`.
    pub(super) fn waking_too_long(&self, now: Instant) -> bool {
        self.waking
            .as_ref()
            .and_then(|waking| waking.resumed)
            .is_some_and(|at| now >= at + WAKE_LIMIT)
    }
}

impl Broker {
    /// Where the host writes the draft and frame of a session that hibernates, and where a reopened host reads the
    /// draft from (and deletes the file once the draft is in its editor).
    pub(super) fn hibernation_file(&self, slot: SessionId) -> PathBuf {
        file(&self.runtime.0, slot)
    }

    /// A host started for the session takes the draft its hibernated one saved, however it comes to be started: by a
    /// key, by a move that replaced the hibernation as the host quit for it, or after its shard died.
    pub(super) fn hand_draft(&mut self, slot: SessionId) {
        let file = self.hibernation_file(slot);
        if file.exists() {
            let session = self.sessions.get_mut(&slot).unwrap();
            session
                .launch
                .env
                .insert(DRAFT.into(), file.to_string_lossy().into_owned());
        }
    }

    /// The host quit for hibernation: the session stays, with no host, and its pane shows the frame it left.
    pub(super) fn hibernate(&mut self, slot: SessionId, resume: Resume) {
        let file = self.hibernation_file(slot);
        let saved: Saved = fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        // The file stays while it holds a draft, for the host that reopens the session (`open`).
        if saved.draft.is_empty() {
            let _ = fs::remove_file(&file);
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        let reason = session
            .relocation
            .take()
            .map(|relocation| relocation.reason)
            .unwrap_or_default();
        self.settled.push(Settled {
            owner: HIBERNATE.into(),
            reason: reason.clone(),
            outcome: Outcome::Moved,
        });
        let session = self.sessions.get_mut(&slot).unwrap();
        let origin = session.origin.take();
        // Whatever the old host said as it quit is not why the session ends, if it ever does.
        let _ = session.host_reason();
        // A key typed while the host quit is the first key: it resumes the session at once.
        let typed = hibernate::wakes(session.input.make_contiguous());
        session.hibernated = Some(Hibernated {
            resume,
            since: Instant::now(),
            frame: saved.frame,
            line: hibernate::PROMPT.into(),
            pending: Vec::new(),
            resumed: None,
            drawn: false,
        });
        session.quit = None;
        session.cause = None;
        // It resumes on the model configured then.
        session.reload_again = false;
        session.pty_closed = true;
        session.input.clear();
        session.focus_for_pi = None;
        session.progress = None;
        session.report.renderer = "hibernated".into();
        session.report.activity = "hibernated".into();
        session.report.reason = None;
        session.report.blocked = None;
        session.redraw = true;
        eprintln!("lightd: {} hibernated: {reason}", session.label());
        let work = session.work.take();
        if let Some(work) = work
            && let Some(id) = work.client
        {
            self.error(id, "the session hibernated");
        }
        if let Some(shard) = origin.and_then(|origin| origin.shard) {
            self.vacate(shard);
        }
        if typed {
            self.resume(slot);
        }
    }

    /// A hibernated session, each tick: it ends when asked to, and its pane is painted again when its terminal needs it.
    pub(super) fn tend_hibernated(&mut self, slot: SessionId) {
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() {
            // No host to quit. The pane's modes are put back before the client hears the session ended.
            if let Some(writer) = session.writer {
                self.output(writer, hibernate::restore());
            }
            self.finish(slot, 0);
            return;
        }
        if std::mem::take(&mut session.redraw) {
            self.paint(slot);
        }
    }

    fn paint(&mut self, slot: SessionId) {
        let session = &self.sessions[&slot];
        let shown = session.hibernated.as_ref().or(session.waking.as_ref());
        let (Some(hibernated), Some(writer)) = (shown, session.writer) else {
            return;
        };
        let size = session.launch.size;
        let bytes = hibernate::paint(&hibernated.frame, size.cols, size.rows, &hibernated.line);
        self.output(writer, &bytes);
    }

    /// A frame from a hibernated session's terminal. Only a key or a paste reopens it, and is not sent on.
    pub(super) fn hibernated_terminal(&mut self, slot: SessionId, op: &str, frame: &Value) -> Result<(), String> {
        let session = self.sessions.get_mut(&slot).unwrap();
        match op {
            "redraw" => session.redraw = true,
            "terminal-focus" => {
                frame["focused"].as_bool().ok_or("expected terminal focus state")?;
            }
            "resize" => {
                let _ = session.resize(size(frame)?);
                session.redraw = true;
            }
            _ => {
                let data = frame["data"].as_str().ok_or("expected base64 input")?;
                if data.len() > INPUT_LIMIT.div_ceil(3) * 4 {
                    return Err("input frame too large".into());
                }
                let decoded = STANDARD.decode(data).map_err(|_| "invalid base64 input")?;
                if frame["focus"] == true {
                    return Ok(());
                }
                // A sequence the last frame cut off goes on here: its end alone would read as text.
                let hibernated = session.hibernated.as_mut().unwrap();
                let mut input = std::mem::take(&mut hibernated.pending);
                input.extend_from_slice(&decoded);
                match hibernate::scan(&input) {
                    None => self.resume(slot),
                    Some(cut) if input.len() - cut <= PENDING_LIMIT => hibernated.pending = input.split_off(cut),
                    Some(_) => {}
                }
            }
        }
        Ok(())
    }

    /// Reopens a hibernated session from its session file, where it ran (a process of its own if it was moved to
    /// one), with its draft. If its host cannot start, it stays hibernated and says why.
    fn resume(&mut self, slot: SessionId) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let hibernated = session.hibernated.as_mut().unwrap();
        hibernated.line = hibernate::RESUMING.into();
        hibernated.pending.clear();
        self.paint(slot);
        let session = self.sessions.get_mut(&slot).unwrap();
        session.auto_nap.typed(Instant::now());
        let target = if session.moved.is_some() {
            Target::Dedicated
        } else {
            Target::Default
        };
        let hibernated = session.hibernated.as_ref().unwrap();
        let notice = format!(
            "Resumed after {} hibernated",
            hibernate::slept(hibernated.since.elapsed())
        );
        let resume = hibernated.resume.clone();
        // A host would start in a folder that is gone and never draw (a worktree removed while it slept); it can be
        // put back and the session resumed by another key.
        if !session.launch.cwd.is_dir() {
            eprintln!(
                "lightd: {} has no folder {}",
                session.label(),
                session.launch.cwd.display()
            );
            return self.fail_resume(slot, "its folder is gone");
        }
        // Still hibernated while its host starts, so the host it hibernated from is not taken for the one it leaves.
        match self.open(slot, &target, &resume, notice, false) {
            Ok(()) => {
                // `open` made it waking.
                let session = &self.sessions[&slot];
                eprintln!("lightd: {} resumed", session.label());
                // Its host has the pane, cleared; it says it is resuming until Pi draws.
                self.paint(slot);
            }
            Err(error) => self.fail_resume(slot, &error),
        }
    }

    /// The session's host did not start or ended before it drew: it is hibernated again, saying why.
    fn fail_resume(&mut self, slot: SessionId, error: &str) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let Some(mut hibernated) = session.waking.take().or_else(|| session.hibernated.take()) else {
            return;
        };
        eprintln!("lightd: {} could not resume: {error}", session.label());
        hibernated.line = format!("Couldn't resume: {error}. Press any key to try again");
        hibernated.resumed = None;
        hibernated.drawn = false;
        session.hibernated = Some(hibernated);
        session.cause = None;
        session.reload_again = false;
        session.pty_closed = true;
        session.input.clear();
        session.report.renderer = "hibernated".into();
        session.report.activity = "hibernated".into();
        session.redraw = true;
        let _ = session.host_reason();
    }

    /// A session's host ended before the session it resumed drew anything. True when it is hibernated again, so the
    /// caller leaves it; not one that is closing anyway, or whose terminal is gone.
    pub(super) fn resume_ended(&mut self, slot: SessionId, code: i32) -> bool {
        let stopping = self.stopping;
        let terminal = self.sessions[&slot]
            .writer
            .is_some_and(|writer| self.clients.contains_key(&writer.client));
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.waking.is_none() || session.quit.is_some() || stopping || !terminal {
            return false;
        }
        let shard = match session.term {
            Term::Shard { shard, .. } | Term::Starting { shard, .. } => Some(shard),
            Term::Pty { .. } => None,
        };
        self.abandon_work(slot);
        self.fail_resume(slot, &format!("its host exited with status {code}"));
        if let Some(shard) = shard {
            self.vacate(shard);
        }
        true
    }

    /// Pi wrote to a resumed session's pane: the modes the hibernated pane set are put back first.
    pub(super) fn drawn(&mut self, slot: SessionId) {
        let session = self.sessions.get_mut(&slot).unwrap();
        if let Some(waking) = session.waking.as_mut()
            && !std::mem::replace(&mut waking.drawn, true)
            && let Some(writer) = session.writer
        {
            self.output(writer, hibernate::restore());
        }
    }

    /// A resumed session's host says Pi is up, or has not in `WAKE_LIMIT`: it is an ordinary session again.
    pub(super) fn woke(&mut self, slot: SessionId, now: Instant) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let Some(waking) = &session.waking else {
            return;
        };
        if waking.resumed.is_some_and(|at| now >= at + WAKE_LIMIT) {
            eprintln!(
                "lightd: {} did not say Pi is up in {} s after resuming",
                session.label(),
                WAKE_LIMIT.as_secs()
            );
        }
        session.waking = None;
        if std::mem::take(&mut session.reload_again) {
            self.reload_after_move(slot);
        }
    }
}
