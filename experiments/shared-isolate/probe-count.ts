// TypeScript twin of the probe's counters: TS goes through jiti's transform, not Node's ESM cache, so this shows
// how often Pi's loader re-evaluates an extension module across concurrent sessions and cwds (audit B5).
const stats = ((globalThis as any).__sharedIsolateProbeTs ??= { moduleEvals: 0, factoryCalls: 0 });
stats.moduleEvals++;

export default function probeCount(): void {
  stats.factoryCalls++;
}
