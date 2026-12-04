// Child for isolate-transform.test.mjs: compiles the files named on the command line through transpile-cache.mjs
// (LIGHT_VM_CACHE set by the test), as require() does or, with PROBE_IMPORT=1, as concurrent imports do, waits until
// the transform process has gone idle and exited, and prints this process's memory, its remaining children, how much the host thread posted to the relay and the loads that failed,
// as JSON. PROBE_CHILD_NODE_OPTIONS becomes the host's NODE_OPTIONS, which the transform process inherits.
import { execFileSync } from 'node:child_process';
import { MessagePort } from 'node:worker_threads';

if (process.env.PROBE_CHILD_NODE_OPTIONS) process.env.NODE_OPTIONS = process.env.PROBE_CHILD_NODE_OPTIONS;
const { compile, compiling } = await import('../../../isolate/transpile-cache.mjs');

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

const errors = {};
const busy = [];
const files = process.argv.slice(2);
if (process.env.PROBE_IMPORT) {
  const loads = files.map(file => Promise.resolve(compiling(file)).then(() => compile(file, 'async')));
  for (const [i, load] of (await Promise.allSettled(loads)).entries())
    if (load.status === 'rejected') errors[files[i]] = load.reason.message;
  busy.push(...children()); // the transform process of the last ones, which idles for IDLE_MS
} else
  for (const file of files) {
    try {
      compile(file, 'esm');
    } catch (error) {
      errors[file] = error.message;
    }
    busy.push(...children().filter(pid => !busy.includes(pid)));
  }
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
  JSON.stringify({
    busy,
    idle: children(),
    posted,
    errors,
    rss: process.memoryUsage().rss,
    footprint: footprint ?? null,
  }),
);
