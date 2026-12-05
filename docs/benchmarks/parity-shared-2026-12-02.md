# Light parity with stock Pi, shared host, 2026-12-02

This run repeats the [2026-12-01 parity harness](parity-2026-12-01.md) against `LIGHT_HOST_MODEL=shared`. Under that model, many Pi sessions run in one Node process and thread (`host/shared-host.mjs` + `host/shared-session.mjs`). AsyncLocalStorage routes each call to its session, and each session gets its own extension modules from `installExtensionIsolation` (`host/isolate/`). The scenarios, profiles and assertions are the same as before. Stock Pi is still the reference.

- Pi 1.7.0, Node 24.16.0 (`/Users/jacob/.asdf/installs/nodejs/24.16.0/bin` first on `PATH`), fixture provider `tests/fixtures/provider.mjs`, synthetic `HOME`, 100x28 terminal
- The light adapter passes `LIGHT_HOST_MODEL` through to `lightd` (`tests/harness/adapters.mjs:38`). A process sample in every round found exactly one child of `lightd`: `node --experimental-vm-modules --experimental-import-meta-resolve … host/shared-host.mjs`.
- The machine was heavily loaded throughout the runs (load average 12–29, with an antivirus scan above 100% CPU). This matters for the cold-start gap below.

## How to run

```sh
cargo build
cd tests/harness
LIGHT_TEST_TARGET=stock node --test validation.test.mjs
LIGHT_HOST_MODEL=shared LIGHT_TEST_TARGET=light node --test validation.test.mjs
LIGHT_HOST_MODEL=shared node --test screens.test.mjs
```

## Matrix

| Round | Code | stock behavior | shared behavior | shared screens |
|---|---|---|---|---|
| 1 | 38b3954 (before any fix) | 11/11 | 11/11 | 10/10 |
| 2 | 58cc45a | 11/11 | 11/11 | 9/10: `fullscreen/screen-detach-reattach` (bug 1) |
| 3 | 377bf4e (final) | 11/11 | 10/11: `light/fullscreen/stream-detach-isolation`, cold start | 10/10 |
| 4 | 377bf4e | 11/11 | 10/11: `light/fullscreen/plugin-dialog-timeout`, cold start | 10/10 |
| 5 | 377bf4e | 11/11 | 11/11 | 10/10 |
| 6 | 377bf4e | 11/11 | 11/11 | 10/10 |
| 7 | 377bf4e | 11/11 | 11/11 | 10/10 |

The behavior column covers the five scenarios in both profiles plus the harness self-check. The screens column covers the five screen scenarios in both profiles. On the final code, rounds 5–7 passed every cell. Rounds 3 and 4 each failed one behavior cell, both with `Timed out: A: session-start`. That is the cold-start gap below, not a behavior difference. Other runs on the final code:

- 3 extra full shared behavior runs: 11/11 each.
- Light-only stress replays (`node replay.mjs <scenario> light parity-1 fullscreen`, shared host): `screen-detach-reattach` 0/30 failed, compared with 1/30 before bug 2 was fixed. `stream-detach-isolation` 0/15 failed.

### Other suites (final code)

- `cargo test`: pass (46 broker, 8 client protocol, 3 + 1 others)
- `cd host && npm test`: 54/54 pass

## Extension isolation in the real host

`host/shared-host.mjs` used to load `host/isolate/index.mjs` only if the file existed, and otherwise ran without isolation. Commit a405620 removed that fallback: the host imports `installExtensionIsolation` statically, so a missing isolation module stops the host from starting instead of silently sharing extension modules.

58cc45a added a check that the vm loader is active in the shared host. The `where.mjs` fixture extension counts its own loads in module state. `host/test/shared.test.mjs` runs two sessions in one shared host and expects each one to see `calls: 1`. As a negative control, the same test with isolation disabled reports `calls: 2`.

## Bugs found and fixed

1. **`light` gave up when the broker said a host control was busy** (`src/bin/light.rs`, fixed in fa6320e). Round 2 failed `screens/fullscreen/screen-detach-reattach` because the reattaching client printed `light: broker error: "host control is busy; retry"` and exited. The broker allows one host control in flight per session (`Session::start` in `src/broker.rs`), and `light status` is a host control. The harness polls `light status` every 15 ms while it reattaches, so an attach could arrive during a status call. The shared host makes this more likely because its control round-trips are slower. This affects every host model, so it is a Light bug, not a harness bug. Fix: the message is now `wire::BUSY`, and the client retries a request the broker turns away as busy, every 20 ms for up to 5 s. Regression test: `busy_host_control_is_retried` in `tests/client_protocol.rs`.
2. **The broker froze while a shard started** (`src/broker/shard.rs`, `src/broker.rs`, fixed in 377bf4e). After fix 1, 1 of 30 stress replays failed with `light: Resource temporarily unavailable (os error 35)` from `light new`, and the harness's `light list` was killed by its 5 s timeout. `Shard::start` waited on the broker's event loop until the new host's control socket accepted, for up to 10 s. Its shortcut comment assumed this took about 100 ms. A shared host takes 1–3 s, and longer under load, before it listens. It first imports Pi's unbundled `dist/`, and that import blocks the host's own event loop. During that time the broker served nobody. Fix: a session on a starting shard is a `Term::Starting` slot. The broker grants it, lists it, answers `status` for it (activity `unknown`), and queues input and resizes. `start_shards` in the supervise loop polls the shard and spawns the session once the shard listens. A launch failure is written to the session's client and ends the session with status 1, and a shard that dies while starting is recovered as before. Regression test: `broker_serves_while_a_shard_starts` in `tests/broker.rs`, using the fixture `tests/fixtures/slow-shard.mjs`, a shard that busy-blocks for 2 s. The test fails against the old broker. Another fix was tried first and rejected: listening early in the shared host and deferring session start. The host could not answer the broker's spawn handshake while the import blocked its loop, so 6 of 30 replays failed.
3. **A fast session exit could report status 1 instead of its own** (`src/broker/shard.rs`, fixed in 3a226b4). `Shard::spawn` attached to the session before asking for its exit report. Input sent through the attach connection could end the session before the host saw the `wait` request. The host then answered `unknown session`, and the broker turned that answer into exit status 1. The spare made this race visible: `host_exit_propagates_and_cleans_up::shared` got status 1 instead of 7 in 2 of 30 runs, against 0 of 25 before. The spare makes the first spawn happen at once, which widens the race window. Fix: `spawn` now sends the `wait` request before `attach`. After the fix, 40 runs of the shared broker tests had no exit-status failures.

