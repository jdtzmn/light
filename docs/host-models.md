# Host models

| Model | What it is | Status |
|---|---|---|
| `shared` | Many sessions in one Node isolate, each with its own extension module state | **Default.** Passes parity: 11/11 behaviour, 10/10 screens ([parity-shared](benchmarks/parity-shared-2026-12-02.md)); 0 failures with real extensions that stock Pi passes ([real-extensions-shared](benchmarks/real-extensions-shared-2026-12-02.md)) |
| `dedicated` | One Pi process per session on its own PTY | Opt-in. Passes parity: 11/11 behaviour, 10/10 screens. The closest to stock `pi` |
| `worker` | One Node worker thread per session, several per process | Passes parity, but saves nothing with real extensions |

The shared host is the default because each extra session costs a fraction of a process (see [Memory](#memory)).
What you give up for that:

- **One JS thread per shard.** Up to 10 sessions share a Node process, so an extension that blocks the event loop
  (`spawnSync`, large synchronous file I/O, a CPU loop) freezes the other sessions in its shard until it stops.
  [Troubleshooting](troubleshooting.md) covers how to find it and what Light does about it. Even
  without a stall, a session that starts or wakes holds the thread briefly: in a run with 10 sessions and 10
  extensions, a keystroke in a neighbour waited up to about 60 ms (p99) while another session started, and about
  35 ms while one woke ([#127](https://github.com/jdtzmn/light/issues/127)).
- **Extensions that patch Pi's shared objects or process-wide state.** Light gives each session its own module
  instances, `process.env`, `process.cwd()` and stdio, but state that is process-wide by nature is shared: chalk's
  color level, the theme and `process.title` ([#11](https://github.com/jdtzmn/light/issues/11)), and `/dev/tty` and
  process-group signals ([#24](https://github.com/jdtzmn/light/issues/24)). A synchronous lock one extension takes
  can wait on another session in its shard ([#67](https://github.com/jdtzmn/light/issues/67)).
- **Terminal capabilities are per shard.** Pi's terminal library keeps one terminal's keyboard protocol, cell size and
  image support for every session in a shard. This matters only when sessions of one shard run in different terminal
  apps, for example Ghostty and Terminal.app ([#130](https://github.com/jdtzmn/light/issues/130)).
- **Slower starts.** `lightd` starts an idle shard (the spare) along with itself, so the first session doesn't wait
  for one, and that Node process costs memory until `lightd` exits. A shard's first extension load is slow with an
  empty transform cache: about 31 s for 20 extensions, and 3–5 s once warm, measured before
  [#101](https://github.com/jdtzmn/light/issues/101) and [#109](https://github.com/jdtzmn/light/issues/109) sped it up.
  A shard that starts because the others are full pays that too ([#23](https://github.com/jdtzmn/light/issues/23)).
  Opening many sessions at once is throughput-limited: the 8th–10th session of a shard can start 2–4× slower than the
  2nd–7th ([#99](https://github.com/jdtzmn/light/issues/99)).
- **A crash takes the shard's sessions with it.** If a shard's Node process dies, every session in it is interrupted.
  Those with a session file are relaunched from it in a new shard; the rest end. A dedicated host's crash affects one
  session.

To use `dedicated` hosts instead, set `host.model` in `~/.config/light/config.json`:

```json
{ "host": { "model": "dedicated" } }
```

or set `LIGHT_HOST_MODEL=dedicated` in the environment of the `light` that starts `lightd`. A running `lightd` keeps
its model until it exits or until `light reload`, which moves running sessions to the new model when they are idle (see [Reloading](configuration.md#reloading)). `light` warns when the model it
wants differs from the running `lightd`'s, so after upgrading from a release that ran `dedicated` hosts by default you
see that warning until the old `lightd` exits after its last session.

## Memory

![Memory with N Pi sessions open: stock Pi and Light](https://github.com/jdtzmn/light/raw/benchmarks/memory.svg)

Every session loads the same 20 public Pi extensions, and memory is the macOS physical footprint of the whole process
tree, including the child processes extensions spawn. Stock Pi runs one process per session. Light's default shared
host runs every session in one Node process with its own extension instances, so each extra session costs a fraction
of a process. (Light's `dedicated` host, one Pi process per session, tracks stock Pi closely and isn't shown.) Child
processes that extensions start cost the same with or without Light.

The chart comes from the latest run of the [Benchmark workflow](../.github/workflows/benchmark.yml) (every release tag;
5, 10 and 15 sessions on a GitHub `macos-15` runner) and lives with the raw data on the
[`benchmarks`](https://github.com/jdtzmn/light/tree/benchmarks) branch. [`benchmarks/`](../benchmarks/README.md) explains
the method and how to run it yourself, including with your own extensions. Startup time, memory kept after sessions
close, and typing latency are in the latest local [report](benchmarks/), with each gate from the
[server plan](plans/pi-server-plan-2026-12-02.md) marked.

A shard grows as its sessions work, and gives most of that back only when its process exits. So `lightd` moves the
sessions off one that has grown too large, or has few left, as each goes idle, and lets it exit
([when](troubleshooting.md#what-light-does-on-its-own)).
