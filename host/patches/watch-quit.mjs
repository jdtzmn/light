import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Every quit goes through shutdown(): Ctrl+C twice, Ctrl+D, /quit, an extension's, a signal's and Light's own. Each
// one is watched, so Light can end a quit that hangs (host/quit-watch.mjs).
export default class WatchQuit extends WrapPatch {
  name = 'watchQuit';
  owner = 'host/controller.mjs';
  why = "Pi's quit waits on extensions with no deadline, so one that hangs would leave its pane frozen";
  policy = 'degrade';
  warning = 'a quit that hangs on an extension leaves its pane frozen';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.shutdown';
  // A quit already under way returns at once, which isShuttingDown says.
  dependsOn = { 'modes/interactive/interactive-mode.js#InteractiveMode.shutdown': '87495ddda8a2' };

  // The context is the session's HostController.
  wrap(shutdown, controller) {
    return function (...args) {
      if (!this.isShuttingDown) controller.watchQuit();
      return shutdown.apply(this, args);
    };
  }
}
