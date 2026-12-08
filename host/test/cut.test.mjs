import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

// The cut-off lightd asks for when a session will not quit (host/stall-watch.mjs, cut() in host/shared-host.mjs).
const spinFixture = fileURLToPath(new URL('./fixtures/spin.mjs', import.meta.url));
const stubSession = fileURLToPath(new URL('../../tests/fixtures/stub-shared-session.mjs', import.meta.url));

async function setup(t, env = {}) {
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
    return Object.assign(tty, { slot });
  };
  // Asks until the session's stall has begun; the reply to the first request that finds it.
  const cutWhenStuck = label =>
    eventually(`${label} cut`, async () => {
      const reply = await host.cut(label);
      return reply.idle ? undefined : reply;
    });
  // A neighbour still answers and takes a model turn.
  const works = async (tty, marker) => {
    assert.equal((await tty.request('status')).ok, true);
    await typeAndSubmit(tty, `fixture fast ${marker}`);
    await tty.slot.waitForProviderEvent(event => event.type === 'settled', `${marker} settled`, { ms: 20000 });
  };
  return { host, start, cutWhenStuck, works };
}

test('cut-off: a session stuck in a handler, microtask, timer or await continuation ends alone', {
  timeout: 180000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t);
  const b = await start('b');
  assert.deepEqual(await host.cut('b'), { ok: true, idle: true });
  for (const how of ['sync', 'microtask', 'timer', 'await']) {
    const a = await start(`a-${how}`);
    await typeAndSubmit(a, `/spin ${how}`);
    if (how === 'sync') {
      // Another session's stall is not b's to end.
      const busy = await eventually('busy', async () => {
        const reply = await host.cut('b');
        return reply.idle ? undefined : reply;
      });
      assert.equal(busy.busy, 'a-sync');
      assert.match(busy.extension, /spin\.mjs$/);
    }
    const started = performance.now();
    assert.deepEqual(await cutWhenStuck(`a-${how}`), { ok: true, cut: true });
    assert.deepEqual(await a.waitForExit({ ms: 10000 }), { ok: true, exitCode: 1 });
    t.diagnostic(`${how}: ended ${Math.round(performance.now() - started)} ms after the cut`);
    assert.match(host.stderr(), new RegExp(`cut off session a-${how}, stuck in extension \\S*spin\\.mjs`));
    await works(b, `after${how}`);
  }
  assert.ok(host.alive());
  assert.doesNotMatch(host.stderr(), /could not cut off/);
});

test('cut-off: an async_hooks hook an extension enabled survives the cut-off, and so does the host', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t);
  const b = await start('b');
  for (const how of ['sync', 'microtask']) {
    const a = await start(`a-${how}`, { LIGHT_TEST_SPIN_HOOK: '1' });
    await typeAndSubmit(a, `/spin ${how}`);
    assert.deepEqual(await cutWhenStuck(`a-${how}`), { ok: true, cut: true });
    assert.deepEqual(await a.waitForExit({ ms: 10000 }), { ok: true, exitCode: 1 });
    await works(b, `hooked${how}`);
  }
  assert.ok(host.alive());
  assert.doesNotMatch(host.stderr(), /async hook stack|Assertion failed/);
});

test('cut-off: a cut in a microtask that leaves a mid-turn neighbour hung restarts the shard', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck } = await setup(t, { LIGHT_TEST_CUT_PROGRESS_MS: '3000' });
  const b = await start('b');
  // Parked on a gate it polls for: mid-turn, with no agent event until released.
  await typeAndSubmit(b, 'fixture park held');
  await b.slot.waitForProviderEvent(event => event.type === 'request', 'parked', { ms: 20000 });
  const a = await start('a');
  await typeAndSubmit(a, '/spin microtask');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  assert.deepEqual(await host.exited, { code: null, signal: 'SIGKILL' });
  assert.match(host.stderr(), /the cut-off emptied the microtask queue; session b made no progress in 3 s; restarting/);
});

test('cut-off: a cut in a microtask keeps the shard while its mid-turn neighbours make progress', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t, { LIGHT_TEST_CUT_PROGRESS_MS: '3000' });
  const b = await start('b');
  await typeAndSubmit(b, 'fixture park moving');
  await b.slot.waitForProviderEvent(event => event.type === 'request', 'parked', { ms: 20000 });
  const a = await start('a');
  await typeAndSubmit(a, '/spin microtask');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  b.slot.release('moving');
  await b.slot.waitForProviderEvent(event => event.type === 'settled', 'moving settled', { ms: 20000 });
  await eventually('progress logged', () => /all made progress/.test(host.stderr()), { ms: 10000 });
  assert.ok(host.alive());
  await works(b, 'after');
});

test('cut-off: a stall while the host is mid-request for the session is refused, and ends the shard', {
  timeout: 60000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ env: { LIGHT_SHARED_SESSION: stubSession } });
  t.after(() => host.dispose());
  const tty = await host.spawn('a', { ...sandbox.session('a'), args: [] });
  t.after(() => tty.dispose());
  await tty.waitForScreen('stub ready', screen => has(screen, 'ready'));
  // A control request whose dispatch holds the loop: the host's request state would not survive a cut.
  void host.call({ op: 'spin', session: 'a', ms: 60000 }).catch(() => {});
  // The host dies mid-request rather than answering.
  await eventually('stuck', async () => {
    const reply = await host.cut('a').catch(() => ({ gone: true }));
    return !reply.idle || undefined;
  });
  assert.deepEqual(await host.exited, { code: null, signal: 'SIGKILL' });
  assert.match(host.stderr(), /could not cut off session a \(the host is mid-request for it\); ending the shard/);
  assert.match(host.stdout(), /^\{"blame":"a"\}$/m);
});

test('tracked-hooks: enabled hooks are tracked, whichever import form made them', () => {
  const tracked = new URL('../tracked-hooks.mjs', import.meta.url).href;
  const script = `
    import { trackAsyncHooks } from ${JSON.stringify(tracked)};
    const enabled = trackAsyncHooks();
    const { createHook } = await import('node:async_hooks');
    const required = process.getBuiltinModule('node:async_hooks');
    const a = createHook({ init() {} }).enable();
    const b = required.createHook({ init() {} }).enable();
    const sizes = [enabled.size];
    a.disable();
    sizes.push(enabled.size, enabled.has(b));
    console.log(JSON.stringify(sizes));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), [2, 1, true]);
});
