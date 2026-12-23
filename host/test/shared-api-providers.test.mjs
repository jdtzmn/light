// pi-ai's registry of API providers is per session in a shared host (host/api-providers.mjs): a session sees only
// the providers its own extensions registered, and its /reload resets only its own registry, as in stock Pi.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

const extension = ['--extension', new URL('./fixtures/api-providers.mjs', import.meta.url).pathname];

async function apis({ tty, control }) {
  const file = join(control, 'apis.json');
  rmSync(file, { force: true });
  await typeAndSubmit(tty, '/api-list');
  // The fixture writes the file in place, so a read can land half-way through it: try again until it parses.
  return eventually('api list', () => {
    if (!existsSync(file)) return undefined;
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return undefined;
    }
  });
}

test("shared: a session's /reload keeps the API providers another session registered", { timeout: 90000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  t.after(() => assert.equal(host.strayStderr(), ''));
  const start = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, { ...slot, args: [...slot.args, ...extension] });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    return { tty, control: slot.control };
  };
  const a = await start('a'),
    b = await start('b');

  await typeAndSubmit(a.tty, '/api-register a');
  await typeAndSubmit(b.tty, '/api-register b');
  const before = await apis(a);
  assert.deepEqual(before.test, ['light-test-a']);
  assert.ok(before.builtins.includes('anthropic-messages'), `no builtins: ${before.builtins}`);
  assert.deepEqual((await apis(b)).test, ['light-test-b']);

  // Stock Pi's /reload resets the registry to new instances of pi-ai's builtins: b's own provider goes; a keeps its
  // own and its builtins, the very instances it had.
  await typeAndSubmit(b.tty, '/reload');
  await eventually('b reloaded', () => readFileSync(join(b.control, 'loads'), 'utf8') === 'load\nload\n' || undefined, {
    ms: 15000,
  });
  await b.tty.waitForScreen('b reloaded', screen => !has(screen, 'Reloading keybindings'), { ms: 15000 });
  assert.deepEqual(await apis(b), { test: [], builtins: before.builtins, sameBuiltin: false });
  assert.deepEqual(await apis(a), { ...before, sameBuiltin: true });
  await typeAndSubmit(a.tty, 'fixture fast A1');
  await a.tty.waitForScreen('a answers', screen => has(screen, 'A1-complete'));
});
