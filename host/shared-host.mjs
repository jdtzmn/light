#!/usr/bin/env node
// Shared-isolate host: many Pi sessions on the main thread of one process, no workers. It speaks
// host/worker-host.mjs's NDJSON protocol on LIGHT_HOST_CONTROL (see there); `spawn` replies
// {ok, session, pid} and `list` {ok, sessions: [{session, pid}]}, pid being this process.
//
// Every session runs inside one AsyncLocalStorage store, and the process-wide surfaces Pi touches
// answer from the calling code's store: process.stdin/stdout/stderr and console, process.env,
// process.cwd/chdir/exit/kill and children (session-shims.mjs), fs.writeSync(1|2), tty.isatty, and
// process listeners. Code that runs outside any store (the host itself) sees the real ones.
import { started } from './start-progress.mjs';
import { AsyncLocalStorage, executionAsyncResource } from 'node:async_hooks';
import fs, { rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { Readable, Writable } from 'node:stream';
import tty from 'node:tty';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installApiProviders } from './api-providers.mjs';
import { watchDefunctChildren } from './defunct-children.mjs';
import { installDetachedChildren } from './detached-children.mjs';
import { shardCollector } from './idle-collect.mjs';
import { PATCHES, patchFileUrl } from './patcher/index.mjs';
import { installExtensionIsolation } from './isolate/index.mjs';
import { endGroup, onLightdGone } from './lifeline.mjs';
import { installSessionChdir, installSessionShims } from './session-shims.mjs';
import { installTerminalState } from './terminal-state.mjs';
import { STALL_MS, verdict, watchStalls } from './stall-watch.mjs';
import { watchClosed } from './close-sentinel.mjs';
import { LOAD_STUCK_MS, STUCK_MS, harm, hungLoading, stuck } from './harm.mjs';
import { trackAsyncHooks } from './tracked-hooks.mjs';

// Before Pi loads, so the hooks Pi and extensions enable are tracked for the cut-off.
const asyncHooks = trackAsyncHooks(() => als.getStore());
const als = new AsyncLocalStorage();
const current = () => als.getStore();
// Each session kills only its own bash commands; like extension isolation, it must be in place before Pi loads.
const detachedChildren = installDetachedChildren(current);
// Each session keeps the API providers its extensions register, through another's /reload.
const apiProviders = installApiProviders(() => (current()?.id === undefined ? undefined : current()));
// Each session keeps what its own terminal negotiated (kitty keyboard, image protocol, cell size) and its color
// level, hooked before Pi loads.
const terminalState = installTerminalState(() => (current()?.id === undefined ? undefined : current()));
// Extension isolation hooks Pi's unbundled extension loader, so it must be installed before anything imports Pi.
const isolation = await installExtensionIsolation({
  sessionOf: () => current()?.isolation,
  sessionKeyOf: () => {
    const state = als.getStore();
    return state?.id === undefined ? undefined : state;
  },
  loading: file => current()?.controller?.loading(file),
});
// However the host ends, every session's bash commands end with it, as each Pi's own shutdown would end its own.
// Loading shell.js now also refuses to start on a Pi whose tracking changed, rather than at the first session.
const { killTrackedDetachedChildren } = await import(patchFileUrl(PATCHES.trackedDetachedChildPids));
process.on('exit', () => als.exit(killTrackedDetachedChildren));
// pi-ai registers its builtin API providers as it loads; loaded here, outside every session, they are the host's, which
// each session's registry starts from.
await apiProviders.load();

// LIGHT_SHARED_SESSION swaps in another per-session program (the broker tests' stub).
const entry = process.env.LIGHT_SHARED_SESSION
  ? pathToFileURL(process.env.LIGHT_SHARED_SESSION)
  : new URL('./shared-session.mjs', import.meta.url);
const control = process.env.LIGHT_HOST_CONTROL;
// lightd reads sessions' claims on their wait streams (host/session-claim.mjs).
const claims = process.env.LIGHT_HOST_CLAIMS === '1';
delete process.env.LIGHT_HOST_CLAIMS;
// shortcut: output before lightd connects the session's terminal stream is kept up to this cap, then dropped.
// Upgrade to backpressure if output loss ever matters.
const PENDING_OUTPUT_LIMIT = 1024 * 1024;
// On SIGTERM, SIGINT or SIGHUP each session gets Pi's own quit (session_shutdown runs) before this deadline.
const SHUTDOWN_TIMEOUT = 5000;
const sessions = new Map();
// Each placement's key in the extension isolation: lightd gives a session the same id when it reopens it here
// (a restart, or a resume from hibernation), and what isolation closed for the last placement stays closed.
let placements = 0;
// A nap's collection pauses every session on the shard, so it waits out any turn that is running (host/idle-collect.mjs).
shardCollector.busy = () => {
  for (const state of sessions.values()) if (!state.ended && state.handle?.turn?.().working) return true;
  return false;
};

// A session's process.exit ends the session and then, like the real one, does not return: it throws this,
// which unwinds the session's code and is dropped wherever it lands (listener wrappers, the host's
// crash handlers, main()'s rejection). shortcut: a broad catch in Pi or an extension can swallow it and
// run on with the session gone (output is dropped); upgrade by checking `ended` at the call sites.
class SessionExit extends Error {
  name = 'SessionExit';
}

