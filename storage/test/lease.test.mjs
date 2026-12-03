import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { acquireSlotLease } from '../lease.mjs';

const leaseUrl = new URL('../lease.mjs', import.meta.url).href;
const childCode = `
  import { acquireSlotLease } from ${JSON.stringify(leaseUrl)};
  try {
    globalThis.lease = acquireSlotLease(process.argv[1]);
    console.log('held');
    if (process.argv[2] === 'hold') process.stdin.resume();
  } catch (error) {
    console.log(error.code);
    process.exitCode = 1;
  }
`;

function launch(t, root, hold = false) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', childCode, root, hold ? 'hold' : 'once'], {
    env: { PATH: '/usr/bin:/bin' },
  });
  const done = once(proc, 'exit');
  const lines = createInterface({ input: proc.stdout });
  const ready = Promise.race([
    once(lines, 'line').then(([line]) => line),
    done.then(() => {
      throw new Error('lease child exited without reporting');
    }),
  ]);
  t.after(async () => {
    proc.kill('SIGKILL');
    await done;
  });
  return { proc, done, ready };
}

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'light-lease-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('second writer loses under direct and ancestor-alias paths; SIGKILL releases the lease', {
  timeout: 8000,
}, async t => {
  const dir = temp(t);
  const realParent = join(dir, 'real');
  const root = join(realParent, 'slot');
  mkdirSync(realParent, { mode: 0o700 });
  mkdirSync(root, { mode: 0o700 });
  symlinkSync(realParent, join(dirname(realParent), 'alias'));
  const owner = launch(t, root, true);
  assert.equal(await owner.ready, 'held');
  for (const candidate of [root, join(dir, 'alias', 'slot')]) {
    const contender = launch(t, candidate);
    assert.equal(await contender.ready, 'LIGHT_STORAGE_BUSY');
    assert.equal((await contender.done)[0], 1);
  }
  owner.proc.kill('SIGKILL');
  assert.equal((await owner.done)[1], 'SIGKILL');
  const next = launch(t, root);
  assert.equal(await next.ready, 'held');
  assert.equal((await next.done)[0], 0);
});

test('missing, public, or symlinked slot/lease paths fail closed', t => {
  const dir = temp(t);
  for (const root of [undefined, 'relative', join(dir, 'missing')]) {
    assert.throws(() => acquireSlotLease(root), { code: 'LIGHT_STORAGE_DENIED' });
  }
  const root = join(dir, 'slot');
  mkdirSync(root, { mode: 0o755 });
  chmodSync(root, 0o755);
  assert.throws(() => acquireSlotLease(root), { code: 'LIGHT_STORAGE_DENIED' });
  chmodSync(root, 0o700);
  const alias = join(dir, 'root-alias');
  symlinkSync(root, alias);
  assert.throws(() => acquireSlotLease(alias), { code: 'LIGHT_STORAGE_DENIED' });
  symlinkSync(join(dir, 'missing'), join(root, '.lease.sqlite'));
  assert.throws(() => acquireSlotLease(root), { code: 'LIGHT_STORAGE_DENIED' });
});
