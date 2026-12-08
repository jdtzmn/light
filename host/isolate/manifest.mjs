// Which cache entry holds a file's transform, by what stat says about the file instead of by its content: a warm start
// then neither reads nor hashes the source of the files it already transformed (#49). The entry is still named by
// content (transform.mjs cachePath), so the manifest is only a shortcut: a file whose signature differs, or whose entry
// is gone, takes the content path and the manifest learns the new entry.
//
// The signature is mtime, ctime, size and inode. mtime and size alone are not enough: npm tarballs carry one fixed
// mtime for every file, so an in-place update of a same-sized file (a version string) would keep both. ctime moves on
// every write or replace and cannot be set back, so such a file misses and is hashed.
//
// A file edited within RACY_MS of its last status change is not recorded: on a filesystem with coarse timestamps a
// second edit in the same tick would keep the signature (git's "racily clean" case), so it is hashed until it settles.
//
// One file per transform version (jiti and TRANSFORM_FORMAT), so a release that transforms differently never reads
// another's entries. Hosts merge their new records into it on write (temp + rename); one that loses a race only
// re-hashes those files next time. Whatever the file holds is untrusted: only records of the right shape are kept.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CACHE_DIR, JITI_VERSION, TOUCH_MS, TRANSFORM_FORMAT, swept } from './transform.mjs';

// Captured before the session ledger wraps timers (ledger.mjs): no session owns the flush.
const { setTimeout } = globalThis;
const FLUSH_MS = 500;
const RACY_MS = 2000;
export const manifestPath = (format = TRANSFORM_FORMAT) =>
  path.join(
    CACHE_DIR,
    `manifest-${crypto.createHash('sha256').update(`${JITI_VERSION}\0${format}`).digest('hex').slice(0, 16)}.json`,
  );
const MANIFEST = manifestPath();

const valid = record =>
  Array.isArray(record) &&
  typeof record[0] === 'string' &&
  typeof record[1] === 'string' &&
  record[1] === path.basename(record[1]);

const read = () => {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  } catch {
    return {}; // none yet, or one torn by a crash: relearned
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter(([, record]) => valid(record)));
};

let known; // `${async}\0${file}` -> [signature, entry name]
let fresh = {}; // what this host learned, not yet written
const dropped = new Set(); // records of swept entries, not yet removed from the file
let timer;
function load() {
  if (known) return known;
  known = read();
  try {
    const stat = fs.statSync(MANIFEST);
    if (Date.now() - stat.mtimeMs > TOUCH_MS) fs.utimesSync(MANIFEST, new Date(), new Date()); // a used manifest is not pruned
  } catch {}
  // The sweep removed entries unused for a month; their records go too.
  if (swept)
    for (const [key, [, name]] of Object.entries(known))
      if (!fs.existsSync(path.join(CACHE_DIR, name))) {
        delete known[key];
        dropped.add(key);
        timer ??= setTimeout(flush, FLUSH_MS).unref();
      }
  return known;
}

export function flush() {
  timer = undefined;
  const merged = { ...read(), ...fresh };
  for (const key of dropped) if (!(key in fresh)) delete merged[key];
  fresh = {};
  dropped.clear();
  const temp = `${MANIFEST}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(merged));
    fs.renameSync(temp, MANIFEST);
  } catch {} // read-only or full disk: the manifest is an optimization
}
process.on('exit', () => {
  if (timer) flush();
});

export function signature(file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat && `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
}

// The entry path the manifest holds for this file as `signature` found it, or undefined.
export function lookup(file, async, signature) {
  const record = load()[`${async}\0${file}`];
  return record?.[0] === signature ? path.join(CACHE_DIR, path.basename(record[1])) : undefined;
}

export function record(file, async, signature, entry) {
  if (Date.now() - Number(signature.split(':')[1]) < RACY_MS) return;
  const key = `${async}\0${file}`;
  const value = [signature, path.basename(entry)];
  if (load()[key]?.[0] === signature && known[key][1] === value[1]) return;
  known[key] = fresh[key] = value;
  timer ??= setTimeout(flush, FLUSH_MS).unref();
}
