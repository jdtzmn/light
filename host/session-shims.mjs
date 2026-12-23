// Per-session protections for a host that runs several Pi sessions in one process. Every patch asks
// `current()` which session the calling code belongs to: a worker host passes its one session, a
// shared-isolate host would pass an AsyncLocalStorage lookup. With no current session the host's own
// behaviour is untouched. A session is { cwd, stdin, stdout, stderr, exit(code) }, where the streams
// are the session's terminal (stdout carries columns/rows and emits 'resize').
//
// Not covered: sync child_process calls get the session cwd but `stdio: 'inherit'` there still means
// the host's real stdio. Relative fs paths resolve against the session's cwd only in extension code
// (isolate/session-fs.mjs); Pi resolves its own paths against process.cwd().
import childProcess from 'node:child_process';
import { accessSync, closeSync, constants, realpathSync, statSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import tty from 'node:tty';
import { getSystemErrorMessage } from 'node:util';
import { installWraps, PATCHES } from './patcher/index.mjs';

export function installSessionShims(current) {
  const { cwd, exit, kill } = process;
  process.cwd = () => current()?.cwd ?? cwd.call(process);
  process.exit = code => {
    const session = current();
    return session ? session.exit(code ?? process.exitCode) : exit.call(process, code);
  };

  // Node answers these from the process's own environment, not from process.env, which a shared host
  // replaces with the session's: premind would look for its daemon in the host's TMPDIR, and extensions
  // would write under the host's HOME. Same rules as Node's, applied to the session's process.env.
  const { homedir, tmpdir } = os;
  os.homedir = () => (current() && process.env.HOME) || homedir();
  os.tmpdir = () => {
    if (!current()) return tmpdir();
    const path = process.env.TMPDIR || process.env.TMP || process.env.TEMP || '/tmp';
    return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  };

  // A session may signal its own children, never the host: Pi's Ctrl+Z sends SIGTSTP to group 0.
  const refused = new Set([0, -1, process.pid, -process.pid, -hostGroup()]);
  process.kill = (pid, signal = 'SIGTERM') => {
    if (!current() || signal === 0 || !refused.has(Number(pid))) return kill.call(process, pid, signal);
    // Pi's refreshTerminalDimensions(); a session's size only changes through its terminal.
    if (pid === process.pid && signal === 'SIGWINCH') return true;
    throw Object.assign(new Error(`kill(${pid}, ${signal}) would signal the shared host`), {
      code: 'EPERM',
      syscall: 'kill',
    });
  };

  // spawn, exec, execFile and fork all end in ChildProcess#spawn with normalized options.
  const spawn = childProcess.ChildProcess.prototype.spawn;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    const session = current();
    if (!session) return spawn.call(this, options);
    options = { ...options, cwd: cwdFor(session, options.cwd) };
    const stdio =
      typeof options.stdio === 'string' ? [options.stdio, options.stdio, options.stdio] : [...(options.stdio ?? [])];
    const terminal = [0, 1, 2].map(fd => isTerminal(stdio[fd], fd));
    if (!terminal.some(Boolean)) return spawn.call(this, options);
    const pty = terminal.every(Boolean) && openPty(session.stdout);
    if (pty) return spawnOnPty(this, spawn, options, stdio, pty, session);
    for (const fd of [0, 1, 2]) if (terminal[fd]) stdio[fd] = 'pipe';
    const error = spawn.call(this, { ...options, stdio });
    if (terminal[0] && this.stdin) relayInput(session.stdin, data => this.stdin.write(data), this);
    if (terminal[1] && this.stdout) this.stdout.on('data', data => session.stdout.write(data));
    if (terminal[2] && this.stderr) this.stderr.on('data', data => session.stderr.write(data));
    return error;
  };
  for (const name of ['spawnSync', 'execSync', 'execFileSync']) {
    const original = childProcess[name];
    childProcess[name] = function (file, ...rest) {
      const session = current();
      if (!session) return original.call(this, file, ...rest);
      const args = name !== 'execSync' && Array.isArray(rest[0]) ? rest.shift() : [];
      const options = { ...rest[0], cwd: cwdFor(session, rest[0]?.cwd) };
      return name === 'execSync' ? original.call(this, file, options) : original.call(this, file, args, options);
    };
  }
  syncBuiltinESMExports();
}

// A child's cwd option, relative to the session's cwd as stock's is to the process's.
function cwdFor(session, directory) {
  if (directory == null) return session.cwd;
  const relative = typeof directory === 'string' && directory !== '' && !path.isAbsolute(directory);
  return relative && session.cwd !== undefined ? `${session.cwd}/${directory}` : directory;
}

