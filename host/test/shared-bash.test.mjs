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
const log = cwd => {
  const file = join(cwd, 'bash.log');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : [];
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
  t.after(() => assert.equal(host.stderr(), ''));
  const start = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, slot);
    t.after(() => tty.dispose());
    await ready(tty, label);
    return { tty, cwd: slot.cwd };
  };
  assert.deepEqual(await quitOneOfTwo(await start('a'), await start('b')), expected);
});
