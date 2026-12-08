// The async_hooks hooks enabled in this process. A cut-off (stall-watch.mjs) leaves Node's async id stack
// unbalanced, which it tolerates under --no-force-async-hooks-checks only while no hook is enabled, so the shared
// host disables these around one. Install before anything else loads: a hook made from a createHook taken earlier
// is not tracked.
import asyncHooks from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';

export function trackAsyncHooks() {
  const enabled = new Set();
  const createHook = asyncHooks.createHook;
  asyncHooks.createHook = function (...args) {
    const hook = createHook.apply(this, args);
    const { enable, disable } = hook;
    hook.enable = function () {
      enabled.add(hook);
      return enable.call(this);
    };
    hook.disable = function () {
      enabled.delete(hook);
      return disable.call(this);
    };
    return hook;
  };
  syncBuiltinESMExports();
  return enabled;
}
