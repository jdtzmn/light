import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

const fixtures = ['crash.mjs', 'where.mjs', 'relative/index.mjs'].flatMap(name => [
  '--extension',
  new URL(`./fixtures/${name}`, import.meta.url).pathname,
]);

// One shared host and a sandbox whose sessions also load the crash, where and relative fixture extensions.
async function setup(t) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  // Anything a session leaks to the host (stray errors, listener warnings) shows up on its real stderr.
  t.after(() => assert.equal(host.strayStderr(), ''));
  const start = async (label, options) => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, { ...slot, args: [...slot.args, ...fixtures] }, options);
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    return Object.assign(tty, { slot });
  };
  return { sandbox, host, start };
}

const sessionsOf = async host => (await host.call({ op: 'list' })).sessions.map(({ session }) => session).sort();

test('shared: two sessions keep their own input and answers, and /quit ends only its own', {
  timeout: 60000,
}, async t => {
  const { host, start } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  a.write('only-in-a');
  await a.waitForScreen('typed in a', screen => has(screen, 'only-in-a'));
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.ok(!has(b.screen(), 'only-in-a'), 'input leaked into b');
  a.write('\x15');
  await typeAndSubmit(a, 'fixture fast A1');
  await typeAndSubmit(b, 'fixture fast B1');
  await a.waitForScreen('a answers', screen => has(screen, 'A1-complete'));
  await b.waitForScreen('b answers', screen => has(screen, 'B1-complete'));
  assert.ok(!has(b.screen(), 'A1-complete') && !has(a.screen(), 'B1-complete'), 'answers crossed sessions');

  await typeAndSubmit(a, '/quit');
  assert.deepEqual(await a.waitForExit({ ms: 15000 }), { ok: true, exitCode: 0 });
  assert.ok(host.alive());
  assert.deepEqual(await sessionsOf(host), ['b']);
  await typeAndSubmit(b, 'fixture fast B2');
  await b.waitForScreen('b still answers', screen => has(screen, 'B2-complete'));
});

test('shared: resizing one session leaves the other at its size', { timeout: 60000 }, async t => {
  const { start } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  await a.resize(60, 20);
  await a.request('redraw');
  // Pi draws the editor's borders across the full width it believes it has.
  const border = width => screen => screen.rows.some(row => row === '─'.repeat(width));
  await a.waitForScreen('a drawn 60 wide', border(60));
  await typeAndSubmit(b, `fixture fast ${'W'.repeat(64)}`);
  // b still renders at 100 columns: its 73-character answer stays on one row.
  await b.waitForScreen('b answers unwrapped', screen => has(screen, `${'W'.repeat(64)}-complete`));
  assert.ok(border(100)(b.screen()), 'b is no longer 100 wide');
});

for (const [command, expected] of [
  ['/crash exit', 7],
  ['/crash throw', 1],
]) {
  test(`shared: ${command} ends only that session with code ${expected}`, { timeout: 60000 }, async t => {
    const { host, start } = await setup(t);
    const [victim, neighbour] = [await start('victim'), await start('neighbour')];
    await typeAndSubmit(victim, command);
    const exit = await victim.waitForExit({ ms: 15000 });
    assert.equal(exit.exitCode, expected);
    // A throw reaches Pi's crash handler, which says why the session ended.
    if (command === '/crash throw') assert.match(exit.reason, /^uncaught error: .*fixture crash/);
    else assert.equal(exit.reason, undefined);
    assert.ok(host.alive(), 'host died');
    assert.equal((await neighbour.request('status')).renderer, 'awake');
    await typeAndSubmit(neighbour, 'fixture fast N1');
    await neighbour.waitForScreen('neighbour answers', screen => has(screen, 'N1-complete'));
  });
}

test('shared: Ctrl+C twice quits that session through Pi, not the host', { timeout: 60000 }, async t => {
  const { host, start } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  a.write('\x03');
  a.write('\x03');
  assert.equal((await a.waitForExit({ ms: 15000 })).exitCode, 0);
  assert.ok(
    a.slot.events().some(event => event.type === 'shutdown'),
    'a saw no session_shutdown',
  );
  assert.ok(host.alive());
  assert.ok(!b.slot.events().some(event => event.type === 'shutdown'), 'b was shut down too');
  assert.equal((await b.request('status')).renderer, 'awake');
});

test('shared: nap, wake, status and redraw act on one session', { timeout: 60000 }, async t => {
  const { start } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  await typeAndSubmit(a, 'fixture park P');
  await a.waitForScreen('first chunk', screen => has(screen, 'P-chunk1'));
  const refused = await a.request('nap');
  assert.deepEqual([refused.ok, refused.renderer], [false, 'awake']);
  assert.match(refused.reason, /agent is working/);
  a.slot.release('P');
  await a.waitForScreen('completed answer', screen => has(screen, 'P-complete'));
  await eventually('idle', async () => (await a.request('status')).activity === 'idle' || undefined);
  const napped = await a.request('nap');
  assert.deepEqual([napped.ok, napped.renderer, napped.activity], [true, 'napped', 'idle']);
  assert.deepEqual([(await b.request('status')).renderer, (await b.request('status')).activity], ['awake', 'idle']);

  const before = a.output();
  await typeAndSubmit(b, 'fixture fast B1');
  await b.waitForScreen('b answers while a naps', screen => has(screen, 'B1-complete'));
  assert.equal(a.output(), before, 'napped session wrote to its terminal');

  const awake = await a.request('wake');
  assert.deepEqual([awake.ok, awake.renderer, awake.activity], [true, 'awake', 'idle']);
  await a.waitForScreen('completed answer', screen => has(screen, 'P-complete'));
  a.clearLocal();
  assert.equal((await a.request('redraw')).renderer, 'awake');
  await a.waitForScreen('redrawn', screen => has(screen, 'P-complete'));
});

