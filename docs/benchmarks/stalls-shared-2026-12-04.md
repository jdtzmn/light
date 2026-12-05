# One session's synchronous work in the shared host, 2026-12-04

[#9](https://github.com/jdtzmn/light/issues/9): the shared host runs many Pi sessions on one Node thread, so an
extension that does synchronous work in one session freezes every session on the shard. This report measures how
long the other sessions wait, and describes how the shared host now detects and names the session and extension
that held the loop.

## Detection

`host/stall-watch.mjs`, started by `host/shared-host.mjs`:

- The main thread bumps a `SharedArrayBuffer` heartbeat every 50 ms. A watchdog worker thread polls it every 25 ms.
- When the heartbeat stops for 100 ms, the worker connects `node:inspector` to the main thread and evaluates a sample
  hook there, and again every 100 ms while the stall lasts, but only once the last sample has answered. V8 runs it
  at the next interrupt check, inside the blocking code, so the hook sees that code's `AsyncLocalStorage` store (the
  session, from `host/session-shims.mjs`) and its stack. A blocking native call (`spawnSync`, a sync fs call) can't
  answer until it returns to JavaScript, so it answers exactly one sample however long it blocks; requests queued
  behind it would all answer at the same instant and agree trivially. Every `spawnSync`/`execSync` in the shared
  host goes through the session shims' JavaScript wrappers, so the sample lands in the caller. Each sample is
  tagged with the heartbeat tick it was taken in, so a late one never lands in the next stall, and one less than
  50 ms after the last is dropped as the same moment.
- The stack is mapped to an extension by `host/isolate/vm-loader.mjs`, which records every extension whose load
  reached each module file, including a load that found the module already evaluated (a session evaluates CommonJS
  once, so the second extension to `require` a package gets the first one's copy); the new owner is passed down
  that module's dependencies. The extension is the one that owns the innermost frame's file alone; a dependency
  several extensions share (one hoisted `zod`) names none of them, and the next frame out decides. A stall while a
  module is being compiled or evaluated (a cold import) is blamed on the extension that imported it. The innermost
  frame in any extension's file, shared or not, gives `file:line`.
- When the loop comes back, the main thread measures the stall (wall and thread CPU time) and reports it with its
  samples. It is blamed on a session and extension only when two or more samples agree on them, ahead of any other
  answer. Samples that disagree (many short callbacks from several sessions that add up to one stall) are logged as
  mixed and blamed on nobody. Nothing runs per callback or per promise: the inspector is touched only while the
  loop is already stalled.
- Without the inspector (for example under `--permission` without `--allow-inspector`), stalls are still detected
  and logged without attribution, with a line saying why. A sample hook that throws is logged as such, apart from
  connection failures.

## What the user sees

| where | when | what |
|---|---|---|
| `lightd.log` | every stall ≥ 100 ms; after the first line, repeats of one cause (session and extension) are folded into a count a minute | `shared-host: event loop blocked 612 ms (598 ms cpu) by extension pi-foo in session hQJyV8c-4 at ~/x/index.ts:16; 2 other session(s) waited`, then `shared-host: event loop blocked by extension pi-foo in session hQJyV8c-4: 4 more in the last 60 s, worst 640 ms` |
| the offending session's screen | an extension stalled ≥ 250 ms, two or more samples agree on it (so never a single blocking native call), and another awake session froze; never for a stall over 5 s whose thread ran for under a quarter of it (a suspended process or laptop, a debugger pause); at most once per extension per session every 5 minutes | `Warning: extension pi-foo blocked the shared Light host for 612 ms, freezing 2 other session(s).` (the controller's notice path, held while the session is napped) |
| `light status` / `light ls --json` | after the session's first stall | `"blocked": {"count": 3, "worstMs": 612, "last": {"ms": 612, "extension": "pi-foo", "at": "~/x/index.ts:16"}}` |

The extension is named by its npm package, else by its entry path with the home directory as `~`. Stalls in Pi
itself (no extension frame) are logged as `by Pi in session …` and not shown in the session: the user can't act on
them. Tested by `host/test/stall.test.mjs` (a fixture extension's `/block` command in a CommonJS dependency another
extension loaded first, in another session and in the same one: log line naming the fixture, session and line;
warning in the offender only; one sample for a `spawnSync`;
`blocked` in status; no warning with no other sessions; how samples vote; the no-inspector fallback) and `tests/broker.rs` (`shared_host_reports_a_session_that_blocks_its_shard`).

