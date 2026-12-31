import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Once Light ends a quit that hangs, the runtime's dispose() returns, whatever it still waits on; Pi's quit then
// finishes as usual.
export default class ReleaseDispose extends WrapPatch {
  name = 'releaseDispose';
  owner = 'host/controller.mjs';
  why = "Pi's quit awaits the runtime's dispose(), which waits on the extensions' session_shutdown handlers";
  policy = 'degrade';
  warning = 'a quit that hangs on an extension leaves its pane frozen';
  target = 'core/agent-session-runtime.js#AgentSessionRuntime.dispose';

  // released settles once Light ends the quit.
  wrap(dispose, { released }) {
    return function (...args) {
      return Promise.race([dispose.apply(this, args), released]);
    };
  }
}
