// A child spawned inside a shared session that Node never reaps (a native addon's, or one from a worker thread that
// ended) stays <defunct> under the long-lived host (#38). The host notices its defunct children and retires, so
// lightd starts a fresh host and the old one's exit lets init reap them.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

const leaveZombie = fileURLToPath(new URL('./fixtures/leave-zombie.mjs', import.meta.url));
const where = fileURLToPath(new URL('./fixtures/where.mjs', import.meta.url));

async function open(t, host, label, extension) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session(label);
  const tty = await host.spawn(label, { ...slot, args: [...slot.args, '--extension', extension] });
  t.after(() => tty.dispose());
  await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
  return { tty, control: slot.control };
}

test('shared: a child left unreaped in a session retires the host', { timeout: 120000 }, async t => {
  const host = await startSharedHost({ env: { LIGHT_TEST_DEFUNCT_POLL_MS: '200' } });
  t.after(() => host.dispose());
  const { tty } = await open(t, host, 'a', leaveZombie);
  assert.equal(host.stdout().split('\n').includes('retire'), false);
  await typeAndSubmit(tty, '/leave-zombie');
  await eventually('retire line', () => host.stdout().split('\n').includes('retire') || undefined, { ms: 15000 });
  assert.match(
    host.stderr(),
    /shared-host: retiring: 1 child process was left unreaped; it takes no new sessions and stops after its last one/,
  );
  const reply = await host.call({ op: 'list' });
  assert.deepEqual([reply.retiring, reply.closes], [true, 0]);
});

test('shared: a session whose children exit normally does not retire the host', { timeout: 120000 }, async t => {
  const host = await startSharedHost({ env: { LIGHT_TEST_DEFUNCT_POLL_MS: '200' } });
  t.after(() => host.dispose());
  const { tty, control } = await open(t, host, 'a', where);
  await typeAndSubmit(tty, '/where');
  await eventually('where', () => existsSync(join(control, 'where.json')) || undefined, { ms: 15000 });
  await sleep(1000);
  assert.equal(host.stdout().split('\n').includes('retire'), false);
  assert.doesNotMatch(host.stderr(), /left unreaped/);
});
