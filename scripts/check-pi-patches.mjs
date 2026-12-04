// Checks every load-time patch in host/pi-patches.mjs against the Pi that host/ installs, and exits non-zero when
// any does not match, whatever its policy. scripts/check-pi-upgrade.sh runs this first.
import fs from 'node:fs';
import { PATCHES, patchSource, piDistUrl, verifyPatches } from '../host/pi-patches.mjs';

const dist = piDistUrl();
const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', dist), 'utf8'));
console.log(`Pi ${version} at ${new URL(dist).pathname}`);
let failed = 0;
const results = verifyPatches(Object.values(PATCHES), dist);
for (const { patch, file, error } of results) {
  const where = file.slice(dist.length);
  if (!error) {
    console.log(`  ok    ${patch.name} (${patch.policy}) in ${where}`);
    continue;
  }
  failed++;
  console.log(`  FAIL  ${patch.name} (${patch.policy}) in ${where}: ${error}; update ${patch.owner}`);
}
// Each patch matching alone is not enough: the patches to one file must also apply together.
for (const [file, group] of Map.groupBy(results, result => result.file)) {
  if (group.some(result => result.error)) continue;
  try {
    patchSource(
      fs.readFileSync(new URL(file), 'utf8'),
      group.map(result => result.patch),
      file.slice(dist.length),
    );
  } catch (error) {
    failed++;
    console.log(`  FAIL  ${error.message}`);
  }
}
if (failed) {
  console.log(`${failed} problem(s) with the ${Object.keys(PATCHES).length} patches against Pi ${version}`);
  process.exit(1);
}
