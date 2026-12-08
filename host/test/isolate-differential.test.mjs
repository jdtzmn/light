// Differential test of extension isolation: each fixture loaded by Pi itself (no session) and by Light's
// per-session loader (sessions A and B) must register the same things, while module state, process.env writes
// and timers stay with the session that made them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REQUIRED_NODE_FLAGS } from '../isolate/index.mjs';
import { mismatch, PATCHES, patchFileUrl } from '../pi-patches.mjs';

const child = fileURLToPath(new URL('./fixtures/isolate/differential-child.mjs', import.meta.url));
// A cold transform cache, so session loads exercise the transform process.
const vmCache = fs.mkdtempSync(path.join(os.tmpdir(), 'light-differential-cache-'));
test.after(() => fs.rmSync(vmCache, { recursive: true, force: true }));
// -> the child's report plus its stderr.
const runChild = (flags, ...args) => {
  const result = spawnSync(process.execPath, [...flags, '--no-warnings', child, ...args], {
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '', LIGHT_VM_CACHE: vmCache },
  });
  assert.equal(result.status, 0, result.stderr);
  return { ...JSON.parse(result.stdout), stderr: result.stderr };
};
const out = runChild(REQUIRED_NODE_FLAGS);
const FIXTURES = ['counter.mjs', 'typed.ts', 'common.cjs', 'full.mjs'];

test('every fixture loads without errors in Pi and in both sessions', () => {
  assert.deepEqual(out.errors, {});
  for (const name of FIXTURES) for (const who of ['pi', 'A', 'B']) assert.ok(out.shapes[name][who], `${name} ${who}`);
});

test('isolated registrations match Pi’s own load', () => {
  for (const name of FIXTURES) {
    assert.deepEqual(out.shapes[name].A, out.shapes[name].pi, name);
    assert.deepEqual(out.shapes[name].B, out.shapes[name].pi, name);
  }
  assert.deepEqual(out.shapes['full.mjs'].pi, {
    tools: ['alpha', 'beta'],
    commands: ['full-a', 'full-b'],
    handlers: ['session_startx2', 'tool_callx1'],
    messageRenderers: ['full-message'],
    entryRenderers: ['full-entry'],
    flags: ['full-flag'],
    shortcuts: ['ctrl+shift+f'],
  });
  assert.deepEqual(out.shapes['common.cjs'].pi.commands, ['cjs-hello']);
});

test('import.meta is what Node gives the file, with main false, as in Pi (#32)', () => {
  const file = fs.realpathSync(fileURLToPath(new URL('./fixtures/isolate/ext/meta.mjs', import.meta.url)));
  const expected = {
    url: pathToFileURL(file).href,
    resolved: pathToFileURL(path.join(path.dirname(file), 'lib/word.mjs')).href,
    dirname: path.dirname(file),
    filename: file,
    main: false,
  };
  for (const who of ['pi', 'A', 'B']) {
    assert.deepEqual(out.compat['meta.mjs'][who].errors, [], who);
    assert.deepEqual(out.compat['meta.mjs'][who].meta, expected, who);
  }
});

test('an extension named by its directory loads its index, as in Pi (#33)', () => {
  for (const who of ['pi', 'A', 'B']) {
    assert.deepEqual(out.compat['entry-dir'][who].errors, [], who);
    assert.deepEqual(out.compat['entry-dir'][who].shape.commands, ['entry-dir'], who);
  }
});

test('a syntax error is reported as Pi reports it (#41)', () => {
  // The transform runs in a child process (transpile-cache.mjs); its error is rethrown in the host.
  assert.match(out.compat['broken.ts'].pi.errors[0], /ParseError: Unexpected token[\s\S]*broken\.ts:3:16/);
  for (const who of ['A', 'B'])
    assert.deepEqual(out.compat['broken.ts'][who].errors, out.compat['broken.ts'].pi.errors, who);
  // ... and not by the in-process fallback, which reports it the same way.
  assert.doesNotMatch(out.stderr, /light: transform process failed/);
});

test('static imports evaluate in Pi’s order while their transforms are awaited (#56)', () => {
  assert.deepEqual(out.order.pi, { commands: ['order-c-a-b-order'], errors: [] });
  for (const who of ['A', 'B']) assert.deepEqual(out.order[who], out.order.pi, who);
});

test('a session closed while its import awaits a cold transform evaluates nothing more (#56)', () => {
  assert.equal(out.closedDuringLoad.errors.length, 1);
  assert.match(out.closedDuringLoad.errors[0], /session closed while .*cold\.ts was loading/);
  assert.equal(out.closedDuringLoad.ran, false);
  assert.deepEqual(out.closedDuringLoad.liveSessions, []);
});

test('session loads go through the per-session registry', () => {
  for (const sid of ['A', 'B']) {
    for (const file of [...FIXTURES, 'lib/describe.cjs', 'lib/word.mjs'])
      assert.ok(out.registryFiles[sid].includes(file), `${sid} ${file}`);
  }
});

test('sessions do not share module state or process.env', () => {
  assert.equal(out.counter.a1.count, 1);
  assert.equal(out.counter.a2.count, 2);
  assert.equal(out.counter.b1.count, 1);
  assert.equal(out.counter.pi.count, 1);
  assert.deepEqual(out.typed, { a: { n: 5 }, b: { n: 1 } });
  // Pi's own load wrote the real env; each session wrote only its overlay.
  assert.equal(out.realEnv, '1');
  assert.equal(out.counter.a1.env, '2');
  assert.equal(out.counter.b1.env, '2');
});

test("Pi's factory cache is kept per session: cached loads reuse the module until that session clears it", () => {
  assert.deepEqual(out.cache, { pi: [1, 2, 1], A: [1, 2, 3, 1] });
});

test('process.chdir replaced in one session stays in that session', () => {
  assert.deepEqual(out.chdirPatch, { A: { patchedBy: 'A' }, B: { patchedBy: 'B' }, pi: null });
});

test('closing a session drains its resources and drops its registry', () => {
  assert.ok(out.closeA.resources.byKind.interval >= 1, JSON.stringify(out.closeA));
  assert.equal(out.closeA.resources.byKind.observer, 1, JSON.stringify(out.closeA));
  assert.deepEqual(out.closeA.errors, []);
  assert.ok(out.closeA.modules >= 6);
  assert.equal(out.closeA.exitListeners, 1);
  // Only A's 'exit' listener ran, with A's env; Pi's own (real) listener waits for the real exit.
  assert.deepEqual(out.afterCloseA, {
    liveSessions: ['B'],
    tickerA: true,
    tickerB: false,
    tickerPi: false,
    // A closed session's performance observer is disconnected: it would otherwise keep the session reachable.
    marks: { A: [], B: ['after-close-a'], pi: ['after-close-a'] },
    exitLog: 'exit 0 env=2\n',
  });
  assert.deepEqual(out.afterCloseB, { liveSessions: [], tickerB: true, exitLog: 'exit 0 env=2\nexit 0 env=2\n' });
});

test('installed Pi still matches the patch preimage', () => {
  const loader = fs.readFileSync(new URL(patchFileUrl(PATCHES.loadExtensionModule)), 'utf8');
  assert.equal(mismatch(loader, PATCHES.loadExtensionModule), undefined);
});

test('installing without the required Node flags fails clearly', () => {
  const { error } = runChild([], 'install-only');
  assert.match(error, /--experimental-vm-modules --experimental-import-meta-resolve/);
});
