mod hibernation;
mod host;
mod policy;
mod private;
mod pty;
mod relocation;
mod reserve;
mod shard;

use crate::config::{self, NapSettings};
use crate::daemons;
use crate::idle::{Activity, Event, Update};
use crate::wire::{self, Decoder};
use base64::{Engine, engine::general_purpose::STANDARD};
use host::{Claim, Control, Host, Launch, Model, Prepared, Report};
pub use host::{PI_VALUE_FLAGS, pi_command};
pub(crate) use private::own_peer;
use pty::{Pty, Size};
use serde_json::{Value, json};
use shard::{Move, Remote, Shard};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fs,
    io::{self, Read, Seek, SeekFrom, Write},
    os::{
        fd::{AsFd, AsRawFd, RawFd},
        unix::{
            fs::{MetadataExt, OpenOptionsExt},
            net::UnixStream,
        },
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    time::{Duration, Instant},
};

/// Each session and client holds a few descriptors; the default soft limit (256 on macOS) is too low for a busy
/// lightd. Running out anyway refuses new sessions and clients; it does not stop lightd.
const OPEN_FILES: libc::rlim_t = 4096;
/// What a client is told when lightd has no descriptor left for it or its session.
const OUT_OF_DESCRIPTORS: &str = "too many open files; close some sessions";
/// How long accepting waits when it fails even with a reserved descriptor; the listener stays readable meanwhile.
const ACCEPT_PAUSE: Duration = Duration::from_millis(100);
const INPUT_LIMIT: usize = 512 * 1024;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const FRAME_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a session gets to quit gracefully before lightd kills it.
pub const QUIT_TIMEOUT: Duration = Duration::from_secs(5);
/// How often an awake session's state is asked of its host, so `light ls` does not show an activity that changed
/// since the last reply (a turn that started or ended, an error). A new session with no state yet is asked sooner,
/// but only for REPORT_FIRST_FOR: a host that never answers is not asked four times a second for good.
const REPORT_POLL: Duration = Duration::from_secs(2);
const REPORT_FIRST: Duration = Duration::from_millis(250);
const REPORT_FIRST_FOR: Duration = Duration::from_secs(10);
/// How often a forced quit asks a shared shard to cut its session off, and for how long (Broker::cut_again).
const CUT_RETRY: Duration = Duration::from_secs(1);
const CUT_FOR: Duration = Duration::from_secs(60);
/// What lightd.log says of a session `light kill` ended.
const KILLED: &str = "light kill";
/// Why lightd reopened a session in another host, for that host to show it (host/light-host.mjs, host/shared-host.mjs).
const NOTICE: &str = "LIGHT_HOST_NOTICE";
const IO_CHUNK: usize = 16 * 1024;
/// How long a broker that has had a session lingers with no sessions and no clients before it exits.
const IDLE_EXIT: Duration = Duration::from_secs(3);
/// When lightd's log grows past this, its oldest half is dropped so a daemon that runs for weeks does not fill
/// the disk with stall lines. Checked every LOG_CHECK.
const LOG_LIMIT: u64 = 4 * 1024 * 1024;
const LOG_CHECK: Duration = Duration::from_secs(30);
/// How long a claim of a file whose session is quitting waits for it to end; within the host's claim timeout
/// (host/session-claim.mjs).
const CLAIM_WAIT: Duration = Duration::from_secs(10);
static STOP_REQUESTS: AtomicUsize = AtomicUsize::new(0);

type ClientId = u64;
type SessionId = u64;
type ShardId = u64;

#[derive(Clone, Copy, PartialEq)]
struct Writer {
    client: ClientId,
    epoch: u64,
}

struct Packet {
    wire: Vec<u8>,
    sent: usize,
    epoch: Option<u64>,
}

struct Client {
    stream: UnixStream,
    decoder: Decoder,
    hello: bool,
    /// Said the admin hello, so served only `daemons::ADMIN_OPS`, whatever its release.
    admin: bool,
    deadline: Option<Instant>,
    out: VecDeque<Packet>,
    queued: usize,
    attachment: Option<(SessionId, u64)>,
    /// The terminal device the client relays, as it said in its create.
    tty: Option<PathBuf>,
    /// It tells its terminal how to resume the session, so it is told (src/client_resume.rs).
    program_resume: bool,
    closing: bool,
    /// Why the connection closed, for the ended-session line lightd writes.
    close_reason: Option<&'static str>,
    /// When the client last drained queued output (or the queue last became non-empty).
    progress: Instant,
}

impl Client {
    fn new(stream: UnixStream) -> Self {
        Self {
            stream,
            decoder: Decoder::default(),
            hello: false,
            admin: false,
            deadline: Some(Instant::now() + FRAME_TIMEOUT),
            out: VecDeque::new(),
            queued: 0,
            attachment: None,
            tty: None,
            program_resume: false,
            closing: false,
            close_reason: None,
            progress: Instant::now(),
        }
    }

    fn send(&mut self, value: Value, epoch: Option<u64>) -> bool {
        let Ok(wire) = wire::encode(&value) else {
            self.closing = true;
            self.close_reason.get_or_insert("could not encode a frame");
            return false;
        };
        if self.closing || self.queued + wire.len() > OUTPUT_LIMIT {
            if !self.closing {
                self.closing = true;
                self.close_reason.get_or_insert("client stopped reading output");
            }
            return false;
        }
        if self.out.is_empty() {
            self.progress = Instant::now();
        }
        self.queued += wire.len();
        self.out.push_back(Packet { wire, sent: 0, epoch });
        true
    }

    /// A writer that is behind but still reading: stop reading its host so output waits upstream, the way a
    /// PTY blocks its writer. One stalled past FRAME_TIMEOUT is no longer waited for and overflows as before.
    fn backlogged(&self) -> bool {
        self.queued > OUTPUT_LIMIT / 2 && self.progress.elapsed() < FRAME_TIMEOUT
    }

    fn flush(&mut self) -> io::Result<()> {
        let mut budget = IO_CHUNK * 4;
        while let Some(packet) = self.out.front_mut() {
            let remaining = &packet.wire[packet.sent..];
            if budget == 0 {
                break;
            }
            match self.stream.write(&remaining[..remaining.len().min(budget)]) {
                Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
                Ok(written) => {
                    self.progress = Instant::now();
                    packet.sent += written;
                    budget -= written;
                    if packet.sent == packet.wire.len() {
                        self.queued -= packet.wire.len();
                        self.out.pop_front();
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn discard_epoch(&mut self, epoch: u64) {
        self.out.retain(|packet| {
            if packet.epoch == Some(epoch) && packet.sent == 0 {
                self.queued -= packet.wire.len();
                false
            } else {
                true
            }
        });
    }
}

/// When a session naps, and how long to wait before asking again after the host defers or refuses.
#[derive(Clone, Copy, PartialEq)]
struct NapPolicy {
    /// Whether sessions nap at all; a session that is already napped still wakes.
    enabled: bool,
    /// How long a session goes without output or input before the renderer naps. Focus plays no part: in a
    /// multiplexer each pane has its own, and a napped pane must look exactly like an awake one.
    quiet: Duration,
    retry: Duration,
}

impl NapPolicy {
    /// The policy `light reload` resolved. The retry delay is no setting.
    fn with(self, nap: NapSettings) -> Self {
        Self {
            enabled: nap.enabled,
            quiet: Duration::from_millis(nap.after_idle_ms),
            retry: self.retry,
        }
    }

    /// What a lightd started by hand runs with: the defaults, each overridable by `LIGHT_NAP_ENABLED` and
    /// `LIGHT_NAP_IDLE_MS` (which `light` sets from the config files), and `LIGHT_NAP_RETRY_MS` so tests need not wait
    /// for a retry.
    fn from_env() -> Self {
        Self {
            enabled: env_flag("LIGHT_NAP_ENABLED"),
            quiet: env_ms("LIGHT_NAP_IDLE_MS", Duration::from_millis(config::NAP_AFTER_IDLE_MS)),
            retry: env_ms("LIGHT_NAP_RETRY_MS", Duration::from_secs(5)),
        }
    }
}

/// How many times a session's quiet period may double after it woke with nothing to show for it.
const MAX_STRAY_DOUBLINGS: u32 = 4;

/// The nap decision for one session: [`Activity`] says what the session has been doing, this adds the policy, the
/// wake backoff and the retry delay after a refusal. The quiet period counts what [`Activity`] counts, so a status
/// line redrawn on a timer does not hold a nap off. The backoff lives here, not in the activity, which other
/// consumers (relocation) read as it is.
struct AutoNap {
    policy: NapPolicy,
    activity: Activity,
    /// When nap itself last started over (a wake, a reloaded policy): the quiet period counts from here too. Kept
    /// apart from `activity`, which holds only what the session did, so a wake never makes the session look active.
    rearmed_at: Instant,
    /// Wakes in a row that the host reported as a render request with no agent work or dialog behind it, and no
    /// typing since: each one doubles the quiet period, so an extension that redraws on a timer settles to
    /// a nap every few minutes at most, not one a minute.
    strays: u32,
    /// Not before this, after the host deferred or refused a nap.
    retry_at: Option<Instant>,
    /// The session moved to a host that has not spoken yet: what it draws as it opens is not news.
    awaiting_host: bool,
}

impl AutoNap {
    fn new(policy: NapPolicy, now: Instant) -> Self {
        Self {
            policy,
            activity: Activity::new(now),
            rearmed_at: now,
            strays: 0,
            retry_at: None,
            awaiting_host: false,
        }
    }

    /// How long the session must be quiet: the policy's period, doubled by each stray wake. Never overflows.
    fn quiet(&self) -> Duration {
        self.policy
            .quiet
            .saturating_mul(1 << self.strays.min(MAX_STRAY_DOUBLINGS))
    }

    /// When the renderer should nap, if it is to: never while napping is off or something is running.
    fn due(&self) -> Option<Instant> {
        let quiet = self.quiet();
        let due = self.policy.enabled.then(|| self.activity.due_for(quiet)).flatten()?;
        let due = due.max(self.rearmed_at.checked_add(quiet)?);
        Some(self.retry_at.map_or(due, |retry| due.max(retry)))
    }

    /// The quiet period starts over for nap, backed off by the strays. The session's own activity is not touched.
    fn reset(&mut self, now: Instant) {
        self.rearmed_at = now;
        self.retry_at = None;
    }

    /// A nap was asked for: ask again no sooner than the retry delay, whatever the host says.
    fn asked(&mut self, now: Instant) {
        self.retry_at = Some(now + self.policy.retry);
    }

    /// Takes a reloaded policy for a session that is already running, timing from now.
    fn set_policy(&mut self, policy: NapPolicy, now: Instant) {
        self.policy = policy;
        self.reset(now);
    }

    /// The user typed, or came back to the pane: whatever the host was drawing, it is wanted.
    fn typed(&mut self, now: Instant) {
        self.strays = 0;
        self.awaiting_host = false;
        self.activity.apply(now, Event::Input);
        self.reset(now);
    }

    /// Pi wrote `bytes` to the terminal. Text means the pane is not quiet. Pi redraws its working spinner every 80 ms
    /// for the whole turn, so a silent tool call still counts; the host refuses a nap while the agent is busy besides
    /// (an extension's static working indicator stops that redraw). A redraw that shows nothing new does not count.
    fn output(&mut self, now: Instant, bytes: &[u8]) {
        if self.awaiting_host {
            // The new host's first draw is no activity, but a host that never speaks must still be read: bytes keep
            // the screen classifier in step, and `reported` ends the wait for a host that says nothing.
            self.activity.screen_only(bytes);
            return;
        }
        self.activity.output(now, bytes);
    }

    /// The host says what the session is doing: from now on its output is not read, and a turn, a tool or a dialog
    /// keeps it from napping however quiet the terminal.
    fn hosted(&mut self, now: Instant, update: Update) {
        self.awaiting_host = false;
        self.activity.apply(now, Event::Host(update));
    }

    /// A report from the host. One with its state is taken as the latest news; one without, when it was asked for
    /// after a gap, means the host says nothing of the sort, and the session's output is read again.
    fn reported(&mut self, now: Instant, update: Option<Update>, starting: bool) {
        // An answer from the new host: it feeds the session (and said so in `update`), or it is up and does not. One
        // from a host still opening (relocation polls it) says nothing yet.
        if update.is_some() || !starting {
            self.awaiting_host = false;
        }
        if update.is_some() || self.activity.needs_resync() {
            self.activity.apply(now, Event::Synced(update));
        }
    }

    /// Whether to ask the host for its state: an update was missed or came late.
    fn needs_resync(&self) -> bool {
        self.activity.needs_resync()
    }

    /// The host was replaced; the new one may not say what the session does.
    fn restarted(&mut self, now: Instant) {
        self.activity.apply(now, Event::Restarted);
        self.rearmed_at = now;
        self.retry_at = None;
    }

    /// The session moved to another host: its last activity and error stand until the new host speaks, and what the
    /// new host draws as it opens is ignored until then.
    fn moved(&mut self, now: Instant) {
        self.activity.apply(now, Event::Moved);
        self.awaiting_host = true;
        self.rearmed_at = now;
        self.retry_at = None;
    }

    /// A napped host woke itself because Pi asked to draw; `stray` when nothing but a bare render request was behind it.
    fn woke(&mut self, stray: bool, now: Instant) {
        self.strays = if stray { self.strays + 1 } else { 0 };
        self.reset(now);
    }
}

#[cfg(test)]
mod auto_nap_tests {
    use super::{AutoNap, MAX_STRAY_DOUBLINGS, NapPolicy};
    use crate::idle::{State, Update};
    use std::time::{Duration, Instant};

    const POLICY: NapPolicy = NapPolicy {
        enabled: true,
        quiet: Duration::from_secs(60),
        retry: Duration::from_secs(5),
    };

    #[test]
    fn a_moved_session_keeps_waiting_through_replies_from_a_host_that_is_still_starting() {
        let start = Instant::now();
        let second = |n| start + Duration::from_secs(n);
        let mut auto = AutoNap::new(POLICY, second(0));
        auto.moved(second(10));
        let quiet = auto.activity.quiet_for(second(30));
        auto.reported(second(11), None, true);
        auto.output(second(12), b"opening the session\r\n");
        assert_eq!(auto.activity.quiet_for(second(30)), quiet);
    }

    #[test]
    fn a_moved_session_ignores_the_new_hosts_first_draw_and_keeps_its_error_until_it_speaks() {
        let start = Instant::now();
        let second = |n| start + Duration::from_secs(n);
        let mut auto = AutoNap::new(POLICY, second(0));
        auto.hosted(second(1), update(1, false));
        auto.moved(second(10));
        let quiet_after_move = auto.activity.quiet_for(second(20));
        auto.output(second(15), b"opening the session\r\n");
        assert_eq!(
            auto.activity.quiet_for(second(20)),
            quiet_after_move,
            "the first draw is not news"
        );
        auto.hosted(second(16), update(1, false));
        auto.output(second(17), b"x");
        assert!(!auto.activity.errored());
    }

    #[test]
    fn a_session_naps_once_it_has_been_quiet_for_the_quiet_period() {
        let start = Instant::now();
        let auto = AutoNap::new(POLICY, start);
        assert_eq!(auto.due(), Some(start + POLICY.quiet));
    }

    fn update(seq: u64, turn: bool) -> Update {
        Update {
            epoch: 7,
            seq,
            state: State {
                turn,
                ..State::default()
            },
        }
    }

    #[test]
    fn a_new_host_starts_a_new_quiet_period_and_forgets_the_old_hosts_word() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let second = |n| start + Duration::from_secs(n);
        auto.hosted(second(1), update(1, true));
        assert_eq!(
            auto.due(),
            Some(second(1) + crate::idle::LEASE + POLICY.quiet),
            "the old host says a turn runs"
        );
        // Every replacement path (crash, restart, move) calls `rehost`, which calls this.
        auto.restarted(second(5));
        assert_eq!(
            auto.due(),
            Some(second(5) + POLICY.quiet),
            "no word of the old host's turn survives"
        );
    }

    #[test]
    fn a_fed_session_ignores_output_and_never_naps_mid_turn() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let second = |n| start + Duration::from_secs(n);
        auto.hosted(second(1), update(1, true));
        // Output of any kind, for far longer than the quiet period: the host says a turn runs, so no nap before the lease.
        for n in 2..=50 {
            auto.output(second(n), b"text");
        }
        assert_eq!(
            auto.due(),
            Some(second(1) + crate::idle::LEASE + POLICY.quiet),
            "only the lease can end it"
        );
        auto.hosted(second(51), update(2, false));
        assert_eq!(auto.due(), Some(second(51) + POLICY.quiet));
        // Drawing after that moves nothing.
        auto.output(second(80), b"elapsed 29s");
        assert_eq!(auto.due(), Some(second(51) + POLICY.quiet));
    }

    #[test]
    fn a_gap_asks_for_the_hosts_state_and_an_old_host_is_read_by_its_output() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let second = |n| start + Duration::from_secs(n);
        auto.hosted(second(1), update(1, false));
        assert!(!auto.needs_resync());
        auto.hosted(second(2), update(3, false));
        assert!(auto.needs_resync(), "update 2 was lost");
        // The host answers the status with nothing: it never fed, so its output is read again.
        auto.reported(second(3), None, false);
        assert!(!auto.needs_resync());
        auto.output(second(10), b"text");
        assert_eq!(auto.due(), Some(second(10) + POLICY.quiet));
    }

    #[test]
    fn a_huge_quiet_period_does_not_overflow_and_an_error_resets_the_quiet_period() {
        let start = Instant::now();
        let huge = NapPolicy {
            quiet: Duration::MAX,
            ..POLICY
        };
        let mut auto = AutoNap::new(huge, start);
        for _ in 0..=MAX_STRAY_DOUBLINGS + 2 {
            auto.woke(true, start);
        }
        assert_eq!(auto.due(), None, "never");
        let mut auto = AutoNap::new(POLICY, start);
        let second = |n| start + Duration::from_secs(n);
        auto.hosted(second(1), update(1, false));
        let error = Update {
            epoch: 7,
            seq: 2,
            state: State {
                errors: 1,
                ..State::default()
            },
        };
        auto.hosted(second(40), error);
        assert_eq!(auto.due(), Some(second(40) + POLICY.quiet), "an error is activity");
    }

    #[test]
    fn naps_wakes_and_reloads_do_not_move_the_sessions_activity() {
        let start = Instant::now();
        let second = |n| start + Duration::from_secs(n);
        let mut auto = AutoNap::new(POLICY, start);
        // A changing-text ticker: the session naps, wakes at once on the new text, and so on, for hours.
        for n in 1..=200u64 {
            let now = second(n * 100);
            auto.woke(true, now);
            auto.set_policy(POLICY, now);
            assert!(auto.due().unwrap() >= now + POLICY.quiet, "a wake rearms the nap");
        }
        let end = second(20_000);
        assert_eq!(
            auto.activity.quiet_for(end),
            Some(Duration::from_secs(20_000)),
            "quiet_for keeps growing for the other consumers"
        );
        auto.typed(end);
        assert!(auto.activity.quiet_for(end + Duration::from_secs(1)) < Some(Duration::from_secs(2)));
    }

    #[test]
    fn a_busy_pane_never_naps() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        // A turn that streams for ten minutes: output every second, never quiet for a minute.
        for second in 1..=600 {
            let now = start + Duration::from_secs(second);
            auto.output(now, b"text");
            assert_eq!(auto.due(), Some(now + POLICY.quiet));
            assert!(
                auto.due().is_some_and(|due| now < due),
                "due after {second} s of output"
            );
        }
    }

    #[test]
    fn typing_is_activity() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let later = start + Duration::from_secs(40);
        auto.typed(later);
        assert_eq!(auto.due(), Some(later + POLICY.quiet));
    }

