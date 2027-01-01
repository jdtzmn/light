import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Pi builds the session's tools anew each time its extensions or settings change them; each is marked again, so that
// what a tool call starts is known to come from one.
export default class MarkToolCalls extends WrapPatch {
  name = 'markToolCalls';
  owner = 'host/background-work.mjs';
  why = 'A process a tool call left running would be lost if lightd ended the session, which would otherwise look idle';
  policy = 'degrade';
  warning = 'a session can be hibernated or moved while a process a tool call started still runs';
  target = 'core/agent-session.js#AgentSession._refreshToolRegistry';
  dependsOn = {
    'core/agent-session.js#AgentSession._refreshToolRegistry': '8e4ae9fe639b',
    'core/agent-session.js#AgentSession._applyToolLoadout': '7655c3eb0e7b',
  };

  // The context is the session's BackgroundWork.
  wrap(refresh, work) {
    return function (...args) {
      const result = refresh.apply(this, args);
      work.markTools(this);
      return result;
    };
  }
}
