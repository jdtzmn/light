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
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { NAMES } from './session-globals.mjs';
import { TS, cacheHit, cachePath, readHit, transformToCache } from './transform.mjs';

// jiti's hasESMSyntax (dist/jiti.cjs): decides whether a .js file without type:module needs the transform.
const ESM_SYNTAX =
  /(?:[\s;]|^)(?:import[\s\w*,{}]*from|import\s*["'*{]|export\b\s*(?:[*{]|default|class|type|function|const|var|let|async function)|import\.meta\b)/m;

// What is on disk decides what runs (#170): every cache below that holds a file's source, or what was made of it,
// holds it with the file's stamp, and gives it back only while the file still has that stamp. A stamp is the file's
// inode, size and modification and change times (ns), read once per load epoch: Light starts one as a session
// begins to load its extensions, or loads them again on /reload, so a batch of loads sees one view of the disk and
// pays one stat per file, while the next batch sees whatever an update put there since. The per-file facts (type,
// format) and vm-loader.mjs's resolutions last one epoch. Code stays shared across sessions: a file that did not
// change keeps its one compiled function; one that did gets a new one, and the old one lives on only in the sessions
// that ran it.
let stamps = new Map(); // file -> stamp, this epoch
const epochListeners = [];
export function stampOf(file) {
  let stamp = stamps.get(file);
  if (stamp === undefined) {
    try {
      const s = fs.statSync(file, { bigint: true });
      stamp = `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    } catch {
      stamp = 'missing';
    }
    stamps.set(file, stamp);
  }
  return stamp;
}
export function newEpoch() {
  stamps = new Map();
  typeCache.clear();
  formats.clear();
  for (const listener of epochListeners) listener();
}
export const onEpoch = listener => epochListeners.push(listener);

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

const sources = new Map(); // file -> { stamp, text }
export function readSource(file) {
  const stamp = stampOf(file);
  let source = sources.get(file);
  if (source?.stamp !== stamp) {
    source = { stamp, text: fs.readFileSync(file, 'utf8') };
    sources.set(file, source);
  }
  return source.text;
}

// JSON: parsed once; each session gets its own objects and arrays (modules may mutate them) over the same strings,
// which are immutable, so a 5 MiB string value (pi-hashline-edit-pro anchor-table.json) is not copied per session.
const jsonValues = new Map(); // file -> { stamp, value }
const copyJson = value =>
  Array.isArray(value)
    ? value.map(copyJson)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, copyJson(v)]))
      : value;
export function jsonFor(file) {
  const stamp = stampOf(file);
  let json = jsonValues.get(file);
  if (json?.stamp !== stamp) {
    json = { stamp, value: JSON.parse(readSource(file)) };
    jsonValues.set(file, json);
    sources.delete(file);
  }
  return copyJson(json.value);
}

// 'json' | 'node' | 'esm' | 'cjs'; native: Node itself would load it as ESM (.mjs, type:module .js), which decides
// how it sees CommonJS dependencies (Node's interop, not babel's).
const formats = new Map(); // file -> format, this epoch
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

// Cache misses are transformed in child processes (transform.mjs says why), up to POOL_SIZE at a time. import() awaits
// the child (compiling() below), so other sessions keep running while a large extension transforms (#56); require() is
// synchronous, so compile() blocks in Atomics.wait until a child has written the entry, and the relay takes it before
// any queued import, so a require() never waits out queued imports. prefetch.mjs queues the transforms an extension's
// static imports will need before they are asked for (#49); the relay starts those largest first and behind the
// loads that wait. The relay worker and the children start on the first miss and stop once misses stop for IDLE_MS, so
// an idle host carries neither. When the transform process fails, the host warns on its stderr (lightd's log) and the next miss starts a
// fresh one. A failure that may be the file's own doing (no reply in TRANSFORM_TIMEOUT_MS, or the process killed by
// a signal, as the OOM killer does) fails that load: retrying a huge bundle in the host could take the whole shard
// down. The same failure of a prefetch (#49) is not a load's: it is not counted, and is remembered, by the cache
// entry's name (so by the file's content), to fail the load that asks for the file the same way, at once. Any other failure (cannot start, exits) transforms that file in the host; after MAX_FAILURES failures in a
// row the host transforms everything itself, as before #41. A relay worker that dies fails every request it holds,
// as one failure.
// LIGHT_TEST_TRANSFORM_IDLE_MS shortens it for tests that wait for the relay to stop.
const IDLE_MS = Number(process.env.LIGHT_TEST_TRANSFORM_IDLE_MS) || 5000;
// Three children cover the work: the files that matter are one huge bundle and many small ones (#49). LIGHT_TRANSFORM_
// WORKERS overrides it (1 is the single child of before #49).
const POOL_SIZE = Math.max(1, Math.min(Number(process.env.LIGHT_TRANSFORM_WORKERS) || 3, 8));
// pi-native.js (7 MB, billion-context) takes ~10 s on a loaded machine; allow 12 times that before giving up.
const TRANSFORM_TIMEOUT_MS = 120_000;
// A require() gives up on a relay that has not taken its request by then: one that cannot start, for instance.
const RELAY_START_MS = 10_000;
// Captured before the session ledger wraps them (ledger.mjs), so no session owns the idle timer or the yield after
// an awaited transform; the child gets the host's environment, not the environment of the session whose load needed
// the transform.
const { setTimeout, clearTimeout, setImmediate } = globalThis;
// The host's own async context, taken as the host starts: the relay, its port and its idle timer start in it, so
// none of them keeps the store of the session whose load first needed a transform, and with it the closed session.
export const inHost = AsyncLocalStorage.snapshot();
const writeSync = fs.writeSync;
const hostEnv = { ...process.env };
const MAX_FAILURES = 3;
let relay; // { port, waiting: Map id -> { file, resolve(counted reply), prefetch } for awaited requests, idle }
let lastId = 0;
let failures = 0;
let lastDeath; // the relay death the last failure came from, if any

function startRelay() {
  const { port1, port2 } = new MessageChannel();
  let worker;
  try {
    worker = new Worker(new URL('./transform-relay.mjs', import.meta.url), {
      env: hostEnv,
      // Not the host's flags: some (--input-type) stop a worker from loading its file, and a relay that fails
      // to start is only noticed when the host's wait times out.
      execArgv: [],
      workerData: { port: port2, env: hostEnv, timeout: TRANSFORM_TIMEOUT_MS, workers: POOL_SIZE },
      transferList: [port2],
    });
  } catch (error) {
    // Thrown synchronously, e.g. for NODE_OPTIONS a worker rejects; the transform process cannot run either.
    port1.close();
    return { failed: error.message };
  }
  worker.unref();
  const r = { port: port1, waiting: new Map() };
  port1.on('message', reply => settle(r, reply));
  port1.unref(); // referenced only while an import awaits a reply
  // A relay that dies takes the requests it holds with it; that is its failure, not their files'.
  worker.on('error', error => relay === r && stopRelay(error.message));
  worker.on('exit', code => relay === r && stopRelay(`relay exited with code ${code}`));
  return r;
}

// -> the failure, for requests that were waiting on the relay.
function stopRelay(reason) {
  const r = relay;
  relay = undefined;
  clearTimeout(r.idle);
  r.port.close(); // the relay kills the child, reaps it and ends (transform-relay.mjs)
  const failure = { failed: reason, death: {} };
  for (const [id, waiting] of r.waiting) waiting.resolve(delivered(waiting, { id, ...failure }));
  return failure;
}

// With no request left, the relay stops after IDLE_MS.
function idle(r) {
  if (relay !== r || r.waiting.size) return;
  r.port.unref();
  clearTimeout(r.idle);
  r.idle = inHost(() => setTimeout(stopRelay, IDLE_MS)).unref();
}

function settle(r, reply) {
  const waiting = r.waiting.get(reply.id);
  if (waiting) {
    r.waiting.delete(reply.id);
    waiting.resolve(delivered(waiting, reply));
  }
  // One nobody waits for is a synchronous transform's whose importer a cut-off ended (host/stall-watch.mjs).
  idle(r);
}

function post(request, done) {
  if (!relay) {
    const started = inHost(startRelay);
    if (started.failed) return started;
    relay = started;
  }
  clearTimeout(relay.idle);
  relay.port.postMessage({ id: ++lastId, done, request });
  return { r: relay, id: lastId };
}

// -> the counted reply.
function transformOutOfProcess(request) {
  const done = new Int32Array(new SharedArrayBuffer(8));
  const sent = post(request, done);
  if (sent.failed) return counted(request.file, sent);
  const { r, id } = sent;
  // The relay times each transform and takes this one next, so only a broken relay outlasts the transform in
  // progress and this one, plus time to start their children. One that never takes the request fails sooner.
  const start = performance.now();
  for (let waited = 0; Atomics.load(done, 0) === 0; waited = performance.now() - start) {
    const reason =
      waited > 2 * (TRANSFORM_TIMEOUT_MS + 10_000)
        ? 'no reply from the relay'
        : waited > RELAY_START_MS && Atomics.load(done, 1) === 0 && 'the relay did not take the request';
    if (reason) return counted(request.file, stopRelay(`${reason} in ${Math.round(waited / 1000)} s`));
    Atomics.wait(done, 0, 0, 100);
  }
  // Replies to imports queued ahead of this request go to their importers, counted in order.
  let reply = receiveMessageOnPort(r.port).message;
  while (reply.id !== id) {
    settle(r, reply);
    reply = receiveMessageOnPort(r.port).message;
  }
  idle(r);
  return counted(request.file, reply);
}

// -> a promise of the counted reply.
function transformAwaited(request) {
  const sent = post(request);
  if (sent.failed) return Promise.resolve(counted(request.file, sent));
  const { r, id } = sent;
  r.port.ref();
  const prefetching = request.priority === 'prefetch';
  return Object.assign(
    new Promise(resolve => r.waiting.set(id, { file: request.file, resolve, prefetch: prefetching })),
    { id },
  );
}

// What a load makes of the reply to its request is counted; a prefetch's is only reported (until a load waits for it).
function delivered({ file, prefetch }, reply) {
  if (!prefetch || !reply.failed) return counted(file, reply);
  writeSync(2, `light: transform process failed (${reply.failed}) while prefetching ${file}\n`);
  return { ...reply, prefetch: true };
}

// Counts a reply towards MAX_FAILURES and reports a failure, once per transform however many loads wait on it, and
// once per relay death however many transforms it took with it.
function counted(file, reply) {
  // Concurrent imports may hear back after the failures that sent everything to the host.
  if (reply.error || failures >= MAX_FAILURES) return reply;
  if (reply.uncounted) {
    writeSync(2, `light: transform process failed (${reply.failed}); transforming ${file} in the host\n`);
    return reply;
  }
  if (!reply.failed) {
    failures = 0;
    return reply;
  }
  const again = reply.death !== undefined && reply.death === lastDeath;
  lastDeath = reply.death;
  if (!again) failures++;
  const last = !again && failures === MAX_FAILURES ? '; transforming in the host from now on' : '';
  if (reply.fatal)
    writeSync(2, `light: transform process failed (${reply.failed}) on ${file}; failing that load${last}\n`);
  else writeSync(2, `light: transform process failed (${reply.failed}); transforming ${file} in the host${last}\n`);
  return reply;
}

// What one load makes of a counted reply: the cache entry, or undefined to transform in the host. Each load throws
// its own error, so sessions never share one, with the stack of `site`, captured where the load asked.
function entry(file, reply, site) {
  if (reply.error) throw rethrown(reply.error, site);
  if (reply.fatal)
    throw Object.assign(
      new Error(
        `transform process failed (${reply.failed}) on ${file}${reply.prefetch ? ' while prefetching it' : ''}`,
      ),
      { code: 'ERR_LIGHT_TRANSFORM' },
    );
  return reply.cached;
}

// The child's error (Pi's report of broken extension source, or a failed read or write), thrown from here.
function rethrown({ name, message, props }, site) {
  const error = Object.assign(
    new (globalThis[name]?.prototype instanceof Error ? globalThis[name] : Error)(message),
    props,
  );
  if (error.name !== name) error.name = name;
  error.stack = `${error}${site.stack.slice(site.stack.indexOf('\n'))}`;
  return error;
}
const stackHere = caller => {
  const site = {};
  Error.captureStackTrace(site, caller);
  return site;
};

function transform(file, source, async) {
  const cached = cachePath(file, source, async);
  const hit = readHit(cached);
  if (hit !== undefined) return hit;
  if (failures < MAX_FAILURES) {
    const failed = failedPrefetches.size && failedPrefetch(cachePath(file, source, true));
    if (failed) entry(file, failed, stackHere(transform));
    // The child reads the file again; should it have changed since, the reply names the entry for what it read.
    const written = entry(file, transformOutOfProcess({ file, async, size: source.length }), stackHere(transform));
    if (written) return fs.readFileSync(written, 'utf8');
  }
  return transformToCache(file, source, async).code;
}

// For import(): undefined when compile(file, 'async') would not transform, else a promise that settles once it is
// compiled (or rejects with the load's error). Importers of the same source share one transform, keyed like the
// cache entry, so a changed file is never handed an older transform. The compile runs in its own macrotask, apart
// from the module's evaluation, so neither adds to the other's block on the host thread.
const awaited = new Map(); // cache entry -> { promise of the counted reply, id of its request }
// Prefetches that failed as a load would not be retried (see above): cache entry (async mode) -> the failure's reason.
// Bounded by the files an extension set can hold.
const failedPrefetches = new Map();
const failedPrefetch = cached => {
  const reason = failedPrefetches.get(cached);
  return reason && { failed: reason, fatal: true, prefetch: true };
};
// Asks for the transform of `file` (async mode) unless the cache holds it or a request for it is out already.
function requestTransform(file, source, priority) {
  const cached = cachePath(file, source, true);
  if (cacheHit(cached)) return { cached, hit: true };
  let request = awaited.get(cached);
  const failed = !request && failedPrefetch(cached);
  if (failed) return { cached, hit: false, reply: Promise.resolve(failed) };
  if (!request) {
    const reply = transformAwaited({ file, async: true, priority, size: source.length });
    request = { reply: reply.finally(() => awaited.delete(cached)), id: reply.id };
    awaited.set(cached, request);
  } else if (!priority && request.id !== undefined && relay) {
    // A load now waits for what was only prefetched: it goes ahead of the prefetches still queued.
    relay.port.postMessage({ boost: request.id });
    const waiting = relay.waiting.get(request.id);
    if (waiting) waiting.prefetch = false; // a failure is now the load's: counted, and fails it
  }
  return { cached, hit: false, ...request };
}

// Queues the transform of `file` ahead of its import, unless the cache holds it. -> whether it missed.
export function prefetch(file, source) {
  if (failures >= MAX_FAILURES || isCompiled(file, 'async')) return false;
  const request = requestTransform(file, source, 'prefetch');
  // Remembers a failure a load could not recover from, so the load fails without running it again.
  request.reply?.then(reply => reply.fatal && reply.prefetch && failedPrefetches.set(request.cached, reply.failed));
  return !request.hit && !failedPrefetches.has(request.cached);
}

export function compiling(file) {
  if (failures >= MAX_FAILURES || isCompiled(file, 'async')) return;
  // The stamp of the source transformed: should the file change while the transform runs, the code compiled from it
  // is the old file's, and the next compile of the new one makes its own.
  const stamp = stampOf(file);
  const source = readSource(file);
  const { hit, reply } = requestTransform(file, source);
  if (hit) return;
  // Captured now: once the reply is in, the import's frames are gone.
  const site = stackHere(compiling);
  return reply.then(async reply => {
    const written = entry(file, reply, site);
    if (isCompiled(file, 'async', stamp)) return; // another importer's
    const code = written ? fs.readFileSync(written, 'utf8') : transformToCache(file, source, true).code;
    compile(file, 'async', code, stamp);
    await new Promise(resolve => setImmediate(resolve));
  });
}

let dynamicImport = () => {
  throw new Error('vm-loader: no dynamic import handler');
};
export function setDynamicImport(fn) {
  dynamicImport = fn;
}

// mode: 'async' (ESM imported), 'sync' (ESM required), 'cjs'. Returns outer(...NAMES values) -> module function
// (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve). `transformed` is code made from the
// file as it was at `stamp`.
const compiled = new Map(); // `${mode}\0${file}` -> { stamp, outer }
const isCompiled = (file, mode, stamp = stampOf(file)) => compiled.get(`${mode}\0${file}`)?.stamp === stamp;
export function compile(file, mode, transformed, stamp = stampOf(file)) {
  const key = `${mode}\0${file}`;
  const hit = compiled.get(key);
  if (hit?.stamp === stamp) return hit.outer;
  let outer;
  let code = transformed ?? readSource(file);
  if (mode !== 'cjs' && transformed === undefined) code = transform(file, code, mode === 'async');
  if (code.startsWith('#!')) code = `//${code}`;
  // The module function is parenthesized, as in jiti, so V8 compiles it with the script rather than lazily on its
  // first call: one pass over the source instead of two, and the larger share of the work leaves evaluation (#56).
  const source = `(function (${NAMES.join(', ')}) { return (${mode === 'async' ? 'async ' : ''}function (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve) {${code}\n}); })`;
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
  compiled.set(key, { stamp, outer });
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
