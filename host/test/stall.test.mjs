import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { watchStalls } from '../stall-watch.mjs';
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
    await settle(200);
    als.run('blocker', () => busy(400));
    await eventually('stall reported', () => stalls.find(stall => stall.store === 'blocker'));
    const stall = stalls.find(s => s.store === 'blocker');
    assert.ok(stall.ms >= 300, `stall of ${stall.ms} ms`);
    assert.equal(stall.file, fileURLToPath(import.meta.url));
    assert.deepEqual(errors, []);
  } finally {
    await watch.stop();
  }
});

test('stall-watch: without the inspector, stalls are still measured, unattributed, and the error is reported once', () => {
  // The permission model denies the inspector unless --allow-inspector is given.
  const script = `
    import { watchStalls } from ${JSON.stringify(new URL('../stall-watch.mjs', import.meta.url).href)};
    const out = { stalls: [], errors: [] };
    watchStalls({ sample: () => ({ sampled: true }), onStall: s => out.stalls.push(s), onError: m => out.errors.push(m) });
    await new Promise(resolve => setTimeout(resolve, 200));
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
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0], /allow-inspector/);
  const long = out.stalls.filter(stall => stall.ms >= 250);
  assert.ok(long.length >= 2, JSON.stringify(out.stalls));
  assert.ok(
    long.every(stall => !stall.sampled),
    'a stall was attributed without the inspector',
  );
});

const blockFixture = fileURLToPath(new URL('./fixtures/block.mjs', import.meta.url));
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
  const start = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, { ...slot, args: [...slot.args, '--extension', blockFixture] });
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    await eventually(`${label} awake`, async () => (await tty.request('status')).renderer === 'awake' || undefined, {
      ms: 10000,
    });
    return tty;
  };
  // The log line for a stall the block fixture caused in this session.
  const logged = label =>
    host
      .stderr()
      .split('\n')
      .find(
        line => line.includes('by extension') && line.includes('block.mjs') && line.includes(`in session ${label}`),
      );
  return { host, start, logged };
}

test('shared: an extension that blocks the loop is logged, and warned about in its session when others froze', {
  timeout: 90000,
}, async t => {
  const { start, logged } = await setup(t);
  const [a, b] = [await start('a'), await start('b')];
  await typeAndSubmit(a, '/block 600');
  const line = await eventually('stall logged', () => logged('a'), { ms: 20000 });
  assert.match(
    line,
    /^shared-host: event loop blocked \d+ ms \(\d+ ms cpu\) by extension \S*block\.mjs in session a at \S*block\.mjs:\d+; 1 other session\(s\) waited$/,
  );
  await a.waitForScreen('warning in a', screen => shows(screen, WARNING) && shows(screen, 'block.mjs'));
  const status = await a.request('status');
  assert.ok(status.blocked?.count >= 1 && status.blocked.worstMs >= 400, JSON.stringify(status.blocked));
  await settle(500);
  assert.ok(!shows(b.screen(), WARNING), 'the warning reached a session that only waited');
});

test('shared: with no other session live, a blocking extension is logged but not warned about', {
  timeout: 90000,
}, async t => {
  const { start, logged } = await setup(t);
  const a = await start('a');
  await typeAndSubmit(a, '/block 600');
  const line = await eventually('stall logged', () => logged('a'), { ms: 20000 });
  assert.match(line, /; 0 other session\(s\) waited$/);
  await settle(500);
  assert.ok(!shows(a.screen(), WARNING), 'warned with no session frozen');
});