// stdio: getters, so Pi's ProcessTerminal (which reads process.stdin/stdout at each call) and the
// console reach the calling session's terminal. The real streams stay lazy, as Node keeps them.
const realStdio = Object.getOwnPropertyDescriptors(process);
for (const name of ['stdin', 'stdout', 'stderr']) {
  Object.defineProperty(process, name, {
    configurable: true,
    enumerable: true,
    get: () => current()?.[name] ?? realStdio[name].get.call(process),
  });
}
// The console binds its streams on first use; make it follow process.stdout/stderr every time.
for (const name of ['stdout', 'stderr'])
  Object.defineProperty(console, `_${name}`, { configurable: true, get: () => process[name] });

// env: each session gets the environment the broker sent, as a dedicated host or a worker would.
// Children inherit it because child_process reads process.env when it builds their environment.
const hostEnv = process.env;
const envOf = () => current()?.env ?? hostEnv;
process.env = new Proxy(
  {},
  {
    get: (_, key) => envOf()[key],
    set: (_, key, value) => {
      envOf()[key] = String(value);
      return true;
    },
    has: (_, key) => key in envOf(),
    deleteProperty: (_, key) => delete envOf()[key],
    ownKeys: () => Reflect.ownKeys(envOf()),
    getOwnPropertyDescriptor: (_, key) => {
      const descriptor = Reflect.getOwnPropertyDescriptor(envOf(), key);
      return descriptor && { ...descriptor, configurable: true };
    },
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(envOf(), key, descriptor),
  },
);

// Pi writes its exit sequence with fs.writeSync(stdout.fd) and chalk sniffs tty.isatty(1).
const writeSync = fs.writeSync;
fs.writeSync = (fd, data, ...rest) => {
  const session = current();
  if (!session?.stdout || (fd !== 1 && fd !== 2)) return writeSync(fd, data, ...rest);
  (fd === 1 ? session.stdout : session.stderr).write(typeof data === 'string' ? data : Buffer.from(data));
  return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
};
const isatty = tty.isatty;
tty.isatty = fd => (current() !== undefined && (fd === 0 || fd === 1 || fd === 2)) || isatty(fd);
syncBuiltinESMExports();
installSessionShims(current);
installSessionChdir(current);
// graceful-fs (which Pi loads) swaps in a process.cwd that caches its first answer for good, the host's
// own directory here; keep the per-session one in place.
const sessionCwd = process.cwd;
Object.defineProperty(process, 'cwd', { configurable: true, get: () => sessionCwd, set() {} });
// After the env and isatty shims: chalk's color level is found per session from them (host/terminal-state.mjs).
await terminalState.load();

// Process listeners. Only the host is ever signalled, and it quits sessions through Pi the way
// worker-host does, so a session's signal listeners are kept but never attached: Pi's SIGTERM handler
// would otherwise exit, and SIGTSTP/SIGINT listeners would change what the signal does to the host.
// Crash listeners hear only their own session's errors. The rest run in the session's store. All of
// them leave with the session, so they cannot pile up (pi-tui adds an 'exit' listener per start).
process.setMaxListeners(0);
const removeListener = process.removeListener;
for (const name of ['on', 'addListener', 'prependListener', 'once', 'prependOnceListener']) {
  const add = process[name];
  process[name] = function (event, listener) {
    const session = current();
    if (!session?.listeners || this !== process) return add.call(this, event, listener);
    if (typeof event === 'string' && event.startsWith('SIG')) return this;
    const crash = event === 'uncaughtException' || event === 'unhandledRejection';
    const wrapper = function (...args) {
      if (crash && (current() !== session || args[0] instanceof SessionExit)) return;
      try {
        return als.run(session, () => listener.apply(this, args));
      } catch (error) {
        if (!(error instanceof SessionExit)) throw error;
      }
    };
    session.listeners.push([event, listener, wrapper]);
    return add.call(this, event, wrapper);
  };
}
process.removeListener = process.off = function (event, listener) {
  if (this !== process) return removeListener.call(this, event, listener);
  for (const session of [current(), ...sessions.values()]) {
    const index = session?.listeners?.findIndex(([e, l]) => e === event && l === listener) ?? -1;
    if (index === -1) continue;
    const [[, , wrapper]] = session.listeners.splice(index, 1);
    return removeListener.call(this, event, wrapper);
  }
  return removeListener.call(this, event, listener);
};
// The host's own stderr is lightd's, whose reader may be gone. A write that fails with EPIPE must not become
// an uncaught error, which the handler below would write to the same stream again, forever.
const hostStderr = () => {
  const stream = realStdio.stderr.get.call(process);
  if (!stream.listenerCount('error')) stream.on('error', () => {});
  return stream;
};
// Like an uncaught error in a worker, it reaches the session's terminal and ends that session only.
// Pi's own handler (prepended, so it runs first) restores the terminal and exits the session itself.
const crashed = error => {
  if (error instanceof SessionExit) return;
  const session = current();
  // shortcut: an error with no session store (a callback whose async context was lost) is logged and
  // the host keeps running; upgrade by attributing such resources if they ever show up.
  if (!session?.listeners) return hostStderr().write(`shared-host: ${error?.stack ?? error}\n`);
  if (session.ended) return;
  session.stderr.write(`${error?.stack ?? error}\n`);
  finish(session, 1, `uncaught error: ${String(error?.stack ?? error).split('\n')[0]}`);
};
process.on('uncaughtException', crashed);
process.on('unhandledRejection', crashed);

const start = await (await import(entry)).default(als);

// One session's synchronous work freezes them all: log every stall with the session and extension behind it,
// and keep a per-session tally for status replies. Nothing is written into the session: an extension that stalls
// often would fill its terminal, and the user can't act on it from there.
// A stall is confirmed when two or more of its samples (taken STALL_MS apart) agree; one whose samples disagree
// (short callbacks from several sessions summed into one stall) is logged as mixed.
// lightd.log gets the first line per cause, then how many more every LOG_INTERVAL_MS.
const LOG_INTERVAL_MS = 60 * 1000;
const hostLog = line => hostStderr().write(`shared-host: ${line}\n`);
const held = new Map();
const flush = (key, { count, worstMs }) =>
  count && hostLog(`${key}: ${count} more in the last 60 s${worstMs ? `, worst ${worstMs} ms` : ''}`);
