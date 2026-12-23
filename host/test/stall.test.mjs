import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { verdict, watchStalls } from '../stall-watch.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

// This machine (and CI) stalls on its own too: assertions look for the fixture's stall, never for a count.
const busy = ms => {
  const end = Date.now() + ms;
  while (Date.now() < end);
};
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));

test('stall-watch: a busy loop is measured and sampled inside its own async context', async () => {
  const als = new AsyncLocalStorage();
  const stalls = [];
  const errors = [];
  const watch = watchStalls({
    sample: frames => ({ store: als.getStore(), file: frames[0]?.file }),
    onStall: stall => stalls.push(stall),
    onError: message => errors.push(message),
  });
  try {
    await watch.ready;
    als.run('blocker', () => busy(400));
    const blamed = stall => verdict(stall.samples, s => s.store).store === 'blocker';
    const stall = await eventually('stall reported', () => stalls.find(blamed));
    assert.ok(stall.ms >= 300, `stall of ${stall.ms} ms`);
    assert.equal(stall.frozenMs, 0, 'a busy loop was counted as frozen');
    await settle(300);
    assert.equal(stalls.filter(blamed).length, 1, 'a stall was reported more than once');
    const found = verdict(stall.samples, s => s.store);
    assert.ok(found.confirmed, JSON.stringify(stall.samples));
    assert.equal(found.file, fileURLToPath(import.meta.url));
    assert.deepEqual(errors, []);
  } finally {
    await watch.stop();
  }
});

test('stall-watch: a blocking native call answers one sample, however long it blocks', async () => {
  const als = new AsyncLocalStorage();
  const stalls = [];
  const errors = [];
  const watch = watchStalls({
    sample: () => ({ store: als.getStore() }),
    onStall: stall => stalls.push(stall),
    onError: error => errors.push(error),
  });
  try {
    await watch.ready;
    als.run('sleeper', () => spawnSync('sleep', ['0.6']));
    const stall = await eventually('stall reported', () => stalls.find(stall => stall.ms >= 400));
    assert.equal(stall.frozenMs, 0);
    assert.deepEqual(stall.samples, [{ store: 'sleeper' }]);
    assert.equal(verdict(stall.samples, s => s.store).confirmed, false);
    assert.deepEqual(errors, []);
  } finally {
    await watch.stop();
  }
});

// A process watching its own stalls, which the test can freeze (SIGSTOP) and tell to block (a line on stdin: busy
// that many ms). Its stalls arrive as {ms, cpuMs, samples (how many), frozenMs}.
async function watchedChild(t) {
  const script = `
    import { watchStalls } from ${JSON.stringify(new URL('../stall-watch.mjs', import.meta.url).href)};
    const watch = watchStalls({
      sample: () => ({ sampled: true }),
      onStall: stall => console.log(JSON.stringify({ ...stall, samples: stall.samples.length })),
      onError: error => console.error(error),
    });
    setInterval(() => {}, 1000);
    await watch.ready;
    // A UI ticker that is running when the process resumes: the first code a sample would land in.
    setInterval(() => { const end = Date.now() + 15; while (Date.now() < end); }, 20);
    process.stdin.setEncoding('utf8').on('data', line => { const end = Date.now() + Number(line); while (Date.now() < end); });
    console.log('ready');
  `;
  const child = spawn(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  const stalls = [];
  let buffer = '';
  let ready;
  const started = new Promise(resolve => {
    ready = resolve;
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (line === 'ready') ready();
      else stalls.push(JSON.parse(line));
    }
  });
  await started;
  await settle(300);
  const freeze = async ms => {
    child.kill('SIGSTOP');
    await settle(ms);
    child.kill('SIGCONT');
  };
  return { stalls, freeze, block: ms => child.stdin.write(`${ms}\n`) };
}

test('stall-watch: a frozen process (SIGSTOP) is reported as frozen time, with nothing sampled after it', {
  timeout: 30000,
}, async t => {
  const { stalls, freeze } = await watchedChild(t);
  await freeze(700);
  const stall = await eventually('freeze reported', () => stalls.find(stall => stall.ms >= 500), { ms: 10000 });
  assert.ok(stall.frozenMs >= 400, JSON.stringify(stall));
  assert.equal(stall.samples, 0, 'a sample was taken after the freeze');
});

test('stall-watch: freezes too short to stall are not taken off a later real stall', { timeout: 30000 }, async t => {
  const { stalls, freeze, block } = await watchedChild(t);
  for (let i = 0; i < 8; i++) {
    await freeze(80);
    await settle(200);
  }
  block(400);
  const stall = await eventually('block reported', () => stalls.find(stall => stall.ms >= 300 && stall.samples), {
    ms: 10000,
  });
  assert.ok(stall.frozenMs < 100, JSON.stringify(stall));
});

