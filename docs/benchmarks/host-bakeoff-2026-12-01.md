# Host memory bake-off, 2026-12-01

Phase 1 of `docs/plans/pi-server-implementation.md`: measure the host models
before the broker commits to one.

**Recommendation.** Keep the dedicated host (A) as the only host the broker
runs. Do not promote the worker host (B): it misses the 2× idle budget.

**Decision (2026-12-01): hibernate (C) is not adopted.** The user declined it.
Its code was reverted. The measurements below are kept for the record. Plain
nap is the only nap level.

| Budget (phase 6) | A dedicated | B worker per session | C hibernate |
|---|---|---|---|
| ≥ 2× lower idle footprint than dedicated | baseline | **missed**: 1.6× napped, 1.4× woken at 20 | **met**: 0 MiB per hibernated slot |
| other sessions' key-to-paint p99 < 100 ms | met (max 62 ms) | met (max 65 ms) | met (measured on A) |
| zero isolation regressions | baseline | **regresses**: shared fate, process-wide signals, cwd and exit | none: same process per session |
| wake cost | 28 ms p50 repaint (empty) | similar to A | 0.8–1.1 s p50, 2.0–4.5 s p99 |

## Setup

- Apple M1 Max, 10 cores, 32 GiB, macOS 25.6. Swap was already 8.3 of 9.2 GB
  in use before the runs, so absolute numbers carry GC and paging noise.
- Node 24.16.0, Pi 1.7.0 (`host/node_modules`), fixture provider
  `tests/fixtures/provider.mjs` (`--provider light-fixture --model synthetic-v1`),
  sandboxed sessions from `tests/harness/sandbox.mjs` (fullscreen profile).
- Memory is the whole process tree (the host and all its descendants): RSS
  summed from `ps`, and `phys_footprint` summed from `/usr/bin/footprint`.
  Footprint is the number that counts. RSS double-counts the shared Node and
  library pages of separate processes.
- "empty": a fresh session. "2m": a seeded 2 MiB transcript, about eight
  `fixture long` turns.
- Scenario (`experiments/hosts/benchmark.mjs`) for each N: start N sessions,
  let them settle, and measure **awake**. Nap N−1 sessions while a probe
  session stays awake, and measure **napped**. Wake every session, let it
  settle, and measure **woken**, the steady awake state after one nap and wake
  cycle.
- Key-to-paint: the time from a keystroke written to the probe until it appears
  on the probe's headless xterm screen. There are 200 keys per phase. The
  phases are **idle**, **wake** (the other sessions wake and nap one by one)
  and **start** (a new session launches). Polling happens every 15 ms, so
  values are upper bounds with a floor of about 16 ms.
- Three full repetitions. The tables show medians, except p99, which is the
  maximum over the repetitions. Raw data was in
  `/tmp/bakeoff-20261201/matrix-{1,2,3}.jsonl`. To reproduce, run
  `experiments/hosts/benchmark.mjs --sizes 1,5,10,20 --transcript both --keys 200 --settle 3000`
  three times, then pass the outputs to `summarize.mjs`.

## A vs B: measured

"napped/session" is the napped total divided by N. For B, the worker host's own
13 MiB baseline is subtracted first.

### Empty sessions (MiB phys_footprint, whole tree)

| N | model | awake | napped | woken | napped/session | RSS napped | p99 idle | p99 wake | p99 start |
|---|---|---|---|---|---|---|---|---|---|
| 1 | dedicated | 91 | 102 | 77 | 102 | 144 | 34 | – | 43 |
| 1 | worker | 104 | 112 | 87 | 99 | 151 | 65 | – | 64 |
| 5 | dedicated | 468 | 375 | 379 | 75 | 597 | 44 | 47 | 62 |
| 5 | worker | 409 | 336 | 320 | 65 | 363 | 63 | 48 | 22 |
| 10 | dedicated | 940 | 748 | 748 | 75 | 1190 | 41 | 49 | 40 |
| 10 | worker | 684 | 515 | 498 | 50 | 533 | 39 | 45 | 46 |
| 20 | dedicated | 1865 | 1496 | 1311 | 75 | 2388 | 34 | 47 | 21 |
| 20 | worker | 1292 | 912 | 910 | 45 | 920 | 44 | 34 | 48 |

### 2 MiB transcript (MiB phys_footprint, whole tree)

