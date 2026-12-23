// The program each shared-host session runs: stock Pi's CLI entry (setupCli, then main(argv)) from the
// unbundled dist, which extension isolation hooks. Pi is loaded once; the module-level state a worker
// would get per session is patched here to follow the calling session (see shared-host.mjs for stdio,
// env and process). setup(als) runs once and returns start(state) for each session.
import { fileURLToPath } from 'node:url';
import { HostController } from './controller.mjs';
import { shardCollector } from './idle-collect.mjs';
import { trackExtensionEvents } from './quit-watch.mjs';
import { relaunchArgs } from './relaunch.mjs';
import { SessionClaims, installClaims } from './session-claim.mjs';
import { disableSuspend } from './session-shims.mjs';
import { installEndReason } from './end-reason.mjs';

const dist = new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent'));

export default async function setup(als) {
  // Pi finds its package directory (themes, docs, version) from the entrypoint, as `pi` would set it.
  process.argv[1] = fileURLToPath(new URL('cli.js', dist));
  const { setupCli } = await import(new URL('cli/setup.js', dist));
  const { main } = await import(new URL('main.js', dist));
  const pi = await import(new URL('index.js', dist));
  const { InteractiveMode, SessionManager, parseArgs } = pi;
  const { onThemeChange } = await import(new URL('modes/interactive/theme/theme.js', dist));
  const live = new Set();

  disableSuspend(InteractiveMode);
  trackExtensionEvents(pi.ExtensionRunner);
  installEndReason(InteractiveMode, reason => {
    const state = als.getStore();
    if (state) state.endReason = reason;
  });
  const checked = installClaims(pi, () => als.getStore()?.controller?.claims);
  const init = InteractiveMode.prototype.init;
  InteractiveMode.prototype.init = async function (...args) {
    const state = als.getStore();
    state?.controller.attach(this);
    await init.apply(this, args);
    state?.controller.ready(this);
    // Pi keeps one theme-change callback, which every init points at its own view. The theme itself is
    // process-wide, so a change redraws every live session instead.
    // shortcut: /theme in one session restyles all of them (M20); upgrade with per-session themes.
    onThemeChange(() => {
      for (const session of live) {
        const mode = session.controller.mode;
        if (session.controller.renderer !== 'awake') continue;
        als.run(session, () => {
          mode.ui.invalidate();
          mode.updateEditorBorderColor();
          mode.ui.requestRender();
        });
      }
    });
  };

  // The host keeps how to resume each session if the whole process dies: the session file can change
  // (/new, /resume, /fork rebind) and so can the model and thinking level the relaunch must keep.
  const reportRelaunch = () => {
    const state = als.getStore();
    const mode = state?.controller?.mode;
    const file = mode?.sessionManager.getSessionFile();
    if (!file) return;
    const { model, thinkingLevel } = mode.session;
    state.report(file, relaunchArgs(parseArgs, state.args, file, model, thinkingLevel));
  };
  const rebind = InteractiveMode.prototype.rebindCurrentSession;
  InteractiveMode.prototype.rebindCurrentSession = async function (...args) {
    const state = als.getStore();
    const result = await rebind.apply(this, args);
    // A /resume or /fork that finishes once the session has ended installs a manager end() never saw.
    const manager = this.session?.sessionManager;
    if (state?.ended && manager) manager.persist = false;
    reportRelaunch();
    return result;
  };
  for (const name of ['appendModelChange', 'appendThinkingLevelChange']) {
    const append = SessionManager.prototype[name];
    // The session sets the new value around the append; report once that call has finished.
    SessionManager.prototype[name] = function (...args) {
      setImmediate(reportRelaunch);
      return append.apply(this, args);
    };
  }

  return state => {
    state.controller = new HostController();
    state.controller.collector = shardCollector;
    if (state.claim && checked) state.controller.claims = new SessionClaims(state.claim, state.controller);
    state.controller.progress = state.progress;
    state.controller.activity = state.activity;
    state.controller.warn = state.warn;
    state.controller.log = state.log;
    state.controller.ended = reason => {
      state.endReason = reason;
    };
    if (state.notice) state.controller.notices.push(state.notice);
    live.add(state);
    setupCli();
    // main() returns only for one-shot modes (print, --help); interactive sessions leave via process.exit.
    main([...state.args])
      .then(
        () => process.exit(),
        error => {
          if (error?.name === 'SessionExit') return;
          process.stderr.write(`${error?.stack ?? error}\n`);
          process.exit(1);
        },
      )
      .catch(() => {});
    return {
      dispatch: (op, request) => state.controller.dispatch(op, request),
      // Whether Pi is starting or mid-turn (compaction included), and its progress, to tell a turn that moves from a
      // stuck one; and whether it waits on a tool or the model, either of which may be quiet for long. A dialog open
      // for the user (a confirm in an input handler or a tool_call gate) is Pi's `blocked`, not mid-turn.
      turn: () => ({
        working: state.controller.renderer === 'starting' || state.controller.status().activity === 'working',
        events: state.controller.progressed,
        waiting: state.controller.toolsRunning > 0 || state.controller.awaitingModel || state.controller.compacting,
      }),
      // Whether the session is between turns, with nothing to lose by moving it: no run, compaction or dialog,
      // no queued message, and nothing typed.
      boundary() {
        const { mode } = state.controller;
        const session = mode?.session;
        return (
          state.controller.renderer !== 'starting' &&
          ['idle', 'error'].includes(state.controller.status().activity) &&
          !session.isStreaming &&
          !session.isCompacting &&
          session.pendingMessageCount === 0 &&
          mode.editor === mode.defaultEditor &&
          mode.editor.getText() === ''
        );
      },
      // Forced end: stop the terminal and the agent without Pi's shutdown (no session_shutdown).
      kill() {
        const mode = state.controller.mode;
        mode?.unregisterSignalHandlers?.();
        mode?.ui.stop();
        mode?.session?.abort?.();
      },
      // What a closed session should no longer hold on the heap (host/close-sentinel.mjs).
      roots: () => ({
        controller: state.controller,
        InteractiveMode: state.controller.mode,
        AgentSession: state.controller.mode?.session,
      }),
      // Pi's runtime host holds callbacks into the ended view; drop them so it can be collected.
      end() {
        live.delete(state);
        state.controller.closeQuit();
        // Work it left pending may still finish, a hung neighbour's late hook say, while lightd reopens its file in
        // another host after a move or restart: it appends nothing more to it (Pi's SessionManager checks persist).
        const manager = state.controller.mode?.session?.sessionManager;
        if (manager) manager.persist = false;
        const host = state.controller.mode?.runtimeHost;
        host?.setRebindSession(undefined);
        host?.setBeforeSessionInvalidate(undefined);
      },
    };
  };
}
