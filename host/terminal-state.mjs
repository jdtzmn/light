// Load-time patch of pi-tui's record of what the terminal negotiated, so each shared-host session keeps its own.
//
// pi-tui keeps what it learns about the terminal in module-level variables: whether the kitty keyboard protocol is
// on (dist/keys.js, read by matchesKey() and parseKey() to decode every key), the image protocol and color support
// (dist/terminal-image.js, cached on first use) and the cell size in pixels (set from the terminal's reply to its
// cell-size query). In a shared host every session shares those modules, so the last terminal to answer decided how
// every session decoded keys and drew images (#130). A load hook turns each `let name = init;` into a per-session
// accessor of that name on globalThis, which the module's own reads and assignments reach: a session's value starts
// as init, as it would in a process of its own, and the host's is its own. The patches are declared in
// host/pi-patches.mjs with the 'fail' policy.
//
// chalk, which Pi's theme styles text with, settles its color level once, when it loads, from tty.isatty(1) and the
// environment. Its patch makes the level of its two instances (chalk and chalkStderr) a per-session accessor the same
// way, starting from what chalk's own supports-color finds for the session's terminal and environment.
//
// Call installTerminalState() BEFORE anything imports pi-tui or chalk; registerHooks only affects modules loaded after
// it runs. Await load() once process.env and tty.isatty answer for the calling session: supports-color reads
// process.env once, when it loads.
import fs from 'node:fs';
import tty from 'node:tty';
import { installPatches, PATCHES, patchFileUrl, patchSource } from './pi-patches.mjs';

const TUI_PATCHES = [
  PATCHES.kittyProtocolActive,
  PATCHES.cachedCapabilities,
  PATCHES.capabilityOverrides,
  PATCHES.cellDimensions,
];
// chalk's two instances, and the stream each one's level is found for.
const CHALKS = { 'chalk.stdout': 1, 'chalk.stderr': 2 };

let installed;

