// Test extension: `/spin <how> [ms]` holds the event loop (a minute by default), as a stuck extension would, from the
// handler itself (sync), a microtask, a tick, a timer, an immediate, a process listener (which the host wraps), or the
// continuation of an await, or a timer once something is typed (`typed`), or blocks without spinning (`wait`); submitting `spin-input` holds it from an
// input handler, and `confirm-input` waits there on a confirm dialog. `/spin returning` spins in a timer until the
// host's cut hook has run, then returns, unless the termination the hook sent lands first; `/spin swallow` spins in a
// timer, making a call after the hook's first answer, which takes the termination that answer sent; `/spin report` (in
// any session) shows whether `returning` returned and how often the hook ran, and `/spin late [ms]` appends an entry to
// the session file once a request it makes fails (it times out after ms). `/spin handoff` spins in a timer until a cut
// request has found it, then returns just as the next evaluation of the cut hook is sent, so the hook runs in an
// innocent timer after it, and shows the hook's answer there (`handoff=refused`).
// LIGHT_TEST_SPIN_HOOK=1 also keeps an async_hooks hook enabled, as some tracing libraries do,
// LIGHT_TEST_SPIN_HOLD_TURN=1 never lets a turn end, and LIGHT_TEST_SPIN_LOAD=<ms> holds the loop in its factory
// (LIGHT_TEST_SPIN_LOAD_IDLE=<ms> without spinning),
// and LIGHT_TEST_SPIN_IMPORT=<ms> while its module is evaluated.
import { createHook } from 'node:async_hooks';
import { createServer } from 'node:net';

// The host's own global, past the session's globalThis and Symbol.for (a Function body runs in the real scope): the
// cut hook is installed there, and it carries the reports across sessions.
const host = Function('return globalThis')();
const CUT = host.Symbol.for('light.stall-cut');
const RETURNED = host.Symbol.for('light.test.spin-returned');
const CALLS = host.Symbol.for('light.test.spin-hook-calls');
const SAMPLE = host.Symbol.for('light.stall-sample');
// A test's request to cut off no session, which only asks whose the stall is (stuck() in host/test/cut.test.mjs): not
// a hook call the reports count.
const PROBE = '-';
const spinFor = ms => {
  for (const end = Date.now() + Number(ms); Date.now() < end; );
};
if (process.env.LIGHT_TEST_SPIN_IMPORT) spinFor(process.env.LIGHT_TEST_SPIN_IMPORT);

