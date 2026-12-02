// node summarize.mjs results/<name>.json: compact view of one run for the write-up.
import fs from 'node:fs';
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = [];
out.push(`run ${r.name ?? process.argv[2]} exit=${r.exit} wall=${r.wallMs}ms realStdout=${r.realStdoutBytes}`);
out.push(`steps failed: ${JSON.stringify((r.steps ?? []).filter(s => !s.ok).map(s => [s.name, s.error]))}`);
out.push(`checks failed: ${JSON.stringify((r.checks ?? []).filter(c => !c.ok))}`);
out.push(`failures: ${JSON.stringify(r.failures ?? []).slice(0, 1500)}`);
out.push(`exits: ${JSON.stringify(r.exits ?? [])}`);
out.push(`attribution: ${JSON.stringify(r.audit?.attribution)}`);
out.push(`listeners: ${JSON.stringify(r.audit?.processListeners)}`);
for (const [kind, c] of Object.entries(r.audit?.calls ?? {})) {
  const bySource = Object.entries(c.bySource).filter(([s]) => s !== 'pi-core').map(([s, n]) => `${s}=${n}`).join(' ');
  out.push(`${kind}: total=${c.total} sessions=${JSON.stringify(c.bySession)} ext=[${bySource}]`);
  const extSamples = c.samples.filter(s => s.source !== 'pi-core' && !String(s.source).startsWith('dep:signal-exit'));
  const seen = new Set();
  for (const s of extSamples) { const k = `${s.source}|${s.detail}|${s.frame}`; if (seen.has(k)) continue; seen.add(k); out.push(`   ${s.session} ${s.source} ${String(s.detail).slice(0, 120)} @ ${String(s.frame).slice(-110)}`); }
}
for (const k of ['diagnostics', 'extensionCounts', 'extensions', 'retention', 'timersLeftByA', 'views', 'viewsAfter', 'probe', 'stderrTail']) if (r[k] !== undefined) out.push(`${k}: ${JSON.stringify(r[k]).slice(0, 2500)}`);
console.log(out.join('\n'));
