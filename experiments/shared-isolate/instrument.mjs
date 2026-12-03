// Process-global audit. Import before Pi: wraps every process-wide side channel a session could
// touch, attributes each call to a session through AsyncLocalStorage, and names the extension file
// on the stack. Calls nobody owns are counted as "unattributed".
import { AsyncLocalStorage } from 'node:async_hooks';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

export const als = new AsyncLocalStorage();
export const sessionOf = () => als.getStore()?.session ?? 'unattributed';

// Extension roots get registered by the scenario (sandbox agent dir, fixture). Anything else on
// the stack is Pi core, the harness, or Node.
const roots = [];
export const addRoot = (prefix, label) => roots.push({ prefix, label });

function extensionName(path) {
  for (const { prefix, label } of roots) {
    if (!path.startsWith(prefix)) continue;
    if (label) return label;
    const rest = path.slice(prefix.length).split('/');
    // npm/node_modules/@scope/name, npm/node_modules/name, git/github.com/owner/repo, extensions/file
    if (rest[0] === 'npm') return rest[2]?.startsWith('@') ? `${rest[2]}/${rest[3]}` : rest[2];
    if (rest[0] === 'git') return `git:${rest[2]}/${rest[3]}`;
    if (rest[0] === 'extensions') return `local:${rest[1]}`;
    return rest[0];
  }
}

// First extension frame wins: the extension that asked, even when it went through Pi or a library.
export function blame() {
  const saved = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const stack = new Error().stack.split('\n').slice(3);
  Error.stackTraceLimit = saved;
  let owner;
  for (const line of stack) {
    const match = /\(?((?:file:\/\/)?\/[^():]+):(\d+):\d+\)?$/.exec(line);
    if (!match) continue;
    const path = match[1].replace('file://', '');
    const ext = extensionName(path);
    if (ext) return { source: ext, frame: `${path}:${match[2]}` };
    if (path.includes('/experiments/shared-isolate/')) continue;
    if (owner) continue;
    if (path.includes('/@earendil-works/')) owner = { source: 'pi-core', frame: `${path.replace(/.*@earendil-works\//, '')}:${match[2]}` };
    else if (path.includes('/node_modules/')) owner = { source: `dep:${/.*\/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)[1]}`, frame: `${path.replace(/.*\/node_modules\//, '')}:${match[2]}` };
  }
  return owner ?? { source: 'node/harness', frame: stack.slice(0, 3).map(s => s.trim()).join(' | ').slice(0, 300) };
}

// Every call kind keeps counts by session and by source plus a few distinct samples.
export const audit = new Map();
let quiet = 0;
export const muted = fn => { quiet++; try { return fn(); } finally { quiet--; } };
export function record(kind, detail) {
  if (quiet) return;
  quiet++;
  try {
    const session = sessionOf();
    const { source, frame } = blame();
    let entry = audit.get(kind);
    if (!entry) audit.set(kind, entry = { total: 0, bySession: {}, bySource: {}, samples: [] });
    entry.total++;
    entry.bySession[session] = (entry.bySession[session] ?? 0) + 1;
    entry.bySource[source] = (entry.bySource[source] ?? 0) + 1;
    const key = `${session}|${source}|${detail ?? ''}|${frame ?? ''}`;
    if (entry.samples.length < 40 && !entry.samples.some(s => s.key === key)) entry.samples.push({ key, session, source, detail, frame });
  } finally {
    quiet--;
  }
}

// Session hooks the harness installs: process.exit from a session ends that session only.
export const exits = [];
export let onSessionExit = () => {};
export const setOnSessionExit = fn => { onSessionExit = fn; };

const real = {
  exit: process.exit, kill: process.kill, chdir: process.chdir, cwd: process.cwd,
  stdoutWrite: process.stdout.write, stderrWrite: process.stderr.write,
  setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval,
  clearTimeout: globalThis.clearTimeout, clearInterval: globalThis.clearInterval,
};
export const realExit = code => real.exit.call(process, code);
export const realCwd = () => real.cwd.call(process);
export const harnessWrite = data => real.stderrWrite.call(process.stderr, data);

process.exit = function exit(code) {
  record('process.exit', `code=${code}`);
  exits.push({ session: sessionOf(), code, ...blame() });
  // Never let one session end the host. The caller continues; Pi's exits are its last statement.
  onSessionExit(sessionOf(), code);
};
process.kill = function kill(pid, signal) {
  record('process.kill', `pid=${pid === process.pid ? 'self' : pid} ${signal ?? 'SIGTERM'}`);
  // Self or group signals would stop or kill every session (Ctrl+Z sends SIGTSTP to pid 0).
  if (pid === 0 || pid === process.pid || pid === -process.pid) return true;
  return real.kill.call(process, pid, signal);
};
process.chdir = function chdir(dir) {
  record('process.chdir', dir);
  return real.chdir.call(process, dir);
};
// Counted, not sampled per call: Pi and extensions read it constantly. A session whose cwd differs
// from the process cwd that reads it gets the wrong directory.
// graceful-fs replaces process.cwd with a caching wrapper (polyfills.js:10) that would hide every later
// call, so ours stays outermost: a replacement runs inside it, and its call back into ours hits the real one.
let cwdReplacement, inCwd = false;
function trackedCwd() {
  if (inCwd) return real.cwd.call(process);
  inCwd = true;
  try {
    const value = cwdReplacement ? cwdReplacement.call(process) : real.cwd.call(process);
    const store = als.getStore();
    if (!quiet) record(store?.cwd && store.cwd !== value ? 'process.cwd (wrong for session)' : 'process.cwd', undefined);
    return value;
  } finally {
    inCwd = false;
  }
}
Object.defineProperty(process, 'cwd', {
  configurable: true,
  get: () => trackedCwd,
  set(fn) { record('process.cwd replaced', undefined); cwdReplacement = fn; },
});

