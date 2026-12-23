// Per-session extension module registry: code shared (transpile-cache.mjs), state private. Light owns Pi's step 1
// (path -> factory, via extension-importer.mjs); Pi's unchanged step 2 runs the factory.
// Linker rules, per import/require from a module the session evaluated:
//   Node built-ins carrying process state -> per-(session, package) shims built on session-globals.mjs / ledger.mjs;
//     other built-ins shared.
//   Pi's alias table (captured from Pi's own jiti instance) and the configured shared roots (always Pi's
//     @earendil-works packages) -> the SHARED real module, so objects crossing into Pi are Pi's classes.
//   .node addons -> shared (process.dlopen loads once per process anyway).
//   Everything else (the extension and its node_modules) -> evaluated in the session's registry, as often as
//     stock Pi evaluates it: files Node loads natively (.mjs, CommonJS, type:module .js) once per session, as
//     Node caches them for the process; files Pi's jiti transforms (TS, ESM-syntax .js) afresh for every
//     extension Pi loads (jiti's moduleCache: false), unless a native module imported them.
// Interop follows the importer: native-ESM files (.mjs, type:module .js) see CommonJS the way Node does
// ({ default: module.exports, ...names }); jiti-transpiled files (TS, ESM-syntax .js) get module.exports (babel).
import fs from 'node:fs';
import Module, { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import util from 'node:util';
import vm from 'node:vm';
import { sessionOf } from './context.mjs';
import { hooks, withSid } from './ledger.mjs';
import { withCwd } from './session-fs.mjs';
import { bindings } from './session-globals.mjs';
import {
  compile,
  compiling,
  formatOf,
  jsonFor,
  newEpoch,
  onEpoch,
  setDynamicImport,
  stampOf,
} from './transpile-cache.mjs';

const realRequire = createRequire(import.meta.url);

let aliases = []; // [key, target] longest first
let sharedRoots = [];
// info(file) -> { pkg }: labels a module's ledger entries.
let infoOf = () => undefined;
let piJiti; // the jiti Pi's loader hands an extension: resolves extension entries exactly as Pi does
export function configure({ jiti, shared, info }) {
  piJiti = jiti;
  aliases = Object.entries(jiti.options.alias ?? {}).sort((a, b) => b[0].length - a[0].length);
  sharedRoots = shared
    .flatMap(root => [...new Set([root, fs.realpathSync(root)])])
    .map(root => `${root.replace(/\/$/, '')}/`);
  if (info) infoOf = info;
}

// Pi's jiti (core/extensions/loader.js; its alias table from getAliases() is module-private): the `require` jiti
// hands a TypeScript extension that Pi's own loader evaluates is a jiti instance with Pi's options.
export async function capturePiJiti(loadExtensions, dir) {
  const probe = path.join(dir, 'light-jiti-probe.ts');
  fs.writeFileSync(probe, 'export default function (pi: unknown) { (globalThis as any).__lightJiti = require; }\n');
  const loaded = await loadExtensions([probe], dir);
  fs.rmSync(probe, { force: true });
  const jiti = globalThis.__lightJiti;
  delete globalThis.__lightJiti;
  if (!jiti?.options?.alias) throw new Error(`could not capture Pi's jiti: ${JSON.stringify(loaded.errors)}`);
  return jiti;
}

// --- resolution (session independent, cached for one load epoch: transpile-cache.mjs) ---
const TRY_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
// package.json "imports" ('#src/*': './src/*') whose target lacks an extension: Node rejects it, jiti tries extensions.
function subpathImport(spec, parent) {
  for (let dir = path.dirname(parent); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const pj = path.join(dir, 'package.json');
    if (!exists(pj)) continue;
    const imports = JSON.parse(fs.readFileSync(pj, 'utf8')).imports ?? {};
    for (const [key, target] of Object.entries(imports)) {
      const t = typeof target === 'string' ? target : (target?.import ?? target?.node ?? target?.default);
      if (typeof t !== 'string') continue;
      const star = key.indexOf('*');
      if (star < 0 ? spec === key : spec.startsWith(key.slice(0, star)) && spec.endsWith(key.slice(star + 1)))
        return path.join(dir, star < 0 ? t : t.replace('*', spec.slice(star, spec.length - (key.length - star - 1))));
    }
    return undefined;
  }
}
function tolerant(spec, parent) {
  if (spec.startsWith('#')) spec = subpathImport(spec, parent);
  if (!spec || (!spec.startsWith('.') && !path.isAbsolute(spec))) return undefined;
  const base = path.resolve(path.dirname(parent), spec);
  const candidates = [
    base,
    ...TRY_EXTENSIONS.map(e => base + e),
    ...TRY_EXTENSIONS.map(e => path.join(base, `index${e}`)),
  ];
  // jiti and TypeScript: './x.js' may name './x.ts'.
  const js = /\.(c|m)?js$/.exec(base);
  if (js) candidates.push(...['.ts', '.tsx', '.mts', '.cts'].map(e => base.slice(0, -js[0].length) + e));
  return candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
}
const exists = file => {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};
const resolutions = new Map();
// A new epoch resolves afresh, so an update that adds, moves or removes a package (npm nesting or hoisting a
// dependency) is seen. Node's CommonJS resolver keeps its own cache of results; it goes too. Node never reads a
// package.json again once read, though, so a package whose update points `main` or `exports` at another file still
// resolves to the old one until the host restarts (isolate-stale-deps.test.mjs, the known gap).
onEpoch(() => {
  resolutions.clear();
  for (const key of Object.keys(Module._pathCache)) delete Module._pathCache[key];
});
// -> { kind: 'builtin', name } | { kind: 'shared', target } | { kind: 'file', file }
export function resolve(spec, parent, mode) {
  const key = `${mode}\0${parent}\0${spec}`;
  let r = resolutions.get(key);
  if (r) return r;
  r = resolveUncached(spec, parent, mode);
  resolutions.set(key, r);
  return r;
}
// What a resolution names, to tell whether it moved.
const named = r => (r.kind === 'builtin' ? `builtin:${r.name}` : r.kind === 'file' ? r.file : `shared:${r.target}`);
// resolve() for a module's record, which remembers what each specifier named (a moved one makes it stale).
function resolveFor(rec, spec, parent, mode) {
  const r = resolve(spec, parent, mode);
  rec?.links?.set(`${mode}\0${spec}`, named(r));
  return r;
}
// Node's ESM resolver keeps each (specifier, parent) result for the life of the process, so a package npm nested or
// moved since would still resolve to its old place. The nearest node_modules/<name> says where the package is now;
// a result outside it is asked for again under a parent URL Node has not seen (it caches that one too, so only a
// package that moved costs an entry).
let reasked = 0;
function packageDir(spec, parent) {
  if (/^[.#/]/.test(spec) || spec.includes(':')) return undefined;
  const name = spec
    .split('/')
    .slice(0, spec.startsWith('@') ? 2 : 1)
    .join('/');
  for (let dir = path.dirname(parent); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (path.basename(dir) !== 'node_modules' && fs.existsSync(candidate)) return fs.realpathSync(candidate);
    if (path.dirname(dir) === dir) return undefined;
  }
}
function importResolve(spec, parent) {
  const base = pathToFileURL(parent).href;
  const url = import.meta.resolve(spec, base);
  const dir = url.startsWith('file:') && packageDir(spec, parent);
  if (!dir || fileURLToPath(url).startsWith(dir + path.sep)) return url;
  return import.meta.resolve(spec, `${base}?light-resolve=${++reasked}`);
}
function resolveUncached(spec, parent, mode) {
  if (spec.startsWith('node:') || isBuiltin(spec)) return { kind: 'builtin', name: spec.replace(/^node:/, '') };
  const alias = aliases.find(([k]) => spec === k || spec.startsWith(`${k}/`));
  if (alias) return { kind: 'shared', target: alias[1] + spec.slice(alias[0].length) };
  if (spec.startsWith('file:')) spec = fileURLToPath(spec);
  // Relative paths: stat candidates first; Node's resolver reads process.cwd() for every miss (error message).
  let file = spec.startsWith('.') || path.isAbsolute(spec) ? tolerant(spec, parent) : undefined;
  const viaImport = () => {
    const u = importResolve(spec, parent);
    return u.startsWith('file:') ? fileURLToPath(u) : undefined;
  };
  const viaRequire = () => createRequire(parent).resolve(spec);
  if (!file)
    for (const attempt of mode === 'import' ? [viaImport, viaRequire] : [viaRequire, viaImport]) {
      try {
        file = attempt();
        if (file && exists(file)) break;
        file = undefined;
      } catch {
        file = undefined;
      }
    }
  file ??= tolerant(spec, parent);
  if (!file)
    throw Object.assign(new Error(`Cannot find module '${spec}' imported from ${parent}`), {
      code: 'ERR_MODULE_NOT_FOUND',
    });
  file = fs.realpathSync(file);
  if (file.endsWith('.node') || sharedRoots.some(root => file.startsWith(root)))
    return { kind: 'shared', target: file };
  return { kind: 'file', file };
}

// --- shared modules: one real instance; ESM namespaces get an __esModule view for babel interop ---
const views = new WeakMap();
function esView(ns) {
  let view = views.get(ns);
  if (view) return view;
  view = { __proto__: null };
  for (const key of Reflect.ownKeys(ns)) Object.defineProperty(view, key, { enumerable: true, get: () => ns[key] });
  Object.defineProperty(view, '__esModule', { value: true });
  views.set(ns, view);
  return view;
}
const isNamespace = value => util.types.isModuleNamespaceObject(value);
function sharedRequire(target) {
  const value = realRequire(target);
  return isNamespace(value) ? esView(value) : value;
}
async function sharedImport(target) {
  if (target.endsWith('.node')) return realRequire(target);
  const ns = await import(pathToFileURL(target).href);
  // A native-ESM importer of shared CommonJS sees Node's namespace already; babel importers need __esModule.
  return esView(ns);
}

// --- built-ins ---
const realTimers = process.getBuiltinModule('timers');
const realTimersPromises = process.getBuiltinModule('timers/promises');
const realChild = process.getBuiltinModule('child_process');
const realFs = process.getBuiltinModule('fs');
const realFsPromises = process.getBuiltinModule('fs/promises');
// Relative paths in them resolve against the calling session's cwd.
const sessionFs = withCwd(realFs);
const sessionFsPromises = withCwd(realFsPromises);
const SKIP = new Set(['length', 'name', 'prototype', 'arguments', 'caller']);
function bound(sid, pkg, fn) {
  const wrapped = function (...args) {
    return withSid(sid, pkg, () => (new.target ? Reflect.construct(fn, args) : fn.apply(this, args)));
  };
  for (const key of Reflect.ownKeys(fn))
    if (!SKIP.has(key)) Object.defineProperty(wrapped, key, Reflect.getOwnPropertyDescriptor(fn, key));
  return wrapped;
}
const pick = (mod, names, wrap) =>
  Object.fromEntries(names.filter(n => typeof mod[n] === 'function').map(n => [n, wrap(mod[n])]));
function builtinFor(S, pkg, name) {
  const key = `${pkg}\0${name}`;
  if (S.builtins.has(key)) return S.builtins.get(key);
  const b = bindings(S.sid, pkg);
  const wrap = fn => bound(S.sid, pkg, fn);
  let value;
  switch (name) {
    case 'process':
      value = b.process;
      break;
    case 'console':
      value = b.console;
      break;
    case 'timers':
      value = { ...realTimers, setTimeout: b.setTimeout, setInterval: b.setInterval, setImmediate: b.setImmediate };
      break;
    case 'timers/promises':
      value = {
        ...realTimersPromises,
        ...pick(realTimersPromises, ['setTimeout', 'setInterval', 'setImmediate'], wrap),
      };
      break;
    case 'child_process':
      value = {
        ...realChild,
        ...pick(
          realChild,
          Object.keys(realChild).filter(k => /^(spawn|exec|fork)/.test(k)),
          wrap,
        ),
      };
      break;
    case 'fs/promises':
      value = { ...realFsPromises, ...sessionFsPromises, watch: wrap(sessionFsPromises.watch) };
      break;
    case 'fs':
      value = {
        ...realFs,
        ...sessionFs,
        ...pick(sessionFs, ['watch', 'watchFile', 'unwatchFile'], wrap),
        promises: builtinFor(S, pkg, 'fs/promises'),
      };
      break;
    // The constructor stays callable (new module.constructor(), Module._nodeModulePaths); createRequire is the session's.
    case 'module':
      value = new Proxy(Module, {
        get: (target, k) => (k === 'createRequire' ? from => makeRequire(S, toPath(from)) : Reflect.get(target, k)),
      });
      break;
    // node: prefix: some built-ins (sqlite, test, sea) only exist under it.
    default:
      value = process.getBuiltinModule(`node:${name}`);
  }
  if (value === undefined)
    throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
  S.builtins.set(key, value);
  return value;
}
// process.getBuiltinModule() in extension code: the same built-ins its import and require get (the real ones once
// its session has closed).
hooks.builtinModule = (sid, pkg, id) =>
  typeof id === 'string' && isBuiltin(id) && sessions.has(sid)
    ? builtinFor(sessions.get(sid), pkg, id.replace(/^node:/, ''))
    : process.getBuiltinModule(id);
const toPath = from =>
  from instanceof URL || String(from).startsWith('file:') ? fileURLToPath(from) : path.resolve(String(from));
// import of a built-in: Node's namespace shape (default plus named), seen through babel's __esModule.
function builtinNamespace(S, pkg, name) {
  const key = `ns\0${pkg}\0${name}`;
  if (S.builtins.has(key)) return S.builtins.get(key);
  const value = builtinFor(S, pkg, name);
  const ns = { __proto__: null };
  for (const k of Reflect.ownKeys(value))
    if (typeof k === 'string' && k !== 'default')
      Object.defineProperty(ns, k, { enumerable: true, get: () => value[k] });
  Object.defineProperty(ns, 'default', { enumerable: true, value });
  Object.defineProperty(ns, '__esModule', { value: true });
  S.builtins.set(key, ns);
  return ns;
}

// --- per-session registry ---
const sessions = new Map(); // sid -> registry
export function registry(sid) {
  let S = sessions.get(sid);
  if (!S) {
    S = {
      sid,
      records: new Map(),
      // Every record by file, whichever scope map holds it, for createRequire(from) (recordOf).
      byFile: new Map(),
      evaluated: new Set(),
      requireCache: { __proto__: null },
      builtins: new Map(),
      factories: new Map(),
    };
    sessions.set(sid, S);
  }
  return S;
}
// clearExtensionCache() in this session (its /reload): the next cached loads evaluate the extensions again, and the
// next batch of loads begins by dropping the modules an update changed (begin()).
export function clearFactories(sid) {
  const S = sessions.get(sid);
  if (S) {
    S.factories.clear();
    S.cacheCwd = undefined;
    S.begun = false;
    S.reloading = true;
  }
}
// A session starts a batch of extension loads (as it starts, or on /reload; Pi's extensionsLoading, else the first
// load): a new load epoch, so the batch sees the disk as it is now (transpile-cache.mjs). On a reload, the modules
// the session keeps across reloads (everything not jiti-transformed, as stock Pi keeps them in Node's caches) stay
// only if nothing they were made of changed.
export function begin(sid) {
  const S = registry(sid);
  newEpoch();
  S.begun = true;
  if (S.reloading) {
    S.reloading = false;
    invalidate(S);
  }
}
// Whether rec is not what its file would make now: the file changed (or its package's type did), or a specifier it
// resolved names another file now (a dependency nested, hoisted, added or removed).
function isStale(rec) {
  if (stampOf(rec.file) !== rec.stamp) return true;
  let format, native;
  try {
    ({ format, native } = formatOf(rec.file));
  } catch {
    return true;
  }
  if (format !== rec.format || native !== rec.native) return true;
  for (const [key, was] of rec.links) {
    const at = key.indexOf('\0');
    let now;
    try {
      now = named(resolve(key.slice(at + 1), rec.file, key.slice(0, at)));
    } catch {}
    if (now !== was) return true;
  }
  return false;
}
// Drops S's stale records and every record that reached one, so the next load evaluates them afresh as a new
// process would; the rest keep their state.
function invalidate(S) {
  const stale = new Set();
  for (const rec of S.records.values()) if (rec.status !== 'loading' && isStale(rec)) stale.add(rec);
  for (let grew = stale.size > 0; grew; ) {
    grew = false;
    for (const rec of S.records.values())
      if (!stale.has(rec) && [...rec.deps].some(dep => stale.has(dep))) grew = stale.add(rec);
  }
  for (const rec of stale) {
    if (S.records.get(rec.file) === rec) S.records.delete(rec.file);
    if (S.byFile.get(rec.file) === rec) S.byFile.delete(rec.file);
    if (S.requireCache[rec.file] === rec.module) delete S.requireCache[rec.file];
  }
  return stale.size;
}
export function close(sid) {
  const S = sessions.get(sid);
  if (!S) return undefined;
  const summary = { modules: S.evaluated.size };
  S.records.clear();
  S.byFile.clear();
  S.factories.clear();
  S.builtins.clear();
  for (const k of Object.keys(S.requireCache)) delete S.requireCache[k];
  sessions.delete(sid);
  return summary;
}
export const liveSessions = () => [...sessions.keys()];

// Where a file's record lives: jiti-transformed files in the scope of the extension load that reached them
// (the importer's scope), everything else for the session's lifetime.
const transformed = ({ format, native }) => format === 'esm' && !native;
const scopeOf = (S, file, scope) => (transformed(formatOf(file)) && scope) || S.records;
// file -> the entries of the extensions whose loads reached it, for blaming a stack on an extension. A dependency
// several extensions share (one hoisted zod) names none of them.
const owners = new Map();
const soleOwner = file => {
  const set = owners.get(file);
  return set?.size === 1 ? set.values().next().value : undefined;
};
// Adds `from` to the owners of rec's file and of everything it loaded, until nothing changes.
function claim(rec, from) {
  if (!owners.has(rec.file)) owners.set(rec.file, new Set());
  const set = owners.get(rec.file);
  const size = set.size;
  for (const owner of from) set.add(owner);
  if (set.size > size) for (const dep of rec.deps) claim(dep, from);
}
// The importer `parent` reached `rec`, fresh or already evaluated (a session evaluates CommonJS and JSON once, so a
// second extension's require finds the first one's record): parent's owners own rec and its dependencies too.
function reach(parent, rec) {
  parent?.deps?.add(rec);
  claim(rec, owners.get(parent?.file) ?? [rec.owner]);
}
// Whether the loader evaluated file for session sid's extensions: each session runs its own instance of such a file,
// and a frame in one another session evaluated may be that session's instance.
export const loaded = (file, sid) => sessions.get(sid)?.evaluated.has(file) ?? false;
// The module whose compile or top-level code is running now: what a stall in a cold import is blamed on.
let evaluating;
// A cut-off (host/stall-watch.mjs) runs no finally block, so a run() it interrupts would leave its module set.
export function forgetEvaluating() {
  evaluating = undefined;
}
function newRecord(S, file, parent, records) {
  const m = new Module(file);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const rec = { file, pkg: infoOf(file)?.pkg ?? 'other', ...formatOf(file), module: m, status: 'loading', parent };
  rec.stamp = stampOf(file);
  rec.links = new Map(); // `${mode}\0${spec}` -> what it resolved to (resolveFor)
  rec.scope = transformed(rec) ? records : S.records;
  rec.owner = parent?.owner ?? soleOwner(parent?.file) ?? file;
  rec.deps = new Set();
  reach(parent, rec);
  m.require = makeRequire(S, file, rec);
  records.set(file, rec);
  S.byFile.set(file, rec);
  S.evaluated.add(file);
  S.requireCache[file] = m;
  return rec;
}
function run(S, rec, mode) {
  const m = rec.module;
  const outer = evaluating;
  evaluating = rec;
  try {
    const fn = compile(rec.file, mode)(...bindings(S.sid, rec.pkg).list);
    return fn.call(
      rec.format === 'cjs' ? m.exports : undefined,
      m.exports,
      m.require,
      m,
      rec.file,
      path.dirname(rec.file),
      specifier => importFrom(S, rec, specifier),
      specifier => resolveUrl(rec.file, specifier, rec),
    );
  } finally {
    evaluating = outer;
  }
}

// The extension behind a stack ([{file, line}], innermost first): the innermost frame in a file only one extension
// loaded, else the module being compiled or evaluated. `at` is the innermost frame in any extension's file, a
// shared dependency included. {extension?: its entry file, at?: 'file:line'} or undefined.
export function blame(frames) {
  const known = frames.find(f => owners.has(f.file));
  const at = known && `${known.file}:${known.line}`;
  const sole = frames.find(f => soleOwner(f.file));
  if (sole) return { extension: soleOwner(sole.file), at };
  if (evaluating) return { extension: evaluating.owner, at: at ?? evaluating.file };
  if (at) return { at };
}
function resolveUrl(parent, specifier, rec) {
  const r = resolveFor(rec, specifier, parent, 'import');
  return r.kind === 'builtin' ? `node:${r.name}` : pathToFileURL(r.kind === 'file' ? r.file : r.target).href;
}
const finish = (rec, error) => {
  rec.module.loaded = true;
  if (error) {
    rec.status = 'error';
    rec.error = error;
  } else rec.status = 'done';
};

// require: synchronous; ESM-format files evaluate in sync mode (no top-level await, like Node's require(esm)).
function requireFile(S, file, parent) {
  const records = scopeOf(S, file, parent?.scope);
  let rec = records.get(file);
  if (rec) {
    reach(parent, rec);
    if (rec.status === 'error') throw rec.error;
    return rec.module.exports;
  }
  rec = newRecord(S, file, parent, records);
  try {
    if (rec.format === 'json') rec.module.exports = jsonFor(file);
    else run(S, rec, rec.format === 'cjs' ? 'cjs' : 'sync');
    finish(rec);
  } catch (error) {
    finish(rec, error);
    records.delete(file);
    if (S.byFile.get(file) === rec) S.byFile.delete(file);
    delete S.requireCache[file];
    throw error;
  }
  return rec.module.exports;
}
function makeRequire(S, parentFile, rec) {
  // createRequire(from) hands only the path, so the file's own record is looked up: a dependency it loads is then
  // blamed on the extension that loaded it, not on the package the dependency lives in.
  const parent = () => rec ?? S.byFile.get(parentFile);
  const require = specifier => {
    const r = resolveFor(parent(), specifier, parentFile, 'require');
    if (r.kind === 'builtin') return builtinFor(S, parent()?.pkg ?? infoOf(parentFile)?.pkg ?? 'other', r.name);
    if (r.kind === 'shared') return sharedRequire(r.target);
    return requireFile(S, r.file, parent());
  };
  require.resolve = (specifier, options) => {
    if (options?.paths) return createRequire(parentFile).resolve(specifier, options);
    const r = resolveFor(rec, specifier, parentFile, 'require');
    return r.kind === 'builtin' ? specifier : r.kind === 'file' ? r.file : r.target;
  };
  require.resolve.paths = specifier => createRequire(parentFile).resolve.paths(specifier);
  require.cache = S.requireCache;
  require.extensions = Module._extensions;
  require.main = undefined;
  return require;
}

// import: asynchronous; a module still loading that is an ancestor of the importer is a cycle and yields its
// partial exports (as babel/jiti do), otherwise the importer waits for it.
const isAncestor = (rec, of) => {
  for (let r = of; r; r = r.parent) if (r === rec) return true;
  return false;
};
async function importFile(S, file, parent, scope = parent?.scope) {
  const records = scopeOf(S, file, scope);
  let rec = records.get(file);
  if (rec) {
    reach(parent, rec);
    if (rec.status === 'loading') {
      if (!rec.promise || isAncestor(rec, parent)) return rec;
      await rec.promise;
    }
    if (rec.status === 'error') throw rec.error;
    return rec;
  }
  rec = newRecord(S, file, parent, records);
  try {
    if (rec.format === 'json') rec.module.exports = jsonFor(file);
    else if (rec.format === 'cjs') run(S, rec, 'cjs');
    else {
      // A cold transform is awaited (#56); the record is loading meanwhile, so other importers wait for it. A session
      // closed meanwhile evaluates nothing more: its state is gone, and the module would make it again.
      const transformed = compiling(file);
      rec.promise = transformed
        ? transformed.then(() => {
            if (sessions.get(S.sid) !== S)
              throw Object.assign(new Error(`session closed while ${file} was loading`), {
                code: 'ERR_LIGHT_SESSION_CLOSED',
              });
            return run(S, rec, 'async');
          })
        : run(S, rec, 'async');
      await rec.promise;
      rec.promise = undefined;
    }
    finish(rec);
  } catch (error) {
    finish(rec, error);
    records.delete(file);
    if (S.byFile.get(file) === rec) S.byFile.delete(file);
    delete S.requireCache[file];
    throw error;
  }
  return rec;
}
// What an importer sees of a module record.
function exportsFor(rec, importer) {
  const exports = rec.module.exports;
  if (!importer?.native || rec.format === 'esm') return exports;
  // Node: CommonJS (and JSON) imported from ESM is { default: module.exports, ...named exports }.
  if (rec.nodeView?.source === exports) return rec.nodeView.view;
  const view = { __proto__: null };
  if (rec.format === 'cjs' && exports && (typeof exports === 'object' || typeof exports === 'function')) {
    for (const key of Object.keys(exports))
      if (key !== 'default') Object.defineProperty(view, key, { enumerable: true, get: () => exports[key] });
  }
  Object.defineProperty(view, 'default', { enumerable: true, value: exports });
  Object.defineProperty(view, '__esModule', { value: true });
  rec.nodeView = { source: exports, view };
  return view;
}
async function importFrom(S, importer, specifier) {
  const r = resolveFor(importer, String(specifier), importer.file, 'import');
  if (r.kind === 'builtin') return builtinNamespace(S, importer.pkg, r.name);
  if (r.kind === 'shared') return sharedImport(r.target);
  return exportsFor(await importFile(S, r.file, importer), importer);
}

// Raw CommonJS calling import(): vm.Script's importModuleDynamically. The script is shared, so the session is the
// caller's session context; without one the import goes to Node (shared instance).
setDynamicImport(async (file, specifier) => {
  const sid = sessionOf();
  const S = sid && sessions.get(sid);
  if (!S) return import(resolveUrl(file, specifier));
  const importer = S.records.get(file) ?? { file, pkg: infoOf(file)?.pkg ?? 'other', native: true };
  const value = await importFrom(S, { ...importer, native: true }, specifier);
  const names = Object.keys(value).filter(k => k !== '__esModule');
  if (!names.includes('default')) names.push('default');
  const synthetic = new vm.SyntheticModule(
    names,
    function () {
      for (const n of names) this.setExport(n, n === 'default' && !('default' in value) ? value : value[n]);
    },
    { identifier: `light:${specifier}` },
  );
  await synthetic.link(() => {
    throw new Error('unreachable');
  });
  await synthetic.evaluate();
  return synthetic;
});

// Pi's jiti.import(path) resolves the path first: a package directory ("extensions": ["./"]) means its index.
export const entryOf = extensionPath => fs.realpathSync(fileURLToPath(piJiti.esmResolve(extensionPath)));

// Pi loads a session's extensions one after another, each load awaiting the last: left alone the whole chain (ten
// extensions, 50-100 ms) runs before the event loop takes another turn, so on a shared shard the neighbours' input
// and timers wait it out. A load that finds the thread busy for SLICE_MS since it last gave a turn yields one first,
// so the longest stall is one extension's load. Order and results are untouched. Captured before the session ledger
// and session globals wrap the timers, as in prefetch.mjs.
const { setImmediate } = globalThis;
const SLICE_MS = 8;
let sliceStart = performance.now();
async function sliced() {
  if (performance.now() - sliceStart < SLICE_MS) return;
  await new Promise(resolve => setImmediate(resolve));
  sliceStart = performance.now();
}

// Step 1 of Pi's loader, per session: path -> factory (loader.js loadExtensionModule: jiti.import(path, { default: true })),
// with Pi's factory cache kept per session: cached loads (a cacheToken) hit until the session clears it or its cwd changes.
export async function loadFactory(sid, extensionPath, cacheToken) {
  const S = registry(sid);
  if (!S.begun) begin(sid);
  if (cacheToken && S.cacheCwd !== cacheToken.cwd) {
    S.factories.clear();
    S.cacheCwd = cacheToken.cwd;
  }
  const cached = cacheToken && S.factories.get(extensionPath);
  if (cached) return cached;
  await sliced();
  // A session closed meanwhile loads nothing more: its registry is gone, and the load would make it again.
  if (sessions.get(sid) !== S)
    throw Object.assign(new Error(`session closed before ${extensionPath} was loaded`), {
      code: 'ERR_LIGHT_SESSION_CLOSED',
    });
  const file = entryOf(extensionPath);
  const rec = await importFile(S, file, undefined, new Map());
  const exports = rec.module.exports;
  const factory =
    exports?.__esModule || (exports && typeof exports === 'object' && 'default' in exports)
      ? (exports.default ?? exports)
      : exports;
  if (typeof factory !== 'function')
    throw new Error(`Extension does not export a valid factory function: ${extensionPath}`);
  if (cacheToken) S.factories.set(extensionPath, factory);
  return factory;
}
