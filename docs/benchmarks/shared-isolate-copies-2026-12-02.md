# Shared isolate: per-session extension copies and shadowed globals (2026-12-02)

Follow-up to [shared-isolate-compat-2026-12-01.md](shared-isolate-compat-2026-12-01.md). It asks whether
giving every Pi session its own copy of each extension module, with process-wide globals shadowed per
session, fixes the cross-talk found there, and what that costs.

## Verdict

- **Isolation: mostly yes.** Copies fix the hazards the previous report found in context-mode, pi-lens,
  claude-bridge, pi-telegram, pi-intercom and the cwd readers. Two problems remain: Pi core functions that
  extensions call still read the real `process.cwd()`, and dependencies loaded as CommonJS stay shared.
- **Cost: no.** Copying the user's extension set costs **~65 MiB heap and ~84 MiB phys_footprint for each
  added session** (own-files variant; whole-graph costs 90 and 105 MiB). That is far above the ~15 MiB budget.
  Shared modules cost 4.1 MiB heap and ~2 MiB footprint per session.
- **Closing a session frees nothing.** Each closed session keeps ~62 MiB of heap. Node never unloads an ESM
  module instance, and billion-context's module-level `knownHosts` set in that instance keeps the whole
  session graph alive.
- **Recommendation: hybrid.** Keep Pi's shared extension cache, which is what makes sessions cheap. Copy only
  the small, stateful extensions (context-mode 1.2 MiB, claude-bridge 0.6 MiB), which adds about 6 MiB heap
  per session. Move pi-lens (10 MiB per copy) and billion-context (21 MiB per copy, retains closed
  sessions) to a dedicated host. Selective copies need a per-path bypass of Pi's loader cache, which Pi does
  not expose today (see Limitations).

## Setup

