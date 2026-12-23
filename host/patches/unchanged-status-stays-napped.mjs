import { WrapPatch } from '../patcher/wrap-patch.mjs';

// An extension status set to the text it already has does not wake a napped pane; one that differs does.
export default class UnchangedStatusStaysNapped extends WrapPatch {
  name = 'unchangedStatusStaysNapped';
  owner = 'host/controller.mjs';
  why = 'An extension may re-set its status every second, which would keep a napped pane from ever staying napped';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.setExtensionStatus';
  // Setting a status asks to draw (requestRender), which is what wakes a napped pane.
  dependsOn = { 'modes/interactive/interactive-mode.js#InteractiveMode.setExtensionStatus': 'e2ced1c2b269' };

  // The context is the session's HostController.
  wrap(set, controller) {
    return function (key, text) {
      return controller.settingStatus(key, text, () => set.call(this, key, text));
    };
  }
}
