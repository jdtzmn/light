import { WrapPatch } from '../patcher/wrap-patch.mjs';

// The extension widgets are recorded as they are set and cleared, so a napped pane draws none, wakes only for one that
// changed, and shows them all again as it wakes.
export default class WidgetsWhileNapped extends WrapPatch {
  name = 'widgetsWhileNapped';
  owner = 'host/controller.mjs';
  why = 'A napped pane frees its view, widgets included, and an extension may re-set the same widget however often';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.setExtensionWidget';

  methods() {
    return ['setExtensionWidget', 'clearExtensionWidgets'];
  }

  // The context is the session's HostController.
  wrap(original, controller, method) {
    if (method === 'clearExtensionWidgets')
      return function (...args) {
        controller.clearingWidgets();
        return original.apply(this, args);
      };
    return function (key, content, options) {
      if (controller.settingWidget(key, content, options)) return original.call(this, key, content, options);
    };
  }
}
