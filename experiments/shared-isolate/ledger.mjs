// Per-session resource ledger. Everything a session starts that outlives a call (timers, child processes,
// fs watchers, servers/sockets, listeners on the shared process/stdio emitters, in-flight fetches) is
// recorded against the session that started it: the shadowed globals name it explicitly (withSid), anything
// else is attributed through AsyncLocalStorage. drain(sid) disposes what is still live and reports it.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import { als, blame } from './instrument.mjs';

// id -> { cwd }: set by openSession, read by the shadowed process.
export const sessionInfo = new Map();
// session-globals.mjs installs this so child processes inherit the session's cwd/env overlay.
export const hooks = { spawnDefaults: () => undefined };

let forced;
export function withSid(sid, pkg, fn) {
  const saved = forced;
  forced = { sid, pkg };
  try { return fn(); } finally { forced = saved; }
}
const sidOf = () => forced?.sid ?? als.getStore()?.session;

const entries = new Map(); // sid -> Set<entry>
const alive = {
  timeout: h => !h._destroyed,
  interval: h => !h._destroyed,
  child: c => c.exitCode === null && c.signalCode === null,
  watcher: w => !w.__lightClosed,
  watchFile: () => true,
  server: s => s.listening,
  socket: s => !s.destroyed,
  listener: () => true,
  fetch: e => !e.done,
};
export function add(kind, handle, dispose, detail, sid = sidOf()) {
  if (!sid) return handle;
  let set = entries.get(sid);
  if (!set) entries.set(sid, set = new Set());
  const pkg = forced?.pkg ?? blame().source;
  set.add({ kind, handle, dispose, detail, pkg });
  return handle;
}

// What the session still holds, by kind and by owner (dispose=true also closes it).
export function drain(sid, { dispose = true } = {}) {
  const set = entries.get(sid) ?? new Set();
  const report = { total: 0, byKind: {}, byPkg: {}, samples: [] };
  for (const entry of set) {
    if (!alive[entry.kind](entry.handle)) continue;
    report.total++;
    report.byKind[entry.kind] = (report.byKind[entry.kind] ?? 0) + 1;
    (report.byPkg[entry.pkg] ??= {})[entry.kind] = (report.byPkg[entry.pkg]?.[entry.kind] ?? 0) + 1;
    if (report.samples.length < 60) report.samples.push({ kind: entry.kind, pkg: entry.pkg, detail: entry.detail });
    if (dispose) try { entry.dispose(); } catch (error) { report.samples.push({ kind: 'dispose-error', pkg: entry.pkg, detail: String(error).slice(0, 120) }); }
  }
  if (dispose) entries.delete(sid);
  return report;
}

let installed = false;
export function install() {
  if (installed) return;
  installed = true;

  // Timers: wraps instrument.mjs's tracked versions, so both views stay consistent.
  const { setTimeout: st, setInterval: si, clearTimeout: ct, clearInterval: ci } = globalThis;
  globalThis.setTimeout = function (...args) { const h = st.apply(this, args); return add('timeout', h, () => ct(h), `${args[1] ?? 0}ms`); };
  globalThis.setInterval = function (...args) { const h = si.apply(this, args); return add('interval', h, () => ci(h), `${args[1] ?? 0}ms`); };

  // Child processes: async ones are ledgered; all of them default to the session's cwd and env overlay.
  for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
    const original = childProcess[name];
    childProcess[name] = function (command, ...args) {
      const sid = sidOf();
      const defaults = sid && hooks.spawnDefaults(sid);
      if (defaults) {
        // No options object: insert one where every signature accepts it, (cmd, [args], opts, cb) or exec(cmd, opts, cb).
        let index = args.findIndex(arg => arg && typeof arg === 'object' && !Array.isArray(arg));
        if (index === -1) {
          if (Array.isArray(args[0])) args.splice(index = 1, 0, {});
          else if (name === 'exec' || name === 'execSync') args.splice(index = 0, 0, {});
          else args.splice(0, 0, [], {}), index = 1;
        }
        args[index] = { ...args[index], cwd: args[index].cwd ?? defaults.cwd, env: args[index].env ?? defaults.env };
      }
      const result = original.call(this, command, ...args);
      if (!name.endsWith('Sync')) add('child', result, () => result.kill('SIGKILL'), String(command).split('/').pop().slice(0, 40), sid);
      return result;
    };
  }
  syncBuiltinESMExports();

  const watch = fs.watch;
  fs.watch = function (...args) {
    const w = watch.apply(this, args);
    const close = w.close;
    w.close = function () { w.__lightClosed = true; return close.call(this); };
    return add('watcher', w, () => w.close(), String(args[0]).slice(-60));
  };
  const watchFile = fs.watchFile, unwatchFile = fs.unwatchFile;
  fs.watchFile = function (file, ...args) {
    const listener = args.find(a => typeof a === 'function');
    add('watchFile', file, () => unwatchFile(file, listener), String(file).slice(-60));
    return watchFile.call(this, file, ...args);
  };
  syncBuiltinESMExports();

  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) { add('server', this, () => this.close(), String(args[0]).slice(0, 60)); return listen.apply(this, args); };
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) { add('socket', this, () => this.destroy(), JSON.stringify(args[0])?.slice(0, 60)); return connect.apply(this, args); };

  // Listeners on the shared emitters.
  const emitters = [['process', process], ['stdin', process.stdin], ['stdout', process.stdout], ['stderr', process.stderr]];
  for (const [label, emitter] of emitters) {
    for (const method of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener']) {
      const original = emitter[method];
      emitter[method] = function (event, listener) {
        add('listener', listener, () => emitter.removeListener(event, listener), `${label}.${String(event)}`);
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
    return realFetch.call(this, input, { ...init, signal }).finally(() => { entry.done = true; });
  };
}
