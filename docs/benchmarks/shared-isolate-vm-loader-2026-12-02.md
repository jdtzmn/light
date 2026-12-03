# Shared isolate, per-session vm module loader (2026-12-02)

Follow-up to [shared-isolate-compat-2026-12-01](shared-isolate-compat-2026-12-01.md) and
[shared-isolate-copies-2026-12-02](shared-isolate-copies-2026-12-02.md). The copies prototype isolated extensions
correctly but cost 65 MiB heap / 84 MiB footprint per session, because code and state were both duplicated and Node
never unloads ESM. This prototype keeps **code shared and state private**: Light turns an extension path into a factory
with its own module registry per session, and hands the factory to Pi's unchanged step 2
(`loadExtensionFromFactory` / `extensionFactories`).

Pi 1.7.0, Node 24.16.0 (`--expose-gc --experimental-vm-modules --experimental-import-meta-resolve`), the user's 36
extension packages cloned to `/tmp/shared-isolate-ext`, eager set (lazy extensions force-loaded), fixture provider, fake
terminals. Load average during all runs: **22–35** (a busy machine, so absolute times are noisy).

## Verdict

- **Isolation works and is collectable.** Parity is 36/36 against Pi's own loader. All cross-talk checks pass for
  context-mode, pi-lens, and claude-bridge. The former shadowing gaps are closed: `import process from 'node:process'`
  and process reads in shared dependencies now see the session's process. A closed session's whole extension graph is
  collected: 0 of 77 watched package modules are retained. Churn retains 0.5 MiB per further close, compared with 62 MiB
  for copies.
- **Per-package state is single-digit MiB, and mostly under 1 MiB.** Only three packages exceed 1.5 MiB per session:
  pi-claude-bridge (7.7 MiB, which drops to 2.2 MiB when its stateless schema libraries are shared), billion-context
  (6.4 / 4.4), and pi-permission-system (1.7 / 0.8). All three have genuinely large init data (details below).
- **The whole set still costs more than the shared baseline.** A full session costs 29 MiB heap and 35 MiB footprint.
  With stateless libraries shared it costs 22 MiB heap and 29 MiB footprint. That beats copies (65 / 84) by 2–3×, but it
  is still 5–7× the 4.3 MiB heap of today's shared (cross-talking) baseline. That cost has four parts:
  - ~14–22 MiB is the sum of the 36 extensions' own state;
  - ~4 MiB is Pi core per session (the same as the baseline);
  - ~1.5 MiB is JIT code, because optimized code is per closure instance;
  - the remainder is GC slack.
- **Code sharing works, but only through `vm.Script`.** `vm.SourceTextModule` duplicates bytecode per instance. Even
  with `cachedData`, it grows linearly: 0.6 → 6.0 MiB at 1 → 10 copies. `vm.Script` / `compileFunction` stay flat. So
  ESM is transformed once into a function wrapper, and each session only calls the shared script.

## Design as built

