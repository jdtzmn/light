// Median of repeated benchmark.mjs runs as Markdown tables.
//   node summarize.mjs matrix-1.jsonl matrix-2.jsonl ...
// Rows from `--extensions real|eager` runs also get the host/children split and the B-over-A saving per session.
import { readFileSync } from 'node:fs';

const rows = process.argv.slice(2).flatMap(file => readFileSync(file, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line)));
const median = values => {
  const sorted = values.filter(value => value !== undefined).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : undefined;
};
const max = values => Math.max(...values.filter(value => value !== undefined));
const groups = Map.groupBy(rows, row => `${row.extensions ?? 'none'}|${row.transcript}|${row.n}|${row.model}`);
const cell = value => value === undefined || Number.isNaN(value) || value === -Infinity ? '–' : Math.round(value);
const pick = (group, path) => median(group.map(row => path.split('.').reduce((value, key) => value?.[key], row)));

for (const extensions of [...new Set(rows.map(row => row.extensions ?? 'none'))]) {
  for (const transcript of [...new Set(rows.map(row => row.transcript))]) {
    const sizes = [...new Set(rows.map(row => row.n))].sort((a, b) => a - b);
    const have = model => sizes.filter(n => groups.has(`${extensions}|${transcript}|${n}|${model}`));
    if (!have('dedicated').length && !have('worker').length) continue;
    console.log(`\n### Extensions: ${extensions}, transcript: ${transcript} (median of ${Math.max(...[...groups.values()].map(group => group.length))} runs; MiB phys_footprint, whole tree)\n`);
    console.log('| N | model | awake | napped | woken | napped/session | woken/session | RSS napped | host napped | children napped (procs) | p99 idle | p99 wake | p99 start |');
    console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const n of sizes) {
      for (const model of ['dedicated', 'worker']) {
        const group = groups.get(`${extensions}|${transcript}|${n}|${model}`);
        if (!group) continue;
        const base = model === 'worker' ? pick(group, 'host.footprint') : 0;
        const napped = pick(group, 'napped.footprint'), woken = pick(group, 'woken.footprint');
        console.log(`| ${n} | ${model} | ${cell(pick(group, 'awake.footprint'))} | ${cell(napped)} | ${cell(woken)} | ${cell((napped - base) / n)} | ${cell((woken - base) / n)} | ${cell(pick(group, 'napped.rss'))} | ${cell(pick(group, 'napped.hostFootprint'))} | ${cell(pick(group, 'napped.childFootprint'))} (${cell(pick(group, 'napped.childProcesses'))}) | ${cell(max(group.map(row => row.idleKeys?.p99)))} | ${cell(max(group.map(row => row.wakeKeys?.p99)))} | ${cell(max(group.map(row => row.startKeys?.p99)))} |`);
      }
    }
    console.log(`\nSaving of worker over dedicated per session (MiB, (A - B) / N; total tree and host processes only; swap: ${[...new Set(rows.filter(row => (row.extensions ?? 'none') === extensions).map(row => row.swap))].join(' | ')})\n`);
    console.log('| N | awake | napped | woken | awake, host only | napped, host only | woken, host only |');
    console.log('|---|---|---|---|---|---|---|');
    for (const n of sizes) {
      const a = groups.get(`${extensions}|${transcript}|${n}|dedicated`), b = groups.get(`${extensions}|${transcript}|${n}|worker`);
      if (!a || !b) continue;
      const save = path => (pick(a, path) - pick(b, path)) / n;
      console.log(`| ${n} | ${cell(save('awake.footprint'))} | ${cell(save('napped.footprint'))} | ${cell(save('woken.footprint'))} | ${cell(save('awake.hostFootprint'))} | ${cell(save('napped.hostFootprint'))} | ${cell(save('woken.hostFootprint'))} |`);
    }
  }
}

// What the extensions spawned, from the awake measurement of the largest run of each kind.
for (const [key, group] of groups) {
  const [extensions, transcript, n, model] = key.split('|');
  if (extensions === 'none' || transcript !== 'empty' || n !== '10') continue;
  const children = Object.entries(group.at(-1).awake.children ?? {});
  const strays = [...new Set(group.flatMap(row => row.strays ?? []).filter(command => /light-real-ext|\.bun|\.asdf|esbuild|tsx|browse/.test(command)))];
  console.log(`\n### Children at N=${n}, ${extensions} (${model}, awake, last run)\n`);
  console.log(children.length ? '| command | count | MiB footprint |\n|---|---|---|' : 'none');
  for (const [command, { count, footprint }] of children.sort((a, b) => b[1].footprint - a[1].footprint)) console.log(`| \`${command}\` | ${count} | ${footprint} |`);
  // macOS daemons launchd starts during a run also show up as strays; only extension-looking ones are listed.
  if (strays.length) console.log(`\nDetached processes outside the tree: ${strays.map(command => `\`${command}\``).join(', ')}`);
}
