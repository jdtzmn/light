import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Ctrl+Z is answered the way Pi answers it on platforms without job control.
export default class NoSuspend extends WrapPatch {
  name = 'noSuspend';
  owner = 'host/session-shims.mjs';
  why =
    "Pi's Ctrl+Z suspends its whole process group: inside a shared host that is the host and every session in it, and a dedicated host's group has no shell to resume it";
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.handleCtrlZ';
  // Replaced, not wrapped: a change to what Pi's Ctrl+Z does is reviewed.
  dependsOn = { 'modes/interactive/interactive-mode.js#InteractiveMode.handleCtrlZ': '4b9060521948' };

  wrap() {
    return function () {
      this.showStatus('Suspend to background is not supported in a Light session');
    };
  }
}