test("shared: an extension sees its own session's cwd, in process.cwd() and in children, and its own module state", {
  timeout: 60000,
}, async t => {
  const { start } = await setup(t);
  for (const tty of [await start('a'), await start('b')]) {
    await typeAndSubmit(tty, '/where');
    const file = join(tty.slot.control, 'where.json');
    await eventually(`${tty.id} where`, () => existsSync(file) || undefined);
    const cwd = realpathSync(tty.slot.cwd);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      cwd: tty.slot.cwd,
      pwdSync: cwd,
      pwd: cwd,
      control: tty.slot.control,
      calls: 1,
    });
  }
});

test("shared: relative fs paths and process.chdir follow the extension's own session", { timeout: 60000 }, async t => {
  const { host, start } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  // a chdirs into its sub before b runs: b must still write into, and report, its own directory.
  for (const tty of [a, b]) {
    await typeAndSubmit(tty, '/relative');
    const file = join(tty.slot.control, 'relative.json');
    await eventually(`${tty.id} relative`, () => existsSync(file) || undefined);
    const cwd = realpathSync(tty.slot.cwd);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      reads: { sync: 'named-import', callback: 'callback', promises: 'fs-promises', stream: 'stream' },
      tempIsDirectory: true,
      directories: ['sub', 'temp-'],
      opened: [
        'builtin-module.txt',
        'callback.txt',
        'default-import.txt',
        'dependency.txt',
        'fs-promises.txt',
        'named-import.txt',
        'promises-property.txt',
        'require.txt',
        'stream.txt',
        'sub',
        'temp-',
      ],
      cwd: join(cwd, 'sub'),
      resolved: join(cwd, 'sub', 'x'),
      pwd: join(cwd, 'sub'),
    });
    for (const name of [
      'default-import',
      'named-import',
      'callback',
      'promises-property',
      'fs-promises',
      'require',
      'builtin-module',
      'dependency',
    ])
      assert.equal(readFileSync(join(cwd, `${name}.txt`), 'utf8'), name);
    assert.equal(readFileSync(join(cwd, 'sub', 'after-chdir.txt'), 'utf8'), 'after-chdir');
  }
  // The control socket and the watchdog's cut-off socket.
  assert.deepEqual(readdirSync(host.cwd).sort(), ['host.sock', 'host.sock.cut']);
});

test('shared: wait reports a relaunch argv that resumes the session file', { timeout: 60000 }, async t => {
  const { host, start } = await setup(t);
  const tty = await start('relaunch');
  const socket = connect(host.socket);
  t.after(() => socket.destroy());
  socket.write(`${JSON.stringify({ op: 'wait', session: 'relaunch' })}\n`);
  const [line] = await once(createInterface({ input: socket }), 'line');
  const reply = JSON.parse(line);
  assert.equal(reply.relaunch.session, tty.slot.historyPath);
  assert.deepEqual(reply.relaunch.args.slice(-8), [
    '--provider',
    'light-fixture',
    '--model',
    'synthetic-v1',
    '--thinking',
    'off',
    '--session',
    tty.slot.historyPath,
  ]);
});

test("shared: kill ends one session without Pi's shutdown", { timeout: 60000 }, async t => {
  const { host, start } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  assert.deepEqual(await host.call({ op: 'kill', session: 'a' }), { ok: true });
  assert.equal((await a.waitForExit({ ms: 5000 })).exitCode, 1);
  assert.ok(!a.slot.events().some(event => event.type === 'shutdown'));
  assert.deepEqual(await sessionsOf(host), ['b']);
  assert.deepEqual(await host.call({ op: 'status', session: 'a' }), {
    ok: false,
    gone: true,
    renderer: 'exited',
    activity: 'idle',
    reason: 'unknown session',
  });
  await typeAndSubmit(b, 'fixture fast B1');
  await b.waitForScreen('b answers', screen => has(screen, 'B1-complete'));
});

test('shared: SIGTERM shuts every session down through Pi, then the host exits', { timeout: 60000 }, async t => {
  const { host, start } = await setup(t);
  const sessions = [await start('term-a'), await start('term-b')];
  host.signal('SIGTERM');
  assert.deepEqual(await host.exited, { code: 0, signal: null });
  for (const tty of sessions) {
    assert.ok(
      tty.slot.events().some(event => event.type === 'shutdown'),
      `${tty.slot.cwd} saw no session_shutdown`,
    );
  }
});
