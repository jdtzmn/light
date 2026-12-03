# Shared-isolate compatibility: the user's Pi extensions, many sessions in one V8 isolate

Date: 2026-12-01. Pi 1.7.0 (`host/node_modules/@earendil-works/pi-coding-agent`), Node 24.16.0.
Harness and raw results: `experiments/shared-isolate/` (`results/*.json`, `results/memory-runs.txt`).

## Verdict

**Not viable as-is. Viable after a host shim layer, two Pi core fixes and patches to four extensions.**

- **Screens stayed separate.** Each session's messages, widgets, status, footer, notifications and dialogs stayed on its own screen.
  - This held in 41 runs × 40 checks, with every extension alone, the user's real configuration, and all extensions loaded eagerly.
  - The only failed screen check was a wrong terminal title from a local extension that reads `process.cwd()`.
  - There were no unhandled rejections or uncaught exceptions in any run.
- **What does break is behind the screen:**
  - module-level extension state shared between sessions (context-mode loses its injected context in every session when one session quits);
  - process-global state such as `process.cwd`, `process.env`, signal and exit handlers, and the theme callback;
  - closed sessions kept alive by five extensions plus one Pi core global.
- **Memory win is large.** 10 sessions with the user's full setup cost 266–281 MiB `phys_footprint` in one process when they share a cwd, and 322–331 MiB with 10 different cwds. One session alone costs about 250 MiB, so ten separate processes would be about 2.5 GiB. An extra session costs about 2–3 MiB in the same cwd and about 9 MiB in a new cwd.
- **Pi's extension cache makes sharing non-deterministic.** Whether two sessions share an extension's module instance depends on file type, cwd order and timing (see H-A below). A host must decide this explicitly; it must not inherit it.

## Method

- **Harness.** Each run spawns one child, `node --expose-gc run.mjs`, with a sandboxed HOME and `PI_CODING_AGENT_DIR` under `/tmp/shared-isolate-runs/<run>`.
  - Package trees are APFS clones of `~/.pi/agent/{npm,git,extensions,skills}`, made in `/tmp/shared-isolate-ext`.
  - Only non-secret configs were copied: `lazy.json`, `zentui.json`, `reflect.json`, `keybindings.json`, `claude-bridge.json`, `hermes-memory-config.json`, `AGENTS.md`, and the permission-system `config.json`.
  - `auth.json`, `mcp.json`, `mcp-cache.json`, `models-store.json`, `telegram.json` and `.env` were never read or copied.
  - Settings are the user's `settings.json`, with `defaultProvider: light-fixture` and `defaultModel: synthetic-v1`.
- **Sessions.** `session.mjs` follows `main.js:662-868`: `SettingsManager.create`, `createAgentSessionServices`, `createAgentSessionFromServices`, `createAgentSessionRuntime`, `initTheme`, then `new InteractiveMode(runtime, { terminal })` and `mode.run()`.
  - Every session runs inside `AsyncLocalStorage.run({ session, cwd })`.
  - `FakeTerminal` (`terminal.mjs`) is `@xterm/headless` 6.0.0 plus pi-tui's `StdinBuffer`.
- **Extensions under test.** Builtins, plus the fixture provider and a probe extension added through `additionalExtensionPaths`.
  - `fixture-provider.mjs` is a copy of `tests/fixtures/provider.mjs` with two tolerance changes. Extensions in the user's set append an empty `role:'system'` message after tool results, and context-mode appends its own user message after the prompt. The fixture now records how many injected user messages each request carried.
  - `probe-extension.mjs` writes status, widget and notification markers, and counts module evaluations versus factory calls. `probe-count.ts` is its TypeScript twin.
- **Instrumentation.** `instrument.mjs` is imported first. It patches `process.exit`, `kill` (blocking pid 0 and self signals), `chdir`, `cwd` (an accessor, because graceful-fs replaces it), `process.env` writes and deletes, `process.on`, `once`, `prepend*` by event, stdio listeners and writes, `fs.writeSync` on fds 1 and 2, all `child_process` variants (recording `stdio:'inherit'` and whether env and cwd were passed), and timers.
  - Each call is attributed to the session in the ALS store, and to the first extension file on the stack.
