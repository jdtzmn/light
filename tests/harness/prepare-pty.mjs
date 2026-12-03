import { chmodSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

if (process.platform === 'darwin') {
  const packageRoot = new URL('./node_modules/node-pty/', import.meta.url);
  const { version } = JSON.parse(readFileSync(new URL('package.json', packageRoot), 'utf8'));
  if (version !== '1.1.0') throw new Error(`Recheck the node-pty spawn-helper workaround for ${version}`);
  const helper = fileURLToPath(new URL(`prebuilds/darwin-${process.arch}/spawn-helper`, packageRoot));
  const stat = lstatSync(helper);
  if (
    !stat.isFile() ||
    realpathSync(helper) !== `${realpathSync(packageRoot)}/prebuilds/darwin-${process.arch}/spawn-helper`
  ) {
    throw new Error('Expected the pinned node-pty spawn-helper to be a regular package-local file');
  }
  // node-pty 1.1.0 publishes this prebuild without its executable bit.
  if (!(stat.mode & 0o100)) chmodSync(helper, (stat.mode & 0o777) | 0o100);
}
