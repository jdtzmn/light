// Checks every patch in host/patches/ against the Pi that host/ installs, and exits non-zero when any does not
// match, whatever its policy, or when a Pi function one depends on (its dependsOn) changed.
// scripts/check-pi-upgrade.sh runs this first.
//
//   node scripts/check-pi-patches.mjs                # the Pi installed in host/
//   node scripts/check-pi-patches.mjs --from <host>  # also show how each changed function differs from the Pi
//                                                    # installed in <host> (another checkout's host/ directory)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { refFileUrl, refTextAt } from '../host/patcher/fingerprint.mjs';
import { PATCHES, patchSource, piDistUrl, SourcePatch, verifyPatches } from '../host/patcher/index.mjs';

const { values: options } = parseArgs({ options: { from: { type: 'string' } } });
const dist = piDistUrl();
const piVersion = distUrl => JSON.parse(fs.readFileSync(new URL('../package.json', distUrl), 'utf8')).version;
const version = piVersion(dist);
console.log(`Pi ${version} at ${new URL(dist).pathname}`);
// The same file in another host/ directory's install, for --from.
const modules = new URL('../host/node_modules/', import.meta.url).href;
const fromModules = options.from && `${pathToFileURL(path.resolve(options.from, 'node_modules')).href}/`;
const fromUrl = file =>
  fromModules && file.startsWith(modules) ? fromModules + file.slice(modules.length) : undefined;
const fromVersion = fromModules && piVersion(fromUrl(dist));

let failed = 0;
// A file under Pi's dist/, or the path of one in another package (pi-ai).
const shown = file => (file.startsWith(dist) ? file.slice(dist.length) : new URL(file).pathname);
const results = verifyPatches(Object.values(PATCHES), dist);
for (const { patch, file, error } of results) {
  const where = shown(file);
  if (!error) {
    console.log(`  ok    ${patch.name} (${patch.policy}) in ${where}`);
    continue;
  }
  failed++;
  console.log(`  FAIL  ${patch.name} (${patch.policy}) in ${where}: ${error}; update ${patch.owner}`);
  console.log(`        why: ${patch.why}`);
}
// Each patch matching alone is not enough: the rewrites of one file must also apply together.
const rewrites = results.filter(result => result.patch instanceof SourcePatch);
for (const [file, group] of Map.groupBy(rewrites, result => result.file)) {
  if (group.some(result => result.error)) continue;
  try {
    patchSource(
      fs.readFileSync(new URL(file), 'utf8'),
      group.map(result => result.patch),
      shown(file),
    );
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${error.message}`);
  }
}
// A function a patch relies on changed: the patch may still apply but no longer do what Light needs.
for (const { patch, dependencies } of results) {
  for (const { ref, declared, found } of dependencies) {
    if (found === declared) continue;
    failed++;
    const change = found ? `changed (fingerprint ${found}, declared ${declared})` : 'is gone';
    console.log(`  DRIFT ${patch.name} depends on ${ref}, which ${change}`);
    console.log(`        review the change against ${patch.owner}, then declare its new fingerprint in host/patches/`);
    if (found) showDiff(ref);
  }
}
if (failed) {
  console.log(`${failed} problem(s) with the ${Object.keys(PATCHES).length} patches against Pi ${version}`);
  process.exit(1);
}

// How the function a ref names differs between the --from install and this one.
function showDiff(ref) {
  const file = refFileUrl(ref, dist);
  const before = fromUrl(file) && refTextAt(ref, fromUrl(file));
  if (before === undefined) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-pi-patches-'));
  try {
    const [a, b] = ['before.js', 'after.js'].map(name => path.join(dir, name));
    fs.writeFileSync(a, `${before}\n`);
    fs.writeFileSync(b, `${refTextAt(ref, file)}\n`);
    const labels = ['--label', `${ref} (Pi ${fromVersion})`, '--label', `${ref} (Pi ${version})`];
    const diff = spawnSync('diff', ['-u', ...labels, a, b], { encoding: 'utf8' });
    console.log(diff.stdout.replace(/^/gm, '        ').trimEnd());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
