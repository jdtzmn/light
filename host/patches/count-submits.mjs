import { WrapPatch } from '../patcher/wrap-patch.mjs';

// The session's calls that submit a message or run an extension command are counted until they reach the agent,
// which may take a while: the session is busy meanwhile, not idle.
export default class CountSubmits extends WrapPatch {
  name = 'countSubmits';
  owner = 'host/controller.mjs';
  why = 'A prompt or extension command Pi has not yet handed to the agent would otherwise show its session as idle';
  policy = 'degrade';
  warning = 'a session can show as idle while a prompt or extension command is still being sent';
  target = 'core/agent-session.js#AgentSession.prompt';

  methods() {
    return ['prompt', 'sendCustomMessage', 'sendUserMessage', '_tryExecuteExtensionCommand'];
  }

  // The context is the session's HostController; submitStarted() returns what to call once the call has reached the
  // agent or failed, and leaveTool() what to call once this function is done.
  wrap(submit, controller) {
    // Named, and with no finally block: a shared host's cut-off may drop this frame (host/shared-host.mjs), the
    // session being ended by it.
    return function lightSubmit(...args) {
      const done = controller.submitStarted();
      const back = controller.leaveTool();
      try {
        const result = submit.apply(this, args);
        back();
        Promise.resolve(result).then(done, done);
        return result;
      } catch (error) {
        back();
        done();
        throw error;
      }
    };
  }
}
