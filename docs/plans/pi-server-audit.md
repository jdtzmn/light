# Audit: pi 1.7.0 docs vs `pi-server.md`

Four reviewers read all 41 files in `pi-coding-agent/docs/` (≈550 KB) against
[`pi-server.md`](pi-server.md) and confirmed claims in pi 1.7.0's compiled source. Paths are
relative to `~/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/` unless
they start with `pi-tui/` or `pi-ai/`. IDs below (B1…, M8…, m-…) are referenced by the plan.

## Blockers

- **B1 — Prompts are sent by `run()`, not `init()`.** Editor submit only queues when no input
  callback waits (`modes/interactive/interactive-mode.js:2893-2897`,
  `this.pendingUserInputs.push(text)`); the `while(true){ await getUserInput(); await session.prompt() }`
  loop lives in `run()` (`:930-1013`, `:1004`, `:3627`). `run()` also sends
  `initialMessage(s)`, shows startup diagnostics, migrated-provider and model-fallback
  warnings, `takeUnnotifiedCrash`, and starts `refreshModelCatalogs`,
  `checkForNewPiVersion`, `checkForPackageUpdates` (npm), `checkTmuxKeyboardSetup` (reads
  server `TMUX`). `init()` (`:758-893`) prints `modelScopeNotice` via `console.log` in
  regular mode, shows the changelog, runs `ensureTool("fd"/"rg")`. Wake via `init()` only →
  typed prompts are never sent; `run()` per wake → repeated notices and network checks ×N.
- **B2 — Prompts before the TUI exists use the server's stdio.** First-runtime trust:
  `main.js:663-697` → `createProjectTrustContext({hasUI: isInitialRuntime && trustPromptMode === "interactive"})`
  → `cli/project-trust.js:16-36` → `cli/startup-ui.js:65` `new TuiMainScreen(new ProcessTerminal(), …)`.
  Missing session cwd: `main.js:611-631` (`showStartupSelector`). Resume picker `-r`:
  `main.js:370` (`selectSession`, `cli/session-picker.js`). Cross-project `--session` fork:
  `main.js:258-268, 356` (`promptConfirm`, readline on `process.stdin`). Also first-time
  setup and `showDeprecationWarnings`. Headless → hang; `hasUI:false` → project `.pi`
  resources silently skipped (security.md:77-79).
- **B3 — No session-file lock; one server can open a file twice.** `proper-lockfile` only in
  `core/auth-storage.js:7`, `core/settings-manager.js:4`, `core/trust-manager.js:4`, models
  store. Session writes are `appendFileSync` (`core/session-manager.js:826`), no fd held. A
  `/resume`, `/import`, `light -c`, `attach`, `ctx.switchSession` can open a session already
  live in the server → two writers fork the JSONL. `/resume` Ctrl+D trashes files, possibly
  a live session's.
- **B4 — Sessions inherit the server's environment.** `utils/shell.js:177-188`
  `getShellEnv()` = `{...process.env, PATH}`; used by `core/tools/bash.js:79,161` (bash tool,
  `!cmd`). MCP stdio `env` interpolation (`mcp.md:81`), provider keys from env
  (`providers.md:22`, `models.md:238`), `$ENV`/`!command` keys, `pi.exec` (no `env` option,
  `extensions.md:1906`), `AWS_PROFILE`, `SSH_AUTH_SOCK`, direnv/nix/venv `PATH`. Server env =
  whichever client auto-started it; plan §5.5 v1 even copies the first client's env into the
  global `process.env`.
- **B5 — Sessions in the same cwd share plugin module instances.** `core/extensions/loader.js:91-105`:
  one process-wide `extensionCache`, cleared only when the cwd changes
  (`if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) clearExtensionCache()`);
  cached factory reused (`:484-513`); `core/resource-loader.js:373-376` clears only if
  `this.loaded`. Isolation of module-level plugin state depends on session creation order.
  Contradicts plan H16. The ~4 MB/session measurement used one cwd for all sessions.
