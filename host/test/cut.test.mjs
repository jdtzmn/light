import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost, watchMoves } from './shared-helpers.mjs';

// The cut-off lightd asks for when a session will not quit (host/stall-watch.mjs, cut() in host/shared-host.mjs).
const spinFixture = fileURLToPath(new URL('./fixtures/spin.mjs', import.meta.url));
const stubSession = fileURLToPath(new URL('../../tests/fixtures/stub-shared-session.mjs', import.meta.url));

async function setup(t, env = {}, options = {}) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ env, ...options });
  t.after(() => host.dispose());
  const start = async (label, sessionEnv = {}) => {
    const slot = sandbox.session(label);
    const args = [...slot.args, '--extension', spinFixture];
    const tty = await host.spawn(label, { ...slot, env: { ...slot.env, ...sessionEnv }, args });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    return Object.assign(tty, { slot, moves: watchMoves(host.socket, label, t) });
  };
  // Until the session's stall in the spin fixture has begun, asking for no session ('-'), which ends nothing: on a
  // loaded machine a request for the session itself can find one of its own brief stalls first (its fixture timers,
  // Pi rendering) and rightly cut it off there.
  const stuck = label =>
    eventually(
      `${label} stuck`,
      async () => {
        const reply = await host.cut('-');
        return reply.busy === label && /spin\.mjs$/.test(reply.extension ?? '');
      },
      { ms: 20000 },
    );
  // The reply to a request to cut the session off, once its stall has begun.
  const cutWhenStuck = async label => {
    await stuck(label);
    return host.cut(label);
  };
  // A neighbour still answers and takes a model turn.
  const works = async (tty, marker) => {
    assert.equal((await tty.request('status')).ok, true);
    await typeAndSubmit(tty, `fixture fast ${marker}`);
    await tty.slot.waitForProviderEvent(event => event.type === 'settled', `${marker} settled`, { ms: 20000 });
  };
  return { host, start, stuck, cutWhenStuck, works };
}

// One per kind of task Node runs the stuck code in, which decides the Node frames the termination unwinds (the
// allowlist in host/shared-host.mjs): processTicksAndRejections for the handler, a tick and an await continuation,
// queueMicrotask's runMicrotask and runInAsyncScope, and the timers' listOnTimeout and processTimers. The command
// handler and the input handler also cover Pi's frames between its input loop and an extension (the same allowlist).
for (const how of ['sync', 'input', 'tick', 'await', 'microtask', 'timer']) {
  const what = { sync: 'a command handler', input: 'an input handler' }[how] ?? `a ${how}`;
  test(`cut-off: a session stuck in ${what} ends alone`, {
    timeout: 120000,
  }, async t => {
    const { host, start, stuck, cutWhenStuck, works } = await setup(t);
    // Nothing is stuck. Asked before any session starts: on a loaded machine a session's own code can stall the loop
    // past STALL_MS, and a request for it then cuts it off, as it should.
    assert.deepEqual(await host.cut('b'), { ok: true, idle: true });
    const b = await start('b');
    const a = await start('a');
    await typeAndSubmit(a, how === 'input' ? 'spin-input' : `/spin ${how}`);
    if (how === 'sync') {
      // Another session's stall is not b's to end.
      await stuck('a');
      const busy = await host.cut('b');
      assert.equal(busy.busy, 'a');
      assert.match(busy.extension, /spin\.mjs$/);
    }
    const started = performance.now();
    assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
    assert.deepEqual(await a.waitForExit({ ms: 10000 }), { ok: true, exitCode: 1 });
    t.diagnostic(`ended ${Math.round(performance.now() - started)} ms after the cut`);
    assert.match(host.stderr(), /cut off session a, stuck in extension \S*spin\.mjs/);
    await works(b, 'after');
    assert.ok(host.alive());
    assert.doesNotMatch(host.stderr(), /could not cut off/);
  });
}

