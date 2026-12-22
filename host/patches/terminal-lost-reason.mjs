import { WrapPatch } from '../patcher/wrap-patch.mjs';

// Pi's terminal-lost path (EPIPE/EIO on a dead terminal, Pi 1.8+) says why the session is ending before it exits.
export default class TerminalLostReason extends WrapPatch {
  name = 'terminalLostReason';
  owner = 'host/end-reason.mjs';
  why = 'lightd logs why a session ended when its terminal went away';
  policy = 'degrade';
  warning = 'lightd logs only the exit status of a session whose terminal went away';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.handleTerminalLost';

  wrap(lost, { report }) {
    return function (error) {
      report(`terminal lost (${error?.code ?? error?.message ?? error})`);
      return lost.call(this, error);
    };
  }
}