- **B6 — Plugin `spawnSync` / `stdio: "inherit"` freezes the server.** E.g. the
  `interactive-shell.ts` example (`extensions.md:3354`; `examples/extensions/interactive-shell.ts:157-172`):
  `tui.stop()`, `process.stdout.write("\x1b[2J")`, `spawnSync(shell, ["-c", cmd], {stdio:"inherit"})`.
  Blocks the shared event loop; child gets the server's log and no TTY.
- **B7 — Terminal setup happens once per session, not per client.** `ProcessTerminal.start()`
  enables modes and sends kitty/DA/program-status/colour queries once
  (`terminal-setup.md:231-260`: `\e[<16u\e[=0;1u\e[>4;0m\e[?2004;1000;1002;1003;1004;1006l\e[?7;25h`,
  `?1049`). Reattach, steal, or switching sessions in one window never re-sends setup;
  queries sent while detached are never answered; late replies for A land in B's editor
  (tmux 3.6 `c0c/0c0c` class, `tmux.md:61`); OSC 10/11/4 colours cached for the wrong terminal.

## Must handle

Session setup
- **M8** SDK path does not load built-in `codemode`, `tool_search`, `mcp` extensions
  (`sdk.md:116`); `main.js:500` uses `[...builtInExtensions, …]` plus
  `disabledBuiltinExtensions: parsed.noMcp ? ["mcp"]`.
- **M9** CLI surface: only model/thinking forwarded. Needed: plugin flags
  (`extensionFlagValues: parsed.unknownFlags`, `main.js:678`), `-e`, `--tools/-xt/-nt/-nbt`,
  `--no-mcp`, `--no-extensions`, `--skill`, `--prompt-template`, `--theme/--use-theme`,
  `-nc`, `--system-prompt/--append-system-prompt`, `--models`, `--provider`, `--api-key`,
  `--tui-mode`, `--verbose`, `-n`, `--session-id`, `--fork`, `--no-session`,
  `--session-dir`, `-a/-na`; relative paths resolve against client cwd (`cli.md:221`);
  flags must persist per session or a restart reopens a `-t read` session with full tools;
  positional message, `@file`, piped stdin (`main.js:57`, `:816-825`); `-p`, `--mode json|rpc`,
  `--export`, `--list-models`, `-h`, `-v`, subcommands `install/remove/update/config/auth/mcp`.
  `--agent-dir`, `--offline` are process-wide (`main.js:486`: modules cache `getAgentDir()`).
- **M10** `sessionDir` / agent dir never resolved: `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`,
  `sessionDir` setting (`settings.md:69`, relative to cwd; `main.js:609`).
- **M11** More runtime replacement paths: `/clone`, `/import` (can change cwd), missing-cwd
  "fork", plugin `commandContextActions` `newSession/fork/switchSession/navigateTree`.
  Server subscriptions belong to the old `AgentSession` (`sdk.md:60`); "done" should come
  from `agent_settled` (`json.md:48`), not `agent_end`.
- **M12** Trust decisions are per process (`extensions.md:444`, `main.js:648`
  `projectTrustByCwd = new Map()`), so a temporary "trust" would apply to all server sessions.

Napping and `SessionUI`
- **M13** `mode.stop()` defaults to `fullscreenExitOutput` = `"transcript"` (`settings.md:101`,
  `interactive-mode.js:6153`, `stopInteractiveTui` `:697-704` renders the transcript in
  regular mode): every nap would dump the transcript.
- **M14** `SessionUI` never reset: pi calls `resetExtensionUI()` before session invalidate
  (`interactive-mode.js:447`) and on reload (`:5573`); `AgentSession.reload()`
  (`core/agent-session.js:3104-3141`) rebuilds the runner and emits `session_start{reload}`
  without `bindExtensions`. Stale factories would replay after `/reload`, `/new`, `/resume`, `/fork`.
