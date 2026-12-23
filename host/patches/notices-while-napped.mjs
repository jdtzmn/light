import { WrapPatch } from '../patcher/wrap-patch.mjs';

// A warning, error or status line wakes a napped pane, and is kept for after the wake's rebuild of the transcript.
export default class NoticesWhileNapped extends WrapPatch {
  name = 'noticesWhileNapped';
  owner = 'host/controller.mjs';
  why = 'Notices are not in the session, so the transcript a napped pane rebuilds as it wakes would drop them';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.showWarning';

  methods() {
    return ['showWarning', 'showError', 'showStatus'];
  }

  // The context is the session's HostController; show() draws the notice.
  wrap(show, controller) {
    return function (...args) {
      return controller.showNotice(() => show.apply(this, args));
    };
  }
}
