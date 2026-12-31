import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Each agent event wakes a napped pane and is counted, so lightd can tell a session that is working from one that is
// stuck, and from one that is idle.
export default class CountAgentEvents extends WrapPatch {
  name = 'countAgentEvents';
  owner = 'host/controller.mjs';
  why = "lightd reports and naps a session by its activity, which Light reads from the agent events Pi's mode handles";
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.handleEvent';

  // The context is the session's HostController; handle() is Pi's own handling of the event.
  wrap(handleEvent, controller) {
    return function (event) {
      return controller.agentEvent(event, () => handleEvent.call(this, event));
    };
  }
}