| piece | file | what it does |
|---|---|---|
| transform + compile cache | `experiments/shared-isolate/transpile-cache.mjs` | jiti's own babel transform (`host/node_modules/jiti/dist/babel.cjs`, the transform Pi uses) runs once per file. Output is cached on disk by `sha256(jiti version, mode, path, source)` (`transpile-cache.mjs:77-89`). The result is wrapped as `(function (globalThis, global, console, process, Symbol, setTimeout, …, fetch) { return [async] function (exports, require, module, __filename, __dirname, jitiImport, jitiESMResolve) {…} })` and compiled by **one `vm.Script` per (mode, file)** (`:96-120`). Sessions call the outer function with their bindings to get their own closure over shared bytecode. JSON is parsed once, and each session gets a structural copy that shares the immutable strings (`:50-54`). |
| per-session registry | `experiments/shared-isolate/vm-loader.mjs` | `registry(sid)` holds `records` (real `new Module(file)` objects), a private `require.cache`, and per-package built-ins (`:184-199`). `requireFile` (`:228`) and `importFile` (`:265`) evaluate each module once per session. Cycles return partial exports, as babel/jiti do. `close(sid)` drops everything (`:189`). |
| resolution / linker | `vm-loader.mjs:79-108` | Resolution order: Node built-ins → shims; Pi's alias table (captured at runtime from Pi's own jiti instance, `captureAliases` `:38`) → **shared** real instance; `.node` addons and configured shared roots → shared; everything else → a per-session record. Relative specifiers stat candidates first (`tolerant` `:66`, covering extensionless paths, `.js`→`.ts`, `index.*`, and package `imports` `#x/*` `:51`). `import.meta.resolve` / `createRequire().resolve` are used for bare specifiers. |
| built-in shims | `vm-loader.mjs:133-182` | Per (session, package): `process`, `console`, `timers`, `timers/promises`, `child_process` (spawn/exec/fork run with the session's ledger attribution), `fs` / `fs/promises` (`watch`, `watchFile`, `unwatchFile`), and `module` (`createRequire` returns the session's require). Other built-ins come from `process.getBuiltinModule('node:'+name)`. The `node:` prefix is required for `sqlite`, `test`, and `sea`. It fixed context-mode, which previously fell back to better-sqlite3 and hit a NODE_MODULE_VERSION mismatch. Globals in the wrapper come from `session-globals.mjs` `bindings(sid, pkg)`, and resources go to `ledger.mjs`. |
| interop | `vm-loader.mjs:109-131, 285-304` | A shared ESM namespace becomes an `__esModule` getter view for babel importers. A native-ESM importer (`.mjs`, `type: module`) of CJS/JSON gets Node's `{default: module.exports, ...named}`. TS/babel importers get `module.exports`, as jiti gives them. |
| raw CJS `import()` | `vm-loader.mjs:306-326` | Handled by the shared script's `importModuleDynamically`. The session comes from the caller's AsyncLocalStorage, and the result is wrapped in a `vm.SyntheticModule` over the session's instance. |
| Pi integration | `experiments/shared-isolate/session.mjs:27-60` | `enabledExtensionPaths` runs Pi's `DefaultPackageManager.resolve()` to get exactly the paths Pi would load. Light loads each non-builtin path to a factory. Services are created with `noExtensions: true`, `additionalExtensionPaths` (harness files plus `builtin:<name>`), and `extensionFactories: [...builtInExtensions, ...{name: realPath, factory}]`. |
| differential test | `experiments/shared-isolate/differential.mjs` | Compares Pi `loadExtensions([file])` against Light `loadFactory` + `loadExtensionFromFactory`, for two fresh registries. |
| state diff | `experiments/shared-isolate/statediff.mjs` | Diffs heap snapshots after load 2 and 3 of one package, grouped by constructor. |
| self-test | `experiments/shared-isolate/vm-loader-selftest.mjs` | Builds a generated fixture across two sessions with different cwds. It asserts per-session instances, `node:process` default and named imports, the process seen by a CJS dependency, `createRequire` identity, the `Symbol.for` namespace, JSON, `import.meta`, cycles, shared alias identity, private globals, per-session raw CJS `import()`, and collection of the closed session. |

Pi's own `process.cwd()` calls made on behalf of a session stay on the existing AsyncLocalStorage path from
`instrument.mjs`.

## Bytecode sharing evidence

`experiments/shared-isolate/bytecode-probe.mjs` evaluates the same 3000-function source n times and reports
`v8.getHeapCodeStatistics().bytecode_and_metadata_size`:

| mode | n=1 | n=2 | n=5 | n=10 |
|---|---:|---:|---:|---:|
| `vm.SourceTextModule` (same source and identifier) | 0.6 | 1.2 | 3.0 | 6.0 MiB |
| `vm.SourceTextModule` + `cachedData` | same | same | same | same |
| `vm.Script#runInThisContext` / `vm.compileFunction` | 0.6 | 0.6 | 0.6 | 0.6 MiB |

