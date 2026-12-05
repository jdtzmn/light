// The on-disk transform cache is keyed by content: the same file at a new install path is transformed once.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { REQUIRED_NODE_FLAGS } from '../isolate/index.mjs';

const cacheModule = new URL('../isolate/transpile-cache.mjs', import.meta.url).href;

test('the same file at two paths is transformed once, unless it reads import.meta', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-transpile-'));
  try {
    const cache = path.join(dir, 'cache');
    const files = [];
    for (const install of ['one', 'two']) {
      fs.mkdirSync(path.join(dir, install));
      for (const [name, source] of [
        ['plain.ts', 'export const answer: number = 42;\n'],
        ['meta.ts', 'export const where: string = import.meta.url;\n'],
      ]) {
        files.push(path.join(dir, install, name));
        fs.writeFileSync(files.at(-1), source);
      }
    }
    const program = `const { compile } = await import(${JSON.stringify(cacheModule)});
      for (const file of ${JSON.stringify(files)}) compile(file, 'async');`;
    execFileSync(process.execPath, [...REQUIRED_NODE_FLAGS, '--no-warnings', '--input-type=module', '-e', program], {
      env: { ...process.env, NODE_OPTIONS: '', LIGHT_VM_CACHE: cache },
    });
    const entries = fs.readdirSync(cache).map(name => fs.readFileSync(path.join(cache, name), 'utf8'));
    assert.equal(entries.filter(code => code.includes('42')).length, 1);
    // import.meta.url is inlined as each file's own URL.
    const metas = entries.filter(code => code.includes('where'));
    assert.equal(metas.length, 2);
    for (const install of ['one', 'two'])
      assert.ok(
        metas.some(code => code.includes(`/${install}/meta.ts`)),
        install,
      );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