    #[test]
    fn a_disabled_policy_never_sets_a_due_time() {
        let start = Instant::now();
        let off = NapPolicy {
            enabled: false,
            ..POLICY
        };
        let mut auto = AutoNap::new(off, start);
        assert_eq!(auto.due(), None);
        auto.output(start, b"text");
        auto.typed(start);
        auto.woke(true, start);
        assert_eq!(auto.due(), None);
    }

    #[test]
    fn a_reloaded_policy_rearms_a_running_session() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let later = start + Duration::from_secs(1);
        let quick = NapPolicy {
            quiet: Duration::from_millis(300),
            ..POLICY
        };
        auto.set_policy(quick, later);
        assert_eq!(auto.due(), Some(later + quick.quiet));
        let off = NapPolicy {
            enabled: false,
            ..quick
        };
        auto.set_policy(off, later);
        assert_eq!(auto.due(), None, "disabling clears the pending nap");
        auto.set_policy(quick, later);
        assert_eq!(auto.due(), Some(later + quick.quiet), "enabling re-arms from now");
        auto.set_policy(POLICY, later);
        assert_eq!(
            auto.due(),
            Some(later + POLICY.quiet),
            "a longer quiet period applies at once"
        );
    }

    #[test]
    fn a_wake_with_nothing_behind_it_backs_the_quiet_period_off_until_the_user_types() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let mut now = start;
        // An extension that asks for a render once per quiet period: each wake waits twice as long as the last.
        let mut expected = POLICY.quiet;
        for strays in 1..=MAX_STRAY_DOUBLINGS + 3 {
            now += expected;
            auto.woke(true, now);
            expected = POLICY.quiet * (1 << strays.min(MAX_STRAY_DOUBLINGS));
            assert_eq!(auto.due(), Some(now + expected), "after {strays} stray wakes");
        }
        assert_eq!(expected, POLICY.quiet * 16, "the backoff stops doubling");
        // The wake's own redraw reaches the pane as output, which is not typing.
        auto.output(now, b"text");
        assert_eq!(auto.due(), Some(now + expected));
        auto.typed(now);
        assert_eq!(auto.due(), Some(now + POLICY.quiet), "typing ends the backoff");
    }

    #[test]
    fn a_status_line_redrawn_every_second_does_not_keep_a_session_awake() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        for second in 1..=600 {
            auto.output(
                start + Duration::from_secs(second),
                b"\x1b[?2026h\x1b[26;1H\x1b[?25l\x1b[?2026l",
            );
        }
        assert_eq!(auto.due(), Some(start + POLICY.quiet));
    }

    #[test]
    fn a_nap_that_was_asked_for_waits_for_the_retry_delay_and_activity_ends_the_wait() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        let due = start + POLICY.quiet;
        auto.asked(due);
        assert_eq!(auto.due(), Some(due + POLICY.retry));
        auto.typed(due + Duration::from_secs(1));
        assert_eq!(auto.due(), Some(due + Duration::from_secs(1) + POLICY.quiet));
    }

    #[test]
    fn a_wake_the_agent_or_a_dialog_asked_for_is_not_stray() {
        let start = Instant::now();
        let mut auto = AutoNap::new(POLICY, start);
        auto.woke(true, start);
        auto.woke(true, start);
        assert_eq!(auto.due(), Some(start + POLICY.quiet * 4));
        auto.woke(false, start);
        assert_eq!(auto.due(), Some(start + POLICY.quiet), "real work resets the backoff");
    }
}

enum Action {
    Control,
    Nap,
    Quit,
    /// Asks the host whether the session is at an idle point and, if so, quits it there (relocation).
    Probe,
    /// Asks a reopened host whether Pi has the session open yet (relocation).
    Open,
}

/// A claim waiting on the lightds beside this one to say which of their sessions has its file.
struct Asking {
    slot: SessionId,
    claim: Claim,
    answer: Receiver<Option<(u64, String)>>,
}

/// A claim of a file whose session is quitting, which waits until it has ended, at most until `until`.
struct Waiting {
    slot: SessionId,
    claim: Claim,
    until: Instant,
}

struct Work {
    client: Option<ClientId>,
    action: Action,
    op: &'static str,
    result: Receiver<io::Result<Report>>,
}

struct Quit {
    client: Option<ClientId>,
    deadline: Instant,
    requested: bool,
    forced: bool,
    /// A forced quit's request to cut off the session's stall in its shared shard (Shard::cut).
    cut: Option<Receiver<io::Result<Value>>>,
    /// When to ask for the next cut-off, none once one is made or cannot be; and until when to keep asking.
    cut_at: Option<Instant>,
    cut_until: Option<Instant>,
    /// Whether a cut-off of the session's stall was asked for.
    cut_off: bool,
}

/// Where a session's Pi runs: its own host process on a PTY, or a worker in a shard. A session waits
/// in Starting, keeping its input, until its shard listens and then until the shard answers its spawn.
enum Term {
    Pty {
        pty: Pty,
        control: PathBuf,
        /// What the host reports on its `events` stream.
        events: host::Events,
    },
    Shard {
        shard: ShardId,
        pid: u32,
        remote: Remote,
    },
    Starting {
        shard: ShardId,
        pid: u32,
        argv: Vec<String>,
        /// The spawn in flight and the size it carries; dropping it kills the session in the shard.
        spawning: Option<(Receiver<io::Result<Remote>>, Size)>,
    },
}

impl Term {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        match self {
            Term::Pty { pty, .. } => pty.master.write(bytes),
            Term::Shard { remote, .. } => remote.stream.write(bytes),
            Term::Starting { .. } => Err(io::ErrorKind::WouldBlock.into()),
        }
    }
}

struct Session {
    id: String,
    /// Per-daemon, starting at 1 and never reused while lightd runs.
    number: u64,
    /// Pi's `--name` from the launch arguments.
    name: Option<String>,
    started: Instant,
    /// The model of the host this session runs on, which after `light reload` can differ from lightd's current one.
    host_model: Model,
    launch: Prepared,
    control: Control,
    term: Term,
    writer: Option<Writer>,
    input: VecDeque<u8>,
    report: Report,
    /// When `report` was last filled in from the host (or the session placed), for REPORT_POLL.
    reported: Instant,
    work: Option<Work>,
    quit: Option<Quit>,
    pty_closed: bool,
    /// The client is back from a suspend, so Pi should set the terminal up again once it is free to.
    redraw: bool,
    /// Pi wrote to the terminal while it was napped (or being napped): it may have woken itself to draw, so ask.
    woke_check: bool,
    auto_nap: AutoNap,
    /// The latest focus report meant for Pi that arrived while it was napped, delivered once it wakes.
    focus_for_pi: Option<Vec<u8>>,
    /// How the terminal resumes the session, as its host last said (`host::program_resume`); null for no way.
    program_resume: Value,
    /// The session files Pi has open, as its host claimed them: one, or two while it switches.
    files: Vec<daemons::Held>,
    /// The grant of the client that asked to hear the start, until Pi first draws; a regrant never hears of it.
    progress: Option<u64>,
    /// The move its shared host asked for, while lightd quits it there to reopen it (relocate).
    moving: Option<Move>,
    /// Why it was moved, once it runs in its own process.
    moved: Option<String>,
    /// When move-back last asked to take it back to a shared host (policy.rs): it asks again no sooner than its idle
    /// period later, so a move that fails or is withdrawn is not retried at once.
    moved_back_asked: Option<Instant>,
    /// When its shared host last moved it out. It keeps its idle time through that, so move-back counts from here too, or
    /// a session idle for long would go straight back.
    evicted_at: Option<Instant>,
    /// A reload changed the model while the session was already closing or reopening for an earlier move, or waking
    /// from hibernation: once it is up, it is asked to move again, to the model configured then (policy.rs).
    reload_again: bool,
    /// How many times in a row its host moved it out within `MOVE_BACK_STREAK` of move-back asking it back.
    moved_streak: u32,
    /// A move to another host that waits for the session's idle point, or is under way (src/relocate.rs).
    relocation: Option<crate::relocate::Relocation>,
    /// Where the session ran when its relocation began, which a failed one returns it to.
    origin: Option<relocation::Origin>,
    /// Bytes written to the host's stdin since it started, which a relocation's commit checks against what Pi has read.
    input_sent: u64,
    /// What the host last said it had read when that was less than lightd sent, and in how many answers running.
    input_lag: Option<(u64, u32)>,
    /// When the reopened host was last asked whether it is up.
    opening_asked: Option<Instant>,
    /// Why lightd ended the session, as lightd.log says; unset when the host or Pi ended it.
    cause: Option<String>,
    /// Ended for being idle, until a key reopens it (src/broker/hibernation.rs).
    hibernated: Option<hibernation::Hibernated>,
    /// Reopened from hibernation, until its new host says Pi is up.
    waking: Option<hibernation::Hibernated>,
    /// Not asked to hibernate again before this: its last hibernation was aborted.
    hibernate_after: Option<Instant>,
}

