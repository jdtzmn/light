// Per-session extension module registry: code shared (transpile-cache.mjs), state private. Light owns Pi's step 1
// (path -> factory); Pi's unchanged step 2 (loadExtensionFromFactory / extensionFactories) runs the factory.
// Linker rules, per import/require from a module the session evaluated:
//   Node built-ins carrying process state -> per-(session, package) shims built on session-globals.mjs / ledger.mjs;
//     other built-ins shared.
//   Pi's alias table (captured from Pi's own jiti instance) and anything under Pi's install -> the SHARED real module,
//     so objects crossing into Pi are Pi's classes.
//   .node addons -> shared (process.dlopen loads once per process anyway).
//   Everything else (the extension and its node_modules) -> evaluated once per session in its registry.
// Interop follows the importer: native-ESM files (.mjs, type:module .js) see CommonJS the way Node does
// ({ default: module.exports, ...names }); jiti-transpiled files (TS, ESM-syntax .js) get module.exports (babel).
import fs from 'node:fs';
import Module, { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import util from 'node:util';
import vm from 'node:vm';
import { als } from './instrument.mjs';
import { withSid } from './ledger.mjs';
import { bindings } from './session-globals.mjs';
import { compile, formatOf, readSource, setDynamicImport, stats as codeStats } from './transpile-cache.mjs';

const realRequire = createRequire(import.meta.url);
export const stats = { sharedImports: {}, unsupported: [], cjsDynamicImports: 0, cjsDynamicImportsWithoutSession: 0, resolveFallbacks: 0, cycles: 0 };
const note = (kind, detail) => { if (stats.unsupported.length < 200) stats.unsupported.push({ kind, detail }); };

let aliases = []; // [key, target] longest first
let sharedRoots = [];
let infoOf = () => undefined;
export function configure({ aliasTable, shared, info }) {
  aliases = Object.entries(aliasTable).sort((a, b) => b[0].length - a[0].length);
  sharedRoots = shared.flatMap(root => [...new Set([root, fs.realpathSync(root)])]).map(root => `${root.replace(/\/$/, '')}/`);
  if (info) infoOf = info;
}

// Pi's jiti alias table (core/extensions/loader.js getAliases(), module-private): read it from the `require` jiti
// hands a TypeScript extension that Pi's own loader evaluates.
export async function captureAliases(loadExtensions, dir) {
  const probe = path.join(dir, 'light-alias-probe.ts');
  fs.writeFileSync(probe, 'export default function (pi: unknown) { (globalThis as any).__lightAliases = (require as any).options?.alias; }\n');
  const loaded = await loadExtensions([probe], dir);
  const table = globalThis.__lightAliases;
  delete globalThis.__lightAliases;
  if (!table) throw new Error(`could not capture Pi's alias table: ${JSON.stringify(loaded.errors)}`);
  return table;
}

// --- resolution (session independent, cached) ---
const TRY_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
// package.json "imports" ('#src/*': './src/*') whose target lacks an extension: Node rejects it, jiti tries extensions.
function subpathImport(spec, parent) {
  for (let dir = path.dirname(parent); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const pj = path.join(dir, 'package.json');
    if (!exists(pj)) continue;
    const imports = JSON.parse(fs.readFileSync(pj, 'utf8')).imports ?? {};
    for (const [key, target] of Object.entries(imports)) {
      const t = typeof target === 'string' ? target : target?.import ?? target?.node ?? target?.default;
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
  const candidates = [base, ...TRY_EXTENSIONS.map(e => base + e), ...TRY_EXTENSIONS.map(e => path.join(base, `index${e}`))];
  // jiti and TypeScript: './x.js' may name './x.ts'.
  const js = /\.(c|m)?js$/.exec(base);
  if (js) candidates.push(...['.ts', '.tsx', '.mts', '.cts'].map(e => base.slice(0, -js[0].length) + e));
  return candidates.find(c => fs.existsSync(c) && fs.statSync(c).isFile());
}
const exists = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const resolutions = new Map();
// -> { kind: 'builtin', name } | { kind: 'shared', target } | { kind: 'file', file }
export function resolve(spec, parent, mode) {
  const key = `${mode}\0${parent}\0${spec}`;
  let r = resolutions.get(key);
  if (r) return r;
  r = resolveUncached(spec, parent, mode);
  resolutions.set(key, r);
  return r;
}
function resolveUncached(spec, parent, mode) {
  if (spec.startsWith('node:') || isBuiltin(spec)) return { kind: 'builtin', name: spec.replace(/^node:/, '') };
  const alias = aliases.find(([k]) => spec === k || spec.startsWith(`${k}/`));
  if (alias) return { kind: 'shared', target: alias[1] + spec.slice(alias[0].length) };
  if (spec.startsWith('file:')) spec = fileURLToPath(spec);
  // Relative paths: stat candidates first; Node's resolver reads process.cwd() for every miss (error message).
  let file = spec.startsWith('.') || path.isAbsolute(spec) ? tolerant(spec, parent) : undefined;
  if (file && file !== path.resolve(path.dirname(parent), spec)) stats.resolveFallbacks++;
  const viaImport = () => { const u = import.meta.resolve(spec, pathToFileURL(parent).href); return u.startsWith('file:') ? fileURLToPath(u) : undefined; };
  const viaRequire = () => createRequire(parent).resolve(spec);
  if (!file) for (const attempt of mode === 'import' ? [viaImport, viaRequire] : [viaRequire, viaImport]) {
    try { file = attempt(); if (file && exists(file)) break; file = undefined; } catch { file = undefined; }
  }
  if (!file) { file = tolerant(spec, parent); if (file) stats.resolveFallbacks++; }
  if (!file) throw Object.assign(new Error(`Cannot find module '${spec}' imported from ${parent}`), { code: 'ERR_MODULE_NOT_FOUND' });
  file = fs.realpathSync(file);
  if (file.endsWith('.node') || sharedRoots.some(root => file.startsWith(root))) return { kind: 'shared', target: file };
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
  stats.sharedImports[target] = (stats.sharedImports[target] ?? 0) + 1;
  const value = realRequire(target);
  return isNamespace(value) ? esView(value) : value;
}
async function sharedImport(target, native) {
  stats.sharedImports[target] = (stats.sharedImports[target] ?? 0) + 1;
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
const SKIP = new Set(['length', 'name', 'prototype', 'arguments', 'caller']);
function bound(sid, pkg, fn) {
  const wrapped = function (...args) { return withSid(sid, pkg, () => (new.target ? Reflect.construct(fn, args) : fn.apply(this, args))); };
  for (const key of Reflect.ownKeys(fn)) if (!SKIP.has(key)) Object.defineProperty(wrapped, key, Reflect.getOwnPropertyDescriptor(fn, key));
  return wrapped;
}
const pick = (mod, names, wrap) => Object.fromEntries(names.filter(n => typeof mod[n] === 'function').map(n => [n, wrap(mod[n])]));
function builtinFor(S, pkg, name) {
  const key = `${pkg}\0${name}`;
  if (S.builtins.has(key)) return S.builtins.get(key);
  const b = bindings(S.sid, pkg);
  const wrap = fn => bound(S.sid, pkg, fn);
  let value;
  switch (name) {
    case 'process': value = b.process; break;
    case 'console': value = b.console; break;
    case 'timers': value = { ...realTimers, setTimeout: b.setTimeout, setInterval: b.setInterval, setImmediate: b.setImmediate }; break;
    case 'timers/promises': value = { ...realTimersPromises, ...pick(realTimersPromises, ['setTimeout', 'setInterval', 'setImmediate'], wrap) }; break;
    case 'child_process': value = { ...realChild, ...pick(realChild, Object.keys(realChild).filter(k => /^(spawn|exec|fork)/.test(k)), wrap) }; break;
    case 'fs/promises': value = { ...realFsPromises, watch: wrap(realFsPromises.watch) }; break;
    case 'fs': value = { ...realFs, ...pick(realFs, ['watch', 'watchFile', 'unwatchFile'], wrap), promises: builtinFor(S, pkg, 'fs/promises') }; break;
    // The constructor stays callable (new module.constructor(), Module._nodeModulePaths); createRequire is the session's.
    case 'module': value = new Proxy(Module, { get: (target, k) => (k === 'createRequire' ? from => makeRequire(S, toPath(from)) : Reflect.get(target, k)) }); break;
    // node: prefix: some built-ins (sqlite, test, sea) only exist under it.
    default: value = process.getBuiltinModule(`node:${name}`);
  }
  if (value === undefined) throw Object.assign(new Error(`No such built-in module: ${name}`), { code: 'ERR_UNKNOWN_BUILTIN_MODULE' });
  S.builtins.set(key, value);
  return value;
}
const toPath = from => (from instanceof URL || String(from).startsWith('file:') ? fileURLToPath(from) : path.resolve(String(from)));
// import of a built-in: Node's namespace shape (default plus named), seen through babel's __esModule.
function builtinNamespace(S, pkg, name) {
  const key = `ns\0${pkg}\0${name}`;
  if (S.builtins.has(key)) return S.builtins.get(key);
  const value = builtinFor(S, pkg, name);
  const ns = { __proto__: null };
  for (const k of Reflect.ownKeys(value)) if (typeof k === 'string' && k !== 'default') Object.defineProperty(ns, k, { enumerable: true, get: () => value[k] });
  Object.defineProperty(ns, 'default', { enumerable: true, value });
  Object.defineProperty(ns, '__esModule', { value: true });
  S.builtins.set(key, ns);
  return ns;
}

// --- per-session registry ---
const sessions = new Map(); // sid -> registry
export function registry(sid) {
  let S = sessions.get(sid);
  if (!S) sessions.set(sid, S = { sid, records: new Map(), requireCache: { __proto__: null }, builtins: new Map(), evaluated: 0, byPkg: {} });
  return S;
}
export function close(sid) {
  const S = sessions.get(sid);
  if (!S) return undefined;
  const summary = { modules: S.records.size, byPkg: S.byPkg };
  S.records.clear();
  S.builtins.clear();
  for (const k of Object.keys(S.requireCache)) delete S.requireCache[k];
  sessions.delete(sid);
  return summary;
}
export const liveSessions = () => [...sessions.keys()];

function newRecord(S, file, parent) {
  const m = new Module(file);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const rec = { file, pkg: infoOf(file)?.pkg ?? 'other', ...formatOf(file), module: m, status: 'loading', parent };
  m.require = makeRequire(S, file, rec);
  S.records.set(file, rec);
  S.requireCache[file] = m;
  S.byPkg[rec.pkg] = (S.byPkg[rec.pkg] ?? 0) + 1;
  return rec;
}
function run(S, rec, mode) {
  S.evaluated++;
  const m = rec.module;
  const fn = compile(rec.file, mode)(...bindings(S.sid, rec.pkg).list);
  return fn.call(rec.format === 'cjs' ? m.exports : undefined, m.exports, m.require, m, rec.file, path.dirname(rec.file), specifier => importFrom(S, rec, specifier), specifier => resolveUrl(rec.file, specifier));
}
function resolveUrl(parent, specifier) {
  const r = resolve(specifier, parent, 'import');
  return r.kind === 'builtin' ? `node:${r.name}` : pathToFileURL(r.kind === 'file' ? r.file : r.target).href;
}
const finish = (rec, error) => {
  rec.module.loaded = true;
  if (error) { rec.status = 'error'; rec.error = error; } else rec.status = 'done';
};

// require: synchronous; ESM-format files evaluate in sync mode (no top-level await, like Node's require(esm)).
function requireFile(S, file, parent) {
  let rec = S.records.get(file);
  if (rec) {
    if (rec.status === 'error') throw rec.error;
    if (rec.status === 'loading') stats.cycles++;
    return rec.module.exports;
  }
  rec = newRecord(S, file, parent);
  try {
    if (rec.format === 'json') rec.module.exports = JSON.parse(readSource(file));
    else run(S, rec, rec.format === 'cjs' ? 'cjs' : 'sync');
    finish(rec);
  } catch (error) { finish(rec, error); S.records.delete(file); delete S.requireCache[file]; throw error; }
  return rec.module.exports;
}
function makeRequire(S, parentFile, rec) {
  const require = specifier => {
    const r = resolve(specifier, parentFile, 'require');
    if (r.kind === 'builtin') return builtinFor(S, rec?.pkg ?? infoOf(parentFile)?.pkg ?? 'other', r.name);
    if (r.kind === 'shared') return sharedRequire(r.target);
    return requireFile(S, r.file, rec);
  };
  require.resolve = (specifier, options) => {
    if (options?.paths) return createRequire(parentFile).resolve(specifier, options);
    const r = resolve(specifier, parentFile, 'require');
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
const isAncestor = (rec, of) => { for (let r = of; r; r = r.parent) if (r === rec) return true; return false; };
async function importFile(S, file, parent) {
  let rec = S.records.get(file);
  if (rec) {
    if (rec.status === 'loading') {
      if (!rec.promise || isAncestor(rec, parent)) { stats.cycles++; return rec; }
      await rec.promise;
    }
    if (rec.status === 'error') throw rec.error;
    return rec;
  }
  rec = newRecord(S, file, parent);
  try {
    if (rec.format === 'json') rec.module.exports = JSON.parse(readSource(file));
    else if (rec.format === 'cjs') run(S, rec, 'cjs');
    else { rec.promise = run(S, rec, 'async'); await rec.promise; rec.promise = undefined; }
    finish(rec);
  } catch (error) { finish(rec, error); S.records.delete(file); delete S.requireCache[file]; throw error; }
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
    for (const key of Object.keys(exports)) if (key !== 'default') Object.defineProperty(view, key, { enumerable: true, get: () => exports[key] });
  }
  Object.defineProperty(view, 'default', { enumerable: true, value: exports });
  Object.defineProperty(view, '__esModule', { value: true });
  rec.nodeView = { source: exports, view };
  return view;
}
async function importFrom(S, importer, specifier) {
  const r = resolve(String(specifier), importer.file, 'import');
  if (r.kind === 'builtin') return builtinNamespace(S, importer.pkg, r.name);
  if (r.kind === 'shared') return sharedImport(r.target);
  return exportsFor(await importFile(S, r.file, importer), importer);
}

// Raw CommonJS calling import(): vm.Script's importModuleDynamically. The script is shared, so the session is the
// caller's AsyncLocalStorage context; without one the import goes to Node (shared instance).
setDynamicImport(async (file, specifier) => {
  stats.cjsDynamicImports++;
  const sid = als.getStore()?.session;
  const S = sid && sessions.get(sid);
  if (!S) {
    stats.cjsDynamicImportsWithoutSession++;
    note('cjs import() without session', `${file} -> ${specifier}`);
    return import(resolveUrl(file, specifier));
  }
  const importer = S.records.get(file) ?? { file, pkg: infoOf(file)?.pkg ?? 'other', native: true };
  const value = await importFrom(S, { ...importer, native: true }, specifier);
  const names = Object.keys(value).filter(k => k !== '__esModule');
  if (!names.includes('default')) names.push('default');
  const synthetic = new vm.SyntheticModule(names, function () { for (const n of names) this.setExport(n, n === 'default' && !('default' in value) ? value : value[n]); }, { identifier: `light:${specifier}` });
  await synthetic.link(() => { throw new Error('unreachable'); });
  await synthetic.evaluate();
  return synthetic;
});

// Step 1 of Pi's loader, per session: path -> factory (loader.js loadExtensionModule: jiti.import(path, { default: true })).
export async function loadFactory(sid, extensionPath) {
  const S = registry(sid);
  const file = fs.realpathSync(extensionPath);
  const rec = await importFile(S, file, undefined);
  const exports = rec.module.exports;
  const factory = exports?.__esModule || (exports && typeof exports === 'object' && 'default' in exports) ? exports.default ?? exports : exports;
  if (typeof factory !== 'function') throw new Error(`Extension does not export a valid factory function: ${extensionPath}`);
  return factory;
}

export function sessionStats(sid) {
  const S = sessions.get(sid);
  return S && { modules: S.records.size, evaluated: S.evaluated, byPkg: S.byPkg };
}
export { codeStats };
