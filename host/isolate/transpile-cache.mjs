// Code shared: one compiled function per (file, mode) for the whole process. Sessions call it to get their own
// closures, so bytecode lives on the shared SharedFunctionInfos and only module state is per session.
//   ESM syntax / TypeScript: transformed ONCE with the transform jiti uses for Pi's loader (jiti/dist/babel.cjs,
//     same options as jiti's transform(): interopDefault, ts, async), cached in memory and on disk by content hash.
//     async mode (import): static imports become `await jitiImport(spec)`; sync mode (require of ESM): `require(spec)`.
//   CommonJS: the raw source, wrapped like Node's CJS wrapper.
// The wrapper takes the session's shadowed globals (session-globals.mjs NAMES) as an outer function's parameters, so
// declarations in the module body may still shadow them.
// vm.SourceTextModule is not used for code: V8 does not share module bytecode across module instances, while
// vm.Script functions share it (docs/benchmarks/shared-isolate-vm-loader-2026-12-02.md). The one exception mirrors
// jiti: transformed code the transform leaves module syntax in (`import.meta.main`) is a SyntaxError in a script, so
// jiti evaluates `export default <wrapper>` as a module instead; here that module is evaluated once per process and
// its wrapper shared like a script's.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { NAMES } from './session-globals.mjs';

// The jiti Pi itself depends on, so the transform matches what Pi's loader would produce.
const piRequire = createRequire(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
const jitiRoot = path.resolve(path.dirname(piRequire.resolve('jiti')), '..');
const babel = piRequire(path.join(jitiRoot, 'dist/babel.cjs'));
const JITI_VERSION = JSON.parse(fs.readFileSync(path.join(jitiRoot, 'package.json'), 'utf8')).version;
export const CACHE_DIR = process.env.LIGHT_VM_CACHE ?? '/tmp/light-vm-cache';
fs.mkdirSync(CACHE_DIR, { recursive: true });

// jiti's hasESMSyntax (dist/jiti.cjs): decides whether a .js file without type:module needs the transform.
const ESM_SYNTAX =
  /(?:[\s;]|^)(?:import[\s\w*,{}]*from|import\s*["'*{]|export\b\s*(?:[*{]|default|class|type|function|const|var|let|async function)|import\.meta\b)/m;
const TS = /\.(?:ts|mts|cts|tsx)$/;

const typeCache = new Map(); // dir -> package.json type
function packageType(dir) {
  if (typeCache.has(dir)) return typeCache.get(dir);
  let type;
  const manifest = path.join(dir, 'package.json');
  if (fs.existsSync(manifest)) {
    try {
      type = JSON.parse(fs.readFileSync(manifest, 'utf8')).type ?? 'commonjs';
    } catch {
      type = 'commonjs';
    }
  } else type = path.dirname(dir) === dir ? 'commonjs' : packageType(path.dirname(dir));
  typeCache.set(dir, type);
  return type;
}

const sources = new Map();
export function readSource(file) {
  let text = sources.get(file);
  if (text === undefined) {
    text = fs.readFileSync(file, 'utf8');
    sources.set(file, text);
  }
  return text;
}

// JSON: parsed once; each session gets its own objects and arrays (modules may mutate them) over the same strings,
// which are immutable, so a 5 MiB string value (pi-hashline-edit-pro anchor-table.json) is not copied per session.
const jsonValues = new Map();
const copyJson = value =>
  Array.isArray(value)
    ? value.map(copyJson)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyJson(v)]))
      : value;
export function jsonFor(file) {
  if (!jsonValues.has(file)) {
    jsonValues.set(file, JSON.parse(readSource(file)));
    sources.delete(file);
  }
  return copyJson(jsonValues.get(file));
}

