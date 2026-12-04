import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import * as pi from '@earendil-works/pi-coding-agent';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { installClaims, SessionClaims } from '../session-claim.mjs';
import { has, launch } from './helpers.mjs';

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

test("a dedicated host's Pi waits for lightd's events stream before it claims its session file", {
  timeout: 30000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('late');
  const live = launch({ ...slot, env: { ...slot.env, LIGHT_HOST_CLAIMS: '1' } });
  t.after(() => live.tty.dispose());
  await eventually('control socket', () => existsSync(live.socket) || undefined, { ms: 10000 });
  // Longer than this Pi takes from listening to its claim, as a loaded lightd may be.
  await sleep(1500);
  const events = connect(live.socket);
  t.after(() => events.destroy());
  const claims = [];
  events.on('connect', () => events.write(`${JSON.stringify({ op: 'events' })}\n`));
  createInterface({ input: events }).on('line', line => {
    const { claim } = JSON.parse(line);
    if (claim) claims.push(claim);
  });
  await eventually('claim', () => claims.length || undefined, { ms: 10000 });
  const verdict = connect(live.socket);
  t.after(() => verdict.destroy());
  verdict.on('connect', () => verdict.write(`${JSON.stringify({ op: 'claimed', serial: claims[0].serial })}\n`));
  const screen = await live.tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
  assert.equal(claims[0].attach, true);
  assert.ok(!has(screen, "can't check"));
});
