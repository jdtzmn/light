// Quitting one session kills that session's running bash commands and no one else's (issue #7). Pi keeps the
// commands it must kill on shutdown in one module-level set, which a shared host's sessions would share.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, terminal, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

const stockCli = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
  .pathname;

const ready = (tty, label) =>
  tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
// The shell creates the file before echo writes to it: an empty file has no lines yet.
const log = cwd => {
  const file = join(cwd, 'bash.log');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};

// Both sessions start the same `!` command; a quits while both run. Returns what each command got to write.
async function quitOneOfTwo(a, b) {
  // The command runs in the session's cwd.
  for (const { tty } of [a, b])
    await typeAndSubmit(tty, '!echo started >> bash.log; sleep 4; echo finished >> bash.log');
  await eventually('both commands running', () => (log(a.cwd).length && log(b.cwd).length) || undefined, { ms: 15000 });
  await typeAndSubmit(a.tty, '/quit');
  await a.tty.waitForExit({ ms: 15000 });
  await eventually('b finished', () => log(b.cwd).includes('finished') || undefined, { ms: 20000 });
  return { a: log(a.cwd), b: log(b.cwd) };
}

const expected = { a: ['started'], b: ['started', 'finished'] };

// Pi's SIGTERM handler kills its commands before it starts shutting down, so even a shutdown that outlasts
// the command (here, past the shared host's deadline too) leaves it killed.
const slowShutdown = ['--extension', new URL('./fixtures/slow-shutdown.mjs', import.meta.url).pathname];
async function terminated({ cwd, tty }, signal, exited) {
  await typeAndSubmit(tty, '!echo started >> bash.log; sleep 3; echo finished >> bash.log');
  await eventually('command running', () => log(cwd).length || undefined, { ms: 15000 });
  signal();
  await exited();
  return log(cwd);
}

test('shared bash: stock Pi kills only its own commands on /quit', { timeout: 60000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const start = async label => {
    const slot = sandbox.session(label);
    const tty = terminal(process.execPath, [stockCli, ...slot.args], { cwd: slot.cwd, env: slot.env });
    t.after(() => tty.dispose());
    await ready(tty, label);
    return { tty, cwd: slot.cwd };
  };
  assert.deepEqual(await quitOneOfTwo(await start('a'), await start('b')), expected);
});

test('shared bash: a shared-host session kills only its own commands on /quit', { timeout: 60000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  t.after(() => assert.equal(host.strayStderr(), ''));
  const start = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, slot);
    t.after(() => tty.dispose());
    await ready(tty, label);
    return { tty, cwd: slot.cwd };
  };
  assert.deepEqual(await quitOneOfTwo(await start('a'), await start('b')), expected);
});

test('shared bash: SIGTERM to stock Pi kills its commands before a slow shutdown', { timeout: 60000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('stock');
  const tty = terminal(process.execPath, [stockCli, ...slot.args, ...slowShutdown], { cwd: slot.cwd, env: slot.env });
  t.after(() => tty.dispose());
  await ready(tty, 'stock');
  const signal = () => process.kill(tty.pid, 'SIGTERM');
  assert.deepEqual(await terminated({ cwd: slot.cwd, tty }, signal, () => tty.waitForExit({ ms: 20000 })), ['started']);
});

test("shared bash: SIGTERM to the shared host kills every session's commands before a slow shutdown", {
  timeout: 60000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', { ...slot, args: [...slot.args, ...slowShutdown] });
  t.after(() => tty.dispose());
  await ready(tty, 'a');
  const exited = async () => assert.deepEqual(await host.exited, { code: 0, signal: null });
  assert.deepEqual(await terminated({ cwd: slot.cwd, tty }, () => host.signal('SIGTERM'), exited), ['started']);
});

// lightd killed outright cannot signal its shards; the host sees its lifeline close and shuts down the same way.
test("shared bash: losing lightd kills every session's commands before a slow shutdown", {
  timeout: 60000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', { ...slot, args: [...slot.args, ...slowShutdown] });
  t.after(() => tty.dispose());
  await ready(tty, 'a');
  const exited = async () => assert.deepEqual(await host.exited, { code: 0, signal: null });
  assert.deepEqual(await terminated({ cwd: slot.cwd, tty }, host.cutLifeline, exited), ['started']);
});
