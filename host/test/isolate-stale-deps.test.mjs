// #170: an extension and its dependencies updated on disk under a running host. A /reload, and a new session on the
// same host, must load what a fresh process would: the new entry against the new dependency. #172: the same for a
// JSON file the extension imports from its own package.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, launch, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { startWorkerHost } from './worker-helpers.mjs';

const write = (file, text) => {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text);
};

// The dependency's shapes: native ESM like cc-session-io (type:module .js), ESM syntax Pi transforms, CommonJS.
const esmSource = exports =>
  Object.entries(exports)
    .map(([name, value]) => `export const ${name} = () => ${JSON.stringify(value)};`)
    .join('\n');
const depFormats = {
  module: { manifest: { type: 'module' }, source: esmSource },
  esm: { manifest: {}, source: esmSource },
  cjs: {
    manifest: {},
    source: exports =>
      Object.entries(exports)
        .map(([name, value]) => `exports.${name} = () => ${JSON.stringify(value)};`)
        .join('\n'),
  },
};

// The extension entry (TypeScript, like pi-claude-bridge's): /greet records what `call` on dep returns (or throws),
// and the next number from counter, a native module no update touches, whose state a /reload keeps (as stock Pi's
// Node cache keeps it).
const entry = (call, version) => `import * as dep from 'dep';
import { next } from 'counter';
const version: string = ${JSON.stringify(version)};
export default function ext(pi: any): void {
  pi.registerCommand('greet', {
    description: 'Record what dep says',
    handler: async () => {
      const { writeFileSync, renameSync } = await import('node:fs');
      const file = process.env.PI_TEST_CONTROL + '/greet.json';
      let result;
      try {
        result = { version, value: (dep as any).${call}() };
      } catch (error: any) {
        result = { version, error: String(error?.message ?? error) };
      }
      writeFileSync(file + '.tmp', JSON.stringify({ ...result, count: next() }));
      renameSync(file + '.tmp', file);
    },
  });
}
`;