test('stall-watch: a stall the process was frozen in part of is split into frozen and blocked time', {
  timeout: 30000,
}, async t => {
  const { stalls, freeze, block } = await watchedChild(t);
  // Busy for 2 s of wall-clock time, 0.8 s of it stopped.
  block(2000);
  await settle(300);
  await freeze(800);
  const stall = await eventually('stall reported', () => stalls.find(stall => stall.ms >= 1800), { ms: 10000 });
  assert.ok(stall.frozenMs >= 600 && stall.ms - stall.frozenMs >= 900, JSON.stringify(stall));
  assert.ok(stall.samples >= 2, JSON.stringify(stall));
});

test('stall-watch: a stall is blamed only on what two or more of its samples agree on', () => {
  const key = s => s.session;
  assert.deepEqual(verdict([], key), {});
  assert.deepEqual(verdict([{ session: 'a' }], key), { session: 'a', confirmed: false });
  assert.deepEqual(verdict([{ session: 'a' }, { session: 'a' }, { session: 'b' }], key), {
    session: 'a',
    confirmed: true,
  });
  // Short callbacks from several sessions summed into one stall.
  assert.deepEqual(verdict([{ session: 'a' }, { session: 'b' }], key), { mixed: true });
  assert.deepEqual(verdict([{ session: 'a' }, { session: 'a' }, { session: 'b' }, { session: 'b' }], key), {
    mixed: true,
  });
});

test('stall-watch: without the inspector, stalls are still measured, unattributed, and the error is reported', () => {
  // The permission model denies the inspector unless --allow-inspector is given.
  const script = `
    import { watchStalls } from ${JSON.stringify(new URL('../stall-watch.mjs', import.meta.url).href)};
    const out = { stalls: [], errors: [] };
    const watch = watchStalls({ sample: () => ({ sampled: true }), onStall: s => out.stalls.push(s), onError: e => out.errors.push(e) });
    // The watchdog is unref'd: hold the loop open while it starts.
    const open = setInterval(() => {}, 1000);
    await watch.ready;
    clearInterval(open);
    for (let i = 0; i < 2; i++) {
      const end = Date.now() + 300;
      while (Date.now() < end);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    console.log(JSON.stringify(out));
    process.exit(0);
  `;
  const out = JSON.parse(
    execFileSync(
      process.execPath,
      ['--permission', '--allow-worker', '--allow-fs-read=*', '--no-warnings', '--input-type=module', '-e', script],
      { encoding: 'utf8' },
    ),
  );
  assert.ok(out.errors.length >= 1, JSON.stringify(out.errors));
  for (const error of out.errors) {
    assert.equal(error.kind, 'connect');
    assert.match(error.message, /allow-inspector/);
  }
  const long = out.stalls.filter(stall => stall.ms >= 250);
  assert.ok(long.length >= 2, JSON.stringify(out.stalls));
  assert.ok(
    long.every(stall => stall.samples.length === 0),
    'a stall was attributed without the inspector',
  );
});

const blockFixture = fileURLToPath(new URL('./fixtures/block.mjs', import.meta.url));
const alsoBusyFixture = fileURLToPath(new URL('./fixtures/also-busy.mjs', import.meta.url));
const WARNING = 'blocked the shared Light host';
// Screen rows wrap at a point that depends on the checkout's path, so join them before matching.
const shows = (screen, text) =>
  screen.rows
    .map(row => row.trim())
    .join(' ')
    .includes(text);

async function setup(t) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const start = async (label, extensions = [blockFixture]) => {
    const slot = sandbox.session(label);
    const args = [...slot.args, ...extensions.flatMap(extension => ['--extension', extension])];
    const tty = await host.spawn(label, { ...slot, args });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    return tty;
  };
  // The log line for a stall the block fixture's busy loop caused in this session (loading the fixture may stall
  // too, under the same cause).
  const logged = label =>
    host
      .stderr()
      .split('\n')
      .find(
        line =>
          line.includes('by extension') &&
          line.includes('block.mjs') &&
          line.includes(`in session ${label}`) &&
          line.includes('busy.cjs:'),
      );
  return { host, start, logged };
}

test('shared: an extension that blocks the loop is logged and counted in status, and nothing is shown in any session', {
  timeout: 90000,
}, async t => {
  const { start, logged } = await setup(t);
  // b loads busy.cjs first, through another extension: the stall in it is still a's extension's.
  const b = await start('b', [alsoBusyFixture]);
  const a = await start('a');
  await typeAndSubmit(a, '/block 600');
  const line = await eventually('stall logged', () => logged('a'), { ms: 20000 });
  assert.match(
    line,
    /^shared-host: event loop blocked \d+ ms \(\d+ ms cpu\) by extension \S*\/block\.mjs in session a at \S*\/busy\.cjs:\d+; 1 other session\(s\) waited$/,
  );
  const status = await a.request('status');
  assert.ok(status.blocked?.count >= 1 && status.blocked.worstMs >= 400, JSON.stringify(status.blocked));
  await settle(2000);
  assert.ok(!shows(a.screen(), WARNING), 'the offending session was warned');
  assert.ok(!shows(b.screen(), WARNING), 'a session that only waited was warned');
});

