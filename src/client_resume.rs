//! Tells the terminal how to bring this pane back after it restarts: the Program Resume Protocol (OSC 7577),
//! https://www.superlogical.com/rex/docs/build/program-resume. The session's host says which command resumes it and
//! when that changes (host/program-resume.mjs); the client reports it, as it has the terminal's token and the pid the
//! terminal checks. The token goes nowhere else.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) const TOKEN: &str = "OSC7577_TOKEN";
/// What every terminal accepts. It may ignore a longer report, which would leave an older command in place.
const MAX_SEQUENCE: usize = 2048;
const MAX_ARGV: usize = 64;

#[derive(Clone, Debug, Deserialize)]
struct Command {
    argv: Vec<String>,
    cwd: String,
}

/// The terminal's record of this pane, and what it should become.
pub(super) struct Resume {
    token: Option<String>,
    command: Option<Command>,
    /// The terminal holds a command of ours.
    reported: bool,
    /// The terminal has yet to hear of a change.
    due: bool,
}

impl Resume {
    /// Reports nothing without a token, which a terminal that supports the protocol puts in the environment.
    pub fn new(token: Option<String>) -> Self {
        Self {
            token: token.filter(|token| !token.is_empty()),
            command: None,
            reported: false,
            due: false,
        }
    }

    pub fn from_env() -> Self {
        Self::new(std::env::var(TOKEN).ok())
    }

    /// Whether lightd should say how to resume the session.
    pub fn wanted(&self) -> bool {
        self.token.is_some()
    }

    /// The session is resumed by `command` from now on, or, when that is null or no command, by nothing.
    pub fn set(&mut self, command: &serde_json::Value) {
        self.command = Command::deserialize(command).ok();
        self.due = self.command.is_some() || self.reported;
    }

    /// Nothing is to be resumed here: the session goes on in another terminal.
    pub fn clear(&mut self) {
        self.command = None;
        self.due = self.reported;
    }

    /// A program that ran while this one was stopped may have replaced its command.
    pub fn again(&mut self) {
        self.due |= self.command.is_some();
    }

    /// The report the terminal is due, if any.
    pub fn take(&mut self) -> Option<String> {
        let token = self.token.as_ref()?;
        if !std::mem::take(&mut self.due) {
            return None;
        }
        let time = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        let seal = |body: &str| report(token, std::process::id(), time, body);
        let sequence = self.command.as_ref().and_then(body).map(|body| seal(&body));
        let sequence = sequence.filter(|sequence| sequence.len() <= MAX_SEQUENCE);
        self.reported = sequence.is_some();
        // A command the protocol cannot carry is cleared, so an older one is not resumed in its place.
        Some(sequence.unwrap_or_else(|| seal("clear=1")))
    }
}

/// The keys that carry `command`, or None when the protocol does not allow it.
fn body(command: &Command) -> Option<String> {
    let text = |text: &String| !text.chars().any(char::is_control);
    let Command { argv, cwd } = command;
    if argv.is_empty() || argv.len() > MAX_ARGV || !argv.iter().all(text) || !cwd.starts_with('/') || !text(cwd) {
        return None;
    }
    let argv: Vec<_> = argv.iter().map(|arg| STANDARD.encode(arg)).collect();
    Some(format!("argv={}:cwd={}", argv.join(","), STANDARD.encode(cwd)))
}

fn report(token: &str, pid: u32, time: u64, body: &str) -> String {
    let body = format!("pid={pid}:time={time}:{body}");
    let mac: String = Sha256::digest(format!("{body}:{token}"))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("\x1b]7577;{body}:mac={mac}\x1b\\")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn resume() -> Resume {
        Resume::new(Some("token".into()))
    }

    #[test]
    fn reports_are_the_specifications_examples() {
        // https://www.superlogical.com/rex/docs/build/program-resume#valid-reports
        let seal = |body: &str| report("dummy-token-replace-me", 74877, 1795543200, body);
        assert_eq!(
            seal("clear=1"),
            "\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\"
        );
        let lazygit = Command {
            argv: vec!["lazygit".into()],
            cwd: "/home/user/src/project".into(),
        };
        assert_eq!(
            seal(&body(&lazygit).unwrap()),
            "\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\"
        );
    }

    #[test]
    fn a_command_is_reported_once_and_again_after_a_stop_and_cleared_only_if_reported() {
        let mut resume = resume();
        resume.set(&json!(null));
        resume.again();
        assert_eq!(resume.take(), None, "nothing to resume and nothing to clear");
        let command = json!({"argv":["light", "--session", "x"], "cwd":"/"});
        resume.set(&command);
        assert!(resume.take().unwrap().contains(":argv="));
        assert_eq!(resume.take(), None);
        resume.again();
        assert!(resume.take().unwrap().contains(":argv="));
        resume.set(&json!(null));
        assert!(resume.take().unwrap().contains(":clear=1:"));
        resume.clear();
        resume.again();
        assert_eq!(resume.take(), None);
    }

    #[test]
    fn a_command_the_protocol_cannot_carry_is_cleared() {
        for command in [
            json!({"argv":["light", "a\nb"], "cwd":"/"}),
            json!({"argv":["light"], "cwd":"/a\u{9f}"}),
            json!({"argv":["light"], "cwd":"relative"}),
            json!({"argv":[], "cwd":"/"}),
            json!({"argv":vec!["light"; 65], "cwd":"/"}),
            json!({"argv":["light", "x".repeat(2000)], "cwd":"/"}),
        ] {
            let mut resume = resume();
            resume.set(&command);
            assert!(resume.take().unwrap().contains(":clear=1:"), "{command}");
        }
    }

    #[test]
    fn a_malformed_command_is_nothing_to_resume() {
        let mut resume = resume();
        let malformed = json!({"argv":["light"]});
        resume.set(&malformed);
        assert_eq!(resume.take(), None, "nothing to clear");
        resume.set(&json!({"argv":["light"], "cwd":"/"}));
        resume.take();
        resume.set(&malformed);
        assert!(resume.take().unwrap().contains(":clear=1:"));
    }

    #[test]
    fn nothing_is_reported_without_a_token() {
        for token in [None, Some(String::new())] {
            let mut resume = Resume::new(token);
            assert!(!resume.wanted());
            resume.set(&json!({"argv":["light"], "cwd":"/"}));
            assert_eq!(resume.take(), None);
        }
    }
}
