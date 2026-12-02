#!/usr/bin/env node
// Per-session entry the broker runs on a PTY: stock Pi plus a control socket on LIGHT_HOST_CONTROL.
const bundle = new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent')).href + 'bundle/';
const control = process.env.LIGHT_HOST_CONTROL;
const storage = process.env.LIGHT_STORAGE_ROOT;

if (storage) {
  // Hold the slot's lease for the life of this writer, before Pi can open or append a session file.
  const { acquireSlotLease } = await import('../storage/lease.mjs');
  try {
    globalThis.lightStorageLease = acquireSlotLease(storage);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
  // Managed sessions default to the private store, even over an ambient shell value; Pi's precedence
  // (--session-dir > PI_CODING_AGENT_SESSION_DIR > settings) still lets an explicit flag win.
  process.env.PI_CODING_AGENT_SESSION_DIR = globalThis.lightStorageLease.directory;
}

if (control) {
  // Same chunk as the CLI's main, so wrapping its prototype sees the instance main() creates.
  const { InteractiveMode, parseArgs } = await import(`${bundle}index.js`);
  const { HostController } = await import('./controller.mjs');
  const controller = new HostController();
  controller.parseArgs = parseArgs;
  const init = InteractiveMode.prototype.init;
  InteractiveMode.prototype.init = async function (...args) {
    controller.attach(this);
    await init.apply(this, args);
    controller.ready(this);
  };
  await controller.listen(control);
}

await import(`${bundle}cli.js`);
