import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Every method Pi's renderer draws through. Pi 1.11's requestRender() and requestViewRender() both draw through
// requestFrame(); older Pi has no requestFrame, and its requestRender() calls requestViewRender().
export const RENDER_METHODS = ['requestViewRender', 'requestImmediateRender', 'requestFrame'];

// A request to draw wakes a napped pane: Pi draws nothing while its renderer is stopped, silently.
export default class RenderWakesNap extends WrapPatch {
  name = 'renderWakesNap';
  owner = 'host/controller.mjs';
  why = 'A napped pane must wake for whatever Pi or an extension would draw, or it would show a stale frame';
  policy = 'degrade';
  warning = 'a napped pane does not wake when Pi draws';
  target = '@earendil-works/pi-tui:tui.js#TuiBase.requestViewRender';
  // requestRender() draws through these; one that bypassed them would not wake the pane.
  dependsOn = { '@earendil-works/pi-tui:tui.js#TuiBase.requestRender': '11f5da74ce1c' };

  // Only the methods the renderer has; all go through the one hook.
  methods(renderer) {
    return RENDER_METHODS.filter(method => typeof renderer[method] === 'function');
  }

  // The context is the session's HostController, told of each request before Pi draws.
  wrap(request, controller) {
    return function (...args) {
      controller.renderRequested();
      return request.apply(this, args);
    };
  }
}
