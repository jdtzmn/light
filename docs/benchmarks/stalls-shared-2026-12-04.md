# One session's synchronous work in the shared host, 2026-12-04

[#9](https://github.com/jdtzmn/light/issues/9): the shared host runs many Pi sessions on one Node thread, so an
extension that does synchronous work in one session freezes every session on the shard. This report measures how
long the other sessions wait, and describes how the shared host now detects and names the session and extension
that held the loop.

## Detection

`host/stall-watch.mjs`, started by `host/shared-host.mjs`:

- The main thread bumps a `SharedArrayBuffer` heartbeat every 20 ms. A watchdog worker thread polls it.
- When the heartbeat stops for 100 ms, the worker connects `node:inspector` to the main thread and evaluates a sample
  hook there. V8 runs it at the next interrupt check, inside the blocking code, so the hook sees that code's
  `AsyncLocalStorage` store (the session, from `host/session-shims.mjs`) and its stack. A blocking native call
  (`spawnSync`, a sync fs call) is sampled when it returns to its JavaScript caller; every `spawnSync`/`execSync`
  in the shared host goes through the session shims' JavaScript wrappers, so these are covered too.
- The stack is mapped to an extension by `host/isolate/vm-loader.mjs`, which records the extension that owns every
  module file it evaluates; a stall while a module is being compiled or evaluated (a cold import) is blamed on the
  extension that imported it. The innermost extension frame gives `file:line`.
- When the loop comes back, the main thread measures the stall (wall and thread CPU time) and reports it with the
  sample. Nothing runs per callback or per promise: the inspector is touched only while the loop is already
  stalled.
- Without the inspector (for example under `--permission` without `--allow-inspector`), stalls are still detected
  and logged without attribution; the host logs once why.

## What the user sees

| where | when | what |
|---|---|---|
| `lightd.log` | every stall ≥ 100 ms | `shared-host: event loop blocked 612 ms (598 ms cpu) by extension pi-foo in session hQJyV8c-4 at ~/x/index.ts:16; 2 other session(s) waited` |
| the offending session's screen | an extension stalled ≥ 250 ms while other sessions were live; at most once per extension per session every 5 minutes | `Warning: extension pi-foo blocked the shared Light host for 612 ms, freezing 2 other session(s).` (the controller's notice path, held while the session is napped) |
| `light status` / `light ls --json` | after the session's first stall | `"blocked": {"count": 3, "worstMs": 612, "last": {"ms": 612, "extension": "pi-foo", "at": "~/x/index.ts:16"}}` |

The extension is named by its npm package, else by its entry path with the home directory as `~`. Stalls in Pi
itself (no extension frame) are logged as `by Pi in session …` and not shown in the session: the user can't act on
them. Tested by `host/test/stall.test.mjs` (a fixture extension's `/block` command: log line with the fixture's
name, session and line; warning in the offender only; `blocked` in status; no warning with no other sessions; the
no-inspector fallback) and `tests/broker.rs` (`shared_host_reports_a_session_that_blocks_its_shard`).

The watchdog costs one worker thread per shard: an idle shard's `phys_footprint` was 163.7 MiB with it and
154.3 MiB without (mean of three each, load average 63–67), about 9.4 MiB per shard. With the default 50
sessions per shard that is under 0.2 MiB per session.

## Measurement

`benchmarks/stalls.py` (see `benchmarks/README.md`): per host model, an offender and a victim session with
`benchmarks/blocker.mjs` loaded. A typist sends keys to the victim throughout and records each key's
`send-keys`-to-paint time, as `bench.py` does. After a quiet baseline window, the offender runs `/stall <kind>`
10 times per kind, 0.5 s apart:

- `cpu 300`: a 300 ms busy loop;
- `spawn 300`: `spawnSync('/bin/sleep', ['0.3'])`;
- `fs 512`: write 512 MiB in 1 MiB `writeSync` chunks, `fsync`, read it back with `readFileSync`, delete it;
- `import 1024`: write a fresh 1 MiB ES module of distinct functions and `await import()` it.

RESULTS

## Findings

- With a dedicated host, the victim doesn't notice: its key-to-paint stays at baseline whatever the other session
  does. With the shared host, every stall is added in full to the victim's p99. The 100 ms gate from
  `docs/plans/pi-server-plan-2026-12-02.md` fails for any synchronous work longer than about 100 ms, which is the
  expected result: nothing in a single-threaded host can preempt it.
- Attribution named `blocker.mjs`, the offender's session and the blocking line for every stall in every kind.
- **A cold import is far worse in the shared host than in a dedicated one.** In a smoke run (2 rounds, load average
  42–86) importing a 4 MiB module took the offender a median 305 ms with a dedicated host and 10.7 s with the
  shared host (9 s of it CPU), and the victim waited 13.7 s. The shared host evaluates extension modules through
  its vm-loader, which runs every ES module through jiti's Babel transform (`host/isolate/transpile-cache.mjs`)
  where Node would parse it natively and lazily. The transform cache makes a second load cheap, but a first load of
  a large dependency stalls the whole shard. This is the largest stall source found, and it is Light's own cost,
  not the extension's: [#56](https://github.com/jdtzmn/light/issues/56).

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

- An OS-descheduled thread (wall time far above CPU time, as on a loaded machine) is blamed on whatever code
  resumed first; the log line's CPU time shows when that happened.
- A native call that blocks and then returns straight into Pi or Node internals with no extension frame left on the
  stack is attributed to its session only.
- Latency numbers move with machine load; each row records the load average next to it.