The watchdog costs one worker thread per shard: an idle shard's `phys_footprint` was 163.0 MiB with it and
152.3 MiB without (mean of three each, load average 25–29), about 11 MiB per shard, and its idle CPU use was
6.9 ms/s against 2.8 ms/s. With the default 50 sessions per shard that is about 0.2 MiB per session.

## Measurement

`benchmarks/stalls.py` (see `benchmarks/README.md`): per host model, an offender and a victim session with
`benchmarks/blocker.mjs` loaded. A typist sends keys to the victim throughout and records each key's
`send-keys`-to-paint time, as `bench.py` does. After a quiet baseline window, the offender runs `/stall <kind>`
10 times per kind, 0.5 s apart:

- `cpu 300`: a 300 ms busy loop;
- `spawn 300`: `spawnSync('/bin/sleep', ['0.3'])`;
- `fs 512`: write 512 MiB in 1 MiB `writeSync` chunks, `fsync`, read it back with `readFileSync`, delete it;
- `import 1024`: write a fresh 1 MiB ES module of distinct functions and `await import()` it.

## Results

Light 81add17 (the detector as merged here), Pi 1.7.0, Node 24.16.0, MacBookPro18,2 (10 CPUs), 2026-12-04
14:32–14:36 local. The machine was busy with other agents' work throughout, at a **load average of 36–42** (figures
next to each row). The baseline rows (no work in the offender) show the noise floor that load puts under every
number: p99 319 ms on the dedicated host and 140 ms on the shared one, so only the difference from baseline means
anything. Raw samples: `benchmarks/results/2026-12-04-stalls-round2.json`.

| host | work | offender ms (median) | victim keys | p50 | p99 | max | p99 < 100 ms | log lines | stalls on offender | load avg |
|---|---|--:|--:|--:|--:|--:|---|--:|--:|---|
| dedicated | baseline | – | 105 | 62 | 319 | 408 | **fail** | – | – | 41.27 50.17 45.5 |
| dedicated | cpu | 441 | 89 | 97 | 376 | 381 | **fail** | – | – | 42.15 50.05 45.51 |
| dedicated | spawn | 374 | 123 | 53 | 277 | 540 | **fail** | – | – | 40.87 49.39 45.35 |
| dedicated | fs | 3,419 | 720 | 39 | 223 | 264 | **fail** | – | – | 42.02 48.47 45.19 |
| dedicated | import | 663 | 196 | 41 | 262 | 323 | **fail** | – | – | 40.56 47.8 45.01 |
| shared | baseline | – | 236 | 30 | 140 | 197 | **fail** | 0 | 0 | 40.33 47.18 44.86 |
| shared | cpu | 358 | 126 | 34 | 385 | 409 | **fail** | 1 | 10 (blocker.mjs) | 39.65 46.84 44.77 |
| shared | spawn | 342 | 180 | 25 | 339 | 367 | **fail** | 0 | 10 (blocker.mjs) | 37.91 46.36 44.61 |
| shared | fs | 3,276 | 160 | 28 | 3,498 | 3,897 | **fail** | 0 | 10 (blocker.mjs) | 35.94 44.78 44.11 |
| shared | import | 2,069 | 141 | 30 | 2,555 | 2,838 | **fail** | 3 | 10 (blocker.mjs) | 37.61 44.46 44.02 |

Victim key-to-paint in ms. "Offender ms" is the offender's own `/stall` command, Enter to its marker painted. "Log
lines" counts `lightd.log` lines that started in each window: repeats of one cause are folded into a count once a
minute, so most stalls appear in a later `N more in the last 60 s` line. "Stalls on offender" is the offender
session's `blocked.count` from `light status` over the window, and which extension its last stall named.

An earlier run of the first version of the detector (ad93a74, one sample per stall, load average 63–69,
`benchmarks/results/2026-12-04-stalls.json`) gave the same picture: shared victim p99 402 ms (cpu), 372 ms
(spawn), 1,281 ms (fs) and 4,522 ms (import) against a 189 ms baseline, and a dedicated victim within its 176 ms
baseline noise.

## Findings

