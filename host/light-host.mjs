#!/usr/bin/env node
// Per-session entry the broker runs on a PTY: stock Pi plus a control socket on LIGHT_HOST_CONTROL.
import { fileURLToPath } from 'node:url';
import { trackExtensionEvents } from './quit-watch.mjs';
const bundle = `${new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent')).href}bundle/`;
const control = process.env.LIGHT_HOST_CONTROL;
// How long Pi's start waits for lightd to read what the host reports.
const EVENTS_TIMEOUT = 5000;

if (control) {
  const { installBundleImporter } = await import('./isolate/extension-importer.mjs');
  const { installWraps, PATCHES } = await import('./patcher/index.mjs');
  const { HostController } = await import('./controller.mjs');
  const controller = new HostController();
  controller.ownsSignals = true;
  // A quit Light ended (controller.mjs endQuit()) exits with its own code, not the 0 Pi's quit ends with.
  const exit = process.exit;
  process.exit = code => exit.call(process, controller.exitCode ?? code);
  // Set by lightd for a session it moved out of a shared host, shown once Pi draws; Pi's children do not inherit it.
  if (process.env.LIGHT_HOST_NOTICE) controller.notices.push(process.env.LIGHT_HOST_NOTICE);
  delete process.env.LIGHT_HOST_NOTICE;
  // The draft a hibernated session left (src/broker/hibernation.rs), for the editor.
  controller.draftFile = process.env.LIGHT_DRAFT_FILE || undefined;
  delete process.env.LIGHT_DRAFT_FILE;
  // Before Pi loads anything: what Node loads for extensions from here on, to say after a /reload what changed.
  const { watchNativeLoads, warnOnReload } = await import('./native-watch.mjs');
  watchNativeLoads([fileURLToPath(new URL('./', import.meta.url)), fileURLToPath(new URL('../../', bundle))]);
  const patched = installBundleImporter(file => controller.loading(file));
  // Same chunk as the CLI's main, so wrapping its prototype sees the instance main() creates.
  const pi = await import(`${bundle}index.js`);
  const { InteractiveMode, parseArgs } = pi;
  const { relaunchArgs } = await import('./relaunch.mjs');
  controller.relaunch = (file, model, level) => relaunchArgs(parseArgs, process.argv.slice(2), file, model, level);
  controller.count(process.stdin);
  const { installEndReason } = await import('./end-reason.mjs');
  installEndReason(InteractiveMode, reason => controller.emit({ end: reason }));
  if (!patched()) controller.warning = PATCHES.bundleLoadExtensionModule.warning;
  warnOnReload(InteractiveMode);
  // Pi's own suspend would wait for a SIGCONT nothing sends, freezing the session (session-shims.mjs).
  const { disableSuspend } = await import('./session-shims.mjs');
  disableSuspend(InteractiveMode);
  trackExtensionEvents(pi.ExtensionRunner);
  // Set by lightd, which reads the claims on the events stream; Pi's own children do not inherit it.
  if (process.env.LIGHT_HOST_CLAIMS === '1') {
    const { SessionClaims, installClaims } = await import('./session-claim.mjs');
    if (installClaims(pi, () => controller.claims))
      controller.claims = new SessionClaims(
        claim => controller.emit({ claim }),
        controller,
        () => controller.events.size > 0,
      );
  }
  delete process.env.LIGHT_HOST_CLAIMS;
  installWraps([PATCHES.attachController], pi, { controllerOf: () => controller });
  await controller.listen(control);
  // lightd opens its events stream as soon as the host listens, but Pi can claim its session file sooner on a
  // loaded machine, and that claim would go unchecked.
  if (controller.claims) await controller.eventsOpened(EVENTS_TIMEOUT);
  const { PLACEHOLDER_TOKEN } = await import('./program-resume.mjs');
  process.env.OSC7577_TOKEN = PLACEHOLDER_TOKEN;
}

await import(`${bundle}cli.js`);
