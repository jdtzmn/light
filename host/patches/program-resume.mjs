import { CopyPatch } from '../patcher/copy-patch.mjs';

// Pi's resume reports (OSC 7577) go to the `light` client in the terminal rather than to the terminal itself.
export default class ProgramResume extends CopyPatch {
  name = 'programResume';
  owner = 'host/program-resume.mjs';
  why = "A terminal that restarts brings back `light`, whose pid and token Pi's own report in a host does not have";
  target = 'modes/interactive/program-resume-reporter.js#ProgramResumeReporter.send';
  fingerprint = '04869c98ed54';

  // What Light takes from Pi as it is: that clear() is for a user's quit, and that a command starts with the program.
  get dependsOn() {
    return {
      ...super.dependsOn,
      'modes/interactive/program-resume-reporter.js#ProgramResumeReporter.clear': 'd953a35e840c',
      'modes/interactive/interactive-mode.js#InteractiveMode.shutdown': '87495ddda8a2',
      'modes/interactive/interactive-mode.js#getProgramResumeCommand': '43cc81e2f68a',
      'modes/interactive/interactive-mode.js#getResumeArgs': 'ade247523a21',
    };
  }
}
