import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Every async emit of an ExtensionRunner is counted as it starts and settles, so a stuck quit names the event it
// waits on and the extensions that handle it (#177).
//
// The wrapper must leave no frame of its own on the stack of the handlers Pi calls: a shared host's cut-off checks
// every frame between Pi's loop and an extension (host/shared-host.mjs) and refuses to terminate under one it does not
// know. So Pi's own async method runs as a microtask's callback, bound: a bound function adds no frame, and the
// microtask shows only Pi's emit, not this module.
export default class ExtensionEventCount extends WrapPatch {
  name = 'extensionEventCount';
  owner = 'host/quit-watch.mjs';
  why = 'A quit stuck on an extension handler names the event and the extensions that handle it';
  policy = 'degrade';
  warning = 'a stuck quit does not name the extensions it waits on';
  target = 'core/extensions/runner.js#ExtensionRunner.emit';

  // Async emits only: emitError and emitUIPromptEvent are synchronous calls and stay as they are. A Pi whose emits are
  // not native async functions has none, so nothing is counted.
  methods(prototype) {
    return Object.getOwnPropertyNames(prototype).filter(
      method => method.startsWith('emit') && prototype[method]?.constructor?.name === 'AsyncFunction',
    );
  }

  // started(runner, method, args) counts an emit and returns what to call once it settles.
  wrap(emit, { started }, method) {
    return function (...args) {
      const settled = started(this, method, args);
      // Settling runs after Pi's emit has, so it is on no handler's stack either. A rejection still reaches the caller,
      // or Node's unhandled-rejection path when Pi does not await the emit, as it would without the wrapper.
      return Promise.resolve()
        .then(emit.bind(this, ...args))
        .then(
          value => {
            settled();
            return value;
          },
          error => {
            settled();
            throw error;
          },
        );
    };
  }
}
