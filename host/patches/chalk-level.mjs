import { SourcePatch } from '../patcher/patch.mjs';

const PREIMAGE =
  'const chalk = createChalk();\nexport const chalkStderr = createChalk({level: stderrColor ? stderrColor.level : 0});\n';

// chalk's color level, which Pi's theme styles with, becomes per session (host/terminal-state.mjs).
export default class ChalkLevel extends SourcePatch {
  name = 'chalkLevel';
  owner = 'host/terminal-state.mjs';
  why = "Each session's text is styled with the colors its own terminal and environment support";
  package = 'chalk';
  file = 'index.js';
  preimage = PREIMAGE;
  replacement = `${PREIMAGE}globalThis[Symbol.for("light.terminalState")].chalk(LEVEL, chalk, chalkStderr);\n`;
}
