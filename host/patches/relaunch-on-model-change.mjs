import { WrapPatch } from '../patcher/wrap-patch.mjs';
import { refTextAt } from '../patcher/fingerprint.mjs';

const THINKING = 'core/session-manager.js#SessionManager.appendThinkingLevelChange';

// A /model or thinking-level change is recorded in the session; a relaunch must keep it.
export default class RelaunchOnModelChange extends WrapPatch {
  name = 'relaunchOnModelChange';
  owner = 'host/relaunch.mjs';
  why = 'A session whose host crashed is relaunched with the model and thinking level it had last';
  policy = 'degrade';
  warning = 'a session relaunched after its host crashed starts with the model and thinking level it started with';
  target = 'core/session-manager.js#SessionManager.appendModelChange';
  // The session sets its new value around the append, so the report waits for the call that appends to finish.
  dependsOn = {
    'core/agent-session.js#AgentSession.setModel': '43646171faa7',
    'core/agent-session.js#AgentSession.setThinkingLevel': '145d9fcf77a4',
  };

  methods() {
    return ['appendModelChange', 'appendThinkingLevelChange'];
  }

  verify(dist) {
    const result = super.verify(dist);
    if (result.error || refTextAt(THINKING, result.file) !== undefined) return result;
    return { file: result.file, error: 'SessionManager declares no appendThinkingLevelChange' };
  }

  // report() tells the host how to relaunch the calling session now.
  wrap(append, { report }) {
    return function (...args) {
      setImmediate(report);
      return append.apply(this, args);
    };
  }
}
