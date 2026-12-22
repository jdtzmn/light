import { WrapPatch } from '../patcher/wrap-patch.mjs';

// A switch (/resume) onto a session file open in another session is refused.
export default class ClaimOnSwitch extends WrapPatch {
  name = 'claimOnSwitch';
  owner = 'host/session-claim.mjs';
  why = 'A session file resumed while another session has it open would get a second writer';
  policy = 'degrade';
  warning = 'sessions are not checked for a second writer';
  target = 'core/agent-session-runtime.js#AgentSessionRuntime.switchSession';
  // A refusal returns what Pi's switch returns when cancelled.
  dependsOn = { 'core/agent-session-runtime.js#AgentSessionRuntime.switchSession': '9d354c5ce7f8' };

  wrap(switchSession, { claimsOf }) {
    return async function (sessionPath, ...rest) {
      const claims = claimsOf();
      const run = () => switchSession.call(this, sessionPath, ...rest);
      if (!claims) return run();
      return claims.switching(sessionPath, run, () => this.session.sessionManager.getSessionFile());
    };
  }
}