## Spare shared host

The broker change is 3749b11. With `LIGHT_HOST_MODEL=shared`, `lightd` starts one shard (the spare) when it starts. It uses the same non-blocking path as an on-demand shard. The first `light new` lands on the spare. A session that arrives before the spare listens waits on it as a `Term::Starting` slot, and the broker does not start a second shard. The last shard keeps running when its last session ends, so it becomes the spare again. If the spare fails to start or exits while empty, `lightd` logs `lightd: spare shard ...` to stderr and goes back to starting shards on demand. The spare is not restarted. The broker does not keep a pool of spares. Only the shared model starts a spare.

Tests in `tests/broker.rs`: `shared_model_starts_a_spare_shard_and_keeps_the_last_one`, which uses `tests/fixtures/stub-shared-slow.mjs`, a stub that busy-blocks for 1.5 s, so the first session arrives while the spare is still starting; `dead_spare_falls_back_to_on_demand_shards`; and `only_the_shared_model_starts_a_spare`.

**First session: time from `light new` to Pi's first paint.** The measurement used the real `host/shared-host.mjs`, Node 24.16.0, the `provider.mjs` fixture with `--offline --no-extensions`, a 100x30 pty and a temporary `LIGHT_SOCKET`. It timed how long the client took to print Pi's footer (`synthetic-v1`). Each spare run started after the spare listened. In the no-spare runs, the same binary started, then the spare was SIGKILLed, so the session started a shard on demand. Runs alternated between the two modes. Another agent's real-extension runs were loading the machine.

| | runs | first paint |
|---|---|---|
| spare | 6 | 0.29, 0.29, 0.29, 0.32, 0.33, 0.44 s (0.22 s in an earlier probe) |
| no spare | 6 | 1.82, 1.99, 2.22, 2.49, 2.62, 2.72 s |

With the spare, the first shared session's first paint is in the 0.18–0.31 s range that the bundled hosts take just to load Pi.

**Idle spare cost:** one `node` process using about 187 MB RSS and 153–155 MB `phys_footprint` (`vmmap -summary`, measured 1 s after the spare listened). Without the spare, that memory is used only once a shared session starts.

## Still open

- **Shared-host cold start is slow enough to brush the harness's 5 s session-start wait under load** (rounds 3 and 4). Since fix 2, the session slot appears at once, so the harness's wait for the fixture's `session-start` event includes the shard's cold start. The dedicated and worker hosts import Pi's bundle (`host/light-host.mjs:3`, `host/worker-session.mjs:13`). The shared host imports the unbundled `dist/`, because isolation patches `dist/core/extensions/loader.js` as it loads. On this machine, the bundle loaded in 0.18–0.31 s and the unbundled `dist/` in 1.0–2.4 s, with tail outliers up to 8.6 s under load. `NODE_COMPILE_CACHE` did not help (2.7–8.6 s). The harness timeout was not raised, because raising it would hide a real latency gap compared with stock Pi. Only the first session on a new shard pays this cost. The spare shared host (see above) removes it for the first shard. A shard that starts because the others are full, or after the spare dies, still pays it. Remaining option: make isolation work against Pi's bundle.

## Shared-host differences seen or confirmed

These come in addition to the worker-host differences in the 2026-12-01 report.

- Detached `!` children are kept in one process-wide list, not per session.
- Chalk color level, the theme, and `process.title` are process-wide, so the last session to set them wins.
- ~~`process.chdir` is unsupported. Relative paths in raw `fs` calls resolve against the host's cwd, not the session's.~~ Fixed in #8: `process.chdir` moves only the calling session's cwd, and relative paths in an extension's `fs` calls resolve against it. Pi's tools and child processes use the session's cwd.
- A slow synchronous step in one session, such as a cold import, blocks every session on that host, because they share one thread. Fix 2 keeps the broker responsive, but sessions on a shard that is still loading wait together.