impl Session {
    /// The renderer is napped or being put to nap, so it takes no input until woken.
    fn napping(&self) -> bool {
        self.report.renderer == "napped"
            || self
                .work
                .as_ref()
                .is_some_and(|work| matches!(work.action, Action::Nap))
    }

    fn can_send_input(&self) -> bool {
        !self.pty_closed && !self.input.is_empty() && !self.napping() && !self.fenced()
    }

    fn update_auto_nap(&mut self) {
        if self.work.is_some() || self.writer.is_none() || self.starting() {
            return;
        }
        let now = Instant::now();
        let auto = &mut self.auto_nap;
        if self.report.renderer != "napped" && self.input.is_empty() && auto.due().is_some_and(|due| now >= due) {
            auto.asked(now);
            eprintln!("lightd: session {} asks its host to nap", self.number);
            let _ = self.start(None, Action::Nap, "nap");
        }
    }
    /// Asks the host for the session's state when its last report is old enough. A napped or exited session is left
    /// alone: a wake, nap or status reply refreshes the report, and a napped Pi is quiet. Only one request is in
    /// flight at a time (start refuses while work is pending).
    fn poll_report(&mut self) {
        if self.work.is_some() || self.starting() || self.quit.is_some() {
            return;
        }
        if matches!(self.report.renderer.as_str(), "napped" | "exited") {
            return;
        }
        let every = if self.report.activity == "unknown" && self.started.elapsed() < REPORT_FIRST_FOR {
            REPORT_FIRST
        } else {
            REPORT_POLL
        };
        if self.reported.elapsed() < every {
            return;
        }
        let _ = self.start(None, Action::Control, "status");
    }

    fn info(&self, op: &str) -> Value {
        let mut value = json!({"op":op,"id":self.id,"number":self.number,"name":self.name,
            "cwd":self.launch.cwd,"model":self.host_model.name(),"age":self.started.elapsed().as_secs(),
            "renderer":self.report.renderer,"activity":self.report.activity,"hostPid":self.host_pid()});
        if let Some(reason) = &self.report.reason {
            value["reason"] = json!(reason);
        }
        if let Some(blocked) = &self.report.blocked {
            value["blocked"] = blocked.clone();
        }
        if let Some(moved) = &self.moved {
            value["moved"] = json!(moved);
        }
        if let Some(file) = self.file() {
            value["sessionFile"] = json!(file);
            value["piSessionId"] = json!(self.pi_session_id());
        }
        value
    }

    /// The session file Pi has open: while it switches, the one it is switching to.
    fn file(&self) -> Option<&Path> {
        self.files.last().map(|held| held.file.as_path())
    }

    fn pi_session_id(&self) -> Option<String> {
        self.file().and_then(daemons::pi_session_id)
    }

    fn start(&mut self, client: Option<ClientId>, action: Action, op: &'static str) -> io::Result<()> {
        self.start_with(client, action, op, json!({}))
    }

    /// `start`, with more in the request than its op.
    fn start_with(
        &mut self,
        client: Option<ClientId>,
        action: Action,
        op: &'static str,
        extra: Value,
    ) -> io::Result<()> {
        if self.work.is_some() || self.starting() {
            return Err(io::Error::other(wire::BUSY));
        }
        self.work = Some(Work {
            client,
            action,
            op,
            result: self.control.request_with(op, extra)?,
        });
        Ok(())
    }

    fn starting(&self) -> bool {
        matches!(self.term, Term::Starting { .. })
    }

    /// Quit the session through Pi, as `/quit` does, unless it is already closing; `why` is what
    /// lightd.log says ended it.
    fn end(&mut self, why: &str) {
        self.cause.get_or_insert_with(|| why.to_owned());
        self.quit.get_or_insert(Quit {
            client: None,
            deadline: Instant::now() + QUIT_TIMEOUT,
            requested: false,
            forced: false,
            cut: None,
            cut_at: None,
            cut_until: None,
            cut_off: false,
        });
    }

    /// Notes why the session is ending, if lightd has no reason yet.
    fn note_end(&mut self, why: impl Into<String>) {
        self.cause.get_or_insert_with(|| why.into());
    }

    /// How lightd.log names the session: its number, Light ID, Pi session ID and directory.
    fn label(&self) -> String {
        let mut parts = vec![self.id.clone()];
        if let Some(pi) = self.pi_session_id() {
            parts.push(format!("pi {pi}"));
        }
        parts.push(self.launch.cwd.display().to_string());
        format!("session {} ({})", self.number, parts.join(", "))
    }

    /// The reason the host gave for its exit, if it gave one.
    fn host_reason(&mut self) -> Option<String> {
        match &mut self.term {
            Term::Pty { events, .. } => {
                let mut last = None;
                while let Ok(reason) = events.ends.try_recv() {
                    last = Some(reason);
                }
                // The host wrote its reason just before exiting; wait briefly for the events thread to read it.
                if last.is_none() {
                    let _ = events.done.recv_timeout(std::time::Duration::from_millis(500));
                    while let Ok(reason) = events.ends.try_recv() {
                        last = Some(reason);
                    }
                }
                last
            }
            Term::Shard { remote, .. } => remote.reason.take(),
            Term::Starting { .. } => None,
        }
    }

    /// The host's pid, for `light ls` and grants; none while hibernated.
    fn host_pid(&self) -> Option<u32> {
        (!self.hibernated()).then(|| self.pid())
    }

    fn pid(&self) -> u32 {
        match &self.term {
            Term::Pty { pty, .. } => pty.pid(),
            Term::Shard { pid, .. } | Term::Starting { pid, .. } => *pid,
        }
    }

    fn fd(&self) -> RawFd {
        match &self.term {
            Term::Pty { pty, .. } => pty.master.as_raw_fd(),
            Term::Shard { remote, .. } => remote.stream.as_raw_fd(),
            // poll(2) skips negative descriptors.
            Term::Starting { .. } => -1,
        }
    }

    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match &mut self.term {
            Term::Pty { pty, .. } => pty.master.read(buffer),
            Term::Shard { remote, .. } => remote.stream.read(buffer),
            Term::Starting { .. } => Err(io::ErrorKind::WouldBlock.into()),
        }
    }

    fn resize(&mut self, size: Size) -> io::Result<()> {
        self.launch.size = size;
        if self.hibernated() {
            return Ok(());
        }
        match &self.term {
            Term::Pty { pty, .. } => pty.resize(size),
            Term::Shard { .. } => {
                self.control
                    .notify(json!({"op":"resize","columns":size.cols,"rows":size.rows}));
                Ok(())
            }
            // The spawn carries the size.
            Term::Starting { .. } => Ok(()),
        }
    }

    fn exit_code(&mut self) -> io::Result<Option<i32>> {
        match &mut self.term {
            Term::Pty { pty, .. } => pty.exit_code(),
            // The host ends the terminal connection at exit; finish only once its last bytes are read.
            Term::Shard { remote, .. } => Ok(remote.exit_code().filter(|_| self.pty_closed)),
            Term::Starting { .. } => Ok(None),
        }
    }

    fn force(&mut self) {
        match &mut self.term {
            Term::Pty { pty, .. } => pty.force(),
            Term::Shard { .. } => self.control.notify(json!({"op":"kill"})),
            Term::Starting { .. } => {}
        }
    }

    fn claims(&mut self) -> Vec<Claim> {
        match &mut self.term {
            Term::Pty { events, .. } => events.claims.try_iter().collect(),
            Term::Shard { remote, .. } => remote.claims(),
            Term::Starting { .. } => Vec::new(),
        }
    }

    /// What the host has said the session is doing since last asked.
    fn activity(&mut self) -> Vec<Update> {
        match &mut self.term {
            Term::Pty { events, .. } => events.activity.try_iter().collect(),
            Term::Shard { remote, .. } => remote.activity(),
            Term::Starting { .. } => Vec::new(),
        }
    }

    /// How the terminal resumes the session, if the host has said anew since last asked.
    fn program_resume(&mut self) -> Option<Value> {
        match &mut self.term {
            Term::Pty { events, .. } => events.resumes.try_iter().last(),
            Term::Shard { remote, .. } => remote.program_resume(),
            Term::Starting { .. } => None,
        }
    }

    /// Passes on how the terminal resumes the session, if the host has said anew.
    fn forward_program_resume(&mut self, clients: &mut BTreeMap<ClientId, Client>) {
        if let Some(command) = self.program_resume() {
            self.program_resume = command;
            self.tell_program_resume(clients);
        }
    }

    fn tell_program_resume(&self, clients: &mut BTreeMap<ClientId, Client>) {
        if let Some(Writer { client, epoch }) = self.writer
            && let Some(client) = clients.get_mut(&client)
            && client.program_resume
        {
            let frame = json!({"op":"programResume","epoch":epoch,"command":self.program_resume});
            client.send(frame, Some(epoch));
        }
    }

    fn shard(&self) -> Option<ShardId> {
        if self.hibernated() {
            return None;
        }
        match self.term {
            Term::Shard { shard, .. } | Term::Starting { shard, .. } => Some(shard),
            Term::Pty { .. } => None,
        }
    }
}

struct Broker {
    /// Relocations that ended since a policy last asked (`drain_outcomes`).
    settled: crate::relocate::Outcomes,
    // Drop sessions before removing their runtime directory and releasing the socket lock.
    sessions: BTreeMap<SessionId, Session>,
    shards: BTreeMap<ShardId, Shard>,
    clients: BTreeMap<ClientId, Client>,
    host: Host,
    runtime: private::Workspace,
    socket: private::Socket,
    serial: u64,
    /// The numbers this lightd gave its sessions, from the counter it shares with other releases' lightds.
    numbers: BTreeSet<u64>,
    /// Claims of session files another lightd holds, waiting to hear which of its sessions has the file.
    asking: Vec<Asking>,
    waiting: Vec<Waiting>,
    stopping: bool,
    // Set by the first create, so a hand-started lightd waits for its first session.
    used: bool,
    idle_since: Option<Instant>,
    /// Until when accept() leaves the listener alone after failing even with a reserved descriptor.
    accept_pause: Option<Instant>,
    /// Whether the log already says lightd is out of descriptors, until a client is accepted again.
    exhausted: bool,
    fail_when: Option<PathBuf>,
    nap: NapPolicy,
    /// How long a session moved to its own process stays idle before it moves back to a shared host (policy.rs).
    move_back_idle: Duration,
    /// How long a session is idle before it hibernates (src/broker/policy.rs).
    hibernate: crate::hibernate::Thresholds,
    /// Whether sessions hibernate at all (`hibernate.enabled`); a session that already has stays so until a key.
    hibernate_enabled: bool,
    /// lightd's log when it is lightd's stderr (a daemon `light` started), for capping its size (cap_log).
    log: Option<PathBuf>,
    log_check: Instant,
    log_limit: u64,
    log_every: Duration,
}

