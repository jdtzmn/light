import { createServer } from 'node:net';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { ActivityFeed, busyState, settled } from './activity-feed.mjs';
import { BackgroundWork, leaveTool } from './background-work.mjs';
import { Collector } from './idle-collect.mjs';
import { installWrapsOn, logMissing, PATCHES } from './patcher/index.mjs';
import { followProgramResume } from './program-resume.mjs';
import { QUIT_TIMEOUT, describeQuitHang, trackingEvents } from './quit-watch.mjs';

// What Pi's stop() writes to give the terminal back that nap holds back, so the last frame stays: it leaves the
// alternate screen and shows the cursor. Only these exact sequences, only while nap() stops the renderer.
export const LEAVE_ALT_SCREEN = '\x1b[?1049l';
export const SHOW_CURSOR = '\x1b[?25h';
// Why a napped host woke itself, in the order that wins when several are true: what lightd logs, and whether it counts
// as the pane having something to draw (a render or widget request with nothing behind it does not).
const WAKE_RANK = { render: 0, widget: 1, notice: 2, agent: 3, dialog: 4 };
// How long a submit counts as busy on its own. One that never settles (an extension command that waits for ever, or a
// call whose frame a cut-off dropped before it could count down) must not keep the session busy for ever: the host
// repeats its busy word while it holds, so lightd's lease would never run out.
export const SUBMIT_HOLD_MS = 30 * 60_000;
// A load-time check of what naming a hung quit's extensions relies on in Pi.
const QUIT_UNNAMED =
  "Light can't track extension events in this Pi version (ExtensionRunner#emit is missing): a quit that hangs is still ended, but its log line can't name the extension";

const RESUME_UNREPORTED =
  "Light can't tell the terminal how to resume sessions in this Pi version (its ProgramResumeReporter is missing): a restarted terminal does not bring them back";

