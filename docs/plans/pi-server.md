# Plan: pi server with a Rust terminal client ("light")

> **Start with the [post-audit implementation plan](pi-server-implementation.md).** It supersedes the isolation model, lifecycle, terminal contract and phase gates below. This document preserves the original experiments, Pi source map and F1–F37 regression checklist; the [audit](pi-server-audit.md) explains what changed.

This document is written so that an agent with no prior context can build the system from
it. It records the problem, every measurement taken, the decisions and why they were made,
the pi internals the design depends on (with file and line references), every failure case
found so far, and acceptance criteria per phase.

All pi line references are for **pi 1.7.0** (`@earendil-works/pi-coding-agent` 1.7.0,
`pi-tui` 1.7.0), installed at
`~/.bun/install/global/node_modules/@earendil-works/`. The package ships compiled JS,
`.d.ts` files and source maps, not TypeScript source. Paths below are relative to
`pi-coding-agent/dist/` unless they start with `pi-tui/`. If the installed version differs,
re-check every reference before relying on it.

Related: memory estimates in
[`docs/benchmarks/estimates/pi-server-memory.md`](../benchmarks/estimates/pi-server-memory.md).

---

## 1. Problem

The user runs many pi agents at once (13 live during the investigation, often more) and hits
memory limits on a 32 GiB Mac. Each agent is a separate `pi` process:

| Measurement (13 live `pi` processes) | Value |
|---|---|
| Idle, ~15 days old (11 processes) | RSS 186–360 MB (~300 typical); macOS `footprint` 395–804 MB (~500 typical) |
| Active (2 processes) | RSS 670 MB and 865 MB |
| Child: `node ~/.bun/bin/browse mcp` (one per pi) | 8 MB idle, up to 58 MB |
| Child: pi-claude-bridge `claude` (Claude Code CLI) | 266–331 MB, only while a turn runs |
| Child: premind `tsx` | 18 MB (one instance) |
| Plain `node`, idle | 41 MB |
| `pi --mode rpc --no-extensions [--no-skills]`, idle | 131–133 MB |

So ~130 MB per process is fixed overhead that one shared process would pay once, and the
rest is plugins plus transcript.

**Goal.** One Node **pi server** hosts many sessions; a thin **Rust client** attaches a
terminal window to one session at a time. The user must see exactly what `pi` shows today,
including every plugin's custom UI, and must keep seeing it as pi and plugins update
("full, continued parity"). Idle sessions **nap**: their screen is freed, the agent keeps
running. The user explicitly said a session must not fully shut down when idle; it goes to
an idle state (opencode-nap was given as inspiration).

**Constraint from the user:** the minimal set of changes, extending pi instead of
rebuilding it.

### 1.1 Memory targets

From the estimates doc (RSS, GB). "Today" = one `pi` per session.

| Sessions | Today RSS / footprint | Server, all awake | Server, mostly napped | Napped + shared browse MCP |
|---|---|---|---|---|
| 1 | 0.3 / 0.5 | 0.42 | 0.42 | 0.41 |
| 5 | 1.6 / 2.5 | 0.5 | 0.48 | 0.44 |
| 10 | 3.1 / 5 | 0.6 | 0.55 | 0.47 |
| 50 | 15.5 / 25 | 1.4 | 1.15 | 0.75 |
| 100 | 31 / 50 (exceeds 32 GB) | 2.4 | 1.9 | 1.1 |
| 1000 | impossible | ~24 (10 shards × ~400 MB base) | ~19 | ~11 |

Model behind it: server base ~400 MB with the user's plugins; per session ~20 MB awake
(4 MB base + 8 MB transcript + 8 MB browse MCP child) and ~15 MB napped; with one shared
browse MCP, 12 MB awake / 7 MB napped. Claude bridge processes are excluded (they exist only
during active turns).

---

## 2. Decisions and rejected alternatives

### 2.1 Parity by running pi's own UI headless (chosen)

pi-tui's whole renderer writes through an injectable `Terminal` interface, and
`InteractiveMode` accepts one:

- `InteractiveModeOptions.terminal?: Terminal` — "Terminal implementation. Defaults to the
  current process terminal." (`modes/interactive/interactive-mode.d.ts`, interface
  `InteractiveModeOptions`).
- `modes/interactive/tui-renderer.js:7`: `const terminal = options.terminal ?? new ProcessTerminal();`
- `pi-tui/dist/tui.d.ts:68`: `Component.render(width): readonly string[]`, `handleInput?(data)`,
  `handleMouse?`.

So the server runs the real `InteractiveMode` per session against a socket-backed
`Terminal`, and the Rust client is a byte pipe plus a local terminal. Every pi feature and
every plugin's components render exactly as in `pi`, with no ongoing porting work.
**Continued parity comes for free**: when pi or a plugin changes its UI, the server
picks it up and the client needs no change.

### 2.2 Rejected: native Rust re-implementation of the UI

Plugins draw their own pi-tui components (footers, headers, widgets, editors, tool
renderers, overlays via `ctx.ui.custom()`). A Rust renderer could only show what it was
taught, so parity would never be full and would drift with every plugin release.

### 2.3 Rejected: pi's RPC mode (`--mode rpc`)

RPC mode (`docs/rpc.md`, `docs/rpc-commands.md`, `docs/rpc-extension-ui.md`) is JSONL over
stdin/stdout, one session per process, and degrades plugin UI:
`custom()` returns `undefined`; `setFooter`, `setHeader`, `setEditorComponent`,
`addAutocompleteProvider`, `setWorking*`, `setToolsExpanded` are no-ops; `setWidget`
accepts only string arrays (component factories ignored); themes unsupported;
`onTerminalInput` is a no-op. It also keeps one process per session.

### 2.4 Rejected for now: one worker thread per session

`worker_threads` would contain `process.exit` (exits only the worker) and keep signals
away, but each worker has its own V8 heap and module graph, so most of the sharing is lost.
Not measured. Revisit only if same-isolate hosting proves unworkable in phase 1.

### 2.5 Code location

The code lives in this repo (`light`):

```
light/
  server/            Node (Bun-installed pi is plain JS; run with node ≥ the version pi needs)
    src/pi-compat/   every workaround for pi's process-wide assumptions, plus guards
    src/             registry, socket protocol, nap policy
    test/
    spike/           phase-1 throwaway scripts
  client/            Rust crate, binary `light`
  docs/
```

### 2.6 Extend pi; do not fork

The server depends on the installed `@earendil-works/pi-coding-agent` and works around
pi's whole-process assumptions in `server/src/pi-compat/`, from the outside:

- Replace `process.exit` and run each session inside its own `AsyncLocalStorage` context so
  an exit closes only the calling session.
- Remove the process-wide signal and stream handlers pi installs.
- Wrap `session.bindExtensions` to give plugins a session-owned UI object. TypeScript marks
  the relevant fields private; JavaScript does not enforce it.
- **Guards:** at startup the server checks the pi version and that every internal it
  touches still exists and has the expected shape (as opencode-nap does). If a guard fails,
  the server refuses to start, or disables only the affected feature (napping), and says
  which internal changed.

Escalation, only when something cannot be done from outside:

1. `bun patch` of the published npm package (small, fails loudly when an update no longer
   applies).