function logEvery(key, line, ms = 0) {
  const entry = held.get(key);
  if (entry) {
    entry.count++;
    entry.worstMs = Math.max(entry.worstMs, ms);
    return;
  }
  hostLog(line);
  const fresh = { count: 0, worstMs: 0 };
  held.set(key, fresh);
  setTimeout(() => {
    held.delete(key);
    flush(key, fresh);
  }, LOG_INTERVAL_MS).unref();
}
process.on('exit', () => {
  for (const [key, entry] of held) flush(key, entry);
});
// The sessions a stall freezes: the ones on screen, and napped ones mid-turn.
const frozen = state =>
  !state.ended && (state.controller?.renderer === 'awake' || Boolean(state.handle?.turn?.().working));
watchStalls({
  sample: frames => ({ session: current()?.id, ...isolation.blame(frames) }),
  onStall: ({ ms: wallMs, cpuMs, samples, frozenMs = 0 }) => {
    // Time the whole process was stopped (system sleep, SIGSTOP, App Nap) froze every session alike and is nobody's
    // stall: the watchdog counted it from its own poll gap. Only the rest was the main thread blocked.
    const ms = wallMs - frozenMs;
    if (frozenMs && ms < STALL_MS) {
      logEvery(
        'host process frozen',
        `host process frozen ${frozenMs} ms (system sleep, SIGSTOP or App Nap); no session blamed`,
        frozenMs,
      );
      return;
    }
    const { session, extension, at, mixed } = verdict(samples, s => `${s.session}\0${s.extension}`);
    const state = session && sessions.get(session);
    const others = [...sessions.values()].filter(other => other !== state && frozen(other)).length;
    const who = mixed
      ? 'several sessions or extensions'
      : state
        ? `${extension ? `extension ${extension}` : 'Pi'} in session ${session}`
        : extension
          ? `extension ${extension}`
          : session || at
            ? 'the host'
            : 'unknown code';
    logEvery(
      `event loop blocked by ${who}`,
      `event loop blocked ${ms} ms${frozenMs ? ` (+${frozenMs} ms frozen)` : ''} (${cpuMs} ms cpu) by ${who}${mixed ? ` (${samples.length} samples)` : ''}${at ? ` at ${at}` : ''}; ${others} other session(s) waited`,
      ms,
    );
    if (!state) return;
    state.blocked ??= { count: 0, worstMs: 0 };
    const blocked = state.blocked;
    blocked.count++;
    blocked.worstMs = Math.max(blocked.worstMs, ms);
    blocked.last = { ms, ...(extension && { extension }), ...(at && { at }) };
    // Only an extension's stalls count towards a move: start-up loads and Pi's own stalls are the same wherever
    // the session runs.
    if (mixed || !extension || state.moving || state.controller?.renderer === 'starting') return;
    state.harm ??= [];
    const message = harm(state.harm, { at: performance.now(), ms, others, extension });
    if (message) demote(state, message);
  },
  onError: ({ kind, message }) =>
    kind === 'hook'
      ? logEvery('stall sample hook failed', `stall sample hook failed (${message}); that stall is logged unattributed`)
      : kind === 'cut'
        ? hostLog(`cut-off unavailable (${message}); light kill cannot end a stuck session`)
        : logEvery(
            'stall attribution unavailable',
            `stall attribution unavailable (${message}); stalls are logged without their session`,
          ),
  cutSocket: control && `${control}.cut`,
  cut,
  stuckMs: STUCK_MS,
});

// What a closed session leaves reachable stays for the host's life, so a host that has collected enough of it
// retires: it tells lightd with a `retire` line on stdout (src/broker/shard.rs), takes no new sessions, and is
// stopped after its last one ends, which also lets the OS reap children it never waited for. Both limits keep a
// host's leftovers near what a fresh host costs (about 85 MiB): a session still reachable after it closed holds
// about 20 MiB with ten common extensions loaded, and every close leaves about 1 MiB even when none is.
// LIGHT_RETIRE_* are for tests; lightd does not pass them.
const RETIRE_RETAINED = Number(process.env.LIGHT_RETIRE_RETAINED) || 4;
const RETIRE_CLOSES = Number(process.env.LIGHT_RETIRE_CLOSES) || 80;
delete process.env.LIGHT_RETIRE_RETAINED;
delete process.env.LIGHT_RETIRE_CLOSES;
// How often a host with sessions checks for defunct children (#38). LIGHT_TEST_DEFUNCT_POLL_MS is for tests; lightd
// does not pass it.
const DEFUNCT_POLL_MS = Number(process.env.LIGHT_TEST_DEFUNCT_POLL_MS) || 60000;
delete process.env.LIGHT_TEST_DEFUNCT_POLL_MS;
let closes = 0;
let retiring = false;
const sentinel = watchClosed({
  onRetained(id, roots) {
    hostLog(`session ${id} is still reachable after it closed (${roots.join(', ')})`);
    retireIfDue();
  },
});
function retireIfDue() {
  if (retiring) return;
  const retained = sentinel.retained().length;
  const why =
    retained >= RETIRE_RETAINED
      ? `${retained} closed sessions are still reachable`
      : closes >= RETIRE_CLOSES && `${closes} sessions have closed in it`;
  if (why) retire(why);
}
function retire(why) {
  if (retiring) return;
  retiring = true;
  hostLog(`retiring: ${why}; it takes no new sessions and stops after its last one`);
  try {
    writeSync(1, 'retire\n');
  } catch {} // stdout closed: no lightd to tell
}
// A child an extension's native addon or an ended worker left behind stays defunct for this host's life: Node reaps
// only the children it spawned itself on macOS (#38). A host that sees one retires, so lightd starts fresh hosts and
// this one exits, reaping them, once its sessions end.
const defunct = watchDefunctChildren(
  count => retire(`${count} ${count === 1 ? 'child process was' : 'child processes were'} left unreaped`),
  { intervalMs: DEFUNCT_POLL_MS },
);