export default function spinner(pi) {
  if (process.env.LIGHT_TEST_SPIN_HOOK === '1') createHook({ init() {} }).enable();
  if (process.env.LIGHT_TEST_SPIN_LOAD) spinFor(process.env.LIGHT_TEST_SPIN_LOAD);
  if (process.env.LIGHT_TEST_SPIN_LOAD_IDLE)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.LIGHT_TEST_SPIN_LOAD_IDLE));
  pi.on('input', async (event, ctx) => {
    if (event.text === 'spin-input') spinFor(60000);
    // A turn waiting on the user.
    if (event.text === 'confirm-input') {
      ctx.ui.setStatus('spin', `confirmed=${await ctx.ui.confirm('Go on?', 'spin fixture')}`);
      return { action: 'handled' };
    }
  });
  // A turn that never ends, with nothing in flight.
  if (process.env.LIGHT_TEST_SPIN_HOLD_TURN === '1') pi.on('turn_end', () => new Promise(() => {}));
  pi.registerCommand('spin', {
    description: 'Busy-loop for a minute',
    handler: async (args, ctx) => {
      const [how = 'sync', ms = '60000'] = args.trim().split(/\s+/);
      const spin = () => spinFor(ms);
      if (how === 'report')
        return ctx.ui.setStatus('spin', `spin-returned=${host[RETURNED] === true} hook-calls=${host[CALLS] ?? 0}`);
      if (how === 'sync') return spin();
      // Blocked without using CPU, as a sync write to a slow disk is.
      if (how === 'wait') return void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms));
      // A request to a server that never answers, which ending the session aborts (the isolation ledger), as it
      // does a stuck hook's network call: its error handler then appends to the session file.
      if (how === 'late') {
        const server = createServer(() => {}).listen(0, '127.0.0.1', () =>
          fetch(`http://127.0.0.1:${server.address().port}/`, { signal: AbortSignal.timeout(Number(ms)) }).catch(() =>
            pi.appendEntry('spin-late'),
          ),
        );
        return;
      }
      if (how === 'microtask') return queueMicrotask(spin);
      if (how === 'tick') return process.nextTick(spin);
      if (how === 'timer') return void setTimeout(spin, 10);
      // Once something is typed in the editor, so the stall ends with a draft there.
      if (how === 'typed') {
        const wait = () => (ctx.ui.getEditorText() ? spin() : setTimeout(wait, 10));
        return void wait();
      }
      if (how === 'immediate') return void setImmediate(spin);
      // Through the host's own wrapper of a process listener.
      if (how === 'listener') {
        process.once('light-test-spin', spin);
        return void setTimeout(() => process.emit('light-test-spin'), 10);
      }
      if (how === 'returning') {
        const hook = host[CUT];
        let cut = false;
        host[CUT] = (...args) => {
          if (args[2] === PROBE) return hook(...args);
          host[CALLS] = (host[CALLS] ?? 0) + 1;
          const answer = hook(...args);
          // No call after the hook's: one would take the termination it sent.
          cut = answer?.cut === true;
          return answer;
        };
        return void setTimeout(() => {
          while (!cut);
          // A store, not a call: a call would take the termination.
          host[RETURNED] = true;
        }, 10);
      }
      if (how === 'swallow') {
        const hook = host[CUT];
        const noop = () => {};
        host[CUT] = (...args) => {
          if (args[2] === PROBE) return hook(...args);
          const calls = (host[CALLS] ?? 0) + 1;
          host[CALLS] = calls;
          const answer = hook(...args);
          // Calls for a while, past any interrupt check: the first takes the termination.
          if (calls === 1) for (const end = Date.now() + 50; Date.now() < end; ) noop();
          return answer;
        };
        return void setTimeout(spin, 10);
      }
      if (how === 'handoff') {
        const [hook, sampler] = [host[CUT], host[SAMPLE]];
        let spinning = false;
        let sampled = 0;
        // [0] handed off, [1] the hook has answered in the timer after: read with Atomics, which an optimized loop
        // cannot hoist out of it as it may a plain variable that only the hook, run at its interrupt checks, sets.
        const flags = new Int32Array(new SharedArrayBuffer(8));
        let landed;
        // The stall's samples, as the watchdog takes them while it lasts; none once it has ended.
        host[SAMPLE] = tick => {
          if (Atomics.load(flags, 0)) return;
          if (spinning) sampled++;
          return sampler(tick);
        };
        host[CUT] = (...args) => {
          if (args[2] === PROBE) return hook(...args);
          // Inside the stall, once sampled: it ends instead of answering, as a stall that returns just as the
          // evaluation is sent does, and the watchdog sends the next one.
          if (!Atomics.load(flags, 0)) {
            if (sampled >= 2) Atomics.store(flags, 0, 1);
            return { refuse: 'the spin fixture is not handing off yet' };
          }
          // In the timer after it. Stores only after the hook: a call would take a termination it sent.
          host[CUT] = hook;
          host[SAMPLE] = sampler;
          landed = hook(...args);
          Atomics.store(flags, 1, 1);
          return landed;
        };
        setTimeout(() => {
          spinning = true;
          for (const end = Date.now() + 60000; !Atomics.load(flags, 0) && Date.now() < end; );
        }, 10);
        // Innocent code that runs next, in the same timer list and before the heartbeat's.
        setTimeout(() => {
          for (const end = Date.now() + 5000; !Atomics.load(flags, 1) && Date.now() < end; );
          const answer = landed?.cut ? 'cut' : landed?.refuse ? 'refused' : JSON.stringify(landed);
          ctx.ui.setStatus('spin', `handoff=${answer}`);
        }, 10);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
      spin();
    },
  });
}
