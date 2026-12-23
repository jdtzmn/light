import { WrapPatch } from '../patcher/wrap-patch.mjs';

// After each /reload, a warning in the session naming the natively loaded files it still runs the old copy of (#170).
export default class ReloadWarning extends WrapPatch {
  name = 'reloadWarning';
  owner = 'host/native-watch.mjs';
  why = 'A /reload cannot load an update to what Node itself loaded for an extension; the session says so';
  policy = 'degrade';
  warning = 'a /reload does not say which updated extension files the session still runs the old copy of';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.handleReloadCommand';

  // changed() lists the files updated on disk since Node loaded them; notice(files) is the warning naming them.
  wrap(handleReload, { changed, notice }) {
    return async function (...args) {
      const result = await handleReload.apply(this, args);
      const files = changed();
      if (files.length) this.showWarning(notice(files));
      return result;
    };
  }
}
