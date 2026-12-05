// Worker thread between transpile-cache.mjs and the transform process (transform-child.mjs). The host thread posts
// a request and blocks in Atomics.wait, since compile() is synchronous; this thread forwards the request to the
// child, which it starts on first use, and wakes the host with the reply. The host stops it by closing its port:
// this thread then kills the child and ends once the child has exited. Only this thread's event loop can reap the
// child, so terminating the worker instead would leave the child defunct under the host.
import { fork } from 'node:child_process';
import { workerData } from 'node:worker_threads';

const { port, env } = workerData;
let child;
let pending;

function reply(message) {
  const done = pending;
  if (!done) return; // a late exit or error, after the host has its reply
  pending = undefined;
  port.postMessage(message);
  Atomics.store(done, 0, 1);
  Atomics.notify(done, 0);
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
  const failed = (reason, fatal) => {
    forked.kill();
    if (child === forked) child = undefined;
    reply({ failed: reason, fatal });
  };
  forked.on('message', reply);
  forked.on('error', error => failed(error.message));
  // Killed by a signal: maybe the OOM killer on a huge file, which the host must not then transform itself.
  forked.on('exit', (code, signal) => failed(`exited with ${signal ?? `code ${code}`}`, signal !== null));
}

port.on('message', ({ done, request }) => {
  pending = done;
  try {
    if (!child) start();
    child.send(request, error => error && reply({ failed: error.message }));
  } catch (error) {
    // fork() or send() throwing (EMFILE, a closed channel): the host must not wait out its timeout.
    reply({ failed: error.message });
  }
});
port.on('close', () => child?.kill());
