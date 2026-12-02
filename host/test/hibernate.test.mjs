import assert from 'node:assert/strict';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { HIBERNATED_EXIT } from '../controller.mjs';
import { connected, has, launch, typeAndSubmit } from './helpers.mjs';

async function started(t, slot) {
  const live = launch(slot);
  t.after(() => live.tty.dispose());
  await live.tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
  await connected(live);
  return live;
}

function hibernating(sandbox, label, options) {
  const slot = sandbox.session(label, options);
  slot.env.LIGHT_NAP = 'hibernate';
  return slot;
}

test('LIGHT_NAP=hibernate: an idle napped host exits silently and relaunches from its session', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = hibernating(sandbox, 'hibernate');
  const live = await started(t, slot);
  await typeAndSubmit(live.tty, 'fixture fast H1');
  await live.tty.waitForScreen('answer', screen => has(screen, 'H1-complete'));
  await eventually('idle', async () => (await live.request('status')).activity === 'idle' || undefined);

  const reply = await live.request('nap');
  assert.deepEqual([reply.ok, reply.renderer, reply.session], [true, 'hibernated', slot.historyPath]);
  // Like a plain nap, stopping the view restores terminal modes; after that the PTY stays quiet.
  await new Promise(resolve => setTimeout(resolve, 50));
  const before = live.tty.output();
  const exit = await live.tty.waitForExit({ ms: 10000 });
  assert.equal(exit.exitCode, HIBERNATED_EXIT);
  assert.equal(live.tty.output(), before, 'hibernating host wrote to its PTY');
  await slot.waitForProviderEvent(event => event.type === 'shutdown', 'session shutdown');

  // The broker's wake: the same args, which already name the session file.
  const again = await started(t, slot);
  await again.tty.waitForScreen('transcript restored', screen => has(screen, 'H1-complete'));
});

test('LIGHT_NAP=hibernate: a held dialog or a draft keeps the host napped', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = hibernating(sandbox, 'held', { dialog: 'answer' });
  const live = await started(t, slot);

  live.tty.write('unsent draft');
  await live.tty.waitForScreen('draft', screen => has(screen, 'unsent draft'));
  const draft = await live.request('nap');
  assert.deepEqual([draft.ok, draft.renderer, draft.reason], [true, 'napped', 'editor holds a draft']);
  assert.equal((await live.request('wake')).renderer, 'awake');
  await live.tty.waitForScreen('draft kept', screen => has(screen, 'unsent draft'));
  live.tty.write('\x15');
  await live.tty.waitForScreen('draft cleared', screen => !has(screen, 'unsent draft'));

  await typeAndSubmit(live.tty, 'fixture dialog D');
  slot.release('D');
  await slot.waitForProviderEvent(event => event.type === 'dialog-open', 'dialog opens');
  await eventually('blocked', async () => (await live.request('status')).activity === 'blocked' || undefined);
  const held = await live.request('nap');
  assert.deepEqual([held.renderer, held.activity], ['napped', 'blocked']);
  assert.equal((await live.request('nap')).renderer, 'napped', 'renapping a held host must not exit');

  assert.equal((await live.request('wake')).renderer, 'awake');
  await live.tty.waitForScreen('held dialog', screen => has(screen, 'FIXTURE-QUESTION'));
  live.tty.write('held-answer\r');
  await slot.waitForProviderEvent(event => event.type === 'dialog-result', 'dialog result');
  await eventually('idle after dialog', async () => (await live.request('status')).activity === 'idle' || undefined);
  assert.equal((await live.request('nap')).renderer, 'hibernated');
  assert.equal((await live.tty.waitForExit({ ms: 10000 })).exitCode, HIBERNATED_EXIT);
});
