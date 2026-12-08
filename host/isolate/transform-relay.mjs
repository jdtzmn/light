// Worker thread between transpile-cache.mjs and the transform process (transform-child.mjs). The host thread posts
// requests: require() blocks in Atomics.wait on the request's `done` flags, since compile() is synchronous, and
// import() awaits the reply on the port (#56). This thread hands the child, which it starts on first use, one request
// at a time, times it, and posts the reply, waking the host if it is waiting. Requests go in arrival order, except
// that a require(), which holds the whole host, goes right after the transform in progress. When the transform
// fails (the child dies or takes longer than `timeout`), that request gets the failure and the queued ones go to a
// fresh child. The host stops this thread by closing its port: it then kills the child and ends once the child has
// exited. Only this thread's event loop can reap the child, so terminating the worker instead would leave the child
// defunct under the host.
import { fork } from 'node:child_process';
import { workerData } from 'node:worker_threads';

const { port, env, timeout } = workerData;
let child;
let timer;
let closed = false;
const queue = []; // { id, done, request }; the child is transforming queue[0]

function reply(message) {
  const [{ done }] = queue.splice(0, 1);
  port.postMessage(message);
  if (done) {
    Atomics.store(done, 0, 1); // done[0]: replied; done[1]: received
    Atomics.notify(done, 0);
  }
  next();
}

// The transform of queue[0] failed (or the idle child died): the child goes, and the next request starts a fresh one.
function fail(reason, fatal) {
  clearTimeout(timer);
  child?.kill();
  child = undefined;
  if (queue.length) reply({ id: queue[0].id, failed: reason, fatal });
}

function start() {
  // stderr goes where the host's goes (lightd's log for a hosted shard).
  const forked = fork(new URL('./transform-child.mjs', import.meta.url), {
    env,
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  child = forked;
  // A late exit or error, after this child has been given up on, is not news.
  const failed = (reason, fatal) => child === forked && fail(reason, fatal);
  forked.on('message', message => {
    if (child !== forked) return;
    clearTimeout(timer);
    reply(message);
  });
  forked.on('error', error => failed(error.message));
  // Killed by a signal: maybe the OOM killer on a huge file, which the host must not then transform itself.
  forked.on('exit', (code, signal) => failed(`exited with ${signal ?? `code ${code}`}`, signal !== null));
}

function next() {
  const head = queue[0];
  if (!head || closed) return;
  try {
    if (!child) start();
    const sent = child;
    sent.send({ id: head.id, ...head.request }, error => error && child === sent && fail(error.message));
  } catch (error) {
    // fork() or send() throwing (EMFILE, a closed channel): the host must not wait out a timeout.
    fail(error.message);
    return;
  }
  // No reply in time: maybe a file the transform cannot finish, which the host must not then transform itself.
  timer = setTimeout(() => fail(`no reply in ${timeout / 1000} s`, true), timeout);
}

port.on('message', message => {
  if (message.done) {
    Atomics.store(message.done, 1, 1);
    queue.splice(1, 0, message);
  } else queue.push(message);
  if (queue.length === 1) next();
});
port.on('close', () => {
  // Nothing more to reply to: the child's exit must not start another.
  closed = true;
  queue.length = 0;
  clearTimeout(timer);
  const last = child;
  child = undefined;
  last?.kill();
});
