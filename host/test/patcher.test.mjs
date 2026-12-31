import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  CopyPatch,
  installPatches,
  installWraps,
  installWrapsOn,
  Patch,
  PATCHES,
  patchFileUrl,
  patchSource,
  SourcePatch,
  verifyPatches,
  WrapPatch,
} from '../patcher/index.mjs';
import { fingerprint } from '../patcher/fingerprint.mjs';

const patch = (fields = {}) =>
  new SourcePatch({
    name: 'answer',
    owner: 'host/x.mjs',
    why: 'a test',
    warning: 'answer drifted',
    file: 'x.js',
    head: 'function answer() {\n',
    preimage: 'function answer() {\n  return 1;\n}\n',
    replacement: 'function answer() {\n  return 2;\n}\n',
    policy: 'fail',
    ...fields,
  });
const source = 'const a = 0;\nfunction answer() {\n  return 1;\n}\nexport { answer };\n';

test('a matching patch replaces its preimage', () => {
  assert.equal(patch().mismatch(source), undefined);
  assert.deepEqual(patchSource(source, [patch()], 'f'), {
    source: source.replace('return 1', 'return 2'),
    drifted: [],
  });
});

test('a missing preimage is a mismatch', () => {
  assert.equal(patch().mismatch('nothing'), 'its first line is not in the file');
  assert.equal(patch({ head: undefined }).mismatch('nothing'), 'not in the file');
});

test('a head or preimage found twice is a mismatch', () => {
  assert.equal(patch().mismatch(source + source), 'its first line occurs 2 times');
  assert.equal(patch({ head: undefined }).mismatch(source + source), 'it occurs 2 times');
});

test('text that diverges after the head says where', () => {
  assert.equal(
    patch().mismatch(source.replace('return 1', 'return 3')),
    'differs from line 2 of the preimage (line 3 of the file): expected "1;\\n}\\n", found "3;\\n}\\nexport { answer };\\n"',
  );
});

test("a 'fail' patch that does not match throws, naming the file, the patch and its owner", () => {
  assert.throws(
    () => patchSource('nothing', [patch()], 'file:///pi/x.js'),
    /^Error: file:\/\/\/pi\/x\.js: answer does not match the text Light patches; Pi changed and host\/x\.mjs needs updating \(its first line is not in the file\)$/,
  );
});

test("a 'degrade' patch that does not match leaves the source as it was and is reported", () => {
  const degrade = patch({ policy: 'degrade' });
  const other = patch({ name: 'zero', head: undefined, preimage: 'const a = 0;', replacement: 'const a = 5;' });
  assert.deepEqual(patchSource(source.replace('return 1', 'return 3'), [degrade, other], 'f'), {
    source: source.replace('return 1', 'return 3').replace('a = 0', 'a = 5'),
    drifted: [degrade],
  });
});

test('every patch is checked before any is applied, and overlapping patches throw', () => {
  // The first replacement adds a second copy of the head, which the original source decides is not a mismatch; it
  // also consumes the second patch's preimage, which would otherwise apply as nothing.
  const first = patch({ replacement: 'function answer() {\n  return 2;\n}\nfunction answer() {\n' });
  const second = patch({ name: 'second', preimage: 'function answer() {\n  return 1;' });
  assert.throws(() => patchSource(source, [first, second], 'f'), /^Error: f: second overlaps an earlier patch/);
});

