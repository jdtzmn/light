// What a session is doing, as the host knows it, for lightd's idle detection (src/idle.rs).
//
// Terminal output cannot tell a working session from one whose extension rewrites its status text every second, so
// the host says. Each time the state changes it sends one numbered snapshot:
//
//   {"activity": {v: 1, epoch, seq, turn, tools, background, tasks, dialog, ui, errors, errored}}
//
// - `epoch` names this host process and `seq` counts its snapshots from 1, so lightd sees a snapshot it missed (a jump)
//   or that came late, and asks for the state again: `status` carries the latest as `feed`.
// - `turn` is the agent mid-turn (streaming, compacting, retrying or a message queued), `tools` the tool calls
//   running, `background` the commands the user started and Pi still runs, `tasks` what else runs that ending the host
//   would lose: processes a tool call left running, and what extensions say (host/background-work.mjs), `dialog` a
//   promise waiting for the user's answer, or a start that may be waiting on one (nothing may destroy the session
//   meanwhile), `ui` chrome that has the terminal or focus (a focused overlay or selector, another program's
//   terminal, focus off the editor; nap refuses, a move may not care), `errors` how many times the session's own
//   status went to error (a rise is an error; an extension's error notice is not one), `errored` whether it is in
//   that error now.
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
        session?.pendingMessageCount > 0 ||
        // A prompt on its way to the agent is not yet a turn: an input hook, a token refresh, a message held until the
        // agent settles, an extension command or message still being sent (host/patches/count-submits.mjs).
        session?._promptPreflightCount > 0 ||
        session?._isEmittingAgentSettled ||
        session?._deferredSettledActions?.length > 0 ||
        controller.submitting > 0,
    ),
    tools: controller.toolsRunning,
    // The command the user started and Pi still runs.
    background: session?.isBashRunning ? 1 : 0,
    // Not the agent's turn, so no reason to stay awake, but ending the host would lose it. Told once no tool call runs:
    // until then the session is busy anyway, and every command the agent runs would send a snapshot for its process.
    tasks: controller.toolsRunning > 0 ? 0 : controller.work.running,
  };
}

// What waits for the user, in two kinds. `dialog` is a promise waiting on an answer (an extension's or Pi's dialog, or
// a component an extension shows in the editor's place with ctx.ui.custom, which Pi reports as blocked only if asked
// to): nothing may destroy the session meanwhile. `ui` is chrome: a focused overlay or selector, a terminal another program owns, or focus moved off the
// editor. Nap refuses for both (controller.mjs).
// A replaced editor is neither: an extension that calls setEditorComponent keeps its session, and a move reads the
// draft through it as through Pi's own (`draft` in controller.mjs).
export function blockedState(controller, activity) {
  const mode = controller.mode;
  const ui = mode?.ui;
  const dialog = activity === 'blocked' || mode?.extensionDialogs?.length > 0;
  // A napped pane has let go of the terminal on purpose, and a waking one has not taken it back yet: its widgets
  // ask for a frame before the terminal starts.
  if (controller.renderer !== 'awake' || controller.settling || !ui) return { dialog, ui: false };
  return {
    dialog,
    ui: Boolean(
      ui.isOverlayFocused?.() ||
        ui.ownsTerminal === false ||
        (mode.editor && ui.getFocusedComponent?.() !== mode.editor),
    ),
  };
}

// Pi's run and everything it set going is over (agent_settled). A count whose end was missed must not hold the session
// busy for ever, and the heartbeat would keep saying so.
export function settled(controller) {
  controller.toolsRunning = 0;
  controller.awaitingModel = false;
  controller.compacting = false;
  controller.agentRunning = false;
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
    controller.watchSession(mode?.session);
    const activity = controller.programActivity().activity;
    // A dialog over an errored session is not a new error when it closes, so only a settled status ends one.
    if (activity === 'error' && !this.inError) this.errors++;
    if (activity === 'error') this.inError = true;
    else if (activity !== 'blocked') this.inError = false;
    return {
      ...busyState(controller),
      ...blockedState(controller, activity),
      // session_start may be waiting on the user before Pi reports anything, so a start keeps the session as a dialog
      // does. It is apart from `dialog` because it is no activity: a move to a new host starts the session again.
      starting: controller.renderer === 'starting',
      errors: this.errors,
      errored: activity === 'error',
    };
  }

  // Sends a snapshot if the state changed since the last one; `heartbeat` sends one anyway while something runs.
  sync(heartbeat = false) {
    const state = this.state();
    const last = this.last;
    const { turn, tools, background, tasks, dialog, starting, ui } = state;
    const busy = turn || tools > 0 || background > 0 || tasks > 0 || dialog || starting || ui;
    if (last && Object.keys(state).every(key => state[key] === last[key]) && !(heartbeat && busy)) return;
    this.last = state;
    this.seq++;
    this.controller.activity(this.snapshot());
  }

  // Repeats a busy state every HEARTBEAT_MS; an idle host sends nothing. Unref'd, so it never keeps a host alive.
  start(every = HEARTBEAT_MS) {
    this.timer ??= setInterval(() => this.sync(true), every);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  // The latest state, for a lightd that asks (status) or connects late.
  snapshot() {
    return { v: FEED_VERSION, epoch: this.epoch, seq: this.seq, ...this.last };
  }

  // The current state, sent first if it has changed unseen.
  current() {
    this.sync();
    return this.last && this.snapshot();
  }
}
