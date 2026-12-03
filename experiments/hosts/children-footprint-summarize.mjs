// Medians and markdown tables from experiments/hosts/results/children-footprint-*.jsonl.
// node children-footprint-summarize.mjs [results dir]
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? path.join(path.dirname(new URL(import.meta.url).pathname), 'results');
const rows = fs.readdirSync(dir).filter(f => /^children-footprint-.*\.jsonl$/.test(f))
  .flatMap(f => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n').map(line => ({ ...JSON.parse(line), file: f })));
const ok = rows.filter(r => !r.error && r.measure);
const median = xs => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN; };
const f0 = x => (Number.isFinite(x) ? x.toFixed(0) : '-');
const f1 = x => (Number.isFinite(x) ? x.toFixed(1) : '-');
const pick = (mode, n, homes = 'shared', layout = 'same') => ok.filter(r => r.mode === mode && r.n === n && r.homes === homes && r.layout === layout);
const med = (rs, fn) => median(rs.map(fn));
const out = [];
const log = (...a) => out.push(a.join(' '));

log(`rows ${rows.length}, ok ${ok.length}, errors ${rows.length - ok.length}`);
log(`load average at measurement (1 min), median: ${f1(median(ok.map(r => r.load[0])))}, range ${f1(Math.min(...ok.map(r => r.load[0])))}-${f1(Math.max(...ok.map(r => r.load[0])))}`);

// Table 1/2: totals and split.
const variants = [['shared', 'same'], ['per-session', 'same'], ['shared', 'distinct']];
log('\n### Totals (MiB, phys footprint, median of reps)\n');
log('| mode | HOME | cwd | N | reps | total | parents | parent procs | children | child procs | children % | I post-gc total |');
log('|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const [homes, layout] of variants) for (const n of [1, 5, 10]) for (const mode of ['S', 'I']) {
  const rs = pick(mode, n, homes, layout);
  if (!rs.length) continue;
  const total = med(rs, r => r.measure.total.footprintMiB), kids = med(rs, r => r.measure.children.footprintMiB);
  log(`| ${mode} | ${homes} | ${layout} | ${n} | ${rs.length} | ${f0(total)} | ${f0(med(rs, r => r.measure.parents.footprintMiB))} | ${f0(med(rs, r => r.measure.parents.count))} | ${f0(kids)} | ${f0(med(rs, r => r.measure.children.count))} | ${f0(100 * kids / total)}% | ${mode === 'I' ? f0(med(rs, r => r.measureGc.total.footprintMiB)) : ''} |`);
}

log('\n### Individual runs (total / parents / children MiB)\n');
for (const [homes, layout] of variants) for (const n of [1, 5, 10]) for (const mode of ['S', 'I']) {
  const rs = pick(mode, n, homes, layout);
  if (rs.length) log(`- ${mode} ${homes}/${layout} N=${n}: ${rs.map(r => `${f0(r.measure.total.footprintMiB)}/${f0(r.measure.parents.footprintMiB)}/${f0(r.measure.children.footprintMiB)}${r.mode === 'I' ? ` (gc ${f0(r.measureGc.total.footprintMiB)}/${f0(r.measureGc.parents.footprintMiB)})` : ''}`).join('; ')}`);
}

// Table 3: per child command at N=10 shared HOME, same cwd (S runs), with count scaling.
log('\n### Child commands (S, shared HOME, same cwd): count at N=1/5/10 and MiB each (median)\n');
log('| owner | command | N=1 | N=5 | N=10 | MiB each | MiB at N=10 | scaling |');
log('|---|---|---|---|---|---|---|---|');
const keys = new Map();
for (const r of pick('S', 10)) for (const g of r.measure.groups) keys.set(`${g.owner} | ${g.cmd}`, g);
const cell = (n, key) => median(pick('S', n).map(r => r.measure.groups.find(g => `${g.owner} | ${g.cmd}` === key)?.count ?? 0));
const each = key => median(pick('S', 10).map(r => { const g = r.measure.groups.find(g => `${g.owner} | ${g.cmd}` === key); return g ? g.footprintMiB / g.count : NaN; }));
let sharedMiB = 0, perSessionMiB = 0;
for (const [key, g] of [...keys].sort((a, b) => a[1].owner.localeCompare(b[1].owner) || b[1].footprintMiB - a[1].footprintMiB)) {
  const c1 = cell(1, key), c5 = cell(5, key), c10 = cell(10, key);
  const per = c10 > 1;
  const mib = c10 * each(key);
  if (per) perSessionMiB += mib; else sharedMiB += mib;
  log(`| ${g.owner} | \`${g.cmd.replace(/\|/g, '\\|').slice(0, 110)}\` | ${c1} | ${c5} | ${c10} | ${f1(each(key))} | ${f0(mib)} | ${per ? `per session (x${c10})` : 'one per HOME (deduped)'} |`);
}
log(`\nshared-per-HOME children at N=10: ${f0(sharedMiB)} MiB; per-session children at N=10: ${f0(perSessionMiB)} MiB`);

