// Cold-cache transforms run out of the host process (#41): a large module transformed into an empty LIGHT_VM_CACHE
// must leave the host no bigger than loading it from a warm cache, the transform process must exit once idle, and a
// failed transform process must cost at most the load that killed it.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./fixtures/isolate/transform-child-probe.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-transform-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const cache = name => fs.mkdtempSync(path.join(dir, `${name}-`));
// imports: the probe loads its files as concurrent imports rather than one require() after another (#56).
const env = (cacheDir, imports) => ({
  ...process.env,
  NODE_OPTIONS: '',
  LIGHT_VM_CACHE: cacheDir,
  LIGHT_TEST_TRANSFORM_IDLE_MS: '1000', // the probe waits for the transform process to exit on this
  PROBE_IMPORT: imports ? '1' : '',
});

// TypeScript, so all of it goes through the transform. The arrow makes the source a two-byte string, as in real
// bundles such as billion-context's pi-native.js.
function writeModule(name, mib, line) {
  const file = path.join(dir, name);
  const lines = ['// → \n'];
  for (let i = 0, size = 0; size < mib * 2 ** 20; i++) {
    lines.push(line(i));
    size += lines.at(-1).length;
  }
  fs.writeFileSync(file, lines.join(''));
  return file;
}
// Only types: babel builds the whole AST (the in-process transform grew a host by 1.3 GB for these 4 MiB), but the
// output is nearly empty, so compiling it adds no noise of its own to the host's footprint.
const types = writeModule(
  'types.ts',
  4,
  i => `export interface T${i} { value: number; label: string; next?: T${i}; list: Array<{ k: string; v: number }> }\n`,
);
const code = i =>
  `export function f${i}(value: number, label: string = 'x${i}'): { s: string } { return { s: label + value }; }\n`;
const big = writeModule('big.ts', 7, code);
const small = ['a', 'b', 'c', 'd'].map(name => writeModule(`small-${name}.ts`, 0.01, code));
// -> the probe's report plus its stderr; extraEnv reaches the probe (PROBE_CHILD_NODE_OPTIONS: the transform process).
const run = (cacheDir, files, extraEnv = {}, imports = false) => {
  const result = spawnSync(process.execPath, ['--expose-gc', probe, ...files], {
    encoding: 'utf8',
    env: { ...env(cacheDir, imports), ...extraEnv },
  });
  assert.equal(result.status, 0, result.stderr);
  return { ...JSON.parse(result.stdout), stderr: result.stderr };
};
const warnings = stderr => stderr.match(/light: transform process failed.*\n/g) ?? [];
// A transform process killed between write and rename leaves its temp file behind; the next host removes it.
const entries = cacheDir =>
  Object.fromEntries(
    fs
      .readdirSync(cacheDir)
      .filter(f => !f.endsWith('.tmp'))
      .map(f => [f, fs.readFileSync(path.join(cacheDir, f), 'utf8')]),
  );

test('a cold transform leaves the host as small as a warm load, and the transform process exits when idle', () => {
  const cacheDir = cache('cold');
  // The footprint is read PROBE_SETTLE_MS after the transform process has gone, for V8's memory reducer.
  const settle = { PROBE_SETTLE_MS: '3000' };
  const cold = run(cacheDir, [types], settle);
  const warm = run(cacheDir, [types], settle);
  assert.equal(cold.busy.length, 1, 'the transform ran in a child process');
  assert.deepEqual(cold.idle, [], 'the transform process exited once idle');
  assert.deepEqual(warm.busy, [], 'a warm cache starts no transform process');
  // The source never crosses to the transform process (it reads the file), so the host's message buffers stay small:
  // the request plus the relay's start-up message, which carries the host's environment. Passing the source posted
  // 4.2 million characters here, yet grew the footprint only ~8 MiB, within the allocator's noise.
  assert.ok(cold.posted < 64 * 1024, `the host posted ${cold.posted} characters for one transform`);
  // macOS keeps memory V8 has freed in the footprint (not always in RSS); Linux returns it, so RSS shows the growth.
  const measure = process.platform === 'darwin' ? 'footprint' : 'rss';
  const grown = (cold[measure] - warm[measure]) / 2 ** 20;
  // Measured on macOS (MiB over warm): in-process 1,293; out of process −14 to +9, with warm itself moving between
  // ~18 and ~40.
  assert.ok(grown < 64, `cold ${measure} is ${grown.toFixed(1)} MiB over warm`);
});

