import { TerminalStatePatch } from './per-session.mjs';

// The terminal's cell size in pixels, set from its reply to pi-tui's cell-size query.
export default class CellDimensions extends TerminalStatePatch {
  file = 'terminal-image.js';
  variable = 'cellDimensions';
  init = '{ widthPx: 9, heightPx: 18 }';
}
