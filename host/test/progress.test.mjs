// Startup progress: each extension a starting session loads is reported for the client's spinner (issue #42).
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { extensionName } from '../controller.mjs';
import { BUNDLE_PREIMAGE, patchBundleSource } from '../isolate/extension-importer.mjs';
import { has, launch } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { startWorkerHost } from './worker-helpers.mjs';

const chunks = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/', import.meta.url);
const drift = new URL('./fixtures/drift-bundle.mjs', import.meta.url).pathname;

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
  assert.ok(holders[0].includes(BUNDLE_PREIMAGE));
  const patched = patchBundleSource(holders[0]);
  const at = patched.indexOf('light.extensionImporter');
  assert.ok(at > 0 && at < patched.indexOf('if(isCurrentCacheToken(cacheToken)){let cachedFactory'));
  assert.equal(patchBundleSource(holders[0].replace('moduleCache:!1', 'moduleCache:!0')), undefined);
});

for (const drifted of [false, true]) {
  const name = drifted ? 'a Pi whose bundled loader changed still starts, with a warning' : 'reports each extension';
  test(`dedicated: ${name}`, { timeout: 30000 }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const live = launch(sandbox.session('progress'), { nodeArgs: drifted ? ['--import', drift] : [] });
    t.after(() => live.tty.dispose());
    // The broker opens `events` as soon as the host listens, before Pi loads extensions.
    const events = stream(t, live.socket, { op: 'events' });
    await eventually(
      'events stream',
      () =>
        events.open().then(
          () => true,
          () => undefined,
        ),
      { ms: 10000 },
    );
    await live.tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
    if (drifted) {
      await eventually('warning', () => events.lines.length || undefined);
      assert.match(events.lines[0].warning, /loadExtensionModule .*host\/isolate\/extension-importer\.mjs/);
      assert.equal(events.lines.length, 1);
    } else {
      await eventually('progress', () => events.lines.length || undefined);
      assert.deepEqual(events.lines, [{ progress: { index: 1, name: 'provider' } }]);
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
    const extra = ['--extension', new URL('./fixtures/where.mjs', import.meta.url).pathname];
    const tty = await host.spawn('progress', { ...slot, args: [...slot.args, ...extra] });
    t.after(() => tty.dispose());
    const socket = connect(host.socket);
    t.after(() => socket.destroy());
    socket.write(`${JSON.stringify({ op: 'wait', session: 'progress' })}\n`);
    const lines = createInterface({ input: socket });
    // A wait that comes late hears only the latest step.
    let [line] = await once(lines, 'line');
    if (JSON.parse(line).progress.index === 1) {
      assert.deepEqual(JSON.parse(line), { progress: { index: 1, name: 'provider' } });
      [line] = await once(lines, 'line');
    }
    assert.deepEqual(JSON.parse(line), { progress: { index: 2, name: 'where' } });
    await tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
  });
}
