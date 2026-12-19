import assert from 'node:assert/strict';
import test from 'node:test';
import { installEndReason } from '../end-reason.mjs';

test("end reason: Pi's terminal-lost and crash paths report why before exiting", () => {
  const calls = [];
  class FakeMode {
    handleTerminalLost(error) {
      calls.push(['lost', error]);
    }
    uncaughtCrash(error) {
      calls.push(['crash', error]);
    }
  }
  const reasons = [];
  installEndReason(FakeMode, reason => reasons.push(reason));
  const mode = new FakeMode();
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  mode.handleTerminalLost(epipe);
  mode.uncaughtCrash(new Error('fixture crash\n    at something'));
  assert.deepEqual(reasons, ['terminal lost (EPIPE)', 'uncaught error: Error: fixture crash']);
  assert.deepEqual(calls, [
    ['lost', epipe],
    ['crash', calls[1][1]],
  ]);
});

test('end reason: a Pi without those methods is left alone', () => {
  class Plain {}
  const reasons = [];
  installEndReason(Plain, reason => reasons.push(reason));
  assert.deepEqual(Object.getOwnPropertyNames(Plain.prototype), ['constructor']);
  assert.deepEqual(reasons, []);
});
