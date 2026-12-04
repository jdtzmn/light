// Checks every load-time patch in host/pi-patches.mjs against the Pi that host/ installs, and exits non-zero when
// any does not match, whatever its policy. scripts/check-pi-upgrade.sh runs this first.
import fs from 'node:fs';
import { PATCHES, piDistUrl, verifyPatches } from '../host/pi-patches.mjs';

const dist = piDistUrl();
const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', dist), 'utf8'));
console.log(`Pi ${version} at ${new URL(dist).pathname}`);
let failed = 0;
for (const { patch, file, error } of verifyPatches(Object.values(PATCHES), dist)) {
  const where = file.slice(dist.length);
  if (!error) {
    console.log(`  ok    ${patch.name} (${patch.policy}) in ${where}`);
    continue;
  }
  failed++;
  console.log(`  FAIL  ${patch.name} (${patch.policy}) in ${where}: ${error}; update ${patch.owner}`);
}
if (failed) {
  console.log(`${failed} of ${Object.keys(PATCHES).length} patches do not match Pi ${version}`);
  process.exit(1);
}