V8's compilation cache shares SharedFunctionInfos between scripts but not between module instances. Because of that,
the loader does not use SourceTextModule for code, only for the raw-CJS `import()` result (a SyntheticModule).

Real sessions, same eager set (medians of 3 reps, MiB, 1 → 10 sessions, per added session in parentheses):

| | bytecode | code_and_metadata | code_space | old_space |
|---|---:|---:|---:|---:|
| baseline (Pi jiti, shared) | 3.3 → 4.3 (0.12) | 9.1 → 14.9 (0.64) | 7.6 → 12.8 (0.58) | 99.3 → 127.4 (3.1) |
| vm | 2.2 → 5.9 (0.42) | 7.3 → 23.7 (1.82) | 6.0 → 19.1 (1.46) | 95.7 → 320.4 (25.0) |
| vm + shared libs | 2.3 → 5.6 (0.37) | 7.3 → 22.2 (1.65) | 6.0 → 17.6 (1.29) | 95.6 → 258.4 (18.1) |

What these numbers show:

- **Bytecode grows 0.4 MiB per session.** Each session holds 1401 module records, so a full duplicate would be several
  MiB. That rules out full duplication.
- **The residual bytecode growth is unverified.** The likely sources are code generated per instance with
  `new Function`, such as ajv validators, and paths compiled lazily that later sessions exercise.
- **Most of the code cost is optimized machine code (~1.5 MiB per session).** Turbofan code hangs off each closure's
  feedback vector, so N instances of a hot function get N optimized copies.

`external_script_source_size` is 18.7 MiB in the baseline and 3.8 MiB under vm. The transform cache drops source
strings after compile (`transpile-cache.mjs:117-118`), apart from what `Function.prototype.toString` keeps.

## Memory, eager set, same cwd (3 reps, medians, MiB)

| variant | sessions | phys_footprint | RSS | heapUsed | external |
|---|---:|---:|---:|---:|---:|
| baseline (shared, cross-talking) | 1 | 252 | 424 | 152.9 | 51.2 |
| | 5 | 281 | 500 | 171.0 | 51.7 |
| | 10 | 361 | 560 | 191.2 | 52.1 |
| vm | 1 | 242 | 356 | 152.8 | 36.4 |
| | 5 | 370 | 500 | 260.7 | 165.3 |
| | 10 | 557 | 691 | 414.4 | 326.5 |
| vm + shared stateless libs | 1 | 243 | 357 | 152.5 | 36.4 |
| | 5 | 368 | 504 | 233.3 | 37.3 |
| | 10 | 504 | 686 | 349.7 | 38.4 |

Marginal cost per added session, 1 → 10:

| variant | footprint | RSS | heapUsed |
|---|---:|---:|---:|
| baseline, this run | 12.1 | 15.2 | 4.3 |
| baseline, previous report | 2.2 | – | 4.1 |
| **vm** | **35.0** | 37.2 | **29.1** |
| **vm + shared libs** | **29.0** | 36.5 | **21.9** |
| copies, own files (previous report) | 84.0 | – | 65.3 |
| copies, graph (previous report) | 105 | – | 89.9 |

Notes on these numbers:

- **Baseline footprint is noisy.** Its 10-session reps were 447 / 329 / 361 MiB. The heap marginal (4.3 vs 4.1) is the
  stable comparison.
- **What "shared libs" means.** `--share=zod,@modelcontextprotocol/sdk,ajv,ajv-formats,zod-to-json-schema,web-tree-sitter`,
  plus the two nested web-tree-sitter copies. These libraries keep no cross-session state in this set and are pure
  schema/parser machinery. The option is an experiment knob, not a policy: sharing a library is a correctness decision
  per library.
