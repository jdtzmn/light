#!/usr/bin/env node
// Per-session entry the broker runs on a PTY: stock Pi plus a control socket on LIGHT_HOST_CONTROL.
const bundle = `${new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent')).href}bundle/`;
const control = process.env.LIGHT_HOST_CONTROL;

if (control) {
  // Same chunk as the CLI's main, so wrapping its prototype sees the instance main() creates.
  const { InteractiveMode } = await import(`${bundle}index.js`);
  const { HostController } = await import('./controller.mjs');
  const controller = new HostController();
  const init = InteractiveMode.prototype.init;
  InteractiveMode.prototype.init = async function (...args) {
    controller.attach(this);
    await init.apply(this, args);
    controller.ready(this);
  };
  await controller.listen(control);
}

await import(`${bundle}cli.js`);