- Worktree `pi-server-build`, Pi 1.7.0 (`host/node_modules/@earendil-works/pi-coding-agent`), Node 24.16.0,
  M1 Max 32 GiB. The harness is the one from the previous report, with the `eager` variant: pi-lazy is
  removed and every lazy entry loads directly, so context-mode, pi-lens and claude-bridge are active in every
  session. That is 36 extension packages (the user's settings plus 8 local `.ts` files).
- New code in `experiments/shared-isolate/` (commit 62827c6):
  - `hooks.mjs`: `module.registerHooks` resolve/load hooks (:72), a `vm.runInThisContext` wrapper for jiti
    (:115), and package classification (`makeInfo`).
  - `session-globals.mjs`: the virtual module `light:session-globals` and per-session proxies.
  - `ledger.mjs`: a resource ledger for each session.
  - `run.mjs` additions: the `isolation of active extensions` step (:182) and the `churn` (:289) and
    `percopy` (:332) scenarios.
  - `session.mjs:36-40`: a copies-mode mutex that calls `clearExtensionCache()` around each session's load.
  - `matrix.mjs` flags: `--copies=own|graph`, `--ledger`, `--out`, `--rep`, `memory ... --eager`,
    `churn <n>`, `percopy`.
  - `copies-memory.sh` and `copies-table.mjs` regenerate the tables below.
- Raw results are in `experiments/shared-isolate/results-copies/`.

Reproduce (from `experiments/shared-isolate`, `SHARED_ISOLATE_RUNS=/tmp/light-copies-runs`):

```
node matrix.mjs crosstalk eager --heap --out=results-copies                    # baseline
node matrix.mjs crosstalk eager --heap --copies=own --out=results-copies
node matrix.mjs crosstalk eager --heap --copies=graph --out=results-copies
bash copies-memory.sh baseline|own|graph 1 2 3
node matrix.mjs churn 3 --eager [--copies=own] --out=results-copies
node matrix.mjs percopy --eager [--copies=own|graph] --out=results-copies
node copies-table.mjs results-copies
```

## How the copies work

### ESM (native import)

- The resolve hook appends `?light-session=<sid>` to every eligible `file:` URL (`hooks.mjs:72-88`).
  - The sid comes from the parent URL's tag if it has one, otherwise from the AsyncLocalStorage session
    (`:78`). Probes confirmed that ALS is visible inside resolve hooks during dynamic `import()`.
  - Node's ESM map then holds one module instance per session, `import.meta.url` carries the query, and
    `fileURLToPath` drops it, so path logic in extensions keeps working.
- Two variants decide which files are eligible:
  - **own**: files of an installed extension package with no `node_modules` segment below the package root.
  - **graph**: everything under the extension install dirs, including the packages' `node_modules`.
  - Pi core, built-ins and the host's `node_modules` are never tagged.
- The load hook prepends one line to each tagged ESM module (`:96-108`):
  `import { globalThis, global, console, process, Symbol, setTimeout, setInterval, clearTimeout, clearInterval, setImmediate, fetch } from 'light:session-globals?s=<sid>&p=<pkg>';`
  - It goes on the same line as the first statement (after a shebang), so stack-trace line numbers stay exact.
  - Names the module declares itself would make the import a SyntaxError. The hook finds them with
    `vm.SourceTextModule` (`:60`, requires `--experimental-vm-modules`) and drops them.
  - Only the graph variant hit such clashes:
    - `@sinclair/typebox/.../const.mjs`, `symbol.mjs`, `javascript.mjs` declare `Symbol`.
    - Three zod v4 core files under `@modelcontextprotocol/sdk` declare `process`.
    - `domutils/lib/esm/feeds.js` declares `fetch`.

### TypeScript and other jiti-transpiled code

Most of the user's extensions are `.ts` and go through jiti, which bypasses Node's module hooks entirely:

- jiti (`dist/jiti.cjs`, `eval_evalModule`) reads the file, transpiles it with babel, wraps it as
  `(async function (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve) {…})`, and
  runs it with `require('node:vm').runInThisContext`.
- Its `require()` calls go back through jiti, not through `Module._load`.
- No jiti option routes own files through Node's loader. `tryNative` would, but on Node it defaults to false,
  and TS files need the transform anyway.
- A pre-transpile step would allow it, but jiti already provides copies:
  - Pi creates a fresh jiti for every `loadExtensionModule` call with `moduleCache: false`
    (`core/extensions/loader.js:487-514`).
  - So every uncached load re-evaluates every TS file.
- For TS, a copy is therefore just a cache miss. The harness calls `clearExtensionCache()` (`loader.js:91-105`)
  before and after each session's `createAgentSessionServices`, serialized by a mutex (`session.mjs:36-40`).
  - Without the mutex, concurrent opens share a cache generation and get each other's factories.
  - Without the trailing clear, Pi's cache held the last session's factory and retained it.
- Shadowing: patching `vm.runInThisContext` (`hooks.mjs:115-124`) wraps jiti's function as
  `(function (globalThis, …, fetch) { return <jiti fn> })(...bindings)`, still on line 1.
- jiti's native imports have `parentURL = jiti/lib/jiti.mjs` (untagged), so ESM dependencies of TS
  extensions are tagged through ALS.

**pi-lens is effectively a jiti module.** Its `dist/index.js` is `type: module`, but importing it natively
fails: `jiti [native] Native import error: {"code":"ERR_MODULE_NOT_FOUND"}` on `@earendil-works/pi-tui`.

- Pi's `@earendil-works/*` aliases exist only inside jiti, and the package is not resolvable from
  `npm/node_modules` (reproduced with `/tmp/light-copies-probe/jiti-lens.mjs`).
- jiti then transpiles the whole 4 MB bundle (3.58 MB output). The failed native attempt also loads a tagged
  ESM copy of the source each time.
- So pi-lens costs ~10 MiB on every reload, shared or copied.

### CommonJS: not copied, stays shared

Four probes failed (documented in `hooks.mjs:8`):

- The CJS cache is keyed by filename with the query dropped, so `c.cjs?s=A` and `?s=B` share one instance.
- Symlink alias dirs are realpath'd back to one instance.
- Suffix-named virtual paths fail: the ESM→CJS translator re-resolves through `Module._load` without calling
  the resolve hook. Error: `Cannot find module '…/c.__light_A__.cjs'`.
- `require()` from an untagged parent uses `relativeResolveCache`, which skips the hook and returns the first
  session's copy.

Shared CJS files reached from tagged parents, per session:

- own: context-mode 1, pi-telegram 1, hashline 1, ponytail 2.
- graph adds ajv (63), cssom, linkedom, debug and others.

### Shadowed globals (`session-globals.mjs`)

| name | per-session behaviour |
|---|---|
| `globalThis` / `global` | Proxy whose target is the session overlay. Writes and defines go to the overlay; reads fall back to the session bindings, then the real global. Revoked on close (`:106`). |
| `console` | `Object.create(realConsole)` per session, so `console.warn = fn` patches only that session. |
| `process` | An env overlay; `cwd()`/`chdir()` are the host's per-session shims since #8, and `getBuiltinModule()` returns the session's built-ins. `exit()` records and closes only this session. `exit`/`beforeExit`/signal listeners go to a per-session emitter (`:18`), which runs on close. Everything else passes through (methods unbound, so `hrtime.bigint` works). |
| `Symbol` | `for(k)` returns `Symbol.for(sid + ':' + k)` (`:93`) except protocol prefixes `nodejs.`, `TypeBox.`, `Symbol.`. `keyFor` strips the prefix. |
| timers, `setImmediate`, `fetch` | Run under the session's ALS context, so the ledger attributes and drains them. |

### Ledger (`ledger.mjs`)

ALS-attributed patches of:

- global timers;
- `child_process.spawn`/`exec`/`execFile`/`fork` (async ones are ledgered and get the session's cwd and env
  by default; `syncBuiltinESMExports` makes named imports see the patch);
- `fs.watch`/`watchFile`, `net.Server.listen`, `net.Socket.connect`;
- listeners on `process` and stdio;
- `fetch` (aborted on close).

`drain(sid)` disposes everything a session still holds and reports it by kind and package.

## Isolation results (crosstalk, eager set, A+B in cwd-a, C in cwd-b, A quits mid-turn)

| check | shared modules (baseline) | copies own | copies graph |
|---|---|---|---|
| (i) context-mode injection after A quit (FC4, FB5) | FC4 and FB5 both lost; also DA1, FA2, FB3, FC3 (6/13) | FC4 ok; FB5 and PB4 lost, plus DA1 (3/13) | FC4 ok; FA2, FB5 lost, plus DA1 (3/13) |
| context-mode alone (`pkg:context-mode`, 3 runs) | FC4/FB5 lost | **all 14 requests injected** (426-char block), 3/3 | n/a |
| (ii) pi-lens `concurrent secondary detected` skips | 1 | **0** | **0** |
| (ii) real `console` methods patched | yes: pi-lens `logExtension` wrapper on log/info/warn/error/… | **no**; A, B, C each have their own overrides (log, info, warn, error, debug, trace, dir) | no |
| (iii) process-wide claude-bridge `Symbol.for` registries | `claude-bridge:promptCaptures`, `markRebuildHooks` | **none**; 5 keys namespaced per session | none |
| C's title names its own cwd | **fails** ("π - cwd-a") | ok | ok |
| foreign markers on screens / transcripts | none | none | none |

- **The remaining injection misses are not cross-talk.** A trace patched into context-mode showed its
  `before_agent_start` never ran for those prompts.
  - Pi queues a prompt submitted while `before_agent_start` handlers are still running into the active run
    (`core/agent-session.js:1490-1494`; handlers run sequentially, `runner.js:1135`).
  - With 36 extensions, those handlers take long enough for the fixture's quick follow-up inputs to land in
    that window.
  - With context-mode as the only extension the window is negligible, and every request was injected.
- Other namespaced `Symbol.for` keys: pi-lens `read-bridge`, permission-system registries, pi-telegram,
  context-mode `__context_mode_live_dbs_v3__`, `undici.globalDispatcher.1/.2`.
- **Moved to per-session state** (audit, baseline → own):
  - `process.on` by extensions (pi-lens 7, billion-context 3, context-mode 3, hashline 12) now goes to the
    session emitter.
  - Env writes (billion-context 6, claude-bridge 4, pi-intercom 4) now go to the session overlay.
  - The wrong-cwd reads by pi-intercom (40), orca-titlebar-spinner (65), pi-subagents, pi-lens, cmux,
    context-mode and claude-bridge are gone.
- **Still wrong for the session (own):**
  - 704 real `process.cwd()` reads (baseline 810): pi-core 282, jiti 156, pi-zentui 248 (`telemetry.ts:57`),
    pi-sessions 16 (`settings.ts:229`).
    - The zentui and pi-sessions frames are calls into Pi core (`SettingsManager.create`), which reads the
      real `process.cwd()`. Shadowing applies only to extension source, not to shared code it calls.
  - `@anthropic-ai/claude-agent-sdk` (a shared dependency in own mode): `process.cwd()` at `sdk.mjs:36` and
    an env write `NoDefaultCurrentDirectoryInExePath` at `sdk.mjs:163`. Graph mode moves both into the
    session.
  - signal-exit's 13 signal listeners stay process-wide.

## (iv) Retention and the ledger

**Retention of closed A (crosstalk, FinalizationRegistry on `agentSession`×2, runtime, mode, terminal):**

- Baseline: retained through claude-bridge's process-wide `promptCaptures` (→ `piUI`) and pi-lens
  `read-bridge` (→ `activeCtx`), as in the previous report.
- Copies (own and graph): those paths are gone. The only remaining retainer is billion-context's
  module-level `var knownHosts = new Set()` (`dist/agent/pi-native.js:1190`). The set keeps A's `pi` alive,
  and it lives inside A's ESM module copy.
- Earlier in the work, A was also pinned by a non-configurable `Symbol(A:pi-lens:read-bridge)` defined on
  A's `globalThis` proxy. Revoking the proxy on close fixed that.
- With claude-bridge or context-mode alone in copies mode, nothing is retained (`retained=[]`).

**Churn: heapUsed after each open → turn → quit → drain, with one survivor session.**

| | heap series (MiB) | first close | each further close | footprint at end |
|---|---|---:|---:|---:|
| shared modules | 153 → 157 → 158 → 158 | 3.6 | 0.5 | 283 |
| copies own | 172 → 235 → 297 → 359 | 63.3 | **62.2** | 571 |

- With copies, a closed session's cost is never returned. Its ESM module instances are permanent (Node has
  no module unloading), and through billion-context's `knownHosts` they keep the jiti copies and the session
  graph alive too.
