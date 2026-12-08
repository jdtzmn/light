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
    const entries = fs
      .readdirSync(cache)
      .filter(name => name.endsWith('.js'))
      .map(name => fs.readFileSync(path.join(cache, name), 'utf8'));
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

// Runs `body` in a fresh host process (transform.mjs reads its environment at load) and returns its stdout.
const inHost = (env, body) =>
  execFileSync(
    process.execPath,
    [
      ...REQUIRED_NODE_FLAGS,
      '--no-warnings',
      '--input-type=module',
      '-e',
      `const t = await import(${JSON.stringify(new URL('../isolate/transform.mjs', import.meta.url).href)}); ${body}`,
    ],
    { env: { ...process.env, NODE_OPTIONS: '', ...env }, encoding: 'utf8' },
  );

const assertPrivateDefault = home => {
  const expected =
    process.platform === 'darwin'
      ? path.join(home, 'Library/Caches/light/vm-cache')
      : path.join(home, 'xdg/light/vm-cache');
  assert.equal(fs.statSync(expected).mode & 0o777, 0o700);
};

test('without an absolute LIGHT_VM_CACHE the cache is a private per-user directory, not /tmp', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'light-home-'));
  try {
    const env = { HOME: home, XDG_CACHE_HOME: path.join(home, 'xdg') };
    for (const explicit of [undefined, '', 'relative/cache']) {
      fs.rmSync(path.join(home, 'xdg'), { recursive: true, force: true });
      fs.rmSync(path.join(home, 'Library'), { recursive: true, force: true });
      inHost({ ...env, LIGHT_VM_CACHE: explicit }, '');
      assertPrivateDefault(home);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('entries unused for 30 days are pruned, used ones are refreshed, the sweep runs once a day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-prune-'));
  try {
    const day = 24 * 3600;
    const age = (name, days) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'x');
      const when = Date.now() / 1000 - days * day;
      fs.utimesSync(file, when, when);
      return file;
    };
    const stale = age('stale.js', 40);
    const fresh = age('fresh.js', 1);
    inHost({ LIGHT_VM_CACHE: dir }, '');
    assert.ok(!fs.existsSync(stale));
    assert.ok(fs.existsSync(fresh));
    // Within a day of the last sweep nothing more goes.
    const again = age('again.js', 40);
    inHost({ LIGHT_VM_CACHE: dir }, "console.log('')");
    assert.ok(fs.existsSync(again));
    // A hit on an old entry refreshes it, so the next sweep keeps it.
    const old = age('old.js', 20);
    inHost({ LIGHT_VM_CACHE: dir }, `console.log(t.cacheHit(${JSON.stringify(old)}))`);
    assert.ok(Date.now() - fs.statSync(old).mtimeMs < day * 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a new TRANSFORM_FORMAT misses every older entry, the same format hits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-format-'));
  try {
    const keys = JSON.parse(
      inHost(
        { LIGHT_VM_CACHE: dir },
        `const key = (file, format) => t.cachePath(file, 'export {}', true, format);
        console.log(JSON.stringify([key('/x/a.ts'), key('/y/a.ts', t.TRANSFORM_FORMAT), key('/x/a.ts', t.TRANSFORM_FORMAT + 1)]));`,
      ),
    );
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[0], keys[2]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Runs compile(file, 'async') in a fresh host process and reports how many times the host read the file's source.
const compileInHost = (cache, file) =>
  JSON.parse(
    execFileSync(
      process.execPath,
      [
        ...REQUIRED_NODE_FLAGS,
        '--no-warnings',
        '--input-type=module',
        '-e',
        `import fs from 'node:fs';
        let reads = 0;
        const read = fs.readFileSync;
        fs.readFileSync = (p, ...rest) => { if (p === ${JSON.stringify(file)}) reads++; return read(p, ...rest); };
        const { compile } = await import(${JSON.stringify(cacheModule)});
        const text = compile(${JSON.stringify(file)}, 'async')().toString();
        console.log(JSON.stringify({ reads, text }));`,
      ],
      { env: { ...process.env, NODE_OPTIONS: '', LIGHT_VM_CACHE: cache }, encoding: 'utf8' },
    ),
  );

test('a file the manifest knows is neither read nor hashed, and one changed in place is (#49)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-manifest-'));
  try {
    const cache = path.join(dir, 'cache');
    const file = path.join(dir, 'version.ts');
    fs.writeFileSync(file, 'export const version: string = "1.2.3";\n');
    assert.equal(compileInHost(cache, file).reads, 1); // a miss: transformed, and learned
    assert.ok(fs.readdirSync(cache).some(name => /^manifest-.*\.json$/.test(name)));
    const warm = compileInHost(cache, file);
    assert.equal(warm.reads, 0);
    assert.match(warm.text, /1\.2\.3/);

    // Same size, same mtime (as npm's tarballs have for every file): only ctime says it changed.
    const { atime, mtime } = fs.statSync(file);
    fs.writeFileSync(file, 'export const version: string = "1.2.4";\n');
    fs.utimesSync(file, atime, mtime);
    const changed = compileInHost(cache, file);
    assert.equal(changed.reads, 1);
    assert.match(changed.text, /1\.2\.4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
