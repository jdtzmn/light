import { WrapPatch } from '../patcher/wrap-patch.mjs';

// The renderer starting is when a session's terminal begins to answer: lightd waits for it before it lets a moved
// session's input through.
export default class StartMarksDrawing extends WrapPatch {
  name = 'startMarksDrawing';
  owner = 'host/controller.mjs';
  why =
    "lightd holds a moved session's input and its terminal's replies until Pi reads them, so a dialog in session_start can be answered";
  policy = 'degrade';
  warning = "a moved session's input waits until it is awake";
  target = '@earendil-works/pi-tui:tui.js#TuiBase.start';

  // The context is the session's HostController.
  wrap(start, controller) {
    return function (...args) {
      controller.startedDrawing();
      return start.apply(this, args);
    };
  }
}