- Even if every leak were fixed, the ESM copies themselves stay: about 26 MiB per session ever opened.
  That is billion-context 21.3, pi-telegram's ESM part ~3.2, context-mode 1.2 and small ones (per-copy
  table below).
- A long-lived host would need to recycle the process to reclaim it.

**What the ledger drains when A closes (own and graph are identical):**

| package | items drained |
|---|---|
| pi-core | 9 listeners (process SIGTERM, SIGHUP, uncaughtException, exit, SIGTSTP; stdin/stdout/stderr error) |
| pi-lens | 16 timeouts (30 s, 7× 20 min, …), 2 intervals (30 s), 24 stdout/stderr listeners (unpipe/error/close/finish ×2) |
| billion-context | 2 servers (`listen(0)`), 1 stderr `error` listener |
| context-mode | 1 timeout (5 s, `mcp-bridge.js:688`) |
| session `exit`/`beforeExit` listeners | 7 run at close (pi-lens `:97960`, billion-context `:1254`, context-mode `db-base.js:481`, hashline) |
| globals pinned (non-deletable) | `Symbol(A:pi-lens:read-bridge)`, `Symbol(A:undici.globalDispatcher.1/.2)` |

- No `fs.watch`, sockets, live children or in-flight fetches were open at close; all spawns finished.
- In churn, each closed session drained: billion-context 1 listener and 2 servers, pi-core 9 listeners,
  pi-lens 7-8 timeouts and 1 interval, context-mode 2 timeouts.
