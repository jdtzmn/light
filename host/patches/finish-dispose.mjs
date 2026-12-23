import { CopyPatch } from '../patcher/copy-patch.mjs';

// A quit Light cuts short skips the end of Pi's dispose, so Light does that part itself: dispose the session and
// wait for credential writes.
export default class FinishDispose extends CopyPatch {
  name = 'finishDispose';
  owner = 'host/controller.mjs';
  why = "A quit cut short still stops the session's timers and saves a refreshed login, as Pi's own quit does";
  target = 'core/agent-session-runtime.js#AgentSessionRuntime.dispose';
  fingerprint = 'f3e659c66fc4';
}