- **web-tree-sitter explains the `external` growth (32 MiB per session).** Each emscripten instance reserves
  `INITIAL_MEMORY = 33554432` of wasm memory, for pi-lens and hashline. The pages are mostly untouched and therefore
  barely in the footprint. Sharing web-tree-sitter removes it. The copies-graph variant had the same growth.
- **A one-session vm process is smaller than the baseline** (242 vs 252 footprint, 356 vs 424 RSS) because no TS
  source strings are retained.

### Startup per session (ms, eager set)

| | first session | later sessions (median) |
|---|---:|---:|
| baseline (Pi jiti) | 19,200–20,100 | 230–290 |
| vm, cold transform cache | 30,765 (1313 babel transforms = 22.4 s) | 540–970 |
| vm, warm disk cache | 3,000–5,300 (1313 disk hits, 1421 `vm.Script` compiles ≈ 0.37 s) | 500–650 |

One warm run measured 17.2 s for the first session. It was the first read of a freshly written cache directory under
load 27; a rerun took 4.8 s.

Later vm sessions are about 2× slower than baseline reloads (0.5 vs 0.25 s), because every session evaluates its 1401
module bodies, whereas Pi's `extensionCache` hands back the same factory. In the differential test, loading one package
a second time took 0–80 ms for all packages except premind (325 ms).

## Per-extension per-session state

Marginal heapUsed per extra load of one package: 4 loads each, after `collect()`, `percopy` scenario. The comparison
columns:

- **Pi reload (baseline)**: Pi's `loadExtensions` again with a shared cache. Shared modules re-run only the factory,
  except where jiti re-transpiles.
- **copies own**: the previous report.

| package | Pi reload (baseline) | copies own | **vm** | vm + shared libs |
|---|---:|---:|---:|---:|
| pi-claude-bridge | 0.53 | 0.57 | **7.72** | 2.19 |
| billion-context | 0.02 | 21.32 | **6.43** | 4.41 |
| @gotgenes/pi-permission-system | 3.60 | 3.53 | **1.69** | 0.77 |
| pi-lens | 10.01 | 9.96 | **1.22** | 1.04 |
| pi-web-access | 1.66 | 1.73 | 0.92 | 0.93 |
| git:jdtzmn/premind | 0.78 | 0.80 | 0.85 | 0.91 |
| @llblab/pi-telegram | 3.55 | 6.76 | 0.73 | 0.73 |
| pi-hermes-memory | 1.68 | 1.68 | 0.44 | 0.16 |
| pi-sessions | 1.10 | 1.13 | 0.43 | 0.44 |
| pi-hashline-edit-pro | 1.15 | 1.54 | 0.40 | 0.52 |
| pi-background-tasks | 1.57 | 1.72 | 0.39 | 0.28 |
| context-mode | -0.14 | 1.24 | 0.31 | 0.25 |
| @tintinweb/pi-subagents | 2.03 | 2.08 | 0.29 | 0.28 |
| pi-zentui | 1.46 | 1.17 | 0.27 | 0.40 |
| 22 others (each) | ≤ 0.45 | ≤ 0.91 | ≤ 0.17 | ≤ 0.22 |
| **total** | 30.7 | 57.5 | **22.5** | **14.2** |

For pi-lens and pi-telegram, the Pi-reload baseline is higher than vm. Pi's reload re-transpiles jiti files whose
native import fails: pi-lens's 4 MB bundle cannot natively import `@earendil-works/pi-tui`, because the aliases only
exist inside jiti. The vm loader transforms each file once, ever.

Explanations for the large packages come from `statediff.mjs` heap-snapshot diffs. Noise is about 0.55 MiB per diff.

- **pi-claude-bridge (7.7 MiB): schema construction in its dependencies.** The diff shows 24k closures, 17.5k
  contexts, 7.6k getters, and 9.6k AccessorPairs. These come from zod, `@modelcontextprotocol/sdk`, and ajv building
  their schema objects at import time. Sharing those libraries brings it to 2.2 MiB. The rest is schemas bundled into
  `@anthropic-ai/claude-agent-sdk` (minified classes).
