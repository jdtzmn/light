import assert from 'node:assert/strict';
import test from 'node:test';
import { HostController } from '../controller.mjs';
import { Collector, IdleCollector } from '../idle-collect.mjs';

const settle = ms => new Promise(resolve => setTimeout(resolve, ms));

// A controller whose view work is stubbed: nap() and wake() only decide when memory is collected here.
function controller(collector) {
  const calm = { stop() {}, invalidate() {} };
  const host = new HostController();
  host.collector = collector;
  host.mode = {
    ui: calm,
    renderer: { resetRenderState() {} },
    chatContainer: { clear() {}, addChild() {} },
    pendingTools: new Map(),
    programStatus: { currentStatus: () => undefined },
  };
  for (const name of ['muteOutput', 'discardInput', 'hideWidgets', 'releaseView', 'flushOutput'])
    host[name] = () => {};
  for (const name of ['restoreInput', 'restoreOutput', 'showWidgets', 'startTerminal', 'showNotices', 'redraw'])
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