- **The ledger works and is worth keeping even without copies.** Baseline runs leave pi-lens's 20-minute
  timers and billion-context's servers alive after a session quits.

## Memory (eager set, same cwd, median of 3 reps)

phys_footprint from `/usr/bin/footprint`; RSS from `ps`; heap and external from `process.memoryUsage()`
after `collect()` (six major GCs). Values in MiB.

| variant | sessions | footprint | RSS | heapUsed | external | footprint reps |
|---|---:|---:|---:|---:|---:|---|
| baseline (shared) | 1 | 351 | 382 | 153.4 | 51.3 | 304 / 351 / 367 |
| baseline (shared) | 5 | 341 | 485 | 170.8 | 51.6 | 341 / 342 / 314 |
| baseline (shared) | 10 | 371 | 474 | 190.4 | 52.1 | 371 / 347 / 382 |
| copies own | 1 | 264 | 419 | 173.3 | 38.9 | 249 / 325 / 264 |
| copies own | 5 | 665 | 601 | 433.3 | 39.6 | 667 / 665 / 606 |
| copies own | 10 | 1020 | 1100 | 760.8 | 40.5 | 1020 / 1061 / 979 |
| copies graph | 1 | 363 | 460 | 176.7 | 36.4 | 363 / 368 / 361 |
| copies graph | 5 | 703 | 873 | 536.2 | 165.4 | 702 / 708 / 703 |
| copies graph | 10 | 1308 | 1186 | 985.7 | 326.6 | 1308 / 1281 / 1315 |