// One fixture: root/ext/index.ts imports dep, hoisted at root/node_modules/dep or nested at root/ext/node_modules/dep.
function fixture({ format, layout }) {
  const root = mkdtempSync('/tmp/light-stale-deps-');
  const ext = join(root, 'ext');
  const dirs = { nested: join(ext, 'node_modules', 'dep'), hoisted: join(root, 'node_modules', 'dep') };
  write(join(root, 'node_modules', 'counter', 'package.json'), JSON.stringify({ name: 'counter', type: 'module' }));
  write(join(root, 'node_modules', 'counter', 'index.js'), 'let n = 0;\nexport const next = () => ++n;\n');
  return {
    entry: join(ext, 'index.ts'),
    writeDep(exports, at = layout, manifest = {}) {
      const { manifest: base, source } = depFormats[format];
      const fields = { name: 'dep', version: '1.0.0', main: 'index.js', ...base, ...manifest };
      write(join(dirs[at], 'package.json'), JSON.stringify(fields));
      write(join(dirs[at], fields.main), `${source(exports)}\n`);
    },
    writeExt(call, version) {
      write(join(ext, 'package.json'), JSON.stringify({ name: 'ext', version, dependencies: { dep: '*' } }));
      write(join(ext, 'index.ts'), entry(call, version));
    },
    removeDep: at => rmSync(dirs[at], { recursive: true }),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

// What each update writes over v1 (ext@1 calls greet(), dep@1 greet() -> 'v1'), and what a fresh process then sees.
const updates = {
  both: {
    apply(f) {
      f.writeDep({ greet: 'v1', greetLoudly: 'V2' });
      f.writeExt('greetLoudly', '2');
    },
    fresh: { version: '2', value: 'V2' },
  },
  entry: {
    apply: f => f.writeExt('greet', '2'),
    fresh: { version: '2', value: 'v1' },
  },
  dep: {
    apply: f => f.writeDep({ greet: 'v2' }),
    fresh: { version: '1', value: 'v2' },
  },
  // npm moving the dependency: a nested copy now shadows the hoisted one, or the nested copy is hoisted.
  nest: {
    from: 'hoisted',
    apply: f => f.writeDep({ greet: 'v2' }, 'nested'),
    fresh: { version: '1', value: 'v2' },
  },
  hoist: {
    from: 'nested',
    apply(f) {
      f.removeDep('nested');
      f.writeDep({ greet: 'v2' }, 'hoisted');
    },
    fresh: { version: '1', value: 'v2' },
  },
};

const ready = (tty, name) => tty.waitForScreen(`${name} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 30000 });

async function greet({ tty, control }) {
  const file = join(control, 'greet.json');
  rmSync(file, { force: true });
  await typeAndSubmit(tty, '/greet');
  return eventually('greet', () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')), { ms: 15000 });
}

async function reload({ tty }) {
  await typeAndSubmit(tty, '/reload');
  await tty
    .waitForScreen('reload started', screen => has(screen, 'Reloading') || has(screen, 'Reloaded'), { ms: 15000 })
    .catch(() => {});
  await tty.waitForScreen('reloaded', screen => !has(screen, 'Reloading keybindings'), { ms: 30000 });
}

// The hosts a session can run in: a shared host's sessions share its process, a worker host's its process but not
// their threads, and a dedicated host is one process per session.
const models = {
  async shared(t) {
    const host = await startSharedHost();
    t.after(() => host.dispose());
    return { open: (id, slot) => host.spawn(id, slot) };
  },
  async worker(t) {
    const host = await startWorkerHost();
    t.after(() => host.dispose());
    return { open: (id, slot) => host.spawn(id, slot) };
  },
  async dedicated() {
    return { open: (_id, slot) => launch(slot).tty };
  },
};

// A session in `host` with the extension at `extension`, ready.
async function open(t, sandbox, host, label, extension) {
  const slot = sandbox.session(label);
  const tty = await host.open(label, { ...slot, args: [...slot.args, '--extension', extension] });
  t.after(() => tty.dispose());
  await ready(tty, label);
  return { tty, control: slot.control };
}

async function setup(t, model, options) {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const f = fixture(options);
  t.after(() => f.dispose());
  f.writeDep({ greet: 'v1' });
  f.writeExt('greet', '1');
  return { sandbox, f, host: await models[model](t) };
}

const only = name => !process.env.STALE_DEPS_ONLY || new RegExp(process.env.STALE_DEPS_ONLY).test(name);
const timeout = 120000;

// The shared host: a /reload and a new session both load what is on disk; a /reload keeps the state of the native
// modules that did not change (counter), as stock Pi does.
const sharedCases = [
  ...Object.keys(depFormats).flatMap(format => [
    { format, layout: 'hoisted', update: 'both' },
    { format, layout: 'hoisted', update: 'dep' },
  ]),
  { format: 'module', layout: 'hoisted', update: 'entry' },
  { format: 'module', layout: 'nested', update: 'both' },
  { format: 'cjs', layout: 'nested', update: 'both' },
  ...['module', 'cjs'].flatMap(format => [
    { format, layout: 'hoisted', update: 'nest' },
    { format, layout: 'nested', update: 'hoist' },
  ]),
];
for (const { format, layout, update } of sharedCases) {
  const name = `stale deps: shared ${format} ${layout} ${update}`;
  test(name, { timeout, skip: !only(name) }, async t => {
    const { sandbox, f, host } = await setup(t, 'shared', { format, layout });
    const a = await open(t, sandbox, host, 'a', f.entry);
    assert.deepEqual(await greet(a), { version: '1', value: 'v1', count: 1 });
    updates[update].apply(f);
    await reload(a);
    const reloaded = await greet(a);
    const fresh = await greet(await open(t, sandbox, host, 'b', f.entry));
    assert.deepEqual(
      { reloaded, fresh },
      { reloaded: { ...updates[update].fresh, count: 2 }, fresh: { ...updates[update].fresh, count: 1 } },
    );
  });
}

// Dedicated and worker hosts run stock Pi, whose /reload keeps a native dependency loaded in Node's cache: the
// session is told so. A new session is a new process or thread and loads the update.
for (const model of ['worker', 'dedicated']) {
  const name = `stale deps: ${model} module hoisted both`;
  test(name, { timeout, skip: !only(name) }, async t => {
    const { sandbox, f, host } = await setup(t, model, { format: 'module', layout: 'hoisted' });
    const a = await open(t, sandbox, host, 'a', f.entry);
    assert.deepEqual(await greet(a), { version: '1', value: 'v1', count: 1 });
    updates.both.apply(f);
    await reload(a);
    await a.tty.waitForScreen('the stale notice', screen =>
      screen.rows.join(' ').replace(/\s+/g, ' ').includes('still runs the copy it loaded: dep.'),
    );
    assert.deepEqual(await greet(a), { version: '2', error: 'dep.greetLoudly is not a function', count: 2 });
    const fresh = await greet(await open(t, sandbox, host, 'b', f.entry));
    assert.deepEqual(fresh, { ...updates.both.fresh, count: 1 });
  });
}

// Control: with the host restarted in between, the update loads, so what was stale is the host's state.
for (const model of ['shared', 'worker']) {
  const name = `stale deps: ${model} restart`;
  test(name, { timeout, skip: !only(name) }, async t => {
    const { sandbox, f, host: first } = await setup(t, model, { format: 'module', layout: 'hoisted' });
    const a = await open(t, sandbox, first, 'a', f.entry);
    assert.deepEqual(await greet(a), { version: '1', value: 'v1', count: 1 });
    updates.both.apply(f);
    const second = await models[model](t);
    assert.deepEqual(await greet(await open(t, sandbox, second, 'b', f.entry)), { ...updates.both.fresh, count: 1 });
  });
}

// #172 (pi-hashline-edit-pro 6.4.7 -> 7.2.1): an update changes the shape of a JSON file the extension imports from
// its own package, and the new code rejects the old shape. A new session on the same shared host gets the new file.
const json = 'stale deps: shared json new session';
test(json, { timeout, skip: !only(json) }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const root = mkdtempSync('/tmp/light-stale-deps-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ext = join(root, 'ext');
  const release = (version, data, read) => {
    write(join(ext, 'package.json'), JSON.stringify({ name: 'ext', version }));
    write(join(ext, 'anchor-table.json'), JSON.stringify(data));
    write(
      join(ext, 'src', 'alphabet.ts'),
      `import anchorData from '../anchor-table.json';
export function anchorCount(): number {
  const anchors = ${read};
  if (typeof anchors !== 'string' || anchors.length === 0 || anchors.length % 5 !== 0)
    throw new Error('[E_REGISTRY] Anchor table is missing or corrupt');
  return anchors.length / 5;
}
`,
    );
    write(
      join(ext, 'index.ts'),
      `import { anchorCount } from './src/alphabet.ts';
export default function ext(pi: any): void {
  pi.registerCommand('greet', {
    description: 'Record the anchor count',
    handler: async () => {
      const { writeFileSync, renameSync } = await import('node:fs');
      const file = process.env.PI_TEST_CONTROL + '/greet.json';
      let result;
      try {
        result = { version: ${JSON.stringify(version)}, value: anchorCount() };
      } catch (error: any) {
        result = { version: ${JSON.stringify(version)}, error: String(error?.message ?? error) };
      }
      writeFileSync(file + '.tmp', JSON.stringify(result));
      renameSync(file + '.tmp', file);
    },
  });
}
`,
    );
  };
  release('1', { anchors: 'aaaaa' }, '(anchorData as any).anchors');
  const host = await models.shared(t);
  const entryFile = join(ext, 'index.ts');
  assert.deepEqual(await greet(await open(t, sandbox, host, 'a', entryFile)), { version: '1', value: 1 });
  release('2', { table: { anchors: 'bbbbbccccc' } }, '(anchorData as any).table?.anchors');
  assert.deepEqual(await greet(await open(t, sandbox, host, 'b', entryFile)), { version: '2', value: 2 });
});

// Known gap: Node reads a package.json once per process and never again, so a dependency whose update points `main`
// (or `exports`) at another file still resolves to the old file in the shared host, on /reload and in new sessions,
// until the host restarts.
const gap = 'stale deps: shared module hoisted main moved';
test(gap, { timeout, skip: !only(gap), todo: 'Node caches package.json for the life of the process' }, async t => {
  const { sandbox, f, host } = await setup(t, 'shared', { format: 'module', layout: 'hoisted' });
  const a = await open(t, sandbox, host, 'a', f.entry);
  assert.deepEqual(await greet(a), { version: '1', value: 'v1', count: 1 });
  f.writeDep({ greet: 'v2' }, 'hoisted', { main: 'index2.js' });
  const fresh = await greet(await open(t, sandbox, host, 'b', f.entry));
  assert.deepEqual(fresh, { ...updates.dep.fresh, count: 1 });
});
