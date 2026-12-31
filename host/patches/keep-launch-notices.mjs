import { WrapPatch } from '../patcher/wrap-patch.mjs';

// What the mode shows above the transcript before it renders the session (managed tool warnings, scope notices) is
// kept, for the transcript a napped pane rebuilds as it wakes.
export default class KeepLaunchNotices extends WrapPatch {
  name = 'keepLaunchNotices';
  owner = 'host/controller.mjs';
  why = 'Launch notices are not in the session, so the rebuilt transcript of a pane that napped would drop them';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.renderInitialMessages';

  // The context is the session's HostController.
  wrap(render, controller) {
    return function (...args) {
      controller.launchNotices = [...this.chatContainer.children];
      return render.apply(this, args);
    };
  }
}
