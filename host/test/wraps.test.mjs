// What the owners of Pi's wrapped methods do with a Pi that has them, and one that does not (host/patches/).
import assert from 'node:assert/strict';
import test from 'node:test';
import { warnOnReload } from '../native-watch.mjs';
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
