// Child for prefetch.test.mjs: isolation must be installed before Pi's loader is imported, so the scenario runs in a
// fresh process. Writes an extension whose entry reaches some files by static import and others by import(), require()
// and type-only import, loads it in a session, and prints which files were asked of the transform pool as prefetches.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MessagePort } from 'node:worker_threads';
import { installExtensionIsolation } from '../../../isolate/index.mjs';

const als = new AsyncLocalStorage();
await installExtensionIsolation({ sessionOf: () => als.getStore() });
const { PATCHES, patchFileUrl } = await import('../../../pi-patches.mjs');
const { loadExtensions } = await import(patchFileUrl(PATCHES.loadExtensionModule));

const prefetched = [];
const postMessage = MessagePort.prototype.postMessage;
MessagePort.prototype.postMessage = function (message, ...rest) {
  if (message?.request?.priority === 'prefetch') prefetched.push(path.basename(message.request.file));
  return postMessage.call(this, message, ...rest);
};

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-prefetch-')));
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
};
for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);

const { errors } = await als.run('s', () => loadExtensions([path.join(dir, 'entry.ts')], dir));
await new Promise(resolve => setTimeout(resolve, 500));
fs.rmSync(dir, { recursive: true, force: true });
process.stdout.write(JSON.stringify({ errors, prefetched: prefetched.sort() }));
process.exit(0);
