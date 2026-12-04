// Per-session bindings that shadow globals inside extension modules: transpile-cache.mjs wraps every module in a
// function taking NAMES as parameters, and vm-loader.mjs passes these. Bare identifiers in extension code resolve
// to them; Node built-ins, Pi core and shared modules still see the real ones.
// cwd, chdir and exit forward to the real process, so a host that shims those per session (session-shims.mjs) has
// one answer for the extension, Pi and Node's own path.resolve(). cwd and chdir are still the session's own
// properties: graceful-fs, for one, replaces process.chdir with a wrapper of the one it found.
import { EventEmitter } from 'node:events';
import { hooks, withSid } from './ledger.mjs';

export const NAMES = [
  'globalThis',
  'global',
  'console',
  'process',
  'Symbol',
  'setTimeout',
  'setInterval',
  'clearTimeout',
  'clearInterval',
  'setImmediate',
  'fetch',
];
const real = globalThis;
const realProcess = process;
const realSymbol = Symbol;
const realConsole = console;

// Shared Symbol.for protocols (Node inspect, TypeBox schema kinds in bundled copies) must keep one identity.
const SHARED_SYMBOL_PREFIXES = ['nodejs.', 'TypeBox.', 'Symbol.'];
// Process events that mean "this program is ending": for an extension that is its session, not the host.
const PROCESS_SESSION_EVENTS = new Set(['exit', 'beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGBREAK']);

const states = new Map(); // sid -> session state

function state(sid) {
  let s = states.get(sid);
  if (s) return s;
  s = {
    sid,
    overlay: {},
    envOverlay: Object.create(null),
    deleted: new Set(),
    events: new EventEmitter(),
    bindings: new Map(),
    revokers: [],
    console: Object.create(realConsole),
  };
  states.set(sid, s);
  return s;
}

function makeEnv(s) {
  const env = realProcess.env;
  const visible = key => !s.deleted.has(key) && (key in s.envOverlay || key in env);
  const read = key =>
    typeof key !== 'string'
      ? env[key]
      : s.deleted.has(key)
        ? undefined
        : key in s.envOverlay
          ? s.envOverlay[key]
          : env[key];
  return new Proxy(
    {},
    {
      get: (_, key) => read(key),
      set: (_, key, value) => {
        s.envOverlay[key] = String(value);
        s.deleted.delete(key);
        return true;
      },
      deleteProperty: (_, key) => {
        delete s.envOverlay[key];
        s.deleted.add(key);
        return true;
      },
      has: (_, key) => visible(key),
      ownKeys: () => [...new Set([...Object.keys(env), ...Object.keys(s.envOverlay)])].filter(k => !s.deleted.has(k)),
      getOwnPropertyDescriptor: (_, key) =>
        visible(key) ? { value: read(key), writable: true, enumerable: true, configurable: true } : undefined,
    },
  );
}

function makeProcess(s, pkg) {
  const env = makeEnv(s);
  const on = method => (event, listener) => {
    if (PROCESS_SESSION_EVENTS.has(event)) s.events[method](event, listener);
    else withSid(s.sid, pkg, () => realProcess[method](event, listener));
    return proxy;
  };
  const off = (event, listener) => {
    s.events.removeListener(event, listener);
    realProcess.removeListener(event, listener);
    return proxy;
  };
  const overrides = {
    env,
    cwd: () => realProcess.cwd(),
    chdir: directory => realProcess.chdir(directory),
    getBuiltinModule: id => hooks.builtinModule(s.sid, pkg, id),
    on: on('on'),
    addListener: on('addListener'),
    once: on('once'),
    prependListener: on('prependListener'),
    prependOnceListener: on('prependOnceListener'),
    off,
    removeListener: off,
    listenerCount: event =>
      s.events.listenerCount(event) + (PROCESS_SESSION_EVENTS.has(event) ? 0 : realProcess.listenerCount(event)),
    listeners: event => (PROCESS_SESSION_EVENTS.has(event) ? s.events.listeners(event) : realProcess.listeners(event)),
  };
  // Methods stay unbound (process.hrtime.bigint must survive); EventEmitter internals reach the real
  // process through the get/set traps.
  const proxy = new Proxy(
    {},
    {
      get: (_, key) => (Object.hasOwn(overrides, key) ? overrides[key] : Reflect.get(realProcess, key, realProcess)),
      set: (_, key, value) => {
        if (!Object.hasOwn(overrides, key)) return Reflect.set(realProcess, key, value, realProcess);
        overrides[key] = value;
        return true;
      },
      has: (_, key) => key in realProcess,
      ownKeys: () => Reflect.ownKeys(realProcess),
      getOwnPropertyDescriptor: (_, key) => {
        const d = Reflect.getOwnPropertyDescriptor(realProcess, key);
        return d && { ...d, configurable: true };
      },
      getPrototypeOf: () => Object.getPrototypeOf(realProcess),
      defineProperty: (_, key, descriptor) => Reflect.defineProperty(realProcess, key, descriptor),
      deleteProperty: (_, key) => Reflect.deleteProperty(realProcess, key),
    },
  );
  return proxy;
}