- **billion-context (6.4 MiB): genuine init data.** The diff shows 28.6k objects, 55k heap numbers, 17k strings, and
  939 `_TstNode` (a ternary search tree built at import), plus a zh-CN i18n JSON string parsed at init. Sharing zod and
  ajv gives 4.4 MiB. Copies paid 21 MiB because its 6.35 MB of ESM code was duplicated as well.
- **pi-permission-system (1.7 MiB): 169 TS modules.** Each holds module-level maps, rule tables, and schema objects.
  Sharing zod and ajv gives 0.8 MiB.
- **pi-hashline-edit-pro: fixed.** It was 5.7 MiB before the JSON fix. `src/hashline/anchor-table.json` holds one
  5.4 MB string that was parsed per session. `jsonFor` now parses once and shares the string, bringing it to 0.4 MiB.

## Retention after close

- **Crosstalk, eager, `--heap`.** In `retention of closed A`, the run watches A's agent sessions, runtime, mode, and
  terminal. It also watches **one module record per package in A's registry: 77 package labels**
  (`run.mjs` `watchVmModules`). All 82 were finalized; `retained: []`, which is also the result before the theme-callback
  shim. Closing A drained 39 ledger resources (22 listeners, 12 timeouts, 2 servers, 2 children, 1 interval).
- **Churn: survivor S0 plus 5 sessions opened, used, and closed**
  (`results-vm/churn-eager-5-vm.json`).
  - heapUsed: 152.7 → 154.2 → 154.5 → 155.5 → 156.0 → 156.2 MiB.
  - **First close retains 1.5 MiB; each further close retains 0.5 MiB.**
  - Compare copies-own at 62.2 MiB per close and the shared baseline at 3.6 / 0.5 MiB.
  - `external` stays flat at 36 MiB, so the wasm heaps are freed. The only live registry afterwards is S0.
- **Nothing pins the vm modules.** Code lives in `compiled` (the shared outer functions) and is shared by design. Each
  session's state is reachable only from its registry, the factories it produced, and the objects Pi holds for that
  session.

## Cross-talk matrix (vm, eager)

`results-vm/crosstalk-eager-vm.json`, plus `crosstalk pkg:context-mode --vm` for 3 reps:

| check | result |
|---|---|
| (i) context-mode injection, all turns | **3/3 reps with context-mode alone: every turn injected, B and C injected after A quit.** In the eager set, DA1 and FB5 missed. Copies-own missed DA1, PB4, and FB5 in the same check. The misses come from the `before_agent_start` queueing window (`core/agent-session.js:1490-1494`), not from cross-talk. |
| (ii) pi-lens | `concurrent secondary detected` 0 times; real console untouched; per-session console overrides recorded |
| (iii) claude-bridge | no process-wide `Symbol.for('claude-bridge:promptCaptures' / ':markRebuildHooks')`; keys are namespaced per session |
| titles, markers, dialogs | A and B name cwd-a, C names cwd-b; all marker checks ok |
| (iv) `import process from 'node:process'` | covered: the built-in shim returns the session process for default and named imports (selftest) |
| (iv) shared-dependency process reads | covered: the claude-agent-sdk `sdk.mjs:36` cwd read is gone from the wrong-cwd audit |

**Wrong-cwd audit: 707 reads, none in extension or dependency code.**

| source | reads | where |
|---|---:|---|
| Pi core | 434 | |
| jiti | 9 | the alias probe |
| pi-sessions | 16 | `extensions/shared/settings.ts:229` |
| pi-zentui | 248 | `extensions/zentui/telemetry.ts:57` |

The pi-sessions and pi-zentui lines both call Pi core's `SettingsManager.create()`, which reads the real
`process.cwd()` inside Pi. They are the remaining AsyncLocalStorage-path reads.

