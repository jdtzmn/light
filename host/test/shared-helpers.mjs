import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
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
];

// The shared host on its control socket, with worker-helpers' client terminals for its sessions. The host runs in
// its own directory (`cwd`), so a session's relative path that escapes to the host's cwd shows up there.
export async function startSharedHost({ env = {} } = {}) {
  const dir = realpathSync(mkdtempSync('/tmp/light-shared-host-'));
  const socket = join(dir, 'host.sock');
  const child = spawn(process.execPath, [...sharedNodeArgs, sharedHost], {
    cwd: dir,
    // fd 3 is the lifeline lightd holds (src/broker/shard.rs).
    env: { ...process.env, ...env, LIGHT_HOST_CONTROL: socket, LIGHT_HOST_LIFELINE: '3' },
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', data => {
    stderr += data;
  });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  await eventually(
    'shared host socket',
    async () => {
      if (child.exitCode !== null) throw new Error(`shared host exited: ${stderr}`);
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
    stderr: () => stderr,
    // stderr without the stall log (host/stall-watch.mjs), which a loaded machine adds to any run.
    strayStderr: () => stderr.replace(/^shared-host: event loop blocked .*\n/gm, ''),
    signal: name => child.kill(name),
    // What the host sees when lightd dies.
    cutLifeline: () => child.stdio[3].destroy(),
    call: request => call(socket, request),
    async spawn(id, slot, { columns = 100, rows = 28 } = {}) {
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
      return session(socket, id, { columns, rows });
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
