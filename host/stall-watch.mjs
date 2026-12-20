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
// A stall can also be time the whole process was stopped, not blocked: system sleep, SIGSTOP, App Nap or a
// throttled background process. macOS clocks keep counting through sleep (libuv's hrtime is mach_continuous_time),
// so the heartbeat gap is as long as the sleep. The watchdog's own poll stops with the process, so a gap in it
// that the process used next to no CPU over is that time: it is recorded as a freeze (when it began and ended),
// the stall window restarts, and no sample is taken after it. A sample taken on resume would see whatever ran next
// (a session's 1 s timer, say), not the code that stalled. onStall reports how much of the stall overlapped a
// freeze, so the host can leave it out of blame. A poll that is merely late (a loaded machine runs the watchdog
// late while the main thread works) used CPU, so it is not a freeze, and a real block keeps its samples.
//
// The watchdog also cuts a stall off when lightd asks, on its own socket since the main thread cannot answer: it
// evaluates the cut hook inside the blocking code, and if the hook agrees, the hook itself sends
// Runtime.terminateExecution as its last act, so the termination lands inside the stuck code and not in whatever
// runs after it. The evaluation itself can come too late: stuck code that returns just as it is sent leaves no
// interrupt check, and it runs in whatever runs next, before the heartbeat moves (a timer in the same list, say). The
// hook knows the stall by the tasks its samples were taken in, and refuses in another (origin()). The heartbeat
// moving again confirms the cut; until it does the watchdog asks again, and whatever it cannot cut off (a refusal
// that persists, a native call that does not return, a loop the termination did not end) it leaves stuck, and says
// so. A stall that lasts stuckMs is cut off unasked, whichever session it is in, counting at most STUCK_CPU times its
// main-thread CPU time: a stall the machine's load stretched is not stuck, and a native call that uses none cannot be
// cut off anyway.
import inspector from 'node:inspector';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const STALL_MS = 100;
const TICK_MS = 50;
const POLL_MS = 25;
// How long a cut request may take, whatever holds it up. A termination sent just before it may still take its
// landing time (CUT_LAND_MS): about 4 s in all, under lightd's 6 s CUT_TIMEOUT in src/broker/shard.rs.
const CUT_DEADLINE_MS = 3500;
// How long a termination may take to end the stall before the watchdog sends another.
const CUT_LAND_MS = 500;
// How long another session's stall is waited out before the answer is that it is busy.
const CUT_BUSY_MS = 1000;
const STUCK_CPU = 2;
// How many of the latest freezes the watchdog keeps for the main thread to measure a stall against.
const FREEZES = 32;
const HOOK = Symbol.for('light.stall-sample');
const CUT = Symbol.for('light.stall-cut');

