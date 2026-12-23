// Child for isolate-differential.test.mjs: isolation must be installed before Pi's loader is imported, so the
// whole scenario runs in a fresh process started with the flags it needs. Prints one JSON object.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installExtensionIsolation } from '../../../isolate/index.mjs';

if (process.argv[2] === 'install-only') {
  try {
    await installExtensionIsolation({ sessionOf: () => undefined, sessionKeyOf: () => undefined });
    process.stdout.write('{}');
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }));
  }
  process.exit(0);
}

const als = new AsyncLocalStorage();
// The store is the session id; Pi's shared objects are layered per session by an object standing for it.
const keys = new Map();
const keyOf = sid => {
  if (!keys.has(sid)) keys.set(sid, {});
  return keys.get(sid);
};
const isolation = await installExtensionIsolation({
  sessionOf: () => als.getStore(),
  sessionKeyOf: () => (als.getStore() === undefined ? undefined : keyOf(als.getStore())),
});
const { PATCHES, patchFileUrl } = await import('../../../patcher/index.mjs');
const { clearExtensionCache, loadExtensions, loadExtensionsCached } = await import(
  patchFileUrl(PATCHES.loadExtensionModule)
);
const vmLoader = await import('../../../isolate/vm-loader.mjs');

const exitLog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'light-isolate-')), 'exit.log');
process.env.LIGHT_ISOLATE_EXIT_LOG = exitLog;
const readExitLog = () => (fs.existsSync(exitLog) ? fs.readFileSync(exitLog, 'utf8') : '');
const dir = fileURLToPath(new URL('./ext/', import.meta.url));
const files = ['counter.mjs', 'typed.ts', 'common.cjs', 'full.mjs'].map(name => fs.realpathSync(path.join(dir, name)));
const shape = extension =>
  extension && {
    tools: [...extension.tools.keys()],
    commands: [...extension.commands.keys()],
    handlers: [...extension.handlers].map(([event, list]) => `${event}x${list.length}`),
    messageRenderers: [...extension.messageRenderers.keys()],
    entryRenderers: [...extension.entryRenderers.keys()],
    flags: [...extension.flags.keys()],
    shortcuts: [...extension.shortcuts.keys()],
  };
const load = async (sid, file) => {
  const {
    extensions: [extension],
    errors,
  } = await als.run(sid, () => loadExtensions([file], dir));
  return { extension, errors: errors.map(e => e.error) };
};
const run = (sid, extension, name, params = {}) =>
  als.run(sid, () => extension.tools.get(name).definition.execute('call', params)).then(r => r.details);

const out = { shapes: {}, errors: {} };
const loaded = {};
for (const file of files) {
  const name = path.basename(file);
  loaded[name] = {};
  for (const sid of [undefined, 'A', 'B']) {
    const { extension, errors } = await load(sid, file);
    loaded[name][sid ?? 'pi'] = extension;
    out.shapes[name] ??= {};
    out.shapes[name][sid ?? 'pi'] = shape(extension);
    if (errors.length) {
      out.errors[name] ??= {};
      out.errors[name][sid ?? 'pi'] = errors;
    }
  }
}
out.registryFiles = Object.fromEntries(
  ['A', 'B'].map(sid => [sid, [...vmLoader.registry(sid).evaluated].map(f => path.relative(dir, f))]),
);

const counter = loaded['counter.mjs'];
out.counter = {
  pi: await run(undefined, counter.pi, 'counter'),
  a1: await run('A', counter.A, 'counter'),
  a2: await run('A', counter.A, 'counter'),
  b1: await run('B', counter.B, 'counter'),
};
out.realEnv = process.env.LIGHT_ISOLATE_FIXTURE;
out.typed = {
  a: await run('A', loaded['typed.ts'].A, 'typed', { n: 5 }),
  b: await run('B', loaded['typed.ts'].B, 'typed', { n: 1 }),
};

