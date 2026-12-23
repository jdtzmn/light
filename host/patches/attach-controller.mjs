import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Every interactive mode Pi starts is attached to its session's HostController, which then answers lightd for it.
export default class AttachController extends WrapPatch {
  name = 'attachController';
  owner = 'host/controller.mjs';
  why = "lightd controls a session (status, nap, quit) through Pi's interactive mode, which Pi creates inside main()";
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.init';

  // controllerOf() is the calling session's HostController.
  wrap(init, { controllerOf }) {
    return async function (...args) {
      const controller = controllerOf();
      controller?.attach(this);
      await init.apply(this, args);
      controller?.ready(this);
    };
  }
}