- **Cross-talk scenario** (`run.mjs crosstalk`): sessions A and B in cwd-a, C in cwd-b, opened concurrently.
  1. Probe marks.
  2. Concurrent turns: park in A, a 256 KB "long" turn in B, fast in C.
  3. A dialog tool in A, checking that the question never reaches B or C.
  4. Interleaved turns.
  5. `/new` in A.
  6. `/quit` in A while B is parked mid-turn, then more turns in B and C.
  - The screen and transcript checks run after steps 4, 5 and 6.
- **Retention.** After A quits, the harness clears only `setRebindSession`, `setBeforeSessionInvalidate` and the `bindExtensions` fields (`agent-session.js:2765-2789`). It then watches both of A's AgentSessions, the runtime, the mode and the terminal with `FinalizationRegistry`, using a helper frame rather than top-level locals, and runs `gc` several times.
  - A second pass also re-points Pi's single theme callback (H-B) to session B.
  - Heap snapshots plus `retainers.mjs`, which finds the shortest strong path, name the retainer.
- **Variants.** `none` (builtins only); `all` (the user's configuration exactly: 23 eager extensions, with pi-lazy managing 16 packages); `eager` (pi-lazy removed, every package loaded directly); and each package or local extension alone.
- **Memory** (`run.mjs memory`): N sessions opened one by one, each running one fast turn. Then 5 s settle, gc, and `/usr/bin/footprint` plus `ps` RSS from outside. Then `nap()` (copied from `host/controller.mjs`: `ui.stop`, clear widgets, `chatContainer.clear()`, forget `childLines`, `resetRenderState`), gc, and measure again. Two passes.

Reproduce: `cd experiments/shared-isolate && node matrix.mjs crosstalk each all eager none --heap && node matrix.mjs memory same 1 5 10 && node matrix.mjs memory distinct 5 10 && node matrix.mjs memory same 1 5 10 --none`. Then run `node table.mjs`, `node summarize.mjs results/<run>.json` and `node retainers.mjs <snapshot>`.

## Classification

"Lazy" means pi-lazy loads the package (`extensions: []` in settings.json). Alone-runs load it directly. All 38 alone-runs plus `none`, `all` and `eager` passed every step, with 0 failures, unless stated otherwise.

| Extension | Load | Class | Why (evidence) |
|---|---|---|---|
| pi-web-access | lazy | shared-safe | No process-global calls at runtime. Search and fetch are network paths and were not exercised (offline). |
| @tintinweb/pi-subagents | lazy | shared-safe with shim: per-session `process.cwd` | Reads project agents and settings, and runs `git worktree prune`, from `process.cwd()` (`src/index.ts:393,397`, `src/settings.ts:564`, `src/agent-manager.ts:1571`). A session in another cwd would get the wrong project's agents. Spawning subagents needs a real model and was not exercised. |
| rpiv-ask-user-question | lazy | shared-safe | Nothing global at runtime. Static stdout-write and `stdio:'inherit'` paths were not reached. |
| pi-lens | lazy | needs its own process (or an upstream fix) | Replaces the global `console` methods (`dist/index.js:8540-8566`). Its module-level `activeCtx` (`:59811`) is never cleared. Retains the closed session through `console.warn → replacement → activeCtx → getModel → AgentSession`. In one module instance a second concurrent session is classified "concurrent-secondary" and skips its full `session_start` (`:59863-59886`). Leaves 11 unref'd timers after close (30 s to 20 min, `:97987,97999,103819`). Adds stdout/stderr pipe listeners (`:98581`). |
| @firstpick/pi-themes-bundle | eager | shared-safe | Only registers themes. |
| billion-context | eager | shared-safe with shim: patch `knownHosts` | Module-level `knownHosts = new Set()` of every session's `pi` API object, never deleted (`dist/agent/pi-native.js:1190`). Retains every closed session through a `globalThis.fetch` getter. Also: `beforeExit` listener (`:1254`), stderr `error` listener (`:5`), env writes `BILLION_CONTEXT_NATIVE` (`:944`) and `BILLION_CONTEXT_PROXY` (`:8518`). These values are per process, so sharing them is fine. |
| context-mode | lazy | needs its own process | Per-session state lives at module level: `_db`, `_sessionId`, `_pendingContext`, `_mcpBridge` (`build/adapters/pi/extension.js:123-148`). It is a `.js` ESM module, and one instance serves every session. Measured: after A quit, its `session_shutdown` (`:771-778`) nulls `_db` and `_sessionId` for everyone. B and C's later requests carried no context injection (FC4, FB5), where every earlier request carried a 426-character block. Under concurrency `before_agent_start` (`:531`) and the `context` hook (`:658`) race: in the eager run, A's parked turn PA1 got no injection while B's and C's did. Also 48 `execSync('command -v …')` and 5 `execFileSync` calls per session, and a `process.on('exit')` (`build/db-base.js:481`). |
| pi-image-view | eager | shared-safe | |
| pi-zentui | eager | shared-safe (cwd shim recommended) | Its git calls pass their own cwd (`extensions/zentui/git.ts:310-328`). It makes 256 `process.cwd()` calls through `SettingsManager.create` (`telemetry.ts:57`). |
| pi-hermes-memory | lazy (after-start) | shared-safe | |
| pi-claude-bridge | eager (default provider) | shared-safe with shim: per-session UI routing patch. The provider path itself is untestable here (needs Claude auth). | Module-level `piUI`, last session wins (`src/index.ts:961`, set at `:886` and `:2463`). Rate-limit, stuck-tool and diagnostic notices (`:690,984,1543,1558,1690`) go to whichever session started last. Process-wide `Symbol.for` registries `claude-bridge:promptCaptures` ("first instance's onDiagnose wins", `src/prompt-capture.ts:286-294`) and `claude-bridge:markRebuildHooks` (`src/index.ts:278-282,319`) retain the first session's UI and mode for the life of the process. Writes `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` (`:2418`, same value every time). Reads `loadConfig(process.cwd())` (`:2420`). |
| @llblab/pi-telegram | lazy | untestable here (bot token in `telegram.json`, not copied) | The non-network parts loaded. Global `__piTelegramVoiceEventRecorder__`, last session wins (`lib/outbound.ts:40,71`), retains the closed session. A single bot poller per process would also have to be shared on purpose. |
| pi-ultra-compact | lazy | shared-safe | |
| @gotgenes/pi-permission-system | eager | shared-safe | Only a `process.kill(self, 0)` liveness probe (`src/authority/forwarding-liveness.ts:441`). |
| pi-hashline-edit-pro | lazy (after-start) | shared-safe with shim: host-owned signal handling | `process.once('exit')`, plus `SIGINT` and `SIGTERM` handlers that run `process.kill(process.pid, sig)` (`src/hash-store.ts:369-377`). The guard is per module instance, so it registered 9–12 times per run. A signal to the host re-raises and kills every session. |
| pi-btw | lazy | shared-safe | |
| pi-background-tasks | eager | shared-safe | Static stdout-write paths were not reached. |
| premind (git) | eager | shared-safe | Spawns one detached daemon per HOME (`src/plugin-opencode/daemon-launcher.ts:101`), the same as with separate processes. Its git and gh calls pass their own cwd. |
| pi-lmstudio | eager | shared-safe | No extension entry. Offline. |
| @juicesharp/rpiv-todo | lazy | shared-safe | |
| @narumitw/pi-plan-mode | lazy | shared-safe | |
| pi-intercom | lazy (after-start) | shared-safe with shim: per-session env | Writes `process.env.PI_INTERCOM_SESSION_ID` per session (`index.ts:954`, deleted at `:958`), so the last writer wins for every child process. The broker path uses `process.cwd()` (`broker/paths.ts:30`). |
| pi-cmux | lazy (after-start) | shared-safe with shim: per-session `process.cwd` | `loadConfiguredSplitCommands(process.cwd())` (`extensions/cmux-open.ts:466`). Runs `cmux notify` with the process env (`cmux-notify.ts:250`). |
| @rahularya01/pi-lazy | eager | shared-safe (cwd shim recommended) | Per-session runtime. Module-level jiti instance only. Defaults to `process.cwd()` in `resolvePackageRoot` and `resolveSpecPaths` (`dist/index.js:801,882`). |
| pi-sessions | lazy (after-start) | shared-safe with shim: per-session `process.cwd` | `SettingsManager.create(process.cwd())` (`extensions/shared/settings.ts:229`). Spawns its broker with the process cwd (`session-messaging/broker/spawn.ts:46`). |
| pi-suggest | eager | shared-safe | |
| pi-hop | lazy | shared-safe | Static stdout-write and inherit paths were not reached. |
| @petechu/pi-rewrite | eager | shared-safe | |
| pi-reflect (git) | eager | shared-safe | |
| ponytail (git) | eager | shared-safe | |
| local `open-pr.ts` | eager | shared-safe | Uses `pi.exec`. |
| local `orca-prefill.ts` | eager | shared-safe | |
| local `herdr-permission-state.ts` | eager | shared-safe | Uses `pi.events` only. |
| local `orca-titlebar-spinner.ts` | eager | shared-safe with shim: per-session `process.cwd` | **Failed check:** session C in cwd-b showed "π - cwd-a" (`:15`, and `:37` in its 80 ms interval). |
| local `agent-progress.ts` | eager | untestable here | Inert unless `HERDR_ENV=1` and `HERDR_PANE_ID` are set (`:13`). One pane id per process cannot describe N sessions. |
| local `herdr-agent-state.ts` | eager | untestable here; needs per-session env and per-instance state | Reads the env once at module load (`:11-19`). Module-level `currentAgentSessionId` and `currentAgentSessionPath` (`:65-150`) would be shared. |
| local `orca-agent-status.ts` | eager | untestable here | Gated on `ORCA_AGENT_HOOK_*` env or file. |
| local `bili-claude-route.ts` | eager | untestable here; per-session env shim if used | Sets and deletes `process.env.ANTHROPIC_BASE_URL` around turns, only when the provider is claude-bridge and `BILLION_CONTEXT_PROXY` is set (`:14-26`). A session's turn end can delete it under another session's in-flight turn. |

User MCP servers (`mcp.json` was not copied) and network paths are untestable here.

## Hazards found

### Pi core (in every configuration, including `none`)

- **H-A. The extension cache decides sharing by accident.** `core/extensions/loader.js:91-105` and `484-513` keep one module-level cache keyed by the last cwd.
  - The probes showed: `.mjs` was evaluated once per process in every scenario, because Node's ESM cache sits under jiti.
  - `.ts` was evaluated once for 5 sequential same-cwd sessions and 5 times for 5 distinct cwds. With concurrent opens it was evaluated 3 times for 4 factory calls, because concurrent loads all miss before the cache fills.
  - So module-level extension state is sometimes shared and sometimes not, depending on timing. The same mechanism makes distinct-cwd sessions cost about 9 MiB each instead of about 2–3 MiB.
- **H-B. One theme-change callback per process.** `modes/interactive/theme/theme.js:526,584` keeps one `onThemeChangeCallback`, and every mode overwrites it at `interactive-mode.js:893`.
  - The last-initialised mode is retained after it closes. Path: `global → Symbol(pi-coding-agent:theme) Theme → constructor context → onThemeChangeCallback → InteractiveMode`.
  - It was seen in about a third of the first-pass runs (premind, rpiv-todo, ultra-compact, hashline).
  - Only that one mode re-renders when the theme changes. `initTheme` and `setGlobalTheme` (`theme.js:503-521`) are one process global: the last session's theme setting wins (H12).
- **H1. `/quit` calls `process.exit(0)`.** The call is at `interactive-mode.js:3709`, recorded in every run. The harness intercepted it. Before exiting, `shutdown()` runs `killTrackedDetachedChildren()` (process-wide) and writes "To resume this session" to the real stdout (`utils/flush-stdout.js:19-20`, recorded).
- **H2. Every mode prepends its own crash handlers.** Each mode adds `uncaughtException`, `SIGTERM` and `SIGHUP` handlers (`interactive-mode.js:3769-3808`) and stdio `error` listeners (`:3800`). Any uncaught throw in any session would run every mode's `uncaughtCrash`, so all sessions stop and the process exits. A mode whose quit did not complete stays retained through `process._events.uncaughtException` (seen in a failed first-pass context-mode run).
- **pi-tui listeners.** Per-TUI `process.on('exit')` (`pi-tui/dist/tui.js:657`) and `SIGTSTP` (`:708`). Both are removed on a clean stop. In a run where quit did not finish, `exitRestoreHandler` retained the TUI and terminal.
- **Per-session tool probes.** Each session runs `spawnSync fd --version` and `spawnSync rg --version` (`utils/tools-manager.js:53`). This is harmless but repeated.
- **Things that held up.** Status, widgets, footer, notifications, dialogs, `/new`, and `/quit` with another session mid-turn all stayed per session. Per-session render traffic stayed separate: for example, B wrote about 7 KB of terminal bytes for its 256 KB turn.
- **M19 concern resolved.** `resetApiProviders()` on reload (`agent-session.js:3121`, `pi-ai/dist/compat.js:135`) only resets the module-global builtin registry. Extension providers are bound per session in `core/provider-composer.js:378-392`. No user extension calls `registerApiProvider`.

### Extensions (process-global use measured at runtime)

- **`process.cwd()` from a session whose cwd differs from the process cwd:** zentui 256, pi-intercom 50, pi-sessions 20, subagents 14, pi-lens 10, orca-titlebar-spinner 34–67, claude-bridge 4, claude-agent-sdk 2, context-mode 4, telegram 4, cmux 4, hashline 3, billion-context 1.
  - A per-session `process.cwd` shim is mandatory.
- **`process.env` writes:** pi-intercom `PI_INTERCOM_SESSION_ID`, which differs per session (cross-talk). billion-context `BILLION_CONTEXT_NATIVE` and `BILLION_CONTEXT_PROXY`, the same for every session. claude-bridge `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. claude-agent-sdk `NoDefaultCurrentDirectoryInExePath` (`sdk.mjs:163`). jiti and debug delete `DEBUG`.
- **Signals and exit:** hashline re-raises `SIGINT` and `SIGTERM`. context-mode, pi-lens and billion-context add `exit` and `beforeExit` listeners. Final listener counts in `all`: `SIGTERM` 7, `exit` 6, `SIGINT` 5, `uncaughtException` 3.
- **Children:** brokers and daemons from premind, pi-intercom and pi-sessions are shared per HOME, as they are today. zentui and premind pass their own cwd. context-mode, pi-lens, cmux and the pi-sessions broker use the process cwd. No `stdio:'inherit'` spawn happened at runtime; the static ones in rpiv-ask-user-question and pi-hop were not reached.
- **Timers after close:** none, except pi-lens (11 unref'd) and context-mode (one 5 s timer, `mcp-bridge.js:688`).
- **Stray processes:** each run's sandbox-HOME processes were killed after the run (`matrix.mjs killStrays`). The premind daemon outlives its session by design.

### AsyncLocalStorage attribution

ALS attribution held up well:
- 15 calls of 788 were unattributed in `all` (1.9%), 15 of 1037 in `eager` (1.4%), and 15 of 158 in `none` (9.5%).
- In every run the same 15 calls are module-load side effects that happen before any session exists: signal-exit's 13 signal listeners (`signal-exit/index.js:158`) and graceful-fs replacing `process.cwd` (`polyfills.js:8-14`).
- No call made during a session's lifetime was unattributed. That includes jiti loads, timers, child-process callbacks, the after-start loads pi-lazy schedules with `setTimeout`, and extension event handlers.

So an ALS-scoped `process.cwd` or `process.env` shim would see the right session for every call that matters here.

## Retention (closed session A, after clearing only the allowed Pi hooks)

| Retainer | Kept alive | Path |
|---|---|---|
| Pi core theme callback (H-B), timing-dependent | Last-initialised mode, its runtime, session and terminal | `global[Symbol.for('@earendil-works/pi-coding-agent:theme')]` → `Theme` constructor context → `onThemeChangeCallback` → `InteractiveMode` |
| pi-claude-bridge | Everything | `global[Symbol.for('claude-bridge:promptCaptures')]` → `onDiagnose` → `piUI` → `InteractiveMode`. Also `Symbol.for('claude-bridge:markRebuildHooks')` Set → `markRebuildForSession` → `piUI`. This retainer is also present in `all` and `eager`, and it is permanent. |
| pi-lens | Everything | `console.warn` replacement → module context → `activeCtx` → `get mode` → `getModel` → `AgentSession` |
| billion-context | Everything (intermittent: present in 2 of 3 alone-runs) | `globalThis` `get fetch` → module context → `knownHosts` Set → `pi` API → `ExtensionRunner` → `waitForIdle` → `InteractiveMode` |
| @llblab/pi-telegram | Second AgentSession, runtime, mode, terminal | `global.__piTelegramVoiceEventRecorder__` → `statusPorts` → `menuActionPorts` → `api.on` → runtime → `ExtensionRunner` → `InteractiveMode` |

All other extensions freed every watched object once the theme callback was re-pointed. `none` freed everything.

## Memory (one isolate, user's full config `all`; two passes; MiB)

| Sessions | cwd layout | phys_footprint awake | napped | RSS awake | V8 heapUsed |
|---|---|---|---|---|---|
| 1 | same | 249 / 251 | 249 / 248 | 367 / 352 | 135 |
| 5 | same | 249 / 252 | 249 / 252 | 382 / 390 | 155 |
| 10 | same | 281 / 266 | 281 / 266 | 422 / 433 | 176 |
| 5 | distinct | 284 / 308 | 283 / 308 | 417 / 409 | 174 |
| 10 | distinct | 322 / 331 | 322 / 327 | 497 / 456 | 209 |
| 1 / 5 / 10 | same, builtins only (`none`) | 88 / 93 / 102 | 87 / 94 / 103 | 127 / 131 / 139 | 41 / 46 / 51 |

- **Marginal cost per session.** In the same cwd: about 2–3.5 MiB footprint, about 4 MiB heap and about 7 MiB RSS. In a distinct cwd: about 8–9 MiB footprint, because H-A reloads every loader-cached TS extension.
- **Ten separate processes** would cost about 10 × 250 MiB.
- **Napping saves almost nothing here,** because the fixture transcripts are a few short turns. Its value grows with real transcript size, which this experiment does not measure.

## What a shared-isolate host needs

1. **Per-session `process.cwd()`** from ALS. This would have fixed the title failure, and the subagents, cmux, sessions and claude-bridge project-config lookups.
2. **Per-session env for children:** an ALS-scoped `process.env` view. Pass the session env explicitly to `child_process` calls that omit `env` (intercom session id, bili route URL).
3. **Host-owned process lifecycle:**
   - turn `process.exit` from a session into closing that session (H1);
   - drop per-mode `uncaughtException`, `SIGTERM` and `SIGHUP` handlers and run one host handler (H2);
   - swallow extension signal re-raises (hashline);
   - make `killTrackedDetachedChildren` per session;
   - send the real-stdout writes on quit to that session's terminal.
4. **Two Pi core fixes:**
   - make the theme-change callback a set, or set it per mode (H-B);
   - make the extension module-instance policy explicit, either always per session or always shared, instead of depending on the cwd cache (H-A).
5. **Extension patches, or out-of-isolate placement:**
   - context-mode: per-factory state, otherwise its own process;
   - pi-lens: clear `activeCtx`, no global console patch per instance, and decide how secondary sessions behave;
   - billion-context: delete from `knownHosts` on shutdown, or use a WeakSet;
   - pi-claude-bridge: route UI per call or session instead of through module `piUI`; the process-wide registries are bounded but permanent;
   - pi-telegram: per-session recorder.

Limitations:
- The fixture provider replaces real models, so tool-heavy and network extension paths, claude-bridge's provider and MCP servers were not exercised.
- In `all`, pi-lazy loads its on-demand packages only when triggered. Each package was tested alone, loaded directly instead.
- pi-lazy's fresh jiti per load does not give a fresh instance for native-ESM `.mjs` files (probe). That is not verified for `.js`.
