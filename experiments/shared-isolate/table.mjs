// Condense every per-variant crosstalk result into one line per variant: failures, retention and the
// process-global calls the extension itself made (Pi core, jiti and signal-exit excluded).
//   node table.mjs [results-dir]
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2] ?? new URL('./results', import.meta.url).pathname;
const ignored = /^(pi-core|fixture|probe|node\/harness|dep:(jiti|signal-exit|graceful-fs))/;

for (const file of fs.readdirSync(dir).filter(f => f.startsWith('crosstalk-')).sort()) {
  const r = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const failedSteps = (r.steps ?? []).filter(s => !s.ok).map(s => s.name);
  const failedChecks = (r.checks ?? []).filter(c => !c.ok).map(c => c.name);
  const calls = [];
  for (const [kind, entry] of Object.entries(r.audit?.calls ?? {})) {
    const own = Object.entries(entry.bySource ?? {}).filter(([source]) => !ignored.test(source));
    if (!own.length) continue;
    const details = [...new Set((entry.samples ?? []).filter(s => !ignored.test(s.source)).map(s => `${s.detail ?? ''}@${(s.frame ?? '').replace(/^.*node_modules\//, '').replace(/^.*\.pi\/agent\//, '')}`))].slice(0, 4);
    calls.push(`${kind} ${own.map(([s, n]) => `${s}=${n}`).join(',')} [${details.join(' | ')}]`);
  }
  console.log(`## ${file.replace(/\.json$/, '')}`);
  console.log(`steps-failed=${JSON.stringify(failedSteps)} checks-failed=${JSON.stringify(failedChecks)} failures=${r.failures?.length ?? '?'} retained=${JSON.stringify(r.retention?.retained)} beforeThemeShim=${JSON.stringify(r.retention?.retainedBeforeThemeShim ?? null)} timersLeftByA=${(r.timersLeftByA ?? []).length} probe=${JSON.stringify(r.probe)} exts=${JSON.stringify(r.extensionCounts)} wallMs=${r.wallMs} strays=${JSON.stringify(r.straysKilled ?? [])}`);
  for (const line of calls) console.log(`  ${line}`);
}
