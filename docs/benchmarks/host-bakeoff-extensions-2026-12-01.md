# Host bake-off with the user's real Pi extensions (2026-12-01)

The [earlier bake-off](host-bakeoff-2026-12-01.md) ran every session with `--no-extensions`. This one loads the
extensions the user really runs, to answer one question:

> Does running sessions as worker threads in one process (B, `host/worker-host.mjs`) save more memory per session
> than one process per session (A, `host/light-host.mjs`) when each session loads many extensions?

## Conclusion

**No. With the real extensions, B saves nothing per session in whole-tree `phys_footprint`.**

- The expectation was that the saving stays constant at 25-35 MiB and does not grow with extensions. The first
  half holds (it does not grow) but the second half is too generous: the saving **disappears**. Napped, B costs
  208 MiB per session in the host and A costs 198-206 MiB. B is 4-10 MiB per session *worse* at N=5 and N=10 and
  69 MiB worse at N=1 (the first worker in a fresh host carries one-off costs).
- Each worker is its own V8 isolate and loads its own copy of every extension's JS, so the extension heap
  (the host costs ~200 MiB per napped session here, against 50-75 without extensions) is paid per session in both
  models. The no-extension saving (10-25 MiB per session in the host, 25-35 in the earlier summary) is about the size of
  the run-to-run noise once a session carries that much extension state. I did not isolate the mechanism further.
- Extension child processes (a daemon, two MCP processes) are **not** shared by either model and cost ~146 MiB
  and 5 processes per session. Under B the sandbox also started a third child tree per session (the
  `pi-intercom` broker, +72 MiB measured, 3 processes) that A did not start, see below.
- Napping barely helps with real extensions: awake to napped saves 2-7% of the tree (no-extension: 20-25%).
  The extensions' heaps and children stay resident.
- **RSS tells a different story than footprint**: B's host RSS per napped session is 122 MiB at N=10 against 271 MiB
  for A. RSS does not count compressed or swapped pages, and the machine was swapping (below), so the gap is probably A's
  idle processes being compressed or swapped out harder than B's one process (I did not check). `phys_footprint` counts them, so it is the
  number to use for "how much memory does this cost". If the question is physical RAM under pressure, B's host
  might still look lighter; I did not measure that.

So per-session memory is not a reason to prefer B once extensions are loaded. Choose between A and B on other
grounds (for example isolation: a crashing extension takes down the whole B host). Those were not measured here.

## Method

- Branch `pi-server-build`. `experiments/hosts/benchmark.mjs --extensions real --model both --sizes 1,5,10
  --transcript empty --keys 60 --settle 5000`, three repetitions, medians. Node 24.16.0 only.
- `experiments/hosts/real-extensions.mjs` gives each sandbox session the user's packages: `~/.pi/agent/{npm,git,extensions,skills}`
  are cloned once to `/tmp/light-real-ext` (copy-on-write) and symlinked into every session's own agent dir, so
  nothing touches `~/.pi/agent`. `settings.json` is the user's own (minus `@llblab/pi-telegram`), so `pi-lazy`
  decides what loads at start. Small config files are copied (`mcp.json`, `lazy.json`, `claude-bridge.json`,
  `hermes-memory-config.json`, `zentui.json`, `reflect.json`, `keybindings.json`, `trust.json`, `AGENTS.md`).
  Each session has its own `HOME` and agent dir, as in the first bake-off.
- Never copied: `auth.json`, `mcp-auth.json`, `mcp-oauth/`, `telegram.json`, `models-store.json`. The fixture
  provider (`tests/fixtures/provider.mjs`, `--provider light-fixture --model synthetic-v1`) replaces the network model.
- Measured: whole process tree under the host root(s), split into host process(es) and descendants, by
  `/usr/bin/footprint` (`phys_footprint`) and `ps` RSS. Awake (all sessions started and idle), napped (N-1 napped),
  woken (a nap/wake cycle, all awake). Before every measurement the harness waits until the tree's process count
  and RSS are stable (3 samples 3 s apart within 1%, max 120 s): extensions keep loading and spawning after first
  paint, and a fixed 8 s settle gave unstable numbers in a first, discarded run.
