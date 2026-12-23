import { WrapPatch } from '../patcher/wrap-patch.mjs';

// A /resume or /fork that finishes once a shared-host session has ended installs a session manager its end never saw;
// it writes nothing.
export default class NoPersistAfterEnd extends WrapPatch {
  name = 'noPersistAfterEnd';
  owner = 'host/shared-session.mjs';
  why = 'An ended session in a shared host writes nothing more to its session file, which another session may now have';
  policy = 'degrade';
  warning = 'a /resume or /fork that finishes after its session ended may still write to the session file';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.rebindCurrentSession';
  // Turning persist off stops what _persist writes.
  dependsOn = { 'core/session-manager.js#SessionManager._persist': '1da25650c1b4' };

  // ended() is whether the calling session has ended.
  wrap(rebind, { ended }) {
    return async function (...args) {
      const result = await rebind.apply(this, args);
      const manager = this.session?.sessionManager;
      if (ended() && manager) manager.persist = false;
      return result;
    };
  }
}
