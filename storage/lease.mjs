import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';

export function denied(message) {
  return Object.assign(new Error(`Light session storage: ${message}`), { code: 'LIGHT_STORAGE_DENIED' });
}

export function sameInode(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

export function inspect(path) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function privateDirectory(path) {
  const stats = inspect(path);
  if (!stats?.isDirectory() || stats.uid !== BigInt(process.getuid()) || stats.mode & 0o077n) {
    throw denied('expected an owner-only real directory');
  }
  return stats;
}

function privateLeaseFile(path) {
  const stats = inspect(path);
  if (!stats?.isFile() || stats.nlink !== 1n || stats.uid !== BigInt(process.getuid()) || stats.mode & 0o077n) {
    throw denied('expected an owner-only regular lease file with one link');
  }
  return stats;
}

export function acquireSlotLease(root) {
  if (!isMainThread || !['darwin', 'linux'].includes(process.platform) || !root || !isAbsolute(root)) {
    throw denied('a dedicated macOS/Linux host requires an absolute LIGHT_STORAGE_ROOT');
  }
  const supplied = resolve(root);
  const rootStats = privateDirectory(supplied);
  const canonicalRoot = realpathSync.native(supplied);
  const leaseFile = join(canonicalRoot, '.lease.sqlite');
  if (!inspect(leaseFile)) {
    try {
      closeSync(openSync(leaseFile, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const leaseStats = privateLeaseFile(leaseFile);
  const db = new DatabaseSync(leaseFile, { timeout: 0 });
  try {
    // Keep a rollback-journal exclusive transaction open in the actual writer.
    db.exec('BEGIN EXCLUSIVE');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') {
      throw denied('lease database is not in rollback-journal DELETE mode');
    }
    const directory = join(canonicalRoot, 'sessions');
    if (!inspect(directory)) mkdirSync(directory, { mode: 0o700 });
    const directoryStats = privateDirectory(directory);
    function assertHeld() {
      if (
        !sameInode(rootStats, privateDirectory(canonicalRoot)) ||
        !sameInode(leaseStats, privateLeaseFile(leaseFile)) ||
        !sameInode(directoryStats, privateDirectory(directory))
      ) {
        throw denied('the slot or its lease was replaced');
      }
    }
    assertHeld();
    return { db, directory, directoryStats, assertHeld };
  } catch (error) {
    db.close();
    if ((error.errcode & 0xff) === 5 || (error.errcode & 0xff) === 6) {
      throw Object.assign(new Error('Light session storage: slot already has a writer'), {
        code: 'LIGHT_STORAGE_BUSY',
      });
    }
    throw error;
  }
}