const watchdog = `
// getBuiltinModule, not require: the worker inherits the process's flags, which may make eval code ESM.
const { parentPort, workerData: { beat, freezes, stallMs, pollMs, cutSocket, deadlineMs, landMs, busyMs, stuckMs } } =
  process.getBuiltinModule('node:worker_threads');
const inspector = process.getBuiltinModule('node:inspector');
const fs = process.getBuiltinModule('node:fs');
const net = process.getBuiltinModule('node:net');
const report = (kind, error) => parentPort.postMessage({ kind, message: String(error?.message ?? error) });
let seen = Atomics.load(beat, 0), since = performance.now(), taken = 0, session, cutting = false, tickets = 0, stuck;
let stuckAgain = 0, polled = performance.now(), polledCpu = cpuTime();
// The clock freezes are recorded in, which the main thread reads too: hrtime is one clock across threads, where
// each thread's performance.now() counts from its own start.
function clock() {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}
function cpuTime() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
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
  const now = performance.now();
  const gap = now - polled - pollMs;
  const used = cpuTime();
  const cpuMs = used - polledCpu;
  [polled, polledCpu] = [now, used];
  // The process itself was stopped: record when, and start the stall over, so nothing sampled after the resume is
  // blamed for it. A stopped process uses no CPU in the gap, only in the poll before it (a thread's worth); a main
  // thread working through the gap while the watchdog ran late used it all.
  if (gap >= stallMs / 2 && cpuMs < pollMs + gap / 2) {
    const end = clock(), at = (Atomics.load(beat, 2) % (freezes.length / 2)) * 2;
    [freezes[at], freezes[at + 1]] = [end - gap, end];
    Atomics.add(beat, 2, 1);
    since = now;
    taken = 0;
    stuckAgain = 0;
    close();
  }
  const tick = Atomics.load(beat, 0);
  if (tick !== seen) {
    seen = tick;
    since = performance.now();
    taken = 0;
    stuckAgain = 0;
    return close();
  }
  if (stuckMs && !cutting && stuck !== tick && performance.now() - since >= Math.max(stuckMs, stuckAgain)) {
    stuck = tick;
    // Not stuck yet by its CPU time: looked at again a stall's length later.
    cut(null, reply => {
      if (reply.early) [stuck, stuckAgain] = [undefined, performance.now() - since + Math.max(stallMs, reply.again ?? 0)];
    });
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

// Cut off the stall if the cut hook agrees it is target's (null: whichever session's it is). Answers {idle} when
// there is no stall, {busy} when it is another session's, {cut} once the termination has ended it, and {stuck:
// reason} when it cannot be cut off by the deadline; the session is then left as it is, unless the hook agreed
// ({ending: true}): the host then ends it once its stall does. Each hook evaluation carries a ticket in beat[1]
// that the hook claims (negating it) before it decides, so one that runs late (after a native call returns) once
// this request is over does nothing, and one already deciding at the deadline is waited for.
function cut(target, answer) {
  const tick = Atomics.load(beat, 0);
  if (tick !== seen || performance.now() - since < stallMs) return answer({ idle: true });
  if (cutting) return answer({ pending: true });
  cutting = true;
  let done = false, posted = 0, why = 'its stall is outside JavaScript (a native call that has not returned)';
  let evaluating = 0, expired = false;
  const busyUntil = performance.now() + busyMs;
  const end = reply => {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    Atomics.store(beat, 1, 0);
    cutting = false;
    answer(reply);
  };
  const giveUp = () => {
    if (posted) why = 'it was still blocked after ' + posted + ' terminations';
    const outcome = posted ? 'it ends once its stall does' : 'leaving it stuck';
    try {
      const who = target ? 'session ' + target : 'a stuck session';
      fs.writeSync(2, 'shared-host: could not cut off ' + who + ': ' + why + '; ' + outcome + '\\n');
    } catch {}
    end({ stuck: why, ...(posted && { ending: true }) });
  };
  const deadline = setTimeout(() => {
    if (evaluating && Atomics.compareExchange(beat, 1, evaluating, 0) !== evaluating) expired = true;
    else giveUp();
  }, deadlineMs);
  const attempt = () => {
    if (done) return;
    if (Atomics.load(beat, 0) !== tick) return end(posted ? { cut: true } : { idle: true });
    if (expired) return giveUp();
    const ticket = ++tickets;
    evaluating = ticket;
    Atomics.store(beat, 1, ticket);
    const expression = 'globalThis[Symbol.for("light.stall-cut")](' + tick + ', ' + ticket + ', ' + JSON.stringify(target) + ')';
    try {
      post('Runtime.evaluate', { expression, returnByValue: true }, (error, reply) => {
        evaluating = 0;
        if (done) return;
        const verdict = error
          ? { refuse: error.message }
          : reply.exceptionDetails
            ? { refuse: reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text }
            : reply.result.value;
        if (verdict?.stale) return attempt();
        if (verdict?.early) return end(verdict);
        if (verdict?.busy) return performance.now() < busyUntil && !expired ? setTimeout(attempt, pollMs) : end(verdict);
        if (!verdict?.cut) {
          why = verdict?.refuse ?? 'no verdict';
          return expired ? giveUp() : setTimeout(attempt, pollMs);
        }
        posted++;
        const sent = performance.now();
        const landed = () => {
          if (done) return;
          if (Atomics.load(beat, 0) !== tick) return end({ cut: true });
          setTimeout(performance.now() - sent < landMs ? landed : attempt, pollMs);
        };
        landed();
      });
    } catch (error) {
      session = undefined;
      evaluating = 0;
      why = String(error.message);
      setTimeout(attempt, pollMs);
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

// The clock freezes are recorded in (see the watchdog's).
function clock() {
  return Number(process.hrtime.bigint() / 1000n) / 1000;
}

// Stack frames as [{file, line, fn, async}], innermost first, whatever Error.prepareStackTrace the process has
// installed; with internal, Node's own frames too (file 'node:…'), and the whole stack.
function callsites({ internal = false } = {}) {
  const { prepareStackTrace, stackTraceLimit } = Error;
  Error.prepareStackTrace = (_, sites) => sites;
  Error.stackTraceLimit = internal ? Infinity : 64;
  try {
    return new Error().stack
      .slice(2)
      .map(site => ({
        file: site.getFileName(),
        line: site.getLineNumber(),
        fn: site.getFunctionName(),
        // Where the frame's function begins: the same for every frame of a call, wherever it has got to.
        start: `${site.getEnclosingLineNumber()}:${site.getEnclosingColumnNumber()}`,
        async: site.isAsync(),
      }))
      .filter(site => site.file && (internal || !site.file.startsWith('node:')))
      .map(site => (site.file.startsWith('file:') ? { ...site, file: fileURLToPath(site.file) } : site));
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

// The task a stack belongs to, by the function the outermost of its own frames runs: a timer's callback, a
// microtask's, the listener of an I/O event. Every interrupt check of one task finds the same, while it runs; the next
// task, another (or the same callback run again, which is as stuck). Frames from async stack traces are where awaits
// will resume, not callers. A stack only of Node's frames has none.
function origin(frames) {
  const outer = frames.findLast(frame => !frame.async && !frame.file.startsWith('node:'));
  return outer && `${outer.file}:${outer.start}`;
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

// sample(frames) runs inside the blocking code and describes it; onStall({ms, cpuMs, samples, frozenMs}) runs after
// the stall (cpuMs is the main thread's CPU time over it; frozenMs is how much of ms the whole process was stopped
// for, which the watchdog counted from its own poll gap); onError({kind, message}) when sampling fails: 'connect'
// (no inspector) or 'hook' (sample() threw). Stalls are measured either way. `ready` resolves once the watchdog runs;
// the watchdog and heartbeat are unref'd, so something else must keep the loop alive meanwhile.
// With cutSocket, the watchdog takes cut requests there; cut({target, frames, samples}) then runs inside the
// blocking code, with the whole stack (Node's frames included), this stall's samples and one taken now, and returns
// {cut: true} to have it terminated, {busy: <session>} for another session's stall, or {refuse: reason}. Given
// stuckMs, a stall that lasts that long is cut without a request, with target null.
export function watchStalls({ sample, onStall, onError, cutSocket, cut, stuckMs }) {
  // [0] the heartbeat; [1] the cut hook evaluation the watchdog is waiting on, if any; [2] how many freezes the
  // watchdog has recorded, each as [began, ended] in clock() ms in freezes, the latest FREEZES of them.
  const beat = new Int32Array(new SharedArrayBuffer(12));
  const freezes = new Float64Array(new SharedArrayBuffer(FREEZES * 2 * 8));
  let samples = [];
  // The tasks the samples were taken in (origin()).
  let tasks = new Set();
  let latest = -Infinity;
  // A late sample from a stall that has already ended carries an old tick and is dropped; one closer than
  // STALL_MS / 2 to the last is the same moment, not a second vote.
  globalThis[HOOK] = tick => {
    const now = performance.now();
    if (tick !== Atomics.load(beat, 0) || now - latest < STALL_MS / 2) return;
    latest = now;
    tasks.add(origin(callsites({ internal: true })));
    samples.push(sample(callsites()));
  };
  globalThis[CUT] = (tick, ticket, target) => {
    if (tick !== Atomics.load(beat, 0) || Atomics.compareExchange(beat, 1, ticket, -ticket) !== ticket)
      return { stale: true };
    const stalled = target === null ? Math.min(performance.now() - last, ((cpuTime() - cpu) / 1000) * STUCK_CPU) : 0;
    if (stalled < stuckMs && target === null) return { early: true };
    const frames = callsites({ internal: true });
    // Run after the stall ended, in the task after it, which the heartbeat has not reached yet: not the stall's to
    // judge. Asked again, it runs in the stall if one is still on, or finds the heartbeat moved. A cut asked for
    // before the first sample cannot tell.
    if (tasks.size && !tasks.has(origin(frames))) return { refuse: 'the stall had ended when the cut hook ran' };
    const own = frames.filter(frame => !frame.file.startsWith('node:'));
    const answer = cut({ target, frames, samples: [...samples, sample(own)], ...(target === null && { stalled }) });
    if (answer?.early) return answer;
    if (!answer?.cut) return answer;
    // Sent from inside the stuck code, as the last thing this hook runs: the termination lands at the interrupt check
    // this hook ran at, before the stuck code runs on (host/test/cut.test.mjs). Sent from the watchdog once this
    // returned, it could land in whatever ran after the stall ended; and one that lands in this hook is dropped with
    // it, so nothing may run after the post.
    const terminator = new inspector.Session();
    terminator.connect();
    terminator.post('Runtime.terminateExecution', () => terminator.disconnect());
    return answer;
  };
  const cpuTime = () => {
    const { user, system } = process.threadCpuUsage();
    return user + system;
  };
  let last = performance.now();
  let lastClock = clock();
  let cpu = cpuTime();
  // How much of [from, to] the recorded freezes cover. Each stall is measured against the freezes inside it alone, so
  // one too short to stall the heartbeat is not taken off a later stall.
  const frozenIn = (from, to) => {
    const count = Atomics.load(beat, 2);
    let ms = 0;
    for (let i = Math.max(0, count - FREEZES); i < count; i++) {
      const at = (i % FREEZES) * 2;
      ms += Math.max(0, Math.min(to, freezes[at + 1]) - Math.max(from, freezes[at]));
    }
    return ms;
  };
  // A stall is reported one tick after it is measured, once the watchdog has run again and recorded any freeze that
  // ended with it (the main thread can resume first).
  let pending;
  const report = ({ from, to, ...stall }) =>
    onStall({ ...stall, frozenMs: Math.min(stall.ms, Math.round(frozenIn(from, to))) });
  const timer = setInterval(() => {
    Atomics.add(beat, 0, 1);
    const now = performance.now();
    const nowClock = clock();
    const ms = Math.round(now - last - TICK_MS);
    const used = cpuTime();
    const cpuMs = Math.round((used - cpu) / 1000);
    const from = lastClock;
    [last, lastClock, cpu] = [now, nowClock, used];
    const taken = samples;
    samples = [];
    tasks = new Set();
    if (pending) report(pending);
    pending = ms >= STALL_MS ? { ms, cpuMs, samples: taken, from, to: nowClock } : undefined;
  }, TICK_MS);
  timer.unref();
  let worker;
  let ready;
  try {
    worker = new Worker(watchdog, {
      eval: true,
      workerData: {
        beat,
        freezes,
        stallMs: STALL_MS,
        pollMs: POLL_MS,
        cutSocket,
        deadlineMs: CUT_DEADLINE_MS,
        landMs: CUT_LAND_MS,
        busyMs: CUT_BUSY_MS,
        stuckMs: cut && stuckMs,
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
      if (pending) report(pending);
      pending = undefined;
      delete globalThis[HOOK];
      delete globalThis[CUT];
      return worker?.terminate();
    },
  };
}
