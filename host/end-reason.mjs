// Reports why Pi's interactive mode is ending, before it exits: its terminal-lost path (EPIPE/EIO on a dead
// terminal, Pi 1.8+) and its uncaught-crash handler (host/patches/terminal-lost-reason.mjs, crash-reason.mjs).
// lightd logs the reason with the ended session. A Pi without either method leaves its wrapper out, and lightd
// reads the exit status instead.
import { installWraps, PATCHES } from './patcher/index.mjs';

export function installEndReason(InteractiveMode, report) {
  for (const patch of [PATCHES.terminalLostReason, PATCHES.crashReason])
    installWraps([patch], { InteractiveMode }, { report });
}
