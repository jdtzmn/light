import { TerminalStatePatch } from './per-session.mjs';

// Whether the kitty keyboard protocol is on, which matchesKey() and parseKey() decode every key by.
export default class KittyProtocolActive extends TerminalStatePatch {
  file = 'keys.js';
  variable = '_kittyProtocolActive';
  init = 'false';
}