// Per-session HOME variant: command counts.
const psr = pick('S', 10, 'per-session');
if (psr.length) {
  log('\n### Child commands, S with a HOME per session (N=10)\n');
  log('| owner | command | count | MiB each |');
  log('|---|---|---|---|');
  const k2 = new Map();
  for (const r of psr) for (const g of r.measure.groups) k2.set(`${g.owner} | ${g.cmd}`, g);
  for (const [key, g] of [...k2].sort((a, b) => a[1].owner.localeCompare(b[1].owner))) {
    log(`| ${g.owner} | \`${g.cmd.replace(/\|/g, '\\|').slice(0, 110)}\` | ${median(psr.map(r => r.measure.groups.find(x => `${x.owner} | ${x.cmd}` === key)?.count ?? 0))} | ${f1(median(psr.map(r => { const x = r.measure.groups.find(x => `${x.owner} | ${x.cmd}` === key); return x ? x.footprintMiB / x.count : NaN; })))} |`);
  }
}

// By owner at N=10 for S and I.
log('\n### Children by extension at N=10 (shared HOME, same cwd; median MiB / procs)\n');
log('| owner | S MiB | S procs | I MiB | I procs |');
log('|---|---|---|---|---|');
const owners = new Set(); for (const r of [...pick('S', 10), ...pick('I', 10)]) for (const o of Object.keys(r.measure.byOwner)) owners.add(o);
for (const o of owners) log(`| ${o} | ${f0(med(pick('S', 10), r => r.measure.byOwner[o]?.footprintMiB ?? 0))} | ${f0(med(pick('S', 10), r => r.measure.byOwner[o]?.count ?? 0))} | ${f0(med(pick('I', 10), r => r.measure.byOwner[o]?.footprintMiB ?? 0))} | ${f0(med(pick('I', 10), r => r.measure.byOwner[o]?.count ?? 0))} |`);

// Orphans.
log('\n### Orphan check\n');
const orphanLine = (label, rs, key) => {
  const os = rs.map(r => r[key]).filter(Boolean);
  if (!os.length) return;
  const maxDeath = os.map(o => Math.max(0, ...Object.values(o.deathTimesS)));
  const surv = os.flatMap(o => o.survivors);
  const byCmd = {};
  for (const o of os) for (const [pid, t] of Object.entries(o.deathTimesS)) void pid, void t;
  log(`- ${label}: ${os.length} runs; last recorded death at ${f1(median(maxDeath))} s (max ${f1(Math.max(...maxDeath))} s) after the trigger; survivors after ${os[0].watchedS} s: ${surv.length}${surv.length ? ` (${[...new Set(surv.map(s => s.cmd.slice(0, 60)))].join('; ')})` : ''}`);
  void byCmd;
};
for (const n of [1, 5, 10]) {
  orphanLine(`S N=${n} (all sessions /quit)`, pick('S', n), 'orphan');
  orphanLine(`I N=${n} (sessions /quit, host alive)`, pick('I', n), 'orphanSessionsQuit');
  orphanLine(`I N=${n} (host then exits)`, pick('I', n), 'orphanHostExit');
}
orphanLine('S N=10 per-session HOME', pick('S', 10, 'per-session'), 'orphan');
// Per-command death time after /quit (S, shared HOME, N=5/10).
log('\nDeath time of each child command after `/quit` (S, shared HOME, N=10, median s since polling began, polling is 1 s):\n');
const deathBy = {};
for (const r of pick('S', 10)) {
  const cmdOf = Object.fromEntries(r.measure.processes.map(p => [p.pid, `${p.owner}: ${p.cmd.slice(0, 70)}`]));
  for (const [pid, t] of Object.entries(r.orphan.deathTimesS)) (deathBy[cmdOf[pid] ?? 'other'] ??= []).push(t);
}
for (const [cmd, ts] of Object.entries(deathBy).sort()) if (!cmd.startsWith('pi (stock)')) log(`- ${cmd}: ${f1(median(ts))} s (n=${ts.length})`);
// Same for I phase A.
log('\nDeath time after the sessions in the shared isolate `/quit` (I, N=10, host stays alive):\n');
const deathI = {};
for (const r of pick('I', 10)) {
  const cmdOf = Object.fromEntries(r.measure.processes.map(p => [p.pid, `${p.owner}: ${p.cmd.slice(0, 70)}`]));
  for (const [pid, t] of Object.entries(r.orphanSessionsQuit.deathTimesS)) (deathI[cmdOf[pid] ?? 'other'] ??= []).push(t);
}
for (const [cmd, ts] of Object.entries(deathI).sort()) if (!cmd.startsWith('pi (shared')) log(`- ${cmd}: ${f1(median(ts))} s (n=${ts.length})`);

