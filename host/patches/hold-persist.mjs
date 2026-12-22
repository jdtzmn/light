import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Session entries Pi writes before the startup claim's verdict wait for it (host/session-claim.mjs).
export default class HoldPersist extends WrapPatch {
  name = 'holdPersist';
  owner = 'host/session-claim.mjs';
  why = 'A session refused at startup, as its file is open in another, adds nothing to the file';
  policy = 'degrade';
  warning = 'sessions are not checked for a second writer';
  target = 'core/session-manager.js#SessionManager._persist';
  // Holding an entry relies on what _persist writes, and when.
  dependsOn = { 'core/session-manager.js#SessionManager._persist': '1da25650c1b4' };

  // claimsOf() is the calling session's SessionClaims; its held list is undefined once released.
  wrap(persist, { claimsOf }) {
    return function (entry) {
      const held = claimsOf()?.held;
      if (held && this.persist && this.sessionFile) return void held.push([this, entry]);
      return persist.call(this, entry);
    };
  }
}