| N | model | awake | napped | woken | napped/session | RSS napped | p99 idle | p99 wake | p99 start |
|---|---|---|---|---|---|---|---|---|---|
| 1 | dedicated | 171 | 214 | 186 | 214 | 244 | 58 | – | 18 |
| 1 | worker | 171 | 192 | 192 | 179 | 220 | 58 | – | 44 |
| 5 | dedicated | 821 | 513 | 654 | 103 | 711 | 52 | 55 | 17 |
| 5 | worker | 719 | 395 | 517 | 76 | 415 | 52 | 32 | 29 |
| 10 | dedicated | 1628 | 944 | 1184 | 94 | 1356 | 42 | 23 | 34 |
| 10 | worker | 1351 | 636 | 866 | 62 | 650 | 47 | 30 | 17 |
| 20 | dedicated | 3218 | 1699 | 2167 | 85 | 2532 | 48 | 17 | 20 |
| 20 | worker | 2608 | 1040 | 1522 | 51 | 1052 | 43 | 17 | 18 |

Worker over dedicated, by footprint:

| | N=10 empty | N=10 2m | N=20 empty | N=20 2m |
|---|---|---|---|---|
| napped | 1.45× | 1.48× | 1.64× | 1.63× |
| woken | 1.50× | 1.37× | 1.44× | 1.42× |
| awake | 1.37× | 1.21× | 1.44× | 1.23× |

What the numbers say:

- **The worker host alone costs 13 MiB of footprint (about 48 MiB RSS).** Each
  worker still pays for its own V8 isolate, heap and copy of Pi's module graph,
  about 45–65 MiB napped. Only Node's native core and the code pages are
  shared, so B saves a constant 25–35 MiB per session, not a multiple.
- **The ratio grows slowly with N** (1.45× at 10, 1.64× at 20) and the slope
  is flattening. At 50 slots, the per-session figures extrapolate to about
  75–85 MiB per napped dedicated slot against about 45–50 MiB per napped
  worker, roughly 1.7×. 50 slots were not measured directly.
- **RSS overstates the win.** B's RSS is 2.4–2.6× lower at N=20, but most of
  that is shared Node pages that RSS counts once per process.
  `phys_footprint` does not double-count them.
- **Napping is worth about 20% at N≥5**, not the 2 MiB that one host showed in
  isolation. The single-host number was dominated by GC timing. At N=1, napped
  reads higher than awake because of that same noise.
- **Terminating idle workers does not help.** `experiments/hosts/worker-release.mjs`
  started 20 workers (959 MiB), quit 19 (663 MiB) and refilled to 20
  (967 MiB). An earlier run at 10 gave 588 → 458 → 649. The process keeps the
  memory of a terminated isolate and reuses it but never returns it. Only
  process exit frees it.
- **Semi-space tuning is not a substitute.** `--max-semi-space-size=1` at N=5
  (empty) cut the awake footprint (dedicated 476 → 377, worker 369 → 312), but
  left napped and woken flat (dedicated 393 → 365, worker 292 → 294).
- **Responsiveness is fine for both.** Every p99 is under 100 ms: the worst
  was 65 ms (B, idle, N=1) and the worst for A was 62 ms. B's workers share one
  event loop for control and relay, yet starting a session next to 19 others
  stayed at 48 ms.

## C hibernate: measured

`experiments/hosts/hibernate.mjs`, 10 rounds per transcript size, on one
dedicated host with `LIGHT_NAP=hibernate`:

| | empty | 2 MiB transcript |
|---|---|---|
| footprint awake → hibernated | 92 → 0 MiB | 166 → 0 MiB |
| nap request → process exit, p50 / p99 | 81 / 547 ms | 80 / 517 ms |
| relaunch → first output, p50 / p99 | 719 / 1936 ms | 764 / 4097 ms |
| relaunch → transcript painted, p50 / p99 | 767 / 1983 ms | 982 / 4353 ms |
| relaunch → control reports awake, p50 / p99 | 785 / 2013 ms | 1079 / 4511 ms |
| plain nap → wake repaint, p50 / p99 (comparison) | 28 / 33 ms | 162 / 228 ms |

