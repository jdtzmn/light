// Child entry: node --expose-gc run.mjs '<json config>'. instrument.mjs must load before Pi.
import { addRoot, auditReport, exits, failures, harnessWrite, liveTimers, realExit } from './instrument.mjs';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { CLONE } from './sandbox.mjs';
import { FIXTURE, PROBE, PROBE_TS, clearKnownHooks, createEventBus, createExtensionRuntime, loadExtensionFromFactory, loadExtensions, options, repointThemeCallback, nap, openSession, release, sessions, submit, view, waitFor, waitText } from './session.mjs';
import { als } from './instrument.mjs';
import { drain, install as installLedger, sessionInfo } from './ledger.mjs';
import { closeSession, consoles, globalWrites, install as installGlobals, symbolKeys } from './session-globals.mjs';
import { install as installHooks, makeInfo, stats as copyStats } from './hooks.mjs';
import * as vmLoader from './vm-loader.mjs';
import { differential } from './differential.mjs';

const config = JSON.parse(process.argv[2]);
// Extensions load through the sandbox agent dir's symlinks or their /private/tmp realpaths.
for (const base of [CLONE, process.env.PI_CODING_AGENT_DIR]) for (const root of new Set([base, fs.realpathSync(base)])) addRoot(`${root}/`);
addRoot(FIXTURE, 'fixture');
addRoot(PROBE, 'probe');
addRoot(PROBE_TS, 'probe');
// copies: 'own' | 'graph' (per-session extension module copies + shadowed globals + ledger); ledger alone: report and drain only.
const realConsole = { ...console };
const where = { bases: [CLONE, process.env.PI_CODING_AGENT_DIR], probes: [PROBE, PROBE_TS], agentDir: process.env.PI_CODING_AGENT_DIR };
const disposeOnClose = Boolean(config.copies || config.ledger || config.vm);
if (disposeOnClose) installLedger();
if (config.copies) {
  installGlobals();
  installHooks({ mode: config.copies, ...where });
  options.copies = true;
}
// vm: per-session module registries (vm-loader.mjs), code shared; Pi's alias table captured from its own jiti.
if (config.vm) {
  installGlobals();
  const aliasDir = fs.mkdtempSync('/tmp/light-vm-alias-');
  const aliasTable = await vmLoader.captureAliases(loadExtensions, aliasDir);
  fs.rmSync(aliasDir, { recursive: true, force: true });
  // share: npm packages (by name) treated as stateless libraries: one real instance for every session.
  const shared = [path.join(path.dirname(FIXTURE), '../../host/node_modules/@earendil-works'), ...(config.share ?? []).map(name => path.join(CLONE, 'npm/node_modules', name))];
  vmLoader.configure({ aliasTable, shared, info: makeInfo(where) });
  options.vm = vmLoader;
}
// A closed session: drain its ledger, run its session-local process 'exit' listeners, empty its overlay, drop its registry.
const closeOut = id => ({
  ledger: drain(id, { dispose: disposeOnClose }),
  globals: config.copies || config.vm ? closeSession(id) : undefined,
  registry: config.vm ? vmLoader.close(id) : undefined,
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => harnessWrite(`[run ${config.name}] ${message}\n`);
const result = { name: config.name, scenario: config.scenario, steps: [], checks: [] };

async function step(name, fn) {
  const started = Date.now();
  try { await fn(); result.steps.push({ name, ok: true, ms: Date.now() - started }); }
  catch (error) { result.steps.push({ name, ok: false, ms: Date.now() - started, error: String(error?.message ?? error).slice(0, 2000) }); log(`step ${name} failed: ${String(error?.message ?? error).slice(0, 300)}`); }
}
const check = (name, ok, detail) => result.checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });

async function collect(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    globalThis.gc({ type: 'major', execution: 'sync', flavor: 'last-resort' });
    await sleep(50);
  }
}