// 'json' | 'node' | 'esm' | 'cjs'; native: Node itself would load it as ESM (.mjs, type:module .js), which decides
// how it sees CommonJS dependencies (Node's interop, not babel's).
const formats = new Map();
export function formatOf(file) {
  let f = formats.get(file);
  if (f) return f;
  const ext = path.extname(file);
  if (ext === '.json') f = { format: 'json', native: false };
  else if (ext === '.node') f = { format: 'node', native: false };
  else if (ext === '.mjs') f = { format: 'esm', native: true };
  else if (ext === '.cjs') f = { format: 'cjs', native: false };
  else if (ext === '.cts')
    f = { format: 'esm', native: false }; // TS syntax still needs the transform; require semantics via sync mode
  else if (TS.test(file)) f = { format: 'esm', native: false };
  else if (packageType(path.dirname(file)) === 'module') f = { format: 'esm', native: true };
  else f = { format: ESM_SYNTAX.test(readSource(file)) ? 'esm' : 'cjs', native: false };
  formats.set(file, f);
  return f;
}

function transform(file, source, async) {
  // Keyed by content, so a reinstall or upgrade with unchanged files starts warm. The transform reads the path for
  // TypeScript (by extension), names the file's basename in its inline source map, and inlines
  // import.meta.url/dirname/filename as literals, so those sources keep the whole path.
  const where = source.includes('import.meta') ? file : path.basename(file);
  const key = crypto
    .createHash('sha256')
    .update(`jiti-babel ${JITI_VERSION}\0${async}\0${where}\0${source}`)
    .digest('hex');
  const cached = path.join(CACHE_DIR, `${key}.js`);
  if (fs.existsSync(cached)) return fs.readFileSync(cached, 'utf8');
  const out = babel({ source, filename: file, ts: TS.test(file), async, interopDefault: true });
  if (out.error) throw out.error;
  // Write-then-rename: another host process may read the same cache entry concurrently.
  const temp = `${cached}.${process.pid}.tmp`;
  fs.writeFileSync(temp, out.code);
  fs.renameSync(temp, cached);
  return out.code;
}

let dynamicImport = () => {
  throw new Error('vm-loader: no dynamic import handler');
};
export function setDynamicImport(fn) {
  dynamicImport = fn;
}

// mode: 'async' (ESM imported), 'sync' (ESM required), 'cjs'. Returns outer(...NAMES values) -> module function
// (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve).
const compiled = new Map();
export function compile(file, mode) {
  const key = `${mode}\0${file}`;
  let outer = compiled.get(key);
  if (outer) return outer;
  let code = readSource(file);
  if (mode !== 'cjs') code = transform(file, code, mode === 'async');
  if (code.startsWith('#!')) code = `//${code}`;
  const source = `(function (${NAMES.join(', ')}) { return ${mode === 'async' ? 'async ' : ''}function (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve) {${code}\n}; })`;
  // Raw CommonJS may still use import(): the session comes from the caller (vm-loader.mjs).
  const importModuleDynamically = (specifier, _script, attributes) => dynamicImport(file, specifier, attributes);
  let script;
  try {
    script = new vm.Script(source, { filename: file, importModuleDynamically });
  } catch (error) {
    if (mode === 'sync' && /await is only valid/.test(error.message))
      throw Object.assign(new Error(`require() of ES module with top-level await: ${file}`), {
        code: 'ERR_REQUIRE_ASYNC_MODULE',
      });
    if (mode !== 'async' || error.name !== 'SyntaxError') throw error;
    outer = moduleWrapper(file, source, importModuleDynamically);
  }
  outer ??= script.runInThisContext();
  compiled.set(key, outer);
  // The script keeps its source for Function.prototype.toString; JSON text stays for per-session parses.
  sources.delete(file);
  return outer;
}

// jiti's fallback for a SyntaxError in async mode (jiti.cjs evalModule): import `export default <wrapper>` as a
// module. Its import.meta is what Node gives the file itself, with main false: an extension is never the entry point.
function moduleWrapper(file, source, importModuleDynamically) {
  const url = pathToFileURL(file).href;
  const wrapper = new vm.SourceTextModule(`export default ${source}`, {
    identifier: url,
    importModuleDynamically,
    initializeImportMeta(meta) {
      Object.assign(meta, {
        url,
        filename: file,
        dirname: path.dirname(file),
        main: false,
        resolve: specifier => import.meta.resolve(specifier, url),
      });
    },
  });
  wrapper.linkRequests([]);
  wrapper.instantiate();
  wrapper.evaluate(); // no imports and no top-level await: done synchronously
  return wrapper.namespace.default;
}
