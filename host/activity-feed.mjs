// What a session is doing, as the host knows it, for lightd's idle detection (src/idle.rs).
//
// Terminal output cannot tell a working session from one whose extension rewrites its status text every second, so
// the host says. Each time the state changes it sends one numbered snapshot:
//
//   {"activity": {v: 1, epoch, seq, turn, tools, background, prompt, errors}}
//
// - `epoch` names this host process and `seq` counts its snapshots from 1, so lightd sees a snapshot it missed (a jump)
//   or that came late, and asks for the state again: `status` carries the latest as `feed`.
// - `turn` is the agent mid-turn (streaming, compacting, retrying or a message queued), `tools` the tool calls
//   running, `background` the commands the user started and Pi still runs, `prompt` a dialog or overlay waiting for the
//   user, `errors` how many times the session errored: a rise is an error.
// - Snapshots are whole, so one that is lost is repaired by the next. A host that sends none (one from before this)
//   is read by its output instead; lightd never takes silence for idle.
//
// The host's own nap refusal (controller.busy()) stays as a second guard.
export const FEED_VERSION = 1;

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
    const session = mode?.session;
    const activity = controller.programActivity().activity;
    if (activity === 'error' && !this.inError) this.errors++;
    this.inError = activity === 'error';
    return {
      turn: Boolean(
        controller.awaitingModel ||
          controller.compacting ||
          session?.isStreaming ||
          session?.isCompacting ||
          session?.isRetrying ||
          session?.pendingMessageCount > 0,
      ),
      tools: controller.toolsRunning,
      background: session?.isBashRunning ? 1 : 0,
      prompt: Boolean(
        controller.renderer !== 'starting' && (activity === 'blocked' || (mode?.ui?.hasOverlay?.() ?? false)),
      ),
      errors: this.errors,
    };
  }

  // Sends a snapshot if the state changed since the last one.
  sync() {
    const state = this.state();
    const last = this.last;
    if (last && Object.keys(state).every(key => state[key] === last[key])) return;
    this.last = state;
    this.seq++;
    this.controller.activity(this.snapshot());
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
    return this.snapshot();
  }
}