// Node names a frame by the path its file was loaded from, the real one unless told to keep symlinks: the allowlist
// matches either (Pi's frames here; the isolation frames go through the same within() in host/shared-host.mjs).
test('cut-off: a host loaded through a symlink it keeps still cuts a session off', { timeout: 120000 }, async t => {
  const dir = mkdtempSync('/tmp/light-host-link-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'host');
  symlinkSync(fileURLToPath(new URL('..', import.meta.url)), link);
  const { start, cutWhenStuck, works } = await setup(
    t,
    {},
    { nodeArgs: ['--preserve-symlinks', '--preserve-symlinks-main'], path: join(link, 'shared-host.mjs') },
  );
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin sync');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  await works(b, 'after');
});

test('cut-off: the termination lands where the cut hook ran, so stuck code about to return never does', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t);
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin returning');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  assert.deepEqual(await a.waitForExit({ ms: 10000 }), { ok: true, exitCode: 1 });
  // Its loop would have ended as the hook returned; the termination landed first, not in what ran after it.
  await typeAndSubmit(b, '/spin report');
  await b.waitForScreen('report', screen => has(screen, 'spin-returned=false hook-calls=1'), { ms: 10000 });
  await works(b, 'after');
  assert.ok(host.alive());
  assert.doesNotMatch(host.strayStderr(), /could not cut off|TypeError|Error/);
});

test('cut-off: a termination the stuck code took is sent again, and the heartbeat confirms the second', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t);
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin swallow');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  assert.deepEqual(await a.waitForExit({ ms: 10000 }), { ok: true, exitCode: 1 });
  await typeAndSubmit(b, '/spin report');
  await b.waitForScreen('report', screen => has(screen, 'hook-calls=2'), { ms: 10000 });
  await works(b, 'after');
  assert.ok(host.alive());
});

test('cut-off: a cut hook that runs after the stall has ended, in another task, cuts nothing', {
  timeout: 120000,
}, async t => {
  const { host, start, stuck, works } = await setup(t);
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin handoff');
  await stuck('a');
  // The stall ends as the hook is sent, and the hook runs in a's next timer: the same session, its own droppable
  // code, and the heartbeat not yet moved. That timer is not the stall.
  assert.deepEqual(await host.cut('a'), { ok: true, idle: true });
  await a.waitForScreen('the hook refused in the timer', screen => has(screen, 'handoff=refused'), { ms: 10000 });
  assert.doesNotMatch(host.stderr(), /cut off session a/);
  await works(a, 'a-after');
  await works(b, 'b-after');
  assert.ok(host.alive());
});

test('cut-off: a session stuck in an immediate is left stuck, naming the Node frame that blocks the cut', {
  timeout: 120000,
}, async t => {
  const { host, start, stuck, works } = await setup(t);
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin immediate 15000');
  await stuck('a');
  const reply = await host.cut('a');
  assert.match(reply.stuck, /stuck under processImmediate \(node:internal\/timers:\d+\)/);
  assert.match(host.stderr(), /could not cut off session a: it is stuck under processImmediate .*; leaving it stuck/);
  // Once the loop ends by itself, both sessions carry on.
  await works(b, 'after');
  assert.equal((await a.request('status')).ok, true);
  assert.ok(host.alive());
});

test('cut-off: a session stuck under host code is left stuck, naming the host frame', {
  timeout: 120000,
}, async t => {
  const { host, start, stuck, works } = await setup(t);
  const b = await start('b');
  const a = await start('a');
  await typeAndSubmit(a, '/spin listener 15000');
  await stuck('a');
  const reply = await host.cut('a');
  assert.match(reply.stuck, /stuck under \S+ \(\S+\/host\/shared-host\.mjs:\d+\)/);
  await works(b, 'after');
  assert.equal((await a.request('status')).ok, true);
  assert.ok(host.alive());
});

test('cut-off: an async_hooks hook an extension enabled survives the cut-off, and so does the host', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t);
  // The neighbour's own hook is enabled again after each cut-off, and the next session enables one of its own.
  const b = await start('b', { LIGHT_TEST_SPIN_HOOK: '1' });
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

// lightd reopens the session it is asked to restart in another shard (src/broker.rs, relocate; tests/broker.rs).
const restarted =
  'light restarted this session: a stuck session in the same process was stopped, and this one lost work it was waiting on';

