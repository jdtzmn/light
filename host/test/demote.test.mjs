import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { HARM_OTHERS, HARM_WINDOW_MS, harm } from '../harm.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost, watchMoves } from './shared-helpers.mjs';

// Demotion (host/harm.mjs, demote() in host/shared-host.mjs): a session whose extension keeps freezing the others
// asks lightd, on its wait stream, to move it to its own process once its turn is over.
const spinFixture = fileURLToPath(new URL('./fixtures/spin.mjs', import.meta.url));

test('harm: a session moves once the session-seconds it froze others for within the window reach the limit', () => {
  // HARM_LIMIT is 20 session-seconds (no LIGHT_TEST_HARM_LIMIT in this process).
  const window = [];
  assert.equal(harm(window, { at: 0, ms: 5000, others: 2, extension: 'a.ts' }), undefined);
  assert.equal(harm(window, { at: 1000, ms: 4000, others: 1, extension: 'b.ts' }), undefined);
  // Out of the window, the first stall no longer counts: 4 + 9 < 20.
  assert.equal(harm(window, { at: HARM_WINDOW_MS, ms: 3000, others: 3, extension: 'a.ts' }), undefined);
  assert.equal(window.length, 2);
  // The second has aged out too, and 9 + 12 >= 20.
  assert.equal(
    harm(window, { at: HARM_WINDOW_MS + 1000, ms: 6000, others: 2, extension: 'a.ts' }),
    'light moved this session to its own process: a.ts froze the other sessions for 9 s within a minute',
  );
});

test('harm: a stall counts at most HARM_OTHERS other sessions', () => {
  const window = [];
  // 2 s × 40 would be 80 session-seconds; capped, it is 18.
  assert.equal(harm(window, { at: 0, ms: 2000, others: 40, extension: 'a.ts' }), undefined);
  assert.ok(harm(window, { at: 1000, ms: 1000, others: 40, extension: 'a.ts' }));
  assert.equal(HARM_OTHERS, 9);
});

async function setup(t, env) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ env });
  t.after(() => host.dispose());
  const start = async (label, sessionEnv = {}) => {
    const slot = sandbox.session(label);
    const args = [...slot.args, '--extension', spinFixture];
    const tty = await host.spawn(label, { ...slot, env: { ...slot.env, ...sessionEnv }, args });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    return Object.assign(tty, { slot, moves: watchMoves(host.socket, label, t) });
  };
  return { host, start };
}

test('demotion: a session that froze others past the limit moves once nothing is typed', {
  timeout: 120000,
}, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_HARM_LIMIT: '1' });
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin typed 1500');
  // Something typed is not a turn boundary: it would be lost. The stall starts once it is in the editor.
  a.write('draft');
  await a.waitForScreen('draft typed', screen => has(screen, 'draft'));
  await eventually('stall logged', () => /event loop blocked .* in session a/.test(host.stderr()));
  await sleep(2500);
  assert.deepEqual(a.moves, []);
  a.write('\x7f'.repeat(5));
  const [{ message }] = await eventually('move', () => a.moves.length && a.moves, { ms: 10000 });
  assert.match(
    message,
    /^light moved this session to its own process: \S*spin\.mjs froze the other sessions for \d+ s within a minute$/,
  );
  assert.match(host.stderr(), /session a: light moved this session to its own process/);
  assert.deepEqual(b.moves, []);
  assert.equal((await b.request('status')).ok, true);
  // Once the move is announced, a prompt submitted before lightd quits the session does not start a turn there.
  const before = a.slot.events().length;
  a.write('fixture fast after\r');
  await sleep(2000);
  assert.deepEqual(a.slot.events().slice(before), []);
});

test('demotion: a stall that lasts STUCK_MS is cut off and the session moves', { timeout: 120000 }, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_STUCK_MS: '3000' });
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin sync');
  assert.deepEqual(await a.waitForExit({ ms: 20000 }), { ok: true, exitCode: 1, moved: true });
  assert.match(a.moves[0].message, /^light moved this session to its own process: \S*spin\.mjs was stuck for 3 s/);
  assert.match(host.stderr(), /cut off session a, stuck in extension \S*spin\.mjs/);
  assert.deepEqual(b.moves, []);
  assert.equal((await b.request('status')).ok, true);
  assert.ok(host.alive());
});

// Start-up's stalls are the same wherever a session runs, so moving it would not help (onStall in host/shared-host.mjs).
test('demotion: a session stuck while it starts is not cut off unasked', { timeout: 120000 }, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_STUCK_MS: '1000' });
  const a = await start('a', { LIGHT_TEST_SPIN_LOAD: '6000' });
  assert.match(host.stderr(), /could not cut off a stuck session: it is still starting; leaving it stuck/);
  assert.deepEqual(a.moves, []);
  assert.equal((await a.request('status')).ok, true);
});

// Wall time a stall spent off the CPU (a slow disk, a loaded machine) does not make it stuck: past STUCK_MS and the
// cut request's deadline.
test('demotion: a long stall that uses no CPU is not cut off unasked', { timeout: 120000 }, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_STUCK_MS: '1000' });
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin wait 7000');
  await eventually('stall over', () => /event loop blocked [0-9]{4} ms/.test(host.stderr()), { ms: 20000 });
  assert.doesNotMatch(host.stderr(), /cut off/);
  assert.deepEqual(a.moves, []);
  assert.equal((await b.request('status')).ok, true);
});

// lightd reopens a moved or restarted session's file in another host while work the old one left pending may still
// finish there: none of it may write to the file.
test('demotion: work an ended session left pending appends nothing to its session file', {
  timeout: 120000,
}, async t => {
  const { host, start } = await setup(t, {});
  const late = slot => readFileSync(slot.historyPath, 'utf8').includes('spin-late');
  // The fixture's late append reaches the file of a session still running.
  const b = await start('b');
  await typeAndSubmit(b, '/spin late 100');
  await eventually('b appended', () => late(b.slot));
  // Ending the session fails a's request.
  const a = await start('a');
  await typeAndSubmit(a, '/spin late');
  assert.deepEqual(await host.call({ op: 'kill', session: 'a' }), { ok: true });
  assert.deepEqual(await a.waitForExit({ ms: 10000 }), { ok: true, exitCode: 1 });
  await sleep(2000);
  assert.equal(late(a.slot), false);
});

test('demotion: a stuck stall the shard cannot cut off is left, and logged once', { timeout: 120000 }, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_STUCK_MS: '3000' });
  const b = await start('b');
  const a = await start('a');
  // An immediate's stall is never cut (host/test/cut.test.mjs).
  await typeAndSubmit(a, '/spin immediate 10000');
  const refusals = () => host.stderr().match(/could not cut off a stuck session: it is stuck under processImmediate/g);
  await eventually('given up', refusals, { ms: 20000 });
  await eventually('stall over', async () => (await b.request('status')).ok, { ms: 20000 });
  assert.equal(refusals().length, 1);
  assert.deepEqual(a.moves, []);
  assert.ok(host.alive());
});
