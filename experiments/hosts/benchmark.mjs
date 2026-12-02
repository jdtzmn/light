// Host bake-off: whole-tree memory and key-to-paint latency for the dedicated host (one process per
// session) and the worker host (one process, one Worker per session).
//   node benchmark.mjs [--model dedicated|worker|both] [--sizes 1,5,10,20] [--transcript empty|2m|both] [--keys 200]
//                      [--settle ms] [--node-args '--max-semi-space-size=1']
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { connected, has, launch } from '../../host/test/helpers.mjs';
import { startWorkerHost } from '../../host/test/worker-helpers.mjs';

const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
};
const models = option('model', 'both') === 'both' ? ['dedicated', 'worker'] : [option('model')];
const sizes = option('sizes', '1,5,10,20').split(',').map(Number);
const transcripts = { empty: 0, '2m': 2 * 1024 * 1024 };
const transcriptNames = option('transcript', 'both') === 'both' ? Object.keys(transcripts) : [option('transcript')];
const keys = Number(option('keys', 200));
const settleMs = Number(option('settle', 3000));
// V8 flags apply to every isolate in a process, so the same flags tune a dedicated host and all workers.
const nodeArgs = option('node-args', '').split(' ').filter(Boolean);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const mib = bytes => Number((bytes / 1024 ** 2).toFixed(1));

// Every pid under root, root included.
function tree(root) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
  const pids = [root];
  for (let i = 0; i < pids.length; i++) for (const [pid, ppid] of rows) if (ppid === pids[i]) pids.push(pid);
  return pids;
}

function measure(roots) {
  let rss = 0, footprint = 0, processes = 0;
  for (const pid of roots.flatMap(tree)) {
    try {
      rss += Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) * 1024;
      const text = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8' });
      const match = /phys_footprint:\s*([\d.]+)\s*([KMG]?B)/.exec(text);
      footprint += Number(match[1]) * { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[match[2]];
      processes++;
    } catch { /* exited between ps and footprint */ }
  }
  return { rss: mib(rss), footprint: mib(footprint), processes };
}

const ready = tty => tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 60000 });

// Type distinct printable keys into one session and time each until it is painted on its screen.
// Each line starts with a unique marker so an unrepainted earlier line can never match.
let round = 0;
async function keyToPaint(tty, count, during) {
  const samples = [];
  let typed = '';
  const begin = async () => {
    typed = `q${round++}z`;
    tty.write(typed);
    await eventually('marker painted', () => tty.screen().rows.some(row => row.includes(typed)), { ms: 10000 });
  };
  await begin();
  let busy = Boolean(during);
  const work = during?.().finally(() => { busy = false; });
  // Keep sampling while the concurrent work runs so its whole duration is covered.
  for (let i = 0; i < count || busy; i++) {
    const key = String.fromCharCode(97 + (i % 26));
    typed += key;
    const tail = typed.slice(-20);
    const start = performance.now();
    tty.write(key);
    await eventually('key painted', () => tty.screen().rows.some(row => row.includes(tail)), { ms: 10000 });
    samples.push(performance.now() - start);
    if (typed.length >= 60) {
      tty.write('\x15'); // ctrl+u clears the editor line
      await eventually('editor cleared', () => !tty.screen().rows.some(row => row.includes(tail)), { ms: 10000 });
      await begin();
    }
  }
  await work;
  tty.write('\x15');
  samples.sort((a, b) => a - b);
  const pick = q => Number(samples[Math.min(samples.length - 1, Math.floor(q * samples.length))].toFixed(1));
  return { p50: pick(0.5), p99: pick(0.99), max: Number(samples.at(-1).toFixed(1)) };
}

async function dedicated(n, bytes) {
  const sandbox = createSandbox();
  const lives = [];
  try {
    for (let i = 0; i < n; i++) lives.push(launch(sandbox.session(`s${i}`, { bytes }), { nodeArgs }));
    await Promise.all(lives.map(live => ready(live.tty)));
    await Promise.all(lives.map(connected));
    return await scenario({
      roots: lives.map(live => live.tty.pid),
      sessions: lives.map(live => ({ tty: live.tty, request: live.request })),
      start: async () => {
        const live = launch(sandbox.session('late', { bytes }), { nodeArgs });
        lives.push(live);
        await ready(live.tty);
      },
    });
  } finally {
    await Promise.all(lives.map(live => live.tty.dispose()));
    sandbox.dispose();
  }
}

async function worker(n, bytes) {
  const sandbox = createSandbox();
  const host = await startWorkerHost({ nodeArgs });
  const sessions = [];
  try {
    const empty = measure([host.pid]);
    for (let i = 0; i < n; i++) sessions.push(await host.spawn(`s${i}`, sandbox.session(`s${i}`, { bytes })));
    await Promise.all(sessions.map(ready));
    return { host: empty, ...await scenario({
      roots: [host.pid],
      sessions: sessions.map(tty => ({ tty, request: tty.request })),
      start: async () => {
        const tty = await host.spawn('late', sandbox.session('late', { bytes }));
        sessions.push(tty);
        await ready(tty);
      },
    }) };
  } finally {
    await Promise.all(sessions.map(tty => tty.dispose()));
    await host.dispose();
    sandbox.dispose();
  }
}

async function scenario({ roots, sessions, start }) {
  await sleep(settleMs);
  const awake = measure(roots);
  const [probe, ...others] = sessions;
  const idleKeys = await keyToPaint(probe.tty, keys);
  for (const session of others) await session.request('nap');
  await sleep(settleMs);
  const napped = measure(roots);
  // The promotion budget's latency is for the other sessions while some start or wake.
  const wakeKeys = others.length ? await keyToPaint(probe.tty, keys, async () => {
    for (const session of others) {
      await session.request('wake');
      await session.request('nap');
    }
  }) : undefined;
  // Awake right after startup still holds start-up garbage; after a nap/wake cycle (which collects)
  // every session is awake and idle with its view rebuilt, the steady state of an attached session.
  for (const session of others) await session.request('wake');
  await sleep(settleMs);
  const woken = measure(roots);
  const startKeys = await keyToPaint(probe.tty, Math.min(keys, 100), start);
  return { awake, napped, woken, idleKeys, wakeKeys, startKeys };
}

const results = [];
for (const transcript of transcriptNames) {
  for (const n of sizes) {
    for (const model of models) {
      const started = performance.now();
      const result = await (model === 'dedicated' ? dedicated : worker)(n, transcripts[transcript]);
      const row = { model, transcript, n, nodeArgs: nodeArgs.join(' '), seconds: Number(((performance.now() - started) / 1000).toFixed(1)), ...result };
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }
}
