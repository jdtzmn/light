// Event-loop stall detection for the shared host, where one session's synchronous work freezes every session.
//
// The main thread bumps a shared heartbeat every TICK_MS. A watchdog worker that sees it stop for STALL_MS
// connects the inspector to the main thread and evaluates the sample hook there, and again every STALL_MS while
// the stall lasts, once the last sample has answered: V8 runs it at the next interrupt check, inside the blocking
// code, so the hook sees that code's AsyncLocalStorage store and stack. A blocking native call (spawnSync, a sync
// fs call) answers one sample, when it returns to JavaScript: its caller, or whatever runs next if the caller has
// no interrupt check left. When the loop comes back, the main thread measures the stall and reports it with the
// samples taken during it. Nothing runs per callback: the inspector is touched only while the loop is stalled.
//
// The watchdog also cuts a stall off when lightd asks, on its own socket since the main thread cannot answer: it
// evaluates the cut hook inside the blocking code, and only if that agrees sends Runtime.terminateExecution, which
// drops the running task. Whatever it cannot cut off (a refusal that persists, a native call that does not return,
// a loop the termination did not end) it ends by killing the process group, with a blame line on stdout.
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const STALL_MS = 100;
const TICK_MS = 50;
const POLL_MS = 25;
// How long a cut-off may take to land, and to end the stall once it has.
const CUT_GRACE_MS = 5000;
// How long the cut hook may keep refusing for something passing (the stall caught in host code) before the watchdog
// gives up and kills the process.
const CUT_RETRY_MS = 1000;
const HOOK = Symbol.for('light.stall-sample');
const CUT = Symbol.for('light.stall-cut');

const watchdog = `
// getBuiltinModule, not require: the worker inherits the process's flags, which may make eval code ESM.
const { parentPort, workerData: { beat, stallMs, pollMs, cutSocket, graceMs, retryMs } } =
  process.getBuiltinModule('node:worker_threads');
const inspector = process.getBuiltinModule('node:inspector');
const fs = process.getBuiltinModule('node:fs');
const net = process.getBuiltinModule('node:net');
const report = (kind, error) => parentPort.postMessage({ kind, message: String(error?.message ?? error) });
let seen = Atomics.load(beat, 0), since = performance.now(), taken = 0, session, cutting = false;
// One inspector session per stall, disconnected once its replies are in: one still connected when the process
// exits makes Node wait for it.
function close() {
  if (!session) return;
  session.closing = true;
  if (session.pending === 0) session.disconnect();
  session = undefined;
}
function post(method, params, callback) {
  if (!session) {
    const fresh = Object.assign(new inspector.Session(), { pending: 0 });
    fresh.connectToMainThread();
    session = fresh;
  }
  const current = session;
  current.pending++;
  current.post(method, params, (error, reply) => {
    if (--current.pending === 0 && current.closing) current.disconnect();
    callback(error, reply);
  });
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
    post('Runtime.evaluate', { expression: 'globalThis[Symbol.for("light.stall-sample")](' + tick + ')' }, (error, reply) => {
      if (error) report('connect', error);
      else if (reply?.exceptionDetails)
        report('hook', reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    });
  } catch (error) {
    session = undefined;
    report('connect', error);
  }
}, pollMs);

// The process leads its own group (src/broker/shard.rs), which takes its extensions' children too; a process that
// does not (one run by hand) ends alone.
function die(target, reason) {
  try {
    fs.writeSync(2, 'shared-host: could not cut off session ' + target + ' (' + reason + '); ending the shard\\n');
    fs.writeSync(1, JSON.stringify({ blame: target }) + '\\n');
  } catch {}
  try {
    process.kill(-process.pid, 'SIGKILL');
  } catch {}
  process.kill(process.pid, 'SIGKILL');
}

// Cut off the stall if the cut hook agrees it is target's; answer({idle}) when there is no stall, ({busy}) when it
// is another session's, ({cut}) once the termination is sent. A refusal is retried for CUT_RETRY_MS, then ends the
// process, as does a hook that does not answer or a termination that does not end the stall within CUT_GRACE_MS.
function cut(target, answer) {
  const tick = Atomics.load(beat, 0);
  if (tick !== seen || performance.now() - since < stallMs) return answer({ idle: true });
  if (cutting) return answer({ pending: true });
  cutting = true;
  const end = reply => {
    cutting = false;
    answer(reply);
  };
  const until = performance.now() + retryMs;
  const attempt = () => {
    if (Atomics.load(beat, 0) !== tick) return end({ idle: true });
    const late = setTimeout(() => die(target, 'it is blocked outside JavaScript'), graceMs);
    const expression = 'globalThis[Symbol.for("light.stall-cut")](' + tick + ', ' + JSON.stringify(target) + ')';
    try {
      post('Runtime.evaluate', { expression, returnByValue: true }, (error, reply) => {
        clearTimeout(late);
        const verdict = error
          ? { refuse: error.message }
          : reply.exceptionDetails
            ? { refuse: reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text }
            : reply.result.value;
        if (verdict?.stale) return end({ idle: true });
        if (verdict?.busy) return end(verdict);
        if (!verdict?.cut) {
          if (performance.now() < until) return setTimeout(attempt, pollMs);
          return die(target, verdict?.refuse ?? 'no verdict');
        }
        // shortcut: the stall can end between the hook's answer and the termination, which would then end whatever
        // runs next; the window is the round trip to this thread. Upgrade if V8 ever offers a conditional terminate.
        if (Atomics.load(beat, 0) !== tick) return end({ idle: true });
        post('Runtime.terminateExecution', {}, () => {});
        setTimeout(() => Atomics.load(beat, 0) === tick && die(target, 'it was still blocked after the cut-off'), graceMs);
        end({ cut: true });
      });
    } catch (error) {
      clearTimeout(late);
      session = undefined;
      end({ refuse: String(error.message) });
    }
  };
  attempt();
}

if (cutSocket) {
  fs.rmSync(cutSocket, { force: true });
  net
    .createServer(socket => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.on('data', chunk => {
        buffer += chunk;
        const end = buffer.indexOf('\\n');
        if (end === -1) return;
        socket.removeAllListeners('data');
        let request;
        try {
          request = JSON.parse(buffer.slice(0, end));
        } catch {}
        if (request?.op !== 'cut' || typeof request.session !== 'string')
          return socket.end(JSON.stringify({ ok: false, reason: 'expected {op: "cut", session}' }) + '\\n');
        cut(request.session, reply => socket.end(JSON.stringify({ ok: true, ...reply }) + '\\n'));
      });
    })
    .on('error', error => report('cut', error))
    .listen(cutSocket)
    .unref();
}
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
// With cutSocket, the watchdog takes cut requests there; cut({target, frames, samples}) then runs inside the
// blocking code, with this stall's samples and one taken now, and returns {cut: true} to have it terminated,
// {busy: <session>} for another session's stall, or {refuse: reason}.
export function watchStalls({ sample, onStall, onError, cutSocket, cut }) {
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
  globalThis[CUT] = (tick, target) => {
    if (tick !== Atomics.load(beat, 0)) return { stale: true };
    const frames = callsites();
    return cut({ target, frames, samples: [...samples, sample(frames)] });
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
    worker = new Worker(watchdog, {
      eval: true,
      workerData: {
        beat,
        stallMs: STALL_MS,
        pollMs: POLL_MS,
        cutSocket,
        graceMs: CUT_GRACE_MS,
        retryMs: CUT_RETRY_MS,
      },
    });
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
      delete globalThis[CUT];
      return worker?.terminate();
    },
  };
}
