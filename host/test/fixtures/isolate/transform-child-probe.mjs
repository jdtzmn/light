// Child for isolate-transform.test.mjs: compiles the files named on the command line through transpile-cache.mjs
// (LIGHT_VM_CACHE set by the test), waits until the transform process has gone idle and exited, and prints this
// process's memory, its remaining children and how much the host thread posted to the relay, as JSON.
import { execFileSync } from 'node:child_process';
import { MessagePort } from 'node:worker_threads';
import { compile } from '../../../isolate/transpile-cache.mjs';

// ps, not pgrep: macOS pgrep skips defunct children, and a child nobody reaped must count as still there.
const children = () =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' })
    .split('\n')
    .map(line => line.trim().split(/\s+/))
    .filter(([, ppid, comm]) => ppid === String(process.pid) && comm !== 'ps')
    .map(([pid]) => Number(pid));

// Characters of JSON the host thread posts, to show the source never crosses: the transform process reads the file.
let posted = 0;
const postMessage = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (message, ...rest) {
  posted += JSON.stringify(message)?.length ?? 0;
  return postMessage.call(this, message, ...rest);
};

for (const file of process.argv.slice(2)) compile(file, 'esm');
const busy = children();
// The relay and its child stop 5 s after the last miss (IDLE_MS); leave time for the exit and V8's memory reducer.
await new Promise(resolve => setTimeout(resolve, 8000));
globalThis.gc();
globalThis.gc();
let footprint;
if (process.platform === 'darwin') {
  const [, value, unit] = /phys_footprint:\s*([\d.]+)\s*([KMG]?B)/.exec(
    execFileSync('footprint', ['-p', String(process.pid)], { encoding: 'utf8' }),
  );
  footprint = Number(value) * { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[unit];
}
process.stdout.write(
  JSON.stringify({ busy, idle: children(), posted, rss: process.memoryUsage().rss, footprint: footprint ?? null }),
);
