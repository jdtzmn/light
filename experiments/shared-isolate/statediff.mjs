// node statediff.mjs <percopy result json> [--keep]
// For each package with two heap snapshots (percopy --snapshots=<pkg,...>: after its 2nd and 3rd copy), sums the
// self size of nodes present only in the later snapshot (V8 node ids are stable within a process), i.e. what one
// more session's copy of the package holds, grouped by node type and constructor name. Deletes the snapshots.
import fs from 'node:fs';

const [file] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const keep = process.argv.includes('--keep');
const result = JSON.parse(fs.readFileSync(file, 'utf8'));
const mib = n => (n / 2 ** 20).toFixed(2);

// Heap snapshots exceed what JSON.parse takes comfortably: scan the nodes array as bytes, parse only meta and strings.
function load(snapshotFile) {
  const buf = fs.readFileSync(snapshotFile);
  const nodesAt = buf.indexOf('"nodes":[');
  const meta = JSON.parse(`${buf.subarray(0, nodesAt).toString().replace(/,\s*$/, '')}}`).snapshot.meta;
  const nodes = [];
  let n = 0, inNum = false;
  for (let i = nodesAt + 9; ; i++) {
    const c = buf[i];
    if (c >= 48 && c <= 57) { n = n * 10 + (c - 48); inNum = true; }
    else { if (inNum) nodes.push(n); n = 0; inNum = false; if (c === 93) break; }
  }
  const stringsAt = buf.indexOf('"strings":[');
  const end = buf.lastIndexOf(']');
  const strings = JSON.parse(buf.subarray(stringsAt + 10, end + 1).toString());
  return { meta, nodes, strings };
}

function diff(a, b) {
  const fields = b.meta.node_fields;
  const width = fields.length;
  const [T, N, I, S] = ['type', 'name', 'id', 'self_size'].map(f => fields.indexOf(f));
  const types = b.meta.node_types[0];
  const before = new Set();
  for (let i = 0; i < a.nodes.length; i += width) before.add(a.nodes[i + I]);
  const groups = new Map();
  const big = [];
  let total = 0, count = 0;
  for (let i = 0; i < b.nodes.length; i += width) {
    if (before.has(b.nodes[i + I])) continue;
    const type = types[b.nodes[i + T]];
    const size = b.nodes[i + S];
    const name = b.strings[b.nodes[i + N]];
    const key = type === 'object' || type === 'closure' || type === 'hidden' || type === 'code' || type === 'native' ? `${type}:${String(name).slice(0, 60)}` : type;
    const g = groups.get(key) ?? { count: 0, size: 0 };
    g.count++; g.size += size;
    groups.set(key, g);
    total += size; count++;
    if (size > 64 * 1024) big.push({ type, size, name: String(name).slice(0, 100).replace(/\s+/g, ' ') });
  }
  return { total, count, top: [...groups].sort((x, y) => y[1].size - x[1].size).slice(0, 14), big: big.sort((x, y) => y.size - x.size).slice(0, 8) };
}

for (const [pkg, row] of Object.entries(result.percopy ?? {})) {
  if (row.snapshots?.length !== 2) continue;
  const [a, b] = row.snapshots.map(load);
  const d = diff(a, b);
  console.log(`\n### ${pkg}: ${mib(d.total)} MiB in ${d.count} new nodes (percopy marginal ${row.marginalMiB} MiB)\n`);
  console.log('| node type:name | count | MiB |');
  console.log('|---|---:|---:|');
  for (const [key, g] of d.top) console.log(`| ${key.replace(/\|/g, '\\|')} | ${g.count} | ${mib(g.size)} |`);
  for (const n of d.big) console.log(`- ${n.type} ${mib(n.size)} MiB: ${JSON.stringify(n.name)}`);
  if (!keep) for (const f of row.snapshots) fs.rmSync(f, { force: true });
}