// A session moves once its turn is over, so nothing it was doing is lost: lightd quits it here and reopens it
// from its session file in a dedicated host (src/broker.rs, relocate). Until then the boundary is checked this often;
// a session program without one (the broker tests' stub) is always at one.
const BOUNDARY_POLL_MS = 1000;
function demote(state, message) {
  if (state.moving) return;
  state.moving = message;
  const due = () => {
    try {
      return state.ended || (state.handle && (state.handle.boundary?.() ?? true));
    } catch (error) {
      // Its state cannot be read, and may never be: moved now rather than polled for its life.
      hostLog(`session ${state.id}: its turn boundary could not be checked (${error?.message ?? error})`);
      return true;
    }
  };
  if (due()) return move(state, message);
  const timer = setInterval(() => {
    if (!due()) return;
    clearInterval(timer);
    move(state, message);
  }, BOUNDARY_POLL_MS);
  timer.unref();
}
// Once it has asked, the session's end is the move's if lightd ends it (quit or kill) or a cut-off does, and its exit
// report says so: one that ends by itself before then stays ended. A restart reopens it in another shared host.
function move(state, message, restart = false) {
  if (state.ended) return;
  state.announced = true;
  hostLog(`session ${state.id}: ${message}`);
  // Its input stops here (attach), and lightd may take a moment to reopen it: say so in its own terminal.
  output(
    state,
    `\r\nlight: ${restart ? 'restarting this session' : 'moving this session to its own process'}; input is paused\r\n`,
  );
  const line = `${JSON.stringify({ move: { message, ...(restart && { restart }) } })}\n`;
  if (state.waiters.size === 0) return state.unsent.push(line);
  for (const socket of state.waiters) socket.write(line);
}

// A session left waiting on work the host lost restarts elsewhere: its turn will not end. The host retires (cutOff
// already has), and leaves once its other sessions have.
const RESTARTED =
  'light restarted this session: a stuck session in the same process was stopped, and this one lost work it was waiting on';
function restart(state, why, message = RESTARTED) {
  retire(why);
  move(state, message, true);
}

