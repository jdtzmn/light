// Per-session resource ledger. Everything a session starts that outlives a call (timers, child processes,
// fs watchers, servers/sockets, performance observers, listeners on the shared process/stdio emitters, in-flight
// fetches) is recorded against the session that started it: the shadowed globals name it explicitly (withSid),
// anything else (Pi core acting for the session included) is attributed through the host's session context.
// drain(sid) disposes what is still live, so a closed session leaves nothing scheduled or listening.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { PerformanceObserver } from 'node:perf_hooks';
import { syncBuiltinESMExports } from 'node:module';
import { sessionOf } from './context.mjs';

// session-globals.mjs installs spawnDefaults so child processes inherit the session's env overlay; vm-loader.mjs
// installs builtinModule so an extension's process.getBuiltinModule() returns its session's built-ins.
export const hooks = {
  spawnDefaults: () => undefined,
  builtinModule: (_sid, _pkg, id) => process.getBuiltinModule(id),
};

let forced;
export function withSid(sid, pkg, fn) {
  const saved = forced;
  forced = { sid, pkg };
  try {
    return fn();
  } finally {
    forced = saved;
  }
}
// A cut-off (host/stall-watch.mjs) runs no finally block, so a withSid it interrupts would leave its session forced.
export function forgetForced() {
  forced = undefined;
}
const sidOf = () => forced?.sid ?? sessionOf();

const entries = new Map(); // sid -> Set<entry>
const drained = new Set(); // sids drain() has closed
const disconnected = new WeakSet();
const alive = {
  timeout: h => !h._destroyed,
  interval: h => !h._destroyed,
  child: c => c.exitCode === null && c.signalCode === null,
  watcher: w => !w.__lightClosed,
  watchFile: () => true,
  server: s => s.listening,
  socket: s => !s.destroyed,
  observer: o => !disconnected.has(o),
  listener: l => l.emitter.listeners(l.event).includes(l.listener),
  fetch: e => !e.done,
};
const isAlive = entry => alive[entry.kind](entry.handle);
const PRUNE_AT = 1024;
export function add(kind, handle, dispose, detail, sid = sidOf()) {
  if (!sid) return handle;
  // Code of a closed session still running (Pi's shutdown after a lost terminal): recording it would start a set
  // that no drain ever empties, holding every finished timer's callback, and the session behind it, for the host's life.
  if (drained.has(sid)) {
    queueMicrotask(() => {
      try {
        dispose();
      } catch {}
    });
    return handle;
  }
  let set = entries.get(sid);
  if (!set) {
    set = Object.assign(new Set(), { pruneAt: PRUNE_AT });
    entries.set(sid, set);
  }
  set.add({ kind, handle, dispose, detail, pkg: forced?.pkg ?? 'host' });
  // A long session starts many short-lived timers and listeners; drop the finished ones as the set grows.
  if (set.size >= set.pruneAt) {
    for (const entry of set) if (!isAlive(entry)) set.delete(entry);
    set.pruneAt = Math.max(PRUNE_AT, set.size * 2);
  }
  return handle;
}

// Disposes what the session still holds and reports it by kind and owner.
export function drain(sid) {
  const set = entries.get(sid) ?? new Set();
  entries.delete(sid);
  drained.add(sid);
  const report = { total: 0, byKind: {}, byPkg: {}, errors: [] };
  for (const entry of set) {
    if (!isAlive(entry)) continue;
    report.total++;
    report.byKind[entry.kind] = (report.byKind[entry.kind] ?? 0) + 1;
    report.byPkg[entry.pkg] ??= {};
    report.byPkg[entry.pkg][entry.kind] = (report.byPkg[entry.pkg][entry.kind] ?? 0) + 1;
    try {
      entry.dispose();
    } catch (error) {
      report.errors.push({
        kind: entry.kind,
        pkg: entry.pkg,
        detail: entry.detail,
        error: String(error).slice(0, 200),
      });
    }
  }
  return report;
}

