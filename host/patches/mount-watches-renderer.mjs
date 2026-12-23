import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Each renderer the mode mounts is watched for draw requests, as the first one is (host/patches/render-wakes-nap.mjs).
export default class MountWatchesRenderer extends WrapPatch {
  name = 'mountWatchesRenderer';
  owner = 'host/controller.mjs';
  why =
    'The mode swaps its renderer when it switches between fullscreen and inline; a napped pane must wake for either';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.mountInteractiveTui';

  // The context is the session's HostController.
  wrap(mount, controller) {
    return function (...args) {
      const result = mount.apply(this, args);
      controller.watchRenderer();
      return result;
    };
  }
}
