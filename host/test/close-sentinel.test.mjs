import assert from 'node:assert/strict';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { heapUsed, startSharedHost } from './shared-helpers.mjs';

// A shared host whose sessions load `extensions`, and a way to open and /quit one.
async function churning(t, extensions, env) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ env, nodeArgs: ['--inspect=127.0.0.1:0'] });
  t.after(() => host.dispose());
  const args = extensions.flatMap(name => ['--extension', new URL(`./fixtures/${name}.mjs`, import.meta.url).pathname]);
  const close = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, { ...slot, args: [...slot.args, ...args] });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    await typeAndSubmit(tty, '/quit');
    assert.deepEqual(await tty.waitForExit({ ms: 15000 }), { ok: true, exitCode: 0 });
  };
  // The sentinel's verdict comes two rounds of full collections after a close; the inspector forces them.
  const settled = () =>
    eventually('verdict', async () => {
      await heapUsed(host);
      const reply = await host.call({ op: 'list' });
      return reply.watching === reply.retained.length && reply;
    });
  return { host, close, settled };
}

test('shared: closed sessions are collected, and a host retires after enough closes', { timeout: 180000 }, async t => {
  const { host, close, settled } = await churning(t, [], { LIGHT_RETIRE_CLOSES: '2' });
  await close('a');
  assert.equal(host.stdout().includes('retire'), false);
  await close('b');
  const reply = await settled();
  assert.deepEqual([reply.closes, reply.retained, reply.watching, reply.retiring], [2, [], 0, true]);
  await eventually('retire line', async () => host.stdout().split('\n').includes('retire'));
  assert.match(host.stderr(), /shared-host: retiring: 2 sessions have closed in it/);
  assert.doesNotMatch(host.stderr(), /still reachable/);
});

test('shared: a closed session is collected while work it started is still pending', { timeout: 180000 }, async t => {
  // Pi starts a 15 s AbortSignal.timeout as a session starts, and the session closes well before it fires.
  const { close, settled } = await churning(t, ['listen-terminal'], {});
  await close('a');
  await close('b');
  const reply = await settled();
  assert.deepEqual([reply.closes, reply.retained, reply.watching], [2, [], 0]);
});

test('shared: a closed session an extension keeps reachable is logged, and retires the host', {
  timeout: 180000,
}, async t => {
  const { host, close, settled } = await churning(t, ['retain-session'], { LIGHT_RETIRE_RETAINED: '2' });
  await close('a');
  await close('b');
  await close('c');
  const reply = await settled();
  // The last session's wrapper is the one installed, and it keeps the ones before it.
  assert.deepEqual(reply.retained.sort(), ['a', 'b', 'c']);
  assert.equal(reply.retiring, true);
  assert.match(host.stderr(), /shared-host: session a is still reachable after it closed \(.*AgentSession.*\)/);
  assert.match(host.stderr(), /shared-host: retiring: 2 closed sessions are still reachable/);
  assert.ok(host.stdout().split('\n').includes('retire'));
});
