#!/usr/bin/env node
// Shared host: many Pi sessions, one Node Worker each, in one process. The broker talks NDJSON on
// LIGHT_HOST_CONTROL, one request per connection, like the dedicated host's control socket:
//   {op:'spawn', session, args, cwd, env?, columns?, rows?} -> {ok, session, threadId}
//   {op:'attach', session} -> {ok} and then the connection carries the session's terminal bytes
//   {op:'resize', session, columns, rows}
//   {op:'status'|'redraw'|'nap'|'wake'|'focus'|'quit', session} -> the dedicated host's reply
//   {op:'wait', session} -> a {relaunch: {session, args}} line whenever the session file, model or
//     thinking level changes (how to resume it elsewhere if this process dies), then {ok, exitCode}
//     once the session's worker has exited; a {claim: {serial, file, attach}} line when the session opens a
//     session file, held until a wait comes (the broker answers with {op:'claimed', session, serial, owner});
//     while the session starts, a {progress: {index, name}} line for each extension it loads (the latest is
//     repeated to a wait that comes later), and a {warning} line (also repeated) if it can't watch Pi's loads
//   {op:'kill', session} -> {ok}: terminates the worker without Pi's shutdown
//   {op:'list'} -> {ok, sessions: [{session, threadId}]}
import { createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { endGroup, onLightdGone } from './lifeline.mjs';

// LIGHT_WORKER_SESSION swaps in another per-session program (the broker tests' stub).
const entry = process.env.LIGHT_WORKER_SESSION
  ? pathToFileURL(process.env.LIGHT_WORKER_SESSION)
  : new URL('./worker-session.mjs', import.meta.url);
const control = process.env.LIGHT_HOST_CONTROL;
// lightd reads sessions' claims on their wait streams (host/session-claim.mjs).
const claims = process.env.LIGHT_HOST_CLAIMS === '1';
delete process.env.LIGHT_HOST_CLAIMS;
// shortcut: output before lightd connects the session's terminal stream is kept up to this cap, then dropped.
// Upgrade to backpressure (pause the worker) if output loss ever matters.
const PENDING_OUTPUT_LIMIT = 1024 * 1024;
// A worker that runs out of heap ends alone (ERR_WORKER_OUT_OF_MEMORY) instead of taking the host down.
const resourceLimits = { maxOldGenerationSizeMb: Number(process.env.LIGHT_WORKER_HEAP_MB) || 2048 };
// On SIGTERM or SIGHUP each session gets Pi's own quit (session_shutdown runs) before this deadline.
const SHUTDOWN_TIMEOUT = 5000;
const sessions = new Map();
// The host's stderr is lightd's. Once lightd is gone its reader is too, and a write that fails with EPIPE must not
// crash the host mid-shutdown, before it has ended its sessions and their process group (shared-host.mjs does this too).
process.stderr.on('error', () => {});

// A session's report for lightd.log (stderr is lightd's), once per distinct text however many sessions say it.
const logged = new Set();
function logOnce(message) {
  if (logged.has(message)) return;
  logged.add(message);
  process.stderr.write(`worker-host: ${message}\n`);
}

function spawnSession({ session, args = [], cwd, env = process.env, columns = 80, rows = 24 }) {
  if (typeof session !== 'string' || !session || sessions.has(session)) throw new Error('session id missing or in use');
  if (typeof cwd !== 'string') throw new Error('cwd is required');
  env = { ...env };
  const worker = new Worker(entry, {
    argv: args,
    env,
    workerData: { cwd, columns, rows, claims },
    resourceLimits,
    stdin: true,
    stdout: true,
    stderr: true,
  });
  const state = {
    worker,
    client: undefined,
    pending: [],
    pendingBytes: 0,
    replies: new Map(),
    serial: 0,
    exitCode: undefined,
    relaunch: undefined,
    progress: undefined,
    activity: undefined,
    // How the terminal resumes the session (host/program-resume.mjs), kept for a late `wait`.
    programResume: undefined,
    warning: undefined,
    waiters: new Set(),
    claims: [],
    endReason: undefined,
    forced: false,
  };
  sessions.set(session, state);
  // Like a PTY, stdout and stderr share the one terminal.
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', data => output(state, data));
  worker.on('message', message => {
    if (message.type === 'relaunch') {
      state.relaunch = { session: message.session, args: message.args };
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ relaunch: state.relaunch })}\n`);
      return;
    }
    if (message.type === 'relocated') {
      state.relocated = message.resume;
      return;
    }
    if (message.type === 'claim') return claim(state, message.claim);
    if (message.type === 'end') {
      state.endReason = message.reason;
      // A quit Light ended itself (controller.mjs endQuit()), not Pi's own lost terminal or crash: see stop().
      state.forced ||= message.forced === true;
      return;
    }
    if (message.type === 'warning') {
      // lightd logs it once, however many sessions and shards say it.
      state.warning = message.message;
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ warning: state.warning })}\n`);
      return;
    }
    if (message.type === 'programResume') {
      state.programResume = message.programResume;
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ programResume: state.programResume })}\n`);
      return;
    }
    if (message.type === 'activity') {
      state.activity = message.activity;
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ activity: state.activity })}\n`);
      return;
    }
    if (message.type === 'log') return logOnce(message.message);
    if (message.type === 'note') return process.stderr.write(`worker-host: session ${session}: ${message.message}\n`);
    if (message.type === 'progress') {
      state.progress = { index: message.index, name: message.name };
      for (const socket of state.waiters) socket.write(`${JSON.stringify({ progress: state.progress })}\n`);
      return;
    }
    if (message.type !== 'reply') return;
    state.replies.get(message.id)?.(message.reply);
    state.replies.delete(message.id);
  });
  // Like a process on a PTY, an uncaught error reaches the terminal before the session ends.
  worker.on('error', error => {
    output(state, `${error?.stack ?? error}\n`);
    state.endReason ??= `uncaught error: ${String(error?.stack ?? error).split('\n')[0]}`;
  });
  worker.on('exit', code => {
    state.exitCode = code;
    if (state.forced) forcedEnds++;
    for (const resolve of state.replies.values())
      resolve({ ok: false, gone: true, renderer: 'exited', activity: 'idle', reason: 'session exited' });
    state.client?.end();
    for (const socket of state.waiters)
      socket.end(
        `${JSON.stringify({ ok: true, exitCode: code, ...(state.endReason && { reason: state.endReason }), ...(state.relocated && { relocated: state.relocated }) })}\n`,
      );
    sessions.delete(session);
  });
  return { ok: true, session, threadId: worker.threadId };
}

