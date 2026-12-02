// node copies-table.mjs [dir=results-copies]
// Medians over reps for the copies memory matrix, marginal cost per session, per-copy cost per package and churn.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(import.meta.dirname, process.argv[2] ?? 'results-copies');
const read = name => { const file = path.join(dir, `${name}.json`); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined; };
const median = values => { const s = values.filter(v => v !== undefined).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : undefined; };
const mib = bytes => bytes / 2 ** 20;
const f = (n, d = 1) => (n === undefined ? '–' : n.toFixed(d));

const variants = { baseline: '', own: '-copies-own', graph: '-copies-graph', vm: '-vm', 'vm-share': '-vm-share' };
const rows = {};
console.log('## Memory, eager extension set, same cwd (median of reps; phys_footprint / RSS / heapUsed / external, MiB)\n');
console.log('| variant | sessions | footprint | RSS | heapUsed | external | footprint reps |');
console.log('|---|---:|---:|---:|---:|---:|---|');
for (const [variant, suffix] of Object.entries(variants)) {
  for (const count of [1, 5, 10]) {
    const reps = [1, 2, 3].map(r => read(`memory-eager-same-${count}${suffix}-r${r}`)).filter(Boolean);
    if (!reps.length) continue;
    const row = {
      fp: median(reps.map(r => r.measured.awake.footprintMiB)),
      rss: median(reps.map(r => r.measured.awake.rssMiB)),
      heap: median(reps.map(r => mib(r.awake.heapUsed))),
      ext: median(reps.map(r => mib(r.awake.external))),
    };
    rows[`${variant}:${count}`] = row;
    console.log(`| ${variant} | ${count} | ${row.fp} | ${f(row.rss, 0)} | ${f(row.heap)} | ${f(row.ext)} | ${reps.map(r => r.measured.awake.footprintMiB).join(' / ')} |`);
  }
}
console.log('\n## Marginal cost per added session (MiB)\n');
console.log('| variant | footprint 1→10 | RSS 1→10 | heapUsed 1→10 | footprint 1→5 | heapUsed 1→5 |');
console.log('|---|---:|---:|---:|---:|---:|');
for (const variant of Object.keys(variants)) {
  const [a, b, c] = [1, 5, 10].map(n => rows[`${variant}:${n}`]);
  if (!a || !c) continue;
  console.log(`| ${variant} | ${f((c.fp - a.fp) / 9)} | ${f((c.rss - a.rss) / 9)} | ${f((c.heap - a.heap) / 9)} | ${b ? f((b.fp - a.fp) / 4) : '–'} | ${b ? f((b.heap - a.heap) / 4) : '–'} |`);
}

const percopy = Object.fromEntries(Object.entries(variants).map(([v, s]) => [v, read(`percopy-eager${s}`)?.percopy]).filter(([, p]) => p));
if (Object.keys(percopy).length) {
  const names = Object.keys(Object.values(percopy)[0]);
  const cols = Object.keys(percopy);
  console.log('\n## Heap per extra load of one package (marginal heapUsed MiB per copy, 4 loads)\n');
  console.log(`| package | ${cols.join(' | ')} |`);
  console.log(`|---|${cols.map(() => '---:').join('|')}|`);
  const totals = Object.fromEntries(cols.map(c => [c, 0]));
  for (const name of names.sort((x, y) => (percopy.own?.[y]?.marginalMiB ?? 0) - (percopy.own?.[x]?.marginalMiB ?? 0))) {
    for (const c of cols) totals[c] += percopy[c][name]?.marginalMiB ?? 0;
    console.log(`| ${name} | ${cols.map(c => f(percopy[c][name]?.marginalMiB, 2)).join(' | ')} |`);
  }
  console.log(`| **total** | ${cols.map(c => `**${f(totals[c])}**`).join(' | ')} |`);
}

console.log('\n## Churn (heapUsed retained per closed session, MiB)\n');
for (const file of fs.readdirSync(dir).filter(name => name.startsWith('churn-')).sort()) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  console.log(`- ${r.name}: first close ${f(mib(r.firstClose))}, per close ${f(mib(r.retainedPerClose))}, heap series ${r.heap.map(h => f(mib(h.heapUsed), 0)).join(' → ')}, footprint ${r.measured?.churned?.footprintMiB}`);
}
