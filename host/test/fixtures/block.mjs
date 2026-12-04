// Test extension: `/block <ms>` holds the event loop with a busy loop, as a CPU-heavy extension would. The loop is
// in a dependency also-busy.mjs shares, so the stall is blamed on this extension only through its own frame.
import { busy } from './busy.cjs';

export default function block(pi) {
  pi.registerCommand('block', {
    description: 'Busy-loop for the given milliseconds',
    handler: async args => busy(Number(args.trim() || 400)),
  });
}
