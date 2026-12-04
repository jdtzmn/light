// One writer per session file. A hosted session claims each file it opens; the broker answers with the
// live session that already has it, if any. At startup that session takes over this one's client and
// this host ends unseen; a later switch (/resume) onto such a file is refused. Writes Pi makes before
// the startup verdict (thinking level, --name) wait for it, so a refused session never touches the file.
import { resolve } from 'node:path';

// The broker answers within its 20 ms loop; without an answer the session runs as stock Pi would.
const CLAIM_TIMEOUT = 15000;

export class SessionClaims {
  serial = 0;
  waiting = new Map();
  // Writes held until the startup verdict, as [manager, entry]; undefined once released.
  held = [];

  // send(claim) carries {serial, file, attach} to the broker; controller shows refusals in the session.
  constructor(send, controller) {
    this.send = send;
    this.controller = controller;
  }

  claim(file, attach) {
    const serial = ++this.serial;
    return new Promise(done => {
      // Not unref'd: before init nothing else may keep the host's event loop alive.
      const timer = setTimeout(() => this.verdict({ serial, owner: null }), CLAIM_TIMEOUT);
      this.waiting.set(serial, owner => {
        clearTimeout(timer);
        done(owner);
      });
      this.send({ serial, file: resolve(file), attach });
    });
  }

  verdict({ serial, owner }) {
    this.waiting.get(serial)?.(owner ?? null);
    this.waiting.delete(serial);
  }

  release(persist) {
    const held = this.held;
    this.held = undefined;
    const managers = new Map();
    for (const [manager, entry] of held) managers.set(manager, [...(managers.get(manager) ?? []), entry]);
    for (const [manager, entries] of managers) {
      // An unwritten file is written whole by its first persist; a loaded one is appended entry by entry.
      if (!manager.flushed) persist.call(manager, entries.at(-1));
      else for (const entry of entries) persist.call(manager, entry);
    }
  }
}

// claimsOf() is the calling session's SessionClaims, undefined when no broker reads claims.
export function installClaims({ InteractiveMode, SessionManager, AgentSessionRuntime }, claimsOf) {
  const persist = SessionManager.prototype._persist;
  SessionManager.prototype._persist = function (entry) {
    const held = claimsOf()?.held;
    if (held && this.persist && this.sessionFile) return void held.push([this, entry]);
    return persist.call(this, entry);
  };

  const init = InteractiveMode.prototype.init;
  InteractiveMode.prototype.init = async function (...args) {
    const claims = claimsOf();
    const file = this.sessionManager.getSessionFile();
    if (claims && file && (await claims.claim(file, true))) {
      // The broker has moved this session's client to the owner: end without a word or a write.
      process.exit(0);
      return;
    }
    claims?.release(persist);
    return init.apply(this, args);
  };

  const switchSession = AgentSessionRuntime.prototype.switchSession;
  AgentSessionRuntime.prototype.switchSession = async function (sessionPath, ...rest) {
    const claims = claimsOf();
    if (!claims) return switchSession.call(this, sessionPath, ...rest);
    const owner = await claims.claim(sessionPath, false);
    if (owner) {
      // Pi treats a thrown switch as fatal; a cancelled one leaves this session as it was.
      claims.controller.mode?.showWarning(
        `that session is open in light session ${owner.number}; run \`light attach ${owner.number}\` to join it`,
      );
      return { cancelled: true };
    }
    let result;
    try {
      result = await switchSession.call(this, sessionPath, ...rest);
    } finally {
      // A switch that did not happen keeps the current file (a done one re-claims it on rebind).
      const current = this.session.sessionManager.getSessionFile();
      if (current && (!result || result.cancelled)) await claims.claim(current, false);
    }
    return result;
  };

  // /new, /fork and imports bind a new file too.
  const rebind = InteractiveMode.prototype.rebindCurrentSession;
  InteractiveMode.prototype.rebindCurrentSession = async function (...args) {
    const result = await rebind.apply(this, args);
    const file = this.sessionManager.getSessionFile();
    if (file) await claimsOf()?.claim(file, false);
    return result;
  };
}