Marginal cost per added session (MiB):

| variant | footprint 1→10 | RSS 1→10 | heapUsed 1→10 | footprint 1→5 | heapUsed 1→5 |
|---|---:|---:|---:|---:|---:|
| baseline | 2.2 | 10.3 | 4.1 | -2.5 | 4.3 |
| copies own | **84.0** | 75.7 | **65.3** | 100.3 | 65.0 |
| copies graph | 105.0 | 80.6 | 89.9 | 85.0 | 89.9 |

- Single-session footprint is noisy (±50 MiB across reps), so use the heap columns and the 10-session points.
- Opening sessions is also slower: in copies mode they open one at a time with a full extension evaluation
  each. Ten sessions take ~215 s versus ~55 s.
- Graph's external memory grows 29 MiB per session. That is wasm and buffers in the copied dependencies
  (web-tree-sitter, xxhash-wasm, file-type).

## Per-copy cost of each extension

`percopy` scenario: one survivor session is open. Each package is then loaded 4 more times through
`loadExtensions` under fresh session ids (with copies, each load is a new copy), with `collect()` between
loads. The value is the marginal heapUsed per load.

- "baseline" is an uncached reload with shared modules. ESM modules come from Node's cache (≈0), while
  TS/jiti modules re-evaluate.

| package | baseline reload | own copy | graph copy | notes |
|---|---:|---:|---:|---|
| billion-context | 0.01 | **21.32** | 21.80 | ESM bundle, 2 files 6.35 MB (`dsh-native.js`, `omp*.js`); permanent once copied |
| pi-lens | 9.88 | **9.96** | 9.98 | 4 MB bundle; native import fails → jiti transpile every time (see above) |
| @llblab/pi-telegram | 3.59 | 6.76 | 8.36 | 166 ESM files (9.3 MB) + 29 jiti files |
| @gotgenes/pi-permission-system | 3.46 | 3.53 | 6.89 | 169 TS files |
| @tintinweb/pi-subagents | 2.14 | 2.08 | 2.01 | |
| pi-web-access | 1.68 | 1.73 | 4.10 | graph copies linkedom etc. |
| pi-background-tasks | 1.68 | 1.72 | 1.76 | |
| pi-hermes-memory | 1.67 | 1.68 | 1.54 | |
| pi-hashline-edit-pro | 1.29 | 1.54 | 2.37 | |
| context-mode | 0.01 | 1.24 | 1.29 | 17 ESM files; its state needs the copy |
| pi-zentui | 1.35 | 1.17 | 1.34 | |
| pi-sessions | 1.05 | 1.13 | 1.29 | |
| @juicesharp/rpiv-ask-user-question | 0.25 | 0.91 | 0.48 | |
| git:jdtzmn/premind | 0.75 | 0.80 | 1.43 | |
| pi-claude-bridge | 0.51 | 0.57 | **15.43** | graph copies claude-agent-sdk, MCP SDK, zod |
| 21 others (rpiv-todo, plan-mode, intercom, reflect, btw, cmux, image-view, ultra-compact, locals, …) | ≤0.4 each | ≤0.3 each | ≤0.4 each | |
| **total** | **31.4** | **57.5** | **82.7** | |

- **The own-copy total (57.5) plus Pi's own per-session state (~4–8 MiB) explains the 65 MiB marginal
  heap.**
- **Most of the cost is losing Pi's extension cache, not copying.** About 31 MiB of the 57.5 is TS
  extensions that jiti re-evaluates on any uncached load. That cost is the same whether or not globals are
  shadowed, and it is why distinct-cwd sessions already cost 8–9 MiB in the previous report.
- Copying adds the ESM bundles on top: billion-context +21, pi-telegram +3, context-mode +1.2.

