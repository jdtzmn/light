// Per-session layers over the objects every session shares: Pi's modules (and the other shared directories) are
// loaded once, so a write to an exported class, its prototype, or an exported plain object would otherwise reach
// every session and keep the writer's values (and the closed session they close over) for the host's life. Every
// writable data property of those objects becomes an accessor: a write under a session lands in that session's
// layer, a read under a session sees its layer or else the shared value, a write outside any session sets the
// shared value, and closeSession() drops the layer. An extension wrapping AgentSession.prototype.compact behind a
// Symbol.for guard (pi-subagents) then wraps it once per session, not once per session ever started.
//
// A module's exports are layered as its body finishes evaluating (the load hook appends the call), so a module Pi
// loads while a session runs (its provider modules) is layered before anything can write to it.
//
// The accessors are not configurable, so nothing can swap one back for a process-wide data property: defining a
// layered property with a value (Object.defineProperty, Object.defineProperties, Reflect.defineProperty) assigns
// it instead (its writable, enumerable and configurable are ignored), and defining it as an accessor throws an
// explanation. Those three are replaced, so they no longer print as [native code]. Deleting a layered property fails
// (and throws in strict code), and freezing its object no longer stops writes to it.
//
// Cost: reading a layered property nobody wrote is one closure call (~5 ns). Once a session writes it, every read of
// it, in any session, also looks the session up (AsyncLocalStorage.getStore, ~30 ns) until all its writers close, so
// an extension wrapping a method Pi calls per frame or per keystroke (Editor.render) adds that to each call.
// Known gaps, which stay process-wide: new keys added to a shared object (by assignment or Object.defineProperty),
// what is put inside shared collections (exported Maps, Sets and arrays) and in the own fields of exported instances,
// and classes and objects a module keeps private. A closed session they keep reachable is caught by the close
// sentinel (host/close-sentinel.mjs), which retires the host. A CommonJS module that returns at its top level is
// never layered, and one that replaces module.exports later has its new exports unlayered. Which layer code sees
// follows the async context it runs in: an EventEmitter calls its listeners in the emitter's context, so a listener a
// session put on an emitter another session created sees the creator's layer, and a module first loaded under a
// session writes into that session's layer at load.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import util from 'node:util';
import { sessionKeyOf } from './context.mjs';

const { defineProperty: define, defineProperties: defineAll } = Object;
const reflectDefine = Reflect.defineProperty;
// -> the running session's key (an object that lasts as long as the session), or undefined outside any session.
let keyOf = sessionKeyOf;
const touched = new WeakMap(); // session key -> Set of drop(session) of the properties it wrote to
const closed = new WeakSet(); // session keys closeSession() ended: their late writes are dropped
const labels = new WeakMap(); // layered object -> Map key -> label, for the defineProperty explanation
const seen = new WeakMap(); // layered object -> its label
// The built-ins and globals a module may re-export: layering Object.defineProperty or Math would layer the realm.
const realm = new Set();
const LAYER = Symbol.for('light.sessionLayers.layerExports');
const INHERIT = Symbol('inherit'); // a subclass's layer over a name it inherits: no shared value of its own
const UNDEFINED = Symbol('undefined');
// droppedWrites: writes a closed session's pending work made, which nothing will read.
export const stats = { objects: 0, properties: 0, droppedWrites: 0 };

const SKIP = new Set(['length', 'name', 'prototype', 'arguments', 'caller', 'constructor']);
const native = fn => /\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(fn));

