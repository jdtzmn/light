// A napped pane wakes when Pi or an extension asks to draw. Pi 1.11's TUI draws content through requestFrame(), not
// requestViewRender() as before, so this holds the controller to the draw requests of the pi-tui it runs with.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { TuiAltScreen, TuiMainScreen } from '@earendil-works/pi-tui';
import { HostController } from '../controller.mjs';

const noop = () => {};

function nappedHost(renderer) {
  // Nothing is drawn: the terminal is never started, and the frame each request schedules does nothing.
  renderer.scheduleRender = noop;
  renderer.renderFrame = noop;
  const mode = {
    renderer,
    ui: { hasOverlay: () => false },
    programStatus: { currentStatus: () => undefined },
    chatContainer: { children: [] },
    mountInteractiveTui: noop,
    showWarning: noop,
    showError: noop,
    showStatus: noop,
    setExtensionStatus: noop,
    setExtensionWidget: noop,
    clearExtensionWidgets: noop,
    renderInitialMessages: noop,
    handleEvent: noop,
  };
  const host = new HostController();
  host.warn = noop;
  host.attach(mode);
  host.renderer = 'napped';
  host.status = () => ({ activity: 'idle' });
  const wakes = [];
  host.dispatch = (op, request) => wakes.push([op, request.woke]);
  return { host, wakes };
}

for (const [name, Tui] of [
  ['regular', TuiMainScreen],
  ['fullscreen', TuiAltScreen],
]) {
  for (const request of ['requestRender', 'requestViewRender', 'requestImmediateRender']) {
    test(`render-wake: ${name} ${request}() wakes a napped pane`, async () => {
      const { wakes, host } = nappedHost(new Tui({}));
      host.mode.renderer[request]();
      await tick();
      assert.deepEqual(wakes, [['wake', 'render']]);
    });
  }
}
