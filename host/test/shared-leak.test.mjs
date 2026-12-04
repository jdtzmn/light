import assert from 'node:assert/strict';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { heapUsed, startSharedHost } from './shared-helpers.mjs';

const MiB = 2 ** 20;
// Each fixture module instance holds a 4 MiB payload; a closed session that stays reachable keeps one.
const PAYLOAD = 4 * MiB;
const CLOSES = 5;

// Opens and /quits CLOSES sessions loading `fixture` and returns how far the host's heap grew.
async function churn(t, fixture) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ nodeArgs: ['--inspect=127.0.0.1:0'] });
  t.after(() => host.dispose());
  const args = ['--extension', new URL(`./fixtures/${fixture}.mjs`, import.meta.url).pathname];
  const open = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, { ...slot, args: [...slot.args, ...args] });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    return tty;
  };
  const close = async label => {
    const tty = await open(label);
    await typeAndSubmit(tty, '/quit');
    assert.deepEqual(await tty.waitForExit({ ms: 15000 }), { ok: true, exitCode: 0 });
  };
  // A live session keeps the host's shared state warm; the first close pays one-time costs.
  await open('live');
  await close('warmup');
  const before = await heapUsed(host);
  for (let i = 0; i < CLOSES; i++) await close(`s${i}`);
  const growth = (await heapUsed(host)) - before;
  t.diagnostic(`heap grew ${(growth / MiB).toFixed(1)} MiB over ${CLOSES} closed sessions`);
  return growth;
}

test('shared: a closed session frees what its extension left behind (timer, listeners, global)', {
  timeout: 180000,
}, async t => {
  assert.ok((await churn(t, 'leak')) < PAYLOAD, 'closed sessions stayed on the heap');
});

test('shared: a closed session frees its wrap of a shared Pi prototype method', { timeout: 180000 }, async t => {
  assert.ok((await churn(t, 'leak-prototype')) < PAYLOAD, 'closed sessions stayed on the heap');
});
