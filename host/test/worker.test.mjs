import assert from 'node:assert/strict';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, terminal, typeAndSubmit } from './helpers.mjs';
import { cleanup, startWorkerHost } from './worker-helpers.mjs';

const stockCli = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
  .pathname;

async function workerHost(after) {
  const host = await startWorkerHost();
  after(() => host.dispose());
  return host;
}

async function started(after, host, id, slot) {
  const tty = await host.spawn(id, slot);
  after(() => tty.dispose());
  await tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
  await eventually('awake', async () => (await tty.request('status')).renderer === 'awake' || undefined, { ms: 10000 });
  return tty;
}

// A napped worker must send nothing; anything sent would land on the client's screen behind Pi's back.
// The host sends the nap's terminal restore before its reply, so it has been read once this turn's I/O is done.
async function silentWhile(tty, action) {
  await new Promise(resolve => setImmediate(resolve));
  const before = tty.output();
  await action();
  assert.equal(tty.output(), before, 'napped worker wrote to its terminal');
}

for (const profile of ['fullscreen', 'regular']) {
  test(`${profile}: two workers in one host each render the same startup screen as stock Pi`, {
    timeout: 30000,
  }, async t => {
    const after = cleanup(t);
    const sandbox = createSandbox({ profile });
    after(() => sandbox.dispose());
    const stock = createSandbox({ profile });
    after(() => stock.dispose());
    const host = await workerHost(after);
    const normalize = (screen, root) =>
      JSON.stringify({ ...screen, rows: screen.rows.map(row => row.replaceAll(root, '<root>')) });
    for (const label of ['parity-a', 'parity-b']) {
      const worker = await started(after, host, label, sandbox.session(label));
      const plain = stock.session(label);
      const tty = terminal(process.execPath, [stockCli, ...plain.args], { cwd: plain.cwd, env: plain.env });
      after(() => tty.dispose());
      await tty.waitForScreen('stock fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
      await eventually(
        `${label} parity`,
        () => normalize(worker.screen(), sandbox.root) === normalize(tty.screen(), stock.root) || undefined,
        { diagnostic: () => JSON.stringify({ worker: worker.screen(), stock: tty.screen() }) },
      );
    }
  });
}

test('worker: a nap is refused while the agent works, then granted and woken once it has answered', {
  timeout: 30000,
}, async t => {
  const after = cleanup(t);
  const sandbox = createSandbox();
  after(() => sandbox.dispose());
  const host = await workerHost(after);
  const slot = sandbox.session('stream');
  const tty = await started(after, host, 'stream', slot);
  await typeAndSubmit(tty, 'fixture park A');
  await tty.waitForScreen('first chunk', screen => has(screen, 'A-chunk1'));

  const refused = await tty.request('nap');
  assert.deepEqual([refused.ok, refused.renderer], [false, 'awake']);
  assert.match(refused.reason, /agent is working/);
  slot.release('A');
  await tty.waitForScreen('completed answer', screen => has(screen, 'A-complete'));
  await eventually('idle', async () => (await tty.request('status')).activity === 'idle' || undefined);

  const napped = await tty.request('nap');
  assert.deepEqual([napped.ok, napped.renderer, napped.activity], [true, 'napped', 'idle']);
  await silentWhile(tty, async () => {
    tty.write('zzz');
    await new Promise(resolve => setTimeout(resolve, 200));
  });

  const awake = await tty.request('wake');
  assert.deepEqual([awake.ok, awake.renderer, awake.activity], [true, 'awake', 'idle']);
  const screen = await tty.waitForScreen('completed answer', screen => has(screen, 'A-complete'));
  assert.ok(!has(screen, 'zzz'), 'input typed while napped reached the editor');
});

test('worker: a dialog raised while napped wakes the worker and is shown at once', { timeout: 30000 }, async t => {
  const after = cleanup(t);
  const sandbox = createSandbox();
  after(() => sandbox.dispose());
  const host = await workerHost(after);
  const slot = sandbox.session('dialog', { dialog: 'answer' });
  const tty = await started(after, host, 'dialog', slot);
  assert.equal((await tty.request('nap')).renderer, 'napped');

  slot.trigger('dialog');
  const open = await slot.waitForProviderEvent(event => event.type === 'dialog-open', 'dialog opens while napped');
  assert.equal(open.hasUI, true);
  await tty.waitForScreen('dialog without a wake request', screen => has(screen, 'FIXTURE-QUESTION'));
  const status = await tty.request('status');
  assert.deepEqual([status.renderer, status.activity, status.woke], ['awake', 'blocked', 'dialog']);
  tty.write('held-answer');
  await tty.waitForScreen('typed answer', screen => has(screen, 'held-answer'));
  tty.write('\r');
  const result = await slot.waitForProviderEvent(event => event.type === 'dialog-result', 'dialog result');
  assert.equal(result.value, 'held-answer');
});

test('worker: quitting one session leaves its neighbour running', { timeout: 30000 }, async t => {
  const after = cleanup(t);
  const sandbox = createSandbox();
  after(() => sandbox.dispose());
  const host = await workerHost(after);
  const leaving = await started(after, host, 'leaving', sandbox.session('leaving'));
  const staying = await started(after, host, 'staying', sandbox.session('staying'));
  assert.equal((await leaving.request('quit')).ok, true);
  assert.equal((await leaving.waitForExit({ ms: 10000 })).exitCode, 0);
  await typeAndSubmit(staying, 'fixture fast S1');
  await staying.waitForScreen('neighbour answers', screen => has(screen, 'S1-complete'));
  assert.deepEqual(
    (await host.call({ op: 'list' })).sessions.map(session => session.session),
    ['staying'],
  );
});
