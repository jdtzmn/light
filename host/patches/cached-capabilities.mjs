import { TerminalStatePatch } from './per-session.mjs';

// The terminal's image protocol and color support, cached on first use.
export default class CachedCapabilities extends TerminalStatePatch {
  file = 'terminal-image.js';
  variable = 'cachedCapabilities';
  init = 'null';
}