// Pi's factory cache (what /reload clears), per session: a cached load reuses the transformed module until that
// session clears the cache; another session's clear leaves it alone.
const cachedTyped = async sid => {
  const {
    extensions: [extension],
  } = await als.run(sid, () => loadExtensionsCached([files[1]], dir));
  return (await run(sid, extension, 'typed', { n: 1 })).n;
};
const clear = sid => als.run(sid, () => clearExtensionCache());
out.cache = {
  pi: [await cachedTyped(undefined), await cachedTyped(undefined)],
  A: [await cachedTyped('A'), await cachedTyped('A')],
};
await clear('B');
out.cache.A.push(await cachedTyped('A'));
await clear('A');
out.cache.A.push(await cachedTyped('A'));
await clear(undefined);
out.cache.pi.push(await cachedTyped(undefined));

// Compatibility with Pi's loader: import.meta (#32), an entry named by its directory (#33), a transform error (#41).
out.compat = {};
for (const name of ['meta.mjs', 'entry-dir', 'broken.ts']) {
  out.compat[name] = {};
  for (const sid of [undefined, 'A', 'B']) {
    const { extension, errors } = await load(sid, path.join(dir, name));
    out.compat[name][sid ?? 'pi'] = {
      shape: shape(extension),
      errors,
      meta: extension?.tools.has('meta') ? await run(sid, extension, 'meta') : undefined,
    };
  }
}

// An extension replacing process.chdir (graceful-fs does) replaces only its session's.
const patched = {};
for (const sid of ['A', 'B']) {
  process.env.LIGHT_ISOLATE_SESSION = sid;
  patched[sid] = (await load(sid, path.join(dir, 'chdir-patch.mjs'))).extension;
}
delete process.env.LIGHT_ISOLATE_SESSION;
out.chdirPatch = { A: await run('A', patched.A, 'chdir-patch'), B: await run('B', patched.B, 'chdir-patch') };
out.chdirPatch.pi = process.chdir.patchedBy ?? null;

// Static imports in one TypeScript graph (#56): the sessions load it at once, from a cold transform cache.
const order = path.join(dir, 'order.ts');
const orderLoads = [await load(undefined, order), ...(await Promise.all(['A', 'B'].map(sid => load(sid, order))))];
out.order = Object.fromEntries(
  ['pi', 'A', 'B'].map((who, i) => [
    who,
    { commands: shape(orderLoads[i].extension)?.commands, errors: orderLoads[i].errors },
  ]),
);

out.closeA = isolation.closeSession('A', keyOf('A'));
performance.mark('after-close-a');
await new Promise(resolve => setTimeout(resolve, 50));
out.afterCloseA = {
  liveSessions: vmLoader.liveSessions(),
  tickerA: out.counter.a1.ticker._destroyed,
  tickerB: out.counter.b1.ticker._destroyed,
  tickerPi: out.counter.pi.ticker._destroyed,
  marks: { A: out.counter.a1.marks, B: out.counter.b1.marks, pi: out.counter.pi.marks },
  exitLog: readExitLog(),
};
out.closeB = isolation.closeSession('B', keyOf('B'));
out.afterCloseB = {
  liveSessions: vmLoader.liveSessions(),
  tickerB: out.counter.b1.ticker._destroyed,
  exitLog: readExitLog(),
};
// A session closed while its import waits on a cold transform (#56) evaluates nothing more.
const coldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-isolate-cold-'));
const marker = path.join(coldDir, 'ran');
const cold = path.join(coldDir, 'cold.ts');
fs.writeFileSync(
  cold,
  `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, '');\nexport default function (pi: unknown) {}\n`,
);
const closing = load('C', cold);
while (!vmLoader.liveSessions().includes('C')) await new Promise(resolve => setImmediate(resolve));
// A load first gives the event loop a turn when it has run long (vm-loader.mjs, sliced()): let that pass, so it is the
// cold transform the session closes during.
for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
isolation.closeSession('C', keyOf('C'));
out.closedDuringLoad = {
  errors: (await closing).errors,
  ran: fs.existsSync(marker),
  liveSessions: vmLoader.liveSessions(),
};
fs.rmSync(coldDir, { recursive: true, force: true });
// After the listener Pi's own load registered on the real process.
process.on('exit', () => fs.rmSync(path.dirname(exitLog), { recursive: true, force: true }));
for (const key of ['pi', 'a1', 'a2', 'b1']) delete out.counter[key].ticker;
process.stdout.write(JSON.stringify(out));
process.exit(0);