// The cut-off: lightd asks for it when a session's Pi does not quit (`light kill`), the watchdog asks when a stall
// lasts STUCK_MS (target null), and cut() runs inside the stuck task to decide. A terminated task runs no finally
// block, so a cut lands only where what it abandons is the session's own: in the named session's store, with no
// host code mid-request (`critical`), every frame the termination unwinds droppable (below), and its stall's samples
// naming the same session.
// A request's promise keeps it raised until it settles: the controller runs requests in later microtasks.
let critical = 0;
function guarded(fn) {
  critical++;
  let result;
  try {
    result = fn();
  } catch (error) {
    critical--;
    throw error;
  }
  if (typeof result?.then !== 'function') critical--;
  else
    result.then(
      () => critical--,
      () => critical--,
    );
  return result;
}
// The path of a file within the host's dir, or undefined: by the path the host was loaded from or the real one, as
// Node names frames by their real path unless told to keep symlinks (a symlinked node_modules, say).
const within = dir => {
  const named = fileURLToPath(new URL(dir, import.meta.url));
  const real = `${fs.realpathSync(named)}/`;
  return file => {
    const from = [named, real].find(prefix => file.startsWith(prefix));
    return from && file.slice(from.length);
  };
};
const inIsolation = within('./isolate/');
// Pi and the packages it loads: host/package.json pins Pi, so they are in the host's own node_modules.
const inPi = within('./node_modules/');
// Node's frames that a termination may unwind, each tested in host/test/cut.test.mjs: the ticks and microtasks
// processTicksAndRejections runs (queueMicrotask's through runInAsyncScope), and timers, with the ticks and
// microtasks they drain between callbacks (runNextTicks, which has no finally block). What their skipped finally
// blocks leave behind is the async id stack, which the cut-off rebalances, and the async context frame, which the
// next task sets. listOnTimeout's skips its own timer's cleanup, checked and accepted: a repeating timer is not
// re-armed, and a spent one is not marked destroyed, stays in knownTimersById, keeps its count in the refed-timer
// total, gets no destroy hook and (in Node 26) keeps its async context frame's stores; all of it the ended session's
// timer, and the count only keeps alive a loop the shard ends with process.exit. Not processImmediate, whose skipped
// finally loses the rest of its batch or throws in the next.
// Checked in Node 24.16.0's and 26.15.0's source; the cut-off tests fail for a Node that renames one or gives it a
// finally block.
const nodeFrames = new Set([
  'node:internal/process/task_queues processTicksAndRejections',
  'node:internal/process/task_queues runMicrotask',
  'node:internal/process/task_queues runNextTicks',
  'node:internal/process/task_queues <anonymous>',
  'node:async_hooks runInAsyncScope',
  'node:internal/timers listOnTimeout',
  'node:internal/timers processTimers',
]);
// Pi and what it loads are one instance for the whole shard, so only Pi's frames checked to skip no finally block
// or lock beyond the session's own objects with the termination may be dropped (prompt's restores a counter on the
// session's AgentSession): the path from Pi's input loop to an extension command, and from a prompt to an input
// handler (host/test/cut.test.mjs), and from Pi's quit to a session_shutdown handler, whose skipped dispose the
// session's kill does (`light kill` in tests/harness/sessions.test.mjs), and from loading an extension to its factory,
// whose skipped catch would only discard the session's own half-loaded extension (host/test/demote.test.mjs).
const piFrames = new Set([
  '@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js run',
  '@earendil-works/pi-coding-agent/dist/core/agent-session.js prompt',
  '@earendil-works/pi-coding-agent/dist/core/agent-session.js _tryExecuteExtensionCommand',
  '@earendil-works/pi-coding-agent/dist/core/agent-session.js _preparePrompt',
  '@earendil-works/pi-coding-agent/dist/core/agent-session.js _runInputHandlers',
  '@earendil-works/pi-coding-agent/dist/core/extensions/runner.js emitInput',
  '@earendil-works/pi-coding-agent/dist/core/extensions/runner.js emit',
  '@earendil-works/pi-coding-agent/dist/core/extensions/runner.js emitSessionShutdownEvent',
  '@earendil-works/pi-coding-agent/dist/core/agent-session-runtime.js dispose',
  '@earendil-works/pi-coding-agent/dist/core/extensions/loader.js registeredHandler',
  '@earendil-works/pi-coding-agent/dist/core/extensions/loader.js initializeExtension',
  '@earendil-works/pi-coding-agent/dist/core/extensions/loader.js loadExtension',
]);
// The isolation code that serves the whole shard rather than one session: the transform requests and the replies
// that go to other sessions' imports (transpile-cache.mjs), their prefetch, and the fallback transform that writes the
// shared cache. A termination in one would lose another session's import, or leave the relay idle for good.
const shardIsolation = new Set(['transpile-cache.mjs', 'prefetch.mjs', 'transform.mjs']);
// A frame the termination may drop: one of Node's or Pi's above, an isolation wrapper (whose state
// isolation.cutting() resets), or a file the isolation loader evaluated for the session's extensions (their own
// code or a dependency they share, each session running its own instance); never the host's own.
const droppable = (frame, session) => {
  // The controller's wrapper on a submit (prompt, an extension command or message): it leaves only a count behind.
  if (frame.file.endsWith('/patches/count-submits.mjs') && frameName(frame) === 'lightSubmit') return true;
  if (frame.file.startsWith('node:')) return nodeFrames.has(`${frame.file} ${frameName(frame)}`);
  const pi = inPi(frame.file);
  if (pi !== undefined) return piFrames.has(`${pi} ${frameName(frame)}`);
  const isolationFile = inIsolation(frame.file);
  if (isolationFile !== undefined) return !shardIsolation.has(isolationFile);
  return isolation.loaded(frame.file, session);
};
const frameName = frame => frame.fn ?? '<anonymous>';
const where = frame => `${frameName(frame)} (${frame.file}:${frame.line})`;
// A cut-off that empties the microtask queue may take other sessions' jobs with it: a mid-turn session that then
// shows no progress for this long, waiting on nothing that may be quiet that long, is taken as hung, and restarts in
// another shard while this one retires.
const PROGRESS_MS = Number(process.env.LIGHT_TEST_CUT_PROGRESS_MS) || 30000;
// One waiting on a tool call, the model or a compaction may be quiet for as long as that work takes (a long build, a
// slow provider), and the cut-off may as well have dropped the result it waits for. Nothing tells the two apart, so
// one still quiet after this much longer is only logged, for `light kill` to end if it is stuck. One waiting on the
// user (a dialog) is not mid-turn (turn() in host/shared-session.mjs) and is not judged at all.
const WAITING_MS = Number(process.env.LIGHT_TEST_CUT_WAITING_MS) || 300000;

// frames: the whole stack, innermost first, Node's frames included; an async frame (`async`) is a caller awaiting,
// not on the stack. {cut: true} has the caller terminate the task at once (host/stall-watch.mjs).
// stalled: for a stall cut unasked, how long it has been stuck by min(wall, 2 × CPU) time (host/stall-watch.mjs).
function cut({ target, frames, samples, stalled }) {
  const own = frames.filter(frame => !frame.file.startsWith('node:'));
  const state = current();
  const blamed = isolation.blame(own) ?? {};
  if (!state?.listeners || state.ended) return { refuse: 'the stall is outside any session' };
  const auto = target === null;
  if (auto) target = state.id;
  // Unasked, only an extension is cut off: Pi's own stalls do not move a session either (onStall above), being the
  // same wherever it runs, and one still starting is given LOAD_STUCK_MS.
  if (auto && !blamed.extension) return { refuse: 'it is stuck in Pi, not in an extension' };
  const loading = auto && state.controller?.renderer === 'starting';
  if (loading && stalled < LOAD_STUCK_MS) return { early: true, again: LOAD_STUCK_MS - stalled };
  if (state.id !== target) return { busy: state.id, ...(blamed.extension && { extension: blamed.extension }) };
  if (critical) return { refuse: 'the host is mid-request' };
  const blocking = frames.find(frame => !frame.async && !droppable(frame, state.isolation));
  if (blocking) return { refuse: `it is stuck under ${where(blocking)}` };
  // Asked again while the first termination is in flight, and still where it may land: send another.
  if (state.cutting) return { cut: true };
  if (verdict(samples, sample => sample.session).session !== target)
    return { refuse: 'its stall samples name other code' };
  // From here the session takes no more input or requests: it ends with the cut-off.
  state.cutting = true;
  isolation.cutting();
  // A microtask queued now runs unless the termination empties the queue (it does when it lands in a microtask).
  const canary = { ran: false };
  als.exit(() => {
    queueMicrotask(() => {
      canary.ran = true;
    });
    if (asyncHooks.size) {
      const hooks = [...asyncHooks];
      for (const [hook] of hooks) hook.disable();
      // Node rebalances its async id stack only on a handled uncaught exception; SessionExit is one every handler drops.
      // From Node 26.15.1 a callback run while no hook is enabled skips the stack, and puts back as it ends the ids it
      // found, here the stuck task's: that undoes the rebalance done inside it, and the next hook enabled aborts the
      // host (`execution_async_id() == 0` in InternalCallbackScope::Close). Once executionAsyncResource() has been
      // called, every callback uses the stack again, as all did before 26.15.1, and the rebalance holds.
      executionAsyncResource();
      setImmediate(() => {
        throw new SessionExit();
      });
      // The cut-off session's own stay off: they would run for the shard's life.
      setImmediate(() => {
        for (const [hook, owner] of hooks) if (owner !== state) als.run(owner, () => hook.enable());
      });
    }
    // A turn of the loop later, every microtask checkpoint the canary could run in has.
    setImmediate(() => setImmediate(() => cutOff(state, blamed, canary.ran, loading ? 'loading' : auto && 'stuck')));
  });
  return { cut: true };
}

