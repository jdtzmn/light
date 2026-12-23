import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { cleanup, startWorkerHost } from './worker-helpers.mjs';

const fixture = new URL('./fixtures/marker-prototype.mjs', import.meta.url).pathname;

async function framed(tty, control) {
  const file = join(control, 'framed.json');
  rmSync(file, { force: true });
  await typeAndSubmit(tty, '/framed');
  return eventually('framed', () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')));
}

async function opened(after, spawn, sandbox, label, env = {}) {
  const slot = sandbox.session(label);
  const tty = await spawn(label, {
    ...slot,
    env: { ...slot.env, ...env },
    args: [...slot.args, '--extension', fixture],
  });
  after(() => tty.dispose());
  await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
  return { tty, control: slot.control };
}

// #193: an extension guarding a prototype patch with a new key ("already patched") patched only the first session of
// a shared host, as the key was process-wide; every later session skipped the patch and ran stock Pi.
for (const model of ['shared', 'worker']) {
  test(`${model}: every session sees its own marker-guarded wrap of a Pi prototype method`, {
    timeout: 120000,
  }, async t => {
    const after = cleanup(t);
    const sandbox = createSandbox();
    after(() => sandbox.dispose());
    const host = await (model === 'shared' ? startSharedHost() : startWorkerHost());
    after(() => host.dispose());
    const spawn = (label, slot) => host.spawn(label, slot);
    const plain = await opened(after, spawn, sandbox, 'plain', { LIGHT_FIXTURE_NO_WRAP: '1' });
    const a = await opened(after, spawn, sandbox, 'a');
    const b = await opened(after, spawn, sandbox, 'b');
    const seen = {
      a: await framed(a.tty, a.control),
      b: await framed(b.tty, b.control),
      plain: await framed(plain.tty, plain.control),
    };
    assert.deepEqual(seen, {
      a: { own: true, marker: true },
      b: { own: true, marker: true },
      plain: { own: false, marker: null },
    });
  });
}
