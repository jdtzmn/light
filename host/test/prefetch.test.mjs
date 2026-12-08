// Before an extension's loads begin, its static imports are queued as prefetches (#49): the transform pool then works
// on a cold extension's files together instead of one at a time as the loads reach them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { staticImports } from '../isolate/prefetch.mjs';

test('staticImports finds import and re-export statements, not type-only ones or calls', () => {
  const source = `
    import a from './a';
    import { b, c as d } from "./b";
    import * as e from './e';
    import './side';
    export * from './x';
    export { y } from './y';
    export * as ns from './ns';
    import type { T } from './types';
    export type { U } from './types';
    const lazy = () => import('./dynamic');
    const sync = require('./sync');
    const text = "from './nope'";
    import {
      multi,
      line,
    } from './multi';
  `;
  assert.deepEqual(staticImports(source), ['./a', './b', './e', './side', './x', './y', './ns', './multi']);
});

const child = fileURLToPath(new URL('./fixtures/isolate/prefetch-child.mjs', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-prefetch-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const run = () => {
  const result = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--experimental-import-meta-resolve', child],
    { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '', LIGHT_VM_CACHE: dir } },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

test('a cold extension has its static import graph prefetched, and a warm one asks for nothing', () => {
  const cold = run();
  assert.deepEqual(cold.errors, []);
  assert.deepEqual(cold.prefetched, ['a.ts', 'b.ts', 'entry.ts', 'reexport.mjs', 'side.ts']);
  const warm = run();
  assert.deepEqual(warm.errors, []);
  assert.deepEqual(warm.prefetched, []);
});
