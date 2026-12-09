// Load-time patch of pi-ai's API provider registry so each shared-host session has its own.
//
// pi-ai (dist/compat.js) keeps the API providers extensions register with registerApiProvider() in a module-level
// Map, beside a Map of its builtin providers, and Pi's /reload calls resetApiProviders(), which empties both and
// registers the builtins again. In a shared host every session shares that module, so one session's /reload dropped
// the providers every other session's extensions had registered, and each session saw the others'. A load hook swaps
// both Maps for ones that answer from the calling code's session: a session's map starts as a copy of the host's (the
// builtins, registered as compat.js loads outside any session), as it would in a process of its own, and close(sid)
// drops it. The patches are declared in host/pi-patches.mjs with the 'fail' policy.
//
// Call installApiProviders() BEFORE anything imports pi-ai; registerHooks only affects modules loaded after it runs.
import { installPatches, PATCHES } from './pi-patches.mjs';

// A Map per session (sessionOf() -> id), and the host's own outside every session. close(sid) drops one.
export function sessionMap(sessionOf) {
  const host = new Map();
  const sessions = new Map();
  const own = () => {
    const sid = sessionOf();
    if (sid === undefined) return host;
    if (!sessions.has(sid)) sessions.set(sid, new Map(host));
    return sessions.get(sid);
  };
  return {
    get size() {
      return own().size;
    },
    get: key => own().get(key),
    has: key => own().has(key),
    set(key, value) {
      own().set(key, value);
      return this;
    },
    delete: key => own().delete(key),
    clear: () => own().clear(),
    keys: () => own().keys(),
    values: () => own().values(),
    entries: () => own().entries(),
    forEach: (fn, thisArg) => own().forEach(fn, thisArg),
    [Symbol.iterator]: () => own().entries(),
    close: sid => sessions.delete(sid),
  };
}

let installed;

// sessionOf() -> the calling code's session id, or undefined for host code. Returns { close(sid) }, which the host
// calls when a session ends.
export function installApiProviders(sessionOf) {
  if (installed) throw new Error('installApiProviders() was already called');
  const maps = [];
  globalThis[Symbol.for('light.sessionMap')] = () => {
    maps.push(sessionMap(sessionOf));
    return maps.at(-1);
  };
  installPatches([PATCHES.apiProviderRegistry, PATCHES.builtinApiProviderInstances]);
  installed = {
    close: sid => {
      for (const map of maps) map.close(sid);
    },
  };
  return installed;
}
