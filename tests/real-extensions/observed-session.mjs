// host/shared-session.mjs plus an observer that appends to the session's $PI_TEST_CONTROL/observer.jsonl the
// shape of every extension in the session's runner and what the host process itself looks like from outside every
// session: its console, globalThis registries and process.title. A runner is recorded as session_start is emitted
// (what the extensions registered while loading, comparable to Pi's resource loader; 'runner', then
// 'runner-changed' after each /reload) and again whenever an extension registers more later ('runner-updated':
// billion-context at session_start, context-mode on the first turn).
import fs from 'node:fs';
import path from 'node:path';
import setup from '../../host/shared-session.mjs';
import { shape } from './shape.mjs';

const SYMBOLS = ['claude-bridge:promptCaptures', 'claude-bridge:markRebuildHooks'];
const runnerModule = new URL(
  '../../host/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/runner.js',
  import.meta.url,
);

function host() {
  const real = globalThis[Symbol.for('light.test.realConsole')];
  return {
    consoleReplaced: Object.keys(real).filter(name => typeof real[name] === 'function' && console[name] !== real[name]),
    symbols: SYMBOLS.filter(key => Symbol.for(key) in globalThis),
    title: process.title,
  };
}

const write = (state, record) =>
  fs.appendFileSync(
    path.join(state.env.PI_TEST_CONTROL, 'observer.jsonl'),
    JSON.stringify({ at: Date.now(), ...record }) + '\n',
  );

export default async function observed(als) {
  const start = await setup(als);
  // The session's runner and the registrations last recorded for it.
  const seen = new WeakMap();
  const { ExtensionRunner } = await import(runnerModule);
  const emit = ExtensionRunner.prototype.emit;
  ExtensionRunner.prototype.emit = function (event) {
    const state = als.getStore();
    if (event?.type === 'session_start' && state?.env?.PI_TEST_CONTROL && seen.get(state)?.runner !== this) {
      const extensions = this.extensions.map(shape);
      write(state, { type: seen.has(state) ? 'runner-changed' : 'runner', extensions, host: host() });
      seen.set(state, { runner: this, json: JSON.stringify(extensions) });
    }
    return emit.call(this, event);
  };
  return state => {
    const handle = start(state);
    // Polled from outside the session's store, so the session's resource ledger does not own this timer.
    const timer = als.exit(() =>
      setInterval(() => {
        if (state.ended) {
          write(state, { type: 'ended', host: host() });
          return clearInterval(timer);
        }
        const last = seen.get(state);
        if (!last || state.controller?.mode?.session?.extensionRunner !== last.runner) return;
        const extensions = last.runner.extensions.map(shape);
        const json = JSON.stringify(extensions);
        if (json === last.json) return;
        write(state, { type: 'runner-updated', extensions, host: host() });
        last.json = json;
      }, 250),
    );
    return handle;
  };
}
