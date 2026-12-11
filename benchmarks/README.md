# Benchmarks

`bench.py` measures what Light costs and saves next to stock Pi: whole-tree memory with many sessions open,
startup time, memory left behind by closed sessions, and how fast keys paint in one session while another starts.
It runs a **matrix** of cells (host model × extension count), each in a fresh sandbox, and writes one JSON file
with the raw samples plus a Markdown report that marks each gate pass or fail.

```sh
python3 benchmarks/bench.py run benchmarks/matrix/smoke.json      # 1–2 sessions, every host and phase (~10 min)
python3 benchmarks/bench.py run benchmarks/matrix/local.json      # the published run (hours; quiet machine)
python3 benchmarks/bench.py report benchmarks/results/<run>.json  # re-render the Markdown report
```

## Setup

Runs on macOS and Linux. Memory is read per process by the OS: `phys_footprint` from `/usr/bin/footprint` on macOS,
PSS plus swap from `/proc/<pid>/smaps_rollup` on Linux (see below). You need tmux, Python 3.9 or later
(stdlib only; `/usr/bin/python3` works), Node 24.16.0 and Rust. On Linux the user running the benchmark must be
able to read `/proc/<pid>/smaps_rollup` of its own processes, which is the default.

```sh
export PATH="$HOME/.asdf/installs/nodejs/24.16.0/bin:$PATH"  # or pass --node /path/to/node
cargo build --release                                         # target/release/{light,lightd}
(cd host && npm ci)                                           # Pi 1.9.0, pinned
(cd tests/harness && npm ci)                                  # the fixture provider imports pi-ai from here
(cd benchmarks/extensions && npm ci)                          # the public extension set (~1.3 GB)
```

The runner refuses to start unless Pi is 1.9.0 and Node is v24.16.0, so results stay comparable.

## What a run does

