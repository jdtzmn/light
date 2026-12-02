# Child-process footprint vs shared-isolate heap (2026-12-02)

Question: how much of a Pi session's memory is **child processes spawned by extensions** rather than the Node/JS heap, and therefore how much would a shared-isolate host (many sessions in one Node process) actually save with the user's real extension config?

## Headline

At N=10 sessions, shared HOME, same cwd, medians of 3 (MiB, `footprint` physical footprint, parent + all descendants):

| | total | JS parents | children | children share |
|---|---|---|---|---|
| **S** stock, 10 `pi` processes | **3041** | 2280 (10 procs) | 759 (27 procs) | 25% |
| **I** shared isolate, natural (no forced GC) | **1240** | 453 (1 proc) | 771 (27 procs) | 62% |
| **I** shared isolate, after 3x major GC | **1077** | 301 | 771 | 72% |

- **If the JS heap were perfectly shared, ~760-770 MiB of children remain**: 25% of the stock total, and 62-72% of the isolate's total.
- **Real S/I ratio at 10 sessions: 2.5x natural, 2.8x post-GC.** The JS-only ratio is 5.0x / 7.6x; children cut the achievable saving by roughly 2.7x.
- **One extension dominates the children: the `browse` MCP server** (pi-mcp-adapter, `mcp.json`), 2 processes, ~60 MiB, **spawned once per session** (598 MiB / 20 procs at N=10). The other children (premind, pi-intercom, pi-sessions: 7 procs, ~160-173 MiB) are daemons/brokers that already dedupe to one instance per HOME.
- If browse MCP also ran once per host: I = 539 MiB post-GC (702 natural), S/I = **5.6x** post-GC.
- Per-session marginal cost: S parent ~225 MiB/session; I parent ~6 MiB/session post-GC; children ~60 MiB/session (browse pair) in both.
- No children survive 30 s after `/quit` in any run (0 orphans, 30 of 30 runs).

## Method