test('installPatches patches files as they load, with a directory target taking the file that holds its head', async () => {
  const dist = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-pi-patches-')));
  try {
    fs.mkdirSync(path.join(dist, 'chunks'));
    fs.writeFileSync(path.join(dist, 'chunks/a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(dist, 'chunks/b.js'), source);
    fs.writeFileSync(path.join(dist, 'drift.js'), source.replace('return 1', 'return 3'));
    fs.writeFileSync(path.join(dist, 'broken.js'), 'export const broken = true;\n');
    const chunk = patch({ name: 'chunk', file: 'chunks/', policy: 'degrade' });
    const drift = patch({ name: 'drift', file: 'drift.js', policy: 'degrade' });
    const broken = patch({ name: 'broken', file: 'broken.js' });
    const applied = installPatches([chunk, drift, broken], `${pathToFileURL(dist).href}/`);
    const load = file => import(pathToFileURL(path.join(dist, file)).href);
    assert.equal((await load('chunks/a.js')).a, 1);
    assert.equal((await load('chunks/b.js')).answer(), 2);
    assert.equal((await load('drift.js')).answer(), 3);
    await assert.rejects(load('broken.js'), /broken does not match the text Light patches/);
    assert.deepEqual([...applied], ['chunk']);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

test('verifyPatches finds each patch in its file, searching a directory target recursively', () => {
  const dist = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-pi-patches-')));
  try {
    fs.mkdirSync(path.join(dist, 'chunks'));
    fs.writeFileSync(path.join(dist, 'x.js'), source);
    fs.writeFileSync(path.join(dist, 'chunks/a.js'), source);
    fs.writeFileSync(path.join(dist, 'chunks/b.js'), source);
    fs.mkdirSync(path.join(dist, 'bundle/chunks'), { recursive: true });
    fs.writeFileSync(path.join(dist, 'bundle/index.js'), 'export {};\n');
    fs.writeFileSync(path.join(dist, 'bundle/chunks/c.js'), source);
    const url = `${pathToFileURL(dist).href}/`;
    const errors = verifyPatches(
      [patch(), patch({ file: 'chunks/' }), patch({ file: 'bundle/' }), patch({ file: 'gone.js' })],
      url,
    ).map(({ file, error }) => [file.slice(url.length), error]);
    assert.deepEqual(errors, [
      ['x.js', undefined],
      ['chunks/', '2 files hold its first line, not exactly one'],
      ['bundle/chunks/c.js', undefined],
      ['gone.js', 'the file is missing'],
    ]);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

// On a Pi upgrade, scripts/check-pi-patches.mjs --from <old host> shows how each drifted function changed.
test('every declared patch matches the installed Pi, and no function one depends on changed', () => {
  const results = verifyPatches();
  assert.equal(results.length, Object.keys(PATCHES).length);
  for (const { patch, file, error, dependencies } of results) {
    assert.equal(error, undefined, `${patch.name} in ${file}`);
    for (const { ref, declared, found } of dependencies) {
      assert.equal(
        found,
        declared,
        `${patch.name} depends on ${ref}, which changed: review and update its fingerprint`,
      );
    }
  }
});

test('verifyPatches checks what each patch depends on', () => {
  const dist = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-pi-patches-')));
  try {
    fs.writeFileSync(path.join(dist, 'x.js'), source);
    const url = `${pathToFileURL(dist).href}/`;
    const dependsOn = { 'x.js#answer': 'a1b2c3d4e5f6', 'x.js#gone': 'a1b2c3d4e5f6' };
    const [{ error, dependencies }] = verifyPatches([patch({ dependsOn })], url);
    assert.equal(error, undefined);
    assert.deepEqual(dependencies, [
      { ref: 'x.js#answer', declared: 'a1b2c3d4e5f6', found: fingerprint('function answer() {\n  return 1;\n}') },
      { ref: 'x.js#gone', declared: 'a1b2c3d4e5f6', found: undefined },
    ]);
    assert.deepEqual(verifyPatches([patch()], url)[0].dependencies, []);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

test('a copy of part of a Pi function is reviewed when that function changes, and fails when it is gone', () => {
  const dist = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-pi-patches-')));
  try {
    fs.writeFileSync(path.join(dist, 'x.js'), source);
    const url = `${pathToFileURL(dist).href}/`;
    const found = fingerprint('function answer() {\n  return 1;\n}');
    const copy = fields =>
      new CopyPatch({ name: 'answered', owner: 'host/x.mjs', why: 'a test', target: 'x.js#answer', ...fields });
    assert.deepEqual(verifyPatches([copy({ fingerprint: found })], url)[0].dependencies, [
      { ref: 'x.js#answer', declared: found, found },
    ]);
    const [changed] = verifyPatches([copy({ fingerprint: 'a1b2c3d4e5f6' })], url);
    assert.equal(changed.error, undefined);
    assert.deepEqual(changed.dependencies, [{ ref: 'x.js#answer', declared: 'a1b2c3d4e5f6', found }]);
    const [gone] = verifyPatches([copy({ target: 'x.js#asked', fingerprint: found })], url);
    assert.equal(gone.error, 'x.js declares no asked');
    assert.throws(() => verifyPatches([copy({})], url), /does not declare fingerprint/);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

const wrapPatch = (fields = {}) =>
  new WrapPatch({
    name: 'louder',
    owner: 'host/x.mjs',
    why: 'a test',
    warning: 'not louder',
    target: 'x.js#Greeter.greet',
    policy: 'degrade',
    wrap: (greet, { suffix }) =>
      function (...args) {
        return `${greet.apply(this, args)}${suffix}`;
      },
    ...fields,
  });

test('installWraps wraps the target method of a class it is given, passing the context', () => {
  class Greeter {
    greet(name) {
      return `hi ${name}`;
    }
  }
  assert.deepEqual(installWraps([wrapPatch()], { Greeter }, { suffix: '!' }), []);
  assert.equal(new Greeter().greet('pi'), 'hi pi!');
});

test('a wrap patch may wrap several methods alike, each told which it wraps', () => {
  class Greeter {
    greet() {
      return 'hi';
    }
    wave() {
      return 'o/';
    }
  }
  const both = wrapPatch({
    methods: () => ['greet', 'wave'],
    wrap: (original, _context, method) => () => `${method}: ${original()}`,
  });
  installWraps([both], { Greeter });
  assert.deepEqual([new Greeter().greet(), new Greeter().wave()], ['greet: hi', 'wave: o/']);
});

test('wraps installed together apply together: a degrade patch that does not match leaves every method alone', () => {
  class Greeter {
    greet() {
      return 'hi';
    }
  }
  const greet = Greeter.prototype.greet;
  const missing = installWraps([wrapPatch(), wrapPatch({ name: 'gone', target: 'x.js#Greeter.part' })], { Greeter });
  assert.deepEqual(
    missing.map(({ patch, error }) => [patch.name, error]),
    [['gone', 'Greeter has no part']],
  );
  assert.equal(Greeter.prototype.greet, greet);
  assert.equal(installWraps([wrapPatch()], {})[0].error, 'Pi exports no class Greeter');
  assert.equal(installWraps([wrapPatch({ methods: () => [] })], { Greeter })[0].error, 'Greeter has no greet to wrap');
});

test("a 'fail' wrap patch that does not match throws, naming the target, the patch and its owner", () => {
  class Greeter {
    greet() {
      return 'hi';
    }
  }
  const greet = Greeter.prototype.greet;
  assert.throws(
    () =>
      installWraps([wrapPatch(), wrapPatch({ name: 'gone', policy: 'fail', target: 'x.js#Greeter.part' })], {
        Greeter,
      }),
    /^Error: x\.js#Greeter\.part: gone does not match; Pi changed and host\/x\.mjs needs updating \(Greeter has no part\)$/,
  );
  assert.equal(Greeter.prototype.greet, greet);
  assert.throws(() => installWraps([patch()], { Greeter }), /^TypeError: answer is not a WrapPatch$/);
  assert.throws(() => installWraps([wrapPatch({ target: undefined })], { Greeter }), /does not declare target/);
  class Unwrapped extends WrapPatch {}
  assert.throws(() => new Unwrapped().wrap(), /^TypeError: Unwrapped does not implement wrap\(\)/);
});

test('installWrapsOn wraps the methods of one object, leaving its class and other instances alone', () => {
  class Greeter {
    greet(name) {
      return `hi ${name}`;
    }
  }
  const one = new Greeter();
  assert.deepEqual(installWrapsOn([wrapPatch()], one, { suffix: '!' }), []);
  assert.equal(one.greet('pi'), 'hi pi!');
  assert.equal(new Greeter().greet('pi'), 'hi pi');
  assert.equal(installWrapsOn([wrapPatch()], {})[0].error, 'Greeter has no greet');
  assert.equal(installWrapsOn([wrapPatch()], undefined)[0].error, 'there is no Greeter');
  assert.throws(
    () => installWrapsOn([wrapPatch({ policy: 'fail' })], {}),
    /^Error: x\.js#Greeter\.greet: louder does not match; Pi changed and host\/x\.mjs needs updating \(Greeter has no greet\)$/,
  );
});

test("verifyPatches finds a wrap patch's target method declared in Pi's source", () => {
  const dist = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-pi-patches-')));
  try {
    fs.writeFileSync(
      path.join(dist, 'x.js'),
      'export class Greeter {\n    greet() {\n        return "hi";\n    }\n}\n',
    );
    const url = `${pathToFileURL(dist).href}/`;
    const errors = verifyPatches(
      [wrapPatch(), wrapPatch({ target: 'x.js#Greeter.part' }), wrapPatch({ target: 'gone.js#Greeter.greet' })],
      url,
    ).map(({ file, error }) => [file.slice(url.length), error]);
    assert.deepEqual(errors, [
      ['x.js', undefined],
      ['x.js', 'Greeter declares no part'],
      ['gone.js', 'the file is missing'],
    ]);
  } finally {
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

test('Patch is abstract, and a patch must declare what it changes, who relies on it and why', () => {
  assert.throws(() => new Patch(), /^TypeError: Patch is abstract/);
  class Unverifiable extends Patch {}
  assert.throws(() => new Unverifiable().verify(), /^TypeError: Unverifiable does not implement verify\(\)/);
  assert.throws(() => patch({ why: undefined }).assertDeclared(), /^TypeError: patch answer does not declare why$/);
  assert.throws(
    () => patch({ policy: 'degrade', warning: '' }).assertDeclared(),
    /^TypeError: patch answer does not declare warning$/,
  );
  assert.doesNotThrow(() => patch({ warning: undefined }).assertDeclared());
  assert.throws(() => patch({ policy: 'skip' }).assertDeclared(), /has policy "skip", not 'fail' or 'degrade'/);
  assert.throws(() => installPatches([patch({ preimage: undefined })]), /does not declare preimage/);
  assert.throws(() => verifyPatches([patch({ owner: undefined })]), /does not declare owner/);
  assert.throws(() => installPatches([{ name: 'plain' }]), /^TypeError: plain is not a SourcePatch$/);
});

test('every patch in host/patches/ is declared and listed once in PATCHES', async () => {
  const dir = new URL('../patches/', import.meta.url);
  const listed = new Set(Object.values(PATCHES).map(patch => patch.constructor));
  const files = fs.readdirSync(dir).filter(name => !['index.mjs', 'per-session.mjs'].includes(name));
  for (const name of files) {
    const { default: Kind } = await import(new URL(name, dir));
    assert.ok(Kind?.prototype instanceof Patch, `${name} default-exports a Patch`);
    assert.ok(listed.has(Kind), `${name} is listed in host/patches/index.mjs`);
  }
  assert.equal(files.length, listed.size);
  assert.ok(Object.isFrozen(PATCHES));
  for (const [key, patch] of Object.entries(PATCHES)) assert.doesNotThrow(() => patch.assertDeclared(), key);
});

test("the extensionsLoading patch hands Pi's own path resolution to the host, and degrades when Pi's loader drifts", () => {
  const patch = PATCHES.extensionsLoading;
  const loader = fs.readFileSync(new URL(patchFileUrl(patch)), 'utf8');
  const patched = patchSource(loader, [patch], 'loader.js');
  assert.deepEqual(patched.drifted, []);
  assert.match(
    patched.source,
    /const resolvedCwd = cacheToken\?\.cwd \?\? resolvePath\(cwd\);\n {4}try \{ globalThis\[Symbol\.for\("light\.extensionsLoading"\)\]\?\.\(paths, p => resolvePath\(p, resolvedCwd\)\); \} catch \{ \}\n/,
  );
  const drifted = loader.replace('const warnings = [];', 'const warnings = [];\n    const spare = 1;');
  assert.notEqual(drifted, loader);
  assert.deepEqual(patchSource(drifted, [patch], 'loader.js'), { source: drifted, drifted: [patch] });
});