let installed = false;
export function install() {
  if (installed) return;
  installed = true;

  const { setTimeout: st, setInterval: si, clearTimeout: ct, clearInterval: ci } = globalThis;
  globalThis.setTimeout = function (...args) {
    const h = st.apply(this, args);
    return add('timeout', h, () => ct(h), `${args[1] ?? 0}ms`);
  };
  globalThis.setInterval = function (...args) {
    const h = si.apply(this, args);
    return add('interval', h, () => ci(h), `${args[1] ?? 0}ms`);
  };

  // Child processes: async ones are ledgered; all of them default to the session's env overlay.
  for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
    const original = childProcess[name];
    childProcess[name] = function (command, ...args) {
      const sid = sidOf();
      const defaults = sid && hooks.spawnDefaults(sid);
      if (defaults) {
        // No options object: insert one where every signature accepts it, (cmd, [args], opts, cb) or exec(cmd, opts, cb).
        let index = args.findIndex(arg => arg && typeof arg === 'object' && !Array.isArray(arg));
        if (index === -1) {
          if (Array.isArray(args[0])) {
            index = 1;
            args.splice(index, 0, {});
          } else if (name === 'exec' || name === 'execSync') {
            index = 0;
            args.splice(index, 0, {});
          } else {
            args.splice(0, 0, [], {});
            index = 1;
          }
        }
        args[index] = { ...args[index], env: args[index].env ?? defaults.env };
      }
      const result = original.call(this, command, ...args);
      if (!name.endsWith('Sync'))
        add('child', result, () => result.kill('SIGKILL'), String(command).split('/').pop().slice(0, 40), sid);
      return result;
    };
  }

  const watch = fs.watch;
  fs.watch = function (...args) {
    const w = watch.apply(this, args);
    const close = w.close;
    w.close = function () {
      w.__lightClosed = true;
      return close.call(this);
    };
    return add('watcher', w, () => w.close(), String(args[0]).slice(-60));
  };
  const watchFile = fs.watchFile,
    unwatchFile = fs.unwatchFile;
  fs.watchFile = function (file, ...args) {
    const listener = args.find(a => typeof a === 'function');
    add('watchFile', file, () => unwatchFile(file, listener), String(file).slice(-60));
    return watchFile.call(this, file, ...args);
  };
  syncBuiltinESMExports();

  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    add('server', this, () => this.close(), String(args[0]).slice(0, 60));
    return listen.apply(this, args);
  };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    add('socket', this, () => this.destroy(), JSON.stringify(args[0])?.slice(0, 60));
    return connect.apply(this, args);
  };

  // Node keeps an observing PerformanceObserver in a process-wide list, with whatever its callback closes over.
  const { observe, disconnect } = PerformanceObserver.prototype;
  PerformanceObserver.prototype.observe = function (...args) {
    disconnected.delete(this);
    add('observer', this, () => this.disconnect(), JSON.stringify(args[0])?.slice(0, 60));
    return observe.apply(this, args);
  };
  PerformanceObserver.prototype.disconnect = function () {
    disconnected.add(this);
    return disconnect.call(this);
  };

  const emitters = [
    ['process', process],
    ['stdin', process.stdin],
    ['stdout', process.stdout],
    ['stderr', process.stderr],
  ];
  for (const [label, emitter] of emitters) {
    for (const method of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener']) {
      const original = emitter[method];
      emitter[method] = function (event, listener) {
        add(
          'listener',
          { emitter, event, listener },
          () => emitter.removeListener(event, listener),
          `${label}.${String(event)}`,
        );
        return original.call(this, event, listener);
      };
    }
  }

  const realFetch = globalThis.fetch;
  globalThis.fetch = function (input, init = {}) {
    const controller = new AbortController();
    const entry = { done: false };
    const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    add('fetch', entry, () => controller.abort(), String(input?.url ?? input).slice(0, 60));
    return realFetch.call(this, input, { ...init, signal }).finally(() => {
      entry.done = true;
    });
  };
}
