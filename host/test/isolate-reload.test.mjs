// /reload under per-session extension isolation must do what stock Pi does: re-evaluate the extensions Pi
// transforms (.ts) and keep the ones Node caches (.mjs), keep the old generation's timers and exit listeners
// (stock never stops them; the shared host releases them when the session ends), and leave other sessions alone.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, terminal, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

const stockCli = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
  .pathname;
const extensions = ['native.mjs', 'typed.ts'].flatMap(name => [
  '--extension',
  new URL(`./fixtures/isolate/reload/${name}`, import.meta.url).pathname,
]);
const names = ['native', 'typed'];

const ready = tty =>
  tty.waitForScreen(`${tty.id ?? 'stock'} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });

async function states(tty, control) {
  const result = {};
  for (const name of names) {
    const file = join(control, `${name}-state.json`);
    rmSync(file, { force: true });
    await typeAndSubmit(tty, `/${name}-state`);
    result[name] = await eventually(`${name} state`, () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')));
  }
  return result;
}

const ticks = control =>
  Object.fromEntries(
    readdirSync(control)
      .filter(file => file.startsWith('ticks-'))
      .map(file => [file, statSync(join(control, file)).size]),
  );

// The tick files that grow over a few intervals: the generations whose timers still run.
async function ticking(control) {
  const before = ticks(control);
  await new Promise(resolve => setTimeout(resolve, 500));
  const after = ticks(control);
  return Object.keys(after)
    .filter(file => after[file] > (before[file] ?? 0))
    .sort();
}

const exits = control =>
  existsSync(join(control, 'exits')) ? readFileSync(join(control, 'exits'), 'utf8').trim().split('\n').sort() : [];

// One session through /reload and /quit, as observed through the fixtures.
async function reloadAndQuit(tty, control) {
  const before = await states(tty, control);
  await typeAndSubmit(tty, '/reload');
  await eventually(
    'second generation',
    () => names.every(name => existsSync(join(control, `ticks-${name}-2`))) || undefined,
    { ms: 15000 },
  );
  await tty.waitForScreen('reloaded', screen => !has(screen, 'Reloading keybindings'), { ms: 15000 });
  const after = await states(tty, control);
  const running = await ticking(control);
  await typeAndSubmit(tty, '/quit');
  await tty.waitForExit({ ms: 15000 });
  await eventually('exit listeners', () => exits(control).length >= 4 || undefined);
  return { before, after, running, exits: exits(control) };
}

const stock = {
  before: {
    native: { calls: 1, loads: 1, generation: 1, helper: 1 },
    typed: { calls: 1, loads: 1, generation: 1, helper: 1 },
  },
  // The native module kept its counters; the transformed one started over; the shared helper was never re-run.
  after: {
    native: { calls: 2, loads: 2, generation: 2, helper: 1 },
    typed: { calls: 1, loads: 1, generation: 2, helper: 1 },
  },
  running: ['ticks-native-1', 'ticks-native-2', 'ticks-typed-1', 'ticks-typed-2'],
  exits: ['native-1', 'native-2', 'typed-1', 'typed-2'],
};

test('isolate reload: stock Pi re-evaluates transformed extensions on /reload and keeps native ones', {
  timeout: 60000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('stock');
  const tty = terminal(process.execPath, [stockCli, ...slot.args, ...extensions], { cwd: slot.cwd, env: slot.env });
  t.after(() => tty.dispose());
  await ready(tty);
  assert.deepEqual(await reloadAndQuit(tty, slot.control), stock);
});

test('isolate reload: a shared-host session reloads like stock Pi, releases its generations at exit, and leaves others alone', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  t.after(() => assert.equal(host.strayStderr(), ''));
  const start = async label => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(label, { ...slot, args: [...slot.args, ...extensions] });
    t.after(() => tty.dispose());
    await ready(tty);
    return { tty, control: slot.control };
  };
  const a = await start('a'),
    b = await start('b');
  assert.deepEqual(await states(b.tty, b.control), stock.before);

  assert.deepEqual(await reloadAndQuit(a.tty, a.control), stock);
  // The ended session's timers stop with it; b's single generation is untouched by a's reload.
  assert.deepEqual(await ticking(a.control), []);
  assert.deepEqual(await ticking(b.control), ['ticks-native-1', 'ticks-typed-1']);
  assert.deepEqual(await states(b.tty, b.control), {
    native: { calls: 2, loads: 1, generation: 1, helper: 1 },
    typed: { calls: 2, loads: 1, generation: 1, helper: 1 },
  });
  assert.deepEqual(exits(b.control), []);
});
