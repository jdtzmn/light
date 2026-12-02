import assert from 'node:assert/strict';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import { HIBERNATED_EXIT, relaunchArgs } from '../controller.mjs';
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

test('relaunch argv drops the session choice, messages and @files and carries the current model', () => {
  const argv = ['--offline', '--continue', '-r', '--no-session', '--session', 'old.jsonl', '--session-id', 'x',
    '--fork', 'f.jsonl', '--provider', 'p', '--model', 'a', '--thinking', 'high', '--name', 'n', '-t', 'read',
    '--extension', './e.ts', 'hello', '@file.md', '--model-ish', 'value', '-c', '--', 'tail', '@x'];
  assert.deepEqual(relaunchArgs(parseArgs, argv, '/s.jsonl', { provider: 'fx', id: 'm1' }, 'low'), [
    '--offline', '-t', 'read', '--extension', './e.ts', '--model-ish', 'value',
    '--provider', 'fx', '--model', 'm1', '--thinking', 'low', '--session', '/s.jsonl']);
  // A flag's value is kept with it even when it looks like a message or an @file.
  assert.deepEqual(relaunchArgs(parseArgs, ['--append-system-prompt', '@rules.md', '--models', 'a,b'], '/s.jsonl'),
    ['--append-system-prompt', '@rules.md', '--models', 'a,b', '--session', '/s.jsonl']);
  // Without a current model the launch's own model flags stay.
  assert.deepEqual(relaunchArgs(parseArgs, ['--model', 'a', 'go'], '/s.jsonl'), ['--model', 'a', '--session', '/s.jsonl']);
});

test('nap level hibernate: an idle napped host exits silently and relaunches from its reply argv', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  // No LIGHT_NAP: the request picks the level, and a plain nap stays napped.
  const slot = sandbox.session('hibernate');
  const live = await started(t, slot);
  await typeAndSubmit(live.tty, 'fixture fast H1');
  await live.tty.waitForScreen('answer', screen => has(screen, 'H1-complete'));
  await eventually('idle', async () => (await live.request('status')).activity === 'idle' || undefined);
  assert.equal((await live.request('nap')).renderer, 'napped');
  assert.equal((await live.request({ op: 'nap', level: 'deep' })).ok, false);

  const reply = await live.request({ op: 'nap', level: 'hibernate' });
  assert.deepEqual([reply.ok, reply.renderer, reply.session], [true, 'hibernated', slot.historyPath]);
  assert.deepEqual(reply.relaunch.slice(-2), ['--session', slot.historyPath]);
  assert.equal(reply.relaunch.filter(arg => arg === '--session').length, 1);
  assert.ok(reply.relaunch.includes('--extension'), 'relaunch dropped the fixture extension');
  // Like a plain nap, stopping the view restores terminal modes; after that the PTY stays quiet.
  await new Promise(resolve => setTimeout(resolve, 50));
  const before = live.tty.output();
  const exit = await live.tty.waitForExit({ ms: 10000 });
  assert.equal(exit.exitCode, HIBERNATED_EXIT);
  assert.equal(live.tty.output(), before, 'hibernating host wrote to its PTY');
  await slot.waitForProviderEvent(event => event.type === 'shutdown', 'session shutdown');

  // The broker's wake: the reply's argv names the session file and the current model.
  const again = await started(t, { ...slot, args: reply.relaunch });
  await again.tty.waitForScreen('transcript restored', screen => has(screen, 'H1-complete'));
  await typeAndSubmit(again.tty, 'fixture fast H2');
  await again.tty.waitForScreen('answer after relaunch', screen => has(screen, 'H2-complete'));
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
