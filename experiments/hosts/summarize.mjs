// Median of repeated benchmark.mjs runs as Markdown tables.
//   node summarize.mjs matrix-1.jsonl matrix-2.jsonl ...
import { readFileSync } from 'node:fs';

const rows = process.argv.slice(2).flatMap(file => readFileSync(file, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)));
const median = values => {
  const sorted = values.filter(value => value !== undefined).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : undefined;
};
const max = values => Math.max(...values.filter(value => value !== undefined));
const groups = Map.groupBy(rows, row => `${row.transcript}|${row.n}|${row.model}`);
const cell = value => value === undefined || value === -Infinity ? '–' : Math.round(value);

for (const transcript of [...new Set(rows.map(row => row.transcript))]) {
  console.log(`\n### Transcript: ${transcript} (median of ${Math.max(...[...groups.values()].map(group => group.length))} runs; MiB phys_footprint, whole tree)\n`);
  console.log('| N | model | awake | napped | woken | napped/session | RSS napped | p99 idle | p99 wake | p99 start |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  for (const n of [...new Set(rows.map(row => row.n))].sort((a, b) => a - b)) {
    for (const model of ['dedicated', 'worker']) {
      const group = groups.get(`${transcript}|${n}|${model}`);
      if (!group) continue;
      const get = path => group.map(row => path.split('.').reduce((value, key) => value?.[key], row));
      const napped = median(get('napped.footprint'));
      const host = model === 'worker' ? median(get('host.footprint')) : 0;
      console.log(`| ${n} | ${model} | ${cell(median(get('awake.footprint')))} | ${cell(napped)} | ${cell(median(get('woken.footprint')))} | ${cell((napped - host) / n)} | ${cell(median(get('napped.rss')))} | ${cell(max(get('idleKeys.p99')))} | ${cell(max(get('wakeKeys.p99')))} | ${cell(max(get('startKeys.p99')))} |`);
    }
  }
}