function output(state, data) {
  // Pi has drawn, so its start is over: a later wait hears no stale step.
  state.progress = undefined;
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
  socket.on('data', data => state.worker.stdin.write(data));
  socket.on('close', () => {
    if (state.client === socket) state.client = undefined;
  });
}

// A claim must reach the broker once: it waits for a wait if none is open yet.
function claim(state, claim) {
  const line = `${JSON.stringify({ claim })}\n`;
  if (state.waiters.size === 0) return state.claims.push(line);
  for (const socket of state.waiters) socket.write(line);
}

function forward(state, op, request = { op }) {
  const id = ++state.serial;
  return new Promise(resolve => {
    state.replies.set(id, resolve);
    state.worker.postMessage({ type: 'control', id, op, request });
  });
}

async function handle(request, socket) {
  if (request.op === 'spawn') return spawnSession(request);
  if (request.op === 'list')
    return {
      ok: true,
      sessions: [...sessions].map(([session, state]) => ({ session, threadId: state.worker.threadId })),
    };
  const state = sessions.get(request.session);
  if (!state) return { ok: false, gone: true, renderer: 'exited', activity: 'idle', reason: 'unknown session' };
  switch (request.op) {
    case 'attach':
      socket.write(`${JSON.stringify({ ok: true })}\n`);
      attach(state, socket);
      return undefined;
    case 'resize':
      state.worker.postMessage({ type: 'resize', columns: request.columns, rows: request.rows });
      return { ok: true };
    case 'wait':
      if (state.relaunch) socket.write(`${JSON.stringify({ relaunch: state.relaunch })}\n`);
      socket.write(state.claims.splice(0).join(''));
      if (state.warning) socket.write(`${JSON.stringify({ warning: state.warning })}\n`);
      if (state.progress) socket.write(`${JSON.stringify({ progress: state.progress })}\n`);
      if (state.activity) socket.write(`${JSON.stringify({ activity: state.activity })}\n`);
      if (state.programResume) socket.write(`${JSON.stringify({ programResume: state.programResume })}\n`);
      state.waiters.add(socket);
      socket.on('close', () => state.waiters.delete(socket));
      return undefined;
    case 'kill':
      await state.worker.terminate();
      return { ok: true };
    default:
      return forward(state, request.op, request);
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
      // attach: the connection is now the terminal; bytes after the request line are input. wait:
      // the connection stays open for its reports.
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
// Quits Light ended itself (controller.mjs endQuit()), however long before the host stops, which Pi did not get to
// finish: their extensions' children, which share the group, are ended with the group as a kill's are.
let forcedEnds = 0;
async function stop() {
  if (stopping) return;
  stopping = true;
  server.close();
  const exited = [...sessions.values()].map(state => new Promise(resolve => state.worker.once('exit', resolve)));
  for (const state of sessions.values()) void forward(state, 'quit');
  let late = false;
  // Not unref'd: with its sessions hung the host may have nothing else alive, and would exit before this fires
  // and ends the group.
  const deadline = new Promise(resolve =>
    setTimeout(() => {
      late = true;
      resolve();
    }, SHUTDOWN_TIMEOUT),
  );
  await Promise.race([Promise.all(exited), deadline]);
  // A session's own quit that Light ended counts as one that outlasted the deadline: its untracked children would
  // otherwise outlive the host. Ending the group ends whatever worker is still in it too, so no worker is terminated
  // under a quit that is just finishing (a terminate racing a worker's own exit can leave the exit unreported).
  if (late || forcedEnds > 0) {
    endGroup();
    process.exit(0);
  }
  await Promise.all([...sessions.values()].map(state => state.worker.terminate()));
  process.exit(0);
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop);
// Without lightd no client can reach the sessions again: they end as on a hung-up terminal.
onLightdGone(stop);