test('shared: with no other session live, a blocking extension is still logged, though a dependency it shares in its session was loaded first', {
  timeout: 90000,
}, async t => {
  const { start, logged } = await setup(t);
  // Both extensions in one session: the second finds busy.cjs already evaluated, and still owns it too.
  const a = await start('a', [alsoBusyFixture, blockFixture]);
  await typeAndSubmit(a, '/block 600');
  const line = await eventually('stall logged', () => logged('a'), { ms: 20000 });
  assert.match(line, /by extension \S*\/block\.mjs in session a at \S*\/busy\.cjs:\d+; 0 other session\(s\) waited$/);
});

test('shared: a process frozen by the system (SIGSTOP) is logged as frozen and blames no session, even past the harm limit', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost({ env: { LIGHT_TEST_HARM_LIMIT: '0.5' } });
  t.after(() => host.dispose());
  const tickerFixture = fileURLToPath(new URL('./fixtures/ticker.mjs', import.meta.url));
  const start = async label => {
    const slot = sandbox.session(label);
    const args = [...slot.args, '--extension', tickerFixture];
    const tty = await host.spawn(label, { ...slot, args });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    return tty;
  };
  const b = await start('b');
  const a = await start('a');
  await settle(1000);
  // A loaded machine can stall Pi's own code in a session before the freeze (a real stall, recorded but counting
  // towards no move): the freeze must add nothing to what was recorded.
  const before = (await a.request('status')).blocked;
  host.signal('SIGSTOP');
  await settle(800);
  host.signal('SIGCONT');
  const line = await eventually(
    'freeze logged',
    () =>
      host
        .stderr()
        .split('\n')
        .find(line => line.includes('host process frozen')),
    { ms: 15000 },
  );
  assert.match(
    line,
    /^shared-host: host process frozen \d+ ms \(system sleep, SIGSTOP or App Nap\); no session blamed$/,
  );
  await settle(1500);
  const status = await a.request('status');
  assert.deepEqual(status.blocked, before, JSON.stringify(status.blocked));
  assert.ok(!host.stderr().includes('moved this session'), host.stderr());
  assert.equal((await b.request('status')).ok, true);
  assert.ok(host.alive());
});

test('shared: a dependency an extension loads through createRequire is blamed on the extension, not on its package', {
  timeout: 60000,
}, async t => {
  // An extension installed under node_modules, with its own nested dependency, as an npm extension's better-sqlite3
  // is: the dependency's package name must not become the culprit the move message names.
  const dir = mkdtempSync(join(tmpdir(), 'light-nested-ext-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ext = join(dir, 'node_modules', 'noisy-ext');
  mkdirSync(join(ext, 'node_modules', 'dep', 'lib'), { recursive: true });
  writeFileSync(join(ext, 'package.json'), JSON.stringify({ name: 'noisy-ext', version: '1.0.0', main: 'index.mjs' }));
  writeFileSync(
    join(ext, 'node_modules', 'dep', 'package.json'),
    JSON.stringify({ name: 'dep', version: '1.0.0', main: 'lib/main.js' }),
  );
  writeFileSync(
    join(ext, 'node_modules', 'dep', 'lib', 'main.js'),
    'exports.busy = ms => { const end = Date.now() + ms; while (Date.now() < end); };\n',
  );
  writeFileSync(
    join(ext, 'index.mjs'),
    `import { createRequire } from 'node:module';
const { busy } = createRequire(import.meta.url)('dep');
export default function noisy(pi) {
  pi.registerCommand('spin', { description: 'Busy-loop for the given milliseconds', handler: async args => busy(Number(args.trim() || 600)) });
}
`,
  );
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const args = [...slot.args, '--extension', join(ext, 'index.mjs')];
  const tty = await host.spawn('a', { ...slot, args });
  t.after(() => tty.dispose());
  await tty.waitForScreen('a ready', screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
  await typeAndSubmit(tty, '/spin');
  const line = await eventually(
    'stall logged',
    () =>
      host
        .stderr()
        .split('\n')
        .find(line => line.includes('dep/lib/main.js')),
    { ms: 20000 },
  );
  assert.match(
    line,
    /^shared-host: event loop blocked \d+ ms \(\d+ ms cpu\) by extension noisy-ext in session a at .*dep\/lib\/main\.js:1; /,
  );
});
