import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fingerprint, functionText, parseRef } from '../patcher/fingerprint.mjs';
import { PATCHES, patchFileUrl, patchSource } from '../patcher/index.mjs';

const loaderUrl = patchFileUrl(PATCHES.loadExtensionModule);
const patchLoader = (source, file) =>
  patchSource(source, [PATCHES.loadExtensionModule, PATCHES.clearExtensionCache], file).source;

const child = fileURLToPath(new URL('./fixtures/isolate/importer-child.mjs', import.meta.url));
// One child process: registerHooks must run before Pi's loader is imported.
const out = JSON.parse(execFileSync(process.execPath, [child], { encoding: 'utf8' }));

test('importer factory is used, with Pi resolving the real path', () => {
  assert.deepEqual(out.calls, [out.file]);
  assert.equal(out.importer.path, out.file);
  assert.equal(out.importer.resolvedPath, out.file);
  assert.deepEqual(out.importer.tools, ['from_importer']);
});

test('importer returning undefined falls through to Pi jiti load', () => {
  assert.deepEqual(out.pi.tools, ['from_file']);
  assert.deepEqual(out.piAgain.tools, ['from_file']);
  assert.deepEqual(out.noImporter.tools, ['from_file']);
});

test('shared extensionCache is bypassed by and not populated with importer factories', () => {
  // An importer-provided factory loaded first must not be served to the next, importer-less load, and
  // a cached Pi factory must not shadow a later importer answer.
  assert.deepEqual(out.pi.tools, ['from_file']);
  assert.deepEqual(out.importerOverCache.tools, ['from_importer']);
});

test('installed Pi loader matches the preimage and is patched before the cache check', () => {
  const source = fs.readFileSync(new URL(loaderUrl), 'utf8');
  assert.ok(source.includes(PATCHES.loadExtensionModule.preimage));
  const patched = patchLoader(source, loaderUrl);
  const at = patched.indexOf('light.extensionImporter');
  assert.ok(at > 0 && at < patched.indexOf('isCurrentCacheToken(cacheToken)) {\n        const cachedFactory'));
});

test('altered loadExtensionModule throws a clear error', () => {
  const source = fs.readFileSync(new URL(loaderUrl), 'utf8');
  assert.throws(
    () => patchLoader(source.replace('async function loadExtensionModule', 'async function other'), 'f'),
    /f: loadExtensionModule does not match .* Pi changed/,
  );
  assert.throws(
    () => patchLoader(source.replace('extensionCacheGeneration++;', 'extensionCacheGeneration += 1;'), 'f'),
    /f: clearExtensionCache does not match .* Pi changed/,
  );
});

// The patch inserts one line, so a change to the rest of the function (such as the jiti options
// host/isolate/vm-loader.mjs mirrors) shows as drift in what it depends on.
test('a change inside loadExtensionModule shows as drift, not a failed patch', () => {
  const source = fs.readFileSync(new URL(loaderUrl), 'utf8');
  const altered = source.replace('moduleCache: false,', 'moduleCache: true,');
  assert.ok(patchLoader(altered, 'f').includes('light.extensionImporter'));
  const [[ref, declared]] = Object.entries(PATCHES.loadExtensionModule.dependsOn);
  assert.equal(fingerprint(functionText(source, parseRef(ref))), declared);
  assert.notEqual(fingerprint(functionText(altered, parseRef(ref))), declared);
});
