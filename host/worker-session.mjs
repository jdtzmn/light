// One Pi session inside a worker-host thread: stock Pi's CLI on the worker's own stdio, which the
// host relays to the attached client. Each worker has its own process object and builtins, so
// dressing its stdio up as a TTY and patching its fs and tty here gives Pi the view it gets on a PTY
// without touching any other session. Resize and control requests arrive over parentPort.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import tty from 'node:tty';
import { fileURLToPath } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { installBundleImporter } from './isolate/extension-importer.mjs';
import { PATCHES } from './patcher/index.mjs';
import { trackExtensionEvents } from './quit-watch.mjs';
import { relaunchArgs } from './relaunch.mjs';
import { disableSuspend, installSessionShims } from './session-shims.mjs';
import { warnOnReload, watchNativeLoads } from './native-watch.mjs';

const bundle = `${new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent')).href}bundle/`;
const { cwd, columns, rows, claims } = workerData;

// The worker's own stdio already flows to the host thread (worker.stdin/stdout/stderr there); it
// only needs to look like the TTY a PTY would give Pi.
const { stdin, stdout, stderr } = process;
Object.assign(stdin, { isTTY: true, isRaw: false, fd: 0 });
stdin.setRawMode = mode => {
  stdin.isRaw = mode;
  return stdin;
};
stdin.ref ??= () => stdin;
stdin.unref ??= () => stdin;
for (const [fd, stream] of [
  [1, stdout],
  [2, stderr],
]) {
  Object.assign(stream, { isTTY: true, fd, columns, rows });
  stream.getWindowSize = () => [stream.columns, stream.rows];
  stream.getColorDepth = env => tty.WriteStream.prototype.getColorDepth.call(stream, env);
  stream.hasColors = (count, env) => tty.WriteStream.prototype.hasColors.call(stream, count, env);
}
// Pi writes its exit sequence with fs.writeSync(stdout.fd) and chalk sniffs tty.isatty(1).
const writeSync = fs.writeSync;
fs.writeSync = (fd, data, ...rest) => {
  if (fd !== 1 && fd !== 2) return writeSync(fd, data, ...rest);
  (fd === 1 ? stdout : stderr).write(typeof data === 'string' ? data : Buffer.from(data));
  return typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
};
const isatty = tty.isatty;
tty.isatty = fd => fd === 0 || fd === 1 || fd === 2 || isatty(fd);
syncBuiltinESMExports();
// Workers share the OS cwd and signals with the host; a worker's process.exit already ends only it.
// A quit Light ended (controller.mjs endQuit()) exits with its own code, not the 0 Pi's quit ends with.
const exit = process.exit;
let controller;
const session = { cwd, stdin, stdout, stderr, exit: code => exit.call(process, controller?.exitCode ?? code) };
installSessionShims(() => session);
process.argv[1] = fileURLToPath(`${bundle}cli.js`);

const { HostController } = await import('./controller.mjs');
controller = new HostController();
controller.progress = step => parentPort.postMessage({ type: 'progress', ...step });
controller.activity = activity => parentPort.postMessage({ type: 'activity', activity });
controller.warn = message => parentPort.postMessage({ type: 'log', message });
controller.log = message => parentPort.postMessage({ type: 'note', message });
controller.ended = reason => parentPort.postMessage({ type: 'end', reason, forced: true });
// Before Pi loads anything: what Node loads for extensions from here on, to say after a /reload what changed.
watchNativeLoads([fileURLToPath(new URL('./', import.meta.url)), fileURLToPath(new URL('../../', bundle))]);
const patched = installBundleImporter(file => controller.loading(file));
const pi = await import(`${bundle}index.js`);
const { InteractiveMode, SessionManager, parseArgs } = pi;
{
  const { installEndReason } = await import('./end-reason.mjs');
  installEndReason(InteractiveMode, reason => parentPort.postMessage({ type: 'end', reason }));
}
if (!patched()) parentPort.postMessage({ type: 'warning', message: PATCHES.bundleLoadExtensionModule.warning });
disableSuspend(InteractiveMode);
trackExtensionEvents(pi.ExtensionRunner);
warnOnReload(InteractiveMode);
if (claims) {
  const { SessionClaims, installClaims } = await import('./session-claim.mjs');
  if (installClaims(pi, () => controller.claims))
    controller.claims = new SessionClaims(claim => parentPort.postMessage({ type: 'claim', claim }), controller);
}
const init = InteractiveMode.prototype.init;
InteractiveMode.prototype.init = async function (...args) {
  controller.attach(this);
  await init.apply(this, args);
  controller.ready(this);
};

// The host keeps how to resume this session if the whole process dies: the session file can change
// (/new, /resume, /fork rebind) and so can the model and thinking level the relaunch must keep.
const reportRelaunch = () => {
  const mode = controller.mode;
  const file = mode?.sessionManager.getSessionFile();
  if (!file) return;
  const { model, thinkingLevel } = mode.session;
  parentPort.postMessage({
    type: 'relaunch',
    session: file,
    args: relaunchArgs(parseArgs, process.argv.slice(2), file, model, thinkingLevel),
  });
};
const rebind = InteractiveMode.prototype.rebindCurrentSession;
InteractiveMode.prototype.rebindCurrentSession = async function (...args) {
  const result = await rebind.apply(this, args);
  reportRelaunch();
  return result;
};
for (const name of ['appendModelChange', 'appendThinkingLevelChange']) {
  const append = SessionManager.prototype[name];
  // The session sets the new value around the append; report once that call has finished.
  SessionManager.prototype[name] = function (...args) {
    setImmediate(reportRelaunch);
    return append.apply(this, args);
  };
}

parentPort.on('message', async message => {
  switch (message.type) {
    case 'resize':
      for (const stream of [stdout, stderr]) Object.assign(stream, { columns: message.columns, rows: message.rows });
      stdout.emit('resize');
      break;
    case 'control': {
      let reply;
      try {
        reply = await controller.dispatch(message.op, message.request);
      } catch (error) {
        reply = { ...controller.status(), ok: false, reason: error.message };
      }
      parentPort.postMessage({ type: 'reply', id: message.id, reply });
      break;
    }
  }
});

await import(`${bundle}cli.js`);
