// Per-session bindings that shadow globals inside copied extension modules. hooks.mjs prepends
//   import { globalThis, global, console, process, Symbol, setTimeout, ... } from 'light:session-globals?s=<sid>&p=<pkg>';
// to every tagged ESM module and wraps jiti-evaluated code in a function taking the same names. Bare
// identifiers resolve to these; Node built-ins, Pi core and shared (untagged) modules still see the real ones.
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { onSessionExit, record } from './instrument.mjs';
import { hooks, sessionInfo, withSid } from './ledger.mjs';

export const NAMES = ['globalThis', 'global', 'console', 'process', 'Symbol', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'setImmediate', 'fetch'];
const real = globalThis;
const realProcess = process;
const realSymbol = Symbol;
const realConsole = console;

// Shared Symbol.for protocols (Node inspect, TypeBox schema kinds in bundled copies) must keep one identity.
const SHARED_SYMBOL_PREFIXES = ['nodejs.', 'TypeBox.', 'Symbol.'];
const PROCESS_SESSION_EVENTS = new Set(['exit', 'beforeExit', 'SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGBREAK']);

const states = new Map(); // sid -> session state
export const symbolKeys = new Map(); // sid -> Map(key -> namespaced?)
export const globalWrites = new Map(); // sid -> Set(prop)

function state(sid) {
  let s = states.get(sid);
  if (s) return s;
  const overlay = {};
  const envOverlay = Object.create(null);
  const deleted = new Set();
  const events = new EventEmitter();
  s = { sid, overlay, envOverlay, deleted, events, cwd: undefined, bindings: new Map(), revokers: [] };
  states.set(sid, s);
  return s;
}
const cwdOf = s => s.cwd ?? sessionInfo.get(s.sid)?.cwd ?? realProcess.cwd();

function makeEnv(s) {
  const env = realProcess.env;
  const visible = key => !s.deleted.has(key) && (key in s.envOverlay || key in env);
  const read = key => (typeof key !== 'string' ? env[key] : s.deleted.has(key) ? undefined : key in s.envOverlay ? s.envOverlay[key] : env[key]);
  return new Proxy({}, {
    get: (_, key) => read(key),
    set: (_, key, value) => { s.envOverlay[key] = String(value); s.deleted.delete(key); record('session env write', String(key)); return true; },
    deleteProperty: (_, key) => { delete s.envOverlay[key]; s.deleted.add(key); return true; },
    has: (_, key) => visible(key),
    ownKeys: () => [...new Set([...Object.keys(env), ...Object.keys(s.envOverlay)])].filter(k => !s.deleted.has(k)),
    getOwnPropertyDescriptor: (_, key) => (visible(key) ? { value: read(key), writable: true, enumerable: true, configurable: true } : undefined),
  });
}

function makeProcess(s, pkg) {
  const env = makeEnv(s);
  const on = method => (event, listener) => {
    if (PROCESS_SESSION_EVENTS.has(event)) { s.events[method](event, listener); record('session process.on', String(event)); }
    else withSid(s.sid, pkg, () => realProcess[method](event, listener));
    return proxy;
  };
  const off = (event, listener) => { s.events.removeListener(event, listener); realProcess.removeListener(event, listener); return proxy; };
  const overrides = {
    env,
    cwd: () => cwdOf(s),
    chdir: dir => { s.cwd = path.resolve(cwdOf(s), String(dir)); record('session chdir', dir); },
    exit: code => { record('session process.exit', `code=${code}`); onSessionExit(s.sid, code ?? realProcess.exitCode ?? 0); },
    on: on('on'), addListener: on('addListener'), once: on('once'), prependListener: on('prependListener'), prependOnceListener: on('prependOnceListener'),
    off, removeListener: off,
    listenerCount: event => s.events.listenerCount(event) + (PROCESS_SESSION_EVENTS.has(event) ? 0 : realProcess.listenerCount(event)),
    listeners: event => (PROCESS_SESSION_EVENTS.has(event) ? s.events.listeners(event) : realProcess.listeners(event)),
  };
  // Methods stay unbound (process.hrtime.bigint must survive); EventEmitter internals reach the real
  // process through the get/set traps.
  const proxy = new Proxy({}, {
    get: (_, key) => (Object.hasOwn(overrides, key) ? overrides[key] : Reflect.get(realProcess, key, realProcess)),
    set: (_, key, value) => (Object.hasOwn(overrides, key) ? (overrides[key] = value, true) : Reflect.set(realProcess, key, value, realProcess)),
    has: (_, key) => key in realProcess,
    ownKeys: () => Reflect.ownKeys(realProcess),
    getOwnPropertyDescriptor: (_, key) => {
      const d = Reflect.getOwnPropertyDescriptor(realProcess, key);
      return d && { ...d, configurable: true };
    },
    getPrototypeOf: () => Object.getPrototypeOf(realProcess),
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(realProcess, key, descriptor),
    deleteProperty: (_, key) => Reflect.deleteProperty(realProcess, key),
  });
  return proxy;
}

