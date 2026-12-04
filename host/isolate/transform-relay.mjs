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
  pending = undefined;
  port.postMessage(message);
  Atomics.store(done, 0, 1);
  Atomics.notify(done, 0);
}

function start() {
  // stderr goes where the host's goes (lightd's log for a hosted shard).
  child = fork(new URL('./transform-child.mjs', import.meta.url), {
    env,
    execArgv: [],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const failed = reason => {
    child = undefined;
    if (pending) reply({ failed: reason });
  };
  child.on('message', reply);
  child.on('error', error => failed(error.message));
  child.on('exit', (code, signal) => failed(`exited with ${signal ?? `code ${code}`}`));
}

port.on('message', ({ done, request }) => {
  pending = done;
  if (!child) start();
  child.send(request, error => error && pending && reply({ failed: error.message }));
});
port.on('close', () => child?.kill());
