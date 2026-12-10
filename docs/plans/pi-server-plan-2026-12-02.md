# Light plan, as of 2026-12-02

**Status: current.** This supersedes the host choice in [pi-server-implementation.md](pi-server-implementation.md)
(2026-12-01), which said one shared JavaScript isolate should never be the default and treated worker threads as
the first optimized host. Measurements since then reversed both. The rest of that document (boundaries, leases,
terminal protocol, nap contract, test harness, audit IDs) still applies unless a section below says otherwise.
[pi-server.md](pi-server.md) and [pi-server-audit.md](pi-server-audit.md) stay as the source map.

## Goal

The user runs many Pi agents at once and runs out of memory. Light hosts those sessions behind one Rust broker
(`lightd`) and client (`light`), so terminals can detach and reattach, and so many sessions cost much less than many
`pi` processes. Each session must behave like stock Pi 1.7.0 with the user's real extensions. Nobody chooses per
extension what is shared and what is copied: isolation has to hold by construction, because that is what makes it
releasable.

## Where things stand

Built and verified on branch `pi-server-build` (Port worktree `.port/trees/pi-server-build`):

| Piece | State | Evidence |
|---|---|---|
| Broker `lightd`, client `light` (new/list/attach/detach/nap/wake/kill, Ctrl-\ d) | works | `cargo test`; [parity-2026-12-01](../benchmarks/parity-2026-12-01.md) |
| Dedicated host (A): one Pi process per session on its own PTY. Opt-in since the shared host became the default (#17). | parity passed | 11/11 behaviour, 10/10 cell-for-cell screens, 3 rounds |
| Nap/wake on the dedicated host | works, but saves little with real extensions (2–7% of the tree) | [host-bakeoff-extensions](../benchmarks/host-bakeoff-extensions-2026-12-01.md) |
| Worker host (B): Node worker per session, ≤5 per shard, crash relaunch | parity passed, **not default** | saves nothing with real extensions (~200 MiB/session in both A and B) |
| Hibernate nap level | **rejected by the user**, code reverted | [host-bakeoff](../benchmarks/host-bakeoff-2026-12-01.md) |

Why A and B cost the same: each session gets its own V8 isolate and its own copy of every extension, and with the
user's extensions that copy is ~125–155 MiB. Only putting sessions in one isolate removes it. That is also the only
option that scales sublinearly with session count.

## What the measurements say about one shared isolate

| Question | Answer | Source |
|---|---|---|
| Is a shared isolate cheaper? | 10 sessions: stock 3041 MiB, shared 1240 (1077 after GC). ~6 MiB per extra session in the parent. | [children-footprint](../benchmarks/children-footprint-2026-12-02.md) |
| What is left after sharing the heap? | Children: ~770 MiB at N=10. Most of that is the `browse` MCP server pair (~60 MiB), which starts once per session. premind, pi-intercom and pi-sessions already run once per HOME. | same |
| Does it work with the user's extensions as-is? | Mostly, but with cross-talk: context-mode module state, pi-lens's console patch, claude-bridge `Symbol.for` keys, cwd/env/exit, Pi's single theme callback, Pi's extension cache. | [shared-isolate-compat](../benchmarks/shared-isolate-compat-2026-12-01.md) |
| Fix by copying node modules per session? | Isolates correctly but costs 65 MiB heap / 84 MiB footprint per session and leaks 62 MiB per closed session, because Node never unloads ESM. **Rejected.** | [shared-isolate-copies](../benchmarks/shared-isolate-copies-2026-12-02.md) |
| Fix with a per-session vm module loader? | **Yes.** 36/36 loader parity with Pi's own loader, all cross-talk checks pass, 0.5 MiB retained per close, ~29 MiB heap / 35 MiB footprint per session (22 / 29 with stateless libraries shared). | [shared-isolate-vm-loader](../benchmarks/shared-isolate-vm-loader-2026-12-02.md) |

Per-session cost with the vm loader is 5–7× the cross-talking baseline, but 6–7× cheaper than a stock process
(~225 MiB). It is still a fixed cost per session, so the asymptotic win comes from shared code, Pi core and Node
itself.

## Decisions

1. **Third host model `LIGHT_HOST_MODEL=shared`: many sessions in one Node process and one isolate**, no worker
   threads. The broker treats it like the worker model: shard processes speaking the same NDJSON control protocol
   (`host/worker-host.mjs`), so `src/broker/shard.rs` needs no protocol change. Default 10 sessions per shard.
   The shared host became the default (#17) once it met the gates below; status under the gates.
2. **Isolation by construction, not by list.** The user rejected blocking known-bad extensions, an
   engineer-chosen share/copy list, and a coverage-based classifier. Rule: Pi's own packages (`@earendil-works/*`)
   and Node native addons are shared. Node built-ins get per-session shims. Every other module gets a private
   instance per session. Stateless libraries (zod, ajv, MCP SDK) can be shared only by an explicit option, after
   checking each one.
3. **Code shared, state private.** The vm loader compiles each file once into a `vm.Script` (jiti's own transform,
   disk-cached) and evaluates it per session into a per-session module registry. `vm.SourceTextModule` is not used
   for code because it duplicates bytecode per instance (0.6 → 6.0 MiB at 1 → 10 copies).
4. **Hook Pi's loader at load time; don't fork Pi and don't wait for upstream.** A `module.registerHooks` (Node 24)
   load hook rewrites Pi's unbundled `dist/core/extensions/loader.js`. It inserts one line at the top of the
   non-exported `loadExtensionModule` (`loader.js:487`) that asks the host importer (via
   `globalThis[Symbol.for('light.extensionImporter')]`) for a factory, and returns early if it gets one. If the
   importer returns `undefined`, Pi's own jiti load and cache run unchanged. Before patching, the hook compares the
   whole original function with a stored preimage and refuses to start if Pi changed. Real paths, load order, trust
   gating and `/reload` stay Pi's.
   - Why not `noExtensions` + `extensionFactories` (the prototype's route): `extension.path` becomes
     `<inline:…>`, so flags, shortcuts and settings keyed by path stop matching. Inline factories also load after
     every path-loaded extension, which changes load order. And package discovery runs twice.
   - Why not upstream: the user decided the workaround has almost no downside. The fork branch
     `extension-importer-hook` on `jdtzmn/pi` (c72b8a8d3, `importExtension` option) is parked, not proposed.
   - Consequence: the shared host must drive Pi through unbundled `dist/main.js` `main()`, never `dist/bundle/*`,
     because the bundle inlines `loader.js`. The hooks must be registered before Pi is first imported.
5. **One AsyncLocalStorage store per session routes process-wide state:** `{ id, cwd, env, stdin, stdout, stderr,
   exit }`. `process.stdin/stdout/stderr` become getters, `process.env` a Proxy over the session's env,
   `process.cwd()` and `fs.writeSync(1|2)`/`tty.isatty` are routed through `host/session-shims.mjs`, and
   `process.exit` ends only that session. Each session's streams are created inside its `als.run` so async
   resources inherit the store; anything delivered from outside (control socket, resize) is wrapped in `als.run`.
6. **Closing a session releases everything it owned.** A resource ledger records timers, servers, listeners and
   children per session and drains them on close. The session's registry is dropped, and Pi's leftovers (runtime
   hooks, the theme-change callback) are released. Retained memory after close must stay ~0.5 MiB.
7. **Implementation goes through subagents** (the user's instruction), in disjoint file sets, committing per phase.

## Build order

Each phase gets its own tests and a commit. A phase starts only when the previous one is green.

1. **Done: two parallel streams.**
   - *Stream A, extension isolation* (`host/isolate/`): the load hook and preimage check, the vm loader, transpile
     cache, session globals and ledger, `index.mjs` exposing
     `installExtensionIsolation({ sessionOf, shared }) → { closeSession(sid) }`, and the differential test
     (522e23f, fb6cec9, 044fc9f).
   - *Stream B, shared host* (`host/shared-host.mjs`, Rust `Model::Shared`): ALS routing, stdio/env/exit/signals,
     the same control protocol as the worker host, `tests/broker.rs` parameterized for `shared`, and end-to-end tests
     (70ec1d9, 52cc7ae, ff279cb).
2. **Done: Integrate.** The shared host imports `installExtensionIsolation` statically before importing Pi, with no
   unisolated fallback (a405620). A test shows each session gets its own extension module state (58cc45a). Results
   are in `docs/benchmarks/parity-shared-2026-12-02.md`: on the final code (377bf4e), three consecutive rounds passed
   11/11 behaviour scenarios and 10/10 screens. Two earlier rounds on the same code each lost one behaviour cell to the
   5 s `session-start` wait while the shard was still cold. Two Light bugs were fixed: the client now retries a
   busy host control (fa6320e), and the broker serves clients while a shard starts instead of blocking (377bf4e).
   Still open: a cold shared shard loads Pi's unbundled `dist/` in 1–2.4 s (outliers up to 8.6 s under load), compared
   with 0.2–0.3 s for the bundle. Options are a prestarted shard or isolation against the bundle.
3. **Done: Real extensions through the real host.** `tests/real-extensions/` runs one scenario on stock Pi and
   through `lightd` (shared, one shard) with the user's extensions in a sandbox HOME: A and B in one cwd, C in another,
   registrations against stock, cross-talk markers, titles, a dialog, `/reload` in A while B is mid-turn, `/quit` A
   mid-turn, cwd/env, pi-lens, claude-bridge, leftover processes. Stock 34/34, light 46/46, no light-only failure.
   One Light bug fixed: `os.homedir`/`os.tmpdir` now follow the session's env (7b104c0). Open: `ask_user_question` is
   exempted, and the all-extensions variant fails the same 4 context-mode checks on stock and light. Report:
   `docs/benchmarks/real-extensions-shared-2026-12-02.md`.
4. **Benchmark against dedicated and stock**, whole-tree `phys_footprint` including children, N = 1/5/10 (the
   machine can't take 50+ yet), awake and after close/churn. Report startup times (cold and warm transform cache)
   and other sessions' key-to-paint while one session starts.
5. **Nap on the shared host.** Same contract as the dedicated host: the renderer is dropped, the agent keeps running.
6. **Hardening before it becomes the default:** a Pi upgrade gate (preimage check + differential test + screen
   parity on every Pi bump), crash blast radius (a shared-host crash relaunches its sessions via `--session`, as
   the worker host does), and the open questions below.

## Gates for making `shared` the default

- Parity: same pass rate as the dedicated host on the behaviour and screen suites.
- Isolation: zero cross-talk findings with the user's real extensions; the differential test passes on the pinned
  Pi.
- Memory: at least 2× lower whole-tree footprint than dedicated at 10 sessions with real extensions (measured so
  far: ~2.5× with the cross-talking host; it needs re-measuring with the vm loader).
- Latency: other sessions' p99 key-to-paint under 100 ms while a session starts or wakes.
- Churn: retained memory per closed session stays under ~1 MiB.

Status when the default flipped (#17):

- Parity: met. Same 46/46 pass on the real-extensions run as dedicated, and the harness suites run on the default
  in CI (`docs/benchmarks/parity-shared-2026-12-02.md`, `docs/benchmarks/real-extensions-shared-2026-12-02.md`).
- Isolation: met. 0 light-only failures with the real extensions.
- Memory: met. 813 MiB vs 2,445 MiB at 10 sessions with 10 extensions (3.0×; `benchmarks/bench.py`, 2026-12-10).
- Latency: **not met.** Same run, load average ~7: while a session starts, p99 106 ms on shared against 44 ms on
  dedicated; while one wakes, p99 161 ms against 25 ms (wake median 152 ms against 19 ms). A neighbour's start or
  wake holds the shard's JS thread. Shipped as a known limitation (#127), documented in the README.
- Churn: met with #123 (#50) merged: +1.1 MiB per close with 10 extensions, measured on that PR's branch, against
  +22 MiB before it. Not re-run for #17.

## Open questions and risks

- **Startup.** The first session takes 3–5 s with a warm transform cache and 31 s cold. Later sessions take ~0.5 s.
  Options: warm the cache at install or Pi bump, and don't block other sessions' input while transforming.
- **`/reload` (resolved).** Stock Pi only partly resets module state. `/reload` calls `clearExtensionCache()`
  (`core/resource-loader.js:372-376`, `core/extensions/loader.js:94-98`). jiti (`moduleCache: false`) then
  re-evaluates the files it transforms (TS, ESM-syntax `.js`). Node keeps the files it loads natively (`.mjs`,
  CommonJS, `type: module` `.js`, `node_modules` packages) for the life of the process, so their state survives.
  Stock also never stops the old generation's timers or listeners. Light used to keep every module for the whole
  session, so `.ts` state survived `/reload`. Now the session registry keeps native-format files for the
  session's lifetime. Transformed files are scoped to one extension load. Pi's factory cache is kept per session,
  and `clearExtensionCache` is patched to clear only the reloading session's cache. Old-generation resources stay
  alive as in stock, and the ledger releases them when the session ends. `host/test/isolate-reload.test.mjs` runs
  the same `/reload` scenario in stock Pi and in a shared-host session and asserts the results match. It also
  checks that another session is unaffected.
- **Synchronous work blocks every session.** `spawnSync`, large sync fs and CPU-heavy extensions stall the whole
  isolate. Not measured with real extensions yet. This is the main argument left for dedicated or worker fallback.
- **`/dev/tty`, process-group signals** can't be routed per session. Decide whether to ignore them with a
  per-session warning, or move the session to a dedicated host. A list-based block is off the table.
  `process.chdir` is routed per session since #8, and relative paths in extensions' `fs` calls follow it.
- **Two context-injection misses** in the eager set came from Pi's `before_agent_start` queueing window
  (`core/agent-session.js:1490-1494`), not from cross-talk. They need a repro against stock Pi.
- **Per-session `browse` MCP** (~60 MiB per session) is now the biggest per-session cost. Sharing it needs isolated
  credentials, browser state and cancellation (m-c in the implementation plan). It is not in scope yet.
- **`--share` list**: each stateless library proposed for sharing needs its own check. It is off by default.
- **Residual bytecode growth**: 0.4 MiB per session, probably `new Function` code (ajv validators). Not verified.