impl Drop for Broker {
    /// However lightd ends (an error or a panic, as well as a stop), hosts still running sessions end them
    /// through Pi before any is killed: Pi's `!` commands have process groups of their own.
    fn drop(&mut self) {
        for session in self.sessions.values() {
            eprintln!("lightd: {} ended: lightd exited", session.label());
        }
        let busy: Vec<ShardId> = self
            .shards
            .keys()
            .copied()
            .filter(|&shard| self.load(shard) > 0)
            .collect();
        let mut busy: Vec<Shard> = busy.iter().filter_map(|shard| self.shards.remove(shard)).collect();
        for shard in &mut busy {
            shard.hang_up();
        }
        let mut ptys: Vec<&mut Pty> = self
            .sessions
            .values_mut()
            .filter_map(|session| match &mut session.term {
                Term::Pty { pty, .. } => Some(pty),
                _ => None,
            })
            .collect();
        for pty in &mut ptys {
            pty.hang_up();
        }
        let deadline = Instant::now() + shard::SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline
            && (busy.iter_mut().any(|shard| shard.exited().is_none())
                || ptys.iter_mut().any(|pty| matches!(pty.exit_code(), Ok(None))))
        {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

extern "C" fn stop(_: libc::c_int) {
    STOP_REQUESTS.fetch_add(1, Ordering::Relaxed);
}

pub fn run() -> io::Result<()> {
    for signal in [libc::SIGINT, libc::SIGTERM, libc::SIGHUP] {
        if unsafe { libc::signal(signal, stop as *const () as libc::sighandler_t) } == libc::SIG_ERR {
            return Err(io::Error::last_os_error());
        }
    }
    let path = crate::socket_path()?;
    // Configuration errors come before the socket appears, so a `light` starting lightd sees it exit.
    let host = Host::resolve()?;
    let socket = private::Socket::bind(&path)?;
    let log = daemons::log(&path);
    let log = restart_log(&log).then_some(log);
    daemons::renumber(&socket.path)?;
    if let Err(error) = raise_open_files() {
        eprintln!("lightd: could not raise the open file limit: {error}");
    }
    reserve::fill();
    let runtime = private::Workspace::create(socket.parent())?;
    let mut broker = Broker {
        sessions: BTreeMap::new(),
        shards: BTreeMap::new(),
        settled: crate::relocate::Outcomes::default(),
        clients: BTreeMap::new(),
        host,
        runtime,
        socket,
        serial: 0,
        numbers: BTreeSet::new(),
        asking: Vec::new(),
        waiting: Vec::new(),
        stopping: false,
        used: false,
        idle_since: None,
        accept_pause: None,
        exhausted: false,
        // Test-only: a lightd that fails on request, to cover how it ends when the event loop returns an error.
        fail_when: std::env::var_os("LIGHT_TEST_FAIL_WHEN_EXISTS").map(PathBuf::from),
        nap: NapPolicy::from_env(),
        move_back_idle: env_number("LIGHT_TEST_MOVE_BACK_IDLE_MS")
            .map_or(policy::MOVE_BACK_IDLE, Duration::from_millis),
        hibernate: hibernate_thresholds(),
        hibernate_enabled: env_flag("LIGHT_HIBERNATE_ENABLED"),
        log,
        log_check: Instant::now(),
        // Test-only overrides, so a test need not write megabytes or wait half a minute.
        log_limit: env_number("LIGHT_TEST_LOG_LIMIT").unwrap_or(LOG_LIMIT),
        log_every: env_number("LIGHT_TEST_LOG_CHECK_MS").map_or(LOG_CHECK, Duration::from_millis),
    };
    if broker.host.model == Model::Shared {
        let _ = broker.start_spare();
    }
    broker.event_loop()
}

/// A `LIGHT_TEST_*` number, for tests to shorten a wait or a size.
fn env_number(name: &str) -> Option<u64> {
    std::env::var(name).ok()?.parse().ok()
}

/// Raises the soft open-file limit toward `OPEN_FILES`, as far as the hard limit allows.
fn raise_open_files() -> io::Result<()> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut limit) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let wanted = OPEN_FILES.min(limit.rlim_max);
    if limit.rlim_cur < wanted {
        limit.rlim_cur = wanted;
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &limit) } != 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// Empties the log `light` sends lightd's stderr to, once this lightd owns the socket: every starter
/// appends, so one that loses a race to start cannot wipe the winner's lines. Returns whether stderr is that
/// log opened to append, as `light` opens it for a daemon it starts, so cap_log may cut it. A hand-started lightd
/// does not have it, and one started with `2> log` writes at its own offset, which a cut would leave past the end.
fn restart_log(log: &Path) -> bool {
    if !fs::metadata(log).is_ok_and(|log| stderr_is(&log)) {
        return false;
    }
    let appends = unsafe { libc::fcntl(libc::STDERR_FILENO, libc::F_GETFL) };
    let _ = io::stderr()
        .as_fd()
        .try_clone_to_owned()
        .map(|fd| fs::File::from(fd).set_len(0));
    appends != -1 && appends & libc::O_APPEND != 0
}

/// Whether lightd's stderr is the file `log` describes.
fn stderr_is(log: &fs::Metadata) -> bool {
    let Ok(stderr) = io::stderr().as_fd().try_clone_to_owned().map(fs::File::from) else {
        return false;
    };
    stderr
        .metadata()
        .is_ok_and(|ours| (ours.dev(), ours.ino()) == (log.dev(), log.ino()))
}

/// Drops the oldest half of lightd's log once it is over `limit`, keeping whole lines. Shards and hosts inherit
/// the log as their stderr, so it is cut in place: their appends go on at the new end.
fn cap_log(log: &Path, limit: u64) {
    // Opened apart from stderr, whose appends would ignore the seeks a cut makes; and only while it is stderr, so a
    // log replaced under lightd is not cut for it.
    let Ok(mut file) = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(log)
    else {
        return;
    };
    if !file.metadata().is_ok_and(|log| stderr_is(&log)) {
        return;
    }
    if trim_log(&mut file, limit) {
        eprintln!("lightd: log was over {limit} bytes; dropped its oldest lines");
    }
}

/// Cuts `file` to its newest whole lines, about half of `limit` bytes, when it is longer than `limit`. Returns
/// whether it cut anything.
fn trim_log(file: &mut fs::File, limit: u64) -> bool {
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if metadata.len() <= limit {
        return false;
    }
    let keep = (limit / 2) as usize;
    let mut tail = vec![0u8; keep];
    if file.seek(SeekFrom::End(-(keep as i64))).is_err() || file.read_exact(&mut tail).is_err() {
        return false;
    }
    // Begin at a line boundary, so the kept log starts with a whole line.
    let start = tail.iter().position(|&byte| byte == b'\n').map_or(0, |at| at + 1);
    let kept = &tail[start..];
    if file.seek(SeekFrom::Start(0)).is_err() || file.write_all(kept).is_err() {
        return false;
    }
    // Lines shards and hosts appended during the cut are past the old end; they are moved down too. Only what lands
    // between reading them and the cut is lost.
    let mut late = Vec::new();
    if file.seek(SeekFrom::Start(metadata.len())).is_err() || file.read_to_end(&mut late).is_err() {
        late.clear();
    }
    file.seek(SeekFrom::Start(kept.len() as u64)).is_ok()
        && file.write_all(&late).is_ok()
        && file.set_len((kept.len() + late.len()) as u64).is_ok()
}

#[derive(Clone, Copy)]
enum Source {
    Listener,
    Client(ClientId),
    Pty(SessionId),
}

impl Broker {
    fn next_id(&mut self) -> u64 {
        self.serial = self.serial.checked_add(1).expect("light id space exhausted");
        self.serial
    }

    fn event_loop(&mut self) -> io::Result<()> {
        loop {
            if self.log_check.elapsed() >= self.log_every {
                self.log_check = Instant::now();
                if let Some(log) = &self.log {
                    cap_log(log, self.log_limit);
                }
            }
            let stops = STOP_REQUESTS.load(Ordering::Relaxed);
            if stops != 0 && !self.stopping {
                self.stopping = true;
                for session in self.sessions.values_mut() {
                    session.end("lightd stopping");
                }
            }
            reserve::fill();
            if self.fail_when.as_ref().is_some_and(|path| path.exists()) {
                return Err(io::Error::other("failure requested by LIGHT_TEST_FAIL_WHEN_EXISTS"));
            }
            if self.stopping && self.sessions.is_empty() {
                for client in self.clients.values_mut() {
                    let _ = client.flush();
                }
                return Ok(());
            }
            if self.idle()? {
                return Ok(());
            }
            let mut poll = Vec::new();
            let mut sources = Vec::new();
            let mut watch = |source, fd, events| {
                poll.push(libc::pollfd { fd, events, revents: 0 });
                sources.push(source);
            };
            // A stopping lightd still answers, so the lightds beside it learn who has the session files it holds.
            if !self.accept_paused() {
                watch(Source::Listener, self.socket.listener.as_raw_fd(), libc::POLLIN);
            }
            for (&id, client) in &self.clients {
                let mut events = libc::POLLIN;
                if !client.out.is_empty() {
                    events |= libc::POLLOUT;
                }
                watch(Source::Client(id), client.stream.as_raw_fd(), events);
            }
            for (&id, session) in &self.sessions {
                if session.pty_closed {
                    continue;
                }
                let backlogged = session
                    .writer
                    .and_then(|writer| self.clients.get(&writer.client))
                    .is_some_and(Client::backlogged);
                let mut events = if backlogged { 0 } else { libc::POLLIN };
                // Input typed into a napped host waits for the wake it triggered.
                if session.can_send_input() {
                    events |= libc::POLLOUT;
                }
                watch(Source::Pty(id), session.fd(), events);
            }
            let n = unsafe { libc::poll(poll.as_mut_ptr(), poll.len() as libc::nfds_t, 20) };
            if n < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            // Before the output read below, which ends the start these report.
            self.forward_progress();
            for (source, fd) in sources.into_iter().zip(poll) {
                if fd.revents == 0 {
                    continue;
                }
                match source {
                    Source::Listener => self.accept()?,
                    Source::Client(id) => {
                        if fd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
                            self.read_client(id);
                        }
                        if fd.revents & libc::POLLOUT != 0
                            && let Some(client) = self.clients.get_mut(&id)
                            && !client.closing
                            && client.flush().is_err()
                        {
                            client.closing = true;
                        }
                    }
                    Source::Pty(id) => self.pty_event(id, fd.revents),
                }
            }
            self.reap_clients();
            self.supervise(stops > 1);
        }
    }

    /// Whether the broker has sat unused for `IDLE_EXIT`; exiting also stops the spare shard.
    fn idle(&mut self) -> io::Result<bool> {
        if !self.used || !self.sessions.is_empty() || !self.clients.is_empty() {
            self.idle_since = None;
            return Ok(false);
        }
        let since = *self.idle_since.get_or_insert_with(Instant::now);
        if since.elapsed() < IDLE_EXIT {
            return Ok(false);
        }
        // A client that connected just now keeps the broker alive.
        self.accept()?;
        Ok(self.clients.is_empty())
    }

    fn accept_paused(&mut self) -> bool {
        if self.accept_pause.is_some_and(|until| until <= Instant::now()) {
            self.accept_pause = None;
        }
        self.accept_pause.is_some()
    }

