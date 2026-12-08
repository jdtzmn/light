import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { installPatches, mismatch, PATCHES, patchFileUrl, patchSource, verifyPatches } from '../pi-patches.mjs';

const patch = (fields = {}) => ({
  name: 'answer',
  owner: 'host/x.mjs',
  file: 'x.js',
  head: 'function answer() {\n',
  preimage: 'function answer() {\n  return 1;\n}\n',
  replacement: 'function answer() {\n  return 2;\n}\n',
  policy: 'fail',
  ...fields,
});
const source = 'const a = 0;\nfunction answer() {\n  return 1;\n}\nexport { answer };\n';

test('a matching patch replaces its preimage', () => {
  assert.equal(mismatch(source, patch()), undefined);
  assert.deepEqual(patchSource(source, [patch()], 'f'), {
    source: source.replace('return 1', 'return 2'),
    drifted: [],
  });
});

test('a missing preimage is a mismatch', () => {
  assert.equal(mismatch('nothing', patch()), 'its first line is not in the file');
  assert.equal(mismatch('nothing', patch({ head: undefined })), 'not in the file');
});

test('a head or preimage found twice is a mismatch', () => {
  assert.equal(mismatch(source + source, patch()), 'its first line occurs 2 times');
  assert.equal(mismatch(source + source, patch({ head: undefined })), 'it occurs 2 times');
});

test('text that diverges after the head says where', () => {
  assert.equal(
    mismatch(source.replace('return 1', 'return 3'), patch()),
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

test('every declared patch matches the installed Pi', () => {
  const results = verifyPatches();
  assert.equal(results.length, Object.keys(PATCHES).length);
  for (const { patch, file, error } of results) assert.equal(error, undefined, `${patch.name} in ${file}`);
});

test("the extensionsLoading patch hands Pi's own path resolution to the host, and degrades when Pi's loader drifts", () => {
  const patch = PATCHES.extensionsLoading;
  const loader = fs.readFileSync(new URL(patchFileUrl(patch)), 'utf8');
  const patched = patchSource(loader, [patch], 'loader.js');
  assert.deepEqual(patched.drifted, []);
  assert.match(
    patched.source,
    /const resolvedCwd = cacheToken\?\.cwd \?\? resolvePath\(cwd\);\n {4}try \{ globalThis\[Symbol\.for\("light\.extensionsLoading"\)\]\?\.\(paths, p => resolvePath\(p, resolvedCwd, \{ normalizeUnicodeSpaces: true \}\)\); \} catch \{ \}\n/,
  );
  const drifted = loader.replace('const warnings = [];', 'const warnings = [];\n    const spare = 1;');
  assert.notEqual(drifted, loader);
  assert.deepEqual(patchSource(drifted, [patch], 'loader.js'), { source: drifted, drifted: [patch] });
});
