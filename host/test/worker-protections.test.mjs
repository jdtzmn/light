import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { cleanup, startWorkerHost } from './worker-helpers.mjs';

const crash = new URL('./fixtures/crash.mjs', import.meta.url).pathname;

async function setup(t, env) {
  const after = cleanup(t);
  const sandbox = createSandbox();
  after(() => sandbox.dispose());
  const host = await startWorkerHost({ env });
  after(() => host.dispose());
  const start = async (label, extra = {}) => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, {
      ...slot,
      args: [...slot.args, '--extension', crash],
      env: { ...slot.env, ...extra },
    });
    after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    return Object.assign(tty, { slot });
  };
  return { sandbox, host, start };
}

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

for (const [mode, expected] of [
  ['exit', 7],
  ['throw', 1],
  ['oom', 1],
]) {
  test(`worker: /crash ${mode} ends only that session with code ${expected}`, { timeout: 60000 }, async t => {
    const { host, start } = await setup(t, { LIGHT_WORKER_HEAP_MB: '256' });
    const victim = await start('victim');
    const neighbour = await start('neighbour');
    await typeAndSubmit(victim, `/crash ${mode}`);
    const exit = await victim.waitForExit({ ms: 30000 });
    assert.equal(exit.exitCode, expected);
    if (mode === 'throw') assert.match(exit.reason, /^uncaught error: .*fixture crash/);
    assert.ok(alive(host.pid), 'host died');
    assert.equal((await neighbour.request('status')).renderer, 'awake');
    await typeAndSubmit(neighbour, 'fixture fast N1');
    await neighbour.waitForScreen('neighbour answers', screen => has(screen, 'N1'));
  });
}

test('worker: Ctrl+Z reports suspend unsupported and never stops the host', { timeout: 30000 }, async t => {
  const { host, start } = await setup(t);
  const tty = await start('suspend');
  tty.write('\x1a');
  await tty.waitForScreen('unsupported status', screen => has(screen, 'not supported in a Light session'));
  assert.ok(alive(host.pid));
  assert.equal((await tty.request('status')).renderer, 'awake');
});

test('worker: Ctrl+G keeps the external editor on the terminal and defers nap', { timeout: 30000 }, async t => {
  const { sandbox, start } = await setup(t);
  const editor = join(sandbox.root, 'editor.sh');
  // Writes only when it really has a terminal, so plain pipes would leave the prompt empty.
  writeFileSync(
    editor,
    '#!/bin/sh\n[ -t 0 ] && [ -t 1 ] || exit 1\nprintf "\\r\\neditor-ready\\r\\n"\nwhile [ ! -e "$0.release" ]; do sleep 0.05; done\nprintf "edited-on-tty" > "$1"\n',
  );
  chmodSync(editor, 0o755);
  const tty = await start('editor', { EDITOR: editor, VISUAL: '' });
  tty.write('\x07');
  let deferred;
  try {
    await tty.waitForScreen('external editor is ready', screen => has(screen, 'editor-ready'));
    deferred = await tty.request('nap');
  } finally {
    writeFileSync(`${editor}.release`, '');
  }
  await tty.waitForScreen('edited text in the prompt', screen => has(screen, 'edited-on-tty'));
  assert.deepEqual([deferred.ok, deferred.renderer], [false, 'awake']);
  assert.equal((await tty.request('nap')).renderer, 'napped');
});

test('worker: wait reports a relaunch argv that resumes the session file', { timeout: 30000 }, async t => {
  const { host, start } = await setup(t);
  const tty = await start('relaunch');
  const socket = connect(host.socket);
  t.after(() => socket.destroy());
  socket.write(`${JSON.stringify({ op: 'wait', session: 'relaunch' })}\n`);
  const [line] = await once(createInterface({ input: socket }), 'line');
  const { relaunch } = JSON.parse(line);
  assert.equal(relaunch.session, tty.slot.historyPath);
  assert.deepEqual(relaunch.args.slice(-8), [
    '--provider',
    'light-fixture',
    '--model',
    'synthetic-v1',
    '--thinking',
    'off',
    '--session',
    tty.slot.historyPath,
  ]);
  assert.equal(relaunch.args.filter(arg => arg === '--session').length, 1);
});

test('worker: SIGTERM shuts every session down through Pi', { timeout: 30000 }, async t => {
  const { host, start } = await setup(t);
  const sessions = [await start('term-a'), await start('term-b')];
  process.kill(host.pid, 'SIGTERM');
  await eventually('host exit', () => !alive(host.pid) || undefined, { ms: 10000 });
  for (const tty of sessions) {
    assert.ok(
      tty.slot.events().some(event => event.type === 'shutdown'),
      `${tty.slot.cwd} saw no session_shutdown`,
    );
  }
});
