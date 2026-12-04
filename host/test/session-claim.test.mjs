import assert from 'node:assert/strict';
import test from 'node:test';
import * as pi from '@earendil-works/pi-coding-agent';
import { installClaims, SessionClaims } from '../session-claim.mjs';

test('a Pi without the hooked methods is left as it is and runs unchecked', t => {
  class InteractiveMode {
    init() {}
  }
  const init = InteractiveMode.prototype.init;
  const errors = [];
  t.mock.method(console, 'error', message => errors.push(message));
  const checked = installClaims({ ...pi, InteractiveMode }, () => undefined);
  assert.equal(checked, false);
  assert.equal(InteractiveMode.prototype.init, init);
  assert.match(errors.join('\n'), /no rebindCurrentSession; sessions are not checked for a second writer/);
});

test('with nobody reading claims a session is not held up, and says so once', async () => {
  const notices = [];
  const sent = [];
  const claims = new SessionClaims(
    claim => sent.push(claim),
    { notice: text => notices.push(text) },
    () => false,
  );
  assert.equal(await claims.claim('/tmp/a.jsonl', true), null);
  assert.equal(await claims.claim('/tmp/b.jsonl', false), null);
  assert.deepEqual(sent, []);
  assert.deepEqual(notices, ["light can't check whether this session is open elsewhere"]);
});
