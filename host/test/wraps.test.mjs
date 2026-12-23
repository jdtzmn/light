// What the owners of Pi's wrapped methods do with a Pi that has them, and one that does not (host/patches/).
import assert from 'node:assert/strict';
import test from 'node:test';
import { warnOnReload } from '../native-watch.mjs';
import { installWraps, PATCHES } from '../patcher/index.mjs';
import { reportRelaunches } from '../relaunch.mjs';
import { disableSuspend } from '../session-shims.mjs';

test("Ctrl+Z says a Light session can't suspend, instead of suspending the host", () => {
  const statuses = [];
  class InteractiveMode {
    handleCtrlZ() {
      throw new Error('suspended');
    }
    showStatus(text) {
      statuses.push(text);
    }
  }
  disableSuspend(InteractiveMode);
  new InteractiveMode().handleCtrlZ();
  assert.deepEqual(statuses, ['Suspend to background is not supported in a Light session']);
});

test('a Pi whose Ctrl+Z Light cannot replace does not start, rather than let it suspend the host', () => {
  class InteractiveMode {}
  assert.throws(
    () => disableSuspend(InteractiveMode),
    /handleCtrlZ: noSuspend does not match; Pi changed and host\/session-shims\.mjs needs updating/,
  );
});

test('a /reload with nothing natively loaded since changed warns of nothing', async () => {
  const warnings = [];
  class InteractiveMode {
    async handleReloadCommand() {
      return 'reloaded';
    }
    showWarning(text) {
      warnings.push(text);
    }
  }
  assert.equal(warnOnReload(InteractiveMode), true);
  assert.equal(await new InteractiveMode().handleReloadCommand(), 'reloaded');
  assert.deepEqual(warnings, []);
  class Plain {}
  assert.equal(warnOnReload(Plain), false);
  assert.deepEqual(Object.getOwnPropertyNames(Plain.prototype), ['constructor']);
});

test("each interactive mode Pi starts is attached to its session's controller before init, and ready after", async () => {
  const calls = [];
  class InteractiveMode {
    async init() {
      calls.push('init');
    }
  }
  const controller = { attach: () => calls.push('attach'), ready: () => calls.push('ready') };
  assert.deepEqual(
    installWraps([PATCHES.attachController], { InteractiveMode }, { controllerOf: () => controller }),
    [],
  );
  await new InteractiveMode().init();
  assert.deepEqual(calls, ['attach', 'init', 'ready']);
});

test('a relaunch follows the session file, model and thinking level a session has now', async () => {
  const reports = [];
  class InteractiveMode {
    async rebindCurrentSession() {
      return 'rebound';
    }
  }
  class SessionManager {
    appendModelChange() {
      reports.push('model');
    }
    appendThinkingLevelChange() {
      reports.push('thinking');
    }
  }
  assert.equal(
    reportRelaunches({ InteractiveMode, SessionManager }, () => reports.push('report')),
    true,
  );
  assert.equal(await new InteractiveMode().rebindCurrentSession(), 'rebound');
  assert.deepEqual(reports, ['report']);
  // The session sets its new value around the append, so the report comes once the call has finished.
  new SessionManager().appendModelChange();
  new SessionManager().appendThinkingLevelChange();
  assert.deepEqual(reports, ['report', 'model', 'thinking']);
  await new Promise(setImmediate);
  assert.deepEqual(reports, ['report', 'model', 'thinking', 'report', 'report']);
});

test('a Pi without a way to follow model changes still follows the session file, and says what it misses', async () => {
  const reports = [];
  const logged = [];
  const error = console.error;
  console.error = message => logged.push(message);
  class InteractiveMode {
    async rebindCurrentSession() {}
  }
  class SessionManager {
    appendModelChange() {}
  }
  try {
    assert.equal(
      reportRelaunches({ InteractiveMode, SessionManager }, () => reports.push('report')),
      false,
    );
  } finally {
    console.error = error;
  }
  await new InteractiveMode().rebindCurrentSession();
  assert.deepEqual(reports, ['report']);
  assert.deepEqual(Object.getOwnPropertyNames(SessionManager.prototype), ['constructor', 'appendModelChange']);
  assert.match(
    logged.join('\n'),
    /appendThinkingLevelChange.*starts with the model and thinking level it started with/,
  );
});

test('a /resume that finishes after its shared-host session ended stops the new session file being written', async () => {
  let ended = false;
  class InteractiveMode {
    async rebindCurrentSession() {
      this.session = { sessionManager: { persist: true } };
    }
  }
  installWraps([PATCHES.noPersistAfterEnd], { InteractiveMode }, { ended: () => ended });
  const live = new InteractiveMode();
  await live.rebindCurrentSession();
  assert.equal(live.session.sessionManager.persist, true);
  ended = true;
  const late = new InteractiveMode();
  await late.rebindCurrentSession();
  assert.equal(late.session.sessionManager.persist, false);
});

test("a shared host's theme change follows every session, after Pi's init points it at its own", async () => {
  const followed = [];
  class InteractiveMode {
    async init() {
      followed.push('own');
    }
  }
  installWraps([PATCHES.themeRedrawsEverySession], { InteractiveMode }, { follow: () => followed.push('every') });
  await new InteractiveMode().init();
  assert.deepEqual(followed, ['own', 'every']);
});