Nothing touches the network or your Pi setup. Each cell gets a new sandbox under `/tmp/lb-*`: its own `HOME`
(with `~/.pi/agent/settings.json` listing the cell's extensions), `TMPDIR`, Light socket and storage, tmux
server (`tmux -L lb<pid>`), and transform cache. Pi runs `--offline` against the fixture provider in
`tests/real-extensions/provider.mjs`, which answers every prompt with canned output, so no model is called. Every
session is a real interactive Pi TUI in a 100×30 tmux pane: stock Pi runs `node pi`, Light runs `light --`.

Hosts:

| host | what runs |
|---|---|
| `stock` | one `pi` Node process per session, no Light |
| `dedicated` | `lightd` with `LIGHT_HOST_MODEL=dedicated`: one host Node process per session, plus a `light` client per pane |
| `shared` | `lightd` with `LIGHT_HOST_MODEL=shared`: many sessions in one host Node process, each with isolated extensions |

Phases, in the order a cell runs them:

1. **startup**: time from launching a session to its first painted frame (the fixture's ready marker is on
   screen). *Cold* is the first session in a sandbox with an empty Pi module cache (`TMPDIR`) and an empty
   shared-host transform cache (`LIGHT_VM_CACHE`), with the broker freshly started. *Warm* starts a fresh broker
   again but keeps those caches; it runs `startupRuns` times and the report shows the median. The cold start's
   whole-tree footprint is recorded too: filling the shared host's transform cache for a large bundle (the 7 MB
   `billion-context`) leaves its heap well over 1 GB larger, which a warm start never pays
   ([#41](https://github.com/jdtzmn/light/issues/41)).
2. **memory**: sessions open one at a time up to the largest count in `sessions`, with the caches a first start
   wrote (the cell runs one unrecorded cold start first if `startup` is not among its phases). Each runs one
   fixture turn (`fixture long`), so it has a transcript and has rendered streaming output. At each count in
   `sessions` the runner waits `settleSeconds`, then takes three whole-tree samples a second apart and keeps the
   median; V8 GC timing moves a single sample by tens of MiB. The startup time of each further session is recorded
   too.
3. **churn**: one more session opens and runs its turn, and memory is sampled. Then `churnRounds` times, that
   session closes (`/quit`) and a fresh one opens in its place and runs its turn, and memory is sampled again.
   Replacing the newest session keeps each round like for like: the first session (typed into for latency) is
   larger, and idle sessions shrink as V8 trims their heaps, which once showed up as hundreds of MiB of negative
   "retention" when the oldest session was the one closed. *Retained per closed session* is the least-squares
   slope of footprint over sessions closed so far, with its standard error, so one noisy sample cannot decide
   it. Then half the sessions close and memory is sampled again.
4. **latency** (local only): while sessions 2..N start, the runner types into session 1 and times each key from
   `tmux send-keys` until the character is painted (polling `capture-pane` every 2 ms). For Light it also waits
   for `wakes` sessions to nap (a session naps once nothing has drawn or been typed for a quiet period, whatever
   has focus), types into each and times the wake while typing continues in session 1. A key that does not wake the session
   is typed again after 5 s (up to 3 keys); the report counts those wakes. To avoid waiting a minute
   per wake, `light reload` sets the quiet period to 2 s for the wakes only and back to the default (60 s)
   after; every other phase runs with the default, and the report says which applied. Typing pauses for memory samples. This needs a quiet machine; CI
   leaves it out.

The `phases` key in a matrix picks which of these run (`memory` always runs when `churn` or `latency` do).

### What counts as memory

A sample sums one per-process memory number over the whole process tree (the metric, below): the session processes (stock `pi`, or `lightd`, its
hosts and the `light` clients), every descendant (MCP servers, language servers and other children extensions
spawn), and any process outside that tree that carries the sandbox `HOME` (daemons that detach and reparent to
launchd on macOS, init or a subreaper on Linux). tmux is excluded for every host. The report breaks the total down by role: broker, host, pi, client,
child, daemon. RSS is recorded too but double-counts shared pages, so it is not charted. Processes that exit between listing and reading, and zombies (`<defunct>`, exited but not yet
reaped by their parent) hold no memory to read; they are left out and listed under `vanished` in the raw data.

**The metric differs by OS and results say which.** Each result file records `meta.platform` (`macos` or `linux`)
and `meta.metric` (`phys_footprint` or `pss`); the JSON key stays `footprint_bytes` for both, and files without
`meta.metric` are macOS `phys_footprint`. Reports and charts name the metric, and `chart.py` refuses to draw
results measured with different metrics. Never compare macOS and Linux numbers as if they were one quantity.

- **macOS `phys_footprint`** is what Activity Monitor calls Memory: dirty and compressed pages the process owns,
  without file-backed pages that can simply be dropped.
- **Linux PSS + swap** is `Pss` plus `SwapPss` from `/proc/<pid>/smaps_rollup`. PSS divides each shared page among
  the processes mapping it, so summing it over a tree counts shared pages once, which RSS cannot do (a Node binary
  and its shared libraries, or pages shared across forked hosts, would be counted once per process). `SwapPss` is
  the proportional swapped-out share, matching the compressed pages `phys_footprint` includes. It is the closest
  honest analogue, not the same number: PSS also counts resident file-backed pages (the Node binary, mapped
  libraries), adding a roughly constant amount per distinct process to every host. That slightly shrinks the
  ratio between hosts, which is conservative for Light's claim.

On Linux, processes whose `environ` cannot be read (other users' processes, which the sandbox `HOME` match never
needs) and processes that vanish while being listed are skipped and counted in `meta.skipped`.

## Extensions

`benchmarks/extensions/` pins 20 real public Pi extensions to exact versions (`package.json` and
`package-lock.json`); `public.json` fixes their order. A run with N extensions loads the first N, so the 10-set is
a prefix of the 20-set. Packages load by path from `node_modules`, not installed into the sandbox.

**Selection rule** (applied 2026-12-03): npm packages with the `pi-package` keyword, ordered by monthly downloads
from the npm registry search API, skipping packages that

- ship only skills or prompts (no extension code),
- need an account, API key or login before they load,
- are prereleases,
- conflict with a higher-ranked pick (registering the same command), or
- block the TUI with an interactive first-run prompt.

Skipped under this rule: `modern-web-guidance`, `glimpseui` (skills only), `pi-mcp-extension` (conflicts with
`pi-mcp-adapter` over `/mcp`), `@postman/postman-plugin`, `@onkernel/browser-loop`,
`@langchain/langsmith-pi-extension`, `@datadog/pi-plugin` (account or key), `@agimon-ai/*` (prereleases),
`pi-claude-bridge` (a model provider that needs a Claude account), `gentle-pi` (first-run consent prompt). The
list was not chosen by size or by how well a package loads in the shared host. `@juicesharp/rpiv-i18n` is
installed as a peer of the `rpiv-*` packages and `pi-advisor-flow` but is not loaded as an extension.

| # | package | | # | package |
|---:|---|---|---:|---|
| 1 | `billion-context@0.1.218` | | 11 | `@juicesharp/rpiv-ask-user-question@2.16.0` |
| 2 | `pi-mcp-adapter@7.0.1` | | 12 | `@tintinweb/pi-subagents@0.26.3` |
| 3 | `pi-web-access@0.48.0` | | 13 | `pi-rtk-optimizer@0.9.0` |
| 4 | `pi-subagents@0.90.0` | | 14 | `pi-lens@4.5.3` |
| 5 | `pi-sleep-agent@0.8.23` | | 15 | `pi-advisor-flow@0.18.0` |
| 6 | `openwiki@0.9.0` | | 16 | `@opengsd/gsd-core@1.24.0` |
| 7 | `context-mode@2.2.5` | | 17 | `pi-simplify@0.2.3` |
| 8 | `pi-deltabox@0.1.7` | | 18 | `@getpipher/vision@0.5.3` |
| 9 | `@dietrichgebert/ponytail@5.3.3` | | 19 | `@plannotator/pi-extension@0.29.17` |
| 10 | `cc-safety-net@2.9.1` | | 20 | `@juicesharp/rpiv-todo@2.16.0` |

**One extension spawns a child process per session: `pi-deltabox`** (#8, so it is in the 10- and 20-sets). Each
session starts its own native `deltabox` process. That child costs the same memory whether Pi runs stock, in a
dedicated host or in the shared host: Light shares the Node side of Pi, not processes that extensions start. It is
in the set because real setups have such children (MCP servers are the common case) and they dilute the savings
at the whole-tree level; the report shows them under *child*. `pi-mcp-adapter` is loaded with no MCP servers
configured, so it spawns nothing; its servers would add a per-session cost of the same kind.

`npm ci` uses `.npmrc` with `legacy-peer-deps` (the peers are Pi itself, which comes from `host/`) and
`ignore-scripts` (no package in the set needs its install script to load).

### Your own extensions

Write an extension set and a matrix that points at it, anywhere outside the repo, and run that matrix:

```json
{ "root": "/Users/me/.pi/agent/git", "packages": ["github.com/me/my-ext", "github.com/me/other-ext"] }
```

```json
{
  "name": "mine",
  "extensionSet": "my-set.json",
  "hosts": ["dedicated", "shared"],
  "extensions": [0, 2],
  "sessions": [5, 10]
}
```

`packages` are package directories (each with a `package.json` that Pi can load), relative to `root`, which is
relative to the set file. Keep these results local: they describe your setup, not the published benchmark.

## Matrix files

| key | meaning | default |
|---|---|---|
| `name` | names the output file | required |
| `extensionSet` | set file, relative to the matrix | required |
| `hosts` | any of `stock`, `dedicated`, `shared` | required |
| `extensions` | extension counts; each loads the first N of the set | required |
| `sessions` | session counts to sample memory at; the largest is how many open | required |
| `phases` | any of `startup`, `memory`, `churn`, `latency` | all |
| `startupRuns` | warm startups per cell | 3 |
| `churnRounds` | close/open rounds | 10 |
| `wakes` | nap/wake cycles timed during latency (Light only) | 3 |
| `settleSeconds` | wait before each memory sample | 5 |

Checked in: `smoke.json` (1–2 sessions, plumbing check, either OS), `local.json` (10 and 30 sessions with 0, 10
and 20 extensions; the published local run), `ci.json` (5, 10 and 15 sessions without latency, for a ~7 GB macOS
CI runner) and `ci-linux.json` (the same with 5, 10 and 20 sessions, for the 16 GB Linux runner).

Useful flags for `run`: `--hosts shared dedicated` runs a subset of the matrix's hosts, `--settle S` overrides
`settleSeconds`, `--out PATH` picks the result file (default `benchmarks/results/<date>-<name>-<platform>.json`, never
overwritten), `--keep` keeps the sandboxes. Results are written after every cell, so an interrupted run keeps
what it finished. The exit status is 1 if any cell failed; the report lists the failures.

## Stalls

`stalls.py` measures what synchronous work in one session costs the others
([#9](https://github.com/jdtzmn/light/issues/9)). Per host model (`dedicated`, `shared`) it opens an offender and a
victim session with `blocker.mjs` loaded, types into the victim throughout, and has the offender run `/stall` with a
CPU loop, `spawnSync`, sync file I/O and a cold import, `--rounds` times each, after a quiet baseline window. The
report gives the victim's key-to-paint p50/p99/max per kind against the 100 ms gate, and on the shared host how many
stall lines `lightd.log` got, how many stalls `light status` blamed on the offender, and whether the last one named
`blocker.mjs`. Same setup and sandboxing as `bench.py`.

```sh
python3 benchmarks/stalls.py run                                # both hosts, 10 rounds (~5 min; quiet machine)
python3 benchmarks/stalls.py report benchmarks/results/<run>.json
```

## Gates

From the [server plan](../docs/plans/pi-server-plan-2026-12-02.md), judged on the shared host at every extension
count:

| gate | measured as |
|---|---|
| ≥2× lower footprint than dedicated at 10 sessions | dedicated ÷ shared whole-tree footprint, 10 sessions awake |
| p99 key-to-paint under 100 ms while another session starts or wakes | p99 over every key timed in the latency phase |
| under ~1 MiB retained per closed session | churn slope |

The 20-extension set is the headline. A gate the run did not measure (for example latency in CI) shows as *not
measured*.

## Chart

`chart.py` draws the headline chart in the top-level README from one or more result files: awake whole-tree
footprint against sessions open, one line per host, for one extension count (default: the largest in the results).
Later files override earlier ones cell by cell, so a re-run of one cell can be layered over a full run. The
multiplier callout is stock Pi ÷ shared at the largest session count. The SVG has no dependencies and follows the
viewer's light or dark mode through `prefers-color-scheme`.

```sh
python3 benchmarks/chart.py benchmarks/results/<run>.json --extensions 20 --out memory.svg
python3 -m unittest discover -s benchmarks  # chart tests
```

## CI

[`benchmark.yml`](../.github/workflows/benchmark.yml) runs the full matrix on every `v*` tag, on two
runners in parallel: `macos-15` with `matrix/ci.json` and `ubuntu-24.04` with `matrix/ci-linux.json`. Run by hand
(`gh workflow run benchmark.yml --ref <branch>`), it runs `matrix/smoke.json` on both to check the plumbing in
minutes; add `-f matrix=ci` for the full matrix and `-f platform=linux` (or `macos`) for one platform.

- `macos-15` has as little as 7 GB, so ci.json stops at 15 sessions. `ubuntu-24.04` has 16 GB and 4 vCPUs, so
  ci-linux.json reaches 20. Neither runs the latency phase, and shared-runner startup times are noisy.
- Each platform's run is judged on its own. A platform whose every cell passed commits its JSON and report to
  `results/` on the [`benchmarks`](https://github.com/jdtzmn/light/tree/benchmarks) branch, named
  `<date>-<matrix>-<platform>-<ref>-<sha>`, and its chart as `memory-macos.svg` or `memory-linux.svg`. A platform
  with a failed cell keeps its output only as a workflow artifact, and the commit message and job summary say so.
- `memory.svg`, the chart the top-level README shows, is redrawn from the Linux run (`CHART_PLATFORM` in the
  workflow; its metric is named in the chart subtitle) so it can show 20 sessions. If the Linux run fails, the
  previous `memory.svg` stays; it is never redrawn from macOS as a fallback.
- Only `v*` tags and full-matrix runs started on `main` publish. A smoke run, or any run on another branch, only
  uploads artifacts. One publish job makes one commit, and runs are serialized, so the two platforms do not race.

Nothing is committed to `main`.

## Why a custom runner

No benchmark library measures what this needs: the memory of a whole process tree (including detached daemons)
behind long-lived interactive TUI sessions.

- [hyperfine](https://github.com/sharkdp/hyperfine) times commands that exit; `--parameter-list` would cover a
  startup matrix, but Pi's TUI never exits, so it would time a wrapper that drives tmux, which is this runner.
- [pyperf](https://github.com/psf/pyperf), [asv](https://github.com/airspeed-velocity/asv) and criterion time
  code in their own process.
- [github-action-benchmark](https://github.com/benchmark-action/github-action-benchmark) stores a history of
  results on a branch and alerts on regressions, but publishes its charts through GitHub Pages and its alerts
  would fire on the startup noise of shared CI runners. Storing a JSON history
  on a branch is a few lines of workflow.

So `bench.py` grows out of the earlier `compare.py` (removed; its results from 2026-12-01 are in `results/` and
it is in git history at 8a49051): stdlib Python, tmux, and `/usr/bin/footprint`.
