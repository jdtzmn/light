import { WrapPatch } from '../patcher/wrap-patch.mjs';

// /new, /fork and imports bind the session to a new file, which it claims.
export default class ClaimOnRebind extends WrapPatch {
  name = 'claimOnRebind';
  owner = 'host/session-claim.mjs';
  why = 'A session that moves to a new file still tells lightd which file it has open';
  policy = 'degrade';
  warning = 'sessions are not checked for a second writer';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.rebindCurrentSession';

  wrap(rebind, { claimsOf }) {
    return async function (...args) {
      const result = await rebind.apply(this, args);
      const file = this.sessionManager.getSessionFile();
      if (file) await claimsOf()?.claim(file, false);
      return result;
    };
  }
}