test('cut-off: a cut in a microtask that leaves a mid-turn neighbour hung restarts it, and the shard retires', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t, { LIGHT_TEST_CUT_PROGRESS_MS: '6000' });
  // Its turn_end handler never settles: mid-turn, waiting on neither a tool nor the model, with no agent event.
  const b = await start('b', { LIGHT_TEST_SPIN_HOLD_TURN: '1' });
  await typeAndSubmit(b, 'fixture fast held');
  await b.slot.waitForProviderEvent(event => event.type === 'completed', 'replied', { ms: 20000 });
  const c = await start('c');
  const a = await start('a');
  await typeAndSubmit(a, '/spin microtask');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  await eventually('restart', () => b.moves.length, { ms: 30000, diagnostic: host.stderr });
  assert.deepEqual(b.moves, [{ message: restarted, restart: true }]);
  assert.match(
    host.stderr(),
    /the cut-off emptied the microtask queue; session b made no progress in 6 s; restarting it/,
  );
  assert.match(host.stderr(), /retiring: the cut-off emptied the microtask queue; it takes no new sessions/);
  // The idle neighbour is untouched.
  assert.ok(host.alive());
  assert.deepEqual(c.moves, []);
  await works(c, 'after');
});

// A long build or test may be as quiet as a tool whose result the cut-off dropped: only logged, never ended.
test('cut-off: a neighbour that waits on a tool and stays silent past the longer bound is logged, and left running', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t, {
    LIGHT_TEST_CUT_PROGRESS_MS: '3000',
    LIGHT_TEST_CUT_WAITING_MS: '6000',
  });
  const b = await start('b');
  await typeAndSubmit(b, 'fixture quiet held');
  await b.slot.waitForProviderEvent(event => event.type === 'tool-running', 'tool running', { ms: 20000 });
  const a = await start('a');
  await typeAndSubmit(a, '/spin microtask');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  await eventually('logged', () => /WARNING: .*session b has waited on a tool, .* for 6 s/.test(host.stderr()), {
    ms: 30000,
    diagnostic: host.stderr,
  });
  assert.deepEqual(b.moves, []);
  assert.ok(host.alive());
  b.slot.release('held');
  await b.slot.waitForProviderEvent(event => event.type === 'settled', 'held settled', { ms: 20000 });
  await works(b, 'after');
});

// A turn waiting on the user (a confirm in an input handler) is not mid-turn: it may wait for as long as the user does.
// The shard retires all the same: what the cut-off dropped may have been its own.
test('cut-off: a neighbour waiting on a dialog is not judged, and the shard retires at once', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t, {
    LIGHT_TEST_CUT_PROGRESS_MS: '3000',
    LIGHT_TEST_CUT_WAITING_MS: '3000',
  });
  const b = await start('b');
  await typeAndSubmit(b, 'confirm-input');
  await b.waitForScreen('dialog', screen => has(screen, 'Go on?'));
  const a = await start('a');
  await typeAndSubmit(a, '/spin microtask');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  await eventually('judged', () => /the cut-off emptied the microtask queue; no other session/.test(host.stderr()), {
    ms: 30000,
    diagnostic: host.stderr,
  });
  assert.match(host.stderr(), /retiring: the cut-off emptied the microtask queue; it takes no new sessions/);
  // Past both bounds.
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.ok(host.alive());
  assert.doesNotMatch(host.stderr(), /session b (made|has waited)/);
  assert.deepEqual(b.moves, []);
  b.write('\r');
  await b.waitForScreen('answered', screen => has(screen, 'confirmed=true'));
  await works(b, 'after');
});

test('cut-off: a cut in a microtask keeps the shard while its mid-turn neighbours make progress', {
  timeout: 120000,
}, async t => {
  const { host, start, cutWhenStuck, works } = await setup(t, { LIGHT_TEST_CUT_PROGRESS_MS: '10000' });
  const b = await start('b');
  await typeAndSubmit(b, 'fixture park moving');
  await b.slot.waitForProviderEvent(event => event.type === 'parked', 'parked', { ms: 20000 });
  const a = await start('a');
  await typeAndSubmit(a, '/spin microtask');
  assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
  // b moves on only once the host has noted it mid-turn, right after this line: released at the reply, b could
  // finish its turn first on a loaded machine, and the host then rightly judges no neighbour at all.
  await eventually('retiring', () => /retiring: the cut-off emptied the microtask queue/.test(host.stderr()), {
    ms: 10000,
    diagnostic: host.stderr,
  });
  b.slot.release('moving');
  await b.slot.waitForProviderEvent(event => event.type === 'settled', 'moving settled', { ms: 20000 });
  // Judged PROGRESS_MS after the cut, about when b has settled: the rest is slack for a loaded machine.
  await eventually('progress logged', () => /all made progress/.test(host.stderr()), {
    ms: 30000,
    diagnostic: host.stderr,
  });
  assert.ok(host.alive());
  await works(b, 'after');
});