// Owns one InteractiveMode's renderer lifecycle. Napping stops only the view: the mode stays
// subscribed to the session, so the agent loop, extensions and dialogs keep their normal paths.
// Whether two widget settings ([content, options]) show the same: text lines only; anything else counts as different.
function sameWidget(a, b) {
  if (!a || !Array.isArray(a[0]) || !Array.isArray(b[0])) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

// pi-tui's mark for where the cursor goes (tui.js CURSOR_MARKER), which a line keeps until it is drawn.
const CURSOR_MARKER = '\x1b_pi:c\x07';
// The sequences pi-tui draws an image row with (terminal-image.js, whose isImageLine pi-tui does not export).
const IMAGE_PREFIXES = ['\x1b_G', '\x1b]1337;File='];

// The rows a renderer last drew to the screen, top to bottom: what a hibernated pane shows, dimmed, until a key
// reopens it (src/broker/hibernation.rs). Images are left out, as lightd draws the rows as text.
export function screenLines(renderer) {
  let lines = [];
  if (typeof renderer?.getScreenLines === 'function') lines = renderer.getScreenLines();
  else if (Array.isArray(renderer?.previousLines)) {
    const top = renderer.previousViewportTop ?? 0;
    const height = renderer.previousHeight > 0 ? renderer.previousHeight : (renderer.terminal?.rows ?? 24);
    lines = renderer.previousLines.slice(top, top + height);
  }
  return lines.map(line =>
    typeof line !== 'string' || IMAGE_PREFIXES.some(prefix => line.includes(prefix))
      ? ''
      : line.replaceAll(CURSOR_MARKER, ''),
  );
}

// At most `max` code points (never half a surrogate pair, which serde_json would reject), with an ellipsis if cut.
export function clip(text, max) {
  const points = Array.from(text);
  return points.length > max ? `${points.slice(0, max).join('')}…` : text;
}

export class HostController {
  renderer = 'starting';
  serial = Promise.resolve();

  // Plugin widgets by key, as set: napping disposes their views and wake rebuilds them from these.
  widgets = new Map();

  // Open `events` streams to the broker: each hears every line the host emits until it exits, not just while it
  // starts, because session file claims use the same stream.
  events = new Set();
  // A problem to report once a listener connects (the broker logs it).
  warning = undefined;
  // How many extensions Pi has begun loading as it starts, and the latest, for the client's spinner.
  loaded = 0;
  step = undefined;
  // Where a step goes: the dedicated host's `events` stream; the shard hosts pass it to their `wait`.
  progress = step => this.emit({ progress: step });

  // What the session is doing, told to lightd as it changes (host/activity-feed.mjs); the shard hosts pass `activity`
  // on to their `wait`.
  feed = new ActivityFeed(this);
  activity = snapshot => this.emit({ activity: snapshot });

  // How the terminal resumes the session, as Pi last reported it (host/program-resume.mjs): { command }, the command null
  // when there is nothing to resume, or undefined before the first report. The shard hosts pass it to their `wait`.
  programResume = undefined;
  tellProgramResume = programResume => this.emit({ programResume });
  // lightd asked for the quit under way, rather than the user.
  endedByLight = false;

  // Collects the old view's memory after a nap; the shared host swaps in one that waits for the shard to be idle.
  collector = new Collector();
  cancelCollect = undefined;

  // Broker notices for whoever is looking, held while the view is not drawn.
  notices = [];
  // The file a hibernated session's last host saved its unsent draft to (src/broker/hibernation.rs), set by the host
  // from LIGHT_DRAFT_FILE: the draft goes into the editor before Pi reads any key, and the file once Pi is ready.
  draftFile = undefined;
  // The frame on screen when the session napped, which releasing the view forgets: what it shows if it hibernates.
  napFrame = undefined;

  // Tells lightd about a problem with Pi's terminal handling, once per lightd; the shared host logs it itself.
  warn = text => {
    this.warning = text;
    this.emit({ warning: text });
  };
  // Whether a nap left the alternate screen on, which only the host can leave (see quit()).
  holdingScreen = false;
  // A line for lightd's log, each time: the shard hosts write it to their stderr, which is lightd's.
  log = text => this.emit({ log: `host ${process.pid}: ${text}` });
  // Whether the process is this session's alone (the dedicated host), so its signals are the session's.
  ownsSignals = false;
  // Set once Pi's own quit has begun (see watchQuit()); its status is then `stopped`/`quitting`.
  quitWatch = undefined;
  // The code the session exits with when Light ended a quit that hung; the hosts' exit paths read it.
  exitCode = undefined;
  // Why, in that case: the phase it hung in and the extensions that may hold it, for lightd's line on the session's end
  // (end-reason.mjs). The dedicated host says it on its events stream; the shard hosts put it in their exit report.
  ended = reason => this.emit({ end: reason });

  // Agent events and extension loads seen, so a host can tell a session that is moving from one that is stuck; and
  // the tool calls running and model requests in flight (a turn's until its reply ends, or a compaction's), which may
  // be quiet for as long as their work takes.
  progressed = 0;
  toolsRunning = 0;
  awaitingModel = false;
  agentRunning = false;
  compacting = false;

  // Calls of the session's own that submit a message or run an extension command, and may not reach the agent for a
  // while: each one's start, until it settles, for SUBMIT_HOLD_MS at most.
  submits = new Map();
  get submitting() {
    const now = Date.now();
    for (const [call, since] of this.submits) {
      if (now - since < SUBMIT_HOLD_MS) continue;
      this.submits.delete(call);
      this.log(`a submit has not settled in ${SUBMIT_HOLD_MS / 60_000} min; no longer counted as busy`);
    }
    return this.submits.size;
  }
  submitWatched = new WeakSet();
  leaveTool = leaveTool;

  // What the session has going outside the agent's turn that ending the host would lose (host/background-work.mjs).
  work = new BackgroundWork(
    () => this.feed.sync(),
    text => this.log(text),
  );

  // Follows the session the mode shows: its submits, and the work it leaves running. After a /new or /resume the feed
  // calls it before the new session's extensions hear session_start, as Pi asks to draw first.
  watchSession(session) {
    if (!session) return;
    logMissing(this.work.watch(session), this.warn);
    if (this.submitWatched.has(session)) return;
    this.submitWatched.add(session);
    logMissing(installWrapsOn([PATCHES.countSubmits], session, this), this.warn);
  }

  // Counts a submit (host/patches/count-submits.mjs) until it has given the message to the agent (a turn then shows as
  // streaming) or failed: the function returned, called once it has.
  submitStarted() {
    const call = {};
    this.submits.set(call, Date.now());
    this.feed.sync();
    return () =>
      setImmediate(() => {
        this.submits.delete(call);
        this.feed.sync();
      });
  }

  // While napped, why the host woke itself and the notices Pi raised that the wake's rebuild of the transcript would
  // drop. `settling` covers nap() and wake()'s own render requests, which are not Pi asking to draw.
  woke = undefined;
  wakeReason = undefined;
  wakePending = false;
  settling = false;
  missed = [];
  watched = new WeakSet();
  statuses = new Map();

  // The wraps of this session's mode (host/patches/): a napped pane wakes for what would change it, keeps what its
  // rebuilt transcript would drop, and its quit is bounded. Each calls back into the methods below.
  attach(mode) {
    if (this.mode) return;
    this.mode = mode;
    this.restoreDraft(mode);
    // Pi draws nothing while its renderer is stopped, silently; a request to draw is what asks a napped pane to wake.
    // The mode swaps its renderer when it switches between fullscreen and inline, so each is watched as it is mounted.
    this.watchRenderer();
    const { mountWatchesRenderer, noticesWhileNapped, unchangedStatusStaysNapped, widgetsWhileNapped } = PATCHES;
    const { keepLaunchNotices, countAgentEvents, watchQuit } = PATCHES;
    installWrapsOn(
      [
        mountWatchesRenderer,
        noticesWhileNapped,
        unchangedStatusStaysNapped,
        widgetsWhileNapped,
        keepLaunchNotices,
        countAgentEvents,
      ],
      mode,
      this,
    );
    this.feed.start();
    this.watchSession(mode.session);
    const tell = command => {
      this.programResume = { command };
      this.tellProgramResume(this.programResume);
    };
    if (!followProgramResume(mode.programResume, tell, () => this.endedByLight)) {
      // Else Pi would write reports of its own, sealed with the placeholder.
      mode.programResume = undefined;
      this.warn(RESUME_UNREPORTED);
    }
    logMissing(installWrapsOn([watchQuit], mode, this), this.warn);
  }

  // A warning, error or status line, drawn by show(): while napped it wakes the pane, and is kept for after the wake's
  // rebuild of the transcript, as it is not in the session.
  showNotice(show) {
    if (this.renderer !== 'napped') return show();
    const before = this.mode.chatContainer.children.length;
    this.wakeFor('notice');
    const result = show();
    this.missed.push(...this.mode.chatContainer.children.slice(before));
    return result;
  }

  // An extension status set by set(). One set to the text it already has changes nothing, so it does not wake a napped
  // pane: an extension may re-set its status every second. Text that differs does wake, so no status shows stale.
  settingStatus(key, text, set) {
    const same = this.statuses.get(key) === text;
    if (text === undefined) this.statuses.delete(key);
    else this.statuses.set(key, text);
    this.statusOnly = same && this.renderer === 'napped';
    try {
      return set();
    } finally {
      this.statusOnly = false;
    }
  }

  // An extension widget set, or cleared (content undefined): recorded, and whether Pi should draw it now. Setting what
  // a widget already shows, or clearing one that is not there, changes nothing, however often an extension does it.
  // (A widget given as a function cannot be compared, so it counts as changed.) A napped pane draws none, and wakes
  // for one that changed.
  settingWidget(key, content, options) {
    if (this.replayingWidgets) return true;
    const same = content === undefined ? !this.widgets.has(key) : sameWidget(this.widgets.get(key), [content, options]);
    if (content === undefined) this.widgets.delete(key);
    else this.widgets.set(key, [content, options]);
    if (same && this.renderer === 'napped') return false;
    if (this.renderer !== 'napped') return true;
    this.wakeFor('widget');
    return false;
  }

  clearingWidgets() {
    if (!this.replayingWidgets) this.widgets.clear();
  }

  // The recorded widgets drawn again as a pane wakes, or taken out of the view and not the record as it naps.
  showWidgets() {
    this.replayWidgets(() => {
      for (const [key, args] of this.widgets) this.mode.setExtensionWidget(key, ...args);
    });
  }

  hideWidgets() {
    this.replayWidgets(() => this.mode.clearExtensionWidgets());
  }

  replayWidgets(run) {
    this.replayingWidgets = true;
    try {
      run();
    } finally {
      this.replayingWidgets = false;
    }
  }

  // An agent event, handled by handle(): it wakes a napped pane and is counted.
  agentEvent(event, handle) {
    this.progressed++;
    this.wakeFor('agent');
    if (event.type === 'tool_execution_start') this.toolsRunning++;
    if (event.type === 'tool_execution_end') this.toolsRunning = Math.max(0, this.toolsRunning - 1);
    // Until the reply ends. A retry Pi schedules after agent_end waits its delay with no event and none of these set.
    if (event.type === 'agent_start') this.agentRunning = true;
    if (event.type === 'agent_end') this.agentRunning = false;
    if (event.type === 'turn_start') this.awaitingModel = true;
    if ((event.type === 'message_end' && event.message?.role === 'assistant') || event.type === 'agent_end')
      this.awaitingModel = false;
    if (event.type === 'compaction_start' || event.type === 'compaction_end')
      this.compacting = event.type === 'compaction_start';
    // The run and everything it set going is over; a count that missed its end must not hold the session busy.
    if (event.type === 'agent_settled') {
      settled(this);
      // Pi clears its own flags after this event, and the deferred prompts it runs may start the next turn.
      setImmediate(() => this.feed.sync());
    }
    const result = handle();
    this.feed.sync();
    return result;
  }

  // Bounds Pi's quit, which can wait forever on an extension (quit-watch.mjs): past QUIT_TIMEOUT, or on ^C once Pi has
  // given the terminal back as plain Pi would take it, Light stops waiting. Pi's own quit then finishes as usual, so
  // it prints its resume hint and exits; if even that does not happen, the session ends without it.
  watchQuit() {
    // Whether lightd asked for this quit (quit()) rather than the user, as Pi's resume report goes by (program-resume.mjs).
    this.endedByLight = Boolean(this.quitting);
    if (this.quitWatch) return;
    const mode = this.mode;
    const stdin = process.stdin;
    const watch = { ended: false, stdin };
    this.quitWatch = watch;
    const released = new Promise(resolve => (watch.release = resolve));
    logMissing(installWrapsOn([PATCHES.releaseDispose], mode.runtimeHost, { released }), this.warn);
    const timeout = Number(process.env.LIGHT_QUIT_TIMEOUT) > 0 ? Number(process.env.LIGHT_QUIT_TIMEOUT) : QUIT_TIMEOUT;
    watch.timeout = timeout;
    watch.timer = setTimeout(
      () => this.endQuit(1, `Pi's quit did not finish in ${Math.round(timeout / 100) / 10}s`),
      timeout,
    );
    watch.timer.unref?.();
    // A cooked terminal makes ^C SIGINT, which ends plain Pi however its quit is going. A dedicated host's PTY does
    // that already; the shard hosts' terminals are streams, so see the ^C once Pi has turned raw mode off.
    watch.interrupt = data => {
      if (!stdin.isRaw && String(data).includes('\x03')) this.endQuit(130, '^C while Pi quit');
    };
    stdin.on('data', watch.interrupt);
    // pi-tui pauses stdin as it stops; keep reading, as the terminal does for the SIGINT that ends plain Pi.
    watch.resume = () => setImmediate(() => watch.ended || stdin.isRaw || stdin.resume());
    stdin.on('pause', watch.resume);
    // A dedicated host's ^C is a real SIGINT once Pi has given the PTY back; end through Pi's quit, as for the others,
    // and keep the handler so that more ^C cannot kill the host before Pi prints its resume hint.
    if (this.ownsSignals) process.on('SIGINT', () => this.endQuit(130, '^C while Pi quit'));
  }

  async endQuit(code, why) {
    const watch = this.quitWatch;
    if (!watch || watch.ended) return;
    watch.ended = true;
    clearTimeout(watch.timer);
    watch.stdin.off('data', watch.interrupt);
    watch.stdin.off('pause', watch.resume);
    const reason = `${why}: ${describeQuitHang(this.mode)}`;
    this.log(`${reason}; ending it`);
    // CR LF: the terminal is the raw session stream here (as the hosts' own messages are), where a lone LF keeps the column,
    // and Pi's resume hint, written next on the same line, would wrap.
    process.stderr.write(`\r\nlight: ${reason}; ending it\r\n`);
    this.exitCode = code;
    this.ended(reason);
    setTimeout(() => watch.closed || process.exit(code), 2 * watch.timeout).unref?.();
    await this.finishDispose(watch.timeout);
    watch.release();
  }

  // What Pi's dispose does after session_shutdown, which a released quit would skip: drop the session, so its cache
  // warmer and extension contexts stop with it (in a shared host they would outlive it), and let a refreshed login
  // finish saving, which Pi waits for so as not to lose a single-use OAuth token: the current runtime's and, since Pi
  // 1.11, those of runtimes a /new or /resume replaced. Each is safe to repeat.
  // A copy (host/patches/finish-dispose.mjs).
  async finishDispose(timeout) {
    const host = this.mode?.runtimeHost;
    try {
      (host?.session ?? this.mode?.session)?.dispose?.();
    } catch {}
    try {
      const current = host?.services?.modelRuntime?.settleCredentialWrites?.();
      const writes = [current, ...(host?.retiredCredentialWrites ?? [])].filter(write => write?.then);
      if (writes.length === 0) return;
      const settling = Promise.all(writes);
      let timer;
      await Promise.race([
        settling.catch(() => {}),
        new Promise(resolve => {
          timer = setTimeout(resolve, timeout);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    } catch {}
  }

  // The session is gone: nothing of its quit is left to bound.
  closeQuit() {
    if (!this.quitWatch) return;
    const watch = this.quitWatch;
    Object.assign(watch, { ended: true, closed: true });
    clearTimeout(watch.timer);
    watch.stdin.off('data', watch.interrupt);
    watch.stdin.off('pause', watch.resume);
  }

  drawing = false;

  watchRenderer() {
    const ui = this.mode.renderer;
    if (!ui || this.watched.has(ui)) return;
    this.watched.add(ui);
    // Each on its own: a Pi with no start() to wrap still wakes for draws.
    for (const patch of [PATCHES.startMarksDrawing, PATCHES.renderWakesNap])
      logMissing(installWrapsOn([patch], ui, this), this.warn);
  }

  // The renderer started (host/patches/start-marks-drawing.mjs): from here the terminal answers keys and queries, so
  // lightd lifts its hold on a moved session's input and its replies, and a dialog in session_start can be answered,
  // before init ends.
  startedDrawing() {
    this.drawing = true;
  }

  // Pi asked its renderer to draw (host/patches/render-wakes-nap.mjs).
  renderRequested() {
    if (!this.statusOnly) this.wakeFor('render');
    // A dialog opening or closing asks to draw.
    this.feed.sync();
  }

  // Something would change the screen: Pi asked to draw, a widget changed, an agent event or a notice arrived. A napped
  // host wakes at once (once its caller has unwound), and says why in its status, which lightd reads and logs.
  wakeFor(reason) {
    if (this.renderer !== 'napped' || this.settling || this.quitting) return;
    if (this.wakeReason === undefined || WAKE_RANK[reason] > WAKE_RANK[this.wakeReason]) this.wakeReason = reason;
    if (this.wakePending) return;
    this.wakePending = true;
    setImmediate(() => {
      this.wakePending = false;
      const reason = this.wakeReason;
      this.wakeReason = undefined;
      if (this.renderer !== 'napped' || this.quitting) return;
      const dialog = this.mode.ui.hasOverlay() || this.status().activity === 'blocked';
      void this.dispatch('wake', { woke: dialog ? 'dialog' : this.busy() ? 'agent' : reason });
    });
  }

  // Whether the agent has anything running or queued that will draw: not for the user to decide, so no nap.
  busy() {
    const { turn, tools, background } = busyState(this);
    return turn || tools > 0 || background > 0;
  }

  // Bytes of stdin Pi has read since it started, which lightd compares with what it wrote to decide that nothing it
  // sent is still on its way (see `relocation`). `count` wraps the stream whose 'data' events Pi's input comes from.
  inputBytes = 0;
  count(stdin) {
    this.stdin = stdin;
    // At the push, before a stream's decoder (pi-tui sets utf8) turns a character split between reads into one string.
    const push = stdin.push;
    stdin.push = function (chunk, ...rest) {
      if (chunk != null) self.inputBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      return push.call(this, chunk, ...rest);
    };
    const self = this;
  }

  // Why the session is not between turns, or undefined when it is. The agent's own work is `busy()`; what is added
  // is what ending the session would lose or change: a dialog, a draft, and a tree position that is only in memory.
  // An editor an extension put in Pi's place (setEditorComponent) is not one of them: see `draft`. Moving the session
  // to another host (src/relocate.rs) and demoting it (host/shared-host.mjs) both wait for this.
  // `draftKept`: whoever ends the session saves the draft (hibernation), so an unsent one does not hold it.
  notBetweenTurns({ draftKept = false } = {}) {
    const mode = this.mode;
    const session = mode?.session;
    if (this.renderer === 'starting' || !session) return 'the session is starting';
    if (this.quitting) return 'the session is quitting';
    this.watchSession(session);
    const { activity } = this.status();
    if (!['idle', 'error'].includes(activity)) return `the session is ${activity}`;
    if (this.busy()) return 'a turn is running';
    // Pi's external editor (Ctrl-G) stops its terminal and hands it to $EDITOR, with an empty prompt behind it. (A napped
    // session has released the terminal itself, and is not in that state.)
    if (this.renderer === 'awake' && mode.ui.ownsTerminal === false) return 'the terminal is in use by another program';
    if (mode.ui.hasOverlay() || mode.ui.getFocusedComponent() !== mode.editor) return 'a dialog is open';
    const draft = this.draft(mode.editor);
    if (draft === undefined) return "the editor an extension put in Pi's place does not say what is typed";
    if (!draftKept && draft !== '') return 'a draft is unsent';
    // Keys pi-tui has read but not yet delivered: half a bracketed paste, a lone escape waiting for its sequel.
    const keys = mode.ui.terminal?.stdinBuffer;
    if (keys && (keys.pasteMode || keys.getBuffer?.().length > 0 || keys.buffer?.length > 0))
      return 'input is half read';
    // Pi keeps the branch the user is on only in memory: a reopened session starts at the last entry.
    const manager = this.mode.sessionManager;
    if ((manager.getLeafId() ?? null) !== (manager.getEntries().at(-1)?.id ?? null))
      return 'the tree is on an earlier entry';
    return undefined;
  }

  // What is typed in the editor, or undefined if the editor cannot say. An extension's editor (pi-zentui's,
  // pi-image-view's) is Pi's EditorComponent: Pi reads what the user typed through its getText(), as it reads its own
  // editor's, and carries only that text across when one replaces another (setCustomEditorComponent). So when it is
  // empty, ending the session loses nothing the user typed; the extension puts its editor in again when the session
  // reopens. A getText that throws or answers something other than text is never taken for an empty editor.
  draft(editor) {
    try {
      const text = editor?.getText?.();
      return typeof text === 'string' ? text : undefined;
    } catch {
      return undefined;
    }
  }

  // lightd's `relocate` request (src/relocate.rs, Probe): whether the session can be ended now and opened again from
  // its file, and with what (`relaunch(file, model, thinkingLevel)` is set by the host). With `commit` and `sent`, the
  // bytes lightd has written to the session's stdin, it also ends the session in this same step if nothing it sent is
  // still unread: the check and the quit cannot be separated by a keystroke or an extension's message.
  relocation(request = {}) {
    const reply = this.relocationReply(request);
    // lightd reads 4096 bytes of an answer at most, and a longer reason is no use to anyone.
    for (const key of ['busy', 'reason']) if (typeof reply[key] === 'string') reply[key] = clip(reply[key], 300);
    return reply;
  }

  relocationReply(request) {
    // A repeated commit (lightd asks again when it heard nothing) is answered the same: the session has already quit.
    if (request.commit && this.relocated)
      return { ok: true, idle: true, committed: true, ...this.smallReply(this.relocated) };
    // Ending the host would lose what the session has running in it. Only lightd's moves wait for that: the shared
    // host's demote of a stalling session (`boundary()`) does not, or one dev server could leave its shard stalling for
    // good.
    // A session that hibernates (`hibernate`, the file lightd reads back) takes its draft along.
    const draftKept = typeof request.hibernate === 'string';
    const busy =
      this.notBetweenTurns({ draftKept }) ?? (busyState(this).tasks > 0 ? 'background work is running' : undefined);
    if (busy) return { ...this.status(), idle: false, busy };
    const file = this.mode.sessionManager.getSessionFile();
    if (!file || !this.relaunch) return { ...this.status(), idle: false, busy: 'the session has no file to resume' };
    const { model, thinkingLevel } = this.mode.session;
    const resume = { session: file, args: this.relaunch(file, model, thinkingLevel) };
    if (!request.commit) return { ...this.status(), idle: true, resume, input: this.inputBytes };
    if (request.sent !== this.inputBytes)
      return {
        ok: true,
        idle: false,
        busy: 'input is on its way',
        input: this.inputBytes,
        // Whether Pi is reading its stdin at all: lightd takes a count that stays behind as final only if so.
        flowing: this.stdin?.isPaused?.() !== true && this.stdin?.readableFlowing !== false,
      };
    // The reply is small, and whether it arrives at all does not matter: the host's exit says how to reopen it too
    // (`relocated`), and lightd takes that as the answer when the reply is lost, late or too big for its limit.
    if (draftKept) {
      const failed = this.saveForHibernation(request.hibernate);
      if (failed) return { ...this.status(), idle: false, busy: failed };
    }
    this.relocated = resume;
    this.onCommit?.(resume);
    this.emit({ relocated: resume });
    this.quit();
    return { ok: true, idle: true, committed: true, ...this.smallReply(resume) };
  }

  // Writes what lightd keeps of a session that hibernates (src/broker/hibernation.rs): the unsent draft, with pastes
  // expanded (the markers mean nothing to the next host), and the frame on screen. Says why if it could not.
  saveForHibernation(file) {
    const { editor, renderer } = this.mode;
    const frame = this.renderer === 'napped' ? (this.napFrame ?? []) : screenLines(renderer);
    try {
      // An editor an extension put in Pi's place may have no getExpandedText, or throw.
      const draft = editor.getExpandedText?.() ?? this.draft(editor) ?? '';
      writeFileSync(file, JSON.stringify({ draft, frame }), { mode: 0o600 });
      return undefined;
    } catch (error) {
      return `could not save the draft: ${error.message}`;
    }
  }

  // Puts the draft a hibernated session left (`draftFile`) into the editor, as Pi starts and before it reads a key: an
  // extension that replaces the editor later takes the text along (Pi's setCustomEditorComponent). Text typed first
  // stays, after the draft. The file goes in ready(), once the draft is in the session's editor.
  restoreDraft(mode) {
    if (!this.draftFile || this.draftPlaced) return;
    const editor = mode.editor ?? mode.defaultEditor;
    if (!editor) return;
    this.draftPlaced = true;
    let draft = '';
    try {
      draft = JSON.parse(readFileSync(this.draftFile, 'utf8')).draft ?? '';
    } catch (error) {
      this.warn(`hibernation: could not read the saved draft: ${error.message}`);
      // Kept: it may be all that is left of the draft.
      this.draftFile = undefined;
      return;
    }
    if (!draft) return;
    const typed = editor.getExpandedText?.() ?? editor.getText();
    editor.setText(`${draft}${typed}`);
  }

  forgetDraft(mode) {
    if (!this.draftFile) return;
    // Pi had no editor at attach: put the draft in now.
    this.restoreDraft(mode);
    if (!this.draftPlaced || !this.draftFile) return;
    rmSync(this.draftFile, { force: true });
    this.draftFile = undefined;
  }

  // lightd reads at most 4096 bytes of an answer: a resume that may not fit is left to the host's exit, which carries it.
  // The whole committed answer is measured, not only the resume. Invariant: lightd treats an answer over its limit as
  // "did not quit", so a committed answer must never be that large (it leaves the resume out and lightd gets it from
  // the exit).
  smallReply(resume) {
    const reply = { ok: true, idle: true, committed: true, resume };
    return Buffer.byteLength(`${JSON.stringify(reply)}\n`) < 3500 ? { resume } : {};
  }

  // Pi is about to load the extension at file; only the start's loads are progress, not a /reload.
  loading(file) {
    this.progressed++;
    if (this.renderer !== 'starting') return;
    this.step = { index: ++this.loaded, name: extensionName(file) };
    this.progress(this.step);
  }

  ready(mode) {
    if (mode === this.mode && this.renderer === 'starting') {
      this.renderer = 'awake';
      this.feed.sync();
    }
    if (mode === this.mode) this.forgetDraft(mode);
    if (mode === this.mode && !trackingEvents(mode.session?.extensionRunner)) this.warn(QUIT_UNNAMED);
    this.showNotices();
  }

  notice(text) {
    this.notices.push(text);
    this.showNotices();
    return this.status();
  }

  // Shown as Pi shows its own warnings; like them they are not in the session, so a wake drops them.
  showNotices() {
    if (this.renderer !== 'awake') return;
    for (const text of this.notices.splice(0)) this.mode.showWarning(text);
  }

  // What Pi's program status says the session is doing: idle, working, blocked or error.
  programActivity() {
    const status = this.mode?.programStatus.currentStatus();
    return { status, quitting: Boolean(this.quitWatch), activity: this.activityOf(status) };
  }

  // Pi stops drawing and following the agent as its quit begins, so its own status says what it was doing then.
  activityOf(status) {
    if (this.quitWatch) return 'quitting';
    return !status ? 'idle' : status.state === 'done' ? 'idle' : status.state;
  }

  status(reason) {
    const { status, activity, quitting } = this.programActivity();
    reason ??= activity === 'blocked' || activity === 'error' ? status.message : undefined;
    return {
      ok: true,
      renderer: quitting ? 'stopped' : this.renderer,
      ...(this.drawing ? { drawing: true } : {}),
      activity,
      ...(reason ? { reason } : {}),
      ...(this.woke ? { woke: this.woke } : {}),
      feed: this.feed.current(),
    };
  }

  refuse(reason) {
    return { ...this.status(), ok: false, reason };
  }

  async nap() {
    const mode = this.mode;
    if (this.quitWatch || mode.isShuttingDown) return this.refuse('shutting down');
    if (this.renderer === 'napped') return this.status();
    if (this.renderer !== 'awake') return this.refuse('renderer is starting');
    this.renderer = 'napped';
    this.woke = undefined;
    this.settling = true;
    // The last frame stays on screen, as drawn: a napped pane looks the same as an awake one.
    this.stopKeepingScreen();
    // Keep the PTY quiet: stop() restores the terminal, then nothing reaches it until wake.
    this.muteOutput();
    this.watchResize();
    this.discardInput();
    this.hideWidgets();
    // Releasing the view forgets the frame; a session that hibernates from a nap shows it.
    this.napFrame = screenLines(mode.renderer);
    this.releaseView();
    // Collect once the current render and event stacks have unwound, so the old view is unreachable.
    this.cancelCollect = this.collector.request();
    this.settling = false;
    // A worker's stdout reaches the host after a reply would, so reply once stop()'s restore has gone out.
    await this.flushOutput();
    return this.status();
  }

  // Pi's stop() restores the terminal, including a return from the alternate screen to the shell's, which would blank
  // the pane. Withhold that and the cursor, so the terminal keeps the last frame until a wake or a resize.
  stopKeepingScreen() {
    const { ui } = this.mode;
    // stop() also clears the program status (OSC 7501), by which a terminal shows Pi's icon and state on the tab. With
    // this unset it does not, as stop() leaves it anyway; start() asks the terminal again and reports the status anew.
    // The client clears it when the session leaves the terminal (src/client_terminal.rs).
    ui.terminal.programStatusSupported = false;
    const fullscreen = ui.mode === 'fullscreen';
    const write = ui.terminal.write;
    let left = false;
    ui.terminal.write = function (data) {
      if (typeof data === 'string') {
        left ||= data.includes(LEAVE_ALT_SCREEN);
        data = data.replaceAll(LEAVE_ALT_SCREEN, '').replaceAll(SHOW_CURSOR, '');
      }
      return write.call(this, data);
    };
    try {
      ui.stop({ preserveScreen: true });
    } finally {
      ui.terminal.write = write;
    }
    this.holdingScreen = left;
    // A Pi that stops differently would go back to a blank pane without a word; make that visible in lightd's log.
    if (fullscreen && !left)
      this.warn('nap: Pi did not leave the alternate screen on stop, so the napped pane is not held');
  }

  // A pane resized while napped cannot show the frame: it was cropped or padded, and the view is not kept to redraw it.
  watchResize() {
    if (!this.holdingScreen) return;
    const { columns, rows } = process.stdout;
    this.napResize = () => {
      if (process.stdout.columns === columns && process.stdout.rows === rows) return;
      this.writes[0].call(process.stdout, '\x1b[2J');
    };
    process.stdout.on('resize', this.napResize);
  }

  unwatchResize() {
    if (!this.napResize) return;
    process.stdout.off('resize', this.napResize);
    this.napResize = undefined;
  }

  // Drop everything that only exists to draw the transcript; wake rebuilds it from the session.
  releaseView() {
    const mode = this.mode;
    mode.chatContainer.clear();
    // Container.clear() keeps childLines, which still holds the old children and their lines.
    const forget = component => {
      if (!component || !('childLines' in component)) return;
      component.childLines = undefined;
      for (const child of component.children) forget(child);
    };
    forget(mode.renderer);
    forget(mode.fullscreenLayoutRoot);
    mode.renderer.resetRenderState();
    if ('lastDocument' in mode.renderer) mode.renderer.lastDocument = [];
    mode.ui.invalidate();
  }

  wake(woke) {
    if (this.quitWatch) return this.refuse('shutting down');
    if (this.renderer === 'awake') return this.status();
    if (this.renderer !== 'napped') return this.refuse('renderer is starting');
    this.settling = true;
    try {
      return this.rebuild(woke);
    } finally {
      this.settling = false;
    }
  }

  rebuild(woke) {
    const mode = this.mode;
    this.woke = woke;
    // The view is about to be rebuilt, so there is nothing left to free.
    this.cancelCollection();
    this.unwatchResize();
    // handleEvent kept the live assistant message and its tool rows while napped; keep them.
    const live = mode.streamingComponent ? [...mode.pendingTools] : [];
    // Pi's rebuildChatFromMessages, with launch notices first: the transcript spaces itself from them as at launch.
    // A copy (host/patches/rebuild-chat.mjs).
    mode.chatContainer.clear();
    for (const notice of this.launchNotices ?? []) mode.chatContainer.addChild(notice);
    mode.renderSessionEntries(mode.sessionManager.buildContextEntries());
    if (mode.streamingComponent) mode.chatContainer.addChild(mode.streamingComponent);
    for (const [id, component] of live) {
      if (mode.pendingTools.has(id)) continue;
      mode.pendingTools.set(id, component);
      mode.chatContainer.addChild(component);
    }
    this.restoreInput();
    this.restoreOutput();
    this.holdingScreen = false;
    this.renderer = 'awake';
    this.napFrame = undefined;
    this.showWidgets();
    this.startTerminal();
    // What Pi showed while napped, after the transcript it belongs below.
    for (const component of this.missed.splice(0)) mode.chatContainer.addChild(component);
    mode.updatePendingMessagesDisplay();
    this.showNotices();
    this.redraw();
    return this.status();
  }

  // Withdraw the collection a nap asked for: a wake rebuilds the view, and a closed session has none to free.
  cancelCollection() {
    this.cancelCollect?.();
    this.cancelCollect = undefined;
  }

  // Terminal setup as Pi's switchTuiMode restarts it: alternate screen, keyboard protocol, paste, progress.
  // A copy (host/patches/start-terminal.mjs).
  startTerminal() {
    const mode = this.mode;
    mode.ui.start();
    mode.themeController.rebindTui();
    mode.rebindExtensionTerminalInputListeners();
    if (mode.settingsManager.getShowTerminalProgress() && (mode.session.isStreaming || mode.session.isCompacting)) {
      mode.ui.terminal.setProgress(true);
    }
  }

  // A client back from a suspend reset its terminal's modes for the shell, so set them up again.
  resume() {
    if (this.renderer !== 'awake') return;
    this.mode.ui.stop({ preserveScreen: true });
    this.startTerminal();
    this.redraw();
  }

  redraw() {
    if (this.renderer !== 'awake') return;
    // The broker resizes the PTY just before asking; its SIGWINCH may not have landed yet.
    const [columns, rows] = process.stdout.getWindowSize?.() ?? [];
    if (columns && (columns !== process.stdout.columns || rows !== process.stdout.rows)) {
      Object.assign(process.stdout, { columns, rows });
      process.stdout.emit('resize');
    }
    this.mode.ui.invalidate();
    this.mode.ui.requestRender(true);
  }

  muteOutput() {
    this.writes = [process.stdout.write, process.stderr.write];
    for (const stream of [process.stdout, process.stderr]) {
      stream.write = (_chunk, encoding, callback) => {
        (typeof encoding === 'function' ? encoding : callback)?.();
        return true;
      };
    }
  }

  // Resolves once the muted streams have written out what they took before the mute.
  flushOutput() {
    const streams = [process.stdout, process.stderr];
    return Promise.all(
      streams.map((stream, i) => new Promise(resolve => this.writes[i].call(stream, '', () => resolve()))),
    );
  }

  restoreOutput() {
    if (!this.writes) return;
    [process.stdout.write, process.stderr.write] = this.writes;
    this.writes = undefined;
  }

  // Raw mode stops the PTY echoing keystrokes; stale keys cannot target a view that is not shown.
  discardInput() {
    this.wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode?.(true);
    this.napInput = () => {};
    process.stdin.on('data', this.napInput);
    process.stdin.resume();
  }

  restoreInput() {
    if (!this.napInput) return;
    process.stdin.off('data', this.napInput);
    process.stdin.setRawMode?.(this.wasRaw);
    process.stdin.pause();
    this.napInput = undefined;
  }

  quit() {
    if (this.quitting) return this.status();
    this.quitting = true;
    const result = this.status();
    if (this.renderer === 'napped') {
      // shutdown() stops the renderer again and prints the resume hint, so give it the terminal back; the hint belongs
      // on the shell's screen, which Pi thinks it is already on, so leave the alternate screen first.
      this.unwatchResize();
      this.restoreInput();
      this.restoreOutput();
      if (this.holdingScreen) process.stdout.write(LEAVE_ALT_SCREEN + SHOW_CURSOR);
      this.holdingScreen = false;
    }
    setImmediate(() => (this.mode ? void this.mode.shutdown() : process.exit(0)));
    return result;
  }

  dispatch(op, request = {}) {
    const run = () => {
      switch (op) {
        case 'claimed':
          this.claims?.verdict(request);
          return this.status();
        case 'notice':
          return this.notice(String(request.text));
        case 'status':
          return this.status();
        case 'redraw':
          this.resume();
          return this.status();
        case 'nap': {
          if (this.renderer !== 'awake') return this.nap();
          const { ui, editor } = this.mode;
          if (
            !ui.ownsTerminal ||
            ui.getFocusedComponent() !== editor ||
            ui.hasOverlay() ||
            this.status().activity === 'blocked'
          ) {
            return this.refuse('waiting for terminal UI');
          }
          // Whatever would draw is Pi's business; a retry waiting out its delay after agent_end has no event but is
          // the session's own state.
          if (this.busy() || this.status().activity === 'working') return this.refuse('agent is working');
          return this.nap();
        }
        case 'relocate':
          return this.relocation(request);
        case 'wake':
        case 'focus':
          return this.wake(request.woke);
        case 'quit':
          return this.quit();
        default:
          return this.refuse(`unknown op ${op}`);
      }
    };
    const result = this.serial.then(run);
    this.serial = result.catch(() => {});
    return result;
  }

  listen(path) {
    rmSync(path, { force: true });
    const server = createServer(socket => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.on('data', async chunk => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end === -1) return;
        socket.removeAllListeners('data');
        let reply;
        try {
          const request = JSON.parse(buffer.slice(0, end));
          if (request.op === 'events') return this.listenEvents(socket);
          reply = await this.dispatch(request.op, request);
        } catch (error) {
          reply = { ...this.status(), ok: false, reason: error.message };
        }
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    server.unref();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve(server));
    });
  }

  // The broker's events stream: one JSON line per event, open until the host exits. A listener that comes late
  // hears the warning and the latest step, not every one it missed.
  listenEvents(socket) {
    this.events.add(socket);
    this.opened?.();
    // Like the server, the stream alone does not keep the host running.
    socket.unref();
    socket.on('close', () => this.events.delete(socket));
    socket.on('error', () => {});
    if (this.warning) socket.write(`${JSON.stringify({ warning: this.warning })}\n`);
    if (this.step && this.renderer === 'starting') socket.write(`${JSON.stringify({ progress: this.step })}\n`);
    // Nothing to say while the session starts: its first snapshot goes out once it runs (see ActivityFeed.sync).
    if (this.programResume) socket.write(`${JSON.stringify({ programResume: this.programResume })}\n`);
    const activity = this.feed.current();
    if (activity) socket.write(`${JSON.stringify({ activity })}\n`);
  }

  // Resolves once an events stream is open, or after ms without one.
  eventsOpened(ms) {
    if (this.events.size > 0) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(resolve, ms);
      this.opened = () => {
        clearTimeout(timer);
        this.opened = undefined;
        resolve();
      };
    });
  }

  // Lost when no stream is open: claims check for one first.
  emit(event) {
    const line = `${JSON.stringify(event)}\n`;
    for (const socket of this.events) socket.write(line);
  }
}

// What the spinner calls an extension: its package, else its file or (for an index file) its directory.
export function extensionName(file) {
  const parts = file.split('/');
  const modules = parts.lastIndexOf('node_modules');
  if (modules !== -1 && parts[modules + 1]) {
    const scope = parts[modules + 1].startsWith('@');
    return parts.slice(modules + 1, modules + (scope ? 3 : 2)).join('/');
  }
  const name = basename(file).replace(/\.[cm]?[jt]sx?$/, '');
  if (name !== 'index') return name;
  let dir = dirname(file);
  while (['dist', 'src', 'lib', 'build'].includes(basename(dir))) dir = dirname(dir);
  return basename(dir) || name;
}
