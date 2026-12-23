import { WrapPatch } from '../patcher/wrap-patch.mjs';

const firstLine = error => String(error?.stack ?? error?.message ?? error).split('\n')[0];

// Pi's uncaught-crash handler says why the session is ending before it exits.
export default class CrashReason extends WrapPatch {
  name = 'crashReason';
  owner = 'host/end-reason.mjs';
  why = 'lightd logs the error a session crashed on';
  policy = 'degrade';
  warning = 'lightd logs only the exit status of a session that crashed';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.uncaughtCrash';

  wrap(crash, { report }) {
    return function (error) {
      report(`uncaught error: ${firstLine(error)}`);
      return crash.call(this, error);
    };
  }
}
