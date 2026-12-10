// The async_hooks hooks enabled in this process. A cut-off (stall-watch.mjs) leaves Node's async id stack
// unbalanced, which it tolerates under --no-force-async-hooks-checks only while no hook is enabled, so the shared
// host disables these around one, and keeps those of the session it cut off disabled. Install before anything else
// loads: a hook made from a createHook taken earlier is not tracked.
import asyncHooks from 'node:async_hooks';
import { syncBuiltinESMExports } from 'node:module';

// Each enabled hook maps to owner() as it was enabled.
export function trackAsyncHooks(owner = () => undefined) {
  const enabled = new Map();
  const createHook = asyncHooks.createHook;
  asyncHooks.createHook = function (...args) {
    const hook = createHook.apply(this, args);
    const { enable, disable } = hook;
    hook.enable = function () {
      enabled.set(hook, owner());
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