// For a host whose sessions share one OS cwd (a worker thread cannot chdir at all, as in stock Node):
// chdir moves only the calling session's cwd. Like the real one it lands on the resolved real path and
// throws the same errors. The path is appended, not path.resolve()d, so `link/..` is the link target's
// parent, as the OS has it.
export function installSessionChdir(current) {
  const { chdir } = process;
  const fail = code => Object.assign(new Error(code), { errno: -os.constants.errno[code], code });
  process.chdir = directory => {
    const session = current();
    if (session?.cwd === undefined || typeof directory !== 'string') return chdir.call(process, directory);
    let target;
    try {
      if (directory === '') throw fail('ENOENT');
      target = realpathSync.native(path.isAbsolute(directory) ? directory : `${session.cwd}/${directory}`);
      if (!statSync(target).isDirectory()) throw fail('ENOTDIR');
      accessSync(target, constants.X_OK);
    } catch (error) {
      if (typeof error.errno !== 'number') throw error;
      const { errno, code } = error;
      const message = `${code}: ${getSystemErrorMessage(errno)}, chdir '${session.cwd}' -> '${directory}'`;
      throw Object.assign(new Error(message), { errno, code, syscall: 'chdir', path: session.cwd, dest: directory });
    }
    session.cwd = target;
  };
}

// Pi's Ctrl+Z suspends its whole process group; inside a shared host that is the host. A dedicated host's
// group has no shell to stop it or send the SIGCONT Pi waits for, so Pi's suspend froze the session there.
// Answer it the way Pi answers on platforms without job control; the client itself still suspends with its shell
// (host/patches/no-suspend.mjs).
export function disableSuspend(InteractiveMode) {
  installWraps([PATCHES.noSuspend], { InteractiveMode });
}

function hostGroup() {
  try {
    return (
      Number(childProcess.execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' })) ||
      process.pid
    );
  } catch {
    return process.pid;
  }
}

function isTerminal(entry, fd) {
  return entry === 'inherit' || entry === fd || entry === [process.stdin, process.stdout, process.stderr][fd];
}

// An interactive child (Pi's external editor, Ctrl+G) needs a real TTY; node-pty can open one whose
// master the host relays to the session's terminal. Without node-pty the child gets pipes instead.
let native;
function openPty(stdout) {
  try {
    native ??= createRequire(import.meta.url)('node-pty').native;
    return native.open(stdout.columns || 80, stdout.rows || 24);
  } catch {
    return undefined;
  }
}

function spawnOnPty(child, spawn, options, stdio, { master, slave }, session) {
  let error;
  try {
    error = spawn.call(child, { ...options, stdio: [slave, slave, slave, ...stdio.slice(3)] });
  } catch (thrown) {
    closeSync(master);
    throw thrown;
  } finally {
    // A worker warns (onto the session's terminal) when it closes an fd it did not open through fs.
    const { emitWarning } = process;
    process.emitWarning = () => {};
    try {
      closeSync(slave);
    } finally {
      process.emitWarning = emitWarning;
    }
  }
  const terminal = new tty.ReadStream(master);
  terminal.on('data', data => session.stdout.write(data));
  terminal.on('error', () => {}); // EIO once the last holder of the slave side exits
  const resize = () => native.resize(master, session.stdout.columns, session.stdout.rows);
  session.stdout.on('resize', resize);
  relayInput(session.stdin, data => terminal.write(data), terminal);
  // The child's exit must not reach the caller before its last output (an editor leaving the
  // alternate screen) has reached the terminal, or Pi would redraw underneath it.
  const closed = new Promise(resolve => terminal.once('close', resolve));
  terminal.once('close', () => session.stdout.off('resize', resize));
  const emit = child.emit;
  child.emit = function (event, ...args) {
    if (event !== 'exit' && event !== 'close') return emit.call(this, event, ...args);
    if (event === 'exit') setTimeout(() => terminal.destroy(), 1000).unref(); // a daemonized grandchild may keep the slave open
    void closed.then(() => emit.call(this, event, ...args));
    return true;
  };
  return error;
}

// The session's keystrokes go to the child until it is done; Pi stops reading while it waits.
function relayInput(stdin, write, until) {
  stdin.on('data', write);
  until.once('close', () => {
    stdin.off('data', write);
    if (!stdin.listenerCount('data')) stdin.pause();
  });
}
