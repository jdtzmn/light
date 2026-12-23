import { CopyPatch } from '../patcher/copy-patch.mjs';

// A wake or resume sets the terminal up again as the end of Pi's switchTuiMode does: renderer, theme, input
// listeners and progress.
export default class StartTerminal extends CopyPatch {
  name = 'startTerminal';
  owner = 'host/controller.mjs';
  why = 'A woken or resumed session gets back the terminal modes Pi set up when it started';
  target = 'modes/interactive/interactive-mode.js#InteractiveMode.switchTuiMode';
  fingerprint = 'fd316d0d5acf';
}
