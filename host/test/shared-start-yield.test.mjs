import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox } from '../../tests/harness/sandbox.mjs';
import { has } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';

// Extensions that each take 12 ms to load (fixtures/slow-load).
const loads = ['a', 'b', 'c', 'd'];
const extensionArgs = names =>
  names.flatMap(name => ['--extension', new URL(`./fixtures/slow-load/${name}.mjs`, import.meta.url).pathname]);

async function setup(t, names = loads) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  t.after(() => assert.equal(host.strayStderr(), ''));
  const slot = sandbox.session('slow');
  // [name, event-loop turns the shard's 1 ms timer had taken by then], in the order the extensions loaded.
  const log = () => {
    try {
      return readFileSync(join(slot.control, 'slow-load.log'), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const [name, ticks] = line.split(' ');
          return [name, Number(ticks)];
        });
    } catch {
      return [];
    }
  };
  const tty = await host.spawn('slow', { ...slot, args: [...slot.args, ...extensionArgs(names)] });
  t.after(() => tty.dispose());
  return { tty, log };
}

test("shared: the shard takes a turn between a starting session's extension loads, and they load in order", {
  timeout: 60000,
}, async t => {
  const { tty, log } = await setup(t);
  await tty.waitForScreen('session ready', screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
  assert.deepEqual(
    log().map(([name]) => name),
    loads,
  );
  // Each load takes longer than the slice, so the timer ticked between every pair: the loads did not run back to back.
  const ticks = log().map(([, count]) => count);
  for (let i = 1; i < ticks.length; i++) assert.ok(ticks[i] > ticks[i - 1], `no turn before load ${i}: ${ticks}`);
});

test('shared: a failing extension load is reported and ends the start as before, the rest still loading', {
  timeout: 60000,
}, async t => {
  const { tty, log } = await setup(t, ['a', 'broken', 'c']);
  assert.equal((await tty.waitForExit({ ms: 20000 })).exitCode, 1);
  assert.match(tty.screen().rows.join(''), /Failed to load extension .*broken\.mjs.*slow-load broken on purpose/);
  assert.deepEqual(
    log().map(([name]) => name),
    ['a', 'broken', 'c'],
  );
});

test('shared: nothing is dispatched to a session before its extensions have loaded', { timeout: 60000 }, async t => {
  const { tty, log } = await setup(t);
  const replies = [];
  // As fast as the shard answers: between loads, now that it takes turns, and after.
  for (const end = performance.now() + 30000; performance.now() < end; ) {
    const reply = await tty.request('wake');
    replies.push({ ...reply, loaded: log().length });
    if (reply.ok) break;
  }
  const refused = replies.filter(reply => !reply.ok);
  for (const reply of refused) assert.equal(reply.renderer, 'starting');
  assert.equal(replies.at(-1).renderer, 'awake', 'the session never started');
  assert.equal(replies.at(-1).loaded, loads.length, 'a dispatch took effect before the last extension loaded');
  // The shard answered while extensions were still loading (what the yield is for), and the answer was a refusal.
  assert.ok(
    refused.some(reply => reply.loaded > 0 && reply.loaded < loads.length),
    `the shard answered only before the first or after the last load: ${JSON.stringify(replies.map(r => r.loaded))}`,
  );
});
