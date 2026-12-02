#!/usr/bin/env node
// Shared host: many Pi sessions, one Node Worker each, in one process. The broker talks NDJSON on
// LIGHT_HOST_CONTROL, one request per connection, like the dedicated host's control socket:
//   {op:'spawn', session, args, cwd, env?, columns?, rows?, storage?} -> {ok, session, threadId}
//   {op:'attach', session} -> {ok} and then the connection carries the session's terminal bytes
//   {op:'resize', session, columns, rows}
//   {op:'status'|'redraw'|'nap'|'wake'|'focus'|'quit', session} -> the dedicated host's reply
//   {op:'wait', session} -> {ok, exitCode} once the session's worker has exited
//   {op:'list'} -> {ok, sessions: [{session, threadId}]}
import { createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { acquireSlotLease } from '../storage/lease.mjs';

const entry = new URL('./worker-session.mjs', import.meta.url);
const control = process.env.LIGHT_HOST_CONTROL;
// shortcut: output while no client is attached is kept up to this cap, then dropped; the broker
// redraws on attach anyway. Upgrade to backpressure (pause the worker) if output loss ever matters.
const DETACHED_OUTPUT_LIMIT = 1024 * 1024;
// A worker that runs out of heap ends alone (ERR_WORKER_OUT_OF_MEMORY) instead of taking the host down.
const resourceLimits = { maxOldGenerationSizeMb: Number(process.env.LIGHT_WORKER_HEAP_MB) || 2048 };
// On SIGTERM or SIGHUP each session gets Pi's own quit (session_shutdown runs) before this deadline.
const SHUTDOWN_TIMEOUT = 5000;
const sessions = new Map();

function spawnSession({ session, args = [], cwd, env = process.env, columns = 80, rows = 24, storage }) {
  if (typeof session !== 'string' || !session || sessions.has(session)) throw new Error('session id missing or in use');
  if (typeof cwd !== 'string') throw new Error('cwd is required');
  env = { ...env };
  let lease;
  if (storage) {
    // The lease refuses worker threads, so the host thread holds it for the life of the worker.
    lease = acquireSlotLease(storage);
    env.PI_CODING_AGENT_SESSION_DIR = lease.directory;
  }
  const worker = new Worker(entry, { argv: args, env, workerData: { cwd, columns, rows }, resourceLimits, stdin: true, stdout: true, stderr: true });
  const state = { worker, lease, client: undefined, pending: [], pendingBytes: 0, replies: new Map(), serial: 0, exitCode: undefined, waiters: [] };
  sessions.set(session, state);
  // Like a PTY, stdout and stderr share the one terminal.
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', data => output(state, data));
  worker.on('message', message => {
    if (message.type !== 'reply') return;
    state.replies.get(message.id)?.(message.reply);
    state.replies.delete(message.id);
  });
  // Like a process on a PTY, an uncaught error reaches the terminal before the session ends.
  worker.on('error', error => output(state, `${error?.stack ?? error}\n`));
  worker.on('exit', code => {
    state.exitCode = code;
    state.lease?.db.close();
    for (const resolve of state.replies.values()) resolve({ ok: false, renderer: 'exited', activity: 'idle', reason: 'session exited' });
    state.client?.end();
    for (const resolve of state.waiters) resolve({ ok: true, exitCode: code });
    sessions.delete(session);
  });
  return { ok: true, session, threadId: worker.threadId };
}

function output(state, data) {
  if (state.client) return state.client.write(data);
  const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  if (state.pendingBytes + size > DETACHED_OUTPUT_LIMIT) return;
  state.pending.push(data);
  state.pendingBytes += size;
}

function attach(state, socket) {
  state.client?.end();
  state.client = socket;
  for (const data of state.pending) socket.write(data);
  state.pending = [];
  state.pendingBytes = 0;
  socket.on('data', data => state.worker.stdin.write(data));
  socket.on('close', () => { if (state.client === socket) state.client = undefined; });
}

function forward(state, op) {
  const id = ++state.serial;
  return new Promise(resolve => {
    state.replies.set(id, resolve);
    state.worker.postMessage({ type: 'control', id, op });
  });
}

async function handle(request, socket) {
  if (request.op === 'spawn') return spawnSession(request);
  if (request.op === 'list') return { ok: true, sessions: [...sessions].map(([session, state]) => ({ session, threadId: state.worker.threadId })) };
  const state = sessions.get(request.session);
  if (!state) return { ok: false, renderer: 'exited', activity: 'idle', reason: 'unknown session' };
  switch (request.op) {
    case 'attach':
      socket.write(`${JSON.stringify({ ok: true })}\n`);
      attach(state, socket);
      return undefined;
    case 'resize':
      state.worker.postMessage({ type: 'resize', columns: request.columns, rows: request.rows });
      return { ok: true };
    case 'wait':
      return new Promise(resolve => state.waiters.push(resolve));
    default:
      return forward(state, request.op);
  }
}

if (!control) {
  process.stderr.write('worker-host: LIGHT_HOST_CONTROL is required\n');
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
    let reply;
    try {
      reply = await handle(JSON.parse(buffer.subarray(0, end).toString('utf8')), socket);
    } catch (error) {
      reply = { ok: false, reason: error.message };
    }
    if (reply === undefined) {
      // attach: the connection is now the terminal; bytes after the request line are input.
      const rest = buffer.subarray(end + 1);
      if (rest.length) socket.emit('data', rest);
      return;
    }
    socket.end(`${JSON.stringify(reply)}\n`);
  };
  socket.on('data', onData);
});
server.listen(control);
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    server.close();
    const exited = [...sessions.values()].map(state => new Promise(resolve => state.worker.once('exit', resolve)));
    for (const state of sessions.values()) void forward(state, 'quit');
    const deadline = new Promise(resolve => setTimeout(resolve, SHUTDOWN_TIMEOUT).unref());
    await Promise.race([Promise.all(exited), deadline]);
    await Promise.all([...sessions.values()].map(state => state.worker.terminate()));
    process.exit(0);
  });
}
