// The parts of a bounded quit (#177) the end-to-end tests in quit-hang.test.mjs cannot see: what the event tracker
// leaves of Pi's emits, and what ending a quit finishes of Pi's dispose before letting Pi exit.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { HostController } from '../controller.mjs';
import { describeQuitHang, trackExtensionEvents, trackingEvents } from '../quit-watch.mjs';

test('quit-watch: a tracked emit still rejects to its caller, and stops counting once settled', async () => {
  let fail;
  class Runner {
    extensions = [{ path: '/x/ext.mjs', handlers: new Map([['agent_end', [() => {}]]]) }];
    async emit(_event) {
      await new Promise((_, reject) => (fail = reject));
    }
  }
  assert.equal(trackExtensionEvents(Runner), true);
  const runner = new Runner();
  assert.ok(trackingEvents(runner));
  const emitted = runner.emit({ type: 'agent_end' });
  await sleep(0);
  const mode = { session: { isIdle: false, extensionRunner: runner } };
  assert.match(describeQuitHang(mode), /waiting on agent_end in \/x\/ext\.mjs$/);
  fail(new Error('handler failed'));
  await assert.rejects(emitted, /handler failed/);
  assert.doesNotMatch(describeQuitHang(mode), /waiting on/);
});

test('quit-watch: an emit Pi leaves alone still rejects unhandled, as it would without the tracker', () => {
  // In a process of its own: the test runner takes any unhandled rejection in this one as a failure.
  const script = `
    import { trackExtensionEvents } from ${JSON.stringify(new URL('../quit-watch.mjs', import.meta.url).href)};
    class Runner { async emit() { throw new Error('left alone'); } }
    trackExtensionEvents(Runner);
    void new Runner().emit({ type: 'agent_end' });
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /left alone/);
});

test('quit-watch: a Pi whose emits are not async functions is not counted as tracked', () => {
  class Runner {
    emit() {
      return Promise.resolve();
    }
  }
  assert.equal(trackExtensionEvents(Runner), false);
  assert.equal(trackingEvents(new Runner()), false);
});

const noop = () => {};

// A mode with what attach() wraps, and a dispose that never returns, as a hung extension leaves it.
function quittingMode() {
  const calls = [];
  let settle;
  const session = { isIdle: true, dispose: () => calls.push('session.dispose') };
  const runtimeHost = {
    session,
    services: {
      modelRuntime: {
        settleCredentialWrites: () => {
          calls.push('settleCredentialWrites');
          return new Promise(resolve => (settle = resolve));
        },
      },
    },
    dispose: () => new Promise(noop),
  };
  const mode = {
    session,
    runtimeHost,
    isShuttingDown: false,
    chatContainer: { children: [] },
    mountInteractiveTui: noop,
    showWarning: noop,
    showError: noop,
    showStatus: noop,
    setExtensionStatus: noop,
    setExtensionWidget: noop,
    clearExtensionWidgets: noop,
    renderInitialMessages: noop,
    handleEvent: noop,
    shutdown() {
      if (this.isShuttingDown) return;
      this.isShuttingDown = true;
      return this.runtimeHost.dispose();
    },
  };
  return { mode, calls, settle: () => settle() };
}

function controller(t) {
  const host = new HostController();
  host.warn = noop;
  host.log = noop;
  host.ended = noop;
  const write = process.stderr.write;
  process.stderr.write = () => true;
  t.after(() => {
    process.stderr.write = write;
    host.closeQuit();
    // The watch reads stdin for ^C, which leaves it flowing.
    process.stdin.pause();
  });
  return host;
}

test("quit-watch: ending a quit drops the session and lets a login finish saving before Pi's quit goes on", async t => {
  const host = controller(t);
  const { mode, calls, settle } = quittingMode();
  host.attach(mode);
  let finished = false;
  void mode.shutdown().then(() => (finished = true));
  assert.ok(host.quitWatch, 'the quit is watched');
  void host.endQuit(1, 'test');
  await sleep(20);
  assert.deepEqual(calls, ['session.dispose', 'settleCredentialWrites']);
  assert.equal(finished, false, 'Pi waits while a credential write is in progress');
  settle();
  await sleep(20);
  assert.equal(finished, true);
  assert.equal(host.exitCode, 1);
});

test("quit-watch: ending a quit also waits for the logins of runtimes a /new or /resume replaced, as Pi 1.11's dispose does", async t => {
  const host = controller(t);
  const { mode, calls, settle } = quittingMode();
  let retire;
  mode.runtimeHost.retiredCredentialWrites = new Set([new Promise(resolve => (retire = resolve))]);
  host.attach(mode);
  let finished = false;
  void mode.shutdown().then(() => (finished = true));
  void host.endQuit(1, 'test');
  await sleep(20);
  assert.deepEqual(calls, ['session.dispose', 'settleCredentialWrites']);
  settle();
  await sleep(20);
  assert.equal(finished, false, "Pi waits while a replaced runtime's credential write is in progress");
  retire();
  await sleep(20);
  assert.equal(finished, true);
});

test('quit-watch: a shutdown call while Pi already quits arms nothing', async t => {
  const host = controller(t);
  const { mode } = quittingMode();
  mode.isShuttingDown = true;
  host.attach(mode);
  mode.shutdown();
  assert.equal(host.quitWatch, undefined);
});