// Registration lives in a helper so no top-level binding keeps the targets alive.
const finalized = new Set();
const registry = new FinalizationRegistry(label => finalized.add(label));
function watch(label, target) { if (target) registry.register(target, label); }
// A uniquely named class marks each closed object so a heap snapshot can find its retainer path.
function tag(target, label) {
  if (!target) return;
  // Heap snapshots name instances by their class's declared name, so declare one.
  const Marker = new Function(`return class ClosedMarker_${label.replace(/\W/g, '_')} {}`)();
  target.__closedMarker = new Marker();
}

async function crosstalk() {
  const { cwdA, cwdB } = config;
  const marks = { A: [], B: [], C: [] };
  const mark = (id, m) => { marks[id].push(m); return m; };
  let A, B, C, firstA;
  // Each live screen must show none of the other sessions' markers and all of its own since its last reset.
  async function scan(label, expected) {
    (result.bytesWritten ??= {})[label] = Object.fromEntries([A, B, C].map(s => [s.id, s.term.bytes]));
    for (const s of [A, B, C].filter(s => expected[s.id])) {
      const history = await s.term.history();
      const foreign = Object.entries(marks).filter(([id]) => id !== s.id).flatMap(([, list]) => list).filter(m => history.includes(m));
      check(`${label}: ${s.id} shows no foreign markers`, foreign.length === 0, foreign);
      // The renderer drops old lines (long turns scroll out), so the screen must show the latest marker and
      // the session's own transcript must hold every one.
      const latest = expected[s.id].at(-1);
      check(`${label}: ${s.id} shows its latest marker`, history.includes(latest), latest);
      const transcript = JSON.stringify(s.runtime.session.messages);
      const missing = expected[s.id].filter(m => !transcript.includes(m) && !history.includes(m));
      check(`${label}: ${s.id} transcript holds all own markers`, missing.length === 0, missing);
      const foreignInTranscript = Object.entries(marks).filter(([id]) => id !== s.id).flatMap(([, list]) => list).filter(m => transcript.includes(m));
      check(`${label}: ${s.id} transcript has no foreign markers`, foreignInTranscript.length === 0, foreignInTranscript);
    }
  }

  await step('open A,B (same cwd) and C (other cwd)', async () => {
    // Concurrent open: the loader cache and module evaluation race (audit B5).
    [A, B, C] = await Promise.all([openSession('A', cwdA), openSession('B', cwdA), openSession('C', cwdB)]);
    result.diagnostics = Object.fromEntries([A, B, C].map(s => [s.id, s.diagnostics]));
    result.extensionCounts = Object.fromEntries([A, B, C].map(s => [s.id, s.extensions.length]));
    result.extensions = A.extensions;
    for (const s of [A, B, C]) if (!s.mode) throw new Error(`${s.id} has no mode`);
  });
  if (!A?.mode || !B?.mode || !C?.mode) return;
  await sleep(config.settleMs ?? 1500);

  await step('probe marks (status, widget, notify)', async () => {
    await Promise.all([[A, 'MKA'], [B, 'MKB'], [C, 'MKC']].map(([s, m]) => submit(s, `/probe-mark ${mark(s.id, m)}`)));
    await Promise.all([[A, 'MKA'], [B, 'MKB'], [C, 'MKC']].map(([s, m]) => waitText(s, `PROBE-W-${m}`)));
  });

  await step('concurrent turns: park A, long B, fast C', async () => {
    await Promise.all([submit(A, `fixture park ${mark('A', 'PA1')}`), submit(B, `fixture long ${mark('B', 'LB1')}`), submit(C, `fixture fast ${mark('C', 'FC1')}`)]);
    await Promise.all([waitText(B, 'LB1-complete'), waitText(C, 'FC1-complete'), waitText(A, 'PA1-chunk1')]);
    release('PA1');
    await waitText(A, 'PA1-complete');
  });

  await step('dialog in A only', async () => {
    await submit(A, `fixture dialog ${mark('A', 'DA1')}`);
    release('DA1');
    await waitText(A, 'FIXTURE-QUESTION');
    check('dialog only on A', !(await B.term.screen()).includes('FIXTURE-QUESTION') && !(await C.term.screen()).includes('FIXTURE-QUESTION'));
    await submit(A, mark('A', 'ansA'));
    await waitText(A, 'DA1-complete');
  });

  await step('interleaved turns', async () => {
    await submit(C, `fixture park ${mark('C', 'PC2')}`);
    await submit(B, `fixture fast ${mark('B', 'FB2')}`);
    await submit(A, `fixture fast ${mark('A', 'FA2')}`);
    await Promise.all([waitText(B, 'FB2-complete'), waitText(A, 'FA2-complete'), waitText(C, 'PC2-chunk1')]);
    release('PC2');
    await waitText(C, 'PC2-complete');
  });

  await step('views before switch', async () => {
    await scan('before /new', { A: [...marks.A], B: [...marks.B], C: [...marks.C] });
    result.views = Object.fromEntries([A, B, C].map(s => [s.id, view(s)]));
    // Which extensions inject role:'system' messages into the transcript (they confuse the stock fixture).
    result.systemMessages = Object.fromEntries([A, B, C].map(s => [s.id, s.runtime.session.messages.filter(m => m.role === 'system').length]));
    for (const s of [A, B, C]) {
      const own = `PROBE-S-MK${s.id}`;
      check(`${s.id} probe status is its own`, result.views[s.id].statuses.probe === own, result.views[s.id].statuses.probe);
      check(`${s.id} title names its own cwd`, result.views[s.id].title?.endsWith(path.basename(s.cwd)), result.views[s.id].title);
    }
  });

  await step('/new in A', async () => {
    firstA = A.runtime.session;
    await submit(A, '/new');
    const deadline = Date.now() + 15000;
    while (A.runtime.session === firstA && Date.now() < deadline) await sleep(50);
    if (A.runtime.session === firstA) throw new Error('A did not switch session');
    await sleep(500);
    await Promise.all([submit(B, `fixture fast ${mark('B', 'FB3')}`), submit(C, `fixture fast ${mark('C', 'FC3')}`), submit(A, `fixture fast ${mark('A', 'FA3')}`)]);
    await Promise.all([waitText(B, 'FB3-complete'), waitText(C, 'FC3-complete'), waitText(A, 'FA3-complete')]);
    // /new clears A's screen; its earlier markers are gone by design.
    await scan('after /new', { A: ['FA3'], B: [...marks.B], C: [...marks.C] });
  });

  let secondA;
  await step('/quit A while B is mid-turn', async () => {
    secondA = A.runtime.session;
    await submit(B, `fixture park ${mark('B', 'PB4')}`);
    await waitText(B, 'PB4-chunk1');
    (result.bytesWritten ??= {})['before A quit'] = Object.fromEntries([A, B, C].map(s => [s.id, s.term.bytes]));
    await submit(A, '/quit');
    const deadline = Date.now() + 15000;
    while (!A.closed && Date.now() < deadline) await sleep(50);
    if (!A.closed) throw new Error('A did not exit');
    await sleep(300);
    result.bytesWritten['right after A quit'] = Object.fromEntries([A, B, C].map(s => [s.id, s.term.bytes]));
    release('PB4');
    await submit(C, `fixture fast ${mark('C', 'FC4')}`);
    await Promise.all([waitText(B, 'PB4-complete'), waitText(C, 'FC4-complete')]);
    await submit(B, `fixture fast ${mark('B', 'FB5')}`);
    await waitText(B, 'FB5-complete');
  });

  await step('screens hold only their own content', async () => {
    await scan('after A quit', { B: [...marks.B], C: [...marks.C] });
    result.screens = {};
    for (const s of [A, B, C]) result.screens[s.id] = await s.term.screen();
    result.viewsAfter = Object.fromEntries([B, C].map(s => [s.id, view(s)]));
    check('B and C still running', !B.closed && !C.closed);
    const probe = globalThis.__sharedIsolateProbe;
    result.probe = probe && { moduleEvals: probe.moduleEvals, factoryCalls: probe.factoryCalls };
    result.probeTs = globalThis.__sharedIsolateProbeTs;
  });

  await step('isolation of active extensions', async () => {
    // (i) context-mode: every first request of a turn should carry its injected context block, also after A quit.
    const events = fs.readFileSync(path.join(process.env.PI_TEST_CONTROL, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    result.requests = events.filter(e => e.type === 'request').map(({ marker, afterTool, injected }) => ({ marker, afterTool, injected }));
    const firsts = result.requests.filter(r => !r.afterTool);
    check('every turn got context injection', firsts.every(r => r.injected.length > 0), firsts.filter(r => !r.injected.length).map(r => r.marker));
    check('B and C still injected after A quit', ['FC4', 'FB5'].every(m => firsts.find(r => r.marker === m)?.injected.length > 0));
    // (ii) pi-lens logs every session_start it skips as a concurrent secondary (dist/index.js:109126-109133).
    const lensLog = path.join(process.env.HOME, '.pi-lens/sessionstart.log');
    result.lensSecondarySkips = fs.existsSync(lensLog) ? fs.readFileSync(lensLog, 'utf8').split('concurrent secondary detected').length - 1 : 0;
    check('pi-lens ran session_start in every session', result.lensSecondarySkips === 0, result.lensSecondarySkips);
    const patchedConsole = ['log', 'info', 'warn', 'error', 'debug'].filter(m => Object.hasOwn(console, m) && console[m] !== realConsole[m]);
    check('real console untouched', patchedConsole.length === 0, patchedConsole.map(m => `${m}: ${String(console[m]).slice(0, 160)}`));
    result.consoleOverrides = Object.fromEntries([...consoles].map(([sid, c]) => [sid, Object.keys(c)]));
    // (iii) claude-bridge keeps its registries at globalThis[Symbol.for(...)] (src/prompt-capture.ts:286-294, src/index.ts:278-282).
    result.processWideSymbols = ['claude-bridge:promptCaptures', 'claude-bridge:markRebuildHooks'].filter(key => Symbol.for(key) in globalThis);
    check('no process-wide claude-bridge registry', result.processWideSymbols.length === 0, result.processWideSymbols);
    result.symbolKeys = Object.fromEntries([...symbolKeys].map(([sid, keys]) => [sid, Object.fromEntries(keys)]));
    result.globalWrites = Object.fromEntries([...globalWrites].map(([sid, keys]) => [sid, [...keys]]));
    result.copyStats = copyStats;
  });

  await step('retention of closed A', async () => {
    await sleep(2000);
    result.timersLeftByA = liveTimers('A');
    const vmWatched = config.vm ? watchVmModules('A') : [];
    result.closeA = closeOut('A');
    retain(A, firstA, secondA);
    A = firstA = secondA = undefined;
    sessions.delete('A');
    const watched = ['A.agentSession1', 'A.agentSession2', 'A.runtime', 'A.mode', 'A.terminal', ...vmWatched];
    await collect();
    await sleep(500);
    await collect();
    // First pass: only the hooks the brief allows cleared. Second pass: also neutralise Pi core's single theme callback.
    const beforeThemeShim = watched.filter(label => !finalized.has(label));
    repointThemeCallback(B);
    await collect();
    await sleep(500);
    await collect();
    result.retention = { watched, finalized: [...finalized], retainedBeforeThemeShim: beforeThemeShim };
    result.retention.retained = watched.filter(label => !finalized.has(label));
    if (config.heapSnapshot && result.retention.retained.length) {
      result.heapSnapshot = v8.writeHeapSnapshot(path.join(config.root, `${config.name}.heapsnapshot`));
    }
  });
}

// vm: one module record per package in A's registry; closing A must release its whole extension graph.
function watchVmModules(sid) {
  const labels = new Set();
  for (const rec of vmLoader.registry(sid).records.values()) {
    const label = `A.vm:${rec.pkg}`;
    if (labels.has(label)) continue;
    labels.add(label);
    watch(label, rec.module);
    if (config.heapSnapshot) tag(rec.module, label);
  }
  return [...labels];
}

// Separate frame: the closed session's objects are only reachable from here while it runs.
function retain(A, firstA, secondA) {
  clearKnownHooks(A.runtime, [firstA, secondA]);
  for (const [label, target] of [['A.agentSession1', firstA], ['A.agentSession2', secondA], ['A.runtime', A.runtime], ['A.mode', A.mode], ['A.terminal', A.term]]) {
    watch(label, target);
    if (config.heapSnapshot) tag(target, label);
  }
  A.term.dispose();
}

async function memory() {
  const { count, layout } = config;
  const opened = [];
  await step(`open ${count} sessions (${layout})`, async () => {
    for (let i = 0; i < count; i++) {
      const cwd = layout === 'same' ? config.cwdA : path.join(config.root, `mem-cwd-${i}`);
      fs.mkdirSync(cwd, { recursive: true });
      const started = performance.now();
      const s = await openSession(`S${i}`, cwd);
      (result.openMs ??= []).push(Math.round(performance.now() - started));
      if (config.vm) (result.vmSessions ??= {})[s.id] = vmLoader.sessionStats(s.id);
      opened.push(s);
      await sleep(config.settleMs ?? 1200);
      await submit(s, `fixture fast M${i}`);
      await waitText(s, `M${i}-complete`, 20000);
    }
  });
  // pi-lazy loads its after-start packages ~100 ms after session_start; let those settle before measuring.
  await sleep(5000);
  await collect(3);
  result.awake = process.memoryUsage();
  result.heapCode = v8.getHeapCodeStatistics();
  result.heapSpaces = Object.fromEntries(v8.getHeapSpaceStatistics().map(sp => [sp.space_name, sp.space_used_size]));
  await measure('awake');
  result.copyStats = copyStats;
  await step('nap all', async () => { for (const s of opened) nap(s); });
  await sleep(500);
  await collect(4);
  result.napped = process.memoryUsage();
  result.probe = globalThis.__sharedIsolateProbe && { moduleEvals: globalThis.__sharedIsolateProbe.moduleEvals, factoryCalls: globalThis.__sharedIsolateProbe.factoryCalls };
  result.probeTs = globalThis.__sharedIsolateProbeTs;
  await measure('napped');
}

// The driver measures footprint and RSS from outside while the child waits.
function measure(label) {
  if (!process.send) return;
  return new Promise(resolve => {
    process.once('message', message => { if (message === `measured:${label}`) resolve(); });
    process.send({ measure: label });
  });
}

const deadline = setTimeout(() => { log('scenario deadline hit'); finish(); }, config.deadlineMs ?? 240000);
async function finish() {
  clearTimeout(deadline);
  if (config.vm) result.vm = { code: vmLoader.codeStats, loader: vmLoader.stats, live: vmLoader.liveSessions(), heapCode: v8.getHeapCodeStatistics() };
  result.audit = auditReport();
  result.exits = exits;
  result.failures = failures;
  fs.writeFileSync(path.join(config.outDir, `${config.name}.json`), JSON.stringify(result, null, 1));
  log(`done: steps ${result.steps.filter(s => s.ok).length}/${result.steps.length}, checks ${result.checks.filter(c => c.ok).length}/${result.checks.length}, failures ${failures.length}`);
  realExit(0);
}

// Open and quit sessions one after another next to a survivor: heap growth per closed session is what stays retained.
async function churn() {
  const survivor = await openSession('S0', config.cwdA);
  await sleep(config.settleMs ?? 1200);
  await submit(survivor, 'fixture fast M0');
  await waitText(survivor, 'M0-complete', 20000);
  await sleep(3000);
  await collect();
  result.heap = [heapNow()];
  result.closes = [];
  for (let i = 1; i <= config.count; i++) {
    await step(`open+quit K${i}`, () => churnOne(`K${i}`, survivor));
    await sleep(1000);
    await collect();
    result.heap.push(heapNow());
  }
  const used = result.heap.map(h => h.heapUsed);
  result.retainedPerClose = (used.at(-1) - used[1]) / Math.max(1, used.length - 2);
  result.firstClose = used[1] - used[0];
  await measure('churned');
}
async function churnOne(id, survivor) {
  const s = await openSession(id, config.cwdA);
  await sleep(config.settleMs ?? 1200);
  await submit(s, `fixture fast ${id}x`);
  await waitText(s, `${id}x-complete`, 20000);
  const first = s.runtime.session;
  await submit(s, '/quit');
  const deadline = Date.now() + 15000;
  while (!s.closed && Date.now() < deadline) await sleep(50);
  if (!s.closed) throw new Error(`${id} did not exit`);
  await sleep(500);
  const closed = closeOut(id);
  result.closes.push({ id, ledger: closed.ledger.byPkg, exitListeners: closed.globals?.exitListeners });
  clearKnownHooks(s.runtime, [first, s.runtime.session]);
  s.term.dispose();
  repointThemeCallback(survivor);
  sessions.delete(id);
  sessionInfo.delete(id);
}
const heapNow = () => { const { heapUsed, external, arrayBuffers, rss } = process.memoryUsage(); return { heapUsed, external, arrayBuffers, rss }; };

// Heap cost of one more copy of each extension package: load its entry points N times (Pi's uncached loadExtensions,
// factory included) in N fresh session contexts after a full session S0 has loaded everything once.
async function percopy() {
  const S0 = await openSession('S0', config.cwdA);
  await sleep(3000);
  const info = makeInfo(where);
  const groups = new Map();
  for (let file of S0.extensions) {
    if (config.vm) file = file.replace(/^<inline:(.*)>$/, '$1');
    const pkg = info(fs.existsSync(file) ? fs.realpathSync(file) : file)?.pkg;
    if (pkg && pkg !== 'probe' && (!config.snapshots || config.snapshots.includes(pkg))) groups.set(pkg, [...(groups.get(pkg) ?? []), file]);
  }
  const copies = config.copiesN ?? 4;
  result.percopy = {};
  // snapshots: heap snapshots after copies 2 and 3 of the listed packages; statediff.mjs diffs them by node id.
  const snapDir = config.snapshots && fs.mkdtempSync('/tmp/light-vm-snap-');
  let k = 0;
  for (const [pkg, files] of groups) {
    k++;
    await step(`copies of ${pkg}`, async () => {
      await collect();
      const before = heapNow();
      const held = [], heaps = [], errors = new Set(), snapshots = [];
      for (let r = 0; r < copies; r++) {
        const sid = `P${k}x${r}`;
        sessionInfo.set(sid, { cwd: config.cwdA });
        // vm: the session's own module instances (state) plus the factory's registrations; code is shared.
        const loaded = await als.run({ session: sid, cwd: config.cwdA }, () => (config.vm ? loadVm(sid, files) : loadExtensions(files, config.cwdA)));
        for (const e of loaded.errors) errors.add(e.error.slice(0, 200));
        held.push(loaded);
        await collect(3);
        heaps.push(heapNow());
        if (snapDir && (r === 1 || r === 2)) snapshots.push(v8.writeHeapSnapshot(path.join(snapDir, `${k}-${r}.heapsnapshot`)));
      }
      const mib = n => +(n / 2 ** 20).toFixed(2);
      result.percopy[pkg] = {
        files: files.length,
        firstMiB: mib(heaps[0].heapUsed - before.heapUsed),
        marginalMiB: mib((heaps.at(-1).heapUsed - heaps[0].heapUsed) / (copies - 1)),
        marginalExternalMiB: mib((heaps.at(-1).external - heaps[0].external) / (copies - 1)),
        errors: [...errors],
        ...(snapshots.length ? { snapshots } : {}),
      };
      for (let r = 0; r < copies; r++) closeOut(`P${k}x${r}`);
      held.length = 0;
    });
  }
  result.copyStats = copyStats;
  await measure('percopy');
}

async function loadVm(sid, files) {
  const loaded = { extensions: [], errors: [] };
  for (const file of files) {
    try { loaded.extensions.push(await loadExtensionFromFactory(await vmLoader.loadFactory(sid, file), config.cwdA, createEventBus(), createExtensionRuntime(), file)); }
    catch (error) { loaded.errors.push({ path: file, error: String(error?.message ?? error) }); }
  }
  return loaded;
}

const scenarios = { memory, crosstalk, churn, percopy, differential: () => differential({ config, result, step, check, closeOut, info: makeInfo(where) }) };
await scenarios[config.scenario]();
await finish();