// require() blocks on one transform at a time; imports await several at once (#56).
for (const imports of [false, true])
  test(`a transform process killed by a signal fails that load only, and the next miss gets a fresh one (${imports ? 'import' : 'require'})`, async () => {
    const cacheDir = cache('killed');
    // One transform process, so the one to kill is the one that holds the big module. It stops itself once it has
    // the request: a kill before then (between the relay's fork and its send) is a failure to start, which the host
    // rightly transforms in its own thread.
    const child = spawn(process.execPath, ['--expose-gc', probe, big, ...small], {
      env: { ...env(cacheDir, imports), LIGHT_TRANSFORM_WORKERS: '1', LIGHT_TEST_TRANSFORM_STOP: big },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    const exited = new Promise(resolve => child.on('exit', resolve));
    // Kill the transform process while it works on the big module, as the OOM killer would.
    let transformer;
    while (!transformer) {
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal(
        child.exitCode,
        null,
        `the probe exited before its transform process took the big module: ${stderr}`,
      );
      transformer = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat='], { encoding: 'utf8' })
        .split('\n')
        .map(line => line.trim().split(/\s+/))
        .find(([, ppid, stat]) => ppid === String(child.pid) && stat?.startsWith('T'))
        ?.map(Number)[0];
    }
    process.kill(transformer, 'SIGKILL');
    assert.equal(await exited, 0, stderr);
    const out = JSON.parse(stdout);
    // Not retried in the host: a bundle that killed the transform process could take the host down with it.
    assert.deepEqual(out.errors, { [big]: `transform process failed (exited with SIGKILL) on ${big}` });
    assert.deepEqual(warnings(stderr), [
      `light: transform process failed (exited with SIGKILL) on ${big}; failing that load\n`,
    ]);
    assert.equal(out.busy.length, 1, 'the small modules went to a fresh transform process');
    assert.ok(!out.busy.includes(transformer));
    assert.deepEqual(out.idle, []);
    const reference = cache('killed-reference');
    run(reference, small, {}, imports);
    assert.deepEqual(entries(cacheDir), entries(reference));
    // The next host start removes a temp file the killed transform process may have left.
    run(cacheDir, small, {}, imports);
    assert.deepEqual(
      fs.readdirSync(cacheDir).filter(f => f.endsWith('.tmp')),
      [],
    );
  });

for (const imports of [false, true])
  test(`a transform process that cannot run leaves those files to the host, and three failures in a row all of them (${imports ? 'import' : 'require'})`, () => {
    const cacheDir = cache('fallback');
    // Node rejects an unknown flag in NODE_OPTIONS, so neither the relay worker nor the transform process can start.
    const out = run(cacheDir, small, { PROBE_CHILD_NODE_OPTIONS: '--light-no-such-flag' }, imports);
    assert.deepEqual(out.errors, {});
    assert.deepEqual(
      warnings(out.stderr).map(line => line.replace(/ \([^)]*\)/, '').replace(/[^ ]*small-(.)\.ts/, '$1')),
      [
        'light: transform process failed; transforming a in the host\n',
        'light: transform process failed; transforming b in the host\n',
        'light: transform process failed; transforming c in the host; transforming in the host from now on\n',
      ],
    );
    assert.deepEqual(out.idle, []);
    // The host wrote the same entries the transform process writes.
    const reference = cache('fallback-reference');
    run(reference, small, {}, imports);
    assert.deepEqual(entries(cacheDir), entries(reference));
  });

const medium = ['a', 'b', 'c'].map(name => writeModule(`medium-${name}.ts`, 0.25, code));

test('a require() waits for the transform in progress, not for the imports queued behind it (#56)', () => {
  // One transform process, so the imports do queue.
  const out = run(
    cache('require-first'),
    [...medium, small[0]],
    { PROBE_REQUIRE_LAST: '1', LIGHT_TRANSFORM_WORKERS: '1' },
    true,
  );
  assert.deepEqual(out.errors, {});
  assert.deepEqual(out.written, [medium[0], small[0], medium[1], medium[2]]);
});

test('concurrent imports are transformed by a pool of processes (#49)', () => {
  const pooled = run(cache('pool'), medium, {}, true);
  assert.deepEqual(pooled.errors, {});
  assert.equal(pooled.busy.length, 3, 'one transform process per import');
  assert.deepEqual(pooled.idle, []);
  const single = run(cache('pool-one'), medium, { LIGHT_TRANSFORM_WORKERS: '1' }, true);
  assert.equal(single.busy.length, 1);
});

const hugeFiles = ['a', 'b'].map(name => writeModule(`huge-${name}.ts`, 1.2, code));

test('at most one file over 1 MiB is transformed at a time, whatever the pool size (#49)', () => {
  const out = run(cache('huge'), [...hugeFiles, small[0]], {}, true);
  assert.deepEqual(out.errors, {});
  // The second huge file waits for the first's process; the small file does not.
  assert.equal(out.busy.length, 2);
  assert.equal(out.written.length, 3);
});

test('a prefetch queues behind loads and starts largest first, and a load of a prefetched file moves it up (#49)', () => {
  const files = [medium[0], small[0], medium[1], small[1]];
  const out = run(cache('prefetch'), files, { PROBE_PREFETCH: '1', LIGHT_TRANSFORM_WORKERS: '1' }, true);
  assert.deepEqual(out.errors, {});
  // The first request starts at once; the load of the last file jumps the queue, then the largest comes first.
  assert.deepEqual(out.written, [medium[0], small[1], medium[1], small[0]]);
});

test('prefetches leave a transform process for loads: a require() is not queued behind them (#49)', () => {
  // Two processes: one for prefetches, one kept for loads. medium[1] is prefetched but never loaded, medium[2] is
  // loaded (so promoted), and small[0] is required; it starts before the prefetch that was left.
  const out = run(
    cache('prefetch-reserve'),
    [...medium, small[0]],
    { PROBE_PREFETCH: '1', PROBE_REQUIRE_LAST: '1', LIGHT_TRANSFORM_WORKERS: '2' },
    true,
  );
  assert.deepEqual(out.errors, {});
  assert.equal(out.written.length, 4);
  assert.ok(out.written.indexOf(small[0]) < out.written.indexOf(medium[1]), out.written.join());
});

test('a transform process killed in a pool fails the load that held it, and the others carry on (#49)', async () => {
  const cacheDir = cache('pool-killed');
  const child = spawn(process.execPath, ['--expose-gc', probe, big, ...small], { env: env(cacheDir, true) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  const exited = new Promise(resolve => child.on('exit', resolve));
  // The one that holds the big module is the one that has grown big (1.4 GB for 7 MB, #41; the others stay near 100 MB).
  let transformer;
  while (!transformer) {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(child.exitCode, null, `the probe exited before its transform process grew: ${stderr}`);
    const pids = spawnSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' })
      .stdout.trim()
      .split('\n')
      .filter(Boolean);
    if (!pids.length) continue;
    const sizes = execFileSync('ps', ['-o', 'pid=,rss=', '-p', pids.join(',')], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .map(line => line.trim().split(/\s+/).map(Number));
    const [pid, rss] = sizes.sort((a, b) => b[1] - a[1])[0];
    if (rss > 500 * 1024) transformer = pid;
  }
  process.kill(transformer, 'SIGKILL');
  assert.equal(await exited, 0, stderr);
  const out = JSON.parse(stdout);
  assert.deepEqual(out.errors, { [big]: `transform process failed (exited with SIGKILL) on ${big}` });
  assert.deepEqual(warnings(stderr), [
    `light: transform process failed (exited with SIGKILL) on ${big}; failing that load\n`,
  ]);
  const reference = cache('pool-killed-reference');
  run(reference, small, {}, true);
  assert.deepEqual(entries(cacheDir), entries(reference), 'the small modules were transformed all the same');
});

test('a prefetch that failed fatally fails its load at once, uncounted, without another transform (#49)', () => {
  const out = run(cache('prefetch-killed'), [big, ...small], { PROBE_KILLED_PREFETCH: '1' }, true);
  assert.deepEqual(out.errors, {
    [big]: `transform process failed (exited with SIGKILL) on ${big} while prefetching it`,
  });
  assert.equal(out.spawnedForFailedPrefetch, 0, 'the load did not start a transform process');
  assert.deepEqual(warnings(out.stderr), [
    `light: transform process failed (exited with SIGKILL) while prefetching ${big}\n`,
  ]);
  assert.equal(out.written.length, small.length, 'the other files were transformed in processes, not by the host');
});

test('a relay worker that dies fails the imports it holds as one failure, and the host transforms them', () => {
  const cacheDir = cache('relay-died');
  const out = run(cacheDir, [...medium, ...small], { PROBE_STOP_RELAY: '1' }, true);
  assert.deepEqual(out.errors, {});
  const lines = warnings(out.stderr);
  assert.ok(lines.length >= 2, out.stderr);
  for (const line of lines)
    assert.match(
      line,
      /^light: transform process failed \(relay exited with code 1\); transforming \S+ in the host\n$/,
    );
  const reference = cache('relay-died-reference');
  run(reference, [...medium, ...small], {}, true);
  assert.deepEqual(entries(cacheDir), entries(reference));
});

test('importers of one file share its transform: one failure counted, an error object each, with its stack', () => {
  const broken = fileURLToPath(new URL('./fixtures/isolate/ext/broken.ts', import.meta.url));
  const failed = run(cache('shared-error'), [broken, broken], {}, true);
  assert.match(failed.errors[broken], /Unexpected token/);
  assert.equal(failed.distinctErrors, 2);
  assert.deepEqual(failed.stacks, [true, true]);
  const out = run(
    cache('shared-failure'),
    [small[0], small[0]],
    { PROBE_CHILD_NODE_OPTIONS: '--light-no-such-flag' },
    true,
  );
  assert.deepEqual(out.errors, {});
  assert.equal(warnings(out.stderr).length, 1, out.stderr);
});
