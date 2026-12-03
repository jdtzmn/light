// Reload fixture Pi imports natively: Node caches it for the process, so stock /reload keeps its state.
import { generation, record } from './lib/probe.mjs';

let calls = 0,
  loads = 0;

export default function native(pi) {
  loads++;
  const n = generation('native');
  pi.registerCommand('native-state', {
    description: "Record this module instance's state",
    handler: async () => record('native', { calls: ++calls, loads, generation: n }),
  });
}