function cutOff(state, { extension, at }, queueRan, auto) {
  hostLog(
    `cut off session ${state.id}, stuck in ${extension ? `extension ${extension}` : 'Pi'}${at ? ` at ${at}` : ''}`,
  );
  // Nobody asked to end it: it moves, as one that keeps freezing the others would, or ends if it hung as it loaded.
  if (auto === 'loading') {
    const message = hungLoading(extension);
    hostLog(`session ${state.id}: ${message}`);
    output(state, `\r\n${message}\r\n`);
    state.endReason = message;
  } else if (auto) {
    move(state, stuck(extension));
    state.leaving = state.announced;
  }
  if (!state.ended) kill(state);
  if (queueRan) return;
  for (const state of closing) close(state);
  const dropped = 'the cut-off emptied the microtask queue';
  // What it dropped may be the host's own (timers, transform replies), so no new session should start here.
  retire(dropped);
  const working = [...sessions.values()]
    .map(other => [other, other.handle?.turn?.()])
    .filter(([, turn]) => turn?.working);
  if (!working.length) return hostLog(`${dropped}; no other session was mid-turn`);
  const quiet = waiting =>
    working
      .filter(([other, before]) => {
        const turn = !other.ended && !other.announced && other.handle.turn();
        return turn?.working && Boolean(turn.waiting) === waiting && turn.events === before.events;
      })
      .map(([other]) => other);
  setTimeout(() => {
    const hung = quiet(false);
    for (const other of hung) {
      hostLog(`${dropped}; session ${other.id} made no progress in ${PROGRESS_MS / 1000} s; restarting it`);
      restart(other, dropped);
    }
    if (!hung.length)
      hostLog(
        `${dropped}; ${working.length} other session(s) mid-turn all made progress or wait on a tool or the model`,
      );
  }, PROGRESS_MS).unref();
  setTimeout(() => {
    for (const other of quiet(true))
      hostLog(
        `WARNING: ${dropped}; session ${other.id} has waited on a tool, the model or a compaction with no progress ` +
          `for ${WAITING_MS / 1000} s since, and may have lost what it waits for; it is left running (light kill ends it)`,
      );
  }, WAITING_MS).unref();
}

function spawnSession({ session: id, args = [], cwd, env = hostEnv, columns = 80, rows = 24 }) {
  if (typeof id !== 'string' || !id || sessions.has(id)) throw new Error('session id missing or in use');
  if (typeof cwd !== 'string') throw new Error('cwd is required');
  env = { ...env };
  let resolveDone;
  const state = {
    id,
    isolation: `${id}#${++placements}`,
    cwd,
    env,
    args: [...args],
    listeners: [],
    client: undefined,
    pending: [],
    pendingBytes: 0,
    waiters: new Set(),
    relaunch: undefined,
    step: undefined,
    ended: false,
    endReason: undefined,
    done: new Promise(resolve => {
      resolveDone = resolve;
    }),
    // A quit Light ended (controller.mjs endQuit()) exits with its own code, not the 0 Pi's quit ends with.
    exit: code => {
      finish(state, state.controller?.exitCode ?? (Number(code ?? 0) || 0));
      throw new SessionExit();
    },
    log: message => hostLog(`session ${state.id}: ${message}`),
    report: (session, relaunchArgs) => {
      state.relaunch = { session, args: relaunchArgs };
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ relaunch: state.relaunch })}\n`);
    },
    // A claim must reach the broker once: it waits for a wait if none is open yet (see worker-host.mjs).
    unsent: [],
    claim: claims
      ? claim => {
          const line = `${JSON.stringify({ claim })}\n`;
          if (state.waiters.size === 0) return state.unsent.push(line);
          for (const socket of state.waiters) socket.write(line);
        }
      : undefined,
    // An extension loading as the session starts, for the client's spinner; see worker-host.mjs.
    progress: step => {
      state.step = step;
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ progress: step })}\n`);
    },
    // How the terminal resumes the session (host/program-resume.mjs); the latest is kept for a late wait.
    programResume: programResume => {
      state.latestResume = programResume;
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ programResume })}\n`);
    },
    // What the session is doing, for lightd's idle detection (host/activity-feed.mjs); the latest is kept for a late wait.
    activity: snapshot => {
      state.latest = snapshot;
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ activity: snapshot })}\n`);
    },
    // A problem with Pi's terminal handling that lightd.log should show, once per cause.
    warn: message => logEvery(message, `session ${state.id}: ${message}`),
    // Asks to move to its own process, as harm does; for session programs with their own reasons (the broker tests').
    move: message => demote(state, String(message)),
    // As the controller's commit does, for session programs that answer lightd's relocate themselves.
    relocated: resume => {
      state.leaving = state.announced;
      state.relocated = resume;
    },
    restart: message => restart(state, 'a session program asked', String(message)),
    // Shown once the session draws: why lightd reopened it here (src/broker.rs, relocate).
    notice: env.LIGHT_HOST_NOTICE,
    // The draft a hibernated session left (src/broker/hibernation.rs), for its editor; the file goes once it is there.
    draft: env.LIGHT_DRAFT_FILE,
  };
  delete env.LIGHT_HOST_NOTICE;
  delete env.LIGHT_DRAFT_FILE;
  state.resolveDone = resolveDone;
  sessions.set(id, state);
  defunct.start();
  // Created inside the store, so the streams' and the session's own async resources inherit it.
  als.run(state, () => {
    Object.assign(state, terminal(state, columns, rows));
    try {
      state.handle = guarded(() => start(state));
    } catch (error) {
      if (error instanceof SessionExit) return;
      state.stderr.write(`${error?.stack ?? error}\n`);
      finish(state, 1, `uncaught error: ${String(error?.stack ?? error).split('\n')[0]}`);
    }
  });
  return { ok: true, session: id, pid: process.pid };
}

