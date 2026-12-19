// Reports why Pi's interactive mode is ending, before it exits: its terminal-lost path (EPIPE/EIO on a dead
// terminal, Pi 1.8+) and its uncaught-crash handler. lightd logs the reason with the ended session. A Pi
// without either method leaves its wrapper out, and lightd reads the exit status instead.

const firstLine = error => String(error?.stack ?? error?.message ?? error).split('\n')[0];

export function installEndReason(InteractiveMode, report) {
  const lost = InteractiveMode.prototype.handleTerminalLost;
  if (typeof lost === 'function') {
    InteractiveMode.prototype.handleTerminalLost = function (error) {
      report(`terminal lost (${error?.code ?? error?.message ?? error})`);
      return lost.call(this, error);
    };
  }
  const crash = InteractiveMode.prototype.uncaughtCrash;
  if (typeof crash === 'function') {
    InteractiveMode.prototype.uncaughtCrash = function (error) {
      report(`uncaught error: ${firstLine(error)}`);
      return crash.call(this, error);
    };
  }
}