- Swap at the time: 9.2 GB total, 7.8-7.9 GB used at the start (`vm.swapusage`), 5.8 of 7.2 GB at the end. The
  machine was under memory pressure the whole time, same as the earlier bake-off (8.3 of 9.2 GB). The three runs
  agree within ~5% on totals (napped total spread: N=5 A 1680-1822, B 2084-2201; N=10 A 3424-3586, B 4207-4334 MiB).

### What loaded, what did not

- Loaded eagerly (packages without `"extensions": []` in `settings.json`): `pi-lazy`, `billion-context`,
  `pi-zentui`, `pi-claude-bridge`, `@gotgenes/pi-permission-system`, `pi-background-tasks`, `pi-lmstudio`,
  `pi-suggest`, `@petechu/pi-rewrite`, `@firstpick/pi-themes-bundle`, `entities`, `highlight.js`, git packages
  `pi-image-view`, `premind`, `pi-reflect`, `ponytail`, and the user's local `~/.pi/agent/extensions/*`
  (agent-progress, bili-claude-route, herdr-*, open-pr, orca-*, pi-permission-system).
- Loaded by `pi-lazy` after start (`lazy.json` "after-start"): `pi-hermes-memory`, `pi-hashline-edit-pro`,
  `pi-intercom`, `pi-cmux`, `pi-sessions`.
- **Not loaded at start, because the user's own config loads them on demand**: subagents, ask-user-question, todo,
  ultra-compact, web-access, context-mode, lens, btw, hop, plan-mode. A turn that triggers them would add to
  these numbers. `real-extensions.mjs` has an `eager` mode that loads every package at start (worst case),
  `--extensions eager`, but **I did not run it**.
