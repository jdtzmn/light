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
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { NAMES } from './session-globals.mjs';
import { TS, cachePath, transformToCache } from './transform.mjs';

// jiti's hasESMSyntax (dist/jiti.cjs): decides whether a .js file without type:module needs the transform.
const ESM_SYNTAX =
  /(?:[\s;]|^)(?:import[\s\w*,{}]*from|import\s*["'*{]|export\b\s*(?:[*{]|default|class|type|function|const|var|let|async function)|import\.meta\b)/m;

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

// Cache misses are transformed in a child process (transform.mjs says why), one at a time: compile() blocks until
// the child has written the entry, so sessions loading at once queue on the host thread and never race on a file.
// The relay worker and the child start on the first miss and stop once misses stop for IDLE_MS, so an idle host
// carries neither. When the transform process fails, the host warns on its stderr (lightd's log) and the next miss
// starts a fresh one. A failure that may be the file's own doing (no reply in TRANSFORM_TIMEOUT_MS, or the process
// killed by a signal, as the OOM killer does) fails that load: retrying a huge bundle in the host could take the whole
// shard down. Any other failure (cannot start, exits) transforms that file in the host; after MAX_FAILURES failures in
// a row the host transforms everything itself, as before #41.
const IDLE_MS = 5000;
// pi-native.js (7 MB, billion-context) takes ~10 s on a loaded machine; allow 12 times that before giving up.
const TRANSFORM_TIMEOUT_MS = 120_000;
// Captured before the session ledger wraps them (ledger.mjs), so no session owns the idle timer; the child gets
// the host's environment, not the environment of the session whose load needed the transform.
const { setTimeout, clearTimeout } = globalThis;
const writeSync = fs.writeSync;
const hostEnv = { ...process.env };
const MAX_FAILURES = 3;
let relay;
let failures = 0;

function stopRelay() {
  clearTimeout(relay.idle);
  relay.port.close(); // the relay kills the child, reaps it and ends (transform-relay.mjs)
  relay = undefined;
}

function transformOutOfProcess(request) {
  if (!relay) {
    const { port1, port2 } = new MessageChannel();
    try {
      const worker = new Worker(new URL('./transform-relay.mjs', import.meta.url), {
        env: hostEnv,
        // Not the host's flags: some (--input-type) stop a worker from loading its file, and a relay that fails
        // to start is only noticed when the host's wait times out.
        execArgv: [],
        workerData: { port: port2, env: hostEnv },
        transferList: [port2],
      });
      worker.unref();
    } catch (error) {
      // Thrown synchronously, e.g. for NODE_OPTIONS a worker rejects; the transform process cannot run either.
      port1.close();
      return { failed: error.message };
    }
    relay = { port: port1 };
  }
  clearTimeout(relay.idle);
  const done = new Int32Array(new SharedArrayBuffer(4));
  relay.port.postMessage({ done, request });
  const reply =
    Atomics.wait(done, 0, 0, TRANSFORM_TIMEOUT_MS) === 'timed-out'
      ? { failed: `no reply in ${TRANSFORM_TIMEOUT_MS / 1000} s`, fatal: true }
      : receiveMessageOnPort(relay.port).message;
  if (reply.failed) stopRelay();
  else relay.idle = setTimeout(stopRelay, IDLE_MS).unref();
  return reply;
}

// The child's error (Pi's report of broken extension source, or a failed read or write), thrown from here.
function rethrown({ name, message, props }) {
  const error = Object.assign(
    new (globalThis[name]?.prototype instanceof Error ? globalThis[name] : Error)(message),
    props,
  );
  if (error.name !== name) error.name = name;
  Error.captureStackTrace(error, transform);
  return error;
}

function transform(file, source, async) {
  const cached = cachePath(file, source, async);
  if (fs.existsSync(cached)) return fs.readFileSync(cached, 'utf8');
  if (failures < MAX_FAILURES) {
    // The child reads the file again; should it have changed since, the reply names the entry for what it read.
    const reply = transformOutOfProcess({ file, async });
    if (reply.error) throw rethrown(reply.error);
    if (!reply.failed) {
      failures = 0;
      return fs.readFileSync(reply.cached, 'utf8');
    }
    const last = ++failures === MAX_FAILURES ? '; transforming in the host from now on' : '';
    if (reply.fatal) {
      writeSync(2, `light: transform process failed (${reply.failed}) on ${file}; failing that load${last}\n`);
      throw Object.assign(new Error(`transform process failed (${reply.failed}) on ${file}`), {
        code: 'ERR_LIGHT_TRANSFORM',
      });
    }
    writeSync(2, `light: transform process failed (${reply.failed}); transforming ${file} in the host${last}\n`);
  }
  return transformToCache(file, source, async).code;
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