// Each quiet for longer than the judgement takes: a tool call (fixture quiet), and a model reply (fixture park).
for (const [kind, what, waiting] of [
  ['quiet', 'a quiet tool', 'tool-running'],
  ['park', 'a quiet model reply', 'parked'],
])
  test(`cut-off: a cut in a microtask keeps the shard while a mid-turn neighbour waits on ${what}`, {
    timeout: 120000,
  }, async t => {
    const { host, start, cutWhenStuck, works } = await setup(t, { LIGHT_TEST_CUT_PROGRESS_MS: '3000' });
    const b = await start('b');
    await typeAndSubmit(b, `fixture ${kind} held`);
    await b.slot.waitForProviderEvent(event => event.type === waiting, waiting, { ms: 20000 });
    const a = await start('a');
    await typeAndSubmit(a, '/spin microtask');
    assert.deepEqual(await cutWhenStuck('a'), { ok: true, cut: true });
    await eventually('judged', () => /all made progress or wait on a tool or the model/.test(host.stderr()), {
      ms: 10000,
    });
    assert.ok(host.alive());
    b.slot.release('held');
    await b.slot.waitForProviderEvent(event => event.type === 'settled', 'held settled', { ms: 20000 });
    await works(b, 'after');
  });

// Holding the loop in the dispatch, in a continuation of it (as Pi's controller runs its requests), and once it has
// answered but before the host has written its reply.
for (const when of ['in', 'later', 'after'])
  test(`cut-off: a stall while the host is mid-request (${when}) is left stuck, and the shard kept`, {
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
    const spun = host.call({ op: 'spin', session: 'a', ms: 12000, [when]: true });
    const reply = await eventually('stuck', async () => {
      const reply = await host.cut('a');
      return reply.idle ? undefined : reply;
    });
    assert.deepEqual(reply, { ok: true, stuck: 'the host is mid-request' });
    assert.match(host.stderr(), /could not cut off session a: the host is mid-request; leaving it stuck/);
    assert.equal((await spun).ok, true);
    assert.ok(host.alive());
  });

// The Node frames the cut-off may unwind (nodeFrames in host/shared-host.mjs) were read in Node 24.16.0's and
// 26.15.0's source, with these finally blocks; a Node that renames one, or adds a finally block to one, fails here
// until it is checked again.
test('cut-off: the Node frames a termination may unwind are as they were checked', () => {
  const finallyBlocks = {
    'node:internal/process/task_queues processTicksAndRejections': 1,
    'node:internal/process/task_queues runMicrotask': 1,
    'node:internal/process/task_queues runNextTicks': 0,
    'node:async_hooks runInAsyncScope': 1,
    'node:internal/timers listOnTimeout': 1,
    'node:internal/timers processTimers': 0,
  };
  const host = readFileSync(new URL('../shared-host.mjs', import.meta.url), 'utf8');
  const listed = host
    .match(/const nodeFrames = new Set\(\[([^\]]*)\]\)/)[1]
    .match(/'[^']*'/g)
    .map(entry => entry.slice(1, -1));
  // Unnamed, so not found by name: the microtask cut test covers it.
  const anonymous = 'node:internal/process/task_queues <anonymous>';
  assert.deepEqual(listed.filter(frame => frame !== anonymous).sort(), Object.keys(finallyBlocks).sort());
  const natives = process.binding('natives');
  for (const [frame, count] of Object.entries(finallyBlocks)) {
    const [file, name] = frame.split(' ');
    const source = natives[file.slice('node:'.length)];
    const start = source?.search(new RegExp(`\\bfunction ${name}\\(|^\\s*${name}\\([^)]*\\)\\s*\\{`, 'm')) ?? -1;
    assert.ok(start >= 0, `${frame} is gone from Node ${process.version}: check the cut-off's allowlist again`);
    let at = source.indexOf('{', start);
    for (let depth = 0; ; at++) {
      if (source[at] === '{') depth++;
      else if (source[at] === '}' && --depth === 0) break;
    }
    const found = source.slice(start, at).match(/\bfinally\b/g)?.length ?? 0;
    assert.equal(found, count, `${frame} has ${found} finally blocks in Node ${process.version}: check it again`);
  }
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