- Driver `experiments/hosts/children-footprint.mjs`, I-mode child `experiments/hosts/children-footprint-run.mjs`, summary `experiments/hosts/children-footprint-summarize.mjs`. Raw results `experiments/hosts/results/children-footprint-{main,persession,distinct}.jsonl` (30 rows, 0 errors).
- Node `/Users/jacob/.asdf/installs/nodejs/24.16.0/bin/node` v24.16.0 for everything; Pi 1.7.0.
- Config: `prepare('all', ...)` from `experiments/shared-isolate/sandbox.mjs` (the user's `~/.pi/agent/{npm,git,extensions,skills}` APFS clone at `/tmp/shared-isolate-ext`, safe config files), **plus `mcp.json`/`mcp-cache.json` copied in** (the shared-isolate doc omitted them, so it had no browse MCP) and `~/.bun/bin` on PATH so `browse` resolves. Fixture provider `experiments/shared-isolate/fixture-provider.mjs`.
- S: one node-pty `pi` (`host/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`) per session. I: one `node --expose-gc` running N sessions through `experiments/shared-isolate/session.mjs` (instrument.mjs patches loaded).
- Each session is opened sequentially and runs `fixture fast M{i}` to completion. Then wait for stability (process count and RSS stable over 3 samples 3 s apart within 1%), then measure.
- Process set = descendants of the roots **plus** any process whose environment contains the run's unique `HOME=/tmp/light-children-<stamp>/<run>/...` (catches detached daemons that reparented to launchd). Per-process `footprint -p` + RSS + command; commands normalized (clone path -> `<CLONE>`) and attributed to an extension by command-line path. 0 unattributed processes in all runs.
- Daemon scope: premind, pi-intercom and pi-sessions are HOME-scoped; every run uses a throwaway HOME, so none touches the user's real daemons. A "shared HOME" run (all N sessions share one HOME, as in real life) is the headline. "Per-session HOME" is an upper bound with no dedupe.
- Orphan check: after `/quit`, poll every 1 s for 32 s for all recorded and newly env-attributed PIDs. I-mode has two phases: (A) sessions `/quit` with host alive, (B) host exits. Leftovers are SIGKILLed by HOME-prefix sweep only; every driver run printed "leftover attributed processes: 0".
- Machine was **not idle**: user's own sessions running, 1-min load average at measurement median **29.7** (range 22.2-46.6), swap ~5.4-5.8 / 7.2 GiB. Absolute numbers include compression/swap noise (phys footprint is less affected than RSS); ratios should be more reliable than absolutes.

## Total footprint (MiB, median of 3)

| mode | HOME | cwd | N | total | parents | children | child procs | children % | I post-GC total |
|---|---|---|---|---|---|---|---|---|---|
| S | shared | same | 1 | 478 | 253 | 224 | 9 | 47% | |
| I | shared | same | 1 | 484 | 258 | 227 | 9 | 47% | 470 |
| S | shared | same | 5 | 1631 | 1165 | 469 | 17 | 29% | |
| I | shared | same | 5 | 808 | 339 | 468 | 17 | 58% | 739 |
| S | shared | same | 10 | 3041 | 2280 | 759 | 27 | 25% | |
| I | shared | same | 10 | 1240 | 453 | 771 | 27 | 62% | 1077 |
| S | per-session | same | 5 | 2749 | 1555 | 1194 | 45 | 43% | |
| S | per-session | same | 10 | 5523 | 3162 | 2347 | 90 | 42% | |
| S | shared | distinct | 10 | 3208 | 2409 | 802 | 27 | 25% | |
| I | shared | distinct | 10 | 1237 | 439 | 796 | 27 | 64% | 1194 |

Individual runs (total/parents/children):

- S shared N=10: 3082/2323/759; 3041/2280/761; 2996/2242/754
- I shared N=10: 1259/490/769 (gc 1108/339); 1118/347/771 (gc 1072/301); 1240/453/787 (gc 1077/290). The natural I parent varies 347-490 with GC timing, so post-GC is the more stable figure.
- S per-session HOME N=10: 5651, 4965, 5523 (noisy under load).
- Full list in `experiments/hosts/children-footprint-summarize.mjs` output.

Notes:

- **Parents**: S adds ~225 MiB per session ((2280-253)/9); I adds ~6 MiB per session post-GC ((301-244)/9).
- **Children** are essentially identical in S and I (759 vs 771): the host model does not change them.
- Distinct cwds (N=10) add ~130 MiB to S (3208 vs 3041) and ~0 to the I natural number; post-GC I rises to 1194. S/I post-GC 2.7x.
- N=1: S and I are the same (478 vs 484); a lone session is ~47% children.

## Per-child-command table (S, shared HOME, same cwd)

Counts at N=1/5/10 and MiB each (median).

| extension | command (clone path = `<CLONE>`) | N=1/5/10 | MiB each | MiB at N=10 | scope |
|---|---|---|---|---|---|
| browse MCP (pi-mcp-adapter, `mcp.json` server `browse`) | `node ~/.bun/bin/browse mcp` | 1/5/10 | 16.0 | 160 | **per session** |
| browse MCP | `node ~/.bun/install/global/node_modules/@opencode/browse/dist/cli.mjs mcp` | 1/5/10 | 43.5 | 435 | **per session** |
| premind | `node <CLONE>/git/github.com/jdtzmn/premind/node_modules/.bin/tsx .../src/daemon/index.ts` | 1/1/1 | 18.0 | 18 | one per HOME |
| premind | `node --require <CLONE>/git/.../premind/node_modules/tsx/dist/preflight.cjs --import file://.../loader.mjs ...` | 1/1/1 | 46.0 | 46 | one per HOME |
| premind | `<CLONE>/git/.../premind/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.27.7 --ping` | 1/1/1 | 13.0 | 13 | one per HOME |
| pi-intercom | `node <CLONE>/npm/node_modules/tsx/dist/cli.mjs <CLONE>/npm/node_modules/pi-intercom/broker/broker.ts` | 1/1/1 | 17.0 | 17 | one per HOME |
| pi-intercom | `node --require <CLONE>/npm/node_modules/tsx/dist/preflight.cjs --import ...` | 1/1/1 | 40.0 | 40 | one per HOME |
| pi-intercom | `<CLONE>/npm/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.28.1 --ping` | 1/1/1 | 12.0 | 12 | one per HOME |
| pi-sessions | `node <CLONE>/npm/node_modules/pi-sessions/dist/session-messaging/broker/process.js` | 1/1/1 | 14.0 | 14 | one per HOME |

By extension at N=10 (MiB / procs):

| extension | S | I |
|---|---|---|
| browse MCP | 595 / 20 | 598 / 20 |
| premind | 77 / 3 | 87 / 3 |
| pi-intercom | 69 / 3 | 70 / 3 |
| pi-sessions | 14 / 1 | 15 / 1 |

Not seen at idle: codemode workers, lens/LSP processes. The `linear` and `datadog` MCP servers are URL-based (OAuth, no local process). Footprint values for big processes are rounded to integer MiB by `footprint`.

## Duplicate spawns

- **Duplicated (same argv, one per session): only the browse MCP pair** (`node ~/.bun/bin/browse mcp` + `@opencode/browse/dist/cli.mjs mcp`). 10 sessions = 20 processes, ~598 MiB. This is the only per-session child cost and the one extension that should run once per host.
- **Already deduped (1 instance regardless of N, as long as sessions share a HOME)**: premind daemon (3 procs, ~77-87 MiB), pi-intercom broker (3 procs, ~69-70 MiB), pi-sessions broker (1 proc, ~14-15 MiB). Together 7 procs, ~160-173 MiB per HOME/machine, not per host or session.
- **Dedupe is HOME-scoped.** With a HOME per session (as in the 2026-12-01 benchmark, each sandbox session had its own HOME) every session spawns all 9 processes (~235 MiB/session children, 2347 MiB / 90 procs at N=10). That reproduces the earlier "~146 MiB of children per session" and is an artifact of separate HOMEs, not the real setup. A real user's HOME already has these daemons running for other sessions, so the 160-173 MiB is paid once per machine, not once per host.

## Orphan check

Polling 1 s for 32 s after `/quit`:

| scenario | last child death (median / max) | survivors at 32 s |
|---|---|---|
| S N=1 | 16.1 s / 16.2 s | 0 |
| S N=5 | 16.1 s / 16.3 s | 0 |
| S N=10 | 20.8 s / 22.9 s | 0 |
| S N=10, per-session HOME (90 children) | 27.5 s / 32.0 s | 0 |
| I N=1/5/10, sessions `/quit`, host alive | 16.0 / 15.9 / 15.9 s (max 16.3) | 0 children (host alive, as intended) |
| I N=1/5/10, then host exits | 1.2-1.4 s | 0 |

Per child command (S N=10, median): browse MCP pair 1.3 s after `/quit` (30 of 30); pi-intercom and pi-sessions brokers 5.8 s after the last session quits; premind daemon 16.1 s (its idle grace period). The same ordering (1.2 s / 5.7 s / 15.9 s) holds for I after its sessions quit, so children are torn down per session even while the shared host lives. The late tails at N=10 are load-induced.

**No orphans or leaks.** The premind daemon leaks reported in the previous benchmark were not reproduced. Caveat: the exit path was a clean `/quit`, not SIGKILL of the parent.

## Which extensions need to run once per host (multiSession)?

1. **pi-mcp-adapter's `browse` MCP server** is the only one that removes per-session children (~60 MiB/session, 598 MiB at N=10). The host would need to start one MCP server and share its tool surface across sessions, or lazy-start it on first use. Caveat: `browse` is stateful (tabs, session id), so one shared instance means shared browser state. Whether that is acceptable is an extension design question.
2. premind, pi-intercom and pi-sessions: **no change needed for process count** (HOME-scoped single daemon/broker). The ~160-173 MiB they cost is a per-machine constant. Reducing it is a separate matter: premind and pi-intercom each run a `tsx` wrapper + `node --require tsx/preflight` + `esbuild --service`, about 70-87 MiB each, and precompiling them to plain JS would drop the preflight and esbuild processes.
3. The JS-side per-session cost in I (~6 MiB) is already small; the extensions' in-heap state is not the bottleneck.

## Answer

> If the JS heap were perfectly shared (I), how much of the stock total remains because of children, and what is the real S/I ratio at 10 sessions?

At 10 sessions with the real extension set, a perfectly shared heap still leaves **~771 MiB of children** (759 MiB in stock). That is **25% of the stock total** and **62-72% of the isolate's total**. The **real S/I ratio is 2.5x (natural) to 2.8x (post-GC)**, not the 7.6x the JS-only parents suggest. Of the children, 598 MiB (78%) is the per-session browse MCP pair. With browse MCP shared per host the ratio becomes ~5.6x post-GC (I = 539 MiB; 702 natural). With browse MCP removed entirely, I = ~474 MiB (301 JS + ~173 shared daemons).

So a shared-isolate host is worth building mainly **in combination with** making browse MCP a once-per-host service. Alone it gives ~2.5-2.8x at 10 sessions (and ~1.0x at 1 session; at 5 sessions 2.0x natural / 2.2x post-GC).

## Caveats

- Not an idle machine (load avg ~30, swap pressure). Compression and swap affect absolute values and the natural-I parent number (347-490 MiB); post-GC values are more stable.
- I mode loads `experiments/shared-isolate/instrument.mjs` patches and probe extensions: small overhead on the I parent, which slightly favors S.
- Extension clone is the shared-isolate APFS clone (`/tmp/shared-isolate-ext`), snapshot of the user's extensions on an earlier date.
- Sandbox HOME per run means daemons are per run; in real life they would dedupe against the user's existing ones. The user's own real `browse serve` was not exercised.
- The fixture provider replaces the real LLM provider; real conversations add JS heap for both S and I, not children.
- `mcp.json` was copied into the sandbox (contains an env key); the sandbox dirs were removed after measurement and results do not record environment values.
- Sessions are idle after one short turn; browse MCP processes could grow in actual use.
- Orphan check covers clean `/quit` only.

## Reproduce

```
N=/Users/jacob/.asdf/installs/nodejs/24.16.0/bin/node
$N experiments/hosts/children-footprint.mjs --modes S,I --sizes 1,5,10 --reps 3 --out results/children-footprint-main.jsonl
$N experiments/hosts/children-footprint.mjs --modes S --sizes 5,10 --reps 3 --homes per-session --out results/children-footprint-persession.jsonl
$N experiments/hosts/children-footprint.mjs --modes S,I --sizes 10 --reps 3 --layout distinct --out results/children-footprint-distinct.jsonl
$N experiments/hosts/children-footprint-summarize.mjs
```
