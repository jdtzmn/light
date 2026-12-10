// Worker thread between transpile-cache.mjs and the transform processes (transform-child.mjs). The host thread posts
// requests: require() blocks in Atomics.wait on the request's `done` flags, since compile() is synchronous, and
// import() awaits the reply on the port (#56). This thread hands each request to a pool of up to `workers` children,
// which it starts as requests need them, times every transform, and posts the replies, waking the host if it is
// waiting. A child transforms one file at a time. The next request is the oldest require() (it holds the whole host),
// else the oldest import(), else the largest prefetch (#49): started largest first, the files that end last are the
// small ones. Prefetches take at most all but one child, so a load that arrives always has one to start on (a
// require() holds the whole host). A prefetch the host comes to need is boosted to import. At most one transform of a
// file over HUGE_BYTES runs at a time: a 7 MB bundle grows its process by ~1.4 GB (#41), which several at once
// would multiply. When a transform fails (its child dies or takes longer than `timeout`), that request gets the
// failure, that child goes, and the other requests carry on with the rest and with fresh children. The host stops
// this thread by closing its port: it then kills the children and ends once they have exited. Only this thread's
// event loop can reap them, so terminating the worker instead would leave them defunct under the host.
import { fork } from 'node:child_process';
import { workerData } from 'node:worker_threads';

const { port, env, timeout, workers } = workerData;
const HUGE_BYTES = 1 << 20;
let closed = false;
const pending = []; // { id, done, request } not yet handed to a child
const slots = new Set(); // { child, busy: { id, done, request } | undefined, timer }

const huge = request => (request.size ?? 0) > HUGE_BYTES;
const rank = ({ done, request }) => (done ? 0 : request.priority === 'prefetch' ? 2 : 1);
const PREFETCH_SLOTS = Math.max(1, workers - 1);

// The pending request to start next on a free child, or undefined.
function pick() {
  const hugeBusy = [...slots].some(slot => slot.busy && huge(slot.busy.request));
  const prefetching = [...slots].filter(slot => slot.busy?.request.priority === 'prefetch').length;
  let best;
  for (const candidate of pending) {
    if (hugeBusy && huge(candidate.request)) continue;
    if (prefetching >= PREFETCH_SLOTS && rank(candidate) === 2) continue;
    if (
      !best ||
      rank(candidate) < rank(best) ||
      (rank(candidate) === 2 && rank(best) === 2 && (candidate.request.size ?? 0) > (best.request.size ?? 0))
    )
      best = candidate;
  }
  return best;
}

function finish(slot, message) {
  const { done } = slot.busy;
  slot.busy = undefined;
  port.postMessage(message);
  if (done) {
    Atomics.store(done, 0, 1); // done[0]: replied; done[1]: received
    Atomics.notify(done, 0);
  }
}

// The child of `slot` failed, or died while idle: it goes, and a request that needs a child starts a fresh one.
function fail(slot, reason, fatal) {
  clearTimeout(slot.timer);
  slots.delete(slot);
  slot.child.kill();
  if (slot.busy) finish(slot, { id: slot.busy.id, failed: reason, fatal });
  dispatch();
}

function start() {
  // stderr goes where the host's goes (lightd's log for a hosted shard).
  const forked = fork(new URL('./transform-child.mjs', import.meta.url), {
    env,
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const slot = { child: forked, busy: undefined, timer: undefined };
  slots.add(slot);
  // A late exit or error, after this child has been given up on, is not news.
  const failed = (reason, fatal) => slots.has(slot) && fail(slot, reason, fatal);
  forked.on('message', message => {
    if (!slots.has(slot) || !slot.busy) return;
    clearTimeout(slot.timer);
    finish(slot, message);
    dispatch();
  });
  forked.on('error', error => failed(error.message));
  // Killed by a signal: maybe the OOM killer on a huge file, which the host must not then transform itself.
  forked.on('exit', (code, signal) => failed(`exited with ${signal ?? `code ${code}`}`, signal !== null));
  return slot;
}

// Hands pending requests to free children, starting children up to the pool size.
function dispatch() {
  while (!closed) {
    const next = pick();
    if (!next) return;
    let slot = [...slots].find(candidate => !candidate.busy);
    if (!slot) {
      if (slots.size >= workers) return;
      try {
        slot = start();
      } catch (error) {
        // fork() throwing (EMFILE): the host must not wait out a timeout. Nothing is wrong with the transform
        // process or the file, so it is not a failure to count.
        pending.splice(pending.indexOf(next), 1);
        port.postMessage({ id: next.id, failed: error.message, uncounted: true });
        if (next.done) {
          Atomics.store(next.done, 0, 1);
          Atomics.notify(next.done, 0);
        }
        continue;
      }
    }
    pending.splice(pending.indexOf(next), 1);
    slot.busy = next;
    try {
      const sent = slot.child;
      sent.send(
        { id: next.id, ...next.request },
        error => error && slots.has(slot) && slot.child === sent && fail(slot, error.message),
      );
    } catch (error) {
      fail(slot, error.message); // a closed channel
      continue;
    }
    // No reply in time: maybe a file the transform cannot finish, which the host must not then transform itself.
    slot.timer = setTimeout(() => fail(slot, `no reply in ${timeout / 1000} s`, true), timeout);
  }
}

port.on('message', message => {
  if (message.boost !== undefined) {
    // Pending or already started: either way it no longer counts as a prefetch.
    const boosted =
      pending.find(({ id }) => id === message.boost) ?? [...slots].find(slot => slot.busy?.id === message.boost)?.busy;
    if (boosted) boosted.request = { ...boosted.request, priority: undefined };
    return;
  }
  if (message.done) Atomics.store(message.done, 1, 1);
  pending.push(message);
  dispatch();
});
port.on('close', () => {
  // Nothing more to reply to: the children's exits must not start others.
  closed = true;
  pending.length = 0;
  for (const slot of slots) {
    clearTimeout(slot.timer);
    slot.child.kill();
  }
  slots.clear();
});