Session-scoped env writes: billion-context 6, claude-agent-sdk 3, claude-bridge 4, pi-intercom 4. Session-scoped
`process.on`: pi-lens 6, billion-context 3, context-mode 3, hashline 9. Still process-wide: 13 `signal-exit`
listeners. These are registered by Pi core's dependencies, not by an extension.

## Differential loader test: 36/36 parity

`node matrix.mjs differential --eager --vm` compares Pi's loader against Light's loader in two fresh registries. All
seven maps (tools, commands, handlers with per-event counts, messageRenderers, entryRenderers, flags, shortcuts) have
identical keys in identical order for all 36 extensions, and the second Light registry matches the first.

| package | tools | commands | handler events | msg/entry renderers | flags | shortcuts | Pi ms | Light 1st ms | Light 2nd ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| pi-lens | 14 | 9 | 12 | 1/0 | 19 | 0 | 3223 | 103 | 8 |
| @llblab/pi-telegram | 5 | 4 | 20 | 0/0 | 0 | 0 | 2680 | 1234 | 26 |
| pi-web-access | 4 | 4 | 3 | 0/0 | 0 | 2 | 1831 | 4894 | 10 |
| pi-background-tasks | 11 | 10 | 2 | 2/0 | 0 | 2 | 1702 | 640 | 3 |
| @tintinweb/pi-subagents | 4 | 1 | 5 | 1/1 | 1 | 0 | 1529 | 985 | 5 |
| pi-hermes-memory | 6 | 10 | 8 | 0/0 | 0 | 0 | 1369 | 911 | 4 |
| @gotgenes/pi-permission-system | 0 | 1 | 6 | 0/0 | 0 | 0 | 1308 | 2656 | 7 |
| pi-hashline-edit-pro | 8 | 2 | 8 | 0/0 | 0 | 0 | 1115 | 957 | 29 |
| pi-sessions | 4 | 3 | 10 | 3/1 | 0 | 1 | 1057 | 2525 | 13 |
| pi-zentui | 0 | 1 | 15 | 0/1 | 0 | 0 | 742 | 964 | 14 |
| pi-lmstudio | 0 | 0 | 2 | 0/0 | 0 | 0 | 691 | 27 | 2 |
| pi-claude-bridge | 0 | 0 | 9 | 0/0 | 0 | 0 | 615 | 3577 | 39 |
| pi-intercom | 1 | 2 | 11 | 1/0 | 0 | 1 | 266 | 196 | 1 |
| @juicesharp/rpiv-todo | 1 | 1 | 6 | 0/0 | 0 | 1 | 264 | 243 | 1 |
| git:jdtzmn/premind | 8 | 10 | 5 | 1/0 | 0 | 0 | 247 | 511 | 325 |
| @juicesharp/rpiv-ask-user-question | 1 | 0 | 1 | 0/0 | 0 | 0 | 243 | 276 | 2 |
| billion-context | 0 | 2 | 13 | 1/0 | 0 | 0 | 223 | 250 | 19 |
| pi-cmux | 1 | 18 | 3 | 0/0 | 0 | 0 | 180 | 260 | 2 |
| git:jdtzmn/pi-image-view | 0 | 1 | 5 | 0/0 | 0 | 0 | 138 | 174 | 1 |
| @narumitw/pi-plan-mode | 2 | 1 | 13 | 0/0 | 0 | 0 | 126 | 22 | 0 |
| context-mode | 0 | 2 | 10 | 0/0 | 0 | 0 | 94 | 473 | 50 |
| pi-btw | 0 | 8 | 4 | 1/0 | 0 | 2 | 81 | 18 | 0 |
| pi-ultra-compact | 0 | 1 | 3 | 0/0 | 0 | 0 | 65 | 35 | 0 |
| git:jo-inc/pi-reflect | 0 | 5 | 1 | 0/0 | 0 | 0 | 63 | 33 | 0 |
| pi-suggest | 0 | 1 | 3 | 0/0 | 0 | 6 | 61 | 20 | 0 |
| pi-hop | 0 | 2 | 0 | 0/2 | 0 | 0 | 52 | 46 | 57 |
| @petechu/pi-rewrite | 0 | 1 | 0 | 0/0 | 0 | 0 | 48 | 13 | 0 |
| 9 local / git single files | 0–1 | 0–6 | 0–8 | 0 | 0 | 0 | 5–29 | 6–70 | 0 |

