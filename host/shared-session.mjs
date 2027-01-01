// The program each shared-host session runs: stock Pi's CLI entry (setupCli, then main(argv)) from the
// unbundled dist, which extension isolation hooks. Pi is loaded once; the module-level state a worker
// would get per session is patched here to follow the calling session (see shared-host.mjs for stdio,
// env and process). setup(als) runs once and returns start(state) for each session.
import { fileURLToPath } from 'node:url';
import { HostController } from './controller.mjs';
import { shardCollector } from './idle-collect.mjs';
import { trackExtensionEvents } from './quit-watch.mjs';
import { installWraps, logMissing, PATCHES } from './patcher/index.mjs';
import { PLACEHOLDER_TOKEN } from './program-resume.mjs';
import { relaunchArgs, reportRelaunches } from './relaunch.mjs';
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
  const { InteractiveMode, parseArgs } = pi;
  const { onThemeChange } = await import(new URL('modes/interactive/theme/theme.js', dist));
  const live = new Set();

  disableSuspend(InteractiveMode);
  trackExtensionEvents(pi.ExtensionRunner);
  installEndReason(InteractiveMode, reason => {
    const state = als.getStore();
    if (state) state.endReason = reason;
  });
  const checked = installClaims(pi, () => als.getStore()?.controller?.claims);
  installWraps([PATCHES.attachController], pi, { controllerOf: () => als.getStore()?.controller });
  // Every live session redraws on a /theme change in any of them (host/patches/theme-redraws-every-session.mjs).
  const redraw = () => {
    for (const session of live) {
      const mode = session.controller.mode;
      if (session.controller.renderer !== 'awake') continue;
      als.run(session, () => {
        mode.ui.invalidate();
        mode.updateEditorBorderColor();
        mode.ui.requestRender();
      });
    }
  };
  logMissing(installWraps([PATCHES.themeRedrawsEverySession], pi, { follow: () => onThemeChange(redraw) }));
  // A /resume or /fork that finishes once the session has ended writes nothing (host/patches/no-persist-after-end.mjs).
  logMissing(installWraps([PATCHES.noPersistAfterEnd], pi, { ended: () => als.getStore()?.ended }));

  // The host keeps how to resume each session if the whole process dies (host/relaunch.mjs).
  const reportRelaunch = () => {
    const state = als.getStore();
    const mode = state?.controller?.mode;
    const file = mode?.sessionManager.getSessionFile();
    if (!file) return;
    const { model, thinkingLevel } = mode.session;
    state.report(file, relaunchArgs(parseArgs, state.args, file, model, thinkingLevel));
  };
  reportRelaunches(pi, reportRelaunch);

  return state => {
    state.controller = new HostController();
    state.controller.relaunch = (file, model, level) => relaunchArgs(parseArgs, state.args, file, model, level);
    state.controller.collector = shardCollector;
    state.controller.count(state.stdin);
    // A relocation's quit is lightd's, as a `quit` request is: the host leaves for it, not by itself.
    state.controller.onCommit = resume => {
      state.leaving = state.announced;
      state.relocated = resume;
    };
    if (state.claim && checked) state.controller.claims = new SessionClaims(state.claim, state.controller);
    state.controller.progress = state.progress;
    state.controller.activity = state.activity;
    state.controller.tellProgramResume = state.programResume;
    state.controller.warn = state.warn;
    state.controller.log = state.log;
    state.controller.ended = reason => {
      state.endReason = reason;
    };
    if (state.notice) state.controller.notices.push(state.notice);
    state.controller.draftFile = state.draft || undefined;
    live.add(state);
    setupCli();
    process.env.OSC7577_TOKEN = PLACEHOLDER_TOKEN;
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
      boundary: () => state.controller.notBetweenTurns() === undefined,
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
        state.controller.work.close();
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