- With a dedicated host the victim stays within its baseline noise (p99 223–376 ms against a 319 ms baseline)
  whatever the other session does. With the shared host every stall lands on the victim in full: p99 385 ms for a
  300 ms CPU loop, 339 ms for a 300 ms `spawnSync`, 3,498 ms for the file work (the disk was slow during this run:
  the same work took the offender 3.3–3.4 s on both hosts) and 2,555 ms for the cold import. Nothing in a
  single-threaded host can preempt synchronous work, so the 100 ms gate from `docs/plans/pi-server-plan-2026-12-02.md`
  cannot hold for any extension that does more than about 100 ms of it; detecting and naming the offender is what
  the shared host can do.
- All 40 stalls the work caused were counted on the offender session, and every log line about them, the folded
  count included, named `blocker.mjs`, with the blocking line (`blocker.mjs:16` for the CPU loop, `:44` for the
  import). One more stall (154 ms) during the import rounds had no JavaScript on the stack and no session, and was
  logged as `by unknown code; 2 other session(s) waited`: most likely a garbage collection after the transforms.
- **A cold import is far worse in the shared host than in a dedicated one.** Importing a fresh 1 MiB module took
  the offender a median 663 ms with a dedicated host and 2,069 ms with the shared host (about 2 s of it CPU). In a
  smoke run (2 rounds, load average 42–86) a 4 MiB module took 305 ms and 10.7 s, and the victim waited 13.7 s. The
  shared host evaluates extension modules through its vm-loader, which runs every ES module through jiti's Babel
  transform (`host/isolate/transpile-cache.mjs`), where Node would parse it natively and lazily. The transform
  cache makes a second load cheap, but a first load of a large dependency stalls the whole shard. This is the
  largest stall source found, and it is Light's own cost, not the extension's:
  [#56](https://github.com/jdtzmn/light/issues/56).

## Recommendation: repeat offenders

Don't build this until a real extension shows up in the stall log often; the log and `blocked` tally above are what
would show it. When it does:

- Keep the decision in `lightd`, from measurements, never from a list of extension names. The broker already gets
  each session's `blocked` tally through `status`; aggregate it per extension across sessions (count of stalls
  ≥ 250 ms and total stalled time over a sliding window, say 3 stalls or 2 s within 10 minutes).
- Act on placement, not on running sessions. A live Pi session can't move between processes without a relaunch,
  so an extension over budget makes `lightd` place *new* sessions that load it on a dedicated host (a per-session
  host model chosen at spawn in `src/broker/shard.rs`); sessions already running keep their shard, and the notice
  could tell the user that restarting the session moves it off the shared host.
- Let the budget decay, so an extension that stops stalling (fixed, or the stall was a one-off cold import) goes
  back to the shared host.
- Fix the cold-import transform cost ([#56](https://github.com/jdtzmn/light/issues/56)) first: it would otherwise
  make every extension with a large dependency look like a repeat offender on its first load in each fresh cache.

## Limits

- A stall shorter than about 200 ms gets one sample: it is logged with that sample's session and extension, but
  never warned about.
- A long blocking native call (`spawnSync`, `execSync`, one big sync read or write) answers one sample, so it is
  logged and counted in `light status` but never warned about in the session. This is deliberate: the alternative
  is counting samples that queued behind the call as votes, which agree trivially, and which land in whatever code
  runs after the call when its caller has no interrupt check left (in a trial run, up to 14 such samples in Pi's
  frames outvoted 3–10 real ones from the blocking extension). Several sync calls in a row (the file-I/O rounds
  below) answer a sample each and are confirmed.
- A thread the OS did not schedule (wall time far above CPU time, as on a loaded machine) is blamed on whatever code
  resumed first, when its samples agree; the log line's CPU time shows when that happened. When the whole process
  is suspended (SIGSTOP, a sleeping laptop) the watchdog stops too, so samples taken before the pause agree on a
  stall whose length nobody caused; a debugger pause answers samples from the paused frame. Either way the thread
  hardly ran, so a stall over 5 s with under a quarter of it in CPU time is never warned about.
- A native call that blocks and then returns straight into Pi or Node internals with no extension frame left on the
  stack is attributed to its session only.
- Garbage collection pauses have no JavaScript stack or session to blame and are logged as `unknown code`; one that
  lands inside a sampled stall delays that sample to whatever runs after it.
- A stall entirely inside a dependency that several extensions share, called from Pi rather than from an extension
  frame, names no extension.
- Latency numbers move with machine load; each row records the load average next to it.
