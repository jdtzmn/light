// Cold-cache transforms run out of the host process (#41): a large module transformed into an empty LIGHT_VM_CACHE
// must leave the host no bigger than loading it from a warm cache, the transform process must exit once idle, and
// a transform process that dies must not fail the load.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const probe = fileURLToPath(new URL('./fixtures/isolate/transform-child-probe.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-transform-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const cache = name => fs.mkdtempSync(path.join(dir, `${name}-`));
const env = cacheDir => ({ ...process.env, NODE_OPTIONS: '', LIGHT_VM_CACHE: cacheDir });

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
const small = [writeModule('small-a.ts', 0.01, code), writeModule('small-b.ts', 0.01, code)];
const run = (cacheDir, files) =>
  JSON.parse(
    execFileSync(process.execPath, ['--expose-gc', probe, ...files], { encoding: 'utf8', env: env(cacheDir) }),
  );
const entries = cacheDir =>
  Object.fromEntries(fs.readdirSync(cacheDir).map(f => [f, fs.readFileSync(path.join(cacheDir, f), 'utf8')]));

test('a cold transform leaves the host as small as a warm load, and the transform process exits when idle', () => {
  const cacheDir = cache('cold');
  const cold = run(cacheDir, [types]);
  const warm = run(cacheDir, [types]);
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

test('a transform process that dies leaves the host transforming in-process, with one warning', async () => {
  const cacheDir = cache('fallback');
  const child = spawn(process.execPath, ['--expose-gc', probe, big, ...small], { env: env(cacheDir) });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => (stdout += chunk));
  child.stderr.on('data', chunk => (stderr += chunk));
  const exited = new Promise(resolve => child.on('exit', resolve));
  // Kill the transform process while it works on the big module.
  let transformer;
  while (!transformer) {
    await new Promise(resolve => setTimeout(resolve, 50));
    try {
      transformer = Number(execFileSync('pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).trim());
    } catch {} // none yet
  }
  process.kill(transformer, 'SIGKILL');
  assert.equal(await exited, 0, stderr);
  assert.deepEqual(stderr.match(/light: transform process failed.*\n/g), [
    'light: transform process failed (exited with SIGKILL); transforming in the host from now on\n',
  ]);
  assert.deepEqual(JSON.parse(stdout).busy, [], 'no new transform process after the failure');
  // The in-process transform wrote the same entries the transform process writes.
  const reference = cache('reference');
  run(reference, [big, ...small]);
  assert.deepEqual(entries(cacheDir), entries(reference));
});
