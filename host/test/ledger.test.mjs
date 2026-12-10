import assert from 'node:assert/strict';
import test from 'node:test';
import { als } from '../isolate/context.mjs';
import { drain, install } from '../isolate/ledger.mjs';

// The test's own waits, started before the ledger wraps the timers: a closed session's would be cleared.
const { setTimeout: wait, clearInterval: stop } = globalThis;
const settle = ms => new Promise(resolve => wait(resolve, ms));

test('a closed session cannot start more timers: they are cleared as they start, and nothing records them', async () => {
  install();
  let fired = 0;
  // Pi's shutdown after a lost terminal runs on after the session closed (drain), starting timers as it goes.
  await als.run({ session: 'closing' }, async () => {
    setTimeout(() => fired++, 20);
    assert.equal(drain('closing').total, 1, 'the timer started before the close is the close\u2019s to clear');
    const late = setTimeout(() => fired++, 20);
    const interval = setInterval(() => fired++, 5);
    try {
      await settle(80);
      assert.equal(fired, 0, 'timers a closed session started after its close never ran');
      assert.equal(late._destroyed, true);
      assert.equal(interval._destroyed, true);
    } finally {
      stop(interval);
    }
  });
  // Nothing is recorded for it, so a second drain has nothing to clear.
  assert.equal(drain('closing').total, 0);
  // Other sessions are unaffected.
  await als.run({ session: 'open' }, async () => {
    setTimeout(() => fired++, 10);
    await settle(60);
  });
  assert.equal(fired, 1);
  drain('open');
});