- **M15** Autocomplete providers stack (`interactive-mode.js:2256`
  `this.autocompleteProviderWrappers.push(factory)`, applied in order `:629`); `onTerminalInput`
  order matters too. "Latest value per key" is wrong.
- **M16** Factories receive the mode's `tui` (`tui-renderer.js:36-66`
  `createInteractiveTuiReference(getTui)`); plugins keep it → stopped mode retained.
- **M17** While napped there is no mode for `ctx.shutdown()` (deferred until idle,
  `shutdownRequested` `interactive-mode.js:1680`, `checkShutdownRequested` `:3765`),
  `abortHandler` (`restoreQueuedMessagesToEditor`), `commandContextActions`,
  `onError` (`showExtensionError`). Also the documented `/reload-runtime` hand-off via
  `pi.sendUserMessage` from `agent_settled` (`extensions.md:1555-1563`).
- **M18** Program status (OSC 7501: working/blocked/done/error/idle, `terminal-setup.md:247-258`,
  `blockedKind`) comes from the mode, so it stops while napped/detached; held questions never
  report `blocked`. Plugin OSC 9/99/777 and BEL written to `process.stdout` (e.g. `notify.ts`)
  are lost in the null sink. Replaying a held dialog restarts its full `timeout`.

Process-wide state
- **M19** Every mode construction/reload re-applies globals: `setCapabilityOverrides`
  (`interactive-mode.js:439`, `:1707`), `setKeybindings` (`:478`), `setRegisteredThemes`
  (`:498`, `:1689`, `:5612`), `configureHttpDispatcher` (`:1709`, `:4336`;
  `core/http-dispatcher.js:85` `undici.setGlobalDispatcher`). `AgentSession.reload()` calls
  `resetApiProviders()` from `@earendil-works/pi-ai/compat` (`core/agent-session.js:19`, `:3121`)
  — if pi-ai's API-provider registry is module-global, a reload in one session wipes other
  sessions' plugin-registered APIs (unverified).
- **M20** Terminal colours (OSC 10/11/4, mode 2031 light/dark) stored module-globally
  (`theme/theme.js:66` `setTerminalColors`, `theme/theme-controller.js:12-21,148,175-183`);
  hot reload calls a single `onThemeChangeCallback` (`theme.js:620-650`); not re-queried on
  attach; `COLORFGBG` from server env; client restore lacks `?2031l`.
- **M21** Codemode: max 2 workers per process across all sessions
  (`extensions/codemode/execute.js:24-26`, `PI_CODEMODE_MAX_WORKERS`, 60 s wait then fail;
  256 MB per worker VM, `codemode.md:237-239`).
- **M22** `auth.json` sync lock busy-waits (`core/auth-storage.js:45-61`, 10×20 ms) while
  async holders keep it across `await` (`:124`, `:386`); in one thread → ~200 ms freeze then
  `ELOCKED`. MCP OAuth treats `ELOCKED` as another process (`extensions/mcp/oauth.js:73-104`).
- **M23** `pi update` / `pi install` under a running server: old code in memory, plugins and
  lazy chunks load new files (`moduleCache:false`); package checks run on every session
  creation (`main.js:653-656`); `!command` keys cached for process lifetime.
- **M24** Security model: every project's (trusted) project-local extensions now share one
  process with every other project's transcripts and credentials (`security.md:90`,
  containerization.md).

Terminal and client
- **M25** Clipboard is not pass-through: `utils/clipboard.js:87-140` writes the server
  machine's native clipboard first; OSC 52 written with `process.stdout.write` (`:21-22`) and
  only if `isRemoteSession(process.env)` (`SSH_CONNECTION|SSH_CLIENT|MOSH_CONNECTION|PI_CLIPBOARD_OSC52`,
  `:14-16`); paste/image paste read the server clipboard (`interactive-mode.js:2680-2687`,
  `utils/clipboard-image.js`, `clipboard.js:58-79`); also fullscreen copy-on-select
  (`tui-renderer.js:25`), login device code (`components/login-dialog.js:153`).
