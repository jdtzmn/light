import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawnSync } from 'node:child_process';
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
    assert.deepEqual(stall.samples, [{ store: 'sleeper' }]);
    assert.equal(verdict(stall.samples, s => s.store).confirmed, false);
    assert.deepEqual(errors, []);
  } finally {
    await watch.stop();
  }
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
// The warning names the fixture by its full path, so it wraps at a point that depends on the checkout's path.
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

test('shared: an extension that blocks the loop is logged, and warned about in its session when others froze', {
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
  await a.waitForScreen('warning in a', screen => shows(screen, WARNING) && shows(screen, 'block.mjs'));
  const status = await a.request('status');
  assert.ok(status.blocked?.count >= 1 && status.blocked.worstMs >= 400, JSON.stringify(status.blocked));
  await settle(2000);
  assert.ok(!shows(b.screen(), WARNING), 'the warning reached a session that only waited');
});

test('shared: with no other session live, a blocking extension is logged but not warned about, though a dependency it shares in its session was loaded first', {
  timeout: 90000,
}, async t => {
  const { start, logged } = await setup(t);
  // Both extensions in one session: the second finds busy.cjs already evaluated, and still owns it too.
  const a = await start('a', [alsoBusyFixture, blockFixture]);
  await typeAndSubmit(a, '/block 600');
  const line = await eventually('stall logged', () => logged('a'), { ms: 20000 });
  assert.match(line, /by extension \S*\/block\.mjs in session a at \S*\/busy\.cjs:\d+; 0 other session\(s\) waited$/);
  await settle(2000);
  assert.ok(!shows(a.screen(), WARNING), 'warned with no session frozen');
});
