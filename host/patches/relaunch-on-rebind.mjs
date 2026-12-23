import { WrapPatch } from '../patcher/wrap-patch.mjs';

// /new, /resume, /fork and imports bind the session to another file, which a relaunch must resume.
export default class RelaunchOnRebind extends WrapPatch {
  name = 'relaunchOnRebind';
  owner = 'host/relaunch.mjs';
  why = 'A session whose host crashed is relaunched on the session file it had open last, not the one it started with';
  policy = 'degrade';
  warning = 'a session relaunched after its host crashed resumes the file it started with';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.rebindCurrentSession';

  // report() tells the host how to relaunch the calling session now.
  wrap(rebind, { report }) {
    return async function (...args) {
      const result = await rebind.apply(this, args);
      report();
      return result;
    };
  }
}
