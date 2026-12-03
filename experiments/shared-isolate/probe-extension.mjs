// Probe extension: /probe-mark TEXT puts TEXT in this session's status, widget and a notification, so the
// harness can check it lands on one screen only. It also counts module evaluations versus factory calls,
// which shows whether sessions share one module instance (loader cache, audit B5) or get their own.
const stats = (globalThis.__sharedIsolateProbe ??= { moduleEvals: 0, factoryCalls: 0, cwds: [] });
stats.moduleEvals++;

export default function probe(pi) {
  stats.factoryCalls++;
  pi.on('session_start', (_event, ctx) => { stats.cwds.push(ctx.cwd); });
  pi.registerCommand('probe-mark', {
    description: 'Shared-isolate probe marker',
    handler: async (args, ctx) => {
      const text = String(args ?? '').trim();
      ctx.ui.setStatus('probe', `PROBE-S-${text}`);
      ctx.ui.setWidget('probe', [`PROBE-W-${text}`]);
      ctx.ui.notify(`PROBE-N-${text}`, 'info');
    },
  });
}
