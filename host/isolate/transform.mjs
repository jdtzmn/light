// The jiti/babel transform behind transpile-cache.mjs, writing its result into the on-disk cache. It runs in
// transform-child.mjs, a separate process: a 7 MB bundle grows the transforming process by ~1.4 GB that V8 frees but
// never hands back to the OS (#41), so the host itself only reads the cache. In the host it runs only as a fallback.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The jiti Pi itself depends on, so the transform matches what Pi's loader would produce.
const piRequire = createRequire(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')));
const jitiRoot = path.resolve(path.dirname(piRequire.resolve('jiti')), '..');
const JITI_VERSION = JSON.parse(fs.readFileSync(path.join(jitiRoot, 'package.json'), 'utf8')).version;
export const TS = /\.(?:ts|mts|cts|tsx)$/;
const CACHE_DIR = process.env.LIGHT_VM_CACHE ?? '/tmp/light-vm-cache';
fs.mkdirSync(CACHE_DIR, { recursive: true });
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

// Where the transform of this exact source lives in the cache. Keyed by content, so a reinstall or upgrade with
// unchanged files starts warm. The transform reads the path for TypeScript (by extension), names the file's basename
// in its inline source map, and inlines import.meta.url/dirname/filename as literals, so those sources keep the whole
// path.
export function cachePath(file, source, async) {
  const where = source.includes('import.meta') ? file : path.basename(file);
  const key = crypto
    .createHash('sha256')
    .update(`jiti-babel ${JITI_VERSION}\0${async}\0${where}\0${source}`)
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