// A PTY's worth of terminal: one output (stdout and stderr share it), keyboard input, a size.
function terminal(state, columns, rows) {
  const stdin = Object.assign(new Readable({ read() {} }), { isTTY: true, isRaw: false, fd: 0 });
  stdin.setRawMode = mode => {
    stdin.isRaw = mode;
    return stdin;
  };
  stdin.ref = stdin.unref = () => stdin;
  const [stdout, stderr] = [1, 2].map(fd => {
    const stream = new Writable({
      write(chunk, _encoding, done) {
        output(state, chunk);
        done();
      },
    });
    Object.assign(stream, { isTTY: true, fd, columns, rows });
    stream.getWindowSize = () => [stream.columns, stream.rows];
    stream.getColorDepth = env => tty.WriteStream.prototype.getColorDepth.call(stream, env);
    stream.hasColors = (count, env) => tty.WriteStream.prototype.hasColors.call(stream, count, env);
    return stream;
  });
  return { stdin, stdout, stderr };
}

function output(state, data) {
  // Pi has drawn, so its start is over: a later wait hears no stale step.
  state.step = undefined;
  if (state.ended) return;
  if (state.client) return state.client.write(data);
  const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  if (state.pendingBytes + size > PENDING_OUTPUT_LIMIT) return;
  state.pending.push(data);
  state.pendingBytes += size;
}

function attach(state, socket) {
  state.client?.end();
  state.client = socket;
  for (const data of state.pending) socket.write(data);
  state.pending = [];
  state.pendingBytes = 0;
  // Keystrokes are delivered inside the session's store: pi-tui's input handlers run in the push. None once its move
  // is announced: a prompt submitted then would start a turn that lightd's quit aborts.
  socket.on('data', data => {
    shardCollector.touch();
    if (!state.ended && !state.cutting && !state.announced) als.run(state, () => state.stdin.push(data));
  });
  socket.on('close', () => {
    if (state.client === socket) state.client = undefined;
  });
}

async function forward(state, op, request = { op }) {
  shardCollector.touch();
  if (state.cutting)
    return { ok: false, gone: true, renderer: 'exited', activity: 'idle', reason: 'it is being cut off' };
  try {
    const reply = await als.run(state, () => guarded(() => state.handle.dispatch(op, request)));
    // A committed answer is the one that must stay small (lightd takes a too-large one as "did not quit"), so it
    // is not given more fields after it was measured.
    return state.blocked && !reply.committed ? { ...reply, blocked: state.blocked } : reply;
  } catch (error) {
    return {
      ok: false,
      renderer: 'exited',
      activity: 'idle',
      reason: error.message,
      ...(state.relocated && { gone: true }),
    };
  }
}

// Ended sessions whose isolation state is yet to close: a microtask later, once the exiting code has unwound, or by a
// cut-off that emptied the microtask queue first.
const closing = new Set();
function close(state) {
  if (!closing.delete(state)) return;
  try {
    isolation.closeSession(state.isolation, state);
  } catch {}
}