- **M26** OSC 7577: `main.js:494-497` `takeProgramResumeToken()` reads and deletes
  `OSC7577_TOKEN` — an auto-started server inherits the first client's token. Must re-report
  on in-TUI `/new`/`/resume`/`/fork`, remove on quit (not on detach/terminal close), strip from
  editor/child envs (`terminal-setup.md:262-288`).
- **M27** Client terminal restore incomplete: must use pi's reset
  `\e[<16u\e[=0;1u\e[>4;0m\e[?2004;1000;1002;1003;1004;1006l\e[?7;25h` (+`?1049l`, `?2031l`).
- **M28** Missing forwarded env: `PI_TUI_ESC_TIMEOUT` (default 10 ms locally, 100 over SSH;
  `resolveEscapeTimeoutMs(env=process.env)` in `ProcessTerminal`) — socket splitting of
  ESC+key would read Alt+key as Escape (aborts run); `PI_HARDWARE_CURSOR`, `PI_CLEAR_ON_SHRINK`,
  `PI_CLIPBOARD_OSC52`, `COLORFGBG`, `PI_TUI_WRITE_LOG`.
- **M29** DEC 1004 focus: client enables it, pi disables it on stop (`?1004l`) and does not
  expect `CSI I/O` in regular mode.
- **M30** Prefix key under kitty/modifyOtherKeys arrives as `CSI 92;5u` / `CSI 27;5;92~`;
  plugin shortcuts (`pi.registerShortcut`) and `onTerminalInput {consume:true}` may claim it.
- **M31** No output backpressure (`rpc.md:56`): suspended/slow/Ctrl+S'd client grows
  buffers without bound in the shared process.
- **M32** Launch context: an auto-started server from an SSH shell or non-GUI bootstrap
  breaks `open` (`utils/open-browser.js:9-24`; `/login`, MCP sign-in, link clicks),
  pasteboard and Keychain for every later session.
- **M33** Closing a window only detaches, so `session_shutdown{quit}` handlers
  (auto-commit-on-exit, cleanup, daemon unregistration) never run; `kill` semantics undefined.
- **M34** Shutdown: one hung plugin shutdown handler blocks server shutdown; no per-session
  timeout; second signal should exit at once (`rpc.md:95`).

## Minor / accept

- m-a `--no-session` sessions can't be reopened after a server restart.
- m-b `/bug` reports server env; pi's crash recorder (`uncaughtException`) removed with H2.
- m-c MCP connections per session; burst when a restarted server reopens sessions; only
  browse counted in memory model.
- m-d `externalEditor` setting (`settings.md:36`, per project) vs client `$EDITOR`.
- m-e `/settings` changes don't reach other live sessions until `/reload` (same as today).
- m-f Idle cache warming continues while napped (API spend, same as today).
- m-g Changelog shown once per server, not per launch.
- m-h Apple Terminal native Shift+Enter fallback keyed to `TERM_PROGRAM` (`isAppleTerminalSession`).
- m-i SDK doesn't set `AI_AGENT=pi` / `PI_CODING_AGENT=true` (`environment-variables.md:12-18`, `cli/setup.js:5-6`).
- m-j `/reload` keybindings apply server-wide.
- m-k `/debug` overwrites a single `pi-debug.log`.
- m-l Kitty images may not be cleared on session switch (`\e_Ga=d\e\\`).
- m-m Plugins creating a second renderer (`tui.md:18`) grab the server's stdio.

## Unverified

- Whether pi-ai's API-provider registry is module-global (M19).
- Whether concurrent OAuth logins collide on callback ports (`--oauth-callback-port`).
- pi-tui source directly (permission system blocked reads of `pi-tui/dist` and `pi-ai/dist`
  for the reviewers; checked through `pi-coding-agent/dist/bundle/chunks/`).
