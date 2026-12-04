// Event-loop stall detection for the shared host, where one session's synchronous work freezes every session.
//
// The main thread bumps a shared heartbeat every TICK_MS. A watchdog worker that sees it stop for STALL_MS
// connects the inspector to the main thread and evaluates the sample hook there: V8 runs it at the next
// interrupt check, inside the blocking code, so the hook sees that code's AsyncLocalStorage store and stack.
// A blocking native call (spawnSync, a sync fs call) is sampled when it returns to its JavaScript caller.
// When the loop comes back, the main thread measures the stall and reports it with the sample taken during it.
// Nothing runs per callback: the inspector is touched only while the loop is already stalled.
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const STALL_MS = 100;
const TICK_MS = 20;
const HOOK = Symbol.for('light.stall-sample');

const watchdog = `
// getBuiltinModule, not require: the worker inherits the process's flags, which may make eval code ESM.
const { parentPort, workerData: { beat, stallMs, tickMs } } = process.getBuiltinModule('node:worker_threads');
const inspector = process.getBuiltinModule('node:inspector');
let seen = Atomics.load(beat, 0), since = Date.now(), sampled = false;
setInterval(() => {
  const now = Atomics.load(beat, 0);
  if (now !== seen) { seen = now; since = Date.now(); sampled = false; return; }
  if (sampled || Date.now() - since < stallMs) return;
  sampled = true;
  const session = new inspector.Session();
  try {
    session.connectToMainThread();
    // Disconnect once answered: a session still connected when the process exits makes Node wait for it.
    session.post('Runtime.evaluate', { expression: 'globalThis[Symbol.for("light.stall-sample")](' + seen + ')' }, (error, reply) => {
      session.disconnect();
      const failure = error?.message ?? reply?.exceptionDetails?.exception?.description;
      if (failure) parentPort.postMessage(String(failure));
    });
  } catch (error) {
    parentPort.postMessage(String(error?.message ?? error));
  }
}, tickMs / 2);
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

// sample(frames) runs inside the blocking code and describes it; onStall({ms, ...sample}) runs after the stall
// (the sample is absent when none landed in it; cpuMs is the main thread's CPU time over it); onError(message) once if the sampler stops working.
export function watchStalls({ sample, onStall, onError }) {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  // The sample taken during the stall that heartbeat tick `tick` ends.
  let taken;
  globalThis[HOOK] = at => {
    if (at === Atomics.load(beat, 0)) taken = { tick: at, sample: sample(callsites()) };
  };
  let last = performance.now();
  let cpu = process.threadCpuUsage();
  const timer = setInterval(() => {
    const at = Atomics.add(beat, 0, 1);
    const now = performance.now();
    const ms = Math.round(now - last - TICK_MS);
    const used = process.threadCpuUsage(cpu);
    cpu = process.threadCpuUsage();
    last = now;
    const found = taken?.tick === at ? taken.sample : undefined;
    taken = undefined;
    if (ms >= STALL_MS) onStall({ ms, cpuMs: Math.round((used.user + used.system) / 1000), ...found });
  }, TICK_MS);
  timer.unref();
  // Without a sampler stalls are still measured, with no attribution.
  let failed = false;
  const fail = message => {
    if (failed) return;
    failed = true;
    onError(message);
  };
  let worker;
  try {
    worker = new Worker(watchdog, { eval: true, workerData: { beat, stallMs: STALL_MS, tickMs: TICK_MS } });
    worker.on('message', fail);
    worker.on('error', error => fail(error.message));
    worker.unref();
  } catch (error) {
    fail(error.message);
  }
  return {
    stop() {
      clearInterval(timer);
      delete globalThis[HOOK];
      return worker?.terminate();
    },
  };
}