A hibernated slot uses no host memory, so the idle footprint scales with the
sessions actually awake. With 20 slots and one awake, the tree holds about
92–166 MiB, against 1496–1699 MiB for 20 napped dedicated hosts: 9–16×. The
cost is wake latency. That is a cold Pi start plus a transcript replay, about
1 s typically and up to 4.5 s on this loaded machine. A plain nap repaints in
under 0.25 s. Hibernation should therefore be an idle policy, not what every
detach does.

### What hibernation loses

The relaunched process is a fresh `pi --session <file>`, so it keeps what is
in the session JSONL and loses everything else:

- **Extension in-memory state.** Module-level variables, timers, watchers,
  footer and status widgets, and custom UI state set at runtime are all lost.
  Extensions get `session_shutdown` before exit and a fresh `session_start` on
  relaunch, so anything worth keeping must be persisted, for example with
  `appendEntry`.
- **MCP connections.** Pi's built-in MCP clients and any server registered
  with `registerMcpServer` are closed. They reconnect on `session_start`,
  which adds handshake time to the wake. Server-side session state (stdio
  server processes, remote session ids) is lost.
- **Detached and background children.** Pi's `killTrackedDetachedChildren`
  runs during shutdown, so background bash jobs started from the session die.
- **Transient screen content.** The redraw rebuilds the chat from the
  transcript, as a plain wake does. Anything never written to the JSONL is
  gone: notifications, status-line messages, the startup header and warnings
  (shown again fresh), and the expanded or collapsed state of tool output.
  The client terminal's own scrollback is unaffected.
- **Editor history.** It is rebuilt from the user messages in the transcript
  (`populateHistory`). Entries that were recalled but never sent are lost.
- **Process identity.** There is a new pid, a fresh environment from the
  launch spec, and new HTTP keep-alive sockets. Auth is re-read from the agent
  directory. Provider-side prompt caches are unaffected.
- **Not verified: CLI overrides on relaunch.** If the original argv carried
  `--model` or `--thinking`, a relaunch with the same argv may override a
  model or thinking level chosen later with `/model`. The broker should strip
  these flags, or the host should report the current values (see below).

Hibernation is refused, and the host stays plainly napped, when it would lose
work. The reply then carries `renderer: "napped"` and a `reason`:

- activity is not idle: `session is working`, `session is blocked` (a held
  dialog) or `session is error`
- the session is streaming, compacting, running bash or retrying: `session is busy`
- steering or follow-up messages are queued: `messages are queued`
- the editor holds text: `editor holds a draft`
- the session file does not exist yet: `session is not on disk yet` (Pi only
  writes the file after the first message)

Napping a napped host again retries hibernation, so the broker can ask
periodically.

## What was built

- `host/worker-host.mjs` and `host/worker-session.mjs`: a complete B host,
  kept as an experiment. It is not the default and is not wired into the
  broker. It runs one Worker per session with the worker's own stdio decorated
  as a TTY. Pi's `cli.js` runs unchanged inside the worker, and the shared
  `HostController` handles nap and wake. The control socket is NDJSON with
  ops `spawn`, `attach` (the connection becomes the raw terminal), `resize`,
  `status`, `redraw`, `nap`, `wake`, `focus`, `quit`, `wait` and `list`. The
  storage lease is taken on the host thread, because `acquireSlotLease`
  refuses to run off the main thread. Tests are in `host/test/worker.test.mjs`
  and `host/test/worker-helpers.mjs`.
- `host/controller.mjs`: `LIGHT_NAP=hibernate` adds a hibernate level to nap
  in the dedicated host. A hibernating host replies
  `{ok, renderer: "hibernated", activity, session: "<jsonl path>"}`, runs Pi's
  normal shutdown (extensions get `session_shutdown`, and the transcript is
  already written synchronously) and exits with code **75**
  (`HIBERNATED_EXIT`, EX_TEMPFAIL). `wake` on a hibernated host is refused
  with `hibernated; relaunch with --session`. Without the variable, behaviour
  is unchanged. Tests are in `host/test/hibernate.test.mjs`.
- `experiments/hosts/`: `benchmark.mjs` (the A/B matrix), `hibernate.mjs`
  (C wake latency), `worker-release.mjs` (worker termination) and
  `summarize.mjs` (median tables).

## Broker changes needed for C (`src/`, not edited)

1. **Opt in per host.** `Host::command` (`src/broker/host.rs`) sets
   `LIGHT_NAP=hibernate` when the broker's hibernate policy is on.