// Headline answer.
log('\n### Headline (shared HOME, same cwd, N=10)\n');
const S10 = pick('S', 10), I10 = pick('I', 10);
const S1 = pick('S', 1), I1 = pick('I', 1);
const sTotal = med(S10, r => r.measure.total.footprintMiB), sKids = med(S10, r => r.measure.children.footprintMiB), sPar = med(S10, r => r.measure.parents.footprintMiB);
const iTotal = med(I10, r => r.measure.total.footprintMiB), iGcTotal = med(I10, r => r.measureGc.total.footprintMiB), iKids = med(I10, r => r.measure.children.footprintMiB), iPar = med(I10, r => r.measure.parents.footprintMiB), iGcPar = med(I10, r => r.measureGc.parents.footprintMiB);
log(`- S total ${f0(sTotal)} MiB = parents ${f0(sPar)} + children ${f0(sKids)} (${f0(100 * sKids / sTotal)}% children); per session ${f0(sTotal / 10)}`);
log(`- I total natural ${f0(iTotal)} (parent ${f0(iPar)}, children ${f0(iKids)}); after gc ${f0(iGcTotal)} (parent ${f0(iGcPar)})`);
log(`- S/I ratio at N=10: natural ${f1(sTotal / iTotal)}x, post-gc ${f1(sTotal / iGcTotal)}x`);
log(`- Parent-only ratio (JS side): natural ${f1(sPar / iPar)}x, post-gc ${f1(sPar / iGcPar)}x`);
log(`- I children are ${f0(100 * iKids / iGcTotal)}% of the post-gc isolate total; children as a share of S: ${f0(100 * sKids / sTotal)}%`);
// If browse MCP ran once per host: replace per-session browse by one pair.
const browse = med(I10, r => r.measure.byOwner['browse MCP (pi-mcp-adapter)']?.footprintMiB ?? 0);
const browse1 = med(I1, r => r.measure.byOwner['browse MCP (pi-mcp-adapter)']?.footprintMiB ?? 0);
log(`- browse MCP at N=10: ${f0(browse)} MiB over ${f0(med(I10, r => r.measure.byOwner['browse MCP (pi-mcp-adapter)']?.count ?? 0))} procs; one instance (N=1) ${f0(browse1)} MiB`);
log(`- I with browse MCP once per host: ${f0(iGcTotal - browse + browse1)} MiB (post-gc), ${f0(iTotal - browse + browse1)} natural; S/that = ${f1(sTotal / (iGcTotal - browse + browse1))}x post-gc`);
log(`- Only shared-per-HOME children left (browse removed entirely): ${f0(med(I10, r => r.measure.children.footprintMiB - (r.measure.byOwner['browse MCP (pi-mcp-adapter)']?.footprintMiB ?? 0)))} MiB`);
const psTotal = med(pick('S', 10, 'per-session'), r => r.measure.total.footprintMiB);
if (Number.isFinite(psTotal)) log(`- S with a HOME per session (no daemon dedupe): ${f0(psTotal)} MiB, S(per-session)/I(post-gc) = ${f1(psTotal / iGcTotal)}x`);
const dS = pick('S', 10, 'shared', 'distinct'), dI = pick('I', 10, 'shared', 'distinct');
if (dS.length && dI.length) log(`- Distinct cwds N=10: S ${f0(med(dS, r => r.measure.total.footprintMiB))}, I natural ${f0(med(dI, r => r.measure.total.footprintMiB))}, I post-gc ${f0(med(dI, r => r.measureGc.total.footprintMiB))}; S/I post-gc ${f1(med(dS, r => r.measure.total.footprintMiB) / med(dI, r => r.measureGc.total.footprintMiB))}x`);
console.log(out.join('\n'));
