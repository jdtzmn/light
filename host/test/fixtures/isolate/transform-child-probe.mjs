// Child for isolate-transform.test.mjs: compiles the files named on the command line through transpile-cache.mjs
// (LIGHT_VM_CACHE set by the test), as require() does or, with PROBE_IMPORT=1, as concurrent imports do, waits until
// the transform process has gone idle and exited, and prints this process's memory, its remaining children, how much
// the host thread posted to the relay, the loads that failed and the order the cache entries were written in, as
// JSON. With PROBE_IMPORT, PROBE_REQUIRE_LAST=1 requires the last file once the others' imports are queued, and
// PROBE_STOP_RELAY=1 stops the relay worker once a transform process runs. PROBE_CHILD_NODE_OPTIONS becomes the
// host's NODE_OPTIONS, which the transform process inherits. PROBE_SETTLE_MS waits that long after the transform
// process exits, before memory is read.
// With PROBE_IMPORT, PROBE_PREFETCH=1 first asks for every file's transform as a prefetch (#49), then loads only the
// last file, which the relay should then move up. With PROBE_KILLED_PREFETCH=1 the first file is only prefetched, its
// transform process killed, and then loaded: the load should fail at once, without a transform process of its own;
// the other files are then imported as usual.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MessagePort, Worker } from 'node:worker_threads';

if (process.env.PROBE_CHILD_NODE_OPTIONS) process.env.NODE_OPTIONS = process.env.PROBE_CHILD_NODE_OPTIONS;
const { compile, compiling, prefetch } = await import('../../../isolate/transpile-cache.mjs');
const { cachePath } = await import('../../../isolate/transform.mjs');

// The relay worker, as transpile-cache.mjs unrefs it.
let relay;
const unref = Worker.prototype.unref;
Worker.prototype.unref = function () {
  relay = this;
  return unref.call(this);
};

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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let spawnedForFailedPrefetch;
const files = process.argv.slice(2);
const rejections = [];
let required;
if (process.env.PROBE_KILLED_PREFETCH) {
  const [first] = files.splice(0, 1);
  prefetch(first, fs.readFileSync(first, 'utf8'));
  while (!children().length) await sleep(20);
  for (const pid of children()) process.kill(pid, 'SIGKILL');
  while (children().length) await sleep(20);
  await sleep(300); // the relay's reply to the prefetch
  try {
    await compiling(first);
  } catch (error) {
    errors[first] = error.message;
  }
  spawnedForFailedPrefetch = children().length;
}
if (process.env.PROBE_IMPORT) {
  required = process.env.PROBE_REQUIRE_LAST ? files.pop() : undefined;
  if (process.env.PROBE_PREFETCH) for (const file of files) prefetch(file, fs.readFileSync(file, 'utf8'));
  const loading = process.env.PROBE_PREFETCH ? files.slice(-1) : files;
  const loads = loading.map(file => Promise.resolve(compiling(file)).then(() => compile(file, 'async')));
  if (required) compile(required, 'esm');
  if (process.env.PROBE_STOP_RELAY) {
    while (!children().length) await new Promise(resolve => setTimeout(resolve, 20));
    await relay.terminate();
  }
  for (const [i, load] of (await Promise.allSettled(loads)).entries())
    if (load.status === 'rejected') {
      errors[loading[i]] = load.reason.message;
      rejections.push(load.reason);
    }
  if (required) files.push(required);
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
// The relay and its child stop IDLE_MS after the last miss: wait for them, then PROBE_SETTLE_MS for V8's memory reducer.
// A relay stopped by PROBE_STOP_RELAY leaves its transform process running, so there is nothing to wait for.
for (let waited = 0; !process.env.PROBE_STOP_RELAY && children().length && waited < 10_000; waited += 50)
  await new Promise(resolve => setTimeout(resolve, 50));
await new Promise(resolve => setTimeout(resolve, Number(process.env.PROBE_SETTLE_MS) || 0));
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
    spawnedForFailedPrefetch,
    idle: children(),
    posted,
    errors,
    // Loads of one file throw errors of their own, each with the stack of the load that asked.
    distinctErrors: new Set(rejections).size,
    stacks: rejections.map(error => error.stack.includes(fileURLToPath(import.meta.url))),
    written: files
      .map(file => {
        const async = !!process.env.PROBE_IMPORT && file !== required;
        const entry = cachePath(file, fs.readFileSync(file, 'utf8'), async);
        return [file, fs.existsSync(entry) ? fs.statSync(entry, { bigint: true }).mtimeNs : undefined];
      })
      .filter(([, mtime]) => mtime !== undefined)
      .sort(([, a], [, b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([file]) => file),
    rss: process.memoryUsage().rss,
    footprint: footprint ?? null,
  }),
);
