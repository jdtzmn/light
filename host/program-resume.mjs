// How the terminal brings a session back after it restarts (OSC 7577). Pi decides that: its ProgramResumeReporter
// works out the command and when it changes. But only `light`, in the terminal, holds the terminal's token and has a
// pid the terminal can check, so the command goes to lightd, which passes it on to that client (src/client_resume.rs).

// What a host puts in a session's OSC7577_TOKEN for Pi to report at all. Pi takes it out of the environment before it
// starts anything, and Light never writes it to a terminal: the terminal's own token stays in the client.
export const PLACEHOLDER_TOKEN = 'light';

// Has Pi's reporter hand each command to tell(command) instead of writing it to the terminal; null says there is
// none to resume. ending() is whether lightd, not the user, ends the session: it moves, or its terminal or lightd is
// going away, which is when the terminal needs the command it has. Returns whether this Pi has the reporter.
// A copy of its send() (host/patches/program-resume.mjs).
export function followProgramResume(reporter, tell, ending) {
  if (typeof reporter?.send !== 'function') return false;
  reporter.send = function (command) {
    if (!command && ending()) return;
    this.reported = command && JSON.stringify(command);
    tell(command ? { argv: ['light', ...command.argv.slice(1)], cwd: command.cwd } : null);
  };
  return true;
}