2. A fork of `github.com/earendil-works/pi` (the `repository` in pi's `package.json`) as a
   git submodule. Last resort: it means building pi from source and tracking upstream.

Offer small upstream PRs that let compat code be deleted: a host exit callback, an option
to skip global signal handlers, a UI unbind/rebind API, `ProcessTerminal` taking streams,
per-instance terminal capabilities.

### 2.7 Napping keeps the session's UI bound; no auto-wake

A plugin question (for example a pi-permission-system approval) is a promise the agent
awaits. It needs a person, not a live screen. While napped, the session-owned UI holds the
question and notifies the client (bell + badge). The session wakes when the user comes back.
The UI must never be unbound during a nap: `ExtensionRunner.hasUI()`
(`core/extensions/runner.js:410`) returns `uiContext !== noOpUIContext`; if it went false,
plugins would take their headless path, e.g. auto-deny a permission request. See §6.4.

### 2.8 Claude bridge is not shared

pi-claude-bridge (v0.9.3) calls the Agent SDK `queryImpl({prompt: promptStream.stream, options})`
per turn (`src/index.ts:2072` in the plugin), which spawns a Claude Code CLI process
(~300 MB) that exits after the `result` message. The CLI is single-conversation; the SDK's
`spawnClaudeCodeProcess` (`sdk.d.ts:2508`) only relocates the spawn. Cost is
(concurrent active turns) × 300 MB. The user accepted this ("Usually there aren't that many
running all at once"). An optional concurrency cap can come later.

---

## 3. pi internals reference

### 3.1 Constructing sessions and TUIs from code

Public exports from `@earendil-works/pi-coding-agent` (`index.d.ts`): `InteractiveMode`,
`AgentSessionRuntime`, `createAgentSessionRuntime`, `createAgentSessionServices`,
`createAgentSessionFromServices`, `SessionManager`, `DefaultResourceLoader`,
`SettingsManager`.

```js
import { createAgentSessionRuntime, createAgentSessionServices,
         createAgentSessionFromServices, SessionManager, InteractiveMode }
  from "@earendil-works/pi-coding-agent";

const agentDir = `${os.homedir()}/.pi/agent`;
const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd, agentDir /*, resourceLoaderOptions */ });
  const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
  return { ...result, services, diagnostics: services.diagnostics };
};
const runtime = await createAgentSessionRuntime(factory, {
  cwd, agentDir, sessionManager: SessionManager.create(cwd),
});
const mode = new InteractiveMode(runtime, { terminal: socketTerminal });
await mode.init();      // builds the TUI and binds extensions
// mode.run() is the main loop used by main.js; check what it awaits before using it
mode.stop();
```

- `CreateAgentSessionRuntimeFactory` (`core/agent-session-runtime.d.ts:23`):
  `({cwd, agentDir, sessionManager, sessionStartEvent?, projectTrustContext?}) => Promise<CreateAgentSessionRuntimeResult>`;
  result extends `CreateAgentSessionResult` with `services`, `diagnostics` (`:12`).
- `createAgentSessionRuntime(factory, {cwd, agentDir, sessionManager, sessionStartEvent?})`
  (`:128`). The factory is re-invoked on session switch/new/fork with the new cwd.
- `createAgentSessionServices({cwd, agentDir?, settingsManager?, modelRuntime?, extensionFlagValues?, resourceLoaderOptions?, resourceLoaderReloadOptions?})`
  (`core/agent-session-services.d.ts:77`).
- `SessionManager` statics (`core/session-manager.d.ts:378-421`): `create(cwd, sessionDir?, options?)`,
  `open(path, sessionDir?, cwdOverride?)`, `continueRecent(cwd, sessionDir?)`,
  `inMemory(cwd?, options?, entries?)`, `forkFrom(...)`, `findById(cwd, id, sessionDir?)`,
  `list(cwd, ...)`, `listAll(...)`.
- How `pi` itself does it: `main.js` `main()` → `SettingsManager`, session manager,
  `createAgentSessionServices`/`createAgentSessionFromServices`, `createAgentSessionRuntime`,
  then `new InteractiveMode(runtime, {...})` at `main.js:868`. The server should replicate
  what `main.js` does for the interactive path (settings, migrated providers, startup
  diagnostics, model fallback message, `autoTrustOnReloadCwd`, `programResumeToken/Flags`)
  so behaviour matches `pi`. Read `main.js` around 700–900 before writing the registry.
- `main.js:503-504` sets `process.env.PI_OFFLINE` / `PI_SKIP_VERSION_CHECK` for some flags;
  these are process-wide.
- `DefaultResourceLoader` needs `agentDir`; without it `utils/paths.js:115 normalizePath`
  throws a `TypeError`. Options `noExtensions`, `noSkills`, `noPromptTemplates`, `noThemes`,
  `noContextFiles` (`core/resource-loader.d.ts:86-92`); call `await loader.reload()`.

`InteractiveModeOptions` (pi 1.7.0): `migratedProviders?`, `startupDiagnostics?`,
`modelFallbackMessage?`, `autoTrustOnReloadCwd?`, `initialMessage?`, `initialImages?`,
`initialMessages?`, `verbose?`, `tuiMode?: "regular" | "fullscreen"`
(`pi-tui/dist/tui.d.ts:236`), `initialThemeSetting?`, `terminal?`, `programResumeToken?`,
`programResumeFlags?`.

### 3.2 The `Terminal` interface (`pi-tui/dist/terminal.d.ts:21`)

```ts
interface Terminal {
  start(onInput: (data: string) => void, onResize: () => void): void;
  stop(): void;
  restoreOnExit?(before: string, after: string): void;
  drainInput(maxMs?: number, idleMs?: number): Promise<void>;
  write(data: string): void;
  get columns(): number;
  get rows(): number;
  get kittyProtocolActive(): boolean;
  moveBy(lines: number): void;
  hideCursor(): void; showCursor(): void;
  clearLine(): void; clearFromCursor(): void; clearScreen(): void;
  setTitle(title: string): void;
  setProgress(active: boolean): void;
  setProgramStatus(status: ProgramStatus): void;
}
```

`ProcessTerminal` (`pi-tui/dist/terminal.js:81`) is the reference implementation, and it
does more than pass bytes. `SocketTerminal` must reproduce each of these:

- `start` (`:127-216`): raw mode; enables bracketed paste `\x1b[?2004h`; listens for resize;
  feeds stdin through a buffer that splits escape sequences; writes the kitty keyboard
  protocol query `\x1b[>${flags}u\x1b[?u` (`KITTY_KEYBOARD_PROTOCOL_QUERY`, `:15`) plus a
  program-status query and a device-attributes query (`:216`), and parses the replies from
  input to set `kittyProtocolActive`; falls back to xterm modifyOtherKeys `\x1b[>4;2m`
  (`:311`, disabled with `\x1b[>4;0m` at `:317`).
- `stop` (`:374-415`): clears progress and program status, `\x1b[?2004l`, pops kitty
  flags `\x1b[<u`, restores raw mode.
- `restoreOnExit` writes synchronously with `fs.writeSync` (`:429`).
- `columns`/`rows` fall back to `process.env.COLUMNS`/`LINES` (`:448-451`).

Because terminal replies (kitty, DA, OSC) arrive as input, they flow naturally over the
socket: the real terminal answers, the client forwards the bytes, `SocketTerminal` parses
them. Copying `ProcessTerminal` into `SocketTerminal` risks drift as pi changes; prefer
subclassing or wrapping it if it can be pointed at streams, and propose an upstream option
for stream parameters. Whatever is chosen, add a test that diffs `SocketTerminal`'s
start/stop byte sequence against `ProcessTerminal`'s on a fake TTY.

### 3.3 Extension (plugin) UI binding

- `ExtensionUIContext` (`core/extensions/types.d.ts:88`): `select`, `confirm`, `input`,
  `notify`, `onTerminalInput`, `setStatus`, `setWorkingMessage`, `setWorkingVisible`,
  `setWorkingIndicator`, `setHiddenThinkingLabel`, `setWidget` (string[] or component
  factory `(tui, theme) => Component`), `setFooter(factory(tui, theme, footerData))`,
  `setHeader(factory(tui, theme))`, `setTitle`, `custom(factory(tui, theme, keybindings, done), {overlay, overlayOptions, onHandle, blocked})`,
  `pasteToEditor`, `setEditorText`, `getEditorText`, `editor(title, prefill)`,
  `addAutocompleteProvider`, `setEditorComponent`, `getEditorComponent`, `getAllThemes`,
  `getTheme`, `setTheme`, `getToolsExpanded`, `setToolsExpanded`, `readonly theme` (`:204`).
  Dialog options `ExtensionUIDialogOptions` include `timeout` (`:44`).
- `InteractiveMode.createExtensionUIContext()` (`modes/interactive/interactive-mode.js:2223`)
  returns an object whose methods call into that `InteractiveMode` (e.g.
  `select → this.showExtensionSelector`).
- `InteractiveMode.bindCurrentSessionExtensions()` (`:1621`) calls
  `session.bindExtensions({uiContext, mode: "tui", abortHandler, commandContextActions: {waitForIdle, newSession, fork, navigateTree, ...}})`.
  Called from `rebindCurrentSession()` (`:1748`, `:1759`), which runs on init and on every
  runtime session switch.
- Other places that build a fresh UI context from the mode: shortcut handler contexts
  (`:1889`) and `createProjectTrustContext` (`:2210`). Plugins that keep those objects
  retain the mode.
- `AgentSession.bindExtensions(bindings)` (`core/agent-session.js:2765-2789`) stores
  `_extensionUIContext`, `_extensionMode`, `_extensionCommandContextActions`,
  `_extensionAbortHandler`, `_extensionShutdownHandler`, `_extensionErrorListener`, sets
  `_extensionsBound`, calls `_applyExtensionBindings(runner)`, then **always emits
  `session_start`** (`this._extensionRunner.emit(this._sessionStartEvent)`), then
  `reportUnhandledMcpServers()` and `extendResourcesFromExtensions(...)`. There is no unbind.
- `ExtensionRunner` (`core/extensions/runner.js`): `noOpUIContext` (`:133`);
  `setUIContext(uiContext, mode = "print")` (`:361`) stores
  `wrapUIPromptContext(ui)` = `{...ui, select/confirm/input wrapped by withUIPrompt}` —
  the spread snapshots the object's properties, so a forwarding object must expose plain
  function properties, not getters whose value changes; `hasUI()` (`:410`) is
  `uiContext !== noOpUIContext`; the `ctx` handed to plugins (`:630-650`) exposes getters
  `ui` (→ `runner.uiContext`), `mode`, `hasUI`, `cwd`, `sessionManager`, each calling
  `assertActive()`.

### 3.4 Runtime hooks

`AgentSessionRuntime` (`core/agent-session-runtime.js`): fields `rebindSession` (`:35`),
`beforeSessionInvalidate` (`:36`); setters `setRebindSession(fn?)` (`:83`),
`setBeforeSessionInvalidate(fn?)` (`:94`); used on session switch (`:130`, `:140-141`) and
in `dispose()` (`:328-334`). Methods `switchSession` (`:147`), `newSession` (`:166`),
`fork` (`:193`). `InteractiveMode`'s constructor registers both hooks
(`interactive-mode.js:446`, `:449`), so the runtime retains the mode.

### 3.5 Everything pi does to the whole process

| # | What | Where | Effect inside a shared server | Workaround |
|---|---|---|---|---|
| H1 | `process.exit(...)` | `interactive-mode.js` 1784, 3687, 3709, 3717, 3736, 3759 | `/quit`, Ctrl+D, fatal errors in one session kill all sessions | §5.2 |
| H2 | `registerSignalHandlers()`: SIGTERM, SIGHUP, stdin/stdout/stderr `error`, `prependListener("uncaughtException")` | `interactive-mode.js:3769-3808` | N copies of each handler (`MaxListenersExceededWarning` observed at ~11 sessions); one session's handler runs for every signal/error and exits the process | Remove after `init()`; server owns signals |
| H3 | `process.on("SIGINT")`, `SIGCONT` | `interactive-mode.js:3828-3830` | Same | Remove |
| H4 | Ctrl+Z suspend: `ui.stop()` then `process.kill(0, "SIGTSTP")` | `interactive-mode.js:3832-3846` | **Stops the whole server's process group**, freezing every session | Intercept: suspend must be client-side (§5.6) |
| H5 | pi-tui `process.on("exit")` | `pi-tui/dist/tui.js:657` | One per TUI, accumulates | Remove after start; server restores clients itself |
| H6 | pi-tui SIGTSTP listener `updateSuspendSignalListener` | `pi-tui/dist/tui.js:702-711` | Accumulates; reacts to a server-level SIGTSTP | Remove / never let it attach (depends on `ownsTerminal`) |
| H7 | `refreshTerminalDimensions()` sends `SIGWINCH` to self | `pi-tui/dist/terminal.js:38-44` | Harmless for `SocketTerminal` (no stdout resize listener) but wakes any `ProcessTerminal` | None needed; verify |
| H8 | `process.stdout.isTTY` | `interactive-mode.js:197` (`formatResumeCommand`), `:3703` (resume hint on exit) | Server stdout is not a TTY: resume hint wrong/missing | Client prints its own resume hint (`light attach <id>`) |
| H9 | `process.stdout.write` | `modes/interactive/external-editor.js:13`, `interactive-mode.js:3703` | Text goes to the server log, not the user | Route via session context (§5.3) |
| H10 | External editor: `spawn(editor, [file], {stdio: "inherit"})` | `modes/interactive/external-editor.js:24-26`, called at `interactive-mode.js:3970` | Editor attaches to the server's stdio (no terminal) — hangs or fails | Client-side editor (§5.6) |
| H11 | `process.cwd()` | `interactive-mode.js:213` (resume flags) | Server cwd, not session cwd | Pass explicitly / override per context |
| H12 | Global theme singleton `export const theme = new Proxy`, `setTheme` | `modes/interactive/theme/theme.js:507`, `:553`; theme change callback holds last mode | One theme for all sessions; `/theme` in one session changes all | Accept (same user, same theme) |
| H13 | Terminal capabilities cached globally from **server** env vars | `pi-tui/dist/terminal-image.js:6` `cachedCapabilities`, `getCapabilities()` `:127`, `detectCapabilities` `:110`, `setCapabilities` `:154`, `resetCapabilitiesCache` `:140`; reads `TERM`, `TERM_PROGRAM`, `COLORTERM`, `KITTY_WINDOW_ID`, `GHOSTTY_RESOURCES_DIR`, `ITERM_SESSION_ID`, `WEZTERM_PANE`, `TMUX`, `WT_SESSION`, `PI_IMAGE_PROTOCOL`, `PI_TRUE_COLOR`, `PI_HYPERLINKS`, … | Image protocol, true colour, hyperlinks decided by how the server was launched, and the same for every client | §5.5 |
| H14 | Other env reads | `pi-tui/dist/keys.js` (`SSH_CLIENT`, `SSH_CONNECTION`, `SSH_TTY`, `WT_SESSION`), `tui-alt-screen.js` (`STY`, `TERM`, `TERM_PROGRAM`, `TMUX`, `ZELLIJ`), `terminal.js` (`PI_PROGRAM_STATUS`, `TERM_PROGRAM`), `tui-main-screen.js` (`TERMUX_VERSION`, debug vars) | Behaviour keyed to the server's environment, not the client's | §5.5 |
| H15 | `main.js:503-504` `process.env.PI_OFFLINE`, `PI_SKIP_VERSION_CHECK` | | Process-wide flags | Server sets once from its own config |
| H16 | Extensions loaded with `moduleCache: false` | `core/extensions/loader.js:504` | Each session gets fresh plugin module instances: good isolation, but plugin code memory is per session | Accept (measured ~4 MB/session total) |
| H17 | `globalThis` use | only `core/http-dispatcher.js` | Shared HTTP dispatcher | Accept; verify |

Not present: `process.chdir` (cwd is passed explicitly everywhere — good).

---

## 4. Evidence gathered so far

### 4.1 Proof of concept (done, not committed)

An inline `node -e` script ran two `InteractiveMode`s in one process, each with a fake
in-memory `Terminal`. Typing into A appeared only in A's output; B received 0 bytes; real
stdout received 0 bytes. Warnings: `MaxListenersExceededWarning` from H2/H5 once enough
sessions existed.

### 4.2 Memory in one process

- No extensions: import 139 MB; 1/5/20/50 sessions → RSS 147/174/217/269 MB
  (~2.5 MB per session, heap ~0.85 MB).
- With pi-zentui + hashline: first session +87 MB (one-time jiti transpile/module load),
  then ~2.5 MB per session.
- Full `InteractiveMode` TUIs (no exts) 20 → 40: 259 → 280 MB (~1 MB per idle TUI).
- **With the user's plugins** (21 loaded; see 4.4): import 140 MB; 1 TUI 503 MB (transient
  jiti load); 2 → 307 MB (footprint 219); 5 → 379 (297); 10 → 474 (399); 20 → 505 (406);
  later 11 → 446 MB, 51 → 604 MB ⇒ **~4 MB RSS per extra session**, ~2 MB heap. 0 child
  processes (browse MCP and others not started in the test). First session took 15 s to
  init, later ones 2–3 s.

### 4.3 Transcript cost (no extensions, heap)

| Session JSONL | Entries | `AgentSession` | `InteractiveMode` adds | Bytes rendered to terminal |
|---|---|---|---|---|
| 3.6 MB | 1080 | 6.5 MB | 13–17.6 MB | 3.2 MB |
| 8.9 MB | 2817 | 13.3 MB | 27–35 MB | — |

Rule of thumb: session ≈ 1.5 × file size; screen ≈ 2–4 × file size. The screen is the big
part, which is why napping frees it. Screen memory lives in component caches
(`components/markdown.js` `cachedLines`/`cachedTokens`, `components/text.js`) and the
previous frame. Observed JSONL sizes (77 files, last 30 days): mean 1.53 MB, p50 0.38,
p90 2.69, p99 8.9, max 47 MB.

### 4.4 The user's plugin set

`~/.pi/agent/settings.json` lists 32 packages. `DefaultResourceLoader` found 21 extensions
loaded at startup:

- local `~/.pi/agent/extensions/*.ts`: agent-progress, bili-claude-route, herdr-agent-state,
  herdr-permission-state, open-pr, orca-agent-status, orca-prefill, orca-titlebar-spinner;
- packages: billion-context, pi-image-view, pi-zentui, pi-claude-bridge,
  @gotgenes/pi-permission-system, pi-background-tasks, premind, pi-lmstudio,
  @rahularya01/pi-lazy, pi-suggest, @petechu/pi-rewrite, pi-reflect, ponytail.

pi-lazy (`lazy.json`) loads more on demand:
- after start: hermes-memory, hashline-edit, intercom, cmux, sessions;
- lazily (first use): subagents, ask-user, todo, ultra-compact, web, context-mode, lens,
  btw, hop, plan-mode, telegram.

The memory test in 4.2 loaded hashline, subagents, ask-user, todo, ultra-compact,
web-access, lens, btw, hop, plan-mode eagerly plus open-pr, image-view, zentui,
claude-bridge, permission-system, background-tasks, lmstudio, suggest, rewrite, reflect,
ponytail. It **excluded** premind, herdr-*, orca-*, agent-progress, bili-claude-route,
billion-context, pi-lazy. Those are untested in a shared process and are phase-1 work.

Plugins known to run something outside the session: premind (a daemon, `tsx` child),
intercom (session registry/sockets), browse MCP (child per session), cmux/herdr/orca
(talk to terminal multiplexers, set titles/status), telegram (a bot; must not run N
copies), pi-background-tasks (child processes), context-mode (index DB).

### 4.5 Why `InteractiveMode.stop()` frees nothing (napping blocker, solved in design)

`stop()` (`interactive-mode.js:6153`) disposes the selector, footer, footer data provider,
unsubscribes, stops the TUI and unregisters signal handlers. A heap snapshot plus a reverse
breadth-first retainer search showed the stopped mode is still retained by:

1. the runtime hooks set in the constructor (§3.4);
2. `AgentSession` fields set by `bindExtensions` (`_extensionUIContext`,
   `_extensionAbortHandler`, `_extensionCommandContextActions`, …) (§3.3);
3. plugins holding `ctx.ui` or objects derived from it — seen: pi-subagents `FleetList`
   (`.ui`, `.inputUnsub`, a `waitForAll` closure), a markdown-transformer closure holding
   an `unsubscribeTerminalInput`, the theme proxy's `getTui` closure. The global theme
   `onThemeChangeCallback` holds the last mode (one instance, negligible).

Results: with no extensions, clearing (1) and (2) freed 5/5 stopped TUIs, leaving each
napped session at its `AgentSession` size (6.6 MB for the 3.6 MB file, 13.4 MB for 8.9 MB).
With extensions, 0/N freed because of (3). The session-owned UI (§6.1) fixes (2) and (3) by
construction: plugins only ever see the session-owned object, which drops its reference to
the mode on nap.

Measurement lessons (for anyone re-measuring):
- `WeakRef.deref()` keeps its target alive until the end of the current job; use a
  `FinalizationRegistry` to detect collection.
- A top-level module's async frame keeps its locals alive (they show as stack roots);
  create and stop sessions inside helper functions.
- Run node with `--expose-gc` and call `gc()` several times before measuring.
- macOS `footprint <pid>` is closer to real memory pressure than RSS.

### 4.6 opencode-nap (inspiration for napping)

Local clone `~/Documents/GitHub/opencode-nap` (npm v0.1.7, `src/*.ts`, 2306 lines).
OpenCode is already client/server; when idle, its TUI process `execve`s into a tiny
`/bin/sh` stub that redraws the last screen dimmed toward the theme background with a
"napping" note (fallback: logo + cwd card; drawn once, not redrawn on resize; tiny terminal
→ one plain line). The stub reads one byte with `dd` (so Ctrl-C does not kill it) and then
drains the rest of an escape sequence until 0.1 s of quiet. Any key or click wakes it (the
key is not forwarded). Focus-in wakes it only if it napped while unfocused; focus-out goes
back to waiting. Wake takes 1–2 s (process restart) and keeps session, prompt history,
tabs, model and the unsent draft; scroll position resets, agent/variant reset, images and
attachments in the draft are lost. Questions raised while napped wait for wake. Measured:
10 windows 894 MiB awake → 3 MiB napping; all of OpenCode 1172 → 294 MiB.

What to copy:

- **Options:** `idleMinutes` 15 (fractions allowed), `napOnBlur` false, `blurIdleMinutes`
  unset, `carryDraft` true, `enabled` true, `debugLogFile`. Any invalid option turns the
  feature off rather than guessing.
- **Policy (`policy.ts`):** rules in precedence order: `idle` (no input for
  `idleMinutes`), `blurIdle` (unfocused and idle for `blurIdleMinutes`), `blur`
  (`napOnBlur` and unfocused for `BLUR_DEBOUNCE_MS` = 2000). `decide()` returns nap or wait;
  if a nap is due but defer reasons exist, check again in `DEFERRED_CHECK_MS` = 5000;
  otherwise the next check is clamped to `MIN_CHECK_MS` = 250 … `MAX_CHECK_MS` = 5000.
- **Focus (`focus.ts`):** state `focused | unfocused | unknown`; unknown at start unless
  readable; repeated blur keeps the first `unfocusedSince`.
- **Activity (`idle.ts`):** key presses, pastes and mouse reports count (SGR 1006
  `\x1b\[<\d+;\d+;\d+[Mm]`, urxvt 1015, X10 `\x1b\[M...`; keep an unfinished escape tail of
  ≤ 64 bytes across reads). Focus reports and terminal replies never count. Backstop: a tty
  access-time advance on fd 0 not explained by a read counts as input (catches typing in an
  external editor). In light the client sees every byte, so it can classify input itself.
- **Guards (`guards.ts`):** refuse on unsupported platforms or when a required facility is
  missing; any unreadable fact takes the unsafe value; defer while an external editor holds
  the terminal or the draft cannot be saved; if an internal it relies on changed, turn off
  and say so.

Difference in light: the napped screen is drawn by the Rust client (it already has the
screen), so no process swap is needed and wake only rebuilds the server-side
`InteractiveMode`.

### 4.7 Render throttling is about CPU, not memory

The user asked about throttling renders when the window is unfocused or idle. pi-tui is
event-driven, not polling: `MIN_RENDER_INTERVAL_MS = 16` (`pi-tui/dist/tui.js:254`),
`requestRender`/`scheduleRender` (`:746-802`). Throttling saves CPU and socket bandwidth
while agents stream, but frees no memory; memory is freed only by napping. Optional tiers
(phase 7): focused or recent key → live; visible but unfocused → render at most every
1–5 s; detached → don't render; long detached → nap; on focus-in → `requestRender(true)`.
Always pass through title, progress, bell and dialog prompts even when throttled. Needs a
per-instance render interval or pause in pi-tui (patch or upstream). Focus comes from xterm
focus reporting (DEC 1004: enable `CSI ?1004h`; terminal sends `CSI I` / `CSI O`), which
pi-tui itself uses in fullscreen (`pi-tui/dist/tui-alt-screen.js:16-20`, `:497`, `:521`).

---

## 5. Server design

### 5.1 Process and sockets

- One server process per **shard**, socket `~/.pi/server/<shard>.sock` (mode 0600,
  directory 0700). Default shard `default`.
- The client starts the server on demand: try to connect; if absent, take an exclusive lock
  on `~/.pi/server/<shard>.lock`, re-check, spawn the server detached (`setsid`, stdio to
  `~/.pi/server/<shard>.log`), wait for the socket. Stale socket file without a listener →
  remove under the lock.
- The server never touches a TTY. Its stdout/stderr are the log.
- Server exits only on explicit `light server stop` or SIGTERM. Before exiting it stops
  every session the same way `pi` would on quit (flush session files, run plugin shutdown
  handlers), then sends `exited` to clients.

### 5.2 Session context and `process.exit` (H1)

- `const als = new AsyncLocalStorage()`; every entry into session code runs inside
  `als.run(sessionCtx, ...)`: runtime/mode creation, `init()`, every input delivery, every
  resize, every timer the server itself sets for the session. Async continuations inherit
  the context; event-emitter callbacks run in the context of whoever emits, so check
  attribution for plugin timers and child-process events in phase 1.
- Replace `process.exit` with a function that:
  - with a session context: marks that session as exiting, tears it down (stop mode,
    `runtime.dispose()`), sends `exited(code)` to its client, and then throws a private
    `SessionExit` sentinel so the rest of pi's exit path does not continue as if alive;
    the server's `uncaughtException`/`unhandledRejection` handlers swallow `SessionExit`;
  - without a session context: logs the stack and does **not** exit (a stray call must not
    kill all sessions). The server's own shutdown uses the saved original `process.exit`.
- Tests: `/quit`, Ctrl+D on empty editor, Ctrl+C twice, a fatal runtime error, each in one
  of two sessions; the other session keeps working and the server keeps running.

### 5.3 Global handlers and stdout (H2–H6, H9)

- Snapshot `process.listeners(evt)` for SIGTERM, SIGHUP, SIGINT, SIGCONT, SIGTSTP,
  `uncaughtException`, `unhandledRejection`, `exit`, and `process.stdin/stdout/stderr`
  `error` before `init()`; after `init()` remove any new listeners. Repeat after anything
  that may re-register (session switch, Ctrl+Z resume path, `start()` of the TUI on wake).
  Simpler and more robust alternative to evaluate in phase 2: wrap `process.on`,
  `process.prependListener`, `process.once` while in a session context so those events
  are recorded per session instead of registered globally.
- The server installs its own handlers once: SIGTERM/SIGHUP → graceful shutdown;
  `uncaughtException`/`unhandledRejection` → if the error has a session context (or a
  stack in a session's plugin path), report it to that session's client and keep running;
  never exit for one session's error unless the heap is in danger.
- `process.stdout.write`/`process.stderr.write`: wrap so that, inside a session context,
  text goes to that session (as a notice above the editor, or as raw output if it is
  terminal control like OSC title) and, outside, to the log. Plugins that write OSC
  sequences (titles, progress) directly to stdout keep working this way.

### 5.4 `SocketTerminal`

Implements §3.2 against a client connection:

- `write(data)` → `output` frame (coalesce within one tick).
- `columns`/`rows` → last `resize` from the client; `onResize` called on `resize` frames.
- `onInput` fed from `input` frames, through the same escape-sequence splitting as
  `ProcessTerminal` (kitty / DA / program-status replies parsed here).
- `setTitle`, `setProgress`, `setProgramStatus` → write the same escape sequences
  `ProcessTerminal` would, and also send structured `title`/`progress` frames so the client
  can show them in its session switcher.
- `drainInput` resolves immediately or after the given idle time.
- With no client attached (detached but awake), writes go to a null sink and the screen is
  repainted in full on the next attach (`requestRender(true)`); `columns/rows` keep the last
  known size.

### 5.5 Terminal capabilities and environment per client (H13, H14)

The client sends its relevant environment in `attach`: `TERM`, `TERM_PROGRAM`,
`TERM_PROGRAM_VERSION`, `COLORTERM`, `KITTY_WINDOW_ID`, `GHOSTTY_RESOURCES_DIR`,
`ITERM_SESSION_ID`, `WEZTERM_PANE`, `WT_SESSION`, `TMUX`, `STY`, `ZELLIJ`, `SSH_*`,
`PI_IMAGE_PROTOCOL`, `PI_TRUE_COLOR`, `PI_HYPERLINKS`, `PI_PROGRAM_STATUS`, `LANG`/`LC_*`.

Because pi-tui caches capabilities globally:

- **v1:** the server takes the environment from the first client and applies it to its
  own `process.env` and `setCapabilities`; a client whose capabilities differ gets a
  warning, or is routed to a shard started for that terminal type (shard key includes
  `TERM_PROGRAM`). The user mostly uses one terminal (Ghostty), so v1 is acceptable.
- **later:** make `getCapabilities()` and the env reads context-aware (patch or upstream
  per-instance capabilities).

Tmux inside the client terminal: the client is a normal program inside tmux, so the same
env passes through; verify images and hyperlinks there.

### 5.6 Features that need the real terminal (H4, H8, H10, H11)

- **Ctrl+Z (suspend).** Intercept before pi's handler runs (replace the suspend action or
  monkey-patch `process.kill` so that `kill(0|pid, "SIGTSTP")` in a session context becomes
  a `suspend` frame). The client restores its terminal and stops itself with SIGTSTP; on
  `fg` it re-enters raw mode, sends `resume`, and the server runs pi's resume path
  (`ui.start()`, `requestRender(true)`).
- **External editor (Ctrl+G and `ctx.ui.editor` with an external editor).** Replace
  `editInExternalEditor` behaviour: server sends `edit(path_or_content, editorCmd)` to the
  client; the client leaves raw mode, runs `$VISUAL`/`$EDITOR` on a temp file in the
  session cwd, then returns the content. The server resolves pi's promise. Files must be on
  the same machine (they are).
- **Resume hint and program resume (OSC 7577, 1.7.0).** pi reports a resume command
  (`modes/interactive/program-resume-reporter.js`, `docs/terminal-setup.md:262`) that
  repeats restriction flags and assumes `pi`. In light the right resume command is
  `light --session <session-id>`, with the flags pi repeats. The host takes the command from
  pi's reporter and the client emits the report, because the token names the client's
  process. Rex needs a trust rule per flag combination.
- **`process.cwd()`** (`interactive-mode.js:213`): wrap `process.cwd` so that inside a
  session context it returns the session cwd; audit plugin uses in phase 1.
- **Clipboard (OSC 52), hyperlinks (OSC 8), images (kitty/iTerm), bell, notifications
  (OSC 9/777):** pure output bytes, pass through. Verify each with the user's terminal.

### 5.7 Session registry

- `Session { id, cwd, runtime, state: awake|napped|exited, mode?: InteractiveMode,
  terminal?: SocketTerminal, ui: SessionUI, client?: Connection, lastInputAt, focus,
  heldQuestions[], draft, title, programStatus }`.
- `id` = pi's session id (from the session file), so `light attach <id>` works for any
  session pi knows about, and `pi --resume` still works on the same file when the server is
  not holding it.
- Create: `SessionManager.create(cwd)` (new) or `.open(path)` / `.continueRecent(cwd)` /
  `.findById(cwd, id)`; build runtime (§3.1) with the same options `main.js` uses.
- **One writer per session file.** If a `pi` process (old-style) or another server already
  has the file open, refuse or open read-only. Decide the lock mechanism in phase 3 (check
  whether pi has one).
- Attach: at most one client per session in v1. A second attach either steals (old client
  gets `detached(stolen)`) or is refused; pick steal (matches tmux-like use).
- Detach (client closes or detaches): session stays awake until the nap policy fires.
- In-TUI session switching (`/resume`, `/new`, `/fork` inside pi) replaces the runtime's
  session; the registry must re-key the entry (new session id) and keep the client
  attached. Hook: the runtime's rebind path (§3.4) — keep pi's hook and chain ours.
- Crash isolation: errors attributed to a session close only that session (§5.3). A
  session that keeps throwing is marked failed and stopped.
- Event-loop health, the start queue and overflow to another server: see §5.9.

### 5.8 Protocol

Unix socket, frames: 4-byte big-endian length, 1-byte type, payload (raw bytes for
`input`/`output`, JSON for the rest). Versioned `hello` first.

Client → server:

| Frame | Payload |
|---|---|
| `hello` | protocol version, client version |
| `attach` | `{session: id \| "new" \| "continue", cwd, cols, rows, env, args}` (args = pi CLI flags to honour, e.g. model) |
| `input` | bytes |
| `resize` | `{cols, rows}` |
| `focus` | `in` / `out` |
| `detach` | — |
| `list` | — |
| `suspend_done` / `resume` | — |
| `edit_result` | `{ok, content}` |
| `kill` | `{session}` (end a session) |

Server → client:

| Frame | Payload |
|---|---|
| `hello` | protocol version, server version, pi version |
| `attached` | `{session, cwd, title, state}` |
| `output` | bytes |
| `title`, `progress`, `program_status` | structured copies of what the screen shows |
| `notify` | `{session, kind: question \| done \| error \| bell, text}` (for any session, so the switcher can badge) |
| `napped` / `woke` | `{session}` |
| `suspend` | — |
| `edit` | `{file, editor}` |
| `exited` | `{session, code}` |
| `sessions` | list: id, cwd, title, state, last activity, held question count, busy |
| `detached` | `{reason: stolen \| server_shutdown}` |
| `error` | `{message}` |

Mismatched protocol version → client prints both versions and exits non-zero.

### 5.9 Keeping one session's start from lagging the others

The server runs every session on one JavaScript thread. Starting a session blocks that
thread in synchronous chunks, and every other session's screen waits for each chunk.
Keystrokes are never lost: they queue in the socket and arrive late. The goal is to keep
each blocking chunk under ~50 ms, which typing does not notice; making startup faster is a
separate concern.

What pi already does: it loads each plugin with `await jiti.import(...)`
(`core/extensions/loader.js:507`) and awaits each plugin factory (`:540`), so other
sessions get the thread between plugins. The remaining synchronous chunks are:

- compiling and running one plugin's module graph;
- reading the session file. `core/session-manager.js` imports both `readSync` and
  `createReadStream`; check which one opening a session uses;
- the first full render of the transcript (about 3.2 MB of output for the 3.6 MB session);
- plugins' synchronous `session_start` work.

Three measures, all required:

1. **Measure it.** Run `perf_hooks.monitorEventLoopDelay({ resolution: 10 })` for the whole
   server life. Report p50, p99 and max per minute in the log and in
   `light server status`. During every session start and wake, record the longest
   blocking chunks and which step they belong to: plugin load per plugin, session file
   read, first render, `session_start`. Use `--cpu-prof` or
   `--trace-event-categories v8,node.async_hooks` when a chunk needs explaining. The
   phase-1 spike produces the first numbers; they decide whether to do the deferred items
   below.
2. **Start sessions one at a time.** All session creation and wakes go through one FIFO
   queue in the registry, so two starts never stack into a longer freeze. A queued
   client sees a one-line "starting…" (or "waking…") from its own client until attached.
   Creation, wake and in-TUI switch/new/fork all pass through the queue.
3. **Put a ceiling on lag by overflowing to another server.** Each server keeps a rolling
   window (default 60 s) of event-loop delay. When its p99 stays above
   `maxLoopDelayMs` (default 100 ms) for the whole window, or it holds `maxSessions`
   (default 100), it reports `accepting: false` in `hello` and `list`. The client then
   creates new sessions on the next shard (`default-2`, `default-3`, …), starting it on
   demand (§5.1). Existing sessions stay where they are, because sessions cannot move
   between processes. A server returns to `accepting: true` after a full window below the
   threshold. Each extra server costs about 400 MB of base memory.

Deferred until the measurements justify them:

- render only the newest screenful on first draw and the rest of the history afterwards,
  in small steps (needs a pi patch or upstream option; check `fullscreen` mode first);
- read large session files with the streaming reader;
- smaller servers (about 25 sessions each), at about 1.2 GB extra at 100 sessions.

Rejected: starting sessions in a worker thread or another process (a session cannot move
to the main thread afterwards), and local echo in the client (pi's editor decides what
each key does, so echoed text could be wrong).

---

## 6. Napping

### 6.1 The session-owned UI (`SessionUI`)

Wrap `AgentSession.prototype.bindExtensions` (or each instance's method) in pi-compat:

- **First bind per `AgentSession` instance:** call the real `bindExtensions` with
  `uiContext = sessionUI.context` and forwarding versions of `abortHandler`,
  `commandContextActions`, `shutdownHandler`, `onError` that call the *current* mode's
  originals. The real call emits `session_start` once, as in `pi`.
- **Later binds for the same `AgentSession` (every wake):** do **not** call the real
  method — it would emit `session_start` again and plugins would re-initialise (duplicate
  pollers, duplicate widgets). Only retarget `SessionUI` and the forwarders to the new mode.
  Check `init()` for any other side effect of rebinding that must still happen.
- **A new `AgentSession` from an in-TUI switch/new/fork:** real bind, so `session_start`
  fires with the right reason.

`SessionUI.context` is a plain object with function properties (§3.3, spread). Each method:

| Method(s) | Awake | Napped |
|---|---|---|
| `select`, `confirm`, `input`, `editor`, `custom` | forward to the mode | hold: store `{method, args, resolve, reject}`, send `notify(question)`; on wake, replay into the new mode and pipe its result to the original promise. Honour `opts.timeout` and `AbortSignal`s while held |
| `notify` | forward | keep the last N; send `notify` frame; replay the most recent on wake |
| `setWidget`, `setFooter`, `setHeader`, `setStatus`, `setTitle`, `setWorkingMessage`, `setWorkingVisible`, `setWorkingIndicator`, `setHiddenThinkingLabel`, `setToolsExpanded`, `setEditorComponent`, `addAutocompleteProvider` | record the latest value per key, then forward | record only |
| `onTerminalInput(handler)` | add to the set, register with the mode | add to the set; returns an unsubscribe that removes from the set and the current mode |
| `setEditorText`, `pasteToEditor`, `getEditorText` | forward | operate on the saved draft |
| `getToolsExpanded`, `getEditorComponent`, theme getters, `setTheme`, `getAllThemes`, `getTheme`, `theme` | forward | answer from recorded state / global theme |

Replay on wake calls component factories again with the new TUI, which is what pi does
when it rebuilds those parts. A plugin's `custom()` overlay still open at nap time is the
one case that cannot be replayed (the component lives in the old TUI); the nap policy
defers while any dialog or `custom()` is open (§6.3).

Shortcut contexts (`interactive-mode.js:1889`) and project-trust contexts (`:2210`) build
fresh UI objects from the mode. Patch `createExtensionUIContext` to return
`sessionUI.context` so nothing hands plugins a mode-bound object. Verify in phase 5 with
the retainer test that no stopped mode survives.

### 6.2 Nap and wake

Nap:
1. Policy says nap and nothing defers it.
2. Save the draft (`getEditorText()`, cursor position if reachable), tools-expanded state.
3. `SessionUI` switches to napped mode (records, holds).
4. `mode.stop()`; remove any global listeners it left; `runtime.setRebindSession(ours)`
   and `setBeforeSessionInvalidate(ours)` with no reference to the mode.
5. Drop the `SocketTerminal`; send `napped` to the client.
6. Test (phase 5, CI): a `FinalizationRegistry` on the mode fires after `gc()`.

The agent keeps running while napped: a streaming turn continues, tool calls run, session
events are persisted. Events only go to the screen when awake; on wake the transcript is
rendered from the session, so nothing is lost.

Wake:
1. Triggered by a key, a click, or focus-in (only if it napped while unfocused) from the
   attached client, or by `attach`.
2. Build `SocketTerminal` + `new InteractiveMode(runtime, {terminal, tuiMode, ...})`,
   `init()` in the session context; the bind wrapper retargets instead of re-emitting
   `session_start`.
3. Replay `SessionUI` state, restore draft and tools-expanded state, show held questions
   (oldest first).
4. Send `woke`. The wake keystroke is **not** forwarded (as in opencode-nap), so a stray key
   can't type into the editor or answer a held question.
5. Target: wake < 1 s for p90 transcripts (2.7 MB), < 3 s for p99 (8.9 MB). Measure in
   phase 1. If slow, show a "waking…" line immediately and consider pre-waking when a
   question arrives.

What survives a nap: transcript, draft text, model/thinking level, plugin widgets/footer/
header/status (replayed), held questions. Lost: scroll position, in-progress selections,
expanded/collapsed state of individual messages, images pasted into the draft (verify; save
them if the editor exposes them).

### 6.3 Nap policy

- Options in `~/.pi/server/config.json` (`nap` section), defaults from opencode-nap:
  `enabled` true, `idleMinutes` 15, `napOnBlur` false, `blurIdleMinutes` unset,
  `carryDraft` true, `detachedMinutes` (nap this long after the last client detaches;
  default 1). Invalid config → napping off, logged.
- Activity = input frames the client classifies as key/paste/mouse. Focus reports and
  terminal replies do not count. The client tags input frames with `activity: bool`.
- Defer (re-check in 5 s) while: a dialog or `custom()` is open, the external editor is
  open, a suspend is in progress, the draft cannot be read, or wake/nap is in progress.
- The agent being busy (streaming) does **not** block napping; it only matters that nobody
  is looking.

### 6.4 Questions while napped

- Held in `SessionUI`; client gets `notify(question)` for any session (bell if the session
  is attached; badge in the switcher otherwise).
- No automatic wake: nobody is looking, so building a screen only costs memory.
- Exception: if wake is slow (phase 1), pre-wake on question.
- A question's own `timeout` keeps running while held, the same as a user away from the
  desk. Plugins that pass an `AbortSignal` can cancel a held question; remove it from the
  queue and the badge.
- Never unbind while napped (§2.7).

---

## 7. Rust client (`client/`, binary `light`)

- Crates: `tokio`, `crossterm` (raw mode, terminal size, `SIGWINCH` via
  `tokio::signal::unix`), `vt100` (screen grid), `serde`/`serde_json`, `clap`, `anyhow`.
  Target ~500–1000 lines.
- **Startup:** read env, connect or auto-start server (§5.1), `hello`, `attach`.
  Enter raw mode; enable focus reporting (`CSI ?1004h`); do not enable anything else
  itself — pi's output enables bracketed paste, kitty keyboard, mouse, alt screen as needed.
- **Pass-through:** stdin bytes → `input` frames (tagged with activity); `output` frames →
  stdout and into the `vt100::Parser` (sized to the window; resize it on `SIGWINCH`).
- **Exit/restore:** on `exited`, server loss, or panic, restore the terminal: leave alt
  screen, show cursor, disable bracketed paste, pop kitty flags (`CSI <u`), disable focus
  and mouse reporting, reset modifyOtherKeys, leave raw mode. Install a panic hook that
  does this. Print the resume hint `light attach <id>`.
- **Server lost:** show a one-line message and reconnect (restarting the server if needed,
  then re-attaching the same session id); sessions persist to JSONL, so a server crash
  loses only in-flight turns.
- **Detach key:** a prefix chord not used by pi (configurable; default `Ctrl+\` then `d`,
  check against pi keybindings in `~/.pi/agent/keybindings.json` and pi defaults first).
- **Switcher:** prefix then `s`: client-drawn overlay listing sessions (`sessions` frame):
  title, cwd, state (awake/napped/busy), held-question badge; Enter attaches. Drawn by the
  client over the current screen, then the server repaints on attach.
- **Napped screen:** on `napped`, redraw the current `vt100` grid with colours dimmed
  toward the background and one status line "napping — press any key". Main-screen
  (regular) mode: dim only the visible viewport; scrollback is untouched. On resize while
  napped, redraw a simple card (title, cwd, held questions). Any key/click → send `input`
  (server wakes, drops it); focus-in → wake only if the nap happened while unfocused.
- **Session switching in one window and scrollback:** in `regular` TUI mode pi writes the
  transcript into the terminal's normal screen and scrollback, so switching sessions in
  one window would mix transcripts. On switch, clear screen and scrollback (`CSI 2J`,
  `CSI 3J`, home) and let the server repaint fully (`requestRender(true)`). A full repaint
  of a 3.6 MB transcript sends ~3.2 MB, so measure attach latency. `fullscreen` mode
  avoids this.
- **Suspend:** on `suspend`, restore the terminal and `raise(SIGTSTP)`; on continue,
  re-enter raw mode and send `resume`.
- **Editor:** on `edit`, restore the terminal, run the editor, re-enter raw mode, send
  `edit_result`.
- **Commands:** `light` (new session in cwd), `light -c` (continue most recent in cwd),
  `light attach <id>`, `light ls`, `light kill <id>`, `light server start|stop|status`,
  pass-through of pi flags that make sense per session (model, thinking).

---

## 8. Failure cases checklist

Every item needs a test or a manual check before the phase that owns it is done.

| # | Failure | Phase | Expected behaviour |
|---|---|---|---|
| F1 | `process.exit` from a session | 2 | Only that session ends; others unaffected |
| F2 | `process.exit` with no session context | 2 | Logged, ignored |
| F3 | Uncaught exception / rejection in a plugin | 2 | Attributed session notified; server alive |
| F4 | Signal handlers accumulate (`MaxListenersExceededWarning`) | 2 | No warning with 100 sessions |
| F5 | SIGINT/SIGTERM/SIGHUP to server | 2 | Graceful shutdown of all sessions, files flushed |
| F6 | Ctrl+Z in a session | 3/4 | Only that client suspends; server keeps running |
| F7 | External editor (Ctrl+G, `ctx.ui.editor`) | 3/4 | Opens in the client terminal |
| F8 | Plugin writes to `process.stdout` | 2 | Shown in its own session (or log), never in another |
| F9 | Plugin reads `process.cwd()` | 1/2 | Gets its session cwd |
| F10 | Plugin expects to be alone (daemon, port, lock file, bot) | 1 | Listed; fixed by config, shared instance, or excluded |
| F11 | Theme change in one session | — | Changes all (accepted) |
| F12 | Capabilities differ between clients | 3 | Warning or separate shard |
| F13 | pi update changes an internal | 2 | Guard fails, named in error; napping off or refuse to start |
| F14 | `bindExtensions` on wake re-emits `session_start` | 5 | Never: wrapper retargets |
| F15 | Napped mode still retained | 5 | `FinalizationRegistry` test passes with the full plugin set |
| F16 | Question asked while napped | 5 | Held, badge + bell, shown on wake; `hasUI` stays true |
| F17 | Question times out while napped | 5 | Plugin gets its timeout result; badge cleared |
| F18 | Nap during an open dialog / `custom()` / editor | 5 | Deferred |
| F19 | Wake keystroke | 5 | Not forwarded |
| F20 | Wake slow on large transcript | 1/5 | "waking…" shown; measured; pre-wake option |
| F21 | Agent streaming while napped | 5 | Turn continues; output visible after wake |
| F22 | Client killed (window closed) | 3 | Session detached, keeps running, naps later |
| F23 | Server killed / crashes | 3/4 | Clients restore terminal, reconnect, sessions reopen from JSONL |
| F24 | Two clients attach to one session | 3 | Second steals; first told |
| F25 | Same session file opened by `pi` and the server | 3 | Refused or read-only |
| F26 | In-TUI `/resume`, `/new`, `/fork` | 3 | Registry re-keys; client stays attached |
| F27 | Switching sessions in one window (regular mode) | 4 | No mixed scrollback |
| F28 | Event loop overloaded by many streaming sessions | 3/6 | Measured (§5.9); new sessions overflow to another server when p99 delay stays above the limit |
| F37 | Starting or waking a session freezes typing in other sessions | 1/3/6 | Starts queued one at a time; longest chunks measured; keystrokes delayed, never lost (§5.9) |
| F29 | Out of memory / native crash | 6 | Bounded by sharding; sessions reopen |
| F30 | Terminal replies (kitty, DA, OSC) | 2 | Reach the right session's `SocketTerminal`; never counted as activity |
| F31 | Resize while napped / detached | 4/5 | Napped card redrawn; size applied on wake |
| F32 | Resume hint / OSC 7577 | 4 | OSC 7577 points to `light --session <id>` |
| F33 | Plugin loaded lazily by pi-lazy in one session | 1 | Only affects that session |
| F34 | Claude bridge turn running in several sessions | 6 | Works; memory = turns × ~300 MB; optional cap |
| F35 | Images (pi-image-view), hyperlinks, clipboard, notifications | 4 | Same as in `pi` in the user's terminal |
| F36 | Server cwd vs session cwd for relative paths in tools | 1 | Tools use session cwd (pi passes it explicitly; verify plugins) |

---

## 9. Phases

Each phase ends with something runnable, is validated, and is committed separately.

### Phase 1 — Spike: the user's plugins in one process

- `server/spike/spike.mjs`: one Node process, 3 `InteractiveMode`s over Unix sockets, the
  **full** plugin set exactly as `pi` loads it (including pi-lazy and its deferred
  plugins, and the ones excluded from the earlier memory test: premind, herdr-*, orca-*,
  agent-progress, bili-claude-route, billion-context).
- Attach with `socat -,raw,echo=0 UNIX-CONNECT:...` (resize won't work) or a 50-line
  throwaway Rust client.
- Record, per plugin: writes to real stdout/stderr (F8); `process.cwd()` use (F9);
  single-instance assumptions (F10); leaks between sessions; exceptions; lazy-load
  behaviour (F33).
- Verify the bind-wrapper idea: call `bindExtensions` twice on one session and confirm
  `session_start` fires twice (F14 motivation) and what else `init()` does.
- Measure wake: `init()` time for transcripts at p50/p90/p99/max (0.4/2.7/8.9/47 MB).
- Measure attach repaint bytes and time in regular and fullscreen modes.
- Measure lag (§5.9): with two sessions open and one typing at a steady rate, start a third
  and wake a fourth. Record event-loop delay p99/max and the longest blocking chunks per
  step (plugin load per plugin, session file read, first render, `session_start`).
- **Done when:** `docs/plans/pi-server-spike.md` lists every blocking issue with a planned
  fix, the wake/attach numbers, and a go/no-go.

### Phase 2 — pi-compat

- `guards`: pi version range, presence/shape of every internal used (§3.3–3.5).
- `context`: `AsyncLocalStorage`, `process.exit` override, handler stripping or per-session
  `process.on` capture, stdout/stderr routing, `process.cwd` override.
- `SocketTerminal` (§5.4) with the byte-sequence test against `ProcessTerminal`.
- Tests for F1–F5, F8, F9, F13, F30 against the installed pi.
- **Done when:** tests pass; two sessions in one process survive each other's exit,
  crash and signal paths.

### Phase 3 — Server v1

- Registry (§5.7), protocol (§5.8), auto-start and locking (§5.1), suspend and editor
  hooks (§5.6), capability env (§5.5), event-loop monitoring, logs.
- Detached sessions stay awake (no napping yet).
- Event-loop delay monitoring and the one-at-a-time start queue (§5.9, measures 1 and 2).
- Tests for F6, F7 (server side), F12, F22–F26, F28 and F37 (measurement).
- **Done when:** a scripted client can create, attach, type, detach, list, reattach and
  kill sessions.

### Phase 4 — Rust client v1

- Everything in §7 except the napped screen.
- Tests: protocol round-trip; terminal restore after panic, after server kill, after
  `exited`; manual parity check against `pi` with the user's plugins, in Ghostty and
  inside tmux (F27, F31, F32, F35).
- **Done when:** the user can use `light` for a normal day instead of `pi`.

### Phase 5 — Napping

- `SessionUI` and bind wrapper (§6.1), nap/wake (§6.2), policy (§6.3), held questions
  (§6.4), client napped screen and badges.
- Tests for F14–F21, F31; the retainer test with the full plugin set.
- **Done when:** a napped session costs about its `AgentSession` size, plugin UI returns on
  wake, held questions work, and wake meets the targets in §6.2.

### Phase 6 — Shards and measurement

- Multiple servers, ~100 sessions each; the client picks the shard (least loaded, or by
  terminal type per §5.5), and overflows new sessions to the next shard when a server
  reports `accepting: false` (§5.9, measure 3).
- Re-measure 1/5/10/50/100 sessions (RSS and `footprint`) and update the estimates doc.
- Optional: one browse MCP shared per server; a cap on concurrent claude-bridge turns
  (F34).

### Phase 7 (optional) — Render throttling

- Per-instance render interval/pause in pi-tui (patch or upstream), driven by focus and
  attach state (§4.7).

---

## 10. Risks

- **Shared process blast radius.** A native crash or OOM takes down every session on that
  server. Mitigations: sharding, session files on disk, clients reconnect.
- **One JS thread per server.** Many streaming sessions, or a session starting, could
  make typing lag. Mitigations in §5.9: measurement, a start queue, overflow to another
  server.
- **Dependence on pi internals.** Guards, tests pinned to the pi version, upstream PRs.
  Expect each pi upgrade to need a check run.
- **Plugins not built for many copies.** Phase 1 finds them; some may need a
  server-level shared instance or a config change.
- **Global capabilities and theme.** Acceptable for one user on one terminal type; a real
  fix needs pi-tui changes.

## 11. Open questions

- How does `pi` lock session files today, if at all (F25)?
- Does `init()` do anything on rebind that must also happen on wake besides
  `bindExtensions`?
- Can `ProcessTerminal` be reused with substitute streams, or must it be copied?
- Which detach/switcher prefix key is free in the user's pi keybindings?
- Should `light` and `pi` coexist on the same sessions (attach a `pi`-created session file
  after `pi` exits)? Assumed yes.
- Is one shared browse MCP per server safe (does it keep per-session browser state)?

## 12. Working-environment notes for the implementing agent

- The user's pi-permission-system blocks shell commands that touch paths outside the repo
  (e.g. `/tmp`, `~/.cache`, `cd` into `~/.bun`) and indirection wrappers like
  `env VAR=x cmd` or `timeout`, with a 5 s auto-deny. Keep scratch files inside the repo,
  use inline `VAR=x cmd`, use the grep/read tools for absolute paths, and use the
  background-task tool with a timeout instead of `timeout`.
- Live `pi` processes rewrite their process title to `pi`; when measuring a child you
  started, use `$!` for its pid.
- Rust docs are local: `~/.rustup/toolchains/*/share/doc/rust/html` (toolchains 1.84.0,
  1.92.0, stable).
- pi docs: `pi-coding-agent/docs/` (≈40 files: `how-pi-works.md`, `rpc*.md`,
  `terminal-setup.md`, extension docs). The full extension API is
  `dist/core/extensions/types.d.ts`.
