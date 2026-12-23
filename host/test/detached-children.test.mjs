import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sessionPidSet } from '../detached-children.mjs';
import { PATCHES, patchFileUrl, patchSource } from '../patcher/index.mjs';
import { sharedHost, sharedNodeArgs } from './shared-helpers.mjs';

const fixture = name => fileURLToPath(new URL(`./fixtures/detached-children/${name}`, import.meta.url));
// One child process: registerHooks must run before Pi's shell.js is imported.
const out = JSON.parse(execFileSync(process.execPath, [fixture('child.mjs')], { encoding: 'utf8' }));
// SIGKILL of a process group: what killProcessTree leaves as the shell's exit code.
const killed = 128 + 9;
const shellUrl = patchFileUrl(PATCHES.trackedDetachedChildPids);
const patchShell = (source, file) => patchSource(source, [PATCHES.trackedDetachedChildPids], file).source;

test('a finished command leaves its session set empty', () => {
  assert.deepEqual(out.afterExit, { a: [], all: [] });
});

test("a session's kill ends its own commands and leaves other sessions' running", () => {
  assert.deepEqual(out.running, { a: 1, b: 1, all: 2 });
  assert.equal(out.aKilled, killed);
  assert.deepEqual(out.afterA, { a: [], b: 1, bAlive: true, aAlive: false });
});

test('host code outside every session kills all commands', () => {
  assert.equal(out.hostSees, 2);
  assert.deepEqual(out.hostKilled, [killed, killed]);
  assert.deepEqual(out.afterHost, []);
});

test("a closed session's set is dropped", () => {
  assert.deepEqual(out.afterClose, { c: [], all: [] });
});

test('installed Pi shell.js matches the preimage', () => {
  const source = fs.readFileSync(new URL(shellUrl), 'utf8');
  assert.ok(source.includes(PATCHES.trackedDetachedChildPids.preimage));
  assert.ok(patchShell(source, shellUrl).includes('Symbol.for("light.detachedChildren")'));
});

// The patch replaces only the Set's declaration, so the set a session gets must answer for every way Pi uses it.
test("a session's set implements every Set method Pi's tracking calls", () => {
  const source = fs.readFileSync(new URL(shellUrl), 'utf8');
  const used = new Set([...source.matchAll(/trackedDetachedChildPids\.(\w+)/g)].map(([, name]) => name));
  assert.ok(used.has('add') && used.has('clear'), [...used].join());
  const set = sessionPidSet(() => undefined);
  for (const name of used) assert.ok(name in set, `the session set lacks ${name}`);
});

test('a session set reads like a Set', () => {
  let store = 'a';
  const set = sessionPidSet(() => store);
  set.add(1).add(2);
  store = 'b';
  set.add(3);
  assert.ok(set.has(3) && !set.has(1));
  store = undefined;
  assert.ok(set.has(1) && set.has(3));
  assert.deepEqual([...set.keys()], [1, 2, 3]);
  assert.deepEqual(
    [...set.entries()],
    [
      [1, 1],
      [2, 2],
      [3, 3],
    ],
  );
  const seen = [];
  set.forEach((pid, again, owner) => {
    seen.push([pid, again, owner === set]);
  });
  assert.deepEqual(seen, [
    [1, 1, true],
    [2, 2, true],
    [3, 3, true],
  ]);
});

test('altered tracking throws a clear error', () => {
  const source = fs.readFileSync(new URL(shellUrl), 'utf8');
  assert.throws(
    () =>
      patchShell(
        source.replace('const trackedDetachedChildPids = new Set();', 'let trackedDetachedChildPids = new Set();'),
        'f',
      ),
    /f: trackedDetachedChildPids does not match .* Pi changed/,
  );
});

test('the shared host refuses to start on a Pi whose tracking changed', () => {
  const run = spawnSync(process.execPath, [...sharedNodeArgs, '--import', fixture('alter-shell.mjs'), sharedHost], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /shell\.js: trackedDetachedChildPids does not match .* Pi changed/);
});
