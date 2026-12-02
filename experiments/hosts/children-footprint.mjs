// Total footprint (parent + ALL descendants + detached daemons) of Pi sessions with the user's real extension config.
//   S: one stock `pi` process per session on a PTY.   I: one Node isolate running N sessions (experiments/shared-isolate).
// node children-footprint.mjs --modes S,I --sizes 1,5,10 --reps 3 [--homes shared|per-session] [--layout same|distinct] [--out file.jsonl]
// Every process this run starts carries the run's sandbox HOME in its environment (ps -E), so descendants and detached
// daemons are attributed by HOME prefix and killed at the end; the user's own processes never match.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { NODE, prepare } from '../shared-isolate/sandbox.mjs';
import { has, terminal } from '../../host/test/helpers.mjs';

const execFileP = promisify(execFile);
const here = path.dirname(new URL(import.meta.url).pathname);
const REAL_AGENT = path.join(os.homedir(), '.pi/agent');
const CLI = path.resolve(here, '../../host/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MiB = 1024 * 1024;
// session.mjs would load Pi and patch process.exit in the driver, so name the fixture directly.
const FIXTURE = path.resolve(here, '../shared-isolate/fixture-provider.mjs');

if (process.execPath !== NODE) throw new Error(`run with ${NODE}, got ${process.execPath}`);

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const modes = (args.modes ?? 'S,I').split(',');
const sizes = (args.sizes ?? '1,5,10').split(',').map(Number);
const reps = Number(args.reps ?? 3);
const repStart = Number(args.repStart ?? 1);
const homesMode = args.homes ?? 'shared';
const layout = args.layout ?? 'same';
const orphanMs = Number(args.orphanMs ?? 30000);
const settleMax = Number(args.settleMax ?? 180000);
const stamp = args.stamp ?? new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
const tmpRoot = `/tmp/light-children-${stamp}`;
const out = path.resolve(here, 'results', args.out ?? `children-footprint-${stamp}.jsonl`);
fs.mkdirSync(path.dirname(out), { recursive: true });

// ---------- process snapshots ----------
function snapshot() {
  const rows = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,rss=,stat=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n').filter(Boolean);
  const procs = new Map();
  for (const row of rows) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(row);
    if (m) procs.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]) * 1024, stat: m[4], cmd: m[5] });
  }
  // The environment is appended after the command by -E; only HOME is needed.
  for (const row of execFileSync('ps', ['-axwwE', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 28 }).split('\n')) {
    const m = /^\s*(\d+)\s.* HOME=(\/tmp\/light-children-[^ ]*)/.exec(row);
    if (m && procs.has(Number(m[1]))) procs.get(Number(m[1])).home = m[2];
  }
  return procs;
}
const descendants = (procs, roots) => {
  const found = new Set(roots.filter(pid => procs.has(pid)));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs.values()) if (!found.has(p.pid) && found.has(p.ppid)) { found.add(p.pid); grew = true; }
  }
  return found;
};
// A run's processes: descendants of its roots, plus anything whose environment carries its sandbox HOME (detached daemons).
function mine(procs, roots, prefix) {
  const set = descendants(procs, roots);
  for (const p of procs.values()) if (p.home?.startsWith(prefix) && p.pid !== process.pid) set.add(p.pid);
  for (const pid of descendants(procs, [...set])) set.add(pid);
  set.delete(process.pid);
  return set;
}

async function footprints(pids) {
  const result = new Map();
  const queue = [...pids];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let pid; (pid = queue.shift()) !== undefined;) {
      try {
        const { stdout } = await execFileP('footprint', ['-p', String(pid)], { encoding: 'utf8' });
        const m = /Footprint:\s*([\d.]+)\s*([KMG]?B)/.exec(stdout);
        if (m) result.set(pid, Number(m[1]) * { B: 1, KB: 1024, MB: MiB, GB: 1024 ** 3 }[m[2]]);
      } catch { /* exited between ps and footprint */ }
    }
  }));
  return result;
}

