// Test extension that loads busy.cjs too, so that dependency has two owners.
import { busy } from './busy.cjs';

export default function alsoBusy(pi) {
  pi.registerCommand('also-busy', { description: 'Busy-loop', handler: async () => busy(10) });
}