// Symbol.for keys are namespaced per session, so process-wide singletons keyed that way stay per session.
function makeSymbol(s) {
  const prefix = `${s.sid}:`;
  const shared = key => SHARED_SYMBOL_PREFIXES.some(p => key.startsWith(p));
  return new Proxy(realSymbol, {
    get(target, key) {
      if (key === 'for')
        return k => {
          k = String(k);
          return realSymbol.for(shared(k) ? k : prefix + k);
        };
      if (key === 'keyFor')
        return sym => {
          const k = realSymbol.keyFor(sym);
          return k?.startsWith(prefix) ? k.slice(prefix.length) : k;
        };
      return Reflect.get(target, key);
    },
  });
}

function makeGlobal(s, b) {
  const { overlay } = s;
  // The overlay is the proxy target so non-configurable definitions (Object.defineProperty(globalThis, Symbol.for(k),
  // { value })) satisfy the proxy invariants. Such keys cannot be deleted, so closeSession revokes the proxy instead:
  // a revoked proxy drops its target, and closures the closed session leaked no longer reach it.
  const { proxy, revoke } = Proxy.revocable(overlay, {
    get(_, key) {
      if (Object.hasOwn(overlay, key)) return Reflect.get(overlay, key, proxy);
      if (key === 'globalThis' || key === 'global') return proxy;
      if (Object.hasOwn(b, key)) return b[key];
      return Reflect.get(real, key, real);
    },
    set: (_, key, value) =>
      Reflect.defineProperty(overlay, key, { value, writable: true, enumerable: true, configurable: true }),
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(overlay, key, descriptor),
    deleteProperty: (_, key) => Reflect.deleteProperty(overlay, key),
    has: (_, key) => Object.hasOwn(overlay, key) || key in real,
    ownKeys: () => [...new Set([...Reflect.ownKeys(real), ...Reflect.ownKeys(overlay)])],
    getOwnPropertyDescriptor(_, key) {
      const own = Reflect.getOwnPropertyDescriptor(overlay, key);
      if (own) return own;
      const d = Reflect.getOwnPropertyDescriptor(real, key);
      return d && { ...d, configurable: true };
    },
    getPrototypeOf: () => Object.getPrototypeOf(real),
  });
  s.revokers.push(revoke);
  return proxy;
}

// pkg only labels ledger entries; state (overlay, env, events, console) is per session.
export function bindings(sid, pkg) {
  const s = state(sid);
  const cached = s.bindings.get(pkg);
  if (cached) return cached;
  const timer = name =>
    function (...args) {
      return withSid(sid, pkg, () => real[name].apply(this, args));
    };
  const b = {
    // `console.warn = fn` lands on the session's console; methods inherit the real ones.
    console: s.console,
    process: makeProcess(s, pkg),
    Symbol: makeSymbol(s),
    setTimeout: timer('setTimeout'),
    setInterval: timer('setInterval'),
    clearTimeout: real.clearTimeout,
    clearInterval: real.clearInterval,
    setImmediate: timer('setImmediate'),
    fetch: function (...args) {
      return withSid(sid, pkg, () => real.fetch.apply(this, args));
    },
  };
  // Session-level overlay writes (globalThis.fetch = wrapper) win over the binding defaults.
  b.globalThis = b.global = makeGlobal(s, b);
  const entry = { ...b, list: NAMES.map(name => b[name]) };
  s.bindings.set(pkg, entry);
  return entry;
}

// Session close: run its process 'exit' listeners, then empty what it owned. Extension closures may outlive the
// session (anything Pi or another holder kept), so the overlay and console are emptied, not just dropped.
export function closeSession(sid) {
  const s = states.get(sid);
  if (!s) return { exitListeners: 0, errors: [] };
  const exitListeners = s.events.listenerCount('exit') + s.events.listenerCount('beforeExit');
  const errors = [];
  for (const event of ['beforeExit', 'exit']) {
    for (const listener of s.events.listeners(event)) {
      try {
        listener(0);
      } catch (error) {
        errors.push(String(error?.stack ?? error).slice(0, 300));
      }
    }
  }
  s.events.removeAllListeners();
  for (const key of Reflect.ownKeys(s.overlay)) Reflect.deleteProperty(s.overlay, key);
  for (const key of Object.keys(s.console)) delete s.console[key];
  for (const revoke of s.revokers) revoke();
  s.overlay = undefined; // the process proxy's closure still holds s
  states.delete(sid);
  return { exitListeners, errors };
}

let installed = false;
export function install() {
  if (installed) return;
  installed = true;
  hooks.spawnDefaults = sid => {
    const s = states.get(sid);
    if (!s) return undefined;
    const dirty = Object.keys(s.envOverlay).length || s.deleted.size;
    return {
      env: dirty
        ? { ...Object.fromEntries(Object.entries(realProcess.env).filter(([k]) => !s.deleted.has(k))), ...s.envOverlay }
        : undefined,
    };
  };
}
