// Event-loop stall detection for the shared host, where one session's synchronous work freezes every session.
//
// The main thread bumps a shared heartbeat every TICK_MS. A watchdog worker that sees it stop for STALL_MS
// connects the inspector to the main thread and evaluates the sample hook there, and again every STALL_MS while
// the stall lasts, once the last sample has answered: V8 runs it at the next interrupt check, inside the blocking
// code, so the hook sees that code's AsyncLocalStorage store and stack. A blocking native call (spawnSync, a sync
// fs call) answers one sample, when it returns to JavaScript: its caller, or whatever runs next if the caller has
// no interrupt check left. When the loop comes back, the main thread measures the stall and reports it with the
// samples taken during it. Nothing runs per callback: the inspector is touched only while the loop is stalled.
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const STALL_MS = 100;
const TICK_MS = 50;
const POLL_MS = 25;
const HOOK = Symbol.for('light.stall-sample');

const watchdog = `
// getBuiltinModule, not require: the worker inherits the process's flags, which may make eval code ESM.
const { parentPort, workerData: { beat, stallMs, pollMs } } = process.getBuiltinModule('node:worker_threads');
const inspector = process.getBuiltinModule('node:inspector');
const report = (kind, error) => parentPort.postMessage({ kind, message: String(error?.message ?? error) });
let seen = Atomics.load(beat, 0), since = performance.now(), taken = 0, session;
// One inspector session per stall, disconnected once its replies are in: one still connected when the process
// exits makes Node wait for it.
function close() {
  if (!session) return;
  session.closing = true;
  if (session.pending === 0) session.disconnect();
  session = undefined;
}
setInterval(() => {
  const tick = Atomics.load(beat, 0);
  if (tick !== seen) {
    seen = tick;
    since = performance.now();
    taken = 0;
    return close();
  }
  // One sample in flight: a main thread blocked outside JavaScript would answer queued ones all at once.
  const due = Math.floor((performance.now() - since) / stallMs);
  if (due <= taken || session?.pending) return;
  taken = due;
  try {
    if (!session) {
      session = Object.assign(new inspector.Session(), { pending: 0 });
      session.connectToMainThread();
    }
  } catch (error) {
    session = undefined;
    return report('connect', error);
  }
  const current = session;
  current.pending++;
  current.post('Runtime.evaluate', { expression: 'globalThis[Symbol.for("light.stall-sample")](' + tick + ')' }, (error, reply) => {
    if (--current.pending === 0 && current.closing) current.disconnect();
    if (error) report('connect', error);
    else if (reply?.exceptionDetails)
      report('hook', reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
  });
}, pollMs);
`;

// Stack frames as [{file, line}], innermost first, whatever Error.prepareStackTrace the process has installed.
function callsites() {
  const { prepareStackTrace, stackTraceLimit } = Error;
  Error.prepareStackTrace = (_, sites) => sites;
  Error.stackTraceLimit = 64;
  try {
    return new Error().stack
      .slice(2)
      .map(site => ({ file: site.getFileName(), line: site.getLineNumber() }))
      .filter(site => site.file && !site.file.startsWith('node:'))
      .map(site => (site.file.startsWith('file:') ? { ...site, file: fileURLToPath(site.file) } : site));
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

// What a stall's samples agree on, by key(sample): the sample two or more share, ahead of any other
// ({confirmed: true}); a lone sample as it is ({confirmed: false}); {mixed: true} when they disagree; {} with none.
export function verdict(samples, key) {
  const groups = Map.groupBy(samples, key);
  const [top, next] = [...groups.values()].sort((a, b) => b.length - a.length);
  if (!top) return {};
  if (samples.length === 1) return { ...top[0], confirmed: false };
  return top.length >= 2 && top.length > (next?.length ?? 0) ? { ...top[0], confirmed: true } : { mixed: true };
}

// sample(frames) runs inside the blocking code and describes it; onStall({ms, cpuMs, samples}) runs after the stall
// (cpuMs is the main thread's CPU time over it); onError({kind, message}) when sampling fails: 'connect' (no
// inspector) or 'hook' (sample() threw). Stalls are measured either way. `ready` resolves once the watchdog runs;
// the watchdog and heartbeat are unref'd, so something else must keep the loop alive meanwhile.
export function watchStalls({ sample, onStall, onError }) {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  let samples = [];
  let latest = -Infinity;
  // A late sample from a stall that has already ended carries an old tick and is dropped; one closer than
  // STALL_MS / 2 to the last is the same moment, not a second vote.
  globalThis[HOOK] = tick => {
    const now = performance.now();
    if (tick !== Atomics.load(beat, 0) || now - latest < STALL_MS / 2) return;
    latest = now;
    samples.push(sample(callsites()));
  };
  const cpuTime = () => {
    const { user, system } = process.threadCpuUsage();
    return user + system;
  };
  let last = performance.now();
  let cpu = cpuTime();
  const timer = setInterval(() => {
    Atomics.add(beat, 0, 1);
    const now = performance.now();
    const ms = Math.round(now - last - TICK_MS);
    const used = cpuTime();
    const cpuMs = Math.round((used - cpu) / 1000);
    [last, cpu] = [now, used];
    const taken = samples;
    samples = [];
    if (ms >= STALL_MS) onStall({ ms, cpuMs, samples: taken });
  }, TICK_MS);
  timer.unref();
  let worker;
  let ready;
  try {
    worker = new Worker(watchdog, { eval: true, workerData: { beat, stallMs: STALL_MS, pollMs: POLL_MS } });
    ready = new Promise(resolve => {
      worker.once('online', resolve);
      worker.once('error', resolve);
    });
    worker.on('message', onError);
    worker.on('error', error => onError({ kind: 'connect', message: error.message }));
    worker.unref();
  } catch (error) {
    ready = Promise.resolve();
    onError({ kind: 'connect', message: error.message });
  }
  return {
    ready,
    stop() {
      clearInterval(timer);
      delete globalThis[HOOK];
      return worker?.terminate();
    },
  };
}
