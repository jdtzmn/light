// Self-check for vm-loader.mjs module features, two sessions with different cwds over one generated fixture:
//   node --expose-gc --experimental-vm-modules --experimental-import-meta-resolve --no-warnings vm-loader-selftest.mjs
// Covers: TS entry, native ESM dep importing `process` from 'node:process' (default and named), CJS dep reading
// the global `process`, JSON import, import.meta.url/resolve, dynamic import(), createRequire, CJS raw import(),
// an import cycle, Symbol.for and globalThis privacy, a shared (aliased) module, collection after close.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { als } from './instrument.mjs';
import { sessionInfo } from './ledger.mjs';
import { closeSession } from './session-globals.mjs';
import * as vmLoader from './vm-loader.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'light-vm-selftest-')));
const files = {
  'shared.mjs': 'export const identity = {};\n',
  'node_modules/cjsdep/package.json': '{"name":"cjsdep","main":"index.js"}',
  'node_modules/cjsdep/index.js': `let n = 0;
exports.cwd = () => process.cwd();
exports.bump = () => ++n;
exports.sym = Symbol.for('selftest:key');
exports.dyn = () => import('./target.mjs');\n`,
  'node_modules/cjsdep/target.mjs': 'export const loads = (globalThis.__selftestLoads = (globalThis.__selftestLoads ?? 0) + 1);\n',
  'node_modules/esmdep/package.json': '{"name":"esmdep","type":"module","exports":"./index.js"}',
  'node_modules/esmdep/data.json': '{"x":1}',
  'node_modules/esmdep/lazy.js': 'export const value = (globalThis.__selftestValue ??= Math.random());\n',
  'node_modules/esmdep/index.js': `import process from 'node:process';
import { cwd } from 'node:process';
import cjs, { bump } from 'cjsdep';
import data from './data.json' with { type: 'json' };
export const viaDefault = () => process.cwd();
export const viaNamed = () => cwd();
export { cjs, bump };
export const json = data;
export const url = import.meta.url;
export const resolved = import.meta.resolve('./data.json');
export const lazy = async () => (await import('./lazy.js')).value;\n`,
  'ext/a.ts': `import { b } from './b';\nexport const a = (): string => 'a' + b();\n`,
  'ext/b.ts': `import { a } from './a';\nexport const b = (): string => 'b';\nexport const viaCycle = () => a();\n`,
  'ext/index.ts': `import { viaDefault, viaNamed, cjs, bump, json, url, resolved, lazy } from 'esmdep';
import { createRequire } from 'node:module';
import { viaCycle } from './b';
import { identity } from 'light-selftest-shared';
const require = createRequire(import.meta.url);
type Api = unknown;
export default function factory(_pi: Api) {}
Object.assign(factory, { viaDefault, viaNamed, cjs, bump, json, url, resolved, lazy, viaCycle, identity, required: require('cjsdep') });\n`,
};
for (const [name, text] of Object.entries(files)) {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
}
vmLoader.configure({ aliasTable: { 'light-selftest-shared': path.join(root, 'shared.mjs') }, shared: [], info: () => ({ pkg: 'selftest' }) });

const entry = path.join(root, 'ext/index.ts');
const sessions = { X: path.join(root, 'cwd-x'), Y: path.join(root, 'cwd-y') };
const loaded = {};
for (const [sid, cwd] of Object.entries(sessions)) {
  sessionInfo.set(sid, { cwd });
  loaded[sid] = await als.run({ session: sid, cwd }, () => vmLoader.loadFactory(sid, entry));
}
let { X, Y } = loaded;
assert.notEqual(X, Y, 'each session evaluates its own module instances');
assert.equal(X.viaDefault(), sessions.X, "default import of 'node:process' is the session's");
assert.equal(X.viaNamed(), sessions.X, "named import from 'node:process' is the session's");
assert.equal(Y.viaNamed(), sessions.Y);
assert.equal(X.cjs.cwd(), sessions.X, 'CommonJS dependency reads the session process');
assert.equal(X.bump(), 1);
assert.equal(X.bump(), 2);
assert.equal(Y.bump(), 1, 'dependency state is per session');
assert.equal(X.required, X.cjs, 'createRequire and import share the session instance');
assert.notEqual(X.cjs.sym, Y.cjs.sym, 'Symbol.for is namespaced per session');
assert.deepEqual(X.json, { x: 1 });
assert.equal(X.url, pathToFileURL(path.join(root, 'node_modules/esmdep/index.js')).href);
assert.equal(X.resolved, pathToFileURL(path.join(root, 'node_modules/esmdep/data.json')).href);
assert.equal(X.viaCycle(), 'ab', 'import cycle resolves');
assert.equal(X.identity, Y.identity, 'aliased module is one shared instance');
const [lx, ly] = [await X.lazy(), await Y.lazy()];
assert.notEqual(lx, ly, 'globalThis writes stay in the session');
assert.equal(globalThis.__selftestValue, undefined);
let dx = await als.run({ session: 'X', cwd: sessions.X }, () => X.cjs.dyn());
let dx2 = await als.run({ session: 'X', cwd: sessions.X }, () => X.cjs.dyn());
const dy = await als.run({ session: 'Y', cwd: sessions.Y }, () => Y.cjs.dyn());
assert.equal(dx.loads, 1);
assert.equal(dx2.loads, 1, 'CJS import() reuses the session record');
assert.equal(dy.loads, 1, 'CJS import() evaluates per session');

// Closing X drops its registry; its factory (and module graph) must become collectable.
let collected = false;
const registry = new FinalizationRegistry(() => { collected = true; });
registry.register(loaded.X, 'X');
delete loaded.X;
X = dx = dx2 = undefined;
const summary = vmLoader.close('X');
closeSession('X');
assert.ok(summary.modules >= 7, `X had its modules: ${JSON.stringify(summary)}`);
for (let i = 0; i < 6 && !collected; i++) {
  globalThis.gc({ type: 'major', execution: 'sync' });
  await new Promise(resolve => setTimeout(resolve, 50));
}
assert.ok(collected, 'closed session X was collected');
fs.rmSync(root, { recursive: true, force: true });
console.log('vm-loader selftest: ok', JSON.stringify({ modules: summary.modules, loader: { cycles: vmLoader.stats.cycles, cjsDynamicImports: vmLoader.stats.cjsDynamicImports } }));
