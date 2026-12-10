// Per-session layers over the objects every session shares: Pi's modules (and the other shared directories) are
// loaded once, so a write to an exported class, its prototype, or an exported plain object would otherwise reach
// every session and keep the writer's values (and the closed session they close over) for the host's life. Every
// writable data property of those objects becomes an accessor: a write under a session lands in that session's
// layer, a read under a session sees its layer or else the shared value, a write outside any session sets the
// shared value, and closeSession() drops the layer. An extension wrapping AgentSession.prototype.compact behind a
// Symbol.for guard (pi-subagents) then wraps it once per session, not once per session ever started.
//
// The accessors are not configurable, so nothing can swap one back for a process-wide data property; the
// Object.defineProperty and Object.defineProperties that would throw on them throw an explanation instead.
// Known gaps, which stay process-wide: new keys added to a shared object (by assignment or Object.defineProperty),
// what is put inside shared collections (exported Maps, Sets and arrays) and in the own fields of exported instances,
// and classes and objects a module keeps private. A closed session they keep reachable is caught by the close
// sentinel (host/close-sentinel.mjs), which retires the host.
import { registerHooks } from 'node:module';
import util from 'node:util';
import { sessionOf } from './context.mjs';

const { defineProperty: define, defineProperties: defineAll } = Object;
const touched = new Map(); // sid -> Set of the layer Maps (sid -> value) it wrote to
const labels = new WeakMap(); // layered object -> Map key -> label, for the defineProperty explanation
const seen = new WeakSet();
const pending = new Set(); // URLs of shared modules loaded since the last layerLoaded()
// The built-ins and globals a module may re-export: layering Object.defineProperty or Math would layer the realm.
const realm = new Set();
export const stats = { objects: 0, properties: 0 };

const SKIP = new Set(['length', 'name', 'prototype', 'arguments', 'caller', 'constructor']);
const native = fn => /\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(fn));

function layerProperty(holder, key, { value, enumerable }, label) {
  let base = value;
  let layers; // sid -> value, from the first write under a session
  define(holder, key, {
    configurable: false,
    enumerable,
    get() {
      if (layers !== undefined) {
        const sid = sessionOf();
        if (sid !== undefined && layers.has(sid)) return layers.get(sid);
      }
      return base;
    },
    set(value) {
      // An instance, or a subclass, assigning the name gets its own property, as it would over a data property.
      if (this !== holder) {
        define(this, key, { value, writable: true, enumerable: true, configurable: true });
        return;
      }
      const sid = sessionOf();
      if (sid === undefined) {
        base = value;
        return;
      }
      layers ??= new Map();
      layers.set(sid, value);
      if (!touched.has(sid)) touched.set(sid, new Set());
      touched.get(sid).add(layers);
    },
  });
  if (!labels.has(holder)) labels.set(holder, new Map());
  labels.get(holder).set(key, `${label}.${String(key)}`);
  stats.properties++;
}

const plain = value => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// Whether a plain object holds a function, itself or in the plain objects it holds.
function holdsCode(object, visited = new Set()) {
  if (visited.has(object)) return false;
  visited.add(object);
  for (const key of Reflect.ownKeys(object)) {
    const value = Reflect.getOwnPropertyDescriptor(object, key)?.value;
    if (typeof value === 'function' || (plain(value) && holdsCode(value, visited))) return true;
  }
  return false;
}

// A function (with its statics and prototype) or a plain object (and the functions and plain objects it holds).
// Data alone (Pi's model catalogs: ~50,000 properties) stays shared: an accessor costs ~0.5 KiB.
function layerValue(value, label) {
  if (typeof value === 'function' ? native(value) : !plain(value) || !holdsCode(value)) return;
  if (seen.has(value) || realm.has(value)) return;
  seen.add(value);
  stats.objects++;
  for (const key of Reflect.ownKeys(value)) {
    if (SKIP.has(key)) continue;
    const desc = Reflect.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc) || !desc.writable || !desc.configurable) continue;
    layerProperty(value, key, desc, label);
    if (typeof desc.value === 'function' || plain(desc.value)) layerValue(desc.value, `${label}.${String(key)}`);
  }
  const proto = typeof value === 'function' && value.prototype;
  if (proto && typeof proto === 'object' && !seen.has(proto)) {
    seen.add(proto);
    stats.objects++;
    for (const key of Reflect.ownKeys(proto)) {
      if (SKIP.has(key)) continue;
      const desc = Reflect.getOwnPropertyDescriptor(proto, key);
      if (desc && 'value' in desc && desc.writable && desc.configurable)
        layerProperty(proto, key, desc, `${label}.prototype`);
    }
  }
}

// Layers what a shared module exports: a namespace's bindings, or a CommonJS module's exports.
export function layerExports(exports) {
  if (!util.types.isModuleNamespaceObject(exports)) return layerValue(exports, 'module.exports');
  for (const key of Reflect.ownKeys(exports)) {
    let value;
    try {
      value = exports[key];
    } catch {
      continue; // a binding not yet initialized: its module is still evaluating
    }
    layerValue(value, String(key));
  }
}

// Layers the shared modules Node has loaded since the last call, once they have evaluated. import() hands back the
// namespace Node already holds; require() would also build a CommonJS module for each (~7 MiB for Pi's).
export async function layerLoaded() {
  for (const url of pending) {
    pending.delete(url);
    let exports;
    try {
      exports = await import(url);
    } catch {
      continue; // it failed to evaluate: nothing can use its exports
    }
    layerExports(exports);
  }
}

// Ends the session's layers: its writes become unreachable, and reads elsewhere never saw them.
export function closeSession(sid) {
  for (const layers of touched.get(sid) ?? []) layers.delete(sid);
  touched.delete(sid);
}

// The TypeError redefining a layered property throws, explained; any other error as it was.
function explain(error, object, keys) {
  const layered = error instanceof TypeError ? labels.get(object) : undefined;
  const key = layered && keys().find(key => layered.has(key));
  if (!layered || key === undefined) return error;
  return new TypeError(
    `Light's shared host keeps ${layered.get(key)} per session and cannot redefine it; run this extension with ` +
      'LIGHT_HOST_MODEL=dedicated',
  );
}

let installed;
// Must run before the shared modules load: it records them as Node loads them. `shared` is the URL prefix of the
// shared modules.
export function install(shared) {
  if (installed) return;
  installed = true;
  for (const key of Reflect.ownKeys(globalThis)) {
    const value = Reflect.getOwnPropertyDescriptor(globalThis, key)?.value;
    if (value && (typeof value === 'object' || typeof value === 'function')) realm.add(value);
  }
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url.startsWith(shared) && (result.format === 'module' || result.format === 'commonjs')) pending.add(url);
      return result;
    },
  });
  // Only the throw path differs from stock: a call that succeeds is the same call.
  Object.defineProperty = function defineProperty(object, key, descriptor) {
    try {
      return define(object, key, descriptor);
    } catch (error) {
      throw explain(error, object, () => [typeof key === 'symbol' ? key : String(key)]);
    }
  };
  Object.defineProperties = function defineProperties(object, descriptors) {
    try {
      return defineAll(object, descriptors);
    } catch (error) {
      throw explain(error, object, () => Reflect.ownKeys(Object(descriptors)));
    }
  };
}
