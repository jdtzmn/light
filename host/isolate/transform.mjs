// The jiti/babel transform behind transpile-cache.mjs, writing its result into the on-disk cache. It runs in
// transform-child.mjs, a separate process: a 7 MB bundle grows the transforming process by ~1.4 GB that V8 frees but
// never hands back to the OS (#41), so the host itself only reads the cache. In the host it runs only as a fallback.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The jiti Pi itself depends on, so the transform matches what Pi's loader would produce.
const piRequire = createRequire(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
const jitiRoot = path.resolve(path.dirname(piRequire.resolve('jiti')), '..');
export const JITI_VERSION = JSON.parse(fs.readFileSync(path.join(jitiRoot, 'package.json'), 'utf8')).version;
export const TS = /\.(?:ts|mts|cts|tsx)$/;
// lightd passes the directory (src/lib.rs vm_cache_dir); this default only serves a host started without it.
// A per-user directory outside the install tree: the installer replaces share/light, and entries are keyed by content,
// so daemons and hosts of different Light versions can share it.
const defaultCacheDir = () =>
  path.join(
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library/Caches')
      : (process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache')),
    'light/vm-cache',
  );
// An empty or relative LIGHT_VM_CACHE counts as unset, as in lightd (src/lib.rs vm_cache_dir).
export const CACHE_DIR = path.isAbsolute(process.env.LIGHT_VM_CACHE ?? '')
  ? process.env.LIGHT_VM_CACHE
  : defaultCacheDir();
fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 });
// Nothing else evicts entries, and every extension or Pi update leaves its old ones behind: an entry unused for
// PRUNE_MS goes. A hit refreshes its mtime (cacheHit), at most once per TOUCH_MS, so a used entry stays and a read costs
// no write. The sweep runs at most once per PRUNE_EVERY_MS across hosts, tracked by a marker's mtime.
export const PRUNE_MS = 30 * 24 * 3600_000;
export const TOUCH_MS = 24 * 3600_000;
const PRUNE_EVERY_MS = 24 * 3600_000;
// Returns whether this call swept.
export function pruneCache(dir = CACHE_DIR, now = Date.now()) {
  const marker = path.join(dir, '.pruned');
  try {
    if (now - fs.statSync(marker).mtimeMs < PRUNE_EVERY_MS) return false;
  } catch {}
  fs.writeFileSync(marker, '');
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.js') && !/^manifest-.*\.json$/.test(name)) continue;
    const entry = path.join(dir, name);
    try {
      if (now - fs.statSync(entry).mtimeMs > PRUNE_MS) fs.rmSync(entry, { force: true });
    } catch {}
  }
  return true;
}
// A transform killed between write and rename leaves `<entry>.<pid>.tmp`; drop those whose writer is gone (another
// host may be writing its own right now).
for (const name of fs.readdirSync(CACHE_DIR)) {
  const pid = Number(/\.(\d+)\.tmp$/.exec(name)?.[1]);
  if (!pid) continue;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') fs.rmSync(path.join(CACHE_DIR, name), { force: true });
  }
}
// Whether this host swept the cache at load (manifest.mjs then drops the entries of what was swept).
export let swept = false;
try {
  swept = pruneCache();
} catch {} // a cache that cannot be swept still works

// Whether the cache holds `entry`; a hit keeps it from being pruned.
export function cacheHit(entry) {
  const stat = fs.statSync(entry, { throwIfNoEntry: false });
  if (!stat) return false;
  if (Date.now() - stat.mtimeMs > TOUCH_MS) {
    try {
      const now = new Date();
      fs.utimesSync(entry, now, now);
    } catch {}
  }
  return true;
}

// Bump when Light's own transform changes (options, post-processing) without a jiti bump: the cache outlives releases.
export const TRANSFORM_FORMAT = 1;

// The code of `entry` if the cache holds it, else undefined: another host's prune may remove it after the stat.
export function readHit(entry) {
  if (!cacheHit(entry)) return;
  try {
    return fs.readFileSync(entry, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// Where the transform of this exact source lives in the cache. Keyed by content, so a reinstall or upgrade with
// unchanged files starts warm. The transform reads the path for TypeScript (by extension), names the file's basename
// in its inline source map, and inlines import.meta.url/dirname/filename as literals, so those sources keep the whole
// path.
export function cachePath(file, source, async, format = TRANSFORM_FORMAT) {
  const where = source.includes('import.meta') ? file : path.basename(file);
  const key = crypto
    .createHash('sha256')
    .update(`jiti-babel ${JITI_VERSION}\0${format}\0${async}\0${where}\0${source}`)
    .digest('hex');
  return path.join(CACHE_DIR, `${key}.js`);
}

let babel;
// Transforms `source` into its cache entry and returns the entry's path and code; throws Pi's error for broken
// source.
export function transformToCache(file, source, async) {
  const cached = cachePath(file, source, async);
  babel ??= piRequire(path.join(jitiRoot, 'dist/babel.cjs'));
  const out = babel({ source, filename: file, ts: TS.test(file), async, interopDefault: true });
  if (out.error) {
    // Thrown as Pi's jiti throws it: babel.cjs describes the error in out.code as `exports.__JITI_ERROR__ = {...}`.
    const { filename, line, column, code, message } = JSON.parse(out.code.slice(out.code.indexOf('=') + 1));
    throw new Error(`${code}: ${message} \n ${filename}:${line}:${column}`);
  }
  // Write-then-rename: another host process may read the same cache entry concurrently.
  const temp = `${cached}.${process.pid}.tmp`;
  fs.writeFileSync(temp, out.code);
  fs.renameSync(temp, cached);
  return { cached, code: out.code };
}