    /// Takes waiting clients, with a descriptor freed from the reserve for each so that accepting works when lightd
    /// is out of them (BSD and macOS drop the waiting client when accept() itself fails). A client that leaves too
    /// few in the reserve is told why it is refused; otherwise it is served, so a kill can still be asked for.
    fn accept(&mut self) -> io::Result<()> {
        if self.accept_paused() {
            return Ok(());
        }
        for _ in 0..16 {
            let accepted = reserve::lend(|| self.socket.listener.accept());
            match accepted {
                Ok((stream, _)) if reserve::low() => self.refuse(stream),
                Ok((stream, _)) => {
                    self.exhausted = false;
                    if private::own_peer(&stream) && stream.set_nonblocking(true).is_ok() {
                        let id = self.next_id();
                        self.clients.insert(id, Client::new(stream));
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                // Not even the reserve helped (the machine's table is full, or lightd's other threads took it).
                // The client stays waiting and the listener readable: leave it alone for a while, not spin.
                Err(error) if reserve::out_of_descriptors(&error) => {
                    self.log_exhausted();
                    self.accept_pause = Some(Instant::now() + ACCEPT_PAUSE);
                    break;
                }
                Err(error)
                    if error.kind() == io::ErrorKind::Interrupted
                        || error.kind() == io::ErrorKind::ConnectionAborted =>
                {
                    continue;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    fn log_exhausted(&mut self) {
        if !std::mem::replace(&mut self.exhausted, true) {
            eprintln!("lightd: out of file descriptors; refusing new clients until some close");
        }
    }

    /// Tells a client lightd has no descriptor for it, then closes it.
    fn refuse(&mut self, stream: UnixStream) {
        self.log_exhausted();
        if private::own_peer(&stream)
            && let Ok(wire) = wire::encode(&json!({"op":"error","message":OUT_OF_DESCRIPTORS}))
        {
            // Small enough for the empty socket buffer of a client that has said nothing yet.
            let _ = stream.set_nonblocking(true).and_then(|()| (&stream).write_all(&wire));
            // Closing with the client's hello unread would reset the connection and lose the error.
            let _ = (&stream).read(&mut [0; 256]);
        }
        drop(stream);
        reserve::fill();
    }

    fn read_client(&mut self, id: ClientId) {
        let mut buffer = [0; IO_CHUNK];
        let client = self.clients.get_mut(&id).unwrap();
        if client.closing {
            return;
        }
        let count = match client.stream.read(&mut buffer) {
            Ok(0) => {
                client.closing = true;
                return;
            }
            Ok(count) => count,
            Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => return,
            Err(_) => {
                client.closing = true;
                return;
            }
        };
        let mut bytes = &buffer[..count];
        while !bytes.is_empty() {
            let client = self.clients.get_mut(&id).unwrap();
            if client.closing {
                return;
            }
            match client.decoder.read(&mut bytes) {
                Ok(Some(frame)) => {
                    client.deadline = None;
                    self.handle(id, frame);
                }
                Ok(None) => {
                    if client.decoder.partial() {
                        client.deadline.get_or_insert(Instant::now() + FRAME_TIMEOUT);
                    }
                }
                Err(_) => {
                    client.send(json!({"op":"error","message":"invalid light frame"}), None);
                    let _ = client.flush();
                    client.closing = true;
                    client.close_reason = Some("client sent an invalid frame");
                    return;
                }
            }
        }
    }

    fn reap_clients(&mut self) {
        let now = Instant::now();
        let dead: Vec<_> = self
            .clients
            .iter()
            .filter_map(|(&id, c)| (c.closing || c.deadline.is_some_and(|deadline| deadline <= now)).then_some(id))
            .collect();
        for id in dead {
            let client = self.clients.remove(&id).unwrap();
            // A session lives as long as its terminal: losing the client ends it.
            if let Some((slot, _)) = client.attachment {
                let why = client.close_reason.unwrap_or("client disconnected");
                self.release(slot);
                if let Some(session) = self.sessions.get_mut(&slot) {
                    session.end(why);
                }
            }
        }
    }

    fn error(&mut self, id: ClientId, message: impl AsRef<str>) {
        self.send(id, json!({"op":"error","message":message.as_ref()}));
    }

    fn send(&mut self, id: ClientId, frame: Value) -> bool {
        self.clients.get_mut(&id).is_some_and(|client| client.send(frame, None))
    }

    fn handle(&mut self, client: ClientId, frame: Value) {
        let op = frame["op"].as_str().unwrap();
        let model = self.host.model.name();
        let peer = self.clients.get_mut(&client).unwrap();
        if !peer.hello {
            let admin = frame["admin"] == true;
            if op == "hello" && (admin || frame["version"].as_u64() == Some(wire::VERSION)) {
                peer.hello = true;
                peer.admin = admin;
                let hello = json!({
                    "op":"hello", "version":wire::VERSION, "model":model,
                    "sessionsPerHost":self.host.per_shard, "release":crate::release()
                });
                peer.send(hello, None);
            } else {
                peer.send(json!({"op":"error","message":wire::HELLO_REFUSED}), None);
                let _ = peer.flush();
                peer.closing = true;
            }
            return;
        }
        if peer.admin && !daemons::ADMIN_OPS.contains(&op) {
            let message = format!("{op} is not an admin op");
            self.error(client, message);
            return;
        }
        let result = match op {
            "create" if !self.stopping => {
                self.used = true;
                self.create(client, frame)
            }
            "create" => Err(wire::STOPPING.into()),
            "input" | "resize" | "redraw" | "terminal-focus" => self.terminal(client, op, &frame),
            "list" => {
                let sessions: Vec<_> = self
                    .sessions
                    .values()
                    .map(|s| {
                        let mut entry = s.info("status");
                        entry.as_object_mut().unwrap().remove("op");
                        entry
                    })
                    .collect();
                self.send(client, json!({"op":"list","sessions":sessions}));
                Ok(())
            }
            "status" => self.control(client, &frame, "status"),
            "kill" => self.kill(client, &frame),
            "take" => self.take_over(client, &frame),
            "reload" if !self.stopping => self.reload(client, &frame),
            "reload" => Err("broker is shutting down".into()),
            "owner" => {
                let file = frame["file"].as_str().map(Path::new);
                let owner = file.and_then(|file| self.holder(file, None));
                let owner = owner.map(|(number, id)| json!({"number":number,"id":id}));
                self.send(client, json!({"op":"owner","owner":owner}));
                Ok(())
            }
            _ => Err("unknown light operation".into()),
        };
        if let Err(reason) = result {
            self.error(client, reason);
        }
    }

    fn available(&self, client: ClientId) -> Result<(), String> {
        let client = &self.clients[&client];
        if client.attachment.is_some() {
            Err("this connection already has a session".into())
        } else if client.queued > OUTPUT_LIMIT / 4 {
            Err("read queued replies before starting a session".into())
        } else {
            Ok(())
        }
    }

    fn create(&mut self, client: ClientId, frame: Value) -> Result<(), String> {
        self.available(client)?;
        let progress = frame["progress"] == true;
        let peer = self.clients.get_mut(&client).unwrap();
        peer.tty = frame["tty"].as_str().map(PathBuf::from);
        peer.program_resume = frame["programResume"] == true;
        let launch: Launch = serde_json::from_value(frame).map_err(|_| "invalid launch request")?;
        let number =
            daemons::number(self.socket.parent()).map_err(|error| format!("could not number the session: {error}"))?;
        self.numbers.insert(number);
        let slot = self.next_id();
        let id = format!("{}-{slot:x}", self.runtime.0.file_name().unwrap().to_string_lossy());
        let launch = self
            .host
            .prepare(launch)
            .map_err(|_| "invalid or unavailable launch configuration")?;
        let launched = self.host_session(slot, &id, &launch, &launch.argv, None);
        let (control, term) = launched.map_err(|error| launch_error(&error))?;
        self.sessions.insert(
            slot,
            Session {
                id,
                number,
                name: name(&launch.argv),
                started: Instant::now(),
                host_model: self.host.model,
                launch,
                control,
                term,
                writer: None,
                input: VecDeque::new(),
                focus_for_pi: None,
                report: Report {
                    ok: true,
                    renderer: "awake".into(),
                    activity: "unknown".into(),
                    reason: None,
                    blocked: None,
                    woke: None,
                    feed: None,
                    idle: false,
                    committed: false,
                    gone: false,
                    drawing: false,
                    input: None,
                    flowing: false,
                    busy: None,
                    resume: None,
                },
                reported: Instant::now(),
                work: None,
                quit: None,
                pty_closed: false,
                redraw: false,
                woke_check: false,
                program_resume: Value::Null,
                files: Vec::new(),
                progress: None,
                auto_nap: AutoNap::new(self.nap, Instant::now()),
                moving: None,
                moved: None,
                moved_back_asked: None,
                evicted_at: None,
                reload_again: false,
                moved_streak: 0,
                relocation: None,
                origin: None,
                input_sent: 0,
                input_lag: None,
                opening_asked: None,
                cause: None,
                hibernated: None,
                waking: None,
                hibernate_after: None,
            },
        );
        let epoch = self.grant(client, slot);
        if progress {
            self.sessions.get_mut(&slot).unwrap().progress = Some(epoch);
        }
        Ok(())
    }

    /// Starts a session on a host of the current model: a dedicated one on its own PTY, or in `shard` or, when that
    /// is None, in a shard of that model with room, else in a new one.
    fn host_session(
        &mut self,
        slot: u64,
        id: &str,
        launch: &Prepared,
        argv: &[String],
        shard: Option<ShardId>,
    ) -> io::Result<(Control, Term)> {
        match self.host.model {
            Model::Dedicated => {
                let control = self.runtime.0.join(format!("{slot:x}"));
                dedicated(&self.host, launch, argv, control)
            }
            Model::Worker | Model::Shared => {
                let shard = shard.or_else(|| {
                    self.shards
                        .iter()
                        .find(|&(&id, shard)| {
                            !shard.retiring() && shard.model() == self.host.model && self.load(id) < self.host.per_shard
                        })
                        .map(|(&id, _)| id)
                });
                self.place(id, launch, argv, shard)
            }
        }
    }

    /// Applies the settings a `light reload` resolved. The `host.*` ones go to the hosts started from now on: running
    /// sessions and their shards stay as they are, and shards of another model take no new sessions. The `nap.*` and
    /// `hibernate.*` ones, which a frame may leave out, go to every session at once, since napping and hibernating are
    /// the broker's own timers. All or nothing.
    fn reload(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        let model = frame["model"]
            .as_str()
            .and_then(Model::parse)
            .ok_or("model must be worker, shared or dedicated")?;
        let per_shard = frame["sessionsPerHost"]
            .as_u64()
            .filter(|&count| count > 0)
            .ok_or("sessionsPerHost must be a positive count")?;
        let heap_mb = match &frame["workerHeapMb"] {
            Value::Null => None,
            mb => Some(
                mb.as_u64()
                    .filter(|&mb| mb > 0)
                    .ok_or("workerHeapMb must be a positive count or null")?,
            ),
        };
        let nap = match &frame["nap"] {
            Value::Null => None,
            nap => {
                let ms = |key: &str| {
                    nap[key]
                        .as_u64()
                        .filter(|&ms| ms > 0)
                        .ok_or(format!("nap.{key} must be a positive count"))
                };
                Some(NapSettings {
                    enabled: nap["enabled"].as_bool().ok_or("nap.enabled must be true or false")?,
                    after_idle_ms: ms("afterIdleMs")?,
                })
            }
        };
        let hibernate = match &frame["hibernate"] {
            Value::Null => None,
            hibernate => Some(
                hibernate["enabled"]
                    .as_bool()
                    .ok_or("hibernate.enabled must be true or false")?,
            ),
        };
        let before = (self.host.model, self.host.per_shard, self.host.heap_mb);
        let nap_before = self.nap;
        self.host
            .reconfigure(model, per_shard as usize, heap_mb)
            .map_err(|error| format!("could not reload: {error}"))?;
        let mut changed = serde_json::Map::new();
        if before.0 != model {
            changed.insert("model".into(), json!([before.0.name(), model.name()]));
        }
        if before.1 != self.host.per_shard {
            changed.insert("sessionsPerHost".into(), json!([before.1, per_shard]));
        }
        if before.2 != heap_mb {
            changed.insert("workerHeapMb".into(), json!([before.2, heap_mb]));
        }
        if let Some(nap) = nap {
            let policy = nap_before.with(nap);
            let (was, now) = (nap_before, policy);
            if was.enabled != now.enabled {
                changed.insert("nap.enabled".into(), json!([was.enabled, now.enabled]));
            }
            if was.quiet != now.quiet {
                changed.insert(
                    "nap.afterIdleMs".into(),
                    json!([was.quiet.as_millis() as u64, nap.after_idle_ms]),
                );
            }
            if policy != nap_before {
                self.nap = policy;
                let now = Instant::now();
                for session in self.sessions.values_mut() {
                    session.auto_nap.set_policy(policy, now);
                }
            }
        }
        if let Some(enabled) = hibernate
            && enabled != self.hibernate_enabled
        {
            changed.insert("hibernate.enabled".into(), json!([self.hibernate_enabled, enabled]));
            // Turned off, the next tick withdraws the hibernations still waiting for an idle point.
            self.hibernate_enabled = enabled;
        }
        // A spare of the old model has no session to wait for.
        let idle: Vec<_> = self
            .shards
            .iter()
            .filter(|&(&id, shard)| shard.model() != model && self.load(id) == 0)
            .map(|(&id, _)| id)
            .collect();
        for shard in idle {
            self.shards.remove(&shard);
        }
        let mut spare = Ok(());
        if model == Model::Shared && self.live_shared().next().is_none() {
            spare = self.start_spare();
        }
        // Running sessions on another model move to it as each goes idle; a reload back withdraws the moves waiting.
        let moving = self.relocate_to_model(model, before.0 != model);
        let mut left = serde_json::Map::new();
        for session in self.sessions.values().filter(|session| session.host_model != model) {
            let count = left.entry(session.host_model.name()).or_insert(json!(0));
            *count = json!(count.as_u64().unwrap() + 1);
        }
        self.send(
            client,
            json!({"op":"reload","changed":changed,"left":left,"moving":moving,"model":model.name(),
                "sessionsPerHost":per_shard,"workerHeapMb":heap_mb,
                "nap":{"enabled":self.nap.enabled,"afterIdleMs":self.nap.quiet.as_millis() as u64},
                "hibernate":{"enabled":self.hibernate_enabled},
                "spare":spare.err().map(|error| format!("spare host did not start: {error}"))}),
        );
        Ok(())
    }

    /// The shared shards that still take sessions; a retiring one is on its way out and is not a spare.
    fn live_shared(&self) -> impl Iterator<Item = &Shard> {
        self.shards
            .values()
            .filter(|shard| shard.model() == Model::Shared && !shard.retiring())
    }

    fn load(&self, shard: ShardId) -> usize {
        self.sessions
            .values()
            .filter(|session| {
                session.shard() == Some(shard) || session.origin.is_some_and(|origin| origin.shard == Some(shard))
            })
            .count()
    }

    /// Starts a session in `shard`, or in a new shard when that is None.
    fn place(
        &mut self,
        id: &str,
        launch: &Prepared,
        argv: &[String],
        shard: Option<ShardId>,
    ) -> io::Result<(Control, Term)> {
        let shard = match shard {
            Some(shard) => {
                // A worker shard loads each session's code from disk as it spawns it; a shared one has it loaded.
                if self.host.model == Model::Worker {
                    self.host.present(&self.host.script)?;
                }
                shard
            }
            None => {
                let shard = self.next_id();
                self.shards.insert(
                    shard,
                    Shard::start(&self.host, self.runtime.0.join(format!("w{shard:x}")))?,
                );
                shard
            }
        };
        let host = &self.shards[&shard];
        let placed = Control::new(host.control.clone(), Some(id.into())).and_then(|control| {
            let spawning = match host.ready {
                true => Some((host.spawn(id, launch, argv)?, launch.size)),
                false => None,
            };
            Ok((
                control,
                Term::Starting {
                    shard,
                    pid: host.pid(),
                    argv: argv.to_vec(),
                    spawning,
                },
            ))
        });
        if placed.is_err() && self.load(shard) == 0 {
            self.shards.remove(&shard);
        }
        placed
    }

    /// Starts a shard ahead of demand, so the first session skips the shared host's load time. Without
    /// it, shards start on demand.
    fn start_spare(&mut self) -> io::Result<()> {
        let shard = self.next_id();
        let spare = Shard::start(&self.host, self.runtime.0.join(format!("w{shard:x}"))).inspect_err(|error| {
            // `Host::present` has logged why.
            if !host::removed(error) {
                eprintln!("lightd: spare shard did not start: {error}");
            }
        })?;
        self.shards.insert(shard, spare);
        Ok(())
    }

    /// Spawns the sessions waiting on shards that have started listening, and connects those whose spawn
    /// the shard answered; a shard that never listens is killed, and recovery ends its sessions.
    fn start_shards(&mut self) {
        let mut ready = Vec::new();
        for (&id, shard) in &mut self.shards {
            match shard.poll() {
                Ok(true) => ready.push(id),
                Ok(false) => {}
                Err(_) => shard.kill(),
            }
        }
        let mut failed = Vec::new();
        for (&slot, session) in &mut self.sessions {
            let Term::Starting {
                shard,
                pid,
                argv,
                spawning,
            } = &mut session.term
            else {
                continue;
            };
            let (shard, pid) = (*shard, *pid);
            let Some((receiver, size)) = spawning else {
                if ready.contains(&shard) {
                    match self.shards[&shard].spawn(&session.id, &session.launch, argv) {
                        Ok(receiver) => *spawning = Some((receiver, session.launch.size)),
                        Err(error) => failed.push((slot, error)),
                    }
                }
                continue;
            };
            let remote = match receiver.try_recv() {
                Err(TryRecvError::Empty) => continue,
                Err(TryRecvError::Disconnected) => Err(io::Error::other(format!(
                    "{} host did not answer",
                    session.host_model.name()
                ))),
                Ok(result) => result,
            };
            match remote {
                Ok(remote) => {
                    let sent = (size.cols, size.rows);
                    session.term = Term::Shard { shard, pid, remote };
                    session.launch.env.remove(NOTICE);
                    session.launch.env.remove(hibernation::DRAFT);
                    if sent != (session.launch.size.cols, session.launch.size.rows) {
                        let _ = session.resize(session.launch.size);
                    }
                }
                Err(error) => failed.push((slot, error)),
            }
        }
        for (slot, error) in failed {
            let message = launch_error(&error);
            if let Some(writer) = self.sessions[&slot].writer {
                self.output(writer, format!("light: {}\r\n", message).as_bytes());
            }
            self.sessions
                .get_mut(&slot)
                .unwrap()
                .note_end(format!("could not start its host: {message}"));
            self.finish(slot, 1);
        }
    }

    /// The session a request names (see `daemons::resolve`), else the client's attachment.
    fn target(&self, client: ClientId, frame: &Value) -> Result<SessionId, String> {
        if let Some(reference) = frame.get("id") {
            let reference = reference.as_str().ok_or("invalid session id")?;
            let pi_ids: Vec<_> = self.sessions.values().map(Session::pi_session_id).collect();
            let named: Vec<_> = self
                .sessions
                .values()
                .zip(&pi_ids)
                .map(|(s, pi_id)| daemons::Named {
                    id: &s.id,
                    number: s.number,
                    name: s.name.as_deref(),
                    cwd: &s.launch.cwd,
                    file: s.file(),
                    pi_id: pi_id.as_deref(),
                })
                .collect();
            let found = daemons::resolve(reference, &named, |number| self.numbers.contains(&number))?;
            return Ok(*self.sessions.keys().nth(found).unwrap());
        }
        self.clients[&client]
            .attachment
            .map(|(id, _)| id)
            .ok_or_else(|| "expected a session id".into())
    }

    fn grant(&mut self, client: ClientId, slot: SessionId) -> u64 {
        let epoch = self.next_id();
        let session = self.sessions.get_mut(&slot).unwrap();
        session.writer = Some(Writer { client, epoch });
        self.clients.get_mut(&client).unwrap().attachment = Some((slot, epoch));
        let reply = json!({"op":"grant","id":session.id,"epoch":epoch,"hostPid":session.host_pid()});
        self.send(client, reply);
        epoch
    }

    fn release(&mut self, slot: SessionId) {
        if let Some(session) = self.sessions.get_mut(&slot) {
            let old = session.writer.take();
            session.input.clear();
            session.focus_for_pi = None;
            if let Some(old) = old
                && let Some(client) = self.clients.get_mut(&old.client)
            {
                client.attachment = None;
                client.discard_epoch(old.epoch);
            }
        }
    }

    fn terminal(&mut self, client: ClientId, op: &str, frame: &Value) -> Result<(), String> {
        let client = &self.clients[&client];
        let Some((slot, epoch)) = client.attachment else {
            return Err("stale attachment epoch".into());
        };
        match frame["epoch"].as_u64() {
            Some(sent) if sent == epoch => {}
            // Sent before a crash relaunch regranted this writer; the old host is gone, so drop it.
            Some(sent) if sent < epoch => return Ok(()),
            _ => return Err("stale attachment epoch".into()),
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.hibernated() && session.quit.is_none() {
            return self.hibernated_terminal(slot, op, frame);
        }
        // A session on its way to another host stays open for its pane: what is typed waits for the new host.
        if (session.pty_closed || session.quit.is_some()) && !session.relocating() {
            return Err("session is closing".into());
        }
        if op == "redraw" {
            // A client that is back, or new, has a screen to fill.
            session.redraw = true;
            session.auto_nap.typed(Instant::now());
        } else if op == "terminal-focus" {
            // Which pane has focus no longer decides anything: a napped pane must look exactly like an awake one.
            // Clients still send the frame; it is accepted and dropped.
            frame["focused"].as_bool().ok_or("expected terminal focus state")?;
        } else if op == "resize" {
            let size = size(frame)?;
            if session.relocating() {
                // The host it leaves may be gone; the one it goes to starts at this size.
                let _ = session.resize(size);
            } else {
                session.resize(size).map_err(|_| "could not resize PTY")?;
            }
            // A napped host holds the old frame, which the new size crops or pads, and draws nothing until it wakes.
            session.redraw |= session.napping();
        } else {
            let data = frame["data"].as_str().ok_or("expected base64 input")?;
            if data.len() > INPUT_LIMIT.div_ceil(3) * 4 {
                return Err("input frame too large".into());
            }
            let decoded = STANDARD.decode(data).map_err(|_| "invalid base64 input")?;
            if decoded.len() + session.input.len() > INPUT_LIMIT && session.relocating() {
                return Ok(());
            }
            if decoded.len() + session.input.len() > INPUT_LIMIT {
                session.end("input queue exceeded");
                self.release(slot);
                return Err("input queue exceeded; session ended".into());
            }
            // Focus reports Pi asked for are not the user typing, and do not wake it: the terminal-focus frame
            // does that. A napped Pi gets the latest one when it wakes.
            if frame["focus"] == true {
                if session.napping() {
                    session.focus_for_pi = Some(decoded);
                    return Ok(());
                }
                // A report for the screen of the host it leaves means nothing to the next.
                if session.relocating() {
                    return Ok(());
                }
            } else if !decoded.is_empty() {
                session.auto_nap.typed(Instant::now());
            }
            session.input.extend(decoded);
            if session.report.renderer == "napped" && session.work.is_none() {
                session
                    .start(None, Action::Control, "wake")
                    .map_err(|_| "could not wake the Pi host")?;
            }
        }
        Ok(())
    }

    fn control(&mut self, client: ClientId, frame: &Value, op: &'static str) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() {
            return Err("session is closing".into());
        }
        if let Some(epoch) = frame.get("epoch")
            && session.writer.map(|w| (w.client, w.epoch)) != epoch.as_u64().map(|e| (client, e))
        {
            return Err("stale attachment epoch".into());
        }
        if op == "status" && (session.starting() || session.hibernated()) {
            let info = session.info("ok");
            self.send(client, info);
            return Ok(());
        }
        session
            .start(Some(client), Action::Control, op)
            .map_err(|error| error.to_string())?;
        Ok(())
    }

    fn kill(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        let slot = self.target(client, frame)?;
        let session = self.sessions.get_mut(&slot).unwrap();
        // A move under way becomes this kill: the session ends instead of reopening.
        if session.moving.take().is_some()
            && let Some(quit) = session.quit.as_mut()
        {
            session.cause = Some(KILLED.into());
            quit.client = Some(client);
            return Ok(());
        }
        // A relocation ends as this kill does: the session ends instead of moving or reopening.
        if session.relocation.is_some() {
            self.drive(slot, crate::relocate::Event::Kill(KILLED.into()));
            let session = self.sessions.get_mut(&slot).unwrap();
            if let Some(quit) = session.quit.as_mut() {
                session.cause = Some(KILLED.into());
                quit.client = Some(client);
                return Ok(());
            }
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        if session.quit.is_some() {
            return Err("session is already closing".into());
        }
        session.end(KILLED);
        session.quit.as_mut().unwrap().client = Some(client);
        Ok(())
    }

    fn forward_progress(&mut self) {
        for session in self.sessions.values_mut() {
            let events = match &session.term {
                Term::Pty { events, .. } => &events.steps,
                Term::Shard { remote, .. } => &remote.progress,
                Term::Starting { .. } => continue,
            };
            // Drained either way: a host reports only while it starts, but nobody may be listening.
            while let Ok((index, name)) = events.try_recv() {
                if let Some(epoch) = session.progress
                    && let Some(writer) = session.writer.filter(|writer| writer.epoch == epoch)
                    && let Some(client) = self.clients.get_mut(&writer.client)
                {
                    client.send(
                        json!({"op":"progress","epoch":epoch,"index":index,"name":name}),
                        Some(epoch),
                    );
                }
            }
        }
    }

    fn output(&mut self, writer: Writer, data: &[u8]) {
        if let Some(client) = self.clients.get_mut(&writer.client) {
            client.send(
                json!({"op":"output","epoch":writer.epoch,"data":STANDARD.encode(data)}),
                Some(writer.epoch),
            );
        }
    }

    fn drain_pty(&mut self, slot: SessionId) -> bool {
        let mut buffer = [0; IO_CHUNK];
        for _ in 0..4 {
            let session = self.sessions.get_mut(&slot).unwrap();
            if session.pty_closed {
                return true;
            }
            let read = match session.read(&mut buffer) {
                Ok(0) => {
                    session.pty_closed = true;
                    return true;
                }
                Ok(read) => read,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    session.pty_closed = true;
                    return true;
                }
            };
            // Pi has drawn: whatever was starting is done.
            session.progress = None;
            if session.waking.is_some() {
                self.drawn(slot);
            }
            let session = self.sessions.get_mut(&slot).unwrap();
            session.auto_nap.output(Instant::now(), &buffer[..read]);
            session.woke_check |= session.napping();
            if let Some(writer) = session.writer {
                self.output(writer, &buffer[..read]);
            }
        }
        false
    }

    fn pty_event(&mut self, slot: SessionId, events: libc::c_short) {
        if events & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0 {
            self.drain_pty(slot);
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        if events & libc::POLLOUT != 0 && session.can_send_input() {
            let (first, _) = session.input.as_slices();
            match session.term.write(first) {
                Ok(written) => {
                    session.input.drain(..written);
                    session.input_sent += written as u64;
                }
                Err(error) if matches!(error.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted) => {}
                Err(_) => {
                    session.pty_closed = true;
                }
            }
        }
    }

    fn supervise(&mut self, force: bool) {
        // A second stop signal gives up on graceful quits; a shard dying takes its sessions with it below.
        if force {
            for shard in self.shards.values_mut() {
                shard.kill();
            }
        }
        let dead: Vec<_> = self
            .shards
            .iter_mut()
            .filter_map(|(&id, shard)| shard.exited().map(|code| (id, code)))
            .collect();
        for (shard, code) in dead {
            if self.load(shard) == 0 {
                eprintln!("lightd: spare shard exited with status {code}; shards now start on demand");
            }
            self.recover(shard, code);
        }
        self.retire();
        self.start_shards();
        self.move_back();
        self.probe_relocations();
        self.hibernate_idle();
        self.answered();
        for Waiting { slot, claim, until } in std::mem::take(&mut self.waiting) {
            if self.sessions.contains_key(&slot) {
                self.claim(slot, claim, true, Some(until));
            }
        }
        let slots: Vec<_> = self.sessions.keys().copied().collect();
        for slot in slots {
            for claim in self.sessions.get_mut(&slot).unwrap().claims() {
                self.claim(slot, claim, true, None);
            }
            let session = self.sessions.get_mut(&slot).unwrap();
            if session.hibernated() {
                self.tend_hibernated(slot);
                continue;
            }
            for update in session.activity() {
                session.auto_nap.hosted(Instant::now(), update);
            }
            session.forward_program_resume(&mut self.clients);
            // A dedicated host whose terminal closed writes no more (a shard session's may yet be relaunched).
            // One on its way to another host keeps its claim: nothing else may take the file in between.
            if session.pty_closed && matches!(session.term, Term::Pty { .. }) && session.relocation.is_none() {
                session.files.clear();
            }
            if let Term::Shard { shard, remote, .. } = &mut session.term
                && let Some(to) = remote.moving()
            {
                // A host that lost a session's work retires; marked here, so nothing is placed in it before its
                // `retire` line arrives.
                if to.restart
                    && let Some(shard) = self.shards.get(shard)
                {
                    shard.retire();
                }
                // Only an open session with a file to reopen from moves; a closing one ends anyway.
                if session.quit.is_none() && remote.resumable().is_some() {
                    session.moving = Some(to);
                    session.end("moved to its own process");
                } else if session.quit.is_none() {
                    eprintln!(
                        "lightd: cannot reopen session {}: it has no session file; it ends",
                        session.number
                    );
                    session.end("no session file to reopen from");
                }
            }
            // No Pi yet to quit gracefully.
            if session.quit.is_some() && session.starting() {
                self.finish(slot, 1);
                continue;
            }
            if let Some(quit) = session.quit.as_mut() {
                if force || Instant::now() >= quit.deadline {
                    if !quit.forced {
                        quit.forced = true;
                        // A shared shard reads no kill while a stall holds it: cut the stall off if it is this session's.
                        quit.cut_at = (!force).then(Instant::now);
                        quit.cut_until = quit.cut_at.map(|at| at + CUT_FOR);
                        quit.cut_off = true;
                        session.force();
                    }
                } else if !quit.requested && session.work.is_none() {
                    quit.requested = true;
                    let _ = session.start(None, Action::Quit, "quit");
                }
            } else if session.redraw && session.work.is_none() && !session.starting() {
                session.redraw = false;
                // A napped host does not redraw; waking it does.
                let op = if session.report.renderer == "napped" {
                    "wake"
                } else {
                    "redraw"
                };
                let _ = session.start(None, Action::Control, op);
            } else if session.auto_nap.needs_resync() && session.work.is_none() && !session.starting() {
                // An update from the host was missed or late: its answer says where the session is.
                let _ = session.start(None, Action::Control, "status");
            } else if session.woke_check && session.work.is_none() && !session.starting() {
                session.woke_check = false;
                let _ = session.start(None, Action::Control, "status");
            } else {
                session.update_auto_nap();
                session.poll_report();
            }
            if let Some(reply) = session
                .quit
                .as_mut()
                .and_then(|quit| quit.cut.as_ref()?.try_recv().ok())
            {
                session.quit.as_mut().unwrap().cut = None;
                self.cut(slot, reply);
            }
            self.cut_again(slot);
            let session = self.sessions.get_mut(&slot).unwrap();
            match session.exit_code() {
                Ok(Some(code)) => {
                    if self.drain_pty(slot) {
                        self.finish(slot, code);
                    }
                    continue;
                }
                Err(error) => {
                    session.note_end(format!("lost track of its host: {error}"));
                    self.finish(slot, 1);
                    continue;
                }
                Ok(None) => {}
            }
            let Some(work) = session.work.as_ref() else { continue };
            let result = match work.result.try_recv() {
                Ok(result) => result,
                Err(TryRecvError::Empty) => continue,
                Err(TryRecvError::Disconnected) => Err(io::Error::other("host control stopped")),
            };
            self.complete(slot, result);
        }
    }

    /// Asks the shard again to cut off a forced quit's session while it is due, until it ends, one is made, or it
    /// cannot be. A stall the first request found no sign of, or found another cut-off running, may come after it.
    fn cut_again(&mut self, slot: SessionId) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let Some(shard) = session.shard().and_then(|shard| self.shards.get(&shard)) else {
            return;
        };
        let Some(quit) = session.quit.as_mut() else { return };
        if quit.cut.is_some() || quit.cut_at.is_none_or(|at| Instant::now() < at) {
            return;
        }
        if quit.cut_until.is_some_and(|until| Instant::now() >= until) {
            quit.cut_at = None;
            let message = format!(
                "session {} did not end within a minute; it is left running",
                session.number
            );
            eprintln!("lightd: {message}");
            if let Some(client) = quit.client.take() {
                self.error(client, message);
            }
            return;
        }
        quit.cut_at = None;
        quit.cut_off = true;
        quit.cut = shard.cut(&session.id);
    }

    /// The cut-off a forced quit asked for has answered. One that found another session's stall holding the shard
    /// tells the quitting client which, and one the shard cannot make that it is left running.
    fn cut(&mut self, slot: SessionId, reply: io::Result<Value>) {
        let number = self.sessions[&slot].number;
        let reply = reply.unwrap_or_default();
        let (again, message) = if reply["cut"] == true {
            (false, None)
        } else if let Some(why) = reply["stuck"].as_str() {
            // One the shard agreed to cut off ends once its stall does.
            let message = if reply["ending"] == true {
                format!("session {number} could not be ended yet: {why}; it ends once its stall does")
            } else {
                format!("session {number} could not be ended: {why}; it is left running")
            };
            (false, Some(message))
        } else if reply["busy"].is_string() {
            let blocker = self.sessions.values().find(|other| other.id == reply["busy"]);
            let who = blocker.map_or_else(|| "another session".into(), |other| format!("session {}", other.number));
            let extension = reply["extension"]
                .as_str()
                .map(|name| format!(" ({name})"))
                .unwrap_or_default();
            let fix = blocker
                .map(|other| format!("; light kill {}", other.number))
                .unwrap_or_default();
            // Still closing: the kill reaches its host once the stall ends.
            (
                true,
                Some(format!(
                    "session {number} is waiting to end: its shard is blocked by {who}{extension}{fix} \
                     (lightd keeps trying for a minute and logs the outcome in lightd.log)"
                )),
            )
        } else {
            // Nothing to cut yet, or no watchdog to ask: the kill lands once the host reads it.
            (true, None)
        };
        let quit = self.sessions.get_mut(&slot).unwrap().quit.as_mut().unwrap();
        quit.cut_at = again.then(|| Instant::now() + CUT_RETRY);
        if let Some(message) = message {
            eprintln!("lightd: {message}");
            if let Some(client) = quit.client.take() {
                self.error(client, message);
            }
        }
    }

    /// One writer per session file, across this user's lightds: a session that opens a file another live session has
    /// is told which one; if it opened it as it started, its client is refused and it ends (its host exits on hearing
    /// the owner). Another lightd's session is found by asking the lightds beside this one, off the event loop.
    /// A claim of a file whose session here is quitting waits for it to end, until `until` once it has waited.
    fn claim(&mut self, slot: SessionId, claim: Claim, ask: bool, until: Option<Instant>) {
        let file = daemons::canonical(&claim.file);
        if let Some(owner) = self.holder(&file, Some(slot)) {
            let until = until.unwrap_or_else(|| Instant::now() + CLAIM_WAIT);
            let ending = self.local(&owner.1).is_some_and(|holder| {
                let holder = &self.sessions[&holder];
                holder.quit.is_some() && holder.moving.is_none() && !holder.relocating()
            });
            if ending && Instant::now() < until {
                self.waiting.push(Waiting { slot, claim, until });
                return;
            }
            return self.refuse_claim(slot, claim, Some(owner));
        }
        let session = self.sessions.get_mut(&slot).unwrap();
        let held = match session.files.iter().position(|held| held.file == file) {
            Some(index) => session.files.remove(index),
            None => match daemons::hold(&self.socket.path, file.clone()) {
                Some(held) => held,
                None if ask => {
                    let (tell, answer) = mpsc::channel();
                    let socket = self.socket.path.clone();
                    let asked = std::thread::Builder::new()
                        .name("owner".into())
                        .spawn(move || tell.send(daemons::owner(&socket, &file)));
                    if asked.is_err() {
                        return self.claim(slot, claim, false, until);
                    }
                    self.asking.push(Asking { slot, claim, answer });
                    return;
                }
                // Its holder let it go and another took it at once, or it does not say which session has it.
                None => return self.refuse_claim(slot, claim, None),
            },
        };
        if !claim.keep {
            session.files.clear();
        }
        session.files.push(held);
        session
            .control
            .notify(json!({"op":"claimed","serial":claim.serial,"owner":null}));
    }

    /// Claims whose owners other lightds have named. One no lightd names has let the file go: claimed again.
    fn answered(&mut self) {
        for Asking { slot, claim, answer } in std::mem::take(&mut self.asking) {
            match answer.try_recv() {
                Err(TryRecvError::Empty) => self.asking.push(Asking { slot, claim, answer }),
                _ if !self.sessions.contains_key(&slot) => {}
                Ok(Some(owner)) => self.refuse_claim(slot, claim, Some(owner)),
                Ok(None) | Err(TryRecvError::Disconnected) => self.claim(slot, claim, false, None),
            }
        }
    }

    /// The session of this lightd's, other than `except`, that has `file` open, as `(number, id)`.
    fn holder(&self, file: &Path, except: Option<SessionId>) -> Option<(u64, String)> {
        self.sessions
            .iter()
            .find(|&(&other, session)| {
                Some(other) != except
                    // A dedicated host whose terminal closed writes no more, though its files go only later this tick.
                    && !(session.pty_closed
                        && matches!(session.term, Term::Pty { .. })
                        && session.relocation.is_none()
                        && !session.hibernated())
                    && session.files.iter().any(|held| held.file == file)
            })
            .map(|(_, session)| (session.number, session.id.clone()))
    }

    /// This lightd's session with the ID `id`.
    fn local(&self, id: &str) -> Option<SessionId> {
        self.sessions
            .iter()
            .find_map(|(&slot, session)| (session.id == id).then_some(slot))
    }

    /// The session has no terminal any more: its client is gone, or the terminal it relayed has hung up, as when it
    /// closed while the client was stopped (#165). A client stopped in a terminal still open keeps its session.
    fn orphaned(&self, slot: SessionId) -> bool {
        let session = &self.sessions[&slot];
        if session.quit.is_some() || session.moving.is_some() || session.pty_closed {
            return false;
        }
        session.writer.is_none_or(|writer| {
            self.clients
                .get(&writer.client)
                .is_none_or(|client| client.tty.as_deref().is_some_and(hung_up))
        })
    }

    /// Moves the session to `client`'s terminal, of `size`, from the one it had, which hears it was taken.
    fn take(&mut self, client: ClientId, slot: SessionId, size: Size) {
        let session = &self.sessions[&slot];
        let number = session.number;
        if let Some(old) = session.writer {
            self.send(old.client, json!({"op":"taken","number":number}));
        }
        self.release(slot);
        self.grant(client, slot);
        let session = self.sessions.get_mut(&slot).unwrap();
        let _ = session.resize(size);
        // The host says it only when it changes, so the new terminal hears it from here.
        session.tell_program_resume(&mut self.clients);
        // The new terminal has a screen to fill, as after a suspend.
        session.redraw = true;
        session.auto_nap.typed(Instant::now());
    }

    /// Tells the session the file is open in the session `owner` (one of another lightd that did not say which, if
    /// None), and ends it if it opened the file as it started. If the owner is a session here whose terminal is
    /// gone, the client that opened the file takes that session over instead (#165).
    fn refuse_claim(&mut self, slot: SessionId, claim: Claim, owner: Option<(u64, String)>) {
        let holder = owner.as_ref().and_then(|(_, id)| self.local(id));
        let orphan = holder.filter(|&holder| self.orphaned(holder));
        let session = self.sessions.get_mut(&slot).unwrap();
        let (number, id) = owner
            .as_ref()
            .map_or((None, None), |(number, id)| (Some(*number), Some(id.clone())));
        session
            .control
            .notify(json!({"op":"claimed","serial":claim.serial,"owner":{"number":number,"id":id}}));
        if !claim.attach {
            return;
        }
        // One terminal per session file (#88): the second open is refused, and its host ends without a write.
        let Some(writer) = session.writer else {
            return;
        };
        let size = session.launch.size;
        self.release(slot);
        if let Some((number, _)) = &owner {
            self.sessions
                .get_mut(&slot)
                .unwrap()
                .note_end(format!("its session file is open in session {number}"));
        }
        if let Some(holder) = orphan {
            self.take(writer.client, holder, size);
            let session = &self.sessions[&holder];
            let text = format!("Resumed session {} — its previous terminal was gone.", session.number);
            session.control.notify(json!({"op":"notice","text":text}));
            return;
        }
        // Where it is open, for the client to say, and to offer to move here if it is open in this lightd.
        let holder = holder.map(|holder| &self.sessions[&holder]);
        let movable = holder.is_some_and(|holder| holder.quit.is_none() && holder.moving.is_none());
        let tty = holder
            .and_then(|holder| self.clients.get(&holder.writer?.client)?.tty.clone())
            .map(|tty| tty.to_string_lossy().into_owned());
        let held = json!({"op":"held","number":number,"id":id,"tty":tty,"movable":movable});
        self.send(writer.client, held);
    }

    /// A client that heard its session's file is held moves that session to its terminal.
    fn take_over(&mut self, client: ClientId, frame: &Value) -> Result<(), String> {
        self.available(client)?;
        let id = frame["id"].as_str().ok_or("expected a session id")?;
        let slot = self.local(id).ok_or("that session has ended")?;
        let session = &self.sessions[&slot];
        if session.quit.is_some() || session.moving.is_some() || (session.pty_closed && !session.hibernated()) {
            return Err("that session is closing".into());
        }
        let size = size(frame)?;
        let peer = self.clients.get_mut(&client).unwrap();
        peer.tty = frame["tty"].as_str().map(PathBuf::from);
        peer.program_resume = frame["programResume"] == true;
        self.take(client, slot, size);
        Ok(())
    }

    fn complete(&mut self, slot: SessionId, result: io::Result<Report>) {
        let session = self.sessions.get_mut(&slot).unwrap();
        let work = session.work.take().unwrap();
        session.reported = Instant::now();
        let was_napped = session.report.renderer == "napped";
        let report = match result {
            Ok(report) => {
                if report.ok {
                    session.auto_nap.reported(
                        Instant::now(),
                        report.feed.as_ref().and_then(host::feed),
                        report.renderer == "starting",
                    );
                    session.report = report.clone();
                    if was_napped && report.renderer != "napped" {
                        // A wake can outlast the quiet period; what was typed behind it must not meet a nap.
                        session.auto_nap.reset(Instant::now());
                    }
                }
                if was_napped
                    && report.ok
                    && report.renderer != "napped"
                    && let Some(reason) = &report.woke
                {
                    // Pi asked to draw while the pane was napped. A render request with nothing behind it is how an
                    // extension that ticks shows up here, so it is logged and backs the next nap off.
                    eprintln!("lightd: session {} woke itself ({reason})", session.number);
                    session
                        .auto_nap
                        .woke(matches!(reason.as_str(), "render" | "widget"), Instant::now());
                }
                Ok(report)
            }
            Err(error) if error.kind() == io::ErrorKind::InvalidData => Err("host response is too large".to_string()),
            Err(_) => Err("Pi host control unavailable or timed out".to_string()),
        };
        if session.report.renderer != "napped"
            && let Some(report) = session.focus_for_pi.take()
        {
            // Ahead of anything typed meanwhile, which the focus report should precede.
            for byte in report.into_iter().rev() {
                session.input.push_front(byte);
            }
        }
        // Input typed into a napped host while other work was in flight still needs its wake, whatever that work was:
        // lightd's own `status` and `redraw` have no client, and nothing else would start it. A wake that failed is
        // not asked again until the next key, or this would ask on every poll of a host that refuses.
        let failed_wake = work.op == "wake" && report.as_ref().map_or(true, |report| !report.ok);
        if !failed_wake && session.report.renderer == "napped" && !session.input.is_empty() && session.quit.is_none() {
            let _ = session.start(None, Action::Control, "wake");
        }
        match work.action {
            Action::Probe => return self.probed(slot, report),
            Action::Open => return self.opened(slot, report),
            _ => {}
        }
        let Some(id) = work.client else { return };
        match report {
            Ok(report) if !report.ok => {
                self.error(id, report.reason.as_deref().unwrap_or("Pi host refused operation"));
            }
            Err(error) => self.error(id, error),
            Ok(_) if matches!(work.action, Action::Control) => {
                let info = session.info("ok");
                self.send(id, info);
            }
            Ok(_) => {}
        }
    }

    fn finish(&mut self, slot: SessionId, code: i32) {
        // A session on its way to another host does not end with the host it leaves.
        if self.relocation_ended(slot, code) || self.resume_ended(slot, code) {
            return;
        }
        // One that ended by itself while its move was pending stays ended.
        if matches!(&self.sessions[&slot].term, Term::Shard { remote, .. } if remote.left) && self.relocate(slot) {
            return;
        }
        let mut session = self.sessions.remove(&slot).unwrap();
        // The draft a hibernated session saved goes with it.
        let _ = fs::remove_file(self.hibernation_file(slot));
        let host = session.host_reason();
        // After the reason, which waits for the last the host said.
        session.forward_program_resume(&mut self.clients);
        // Pi keeps the terminal's record in a quit lightd asked for, but this one the user did.
        if session.cause.as_deref() == Some(KILLED) {
            session.program_resume = Value::Null;
            session.tell_program_resume(&mut self.clients);
        }
        let caused = session.cause.is_some();
        let mut reason = match (session.cause.take(), host) {
            (Some(cause), Some(host)) if cause != host => format!("{cause}; {host}"),
            (Some(cause), _) => cause,
            (None, Some(host)) => host,
            (None, None) => match code {
                0 => "Pi quit".to_owned(),
                129 => "terminal lost".to_owned(),
                code if code > 128 => format!("killed by signal {}", code - 128),
                code => format!("exited with status {code}"),
            },
        };
        if let Some(quit) = &session.quit {
            if quit.forced && !reason.contains("forced") && !reason.contains("ended after") {
                reason += &format!("; forced after {} s", QUIT_TIMEOUT.as_secs());
            }
            if quit.cut_off {
                reason += "; cut off";
            }
        }
        if caused && code != 0 && !reason.contains("status") && !reason.contains("signal") && !reason.contains("forced")
        {
            reason += &format!(" (status {code})");
        }
        eprintln!("lightd: {} ended: {reason}", session.label());
        if let Some(work) = session.work.take()
            && let Some(id) = work.client
        {
            self.error(id, "Pi host exited during request");
        }
        if let Some(writer) = session.writer.take()
            && let Some(client) = self.clients.get_mut(&writer.client)
        {
            client.attachment = None;
            client.send(json!({"op":"exit","code":code}), None);
        }
        if let Some(quit) = session.quit.take()
            && let Some(client) = quit.client
        {
            self.send(
                client,
                json!({"op":"ok","id":session.id,"forced":quit.forced,"code":code}),
            );
        }
        // A hibernated session's host is gone, and its share with it.
        let hostless = session.hibernated();
        match session.term {
            Term::Pty { pty, control, .. } => {
                drop(pty);
                let _ = fs::remove_file(control);
            }
            Term::Shard { shard, .. } | Term::Starting { shard, .. } if !hostless => self.vacate(shard),
            Term::Shard { .. } | Term::Starting { .. } => {}
        }
    }

    /// Drops a shard its last session has left; the shared model keeps its last shard as a loaded spare.
    fn vacate(&mut self, shard: ShardId) {
        let spare = self.host.model == Model::Shared
            && self
                .shards
                .get(&shard)
                .is_some_and(|shard| shard.model() == Model::Shared && !shard.retiring())
            && self.live_shared().count() == 1;
        if self.load(shard) == 0 && !spare {
            self.shards.remove(&shard);
            self.replace_spare();
        }
    }

    /// Reopens a session its shared host asked to move, once it has quit there, from its session file, keeping its
    /// slot, number and terminal: in a dedicated host on a PTY (host/harm.mjs), or placed as a new session is for a
    /// restart (host/shared-host.mjs, cutOff). The message shows in its terminal once Pi draws.
    /// False when there is no move, no file to reopen it from, or its host does not start, or it has no writer: a
    /// session lives as long as its terminal, so one whose client is gone is ending anyway. It then ends.
    fn relocate(&mut self, slot: SessionId) -> bool {
        let session = self.sessions.get_mut(&slot).unwrap();
        let Some(Move { message, restart }) = session.moving.take() else {
            return false;
        };
        let Term::Shard { shard, remote, .. } = &mut session.term else {
            return false;
        };
        let shard = *shard;
        let writer = session
            .writer
            .filter(|writer| self.clients.contains_key(&writer.client));
        let (Some(writer), Some(args)) = (writer, remote.resumable().map(<[String]>::to_vec)) else {
            return false;
        };
        if self.stopping {
            return false;
        }
        // For the host it reopens in alone: a shard still starting spawns it later from its launch, which drops the
        // notice once it runs there.
        session.launch.env.insert(NOTICE.into(), message.clone());
        let (launch, id) = (session.launch.clone(), session.id.clone());
        let placed = if restart {
            self.host_session(slot, &id, &launch, &args, None)
                .map(|placed| (placed, self.host.model))
        } else {
            let control = self.runtime.0.join(format!("{slot:x}"));
            dedicated(&self.host, &launch, &args, control).map(|placed| (placed, Model::Dedicated))
        };
        let session = self.sessions.get_mut(&slot).unwrap();
        if !matches!(placed, Ok(((_, Term::Starting { spawning: None, .. }), _))) {
            session.launch.env.remove(NOTICE);
        }
        match placed {
            Ok(((control, term), model)) => {
                eprintln!(
                    "lightd: {} {}: {message}",
                    session.label(),
                    if restart { "restarted" } else { "moved" }
                );
                session.quit = None;
                session.cause = None;
                if !restart {
                    let repeat = session
                        .moved_back_asked
                        .is_some_and(|at| at.elapsed() < policy::MOVE_BACK_STREAK);
                    session.moved_streak = if repeat {
                        session.moved_streak.saturating_add(1)
                    } else {
                        1
                    };
                    session.evicted_at = Some(Instant::now());
                }
                session.moved = (!restart).then_some(message);
                self.rehost(slot, control, term, model, !restart);
                self.vacate(shard);
                true
            }
            Err(error) => {
                let what = if restart {
                    "restart this session"
                } else {
                    "move this session to its own process"
                };
                let line = format!("light: could not {what}: {error}\r\n");
                session.note_end(format!("could not {what}: {error}"));
                self.output(writer, line.as_bytes());
                false
            }
        }
    }

    /// Points a session at a new host, dropping what the old one left, and gives its writer a new grant: the new host
    /// draws the session from a clean screen under a new epoch. `evicted` when its shared host moved it out.
    fn rehost(&mut self, slot: SessionId, control: Control, term: Term, model: Model, evicted: bool) {
        let session = self.sessions.get_mut(&slot).unwrap();
        session.control = control;
        session.term = term;
        session.host_model = model;
        session.pty_closed = false;
        // What was typed while a session moved is for the host it moves to.
        let moving = session.relocating();
        if !moving {
            session.input.clear();
        }
        session.input_sent = 0;
        session.input_lag = None;
        session.opening_asked = None;
        session.focus_for_pi = None;
        session.report = Report {
            ok: true,
            renderer: "awake".into(),
            activity: "unknown".into(),
            reason: None,
            blocked: None,
            woke: None,
            feed: None,
            idle: false,
            committed: false,
            gone: false,
            drawing: false,
            input: None,
            flowing: false,
            busy: None,
            resume: None,
        };
        // The new host may be one that does not say what the session does. A move keeps the session's last activity,
        // also when its shared host asked for it: a session moved out again and again still hibernates on time, and a
        // turn the move cut off ends now. A host that died starts the quiet period over.
        if moving || evicted {
            session.auto_nap.moved(Instant::now());
        } else {
            session.auto_nap.restarted(Instant::now());
        }
        session.reported = Instant::now();
        let work = session.work.take();
        // A question to the old host died with it, and the new host has not been asked: the move waits again.
        let withdrawn = session
            .relocation
            .as_mut()
            .and_then(|relocation| relocation.host_replaced(Instant::now()));
        if let Some(work) = work
            && let Some(id) = work.client
        {
            self.error(id, "Pi host restarted during request");
        }
        if let Some((owner, why)) = withdrawn {
            self.drive(slot, crate::relocate::Event::Withdraw(owner, why));
        }
        if let Some(writer) = self.sessions[&slot].writer
            && self.clients.contains_key(&writer.client)
        {
            let epoch = self.grant(writer.client, slot);
            self.output(
                Writer {
                    client: writer.client,
                    epoch,
                },
                b"\x1b[H\x1b[2J",
            );
        }
    }

    /// Stops the retiring shards that have no sessions left; the shared model's last one is replaced by a fresh spare.
    fn retire(&mut self) {
        let retired: Vec<_> = self
            .shards
            .iter()
            .filter(|&(&id, shard)| shard.retiring() && self.load(id) == 0)
            .map(|(&id, _)| id)
            .collect();
        for shard in &retired {
            self.shards.remove(shard);
        }
        if !retired.is_empty() {
            self.replace_spare();
        }
    }

    /// The shared model has a shard ready for the next session: starts one when none that takes sessions is left.
    fn replace_spare(&mut self) {
        if self.host.model == Model::Shared && self.live_shared().next().is_none() && !self.stopping {
            let _ = self.start_spare();
        }
    }

    /// A shard process died: relaunch each of its sessions that has a session file in one new shard,
    /// with a fresh grant for its writer; the rest exit with the shard's status.
    fn recover(&mut self, dead: ShardId, code: i32) {
        self.shards.remove(&dead);
        let slots: Vec<_> = self
            .sessions
            .iter()
            .filter_map(|(&slot, session)| (session.shard() == Some(dead)).then_some(slot))
            .collect();
        let mut target = None;
        for slot in slots {
            // Relay what the shard sent before it died.
            while !self.drain_pty(slot) {}
            let session = self.sessions.get_mut(&slot).unwrap();
            // One the host was moving to its own process goes there now.
            if matches!(session.term, Term::Shard { .. }) && session.moving.is_some() {
                session.note_end(format!("its host exited with status {code}"));
                if !self.relocate(slot) {
                    self.finish(slot, code);
                }
                continue;
            }
            let session = self.sessions.get_mut(&slot).unwrap();
            let Term::Shard { remote, .. } = &mut session.term else {
                // Its shard never started, or died before the session's handshake finished.
                let model = session.host_model.name();
                let release = crate::release();
                let message = if matches!(session.term, Term::Starting { spawning: Some(_), .. }) {
                    format!(
                        "light: could not launch Pi host: {model} host exited before the session started; see lightd-{release}.log\r\n"
                    )
                } else {
                    format!("light: could not launch Pi host: {model} host did not start; see lightd-{release}.log\r\n")
                };
                session.note_end(format!("its host exited with status {code}"));
                if let Some(writer) = session.writer {
                    self.output(writer, message.as_bytes());
                }
                self.finish(slot, code);
                continue;
            };
            let args = remote
                .resumable()
                .filter(|_| !self.stopping && session.quit.is_none())
                .map(<[String]>::to_vec);
            let Some(args) = args else {
                self.sessions
                    .get_mut(&slot)
                    .unwrap()
                    .note_end(format!("its host exited with status {code}"));
                self.finish(slot, code);
                continue;
            };
            // One resumed from hibernation takes its draft again: the host that died may not have read it.
            self.hand_draft(slot);
            let session = &self.sessions[&slot];
            let (id, launch) = (session.id.clone(), session.launch.clone());
            let (control, term) = match self.host_session(slot, &id, &launch, &args, target) {
                Ok(placed) => placed,
                Err(error) => {
                    if let Some(writer) = self.sessions[&slot].writer {
                        let line = format!("light: could not restart this session: {error}\r\n");
                        self.output(writer, line.as_bytes());
                    }
                    self.sessions
                        .get_mut(&slot)
                        .unwrap()
                        .note_end(format!("could not restart it: {error}"));
                    self.finish(slot, code);
                    continue;
                }
            };
            target = match term {
                Term::Shard { shard, .. } | Term::Starting { shard, .. } => Some(shard),
                Term::Pty { .. } => None,
            };
            if !matches!(term, Term::Starting { spawning: None, .. }) {
                self.sessions
                    .get_mut(&slot)
                    .unwrap()
                    .launch
                    .env
                    .remove(hibernation::DRAFT);
            }
            // Relaunched with the settings now in force, not those of the host that died.
            self.rehost(slot, control, term, self.host.model, false);
            eprintln!(
                "lightd: {} restarted: its host exited with status {code}",
                self.sessions[&slot].label()
            );
        }
    }
}

/// Starts a dedicated host for a session on its own PTY, with its control socket at `control`.
fn dedicated(host: &Host, launch: &Prepared, argv: &[String], control: PathBuf) -> io::Result<(Control, Term)> {
    let command = host.command(launch, argv, &control)?;
    let pty = Pty::spawn(command, launch.size)?;
    let events = host::events(control.clone())?;
    Ok((Control::new(control.clone(), None)?, Term::Pty { pty, control, events }))
}

/// Why a session did not start, as its client reads it.
fn launch_error(error: &io::Error) -> String {
    if reserve::out_of_descriptors(error) {
        OUT_OF_DESCRIPTORS.into()
    } else {
        format!("could not launch Pi host: {error}")
    }
}

/// Pi's session display name, from the last `--name NAME` or `-n NAME` before any `--`.
fn name(argv: &[String]) -> Option<String> {
    // Pi keeps the last one.
    let mut name = None;
    let mut args = argv.iter().take_while(|arg| *arg != "--");
    while let Some(arg) = args.next() {
        if arg == "--name" || arg == "-n" {
            name = args.next().cloned().or(name);
        }
    }
    name
}

/// A duration in milliseconds from the environment, or `default` when unset or not a positive number.
fn env_ms(key: &str, default: Duration) -> Duration {
    match std::env::var(key) {
        Ok(value) => match value.parse() {
            Ok(millis) if millis > 0 => Duration::from_millis(millis),
            _ => {
                eprintln!("lightd: ignoring {key}={value:?}: expected a positive number of milliseconds");
                default
            }
        },
        Err(_) => default,
    }
}

/// A flag variable lightd reads at start (`true`, `false`, `1`, `0`), on when unset or not one of those.
fn env_flag(key: &str) -> bool {
    match std::env::var(key) {
        Ok(value) => config::parse_flag(&value).unwrap_or_else(|| {
            eprintln!("lightd: ignoring {key}={value:?}: expected true or false");
            true
        }),
        Err(_) => true,
    }
}

/// When sessions hibernate: after `crate::hibernate`'s idle times, which `LIGHT_HIBERNATE_IDLE_MS` and
/// `LIGHT_HIBERNATE_ERRORED_MS` override so tests need not wait hours.
fn hibernate_thresholds() -> crate::hibernate::Thresholds {
    crate::hibernate::Thresholds {
        idle: env_ms("LIGHT_HIBERNATE_IDLE_MS", crate::hibernate::IDLE),
        errored: env_ms("LIGHT_HIBERNATE_ERRORED_MS", crate::hibernate::ERRORED),
    }
}

fn size(frame: &Value) -> Result<Size, String> {
    let size: Size = serde_json::from_value(frame.clone()).map_err(|_| "invalid terminal size")?;
    if !size.valid() {
        return Err("invalid terminal size".into());
    }
    Ok(size)
}

/// Whether the terminal at `path` has hung up: gone, or still there with nothing on its other side. Only a character
/// device under /dev is opened to check; anything else, or anything that cannot be checked, counts as open.
fn hung_up(path: &Path) -> bool {
    use std::os::unix::fs::{FileTypeExt, OpenOptionsExt};
    if !path.starts_with("/dev/") {
        return false;
    }
    let gone = |error: io::Error| matches!(error.raw_os_error(), Some(libc::ENOENT | libc::ENXIO | libc::EIO));
    match fs::metadata(path) {
        Ok(metadata) if metadata.file_type().is_char_device() => {}
        Ok(_) => return false,
        Err(error) => return gone(error),
    }
    let tty = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
        .open(path);
    match tty {
        Ok(tty) if unsafe { libc::isatty(tty.as_raw_fd()) } == 1 => {
            let mut poll = libc::pollfd {
                fd: tty.as_raw_fd(),
                events: libc::POLLOUT,
                revents: 0,
            };
            let ready = unsafe { libc::poll(&mut poll, 1, 0) };
            ready == 1 && poll.revents & libc::POLLHUP != 0
        }
        Ok(_) => false,
        Err(error) => gone(error),
    }
}

#[cfg(test)]
mod log_tests {
    use super::trim_log;
    use std::io::{Read, Seek, SeekFrom, Write};

    #[test]
    fn a_log_over_its_limit_keeps_its_newest_whole_lines() {
        let dir = std::env::temp_dir().join(format!("light-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("lightd.log");
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        for n in 0..1000 {
            writeln!(file, "line {n:04} of the log").unwrap();
        }
        assert!(file.metadata().unwrap().len() > 10_000);
        assert!(trim_log(&mut file, 4000));
        let after = file.metadata().unwrap().len();
        assert!(after <= 2048, "{after}");
        let mut text = String::new();
        file.seek(SeekFrom::Start(0)).unwrap();
        file.read_to_string(&mut text).unwrap();
        assert!(text.starts_with("line "), "{text:?}");
        assert!(text.ends_with("line 0999 of the log\n"), "{text:?}");
        // A log under its limit is left alone.
        assert!(!trim_log(&mut file, 4000));
        assert_eq!(file.metadata().unwrap().len(), after);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod hung_up_tests {
    use super::hung_up;
    use std::ffi::CStr;
    use std::path::{Path, PathBuf};

    #[test]
    fn a_terminal_hangs_up_once_its_other_side_closes() {
        let (mut master, mut slave) = (-1, -1);
        use std::ptr::null_mut;
        assert_eq!(
            unsafe { libc::openpty(&mut master, &mut slave, null_mut(), null_mut(), null_mut()) },
            0
        );
        // Kept from processes other tests spawn meanwhile, which would hold the other side open.
        for fd in [master, slave] {
            assert_eq!(unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) }, 0);
        }
        let path = PathBuf::from(unsafe { CStr::from_ptr(libc::ttyname(slave)) }.to_str().unwrap());
        assert!(!hung_up(&path), "a terminal with its other side open");
        unsafe { libc::close(master) };
        // Still held, as by a stopped client, but nothing will read or write its other side. A process another
        // test spawned between openpty and FD_CLOEXEC can hold the other side open until it exits, so this waits.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !hung_up(&path) {
            assert!(
                std::time::Instant::now() < deadline,
                "a terminal whose other side closed"
            );
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        unsafe { libc::close(slave) };
        assert!(hung_up(Path::new("/dev/light-no-such-terminal")));
        // What is not a terminal, or not a device, cannot say; the session keeps its terminal.
        assert!(!hung_up(Path::new(env!("CARGO_MANIFEST_PATH"))));
        assert!(!hung_up(Path::new("/light-no-such-terminal")));
    }
}
