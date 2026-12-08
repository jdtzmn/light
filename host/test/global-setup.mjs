// Each run starts with an empty transform cache of its own: a warm one left by earlier runs hides what a session's
// first transform does (a cold cache is what CI has).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function globalSetup() {
  process.env.LIGHT_VM_CACHE = mkdtempSync(join(tmpdir(), 'light-vm-cache-'));
}

export function globalTeardown() {
  rmSync(process.env.LIGHT_VM_CACHE, { recursive: true, force: true });
}