function makeSymbol(s) {
  const keys = symbolKeys.get(s.sid) ?? symbolKeys.set(s.sid, new Map()).get(s.sid);
  const prefix = `${s.sid}:`;
  const shared = key => SHARED_SYMBOL_PREFIXES.some(p => key.startsWith(p));
  return new Proxy(realSymbol, {
    get(target, key) {
      if (key === 'for') return k => { k = String(k); keys.set(k, !shared(k)); return realSymbol.for(shared(k) ? k : prefix + k); };
      if (key === 'keyFor') return sym => { const k = realSymbol.keyFor(sym); return k?.startsWith(prefix) ? k.slice(prefix.length) : k; };
      return Reflect.get(target, key);
    },
  });
}

function makeGlobal(s, b) {
  const writes = globalWrites.get(s.sid) ?? globalWrites.set(s.sid, new Set()).get(s.sid);
  const { overlay } = s;
  // The overlay is the proxy target so non-configurable definitions (Object.defineProperty(globalThis, Symbol.for(k),
  // { value })) satisfy the proxy invariants. Such keys cannot be deleted, so closeSession revokes the proxy instead:
  // a revoked proxy drops its target, and the closed session's module copies (never unloaded) no longer reach it.
  const { proxy, revoke } = Proxy.revocable(overlay, {
    get(_, key) {
      if (Object.hasOwn(overlay, key)) return Reflect.get(overlay, key, proxy);
      if (key === 'globalThis' || key === 'global') return proxy;
      if (Object.hasOwn(b, key)) return b[key];
      return Reflect.get(real, key, real);
    },
    set(_, key, value) { writes.add(String(key)); return Reflect.defineProperty(overlay, key, { value, writable: true, enumerable: true, configurable: true }); },
    defineProperty(_, key, descriptor) { writes.add(String(key)); return Reflect.defineProperty(overlay, key, descriptor); },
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

// One console per session: `console.warn = fn` lands on it; methods inherit the real ones.
export const consoles = new Map();
const consoleOf = sid => consoles.get(sid) ?? consoles.set(sid, Object.create(realConsole)).get(sid);

export function bindings(sid, pkg) {
  const s = state(sid);
  const cached = s.bindings.get(pkg);
  if (cached) return cached;
  const timer = name => function (...args) { return withSid(sid, pkg, () => real[name].apply(this, args)); };
  const b = {
    console: consoleOf(sid),
    process: makeProcess(s, pkg),
    Symbol: makeSymbol(s),
    setTimeout: timer('setTimeout'), setInterval: timer('setInterval'),
    clearTimeout: real.clearTimeout, clearInterval: real.clearInterval,
    setImmediate: timer('setImmediate'),
    fetch: function (...args) { return withSid(sid, pkg, () => real.fetch.apply(this, args)); },
  };
  // Session-level overlay writes (globalThis.fetch = wrapper) win over the binding defaults.
  b.globalThis = b.global = makeGlobal(s, b);
  const list = NAMES.map(name => b[name]);
  const entry = { ...b, list };
  s.bindings.set(pkg, entry);
  return entry;
}

// Session close: run its process 'exit' listeners, then empty what it owned. The module copies keep their
// bindings (Node's module map never drops a module), so the overlay and console are emptied, not just dropped.
export function closeSession(sid) {
  const s = states.get(sid);
  if (!s) return { exitListeners: 0 };
  const exitListeners = s.events.listenerCount('exit') + s.events.listenerCount('beforeExit');
  try { s.events.emit('beforeExit', 0); s.events.emit('exit', 0); } catch (error) { record('session exit listener threw', String(error).slice(0, 80)); }
  s.events.removeAllListeners();
  const globals = Reflect.ownKeys(s.overlay).map(String);
  const pinned = Reflect.ownKeys(s.overlay).filter(key => !Reflect.deleteProperty(s.overlay, key)).map(String);
  const console = consoles.get(sid);
  const consoleOverrides = console ? Object.keys(console) : [];
  for (const key of consoleOverrides) delete console[key];
  for (const revoke of s.revokers) revoke();
  s.overlay = undefined; // the process proxy's closure still holds s
  states.delete(sid);
  consoles.delete(sid);
  return { exitListeners, globals, pinned, consoleOverrides };
}

export function install() {
  real.__lightSG = bindings;
  hooks.spawnDefaults = sid => {
    const s = states.get(sid);
    if (!s) return undefined;
    const dirty = Object.keys(s.envOverlay).length || s.deleted.size;
    return { cwd: cwdOf(s), env: dirty ? { ...Object.fromEntries(Object.entries(realProcess.env).filter(([k]) => !s.deleted.has(k))), ...s.envOverlay } : undefined };
  };
}
