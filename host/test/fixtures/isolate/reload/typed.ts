// Reload fixture Pi transforms through jiti: stock /reload evaluates it afresh, so its state starts over.
import { generation, record } from './lib/probe.mjs';

let calls: number = 0;
let loads: number = 0;

export default function typed(pi: any): void {
  loads++;
  const n: number = generation('typed');
  pi.registerCommand('typed-state', {
    description: 'Record this module instance\'s state',
    handler: async () => record('typed', { calls: ++calls, loads, generation: n }),
  });
}