// The session's process.exit, or the host ending it. Its streams go quiet rather than ending, so late
// writes from code still unwinding cannot raise stream errors.
function finish(state, code, reason = state.endReason) {
  if (state.ended) return;
  state.ended = true;
  // A quit Light ended itself (controller.mjs endQuit()): see stop().
  if (state.controller?.exitCode !== undefined) forcedEnds++;
  guarded(() => {
    state.controller?.cancelCollection();
    sessions.delete(state.id);
    for (const [event, , wrapper] of state.listeners) removeListener.call(process, event, wrapper);
    state.listeners = [];
    state.stdin.push(null);
    const roots = state.handle?.roots?.();
    try {
      als.run(state, () => state.handle?.end?.());
    } catch (error) {
      hostLog(
        `session ${state.id}: ending it failed, and it may still write its session file: ${error?.stack ?? error}`,
      );
    }
    detachedChildren.close(state);
    apiProviders.close(state);
    closing.add(state);
    void Promise.resolve().then(() => close(state));
    // Work the session left pending (Pi starts a 15 s AbortSignal.timeout as it starts) still holds this store
    // until it runs. Dropping the session from the store, and its terminal with the listeners extensions put on it,
    // leaves that work only the store itself to hold; fresh streams take its late writes and drop them.
    Object.assign(state, terminal(state, state.stdout.columns, state.stdout.rows), {
      handle: undefined,
      controller: undefined,
      pending: [],
    });
    state.stdin.push(null);
    closes++;
    sentinel.closed(state.id, roots ?? {});
    // Before the exit report, so lightd knows not to place the next session here by the time it hears of this one.
    retireIfDue();
    state.client?.end();
    const report = {
      ok: true,
      exitCode: code,
      ...(reason && { reason }),
      ...(state.leaving && { moved: true }),
      ...(state.relocated && { relocated: state.relocated }),
    };
    for (const socket of state.waiters) socket.end(`${JSON.stringify(report)}\n`);
    state.resolveDone(code);
  });
}

// Without Pi's shutdown: stop its terminal and agent, then drop it.
function kill(state, reason) {
  if (state.ended) return;
  guarded(() => {
    try {
      als.run(state, () => state.handle?.kill?.());
    } catch {}
  });
  finish(state, 1, reason);
}

async function handle(request, socket) {
  if (request.op === 'spawn') {
    return spawnSession(request);
  }
  if (request.op === 'list')
    return {
      ok: true,
      sessions: [...sessions.keys()].map(session => ({ session, pid: process.pid })),
      closes,
      retained: sentinel.retained(),
      watching: sentinel.watching(),
      retiring,
    };
  const state = sessions.get(request.session);
  if (!state) return { ok: false, gone: true, renderer: 'exited', activity: 'idle', reason: 'unknown session' };
  if (state.announced && (request.op === 'quit' || request.op === 'kill')) state.leaving = true;
  switch (request.op) {
    case 'attach':
      socket.write(`${JSON.stringify({ ok: true })}\n`);
      attach(state, socket);
      return undefined;
    case 'resize':
      als.run(state, () => {
        for (const stream of [state.stdout, state.stderr])
          Object.assign(stream, { columns: request.columns, rows: request.rows });
        state.stdout.emit('resize');
      });
      return { ok: true };
    case 'wait':
      if (state.relaunch) socket.write(`${JSON.stringify({ relaunch: state.relaunch })}\n`);
      socket.write(state.unsent.splice(0).join(''));
      if (state.step) socket.write(`${JSON.stringify({ progress: state.step })}\n`);
      if (state.latest) socket.write(`${JSON.stringify({ activity: state.latest })}\n`);
      if (state.latestResume) socket.write(`${JSON.stringify({ programResume: state.latestResume })}\n`);
      state.waiters.add(socket);
      socket.on('close', () => state.waiters.delete(socket));
      return undefined;
    case 'kill':
      kill(state);
      return { ok: true };
    default:
      return forward(state, request.op, request);
  }
}

if (!control) {
  process.stderr.write('shared-host: LIGHT_HOST_CONTROL is required\n');
  process.exit(2);
}
rmSync(control, { force: true });
const server = createServer(socket => {
  let buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  const onData = async chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    const end = buffer.indexOf(10);
    if (end === -1) return;
    socket.off('data', onData);
    // Until the reply is written: a cut-off in a microtask would drop the steps between.
    critical++;
    try {
      let reply;
      try {
        reply = await handle(JSON.parse(buffer.subarray(0, end).toString('utf8')), socket);
      } catch (error) {
        reply = { ok: false, reason: error.message };
      }
      if (reply === undefined) {
        // attach: the connection is now the terminal; bytes after the request line are input. wait:
        // the connection stays open for its reports.
        const rest = buffer.subarray(end + 1);
        if (rest.length) socket.emit('data', rest);
        return;
      }
      socket.end(`${JSON.stringify(reply)}\n`);
    } finally {
      critical--;
    }
  };
  socket.on('data', onData);
});
server.listen(control);
started();
let stopping = false;
// Quits Light ended itself (controller.mjs endQuit()), however long before the host stops, which Pi did not get to
// finish: their extensions' children, which share the group, are ended with the group as a kill's are.
let forcedEnds = 0;
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  // Pi's own SIGTERM/SIGHUP handler kills its commands before shutting down (it has none for SIGINT), so a
  // session that outlasts the deadline below and is dropped without Pi's shutdown has none left running.
  if (signal !== 'SIGINT') killTrackedDetachedChildren();
  server.close();
  const states = [...sessions.values()];
  for (const state of states) void forward(state, 'quit');
  let late = false;
  // Not unref'd: with its sessions hung the host may have nothing else alive, and would exit before this fires
  // and ends the group.
  const deadline = new Promise(resolve =>
    setTimeout(() => {
      late = true;
      resolve();
    }, SHUTDOWN_TIMEOUT),
  );
  await Promise.race([Promise.all(states.map(state => state.done)), deadline]);
  for (const state of sessions.values()) kill(state);
  // A session's own quit that Light ended counts as one that outlasted the deadline: its untracked children would
  // otherwise outlive the host.
  if (late || forcedEnds > 0) endGroup();
  process.exit(0);
}
// Signal callbacks run in whichever store first set up the signal's handle; the quit flow is the host's.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => als.exit(stop, signal));
// Without lightd no client can reach the sessions again: they end as on a hung-up terminal.
onLightdGone(() => als.exit(stop, 'SIGHUP'));