Light's first-load times include warm-disk-cache compiles, while Pi's include its process-wide jiti cache filling across
rows. Compare the second column, not these, for steady state. The first run was 34/36. It had two loader bugs, both
fixed: the `node:`-prefix-only built-ins (context-mode) and package `imports` with extensionless targets
(permission-system's `#src/*`).

## Unsupported or approximated module features

- **ESM semantics are babel/jiti's, not V8's.** These are the semantics Pi's own loader already gives TS and
  ESM-syntax `.js` files:
  - Live bindings are getters.
  - Cycles yield partial exports instead of TDZ errors and hoisted bindings.
  - `import.meta.url`, `dirname`, and `filename` are inlined literals.
  - `import.meta.resolve` → `jitiESMResolve`.
  - `import.meta.main` and other `import.meta` keys are absent.
  - Import attributes beyond JSON, `import source`, and wasm ESM imports are unsupported. None occur in the set.
  - Native `.mjs` / `type: module` files are transformed too. Node would import those natively, but native import
    cannot be per-session and collectable, and SourceTextModule duplicates bytecode.
- **`require()` of ESM with top-level await throws `ERR_REQUIRE_ASYNC_MODULE`** (`transpile-cache.mjs:110`), as in
  Node.
- **Native addons (`.node`) are shared**, so their state is process-wide. Examples: better-sqlite3, koffi, node-pty,
  sharp, tree-sitter-bash.
- **Raw CJS `import()` outside any session context** falls back to Node's shared instance and is counted in
  `stats.unsupported`. It was observed 0 times.
- **Code generated at runtime (`new Function`, `eval`, `vm.runInThisContext` in a dependency) compiles per instance**,
  for example ajv validators. It does not share bytecode.
- **Some CJS surfaces are approximations:**
  - `require.main` is `undefined`.
  - `module.children` and `module.parent` are not maintained.
  - `require.extensions` is the real `Module._extensions` (registering a loader affects nothing in the registry).
  - `require.resolve(x, {paths})` goes to Node.
- **Code outside the registry is not isolated.** Workers and child processes started from a file path load modules
  outside the registry; this is normal Node behavior, and those processes are isolated by being processes. The
  `signal-exit` listeners registered by Pi core's dependencies remain process-wide.
- **Stack traces point at babel output.** Line positions are those of the transformed code: `retainLines` is not set,
  and there are no source maps.

## Pi integration and the upstream hook

What works today with no Pi change (`session.mjs:27-60`):

1. Run `new DefaultPackageManager({cwd, agentDir, settingsManager, builtinExtensions}).resolve()` to get the enabled
   extension paths exactly as `DefaultResourceLoader.reload()` would (`core/resource-loader.js:373-440`).
2. Load each path to a factory with the per-session registry.
3. Pass `resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [...builtin:<name>], extensionFactories: [...builtInExtensions, ...{name: path, factory}] }`.
   `noExtensions` makes `reload()` keep only CLI paths (`:426`, `:522`), so Pi never file-loads the same paths.

Costs of this workaround:

- **`extension.path` changes.** It becomes `<inline:/abs/path>` (`loadExtensionFactories`, `resource-loader.js:893-912`).
  `registerFlag` and `registerShortcut` capture that string, and source info / settings keyed by path no longer match
  (`applyExtensionSourceInfo` `:721`).
- **Load order changes.** Inline factories load after every path-loaded extension, including `builtin:` ones.
- **`/reload` does not reload module state.** It reruns the same factory, so module state survives. A real reload
  needs a fresh registry, which only the host can do.
- **Package discovery runs twice.** `DefaultPackageManager.resolve()` runs once in Light and once inside Pi.

The cleanest fix is a one-option hook that replaces step 1 only:

```ts
// core/extensions/types.ts
export type ExtensionImporter = (resolvedPath: string, ctx: { cwd: string }) => Promise<ExtensionFactory | undefined>;

// ResourceLoaderOptions (core/resource-loader.js constructor, :258-300), threaded like eventBus:
importExtension?: ExtensionImporter;
```

- **`core/extensions/loader.js`**:
  - `loadExtensionModule(extensionPath, cacheToken, importExtension)` (`:487`): when `importExtension` is set, return
    `await importExtension(extensionPath, { cwd })` and skip jiti and the process-wide `extensionCache`. Everything
    after that (`typeof factory !== "function"`, `initializeExtension(factory, extensionPath, resolvedPath, …)` at
    `:535`) is unchanged, so `extension.path` and `resolvedPath` stay the real paths.
  - Thread the parameter through `loadExtension` (`:550`), `loadExtensionsInternal` (`:576`), and
    `loadExtensions` / `loadExtensionsCached` (`:601-604`).
- **`core/resource-loader.js`**: `loadExtensionPaths` (`:549`, `loadExtensionsCached(...)` at `:551`) and the pre-trust
  load at `:529` pass `this.importExtension`. `reload()` calls `options.onReload?.()` (or the host passes a new importer
  per reload) so the host can drop the session's registry before re-importing.
- **`createAgentSessionServices`** passes `resourceLoaderOptions.importExtension` through (`agent-session-services.js:63`).

With the hook, Light needs no `noExtensions`, no second package resolution, and no `<inline:…>` paths. Pi keeps its
ordering, source info, diagnostics, and `/reload`. The hook adds about 15 lines to Pi and changes no behavior when
unset.

## Reproduce

From `experiments/shared-isolate/` (Node 24.16.0 by absolute path; matrix adds the vm flags):

```
node matrix.mjs differential --eager --vm --out=results-vm
OUT=results-vm bash copies-memory.sh baseline; OUT=results-vm bash copies-memory.sh vm   # memory same 1 5 10 --eager x3
node matrix.mjs memory same 1 5 10 --eager --vm --share=zod,@modelcontextprotocol/sdk,ajv,ajv-formats,zod-to-json-schema,web-tree-sitter,pi-hashline-edit-pro/node_modules/web-tree-sitter,pi-lens/node_modules/web-tree-sitter --rep=N --out=results-vm
node matrix.mjs percopy --eager [--vm [--share=…]] --out=results-vm
node matrix.mjs churn 5 --eager --vm --out=results-vm
node matrix.mjs crosstalk eager --vm --heap --out=results-vm
node matrix.mjs crosstalk pkg:context-mode --vm --rep=N --out=results-vm
node copies-table.mjs results-vm
node --max-old-space-size=8192 statediff.mjs results-vm-snap/<percopy json>   # after percopy --snapshots=pkg
LIGHT_VM_CACHE=/tmp/light-vm-cache-selftest node --expose-gc --experimental-vm-modules --experimental-import-meta-resolve --no-warnings vm-loader-selftest.mjs
node --expose-gc --experimental-vm-modules bytecode-probe.mjs <module|module-cached|script|function>
```

The transform cache defaults to `/tmp/light-vm-cache`; set `LIGHT_VM_CACHE` to a fresh directory for a cold run.
Result JSON is committed under `experiments/shared-isolate/results-vm/` (all runs above) and `results-vm-snap/`
(the `--snapshots` percopy runs used by `statediff.mjs`; the snapshots themselves are deleted after diffing).
