import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { eventually } from '../../tests/harness/sandbox.mjs';
import { call, session } from './worker-helpers.mjs';

export const sharedHost = fileURLToPath(new URL('../shared-host.mjs', import.meta.url));
// What lightd passes for the shared model: extension isolation needs them (host/isolate/index.mjs).
export const sharedNodeArgs = [
  '--experimental-vm-modules',
  '--experimental-import-meta-resolve',
  '--no-warnings=ExperimentalWarning',
  '--no-force-async-hooks-checks',
];

// The shared host on its control socket, with worker-helpers' client terminals for its sessions. The host runs in
// its own directory (`cwd`), so a session's relative path that escapes to the host's cwd shows up there.
export async function startSharedHost({ env = {}, nodeArgs = [], path = sharedHost } = {}) {
  const dir = realpathSync(mkdtempSync('/tmp/light-shared-host-'));
  const socket = join(dir, 'host.sock');
  const child = spawn(process.execPath, [...sharedNodeArgs, ...nodeArgs, path], {
    cwd: dir,
    // fd 3 is the lifeline lightd holds (src/broker/shard.rs).
    env: { ...process.env, ...env, LIGHT_HOST_CONTROL: socket, LIGHT_HOST_LIFELINE: '3' },
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', data => {
    stdout += data;
  });
  child.stderr.on('data', data => {
    stderr += data;
  });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  await eventually(
    'shared host socket',
    async () => {
      if (child.exitCode !== null) throw new Error(`shared host exited: ${stderr}`);
      // The stall watchdog's cut-off socket comes up in its own thread, after the host's.
      if (!existsSync(`${socket}.cut`)) return false;
      try {
        return (await call(socket, { op: 'list' })).ok;
      } catch {
        return false;
      }
    },
    { ms: 20000 },
  );
  return {
    pid: child.pid,
    cwd: dir,
    socket,
    exited,
    alive: () => child.exitCode === null && child.signalCode === null,
    // What lightd reads: `loading` lines while the host starts, `retire` when it retires.
    stdout: () => stdout,
    stderr: () => stderr,
    // stderr without the stall log (host/stall-watch.mjs), which a loaded machine adds to any run.
    strayStderr: () => stderr.replace(/^shared-host: event loop blocked .*\n/gm, ''),
    signal: name => child.kill(name),
    // What the host sees when lightd dies.
    cutLifeline: () => child.stdio[3].destroy(),
    call: request => call(socket, request),
    // lightd's request to cut off a stuck session (host/stall-watch.mjs).
    cut: session => call(`${socket}.cut`, { op: 'cut', session }),
    async spawn(id, slot, { columns = 100, rows = 28, answer } = {}) {
      const reply = await call(socket, {
        op: 'spawn',
        session: id,
        args: slot.args,
        cwd: slot.cwd,
        env: slot.env,
        columns,
        rows,
      });
      if (!reply.ok) throw new Error(reply.reason);
      return session(socket, id, { columns, rows, answer });
    },
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The host's heap after full collections, over the inspector of a host started with nodeArgs ['--inspect=127.0.0.1:0'].
export async function heapUsed(host) {
  const url = await eventually('inspector url', async () => host.stderr().match(/ws:\/\/\S+/)?.[0], { ms: 10000 });
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let id = 0;
  const send = (method, params = {}) =>
    new Promise(resolve => {
      const mine = ++id;
      ws.addEventListener('message', function reply({ data }) {
        const message = JSON.parse(data);
        if (message.id !== mine) return;
        ws.removeEventListener('message', reply);
        resolve(message.result);
      });
      ws.send(JSON.stringify({ id: mine, method, params }));
    });
  try {
    await send('HeapProfiler.collectGarbage');
    await send('HeapProfiler.collectGarbage');
    const { result } = await send('Runtime.evaluate', { expression: 'process.memoryUsage().heapUsed' });
    return result.value;
  } finally {
    ws.close();
  }
}

// The move lines lightd reads on a session's wait stream.
export function watchMoves(path, id, t) {
  const moves = [];
  const socket = connect(path, () => socket.write(`${JSON.stringify({ op: 'wait', session: id })}\n`));
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const { move } = JSON.parse(line);
      if (move) moves.push(move);
    }
  });
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  return moves;
}
