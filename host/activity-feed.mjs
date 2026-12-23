// What a session is doing, as the host knows it, for lightd's idle detection (src/idle.rs).
//
// Terminal output cannot tell a working session from one whose extension rewrites its status text every second, so
// the host says. Each time the state changes it sends one numbered snapshot:
//
//   {"activity": {v: 1, epoch, seq, turn, tools, background, blocked, errors}}
//
// - `epoch` names this host process and `seq` counts its snapshots from 1, so lightd sees a snapshot it missed (a jump)
//   or that came late, and asks for the state again: `status` carries the latest as `feed`.
// - `turn` is the agent mid-turn (streaming, compacting, retrying or a message queued), `tools` the tool calls
//   running, `background` the commands the user started and Pi still runs, `blocked` a dialog or overlay waiting for the
//   user, `errors` how many times the session errored: a rise is an error.
// - Snapshots are whole, so one that is lost is repaired by the next. A host that sends none (one from before this)
//   is read by its output instead; lightd never takes silence for idle.
//
// The host's own nap refusal (controller.busy()) stays as a second guard.
export const FEED_VERSION = 1;

// How often a host that is busy repeats its state with a new number, so lightd can tell a session still busy from a
// host that lost its "it ended". lightd lets a busy word lapse after src/idle.rs LEASE (60 s).
export const HEARTBEAT_MS = 15_000;

// The one definition of "something is running": the feed sends it and the host's nap refusal uses it.
export function busyState(controller) {
  const session = controller.mode?.session;
  return {
    // From agent_start to agent_end, and anything that will draw by itself: a reply, a compaction, a retry waiting
    // out its delay, a queued message.
    turn: Boolean(
      controller.agentRunning ||
        controller.awaitingModel ||
        controller.compacting ||
        session?.isStreaming ||
        session?.isCompacting ||
        session?.isRetrying ||
        session?.pendingMessageCount > 0,
    ),
    tools: controller.toolsRunning,
    // The command the user started and Pi still runs.
    background: session?.isBashRunning ? 1 : 0,
  };
}

export class ActivityFeed {
  // A new host process starts its numbers over; lightd tells the two apart by this.
  epoch = Math.floor(Math.random() * 2 ** 52) + 1;
  seq = 0;
  errors = 0;
  inError = false;
  last = undefined;

  // `controller` is read for what it knows; `send(snapshot)` carries each change to lightd.
  constructor(controller) {
    this.controller = controller;
  }

  state() {
    const controller = this.controller;
    const mode = controller.mode;
    const activity = controller.programActivity().activity;
    if (activity === 'error' && !this.inError) this.errors++;
    this.inError = activity === 'error';
    return {
      ...busyState(controller),
      blocked: Boolean(
        controller.renderer !== 'starting' && (activity === 'blocked' || (mode?.ui?.hasOverlay?.() ?? false)),
      ),
      errors: this.errors,
    };
  }

  // Sends a snapshot if the state changed since the last one; `heartbeat` sends one anyway while something runs.
  sync(heartbeat = false) {
    // A starting session has no turn to report, and the start's own progress lines are the stream's business.
    if (this.controller.renderer === 'starting') return;
    const state = this.state();
    const last = this.last;
    const busy = state.turn || state.tools > 0 || state.background > 0 || state.blocked;
    if (last && Object.keys(state).every(key => state[key] === last[key]) && !(heartbeat && busy)) return;
    this.last = state;
    this.seq++;
    this.controller.activity(this.snapshot());
  }

  // Repeats a busy state every HEARTBEAT_MS; an idle host sends nothing. Unref'd, so it never keeps a host alive.
  start() {
    this.timer ??= setInterval(() => this.sync(true), HEARTBEAT_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // The session errored without Pi's program status saying so: the host's own error notice.
  error() {
    this.errors++;
    this.sync();
  }

  // The latest state, for a lightd that asks (status) or connects late.
  snapshot() {
    return { v: FEED_VERSION, epoch: this.epoch, seq: this.seq, ...this.last };
  }

  // The current state, sent first if it has changed unseen.
  current() {
    this.sync();
    // Nothing yet while the session starts.
    return this.last && this.snapshot();
  }
}
