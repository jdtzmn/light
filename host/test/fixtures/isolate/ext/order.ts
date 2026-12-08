// Static imports of TypeScript evaluate in source order, depth first, whether their transform is cold or warm (#56).
import './lib/order-a.ts';
import './lib/order-b.ts';
import { log } from './lib/order-log.ts';

log.push('order');

export default function (pi: any): void {
  pi.registerCommand(`order-${log.join('-')}`, { description: 'evaluation order', handler: async () => {} });
}
