// Child entry: node --expose-gc run.mjs '<json config>'. instrument.mjs must load before Pi.
import { addRoot, auditReport, exits, failures, harnessWrite, liveTimers, realExit } from './instrument.mjs';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { CLONE } from './sandbox.mjs';
import { FIXTURE, PROBE, PROBE_TS, clearKnownHooks, repointThemeCallback, nap, openSession, release, sessions, submit, view, waitFor, waitText } from './session.mjs';

const config = JSON.parse(process.argv[2]);
// Extensions load through the sandbox agent dir's symlinks or their /private/tmp realpaths.
for (const base of [CLONE, process.env.PI_CODING_AGENT_DIR]) for (const root of new Set([base, fs.realpathSync(base)])) addRoot(`${root}/`);
addRoot(FIXTURE, 'fixture');
addRoot(PROBE, 'probe');
addRoot(PROBE_TS, 'probe');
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

  await step('retention of closed A', async () => {
    await sleep(2000);
    result.timersLeftByA = liveTimers('A');
    retain(A, firstA, secondA);
    A = firstA = secondA = undefined;
    sessions.delete('A');
    const watched = ['A.agentSession1', 'A.agentSession2', 'A.runtime', 'A.mode', 'A.terminal'];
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
      const s = await openSession(`S${i}`, cwd);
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
  await measure('awake');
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
  result.audit = auditReport();
  result.exits = exits;
  result.failures = failures;
  fs.writeFileSync(path.join(config.outDir, `${config.name}.json`), JSON.stringify(result, null, 1));
  log(`done: steps ${result.steps.filter(s => s.ok).length}/${result.steps.length}, checks ${result.checks.filter(c => c.ok).length}/${result.checks.length}, failures ${failures.length}`);
  realExit(0);
}

await (config.scenario === 'memory' ? memory() : crosstalk());
await finish();
