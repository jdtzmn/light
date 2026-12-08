// Test extension: `/spin <how> [ms]` holds the event loop (a minute by default), as a stuck extension would, from
// the handler itself (sync), a microtask, a tick, a timer, an immediate, a process listener (which the host wraps),
// or the continuation of an await. `/spin returning` spins in a timer until the host's cut hook has run, then
// returns, unless the termination the hook sent lands first; `/spin report` (in any session) shows whether it
// returned. LIGHT_TEST_SPIN_HOOK=1 also keeps an async_hooks hook enabled, as some tracing libraries do.
import { createHook } from 'node:async_hooks';

const CUT = Symbol.for('light.stall-cut');
const RETURNED = Symbol.for('light.test.spin-returned');

export default function spinner(pi) {
  if (process.env.LIGHT_TEST_SPIN_HOOK === '1') createHook({ init() {} }).enable();
  pi.registerCommand('spin', {
    description: 'Busy-loop for a minute',
    handler: async (args, ctx) => {
      const [how = 'sync', ms = '60000'] = args.trim().split(/\s+/);
      const spin = () => {
        for (const end = Date.now() + Number(ms); Date.now() < end; );
      };
      if (how === 'report') return ctx.ui.setStatus('spin', `spin-returned=${globalThis[RETURNED] === true}`);
      if (how === 'sync') return spin();
      if (how === 'microtask') return queueMicrotask(spin);
      if (how === 'tick') return process.nextTick(spin);
      if (how === 'timer') return void setTimeout(spin, 10);
      if (how === 'immediate') return void setImmediate(spin);
      // Through the host's own wrapper of a process listener.
      if (how === 'listener') {
        process.once('light-test-spin', spin);
        return void setTimeout(() => process.emit('light-test-spin'), 10);
      }
      if (how === 'returning') {
        const hook = globalThis[CUT];
        let cut = false;
        globalThis[CUT] = (...args) => {
          const answer = hook(...args);
          // No call after the hook's: one would take the termination it sent.
          cut = answer?.cut === true;
          return answer;
        };
        return void setTimeout(() => {
          while (!cut);
          // A store, not a call: a call would take the termination.
          globalThis[RETURNED] = true;
        }, 10);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
      spin();
    },
  });
}
