// Child for prefetch.test.mjs: isolation must be installed before Pi's loader is imported, so the scenario runs in a
// fresh process. Writes an extension whose entry reaches some files by static import and others by import(), require()
// and type-only import, plus extensions given by relative path, by ~, through a symlink and not at all, loads them in
// a session, and prints which files were asked of the transform pool as prefetches.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessagePort } from 'node:worker_threads';
import { installExtensionIsolation } from '../../../isolate/index.mjs';

const als = new AsyncLocalStorage();
await installExtensionIsolation({ sessionOf: () => als.getStore(), sessionKeyOf: () => undefined });
// The walks Pi's loader starts (extension-importer.mjs hands back each one's promise).
const walks = [];
const LOADING = Symbol.for('light.extensionsLoading');
const batch = globalThis[LOADING];
globalThis[LOADING] = (...args) => {
  walks.push(batch(...args));
};
const { PATCHES, patchFileUrl } = await import('../../../patcher/index.mjs');
const { loadExtensions } = await import(patchFileUrl(PATCHES.loadExtensionModule));

const prefetched = [];
const postMessage = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (message, ...rest) {
  if (message?.request?.priority === 'prefetch') prefetched.push(path.basename(message.request.file));
  return postMessage.call(this, message, ...rest);
};

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-prefetch-')));
process.env.HOME = dir; // where Pi expands ~ to
const files = {
  'entry.ts': `import { a } from './a.ts';
import type { T } from './types.ts';
import './side.ts';
export * from './reexport.mjs';
export type { U } from './types.ts';
import fs from 'node:fs';
const lazy = () => import('./dynamic.ts');
const sync = () => require('./required.cjs');
export default function (pi: unknown) { return [a, fs, lazy, sync]; }
`,
  'a.ts': `import { b } from "./b.ts";\nexport const a = b;\n`,
  'b.ts': `export const b = 1;\n`,
  'side.ts': `export const side = 1;\n`,
  'reexport.mjs': `export const r = 1;\n`,
  'types.ts': `export type T = number; export type U = string;\n`,
  'dynamic.ts': `export const d = 1;\n`,
  'required.cjs': `module.exports = 1;\n`,
  'relative/rel-ext.ts': `export default function (pi: unknown) { return 1; }\n`,
  'home-ext.ts': `export default function (pi: unknown) { return 2; }\n`,
  // Pi 1.11 loads a path as written: no longer turns its no-break space into a plain one.
  'spaced\u00a0ext.ts': `export default function (pi: unknown) { return 3; }\n`,
  'target/real.ts': `export default function (pi: unknown) { return 4; }\n`,
};
for (const [name, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  fs.writeFileSync(path.join(dir, name), text);
}
fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'linked'));

// Pi resolves these against its cwd, not the host's: a relative path, ~, a no-break space, a symlink, a missing file.
const paths = [
  path.join(dir, 'entry.ts'),
  './relative/rel-ext.ts',
  '~/home-ext.ts',
  path.join(dir, 'spaced\u00a0ext.ts'),
  path.join(dir, 'linked/real.ts'),
  './missing.ts',
];
const { errors } = await als.run('s', () => loadExtensions(paths, dir));
await Promise.all(walks);
fs.rmSync(dir, { recursive: true, force: true });
process.stdout.write(JSON.stringify({ errors: errors.map(({ path }) => path), prefetched: prefetched.sort() }));
process.exit(0);
