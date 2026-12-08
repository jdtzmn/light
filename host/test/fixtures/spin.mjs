// Test extension: `/spin <how>` holds the event loop for a minute, as a stuck extension would, from the handler
// itself (sync), a microtask, a timer, or the continuation of an await. LIGHT_TEST_SPIN_HOOK=1 also keeps an
// async_hooks hook enabled, as some tracing libraries do.
import { createHook } from 'node:async_hooks';

const spin = () => {
  for (const end = Date.now() + 60000; Date.now() < end; );
};

export default function spinner(pi) {
  if (process.env.LIGHT_TEST_SPIN_HOOK === '1') createHook({ init() {} }).enable();
  pi.registerCommand('spin', {
    description: 'Busy-loop for a minute',
    handler: async args => {
      const how = args.trim() || 'sync';
      if (how === 'sync') return spin();
      if (how === 'microtask') return queueMicrotask(spin);
      if (how === 'timer') return void setTimeout(spin, 10);
      await new Promise(resolve => setTimeout(resolve, 10));
      spin();
    },
  });
}