## Limitations found

1. **jiti bypasses Node module hooks** for every TS and CJS-like file. The prototype covers it with a
   `vm.runInThisContext` wrapper keyed on jiti's exact wrapper text and filename. That breaks if jiti changes
   its wrapper or switches to `vm.Script`/`compileFunction`. A pre-transpile step (compiling `.ts` to ESM
   files and loading those natively) would bring TS under the hooks.
2. **CommonJS cannot be copied in-process** (four mechanisms above). CJS modules reached from extensions stay
   shared and see the real globals. That covers ponytail's `pi-extension/index.js` sub-files and parts of
   context-mode, pi-telegram and hashline, plus ajv, debug and others in graph mode.
3. **Shadowing is lexical.** It covers bare `process`, `console`, `setTimeout`, `globalThis.x` and so on
   inside copied source. It does not cover:
   - shared code called from an extension: Pi core's `process.cwd()` (704 reads), the claude-agent-sdk
     shared dependency, signal-exit;
   - `import process from 'node:process'` and `require('process')`, which return the real object;
   - identity checks such as `x === process` or `obj instanceof EventEmitter` against the real process;
   - `Function('return this')()` and indirect eval, which return the real global.
4. **`Symbol.for` semantics.** Namespacing is correct for per-extension registries, but it breaks any
   protocol shared across sessions or with Pi core. The prototype allowlists `nodejs.`, `TypeBox.` and
   `Symbol.` (bundled TypeBox copies must match Pi's `TypeBox.Kind`). Two side effects:
   - `undici.globalDispatcher.*` now lands in each session's overlay, so an extension calling
     `setGlobalDispatcher` no longer changes Node's built-in `fetch`.
   - A non-configurable symbol property defined on the overlay pins it until the proxy is revoked.
5. **ESM module instances are never freed.** Every session ever opened leaves its ESM copies in Node's
   module map (≈26 MiB for this set). A module-level reference inside them, such as billion-context
   `knownHosts`, keeps the whole closed session alive (62 MiB per close).
6. **Pi's loader cache is all-or-nothing.** `clearExtensionCache()` (`loader.js:91-105`) drops every
   extension. Selective copies would need a per-path cache bypass, which Pi does not expose, or a host-side
   reimplementation of `loadExtensionModule`. Loads must also be serialized (cache generation race), and the
   cache must be cleared again afterwards, or it retains the last session's factories.
7. **Pi `@earendil-works/*` aliases exist only in jiti.** Native ESM extensions that import Pi packages they
   don't install fail native import and silently fall back to a full transpile (pi-lens).

## Which extensions need quarantine

| extension | problem when shared | fixed by a copy? | copy cost | recommendation |
|---|---|---|---:|---|
| billion-context | module-level `knownHosts` retains sessions; servers, listeners | partly: the copy itself is never freed and retains the session | 21.3 MiB | **dedicated host** |
| pi-lens | global console patch, `activeCtx`, concurrent-secondary skip, 20-minute timers | yes (console, skip, timers via ledger) | 10.0 MiB | **dedicated host**, or copy if the budget allows |
| context-mode | module-level session state nulled by any session's shutdown | yes (3/3 runs fully injected) | 1.2 MiB | copy |
| pi-claude-bridge | `Symbol.for` registries, last-wins `piUI` | yes; claude-agent-sdk stays shared (cwd/env) | 0.6 MiB (own) | copy |
| pi-telegram | `globalThis.__piTelegramVoiceEventRecorder__` | yes (overlay) | 6.8 MiB | copy only if needed; otherwise one recorder for the process |
| pi-intercom, orca-titlebar-spinner, pi-subagents, cmux | env writes, `process.cwd()` | yes, through shadowed `process` (TS: cheap, re-evaluated anyway) | ≤2 MiB | shadow only |
| pi-zentui, pi-sessions | `process.cwd()` via Pi core | no (shared Pi code) | n/a | fix in Pi: pass `ctx.cwd` |

**Copying everything comes to 57.5 MiB per session (own) against a 15 MiB budget.** A hybrid fits the
budget: shared modules (4.1) plus copies of context-mode (1.2) and claude-bridge (0.6) is about 6 MiB heap
per session. Adding pi-lens (+10) brings it to ~16 MiB. billion-context belongs in a dedicated host either
way.
