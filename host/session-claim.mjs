// One writer per session file. A hosted session claims each file it opens; the broker answers with the
// live session that already has it, if any. At startup that session takes over this one's client and
// this host ends unseen; a later switch (/resume) onto such a file is refused. Session entries Pi appends
// before the startup verdict (thinking level, --name) wait for it, so a refused session adds nothing to
// the file (opening it can still normalize it, as stock Pi's open does).
import { resolve } from 'node:path';
import { installWraps, PATCHES } from './patcher/index.mjs';

// The broker answers within its 20 ms loop; without an answer the session runs as stock Pi would.
const CLAIM_TIMEOUT = 15000;
const UNCHECKED = "light can't check whether this session is open elsewhere";
// Another release's lightd may hold a file without saying which session has it.
const where = owner => (owner.number == null ? 'another light session' : `light session ${owner.number}`);

export class SessionClaims {
  serial = 0;
  waiting = new Map();
  // Writes held until the startup verdict, as [manager, entry]; undefined once released.
  held = [];

  // send(claim) carries {serial, file, attach, keep} to the broker, connected() says whether anything reads
  // them now, and controller shows refusals and warnings in the session.
  constructor(send, controller, connected = () => true) {
    this.send = send;
    this.controller = controller;
    this.connected = connected;
  }

  // keep: the session still has its current file too (a switch not yet made).
  claim(file, attach, keep = false) {
    if (!this.connected()) return this.unchecked();
    const serial = ++this.serial;
    return new Promise(done => {
      // Not unref'd: before init nothing else may keep the host's event loop alive.
      const timer = setTimeout(() => {
        this.waiting.delete(serial);
        done(this.unchecked());
      }, CLAIM_TIMEOUT);
      this.waiting.set(serial, owner => {
        clearTimeout(timer);
        done(owner);
      });
      this.send({ serial, file: resolve(file), attach, keep });
    });
  }

  // Nobody answers: run as stock Pi would, and say so once.
  unchecked() {
    if (!this.warned) this.controller.notice(UNCHECKED);
    this.warned = true;
    return null;
  }

  verdict({ serial, owner }) {
    this.waiting.get(serial)?.(owner ?? null);
    this.waiting.delete(serial);
  }

  // A switch (/resume) onto file, which run() makes: refused when another session has the file open. current() is
  // the session's file once the switch is over.
  async switching(file, run, current) {
    // Until the switch is made the current file is still this session's: Pi's switch hooks may yet write it.
    const owner = await this.claim(file, false, true);
    if (owner) {
      // Pi treats a thrown switch as fatal; a cancelled one leaves this session as it was.
      const remedy = owner.number == null ? '' : `; run \`light kill ${owner.number}\` to quit it there`;
      this.controller.mode?.showWarning(`that session is already open in ${where(owner)}${remedy}`);
      return { cancelled: true };
    }
    let result;
    try {
      result = await run();
    } finally {
      // A switch that did not happen leaves only the current file held (a done one claims its file on rebind).
      // shortcut: a session without a file keeps the target held until it next claims; claim nothing then if
      // in-memory sessions ever /resume often.
      const file = current();
      const other = file && (!result || result.cancelled) && (await this.claim(file, false));
      if (other) this.controller.notice(`this session is also open in ${where(other)}`);
    }
    return result;
  }

  // Writes the entries held until the startup verdict; from here on Pi writes as it would without the claim.
  release() {
    const held = this.held;
    this.held = undefined;
    const managers = new Map();
    for (const [manager, entry] of held) managers.set(manager, [...(managers.get(manager) ?? []), entry]);
    for (const [manager, entries] of managers) {
      // An unwritten file is written whole by its first persist; a loaded one is appended entry by entry.
      if (!manager.flushed) manager._persist(entries.at(-1));
      else for (const entry of entries) manager._persist(entry);
    }
  }
}

// claimsOf() is the calling session's SessionClaims, undefined when no broker reads claims. Returns whether
// the hooks went in (host/patches/hold-persist.mjs, claim-on-*.mjs): a Pi without them runs unchecked rather than
// half-wrapped.
export function installClaims(pi, claimsOf) {
  const patches = [PATCHES.holdPersist, PATCHES.claimOnInit, PATCHES.claimOnSwitch, PATCHES.claimOnRebind];
  const missing = installWraps(patches, pi, { claimsOf });
  if (missing.length > 0) {
    const errors = missing.map(({ error }) => error).join('; ');
    console.error(`light: this Pi does not match: ${errors}; ${missing[0].patch.warning}`);
    return false;
  }
  return true;
}
