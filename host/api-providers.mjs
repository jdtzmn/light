// Load-time patch of pi-ai's API provider registry so each shared-host session has its own.
//
// pi-ai (dist/compat.js) keeps the API providers extensions register with registerApiProvider() in a module-level
// Map, beside a Map of its builtin providers, and Pi's /reload calls resetApiProviders(), which empties both and
// registers the builtins again. In a shared host every session shares that module, so one session's /reload dropped
// the providers every other session's extensions had registered, and each session saw the others'. A load hook swaps
// both Maps for ones that answer from the calling code's session: a session's map starts as a copy of the host's (the
// builtins, registered as compat.js loads outside any session), as it would in a process of its own, and close()
// drops it. The patches are declared in host/pi-patches.mjs with the 'fail' policy.
//
// Call installApiProviders() BEFORE anything imports pi-ai; registerHooks only affects modules loaded after it runs.
import { installPatches, PATCHES, patchFileUrl } from './pi-patches.mjs';

const refusedWrite = op =>
  process.stderr.write(`shared-host: ignored a pi-ai API provider ${op} made outside every session\n`);

// A Map per session (sessionOf() -> the session's store), and the host's own outside every session. Once frozen, the
// host's map is what every session starts from, so writes outside a session are refused (onRefused) and change
// nothing. A closed session's code that still runs gets a copy of the host's map that nothing keeps.
export function sessionMap(sessionOf, onRefused = refusedWrite) {
  const host = new Map();
  const sessions = new WeakMap();
  const closed = new WeakSet();
  let frozen = false;
  const own = () => {
    const session = sessionOf();
    if (session === undefined) return host;
    if (closed.has(session)) return new Map(host);
    if (!sessions.has(session)) sessions.set(session, new Map(host));
    return sessions.get(session);
  };
  // The map a write goes to, or undefined when it is refused.
  const writable = op => {
    const map = own();
    if (map !== host || !frozen) return map;
    onRefused(op);
  };
  return {
    get size() {
      return own().size;
    },
    get: key => own().get(key),
    has: key => own().has(key),
    set(key, value) {
      writable(`set of ${String(key)}`)?.set(key, value);
      return this;
    },
    delete: key => writable(`delete of ${String(key)}`)?.delete(key) ?? false,
    clear: () => writable('clear')?.clear(),
    keys: () => own().keys(),
    values: () => own().values(),
    entries: () => own().entries(),
    forEach: (fn, thisArg) => own().forEach(fn, thisArg),
    [Symbol.iterator]: () => own().entries(),
    freeze: () => {
      frozen = true;
    },
    close: session => {
      sessions.delete(session);
      closed.add(session);
    },
  };
}

let installed;

// sessionOf() -> the calling code's session store, or undefined for host code. Returns { load(), close(store) }: the
// host awaits load() before any session starts, and calls close(store) when a session ends.
export function installApiProviders(sessionOf) {
  if (installed) throw new Error('installApiProviders() was already called');
  const maps = [];
  globalThis[Symbol.for('light.sessionMap')] = () => {
    maps.push(sessionMap(sessionOf));
    return maps.at(-1);
  };
  installPatches([PATCHES.apiProviderRegistry, PATCHES.builtinApiProviderInstances]);
  installed = {
    // Loads compat.js outside every session, so pi-ai's builtins are the host's, and freezes them. A patch that did
    // not reach the compat.js Pi loads would leave the registry shared, so that refuses to start.
    async load() {
      const patched = patchFileUrl(PATCHES.apiProviderRegistry);
      // As Pi's agent-session.js resolves it (the shared host runs with --experimental-import-meta-resolve).
      const pis = import.meta.resolve('@earendil-works/pi-ai/compat', patchFileUrl({ file: 'core/agent-session.js' }));
      if (pis !== patched) throw new Error(`Pi loads pi-ai's compat.js from ${pis}, but Light patches ${patched}`);
      await import(patched);
      if (maps.length !== 2)
        throw new Error(`pi-ai's compat.js made ${maps.length} per-session maps, not 2; update host/api-providers.mjs`);
      for (const map of maps) map.freeze();
    },
    close: session => {
      for (const map of maps) map.close(session);
    },
  };
  return installed;
}