- Excluded: `@llblab/pi-telegram` (would poll the user's real bot; it is opted out of eager load anyway).
  `mcp.json` has two URL servers (linear, datadog) that need OAuth (`mcp-auth.json`/`mcp-oauth/` not copied), so
  no process and no connection; the third server, `browse mcp`, did start.
- I identified extensions by their child processes and the config, not by an in-process trace, so "loaded"
  above is from config plus the processes seen, not a per-extension load log.

## Results

MiB `phys_footprint` of the whole tree, median of 3. "napped/session" for B subtracts the 13 MiB idle worker host.

| N | model | awake | napped | woken | napped/session | woken/session | RSS napped | host napped | children napped (procs) | p99 idle ms | p99 wake ms | p99 start ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | A dedicated | 355 | 355 | 355 | 355 | 355 | 631 | 206 | 146 (5) | 48 | – | 18 |
| 1 | B worker | 507 | 506 | 506 | 493 | 493 | 865 | 288 | 218 (8) | 48 | – | 18 |
| 5 | A dedicated | 1809 | 1750 | 1754 | 350 | 351 | 2914 | 1019 | 734 (25) | 93 | 34 | 40 |
| 5 | B worker | 2203 | 2159 | 2165 | 429 | 430 | 3204 | 1053 | 1085 (40) | 38 | 22 | 40 |
| 10 | A dedicated | 3714 | 3441 | 3445 | 344 | 345 | 5676 | 1976 | 1460 (50) | 37 | 64 | 141 |
| 10 | B worker | 4345 | 4259 | 4239 | 425 | 423 | 4907 | 2094 | 2188 (80) | 37 | 177 | 39 |

(p99 columns are the worst of the 3 runs; "host" = host process(es) only, "children" = descendants.)

Saving of B over A per session, MiB, (A - B) / N; negative means B costs more:

| N | awake | napped | woken | napped, host only |
|---|---|---|---|---|
| 1 | -152 | -151 | -151 | -82 |
| 5 | -79 | -82 | -82 | -7 |
| 10 | -63 | -82 | -79 | -12 |

The whole-tree column is dominated by the children B spawned extra (next section). The host-only column is the
fair comparison of the two models themselves.

Host-only cost per napped session (host process footprint, B minus its 13 MiB base, divided by N):

| N | A | B | B - A |
|---|---|---|---|
| 1 | 206 | 275 | +69 |
| 5 | 204 | 208 | +4 |
| 10 | 198 | 208 | +10 |

### Against the no-extension numbers

Earlier bake-off, empty transcript, napped, MiB per session (B with the worker host subtracted):

| N | A, no extensions | A, real | B, no extensions | B, real (host only) | saving of B, no ext | saving of B, real (host only) |
|---|---|---|---|---|---|---|
| 5 | 75 | 204 | 65 | 208 | 10 | -4 |
| 10 | 75 | 198 | 50 | 208 | 25 | -10 |

Extensions add ~125 MiB per session to A's host and ~155 MiB to B's. The saving per session went from 25 (N=10) to
about zero. For the whole tree at N=10, napped: no extensions A 748 vs B 515 MiB (B saves 233); real extensions A 3441 vs B 4259 MiB (B costs 818 more, 82 per session), mostly B's extra children (next section).

## Child processes

Extensions that spawn children (listed from `ps` at N=10, awake; sizes are MiB footprint per session):

| spawned by | children | per session | A | B |
|---|---|---|---|---|
| `premind` (git package, eager) | `tsx` wrapper, `node --require tsx/preflight` daemon, `esbuild --service` | 3 procs, ~85 MiB (19 + 53 + 13) | yes | yes |
| MCP adapter reading `mcp.json` (`browse mcp` server) | `node browse mcp` and `@opencode/browse` node process | 2 procs, ~63 MiB (16 + 46) | yes | yes |
| `pi-intercom` (after-start via `pi-lazy`) | `tsx dist/cli.mjs broker/broker.ts`, its node, `esbuild --service` | 3 procs, ~76 MiB (18 + 46 + 12) | **not seen** | yes |

- A children: 5 procs, ~146 MiB per session. B children: 8 procs, ~218 MiB per session. The first two rows are
  identical under A and B, as expected: a child process costs the same wherever its parent lives.
- The intercom broker difference is unexplained. All N=10 B sessions started a broker, no A session did, with the
  same config and packages. `pi-intercom` `broker/spawn.ts` spawns it from the extension's session start, so I
  suspect the extension's start-up differs between the hosts (it is loaded by the `pi-lazy` after-start queue, which
  I did not trace). This costs B 72 MiB and 3 processes per session in the whole-tree numbers; it is
  not a property of the worker model's memory, and it is why the "whole tree" saving looks worse than the host-only one.
- All of these are per sandbox session because each session has its own `HOME`/agent dir. With one real
  `~/.pi/agent`, daemons such as the intercom broker and the premind daemon are likely shared by sessions, so
  the children cost here is an upper bound for them. `browse mcp` is one per pi session in the user's real
  process list too (several are running now), so that cost is real.
- Detached processes: the premind daemons are not always cleaned up when the host exits. After the last run,
  30 processes (10 daemons, reparented to launchd) were still alive and I killed them; the earlier runs left none
  by then, so I do not know whether they exit on their own late or only some runs leak. The harness only measures
  them while they are children.

## Reproduce

```
node experiments/hosts/benchmark.mjs --extensions real --model both --sizes 1,5,10 --transcript empty --keys 60 --settle 5000 > run-N.jsonl
node experiments/hosts/summarize.mjs run-1.jsonl run-2.jsonl run-3.jsonl
```

The first `--extensions real` run clones ~1.7 GB of packages to `/tmp/light-real-ext` (about 15 minutes on this
machine); delete that directory afterwards.

## Not measured

- `--extensions eager` (all packages loaded at start) and sessions that have used the lazy packages.
- The 2-minute transcript; N=20.
- Physical RAM under pressure (RSS and compression differ strongly from footprint here, see the conclusion).
- Why the first B session costs 69 MiB more than later ones, and why A's intercom broker did not start.