function layerProperty(holder, key, { value, enumerable }, label) {
  let base = value;
  // Session key -> value (UNDEFINED for undefined), while a session that wrote one is open: reads skip the session
  // lookup otherwise.
  let layers;
  let writers = 0;
  const drop = session => {
    if (layers?.delete(session) && --writers === 0) layers = undefined;
  };
  define(holder, key, {
    configurable: false,
    enumerable,
    get() {
      if (layers !== undefined) {
        const session = keyOf();
        if (session !== undefined) {
          const layered = layers.get(session);
          if (layered !== undefined) return layered === UNDEFINED ? undefined : layered;
        }
      }
      return base === INHERIT ? Reflect.get(Object.getPrototypeOf(holder), key, this) : base;
    },
    set(value) {
      const session = keyOf();
      // Work a closed session left pending: nothing reads what it writes to a layer.
      const late = session !== undefined && closed.has(session);
      if (this !== holder) {
        // A layered subclass (or its prototype) gets a layer of its own over the name it inherits.
        if (seen.has(this)) {
          if (late) {
            stats.droppedWrites++;
            return;
          }
          layerProperty(this, key, { value: INHERIT, enumerable: true }, seen.get(this));
          this[key] = value;
          return;
        }
        // An instance, or an unlayered subclass, assigning the name gets its own property, as it would over a data
        // property.
        define(this, key, { value, writable: true, enumerable: true, configurable: true });
        return;
      }
      if (session === undefined) {
        base = value;
        return;
      }
      if (late) {
        stats.droppedWrites++;
        return;
      }
      layers ??= new WeakMap();
      if (!layers.has(session)) writers++;
      layers.set(session, value === undefined ? UNDEFINED : value);
      if (!touched.has(session)) touched.set(session, new Set());
      touched.get(session).add(drop);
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
  const fn = typeof value === 'function';
  if (fn ? native(value) : !plain(value) || !holdsCode(value)) return;
  if (seen.has(value) || realm.has(value)) return;
  seen.set(value, label);
  stats.objects++;
  for (const key of Reflect.ownKeys(value)) {
    if (fn && SKIP.has(key)) continue;
    const desc = Reflect.getOwnPropertyDescriptor(value, key);
    if (!desc || !('value' in desc) || !desc.writable || !desc.configurable) continue;
    layerProperty(value, key, desc, label);
    if (typeof desc.value === 'function' || plain(desc.value)) layerValue(desc.value, `${label}.${String(key)}`);
  }
  const proto = fn && value.prototype;
  if (proto && typeof proto === 'object' && !seen.has(proto)) {
    seen.set(proto, `${label}.prototype`);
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
      continue; // a binding re-exported from a module still evaluating: layered when that module finishes
    }
    layerValue(value, String(key));
  }
}

// Ends the session's layers: its writes become unreachable, reads elsewhere never saw them, and the writes its
// pending work makes later are dropped. `session` is the key keyOf() gave while it ran.
export function closeSession(session) {
  if (session === undefined) return;
  closed.add(session);
  for (const drop of touched.get(session) ?? []) drop(session);
  touched.delete(session);
}

const propertyKey = key => (typeof key === 'symbol' ? key : String(key));
const layeredKey = (object, key) => labels.get(object)?.has(propertyKey(key)) ?? false;

// Whether defining `key` on `object` with `descriptor` is a write to a session's layer: a value for a layered
// property, or for one a layered object (a subclass) inherits, whose setter gives it a layer of its own.
function assigns(object, key, descriptor) {
  if (descriptor === null || typeof descriptor !== 'object' || !('value' in descriptor)) return false;
  if ('get' in descriptor || 'set' in descriptor) return false;
  key = propertyKey(key);
  if (layeredKey(object, key)) return true;
  if (!seen.has(object) || Object.hasOwn(object, key)) return false;
  for (let proto = Object.getPrototypeOf(object); proto; proto = Object.getPrototypeOf(proto)) {
    if (layeredKey(proto, key)) return true;
    if (Object.hasOwn(proto, key)) return false;
  }
  return false;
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
// Must run before the shared modules load: their exports are layered as each finishes evaluating. `shared` lists
// the URL prefixes of the shared modules; `sessionKey`, if given, replaces context.mjs's sessionKeyOf().
export function install(shared, sessionKey) {
  if (installed) return;
  installed = true;
  if (sessionKey) keyOf = sessionKey;
  for (const key of Reflect.ownKeys(globalThis)) {
    const value = Reflect.getOwnPropertyDescriptor(globalThis, key)?.value;
    if (value && (typeof value === 'object' || typeof value === 'function')) realm.add(value);
  }
  globalThis[LAYER] = layerExports;
  // Node loads a module from its real path, so a shared directory behind a symlink is matched by where it leads.
  const prefixes = [shared]
    .flat()
    .map(prefix =>
      prefix.startsWith('file:') ? pathToFileURL(fs.realpathSync(fileURLToPath(prefix)) + path.sep).href : prefix,
    );
  const call = `globalThis[Symbol.for(${JSON.stringify(LAYER.description)})]`;
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (!prefixes.some(prefix => url.startsWith(prefix)) || result.source == null) return result;
      // The last statement of the module's body; a module can import its own namespace, whose bindings are all
      // initialized by then.
      let tail;
      if (result.format === 'module')
        tail = `;import * as __lightSessionLayersSelf from ${JSON.stringify(url)};${call}(__lightSessionLayersSelf);`;
      else if (result.format === 'commonjs') tail = `;${call}(module.exports);`;
      else return result;
      const source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
      return { ...result, source: `${source}\n${tail}\n` };
    },
  });
  // Only layered properties differ from stock: a value is assigned, and a definition that fails on one throws an
  // explanation (Reflect.defineProperty returns false, as it would).
  Object.defineProperty = function defineProperty(object, key, descriptor) {
    if (assigns(object, key, descriptor)) {
      if (!Reflect.set(object, key, descriptor.value)) throw new TypeError(`Cannot redefine property: ${String(key)}`);
      return object;
    }
    try {
      return define(object, key, descriptor);
    } catch (error) {
      throw explain(error, object, () => [propertyKey(key)]);
    }
  };
  Object.defineProperties = function defineProperties(object, descriptors) {
    if (!seen.has(object) || descriptors === null || descriptors === undefined) return defineAll(object, descriptors);
    // As stock, every descriptor is read and checked before any is applied.
    const entries = Reflect.ownKeys(Object(descriptors))
      .filter(key => Reflect.getOwnPropertyDescriptor(descriptors, key)?.enumerable)
      .map(key => [key, descriptors[key]]);
    defineAll({}, Object.fromEntries(entries));
    for (const [key, descriptor] of entries)
      if (layeredKey(object, key) && ('get' in descriptor || 'set' in descriptor))
        throw explain(new TypeError(`Cannot redefine property: ${String(key)}`), object, () => [propertyKey(key)]);
    for (const [key, descriptor] of entries) Object.defineProperty(object, key, descriptor);
    return object;
  };
  Reflect.defineProperty = function defineProperty(object, key, descriptor) {
    if (!assigns(object, key, descriptor)) return reflectDefine(object, key, descriptor);
    return Reflect.set(object, key, descriptor.value);
  };
}
