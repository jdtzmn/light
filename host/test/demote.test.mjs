import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { HARM_WINDOW_MS, harm } from '../harm.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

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
    'light moved this session to its own process: a.ts froze 3 other sessions for 9 s',
  );
});

async function setup(t, env) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ env });
  t.after(() => host.dispose());
  const start = async label => {
    const slot = sandbox.session(label);
    const args = [...slot.args, '--extension', spinFixture];
    const tty = await host.spawn(label, { ...slot, args });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    return Object.assign(tty, { slot, moves: watch(host.socket, label, t) });
  };
  return { host, start };
}

// The move lines lightd reads on a session's wait stream.
function watch(path, id, t) {
  const moves = [];
  const socket = connect(path, () => socket.write(`${JSON.stringify({ op: 'wait', session: id })}\n`));
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      const { move } = JSON.parse(line);
      if (move) moves.push(move.message);
    }
  });
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  return moves;
}

test('demotion: a session that froze others past the limit moves once nothing is typed', {
  timeout: 120000,
}, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_HARM_LIMIT: '1' });
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin sync 1500');
  // Something typed is not a turn boundary: it would be lost.
  a.write('draft');
  await a.waitForScreen('draft typed', screen => has(screen, 'draft'));
  await eventually('stall logged', () => /event loop blocked .* in session a/.test(host.stderr()));
  await sleep(2500);
  assert.deepEqual(a.moves, []);
  a.write('\x7f'.repeat(5));
  const [message] = await eventually('move', () => a.moves.length && a.moves, { ms: 10000 });
  assert.match(message, /^light moved this session to its own process: \S*spin\.mjs froze 1 other session for \d+ s$/);
  assert.match(host.stderr(), /session a: light moved this session to its own process/);
  assert.deepEqual(b.moves, []);
  assert.equal((await b.request('status')).ok, true);
});

test('demotion: a stall that lasts STUCK_MS is cut off and the session moves', { timeout: 120000 }, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_STUCK_MS: '1000' });
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin sync');
  assert.deepEqual(await a.waitForExit({ ms: 20000 }), { ok: true, exitCode: 1, moved: true });
  assert.match(a.moves[0], /^light moved this session to its own process: \S*spin\.mjs was stuck for 1 s/);
  assert.match(host.stderr(), /cut off session a, stuck in extension \S*spin\.mjs/);
  assert.deepEqual(b.moves, []);
  assert.equal((await b.request('status')).ok, true);
  assert.ok(host.alive());
});

test('demotion: a stuck stall the shard cannot cut off is left, and logged once', { timeout: 120000 }, async t => {
  const { host, start } = await setup(t, { LIGHT_TEST_STUCK_MS: '1000' });
  const b = await start('b');
  const a = await start('a');
  // An immediate's stall is never cut (host/test/cut.test.mjs).
  await typeAndSubmit(a, '/spin immediate 8000');
  await eventually('given up', () => /could not cut off a stuck session: /.test(host.stderr()), { ms: 20000 });
  await eventually('stall over', async () => (await b.request('status')).ok, { ms: 20000 });
  assert.equal(host.stderr().match(/could not cut off/g).length, 1);
  assert.deepEqual(a.moves, []);
  assert.ok(host.alive());
});