2. **Keep the launch spec.** `create()` currently consumes the `Launch`
   (`cwd`, `env`, `argv`, `size`). `Session` must keep it, together with the
   `session` path from the last hibernated reply.
3. **Policy.** With `LIGHT_NAP=hibernate`, every `nap` hibernates when
   nothing is held. A host that refuses stays napped and reports a `reason`,
   and the broker retries on its next idle tick. To hibernate only after a
   detached session has been idle for some minutes, while still taking the
   plain-nap saving on detach, the broker must defer the hibernating nap. The
   smallest controller change for that is a per-request level,
   `{op:"nap", level:"hibernate"}`, which would replace the environment
   variable. That is a follow-up and is not built.
4. **Exit handling.** In `supervise()`, a PTY exit with code 75 while the last
   control reply was `hibernated` must not call `finish()`. Drop the PTY,
   writer and input task, remove the stale control socket, and keep the slot
   in a `Hibernated` state that `list` and `Info` show. The client receives no
   `exit`. Exit code 75 also settles the race where the PTY exit is seen
   before the pending nap reply. Any other exit code is a real exit, as today.
5. **Relaunch on wake.** Wake triggers are input, `attach`, `focus` and
   `wake`. Spawn on a new PTY with the kept `cwd`, `env`, current size and
   rewritten argv. Then remove `--continue`/`-c`, `--resume`/`-r`,
   `--no-session`, `--session X`, `--session-id X` and `--fork X`. Also remove
   initial positional messages and `@file` arguments, which
   `dist/cli/args.js:63-67,275-299` would resubmit as a new prompt. Finally,
   append `--session <path>`. Stripping positionals requires knowing which
   flags take values, so the more robust option is for the host to include a
   ready `relaunch` argv in the hibernated reply, built with Pi's own
   `parseArgs`. That is the recommended follow-up.
6. **Gate input until awake.** Queue client input that arrives during a
   relaunch, as the PTY path already does for napped hosts. Flush it once
   control `status` reports `renderer: "awake"`. Send `resize` and then
   `redraw` on attach as today.
7. **Identity.** A relaunch reacquires the same storage lease, because it
   keeps the same `LIGHT_SLOT_ID` and `LIGHT_STORAGE_ROOT`. The old host
   releases its lease on exit. `hostPid` changes, so update `Info` and emit a
   new `grant` with `epoch + 1` to attached clients.
8. **Limits.** Do not count hibernated slots against a memory-based admission
   limit. Do count them against `MAX_SESSIONS`, since they are still slots.

## Broker changes B would need (recorded in case it is revisited)

- `create()` must not spawn a PTY. Instead, it sends `spawn {session, args,
  cwd, env, columns, rows, storage}` to one long-lived `worker-host.mjs`
  connection, which the broker starts once with its own `LIGHT_HOST_CONTROL`.
- **Attach:** each session opens a connection, sends `{op:"attach",
  session}`, reads the `{ok:true}` line, and then treats the socket as the
  PTY master: writes are input, reads are output. `resize` becomes a control
  op instead of `TIOCSWINSZ`. Output produced while detached is buffered by
  the host, up to 1 MiB (`DETACHED_OUTPUT_LIMIT`).
- **Control:** `status`, `redraw`, `nap`, `wake`, `focus` and `quit` carry
  `session`. Exit comes from `wait {session}` → `{ok, exitCode}` instead of
  the PTY exit status. `hostPid` is the shared host pid for every session.
- **Supervision:** a crash of the host process ends every session at once, so
  the broker must handle a mass `exit` and decide whether to restart the host
  and relaunch sessions from their transcripts. Workers share signals, the OS
  cwd (Pi's `process.cwd()` is overridden per worker; `process.chdir` throws
  in workers) and `process.exit` semantics. Those are the isolation
  regressions the plan's budget rules out.

## Limits of this study

- 50 slots were not measured. The per-session slopes above are the basis for
  the extrapolation.
- Fixture turns only. Real providers, MCP servers and extensions add memory
  per session that may change the ratios.
- The machine was under memory pressure, with swap in use. Single runs vary by
  ±10–15%. The tables use medians of three runs for that reason.
- Key-to-paint is polled at 15 ms, so it is an upper bound and cannot resolve
  differences below about 16 ms.
