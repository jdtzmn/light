import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Before Pi's interactive mode starts, the session claims its file; one open in another session ends this one unseen.
export default class ClaimOnInit extends WrapPatch {
  name = 'claimOnInit';
  owner = 'host/session-claim.mjs';
  why = 'A session file opened again joins the session that has it rather than getting a second writer';
  policy = 'degrade';
  warning = 'sessions are not checked for a second writer';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.init';

  find(classes) {
    const found = super.find(classes);
    if (typeof found === 'string') return found;
    // The file claimed is the session manager's.
    if (typeof classes.SessionManager?.prototype?.getSessionFile !== 'function')
      return 'SessionManager has no getSessionFile';
    return found;
  }

  wrap(init, { claimsOf }) {
    return async function (...args) {
      const claims = claimsOf();
      const file = this.sessionManager.getSessionFile();
      if (claims && file && (await claims.claim(file, true))) {
        // The broker has told this session's client the file is open elsewhere: end without a word or a write.
        process.exit(0);
        return;
      }
      claims?.release();
      return init.apply(this, args);
    };
  }
}