// sessionOf() -> the calling code's session store, or undefined for host code. Returns { load() }: the host awaits
// load() before any session starts. A session's values go with its store.
export function installTerminalState(sessionOf) {
  if (installed) throw new Error('installTerminalState() was already called');
  const host = new Map();
  const sessions = new WeakMap();
  let probe; // load()'s own record, which stands in for the caller's while it checks the patch
  const record = () => {
    if (probe) return probe;
    const session = sessionOf();
    if (session === undefined) return host;
    if (!sessions.has(session)) sessions.set(session, new Map());
    return sessions.get(session);
  };
  const inits = new Map();
  const value = name => {
    const values = record();
    if (!values.has(name)) values.set(name, inits.get(name)());
    return values.get(name);
  };
  const accessor = name => ({
    configurable: false,
    enumerable: false,
    get: () => value(name),
    set: next => {
      record().set(name, next);
    },
  });
  const registrar = (name, init) => {
    // A second copy of the module would share the first one's values; nothing Light loads makes one.
    if (inits.has(name) || Object.hasOwn(globalThis, name))
      throw new Error(`pi-tui's ${name} was declared twice; update host/terminal-state.mjs`);
    inits.set(name, init);
    Object.defineProperty(globalThis, name, accessor(name));
  };
  let levelOf; // supports-color's level for a stream of the calling session; set by load()
  // chalk keeps an instance's level as an own property under its LEVEL symbol: its `level` accessor and every style
  // read it there.
  registrar.chalk = (LEVEL, ...instances) => {
    if (levelOf === undefined) throw new Error("chalk loaded before the host's per-session environment");
    if (inits.has('chalk.stdout')) throw new Error('chalk was loaded twice; update host/terminal-state.mjs');
    for (const [index, [name, fd]] of Object.entries(CHALKS).entries()) {
      inits.set(name, () => levelOf(fd));
      Object.defineProperty(instances[index], LEVEL, accessor(name));
    }
  };
  globalThis[Symbol.for('light.terminalState')] = registrar;
  installPatches([...TUI_PATCHES, PATCHES.chalkLevel]);
  installed = {
    // Loads pi-tui and proves each value follows the session: a patch that did not reach the pi-tui Pi loads, or a
    // pi-tui that still declares the name for itself, would leave it shared, so that refuses to start.
    async load() {
      const keysUrl = patchFileUrl(PATCHES.kittyProtocolActive);
      const imageUrl = patchFileUrl(PATCHES.cellDimensions);
      // As Pi's main.js resolves it (the shared host runs with --experimental-import-meta-resolve).
      const tui = new URL('./', import.meta.resolve('@earendil-works/pi-tui')).href;
      const pis = new URL('./', import.meta.resolve('@earendil-works/pi-tui', patchFileUrl({ file: 'main.js' }))).href;
      if (pis !== tui) throw new Error(`Pi loads pi-tui from ${pis}, but Light patches ${tui}`);
      for (const patch of TUI_PATCHES) {
        const url = patchFileUrl(patch);
        const { source } = patchSource(fs.readFileSync(new URL(url), 'utf8'), [patch], url);
        if (new RegExp(`\\b(?:let|var|const|function|class)\\s+${patch.name}\\b`).test(source))
          throw new Error(`${url}: pi-tui still declares ${patch.name}; update host/terminal-state.mjs`);
      }
      const chalkUrl = patchFileUrl(PATCHES.chalkLevel);
      // As Pi's theme resolves it.
      const theirs = import.meta.resolve('chalk', patchFileUrl({ file: 'modes/interactive/theme/theme.js' }));
      if (theirs !== chalkUrl) throw new Error(`Pi loads chalk from ${theirs}, but Light patches ${chalkUrl}`);
      const { createSupportsColor } = await import(import.meta.resolve('#supports-color', chalkUrl));
      levelOf = fd => createSupportsColor({ isTTY: tty.isatty(fd) })?.level ?? 0;
      const { default: chalk, chalkStderr } = await import(chalkUrl);
      if (!inits.has('chalk.stdout'))
        throw new Error('chalk did not make its level per session; update host/terminal-state.mjs');
      const keys = await import(keysUrl);
      const image = await import(imageUrl);
      for (const { name } of TUI_PATCHES)
        if (!inits.has(name))
          throw new Error(`pi-tui did not make ${name} per session; update host/terminal-state.mjs`);
      // Each read under a record of the probe's own, as a session's code would read its session's.
      const within = (values, read) => {
        probe = new Map(Object.entries(values));
        try {
          return read();
        } finally {
          probe = undefined;
        }
      };
      const follows = (what, ok) => {
        if (!ok) throw new Error(`${what} does not follow the session; update host/terminal-state.mjs`);
      };
      const cell = { widthPx: 1, heightPx: 2 };
      const caps = { images: null, trueColor: false, hyperlinks: false };
      const overrides = { images: 'iterm2', trueColor: false, hyperlinks: false };
      follows(
        "pi-tui's isKittyProtocolActive()",
        within({ _kittyProtocolActive: true }, keys.isKittyProtocolActive) === true &&
          within({}, () => {
            keys.setKittyProtocolActive(true);
            return keys.isKittyProtocolActive();
          }) === true &&
          keys.isKittyProtocolActive() === false,
      );
      follows("pi-tui's getCellDimensions()", within({ cellDimensions: cell }, image.getCellDimensions) === cell);
      follows("pi-tui's getCapabilities()", within({ cachedCapabilities: caps }, image.getCapabilities) === caps);
      follows(
        "pi-tui's setCapabilityOverrides()",
        within({ cachedCapabilities: null, capabilityOverrides: overrides }, image.getCapabilities).images === 'iterm2',
      );
      const level = chalk.level;
      follows(
        "chalk's level",
        within({ 'chalk.stdout': 0 }, () => chalk.bold('x')) === 'x' &&
          within({ 'chalk.stdout': 1 }, () => chalk.bold('x')) !== 'x' &&
          within({ 'chalk.stderr': 2 }, () => chalkStderr.level) === 2 &&
          within({}, () => {
            chalk.level = 3;
            return chalk.level;
          }) === 3 &&
          chalk.level === level,
      );
    },
  };
  return installed;
}
