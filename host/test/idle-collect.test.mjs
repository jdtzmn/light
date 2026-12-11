import assert from 'node:assert/strict';
import test from 'node:test';
import { HostController } from '../controller.mjs';
import { als } from '../isolate/context.mjs';
import { drain, install } from '../isolate/ledger.mjs';
import { Collector, IdleCollector } from '../idle-collect.mjs';

const settle = ms => new Promise(resolve => setTimeout(resolve, ms));

// A controller whose view work is stubbed: nap() and wake() only decide when memory is collected here.
function controller(collector) {
  const calm = { renderNow() {}, stop() {}, invalidate() {} };
  const host = new HostController();
  host.collector = collector;
  host.mode = {
    ui: calm,
    renderer: { resetRenderState() {} },
    chatContainer: { clear() {}, addChild() {} },
    pendingTools: new Map(),
    programStatus: { currentStatus: () => undefined },
    setExtensionStatus() {},
  };
  for (const name of ['stopKeepingScreen', 'watchResize', 'muteOutput', 'discardInput', 'hideWidgets', 'releaseView'])
    host[name] = () => {};
  host.flushOutput = () => {};
  for (const name of [
    'unwatchResize',
    'restoreInput',
    'restoreOutput',
    'showWidgets',
    'startTerminal',
    'showNotices',
    'redraw',
  ])
    host[name] = () => {};
  host.mode.isShuttingDown = false;
  host.mode.renderSessionEntries = () => {};
  host.mode.sessionManager = { buildContextEntries: () => [] };
  host.mode.updatePendingMessagesDisplay = () => {};
  host.renderer = 'awake';
  return host;
}

test('a dedicated host collects right after a nap', async () => {
  let collected = 0;
  const host = controller(new Collector({ collect: () => collected++ }));
  await host.nap();
  await settle(20);
  assert.equal(collected, 1);
});

test('a shared host waits for an idle shard before collecting after a nap', async () => {
  let collected = 0;
  const shard = new IdleCollector({ collect: () => collected++, idleMs: 100 });
  const host = controller(shard);
  await host.nap();
  await settle(50);
  assert.equal(collected, 0, 'collected within the idle window');
  // Typing keeps the shard busy: the check moves out to idleMs after the latest input.
  shard.touch();
  await settle(70);
  assert.equal(collected, 0, 'collected while the shard was still busy');
  await settle(150);
  assert.equal(collected, 1);
  await settle(250);
  assert.equal(collected, 1, 'one nap, one collection');
});

test('a wake within the idle window cancels the collection', async () => {
  let collected = 0;
  const shard = new IdleCollector({ collect: () => collected++, idleMs: 100 });
  const host = controller(shard);
  await host.nap();
  host.wake();
  await settle(300);
  assert.equal(collected, 0);
});

test('one collection covers every session napped before it, and a wake spares only its own', async () => {
  let collected = 0;
  const shard = new IdleCollector({ collect: () => collected++, idleMs: 60 });
  const [a, b, c] = [controller(shard), controller(shard), controller(shard)];
  await Promise.all([a.nap(), b.nap(), c.nap()]);
  a.wake();
  await settle(250);
  assert.equal(collected, 1);
  b.wake();
  c.wake();
  await a.nap();
  await settle(250);
  assert.equal(collected, 2);
});

test('requests do not pile up: a closed session withdraws its own, and a busy shard holds one per napped session', async () => {
  let collected = 0;
  const shard = new IdleCollector({ collect: () => collected++, idleMs: 40 });
  const hosts = [controller(shard), controller(shard)];
  for (const host of hosts) await host.nap();
  assert.equal(shard.owners.size, 2);
  // A nap of a napped session asks for nothing more.
  for (const host of hosts) await host.nap();
  assert.equal(shard.owners.size, 2);
  // A session that closes while napped.
  hosts[0].cancelCollection();
  assert.equal(shard.owners.size, 1);
  hosts[0].cancelCollection();
  assert.equal(shard.owners.size, 1);
  // A shard that is never idle never collects, and keeps nothing but the one request.
  const busy = setInterval(() => shard.touch(), 10);
  await settle(250);
  clearInterval(busy);
  assert.equal(collected, 0);
  assert.equal(shard.owners.size, 1);
  await settle(150);
  assert.equal(collected, 1);
  assert.equal(shard.owners.size, 0);
});

test("a session that closes after asking for a collection does not take the shard's timer with it", async () => {
  // The ledger wraps the timers after idle-collect is imported, as on the shard.
  install();
  let collected = 0;
  const shard = new IdleCollector({ collect: () => collected++, idleMs: 40 });
  const [a, b] = [controller(shard), controller(shard)];
  await als.run({ session: 'a' }, () => a.nap());
  // Session a closes: the ledger clears every timer it owns, a's cancelled request included.
  a.cancelCollection();
  drain('a');
  await als.run({ session: 'b' }, () => b.nap());
  await settle(200);
  assert.equal(collected, 1, 'the shard never collected after the session that armed its timer closed');
});

test("a turn streaming on the shard holds a nap's collection until it ends", async () => {
  let collected = 0;
  let streaming = true;
  const shard = new IdleCollector({ collect: () => collected++, idleMs: 40, busy: () => streaming });
  const host = controller(shard);
  await host.nap();
  await settle(250);
  assert.equal(collected, 0, 'collected while a neighbour was mid-reply');
  assert.equal(shard.owners.size, 1, 'the request waits, uncapped');
  streaming = false;
  await settle(120);
  assert.equal(collected, 1);
});
