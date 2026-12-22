// Kinds of load-time patch that make a module-level binding of a Pi dependency per session. Each patch that is one
// is a subclass in a file of its own, naming only the binding.
import { SourcePatch } from '../patcher/patch.mjs';

// A pi-ai `const variable = new Map();` becomes a per-session map (host/api-providers.mjs).
export class SessionMapPatch extends SourcePatch {
  owner = 'host/api-providers.mjs';
  why = "One session's /reload no longer drops the API providers every other session's extensions registered";
  package = '@earendil-works/pi-ai';
  file = 'compat.js';

  get name() {
    return this.variable;
  }
  get preimage() {
    return `const ${this.variable} = new Map();\n`;
  }
  get replacement() {
    return `const ${this.variable} = globalThis[Symbol.for("light.sessionMap")]();\n`;
  }
}

// A pi-tui module-level `let variable = init;` becomes a per-session global of that name: the module's bare reads and
// assignments of it, which no longer find a binding of their own, reach the accessor host/terminal-state.mjs defines
// on globalThis.
export class TerminalStatePatch extends SourcePatch {
  owner = 'host/terminal-state.mjs';
  why = 'The last terminal to answer no longer decides how every session decodes keys and draws images (#130)';
  package = '@earendil-works/pi-tui';

  get name() {
    return this.variable;
  }
  get preimage() {
    return `let ${this.variable} = ${this.init};\n`;
  }
  get replacement() {
    return `globalThis[Symbol.for("light.terminalState")](${JSON.stringify(this.variable)}, () => (${this.init}));\n`;
  }
}
