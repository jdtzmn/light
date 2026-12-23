// Startup progress: each extension a starting session loads is reported for the client's spinner (issue #42).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { extensionName } from '../controller.mjs';
import { has, launch } from './helpers.mjs';
import { PATCHES, patchSource } from '../patcher/index.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { startWorkerHost } from './worker-helpers.mjs';

const chunks = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/', import.meta.url);
const drift = new URL('./fixtures/drift-bundle.mjs', import.meta.url).pathname;
const arrayBuffers = new URL('./fixtures/arraybuffer-bundle.mjs', import.meta.url).pathname;

// Every NDJSON line a socket sends after one request, as it arrives.
function stream(t, path, request) {
  const lines = [];
  const open = () =>
    new Promise((resolve, reject) => {
      const socket = connect(path);
      socket.on('connect', () => {
        socket.write(`${JSON.stringify(request)}\n`);
        createInterface({ input: socket }).on('line', line => lines.push(JSON.parse(line)));
        t.after(() => socket.destroy());
        resolve();
      });
      socket.on('error', reject);
    });
  return { lines, open };
}

test('an extension is named by its package, else its file, else its directory', () => {
  assert.equal(extensionName('/h/.pi/agent/npm/node_modules/context-mode/dist/pi-extension.js'), 'context-mode');
  assert.equal(extensionName('/h/node_modules/@scope/tool/dist/index.js'), '@scope/tool');
  assert.equal(extensionName('/h/.pi/agent/git/github.com/o/ponytail/extensions/ponytail.ts'), 'ponytail');
  assert.equal(extensionName('/h/.pi/agent/extensions/billion-context/src/index.ts'), 'billion-context');
  assert.equal(extensionName('/h/.pi/agent/extensions/notify.mjs'), 'notify');
});

test("Pi's bundle has the loader text Light patches, once, and the patch asks before the cache", () => {
  const holders = fs
    .readdirSync(chunks)
    .map(name => fs.readFileSync(new URL(name, chunks), 'utf8'))
    .filter(source => source.includes('async function loadExtensionModule('));
  assert.equal(holders.length, 1);
  const patch = PATCHES.bundleLoadExtensionModule;
  assert.equal(patch.mismatch(holders[0]), undefined);
  const patched = patchSource(holders[0], [patch], 'chunk').source;
  const at = patched.indexOf('light.extensionImporter');
  assert.ok(at > 0 && at < patched.indexOf('if(isCurrentCacheToken(cacheToken)){let cachedFactory'));
  const drifted = patchSource(
    holders[0].replace('(extensionPath,cacheToken){', '(path,cacheToken){'),
    [patch],
    'chunk',
  );
  assert.deepEqual(drifted.drifted, [patch]);
});

const gate = new URL('./fixtures/gate.mjs', import.meta.url).pathname;
const where = new URL('./fixtures/where.mjs', import.meta.url).pathname;

// The steps a listener heard, which must end the start's steps: one that came late hears only the latest.
function assertLatest(heard, steps) {
  assert.deepEqual(heard, steps.slice(steps.length - heard.length), JSON.stringify(heard));
  assert.ok(heard.length);
}

for (const [name, preload, warns] of [
  ['reports each extension', undefined, false],
  ['reports each extension when an earlier hook hands on ArrayBuffers', arrayBuffers, false],
  ['a Pi whose bundled loader changed still starts, with a warning', drift, true],
]) {
  test(`dedicated: ${name}`, { timeout: 30000 }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const slot = sandbox.session('progress');
    const live = launch(
      { ...slot, args: [...slot.args, '--extension', gate] },
      { nodeArgs: preload ? ['--import', preload] : [] },
    );
    t.after(() => live.tty.dispose());
    // The broker opens `events` as soon as the host listens; the gate holds Pi's start until this one has.
    const events = stream(t, live.socket, { op: 'events' });
    // `events` now also carries the host's activity snapshots (host/activity-feed.mjs), the first as the session
    // becomes ready. These tests are about the progress and warning lines, so they read those.
    const heard = () => events.lines.filter(line => line.progress || line.warning);
    await eventually(
      'events stream',
      () =>
        events.open().then(
          () => true,
          () => undefined,
        ),
      { ms: 10000 },
    );
    if (warns) await eventually('warning', () => heard().length || undefined);
    else await eventually('gate step', () => heard().at(-1)?.progress?.name === 'gate' || undefined);
    fs.writeFileSync(join(slot.control, 'gate'), '');
    await live.tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
    if (warns) {
      assert.match(heard()[0].warning, /loadExtensionModule .*host\/isolate\/extension-importer\.mjs/);
      assert.equal(heard().length, 1);
    } else {
      assertLatest(heard(), [
        { progress: { index: 1, name: 'provider' } },
        { progress: { index: 2, name: 'gate' } },
      ]);
    }
  });
}

for (const [model, start] of [
  ['worker', startWorkerHost],
  ['shared', startSharedHost],
]) {
  test(`${model}: wait reports each extension the session loads`, { timeout: 60000 }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const host = await start();
    t.after(() => host.dispose());
    const slot = sandbox.session('progress');
    const tty = await host.spawn('progress', {
      ...slot,
      args: [...slot.args, '--extension', where, '--extension', gate],
    });
    t.after(() => tty.dispose());
    const wait = stream(t, host.socket, { op: 'wait', session: 'progress' });
    await wait.open();
    const steps = () => wait.lines.filter(line => line.progress);
    await eventually('gate step', () => steps().at(-1)?.progress.name === 'gate' || undefined, { ms: 20000 });
    fs.writeFileSync(join(slot.control, 'gate'), '');
    await tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    assertLatest(steps(), [
      { progress: { index: 1, name: 'provider' } },
      { progress: { index: 2, name: 'where' } },
      { progress: { index: 3, name: 'gate' } },
    ]);
  });
}