// ---------- classification ----------
const normalize = cmd => cmd
  .replace(/\/tmp\/light-children-[^/\s]+\/[^/\s]+\/[^/\s]+/g, '<SBX>')
  .replace(/\/private\/tmp\/shared-isolate-ext/g, '<CLONE>').replace(/\/tmp\/shared-isolate-ext/g, '<CLONE>')
  .replace(/\/Users\/jacob\/Documents\/GitHub\/light\/\.port\/trees\/pi-server-build/g, '<WT>')
  .replace(/\/Users\/jacob\/\.asdf\/installs\/nodejs\/[\d.]+\/bin\//g, '')
  .replace(/\/Users\/jacob/g, '~')
  .replace(/\s+/g, ' ').trim().slice(0, 170);

const OWNERS = [
  [/premind/i, 'premind'],
  [/\bbrowse\b.*\bmcp\b|@opencode\/browse|browse mcp/i, 'browse MCP (pi-mcp-adapter)'],
  [/pi-intercom|intercom/i, 'pi-intercom'],
  [/pi-sessions/i, 'pi-sessions'],
  [/codemode/i, 'codemode'],
  [/lens|lsp|typescript-language-server|pyright/i, 'lens/LSP'],
];
function classify(p, procs, roots) {
  const chain = [];
  for (let q = p, n = 0; q && n < 8; q = procs.get(q.ppid), n++) chain.push(q.cmd);
  const own = p.cmd;
  if (roots.includes(p.pid)) return { kind: 'parent', owner: /children-footprint-run/.test(own) ? 'pi (shared isolate host)' : 'pi (stock)' };
  for (const [re, owner] of OWNERS) if (re.test(own)) return { kind: 'child', owner };
  // esbuild / tsx helpers carry no extension name of their own: inherit from the nearest owned ancestor.
  for (const cmd of chain.slice(1)) for (const [re, owner] of OWNERS) if (re.test(cmd)) return { kind: 'child', owner };
  return { kind: 'child', owner: 'unattributed' };
}

async function measureSet(procs, pids, label, roots) {
  const fp = await footprints(pids);
  const rows = [...pids].filter(pid => procs.has(pid)).map(pid => {
    const p = procs.get(pid);
    const c = classify(p, procs, roots);
    const parent = procs.get(p.ppid);
    return { pid, ppid: p.ppid, ...c, cmd: normalize(p.cmd), parentCmd: parent && pids.has(p.ppid) ? normalize(parent.cmd) : null, detached: p.ppid === 1, rssMiB: p.rss / MiB, footprintMiB: (fp.get(pid) ?? NaN) / MiB };
  });
  const sum = (set, key) => set.reduce((a, r) => a + (Number.isFinite(r[key]) ? r[key] : 0), 0);
  const parents = rows.filter(r => r.kind === 'parent'), children = rows.filter(r => r.kind === 'child');
  const groups = {};
  for (const r of children) {
    const g = (groups[`${r.owner} | ${r.cmd}`] ??= { owner: r.owner, cmd: r.cmd, count: 0, footprintMiB: 0, rssMiB: 0, detached: 0 });
    g.count++; g.footprintMiB += r.footprintMiB || 0; g.rssMiB += r.rssMiB; g.detached += r.detached ? 1 : 0;
  }
  return {
    label, processCount: rows.length,
    total: { footprintMiB: sum(rows, 'footprintMiB'), rssMiB: sum(rows, 'rssMiB') },
    parents: { count: parents.length, footprintMiB: sum(parents, 'footprintMiB'), rssMiB: sum(parents, 'rssMiB') },
    children: { count: children.length, footprintMiB: sum(children, 'footprintMiB'), rssMiB: sum(children, 'rssMiB') },
    byOwner: Object.entries(Object.groupBy(children, r => r.owner)).map(([owner, rs]) => [owner, { count: rs.length, footprintMiB: sum(rs, 'footprintMiB') }]).reduce((o, [k, v]) => ({ ...o, [k]: v }), {}),
    groups: Object.values(groups), processes: rows,
  };
}

// Wait until the run's process count and total RSS are stable (3 samples 3 s apart within 1%).
async function settle(roots, prefix, minMs = 10000) {
  const started = Date.now();
  await sleep(minMs);
  const samples = [];
  while (Date.now() - started < settleMax) {
    const procs = snapshot();
    const set = mine(procs, roots, prefix);
    samples.push({ count: set.size, rss: [...set].reduce((a, pid) => a + procs.get(pid).rss, 0) });
    const last = samples.slice(-3);
    if (last.length === 3 && last.every(s => s.count === last[0].count && Math.abs(s.rss - last[0].rss) <= last[0].rss * 0.01)) return { settledMs: Date.now() - started, samples: samples.length };
    await sleep(3000);
  }
  return { settledMs: Date.now() - started, samples: samples.length, unsettled: true };
}

// ---------- sandbox ----------
function sandboxFor(runName) {
  const sandbox = prepare('all', `../${path.basename(tmpRoot)}/${runName}`);
  for (const name of ['mcp.json', 'mcp-cache.json']) if (fs.existsSync(path.join(REAL_AGENT, name))) fs.copyFileSync(path.join(REAL_AGENT, name), path.join(sandbox.agentDir, name));
  // `browse` (the MCP command) lives in ~/.bun/bin.
  sandbox.env.PATH = `${sandbox.env.PATH}:${os.homedir()}/.bun/bin`;
  return sandbox;
}
const killAll = (pids, signal = 'SIGKILL') => { for (const pid of pids) try { process.kill(pid, signal); } catch { /* gone */ } };
const sweep = prefix => { const procs = snapshot(); const mineNow = [...procs.values()].filter(p => p.home?.startsWith(prefix)).map(p => p.pid); killAll(mineNow); return mineNow.length; };
const swap = () => { try { return execFileSync('sysctl', ['-n', 'vm.swapusage'], { encoding: 'utf8' }).trim(); } catch { return null; } };

// Poll for `ms` once a second: when does each recorded (or newly attributed) pid disappear? Zombies (stat Z) count as dead.
async function watchOrphans(known, roots, prefix, ms) {
  const deaths = new Map();
  const started = Date.now();
  let last;
  while (Date.now() - started <= ms) {
    const procs = snapshot();
    last = procs;
    const set = mine(procs, roots, prefix);
    for (const pid of set) known.add(pid);
    for (const pid of known) {
      const p = procs.get(pid);
      if (!deaths.has(pid) && (!p || p.stat.startsWith('Z'))) deaths.set(pid, (Date.now() - started) / 1000);
    }
    await sleep(1000);
  }
  const survivors = [...known].filter(pid => !deaths.has(pid) && last.has(pid));
  const fp = await footprints(new Set(survivors));
  return {
    watchedS: ms / 1000,
    deathTimesS: Object.fromEntries(deaths),
    survivors: survivors.map(pid => ({ pid, cmd: normalize(last.get(pid).cmd), ppid: last.get(pid).ppid, footprintMiB: (fp.get(pid) ?? NaN) / MiB })),
    survivorFootprintMiB: survivors.reduce((a, pid) => a + (fp.get(pid) ?? 0) / MiB, 0),
  };
}

// ---------- mode S ----------
async function runS(n, rep) {
  const runName = `S-${n}-${homesMode}-r${rep}`;
  const prefix = `${tmpRoot}/${runName}/`;
  const shared = homesMode === 'shared' ? sandboxFor(`${runName}/shared`) : null;
  const ttys = [];
  const row = { mode: 'S', n, rep, homes: homesMode, layout };
  try {
    for (let i = 0; i < n; i++) {
      const sb = shared ?? sandboxFor(`${runName}/s${i}`);
      const cwd = layout === 'distinct' ? path.join(sb.root, `cwd-${i}`) : sb.cwdA;
      fs.mkdirSync(cwd, { recursive: true });
      const tty = terminal(NODE, [CLI, '--extension', FIXTURE, '--provider', 'light-fixture', '--model', 'synthetic-v1'], { cwd, env: sb.env });
      ttys.push(tty);
      await tty.waitForScreen('Pi ready', s => has(s, 'synthetic-v1') || has(s, 'light-fixture'), { ms: 60000 });
      await sleep(1200);
      tty.write(`fixture fast M${i}`);
      await tty.waitForScreen('prompt typed', s => has(s, `fixture fast M${i}`));
      tty.write('\r');
      await tty.waitForScreen(`M${i}-complete`, s => has(s, `M${i}-complete`), { ms: 60000 });
    }
    const roots = ttys.map(t => t.pid);
    row.settle = await settle(roots, prefix);
    row.load = os.loadavg(); row.swap = swap();
    const procs = snapshot();
    const set = mine(procs, roots, prefix);
    row.measure = await measureSet(procs, set, 'natural', roots);
    // Orphan check: quit every session, then watch for 30 s.
    const known = new Set(set);
    const quitAt = Date.now();
    for (const t of ttys) t.write('/quit');
    await sleep(500);
    for (const t of ttys) t.write('\r');
    row.orphan = await watchOrphans(known, roots, prefix, orphanMs + 2000);
    row.orphan.quitSentAt = quitAt;
  } catch (error) {
    row.error = String(error?.stack ?? error).slice(0, 1500);
    row.screens = ttys.map(t => { try { return t.screen().rows.filter(Boolean).slice(-6); } catch { return null; } });
  } finally {
    const roots = ttys.map(t => t.pid);
    row.straysKilled = sweep(prefix);
    killAll(roots);
    for (const t of ttys) await t.dispose().catch(() => {});
    row.straysKilledAfter = sweep(prefix);
  }
  return row;
}

// ---------- mode I ----------
async function runI(n, rep) {
  const runName = `I-${n}-r${rep}`;
  const prefix = `${tmpRoot}/${runName}/`;
  const sb = sandboxFor(`${runName}/shared`);
  const row = { mode: 'I', n, rep, homes: 'shared', layout };
  const config = { count: n, layout, root: sb.root, cwdA: sb.cwdA };
  const child = spawn(NODE, ['--expose-gc', path.join(here, 'children-footprint-run.mjs'), JSON.stringify(config)], { cwd: sb.cwdA, env: sb.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr.on('data', c => { stderr = (stderr + c).slice(-6000); });
  child.stdout.resume();
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  const event = name => new Promise((resolve, reject) => {
    const onMessage = m => { if (m?.ev === name) { child.off('message', onMessage); clearTimeout(timer); resolve(m); } };
    const timer = setTimeout(() => { child.off('message', onMessage); reject(new Error(`timeout waiting ${name}`)); }, 300000);
    child.on('message', onMessage);
  });
  try {
    await event('ready');
    row.settle = await settle([child.pid], prefix);
    row.load = os.loadavg(); row.swap = swap();
    let procs = snapshot();
    let set = mine(procs, [child.pid], prefix);
    row.measure = await measureSet(procs, set, 'natural', [child.pid]);
    row.isolateNatural = (await new Promise(resolve => { child.send('gc'); event('gc-done').then(resolve); }));
    await sleep(1000);
    procs = snapshot();
    set = mine(procs, [child.pid], prefix);
    row.measureGc = await measureSet(procs, set, 'post-gc', [child.pid]);
    // Orphan check, phase A: sessions quit while the host stays alive (does anything kill their children?).
    const known = new Set(set);
    child.send('quit-all');
    const quitDone = event('quit-done').catch(() => null);
    row.orphanSessionsQuit = await watchOrphans(known, [child.pid], prefix, orphanMs + 2000);
    row.quitDone = await quitDone;
    // Phase B: the host exits.
    child.send('exit');
    row.orphanHostExit = await watchOrphans(known, [], prefix, orphanMs + 2000);
    row.hostExit = await Promise.race([exited, sleep(5000).then(() => 'still running')]);
  } catch (error) {
    row.error = String(error?.stack ?? error).slice(0, 1500);
  } finally {
    row.stderrTail = stderr.slice(-1500);
    row.straysKilled = sweep(prefix);
    killAll([child.pid]);
    row.straysKilledAfter = sweep(prefix);
  }
  return row;
}

// ---------- main ----------
const baselineStrays = () => [...snapshot().values()].filter(p => p.home?.startsWith('/tmp/light-children-')).length;
console.log(`stamp ${stamp} out ${out} modes ${modes} sizes ${sizes} reps ${reps} homes ${homesMode} layout ${layout} load ${os.loadavg().map(x => x.toFixed(1))}`);
for (let rep = repStart; rep <= reps; rep++) {
  for (const n of sizes) {
    for (const mode of modes) {
      const started = Date.now();
      const row = await (mode === 'S' ? runS : runI)(n, rep);
      row.stamp = stamp; row.wallMs = Date.now() - started;
      fs.appendFileSync(out, `${JSON.stringify(row)}\n`);
      const m = row.measure;
      console.log(`${mode} n=${n} rep=${rep} total=${m?.total.footprintMiB.toFixed(0)} parents=${m?.parents.footprintMiB.toFixed(0)}(${m?.parents.count}) children=${m?.children.footprintMiB.toFixed(0)}(${m?.children.count}) load=${row.load?.[0].toFixed(1)} err=${row.error ? row.error.split('\n')[0] : '-'} wall=${(row.wallMs / 1000).toFixed(0)}s`);
    }
  }
}
console.log(`leftover attributed processes: ${baselineStrays()}`);
