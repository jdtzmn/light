// Does a worker host give memory back when sessions end? Matters for terminating idle workers
// (worker hibernate): if exited isolates leave their pages behind, only a process exit frees them.
//   node worker-release.mjs [--sessions 10]
import { execFileSync } from 'node:child_process';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has } from '../../host/test/helpers.mjs';
import { startWorkerHost } from '../../host/test/worker-helpers.mjs';

const index = process.argv.indexOf('--sessions');
const count = index === -1 ? 10 : Number(process.argv[index + 1]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const footprint = pid => {
  const match = /phys_footprint:\s*([\d.]+)\s*([KMG]?B)/.exec(execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8' }));
  return Number((Number(match[1]) * { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[match[2]] / 1024 ** 2).toFixed(1));
};

const sandbox = createSandbox();
const host = await startWorkerHost();
const live = [];
const spawn = async label => {
  const tty = await host.spawn(label, sandbox.session(label));
  await tty.waitForScreen('ready', screen => has(screen, 'FIXTURE-READY'), { ms: 60000 });
  live.push(tty);
};
try {
  const rows = { empty: footprint(host.pid) };
  for (let i = 0; i < count; i++) await spawn(`a${i}`);
  await sleep(3000);
  rows.full = footprint(host.pid);
  for (const tty of live.splice(1)) {
    await tty.request('quit');
    await tty.waitForExit({ ms: 10000 });
    await tty.dispose();
  }
  await eventually('workers gone', async () => (await host.call({ op: 'list' })).sessions.length === 1 || undefined);
  await sleep(3000);
  rows.afterQuitAllButOne = footprint(host.pid);
  for (let i = 1; i < count; i++) await spawn(`b${i}`);
  await sleep(3000);
  rows.refilled = footprint(host.pid);
  console.log(JSON.stringify({ sessions: count, footprintMiB: rows }));
} finally {
  await Promise.all(live.map(tty => tty.dispose()));
  await host.dispose();
  sandbox.dispose();
}
