//! lightd's side of hibernation (#171): a session idle for hours is ended to free its memory and reopened from its
//! session file at the first key. The rules (when, which input, how the pane looks) are in `crate::hibernate`.
//!
//! Hibernating is a relocation whose owner is `HIBERNATE` (src/broker/policy.rs asks for it): the host is probed and
//! quits at an idle point as for any move, but writes its unsent draft and last frame to `Broker::hibernation_file`
//! first, and the session is not reopened. It stays in lightd with its number, terminal and session file claim, and its
//! pane shows the frame dimmed. A key reopens it through `open`, which hands the new host the draft.

use super::*;
use crate::hibernate;
use crate::relocate::{Resume, Target};

/// The owner of the relocations that hibernate sessions.
pub(super) const HIBERNATE: &str = "hibernate";
/// The file a reopened host takes its unsent draft from (host/controller.mjs).
pub(super) const DRAFT: &str = "LIGHT_DRAFT_FILE";

/// A session with no host, waiting for a key.
pub(super) struct Hibernated {
    /// How to reopen it.
    resume: Resume,
    since: Instant,
    /// The last frame Pi drew, as its lines.
    frame: Vec<String>,
    /// The pane's last line.
    line: String,
}

/// What the host writes to `Broker::hibernation_file` as it quits to hibernate.
#[derive(serde::Deserialize, Default)]
#[serde(default)]
struct Saved {
    draft: String,
    frame: Vec<String>,
}

impl Session {
    pub(super) fn hibernated(&self) -> bool {
        self.hibernated.is_some()
    }

    /// Its host is gone (hibernated, or not yet reopened), whatever its old `term` says.
    pub(super) fn hostless(&self) -> bool {
        self.hibernated.is_some() || (self.waking.is_some() && self.pty_closed)
    }
}

impl Broker {
    /// Where the host writes the draft and frame of a session that hibernates, and where a reopened host reads the
    /// draft from (and deletes the file once the draft is in its editor).
    pub(super) fn hibernation_file(&self, slot: SessionId) -> PathBuf {
        self.runtime.0.join(format!("{slot:x}.hibernate"))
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
        });
        session.quit = None;
        session.cause = None;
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
                if frame["focus"] != true && hibernate::wakes(&decoded) {
                    self.resume(slot);
                }
            }
        }
        Ok(())
    }

    /// Reopens a hibernated session from its session file, where it ran (a process of its own if it was moved to
    /// one), with its draft. If its host cannot start, it stays hibernated and says why.
    fn resume(&mut self, slot: SessionId) {
        let session = self.sessions.get_mut(&slot).unwrap();
        session.hibernated.as_mut().unwrap().line = hibernate::RESUMING.into();
        self.paint(slot);
        let session = self.sessions.get_mut(&slot).unwrap();
        let hibernated = session.hibernated.take().unwrap();
        session.auto_nap.typed(Instant::now());
        let target = if session.moved.is_some() {
            Target::Dedicated
        } else {
            Target::Default
        };
        let notice = format!(
            "Resumed after {} hibernated",
            hibernate::slept(hibernated.since.elapsed())
        );
        let resume = hibernated.resume.clone();
        session.waking = Some(hibernated);
        // The host takes the draft the old one saved, and deletes the file once it is in the editor.
        let draft = self.hibernation_file(slot);
        let session = self.sessions.get_mut(&slot).unwrap();
        if draft.exists() {
            session
                .launch
                .env
                .insert(DRAFT.into(), draft.to_string_lossy().into_owned());
        }
        match self.open(slot, &target, &resume, notice, false) {
            Ok(()) => {
                eprintln!("lightd: {} resumed", self.sessions[&slot].label());
                // Its host has the pane, cleared; it says it is resuming until Pi draws.
                self.paint(slot);
            }
            Err(error) => self.fail_resume(slot, &error.to_string()),
        }
    }

    /// The session's host did not start or ended before it drew: it is hibernated again, saying why.
    fn fail_resume(&mut self, slot: SessionId, error: &str) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let Some(mut hibernated) = session.waking.take() else {
            return;
        };
        eprintln!("lightd: {} could not resume: {error}", session.label());
        hibernated.line = format!("Couldn't resume: {error}. Press any key to try again");
        session.hibernated = Some(hibernated);
        session.cause = None;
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
        self.fail_resume(slot, &format!("its host exited with status {code}"));
        if let Some(shard) = shard {
            self.vacate(shard);
        }
        true
    }

    /// Pi drew in a resumed session's pane: the modes the hibernated pane set are put back first.
    pub(super) fn woke(&mut self, slot: SessionId) {
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.waking.take().is_some()
            && let Some(writer) = session.writer
        {
            self.output(writer, hibernate::restore());
        }
    }
}
