import { TerminalStatePatch } from './per-session.mjs';

// Overrides of the terminal's detected image capabilities.
export default class CapabilityOverrides extends TerminalStatePatch {
  file = 'terminal-image.js';
  variable = 'capabilityOverrides';
  init = '{}';
}
