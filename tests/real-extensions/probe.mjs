// Probe extension. /probe-mark TEXT puts TEXT in this session's status, widget and a notification, so the
// harness can check it lands on one screen only. At session start and every turn it records what the session
// sees of its process: ctx.cwd, process.cwd() and its own environment (PROBE_TAG, PI_TEST_CONTROL), to the
// control directory that environment names.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

const record = (event, ctx) =>
  appendFileSync(
    join(process.env.PI_TEST_CONTROL, 'probe.jsonl'),
    JSON.stringify({
      event,
      tag: process.env.PROBE_TAG,
      control: process.env.PI_TEST_CONTROL,
      ctxCwd: ctx.cwd,
      processCwd: process.cwd(),
    }) + '\n',
  );

export default function probe(pi) {
  pi.on('session_start', (_event, ctx) => record('start', ctx));
  pi.on('before_agent_start', (_event, ctx) => {
    record('turn', ctx);
  });
  pi.registerCommand('probe-mark', {
    description: 'Real-extensions probe marker',
    handler: async (args, ctx) => {
      const text = String(args ?? '').trim();
      ctx.ui.setStatus('probe', `PROBE-S-${text}`);
      ctx.ui.setWidget('probe', [`PROBE-W-${text}`]);
      ctx.ui.notify(`PROBE-N-${text}`, 'info');
    },
  });
}