// process.env: writes and deletes are recorded; reads pass through.
const env = process.env;
process.env = new Proxy(env, {
  set(target, key, value) {
    record('process.env write', `${String(key)}`);
    target[key] = value;
    return true;
  },
  deleteProperty(target, key) {
    record('process.env delete', String(key));
    delete target[key];
    return true;
  },
});

// Listener registrations on process, by event name.
for (const method of ['on', 'addListener', 'once', 'prependListener', 'prependOnceListener']) {
  const original = process[method];
  process[method] = function (event, listener) {
    record(`process.${method === 'addListener' ? 'on' : method}`, String(event));
    return original.call(this, event, listener);
  };
}
for (const stream of ['stdin', 'stdout', 'stderr']) {
  const target = process[stream];
  for (const method of ['on', 'once', 'prependListener']) {
    const original = target[method];
    target[method] = function (event, listener) {
      record(`process.${stream}.${method}`, String(event));
      return original.call(this, event, listener);
    };
  }
}
const setRawMode = process.stdin.setRawMode;
if (setRawMode) process.stdin.setRawMode = function (mode) { record('process.stdin.setRawMode', String(mode)); return setRawMode.call(this, mode); };

// Output to the real stdout/stderr: in a shared host this lands on nobody's screen (or everyone's).
process.stdout.write = function (chunk, ...rest) {
  record('process.stdout.write', String(chunk).slice(0, 60).replace(/\x1b/g, '\\e'));
  return real.stdoutWrite.call(this, chunk, ...rest);
};
process.stderr.write = function (chunk, ...rest) {
  record('process.stderr.write', String(chunk).slice(0, 60).replace(/\x1b/g, '\\e'));
  return real.stderrWrite.call(this, chunk, ...rest);
};
const writeSync = fs.writeSync;
fs.writeSync = function (fd, data, ...rest) {
  if (fd === 1 || fd === 2) record(`fs.writeSync(${fd})`, String(data).slice(0, 60).replace(/\x1b/g, '\\e'));
  return writeSync.call(this, fd, data, ...rest);
};

// child_process: every way to start a process, with stdio:'inherit' called out.
for (const name of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) {
  const original = childProcess[name];
  childProcess[name] = function (command, ...args) {
    const options = args.find(arg => arg && typeof arg === 'object' && !Array.isArray(arg));
    const argv = Array.isArray(args[0]) ? args[0].slice(0, 3).join(' ') : '';
    const inherit = options?.stdio === 'inherit' || (Array.isArray(options?.stdio) && options.stdio.includes('inherit'));
    const ownEnv = options?.env ? 'own-env' : 'process-env';
    const cwd = options?.cwd ? 'own-cwd' : 'process-cwd';
    record(`child_process.${name}`, `${String(command).split('/').pop()} ${argv}`.trim().slice(0, 50) + (inherit ? ' [stdio:inherit]' : '') + ` ${ownEnv} ${cwd}`);
    return original.call(this, command, ...args);
  };
}
syncBuiltinESMExports();

// Timers by owner, to find what a closed session leaves scheduled.
export const timers = new Map();
const track = (kind, handle, ms) => {
  const store = als.getStore();
  if (store) timers.set(handle, { kind, session: store.session, ms, ...blame() });
  return handle;
};
globalThis.setTimeout = function (callback, ms, ...args) {
  if (typeof callback !== 'function') return real.setTimeout(callback, ms, ...args);
  let handle;
  handle = real.setTimeout(function (...a) { timers.delete(handle); return callback.apply(this, a); }, ms, ...args);
  return track('timeout', handle, ms);
};
globalThis.setInterval = function (callback, ms, ...args) {
  return track('interval', real.setInterval(callback, ms, ...args), ms);
};
globalThis.clearTimeout = function (handle) { timers.delete(handle); return real.clearTimeout(handle); };
globalThis.clearInterval = function (handle) { timers.delete(handle); return real.clearInterval(handle); };
export const liveTimers = session => [...timers.entries()]
  .filter(([handle]) => !handle._destroyed || !timers.delete(handle))
  .filter(([handle, info]) => info.session === session && !handle._destroyed)
  .map(([handle, info]) => ({ kind: info.kind, ms: info.ms, source: info.source, frame: info.frame, ref: handle.hasRef?.() }));

// Unhandled failures anywhere in the process.
export const failures = [];
muted(() => process.on('unhandledRejection', reason => { harnessWrite(`[unhandledRejection] ${String(reason?.stack ?? reason).slice(0, 400)}\n`); failures.push({ kind: 'unhandledRejection', session: sessionOf(), message: String(reason?.stack ?? reason).slice(0, 600) }); }));
muted(() => process.on('uncaughtException', error => { harnessWrite(`[uncaughtException] ${String(error?.stack ?? error).slice(0, 400)}\n`); failures.push({ kind: 'uncaughtException', session: sessionOf(), message: String(error?.stack ?? error).slice(0, 600) }); }));

export function auditReport() {
  const out = {};
  let attributed = 0, unattributed = 0;
  for (const [kind, entry] of audit) {
    out[kind] = { ...entry, samples: entry.samples.map(({ key, ...rest }) => rest) };
    for (const [session, count] of Object.entries(entry.bySession)) {
      if (session === 'unattributed') unattributed += count; else attributed += count;
    }
  }
  const listeners = {};
  for (const event of process.eventNames()) listeners[String(event)] = process.listenerCount(event);
  return { calls: out, attribution: { attributed, unattributed, unattributedFraction: unattributed / Math.max(1, attributed + unattributed) }, processListeners: listeners, exits, failures };
}
