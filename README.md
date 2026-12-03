<div align="center">

# Light

**Run many Pi agents. Detach, reattach, and use less memory.**

</div>

Light hosts [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding-agent sessions behind one
small Rust daemon. Start a session, detach from it, and attach again later from any terminal. You still get stock
Pi's TUI, unchanged, and parity tests compare it cell by cell against plain `pi`.

```
  light ──┐                    ┌── Pi session ┐
  light ──┼── lightd (broker) ─┼── Pi session ├── one process each (dedicated, default)
  light ──┘    unix socket     └── Pi session ┘   or many in one Node process (shared, experimental)
```

## Why

- **Agents outlive terminals.** Sessions keep running when you detach or close the window. Reattach from another terminal or an SSH login.
- **It's just Pi.** Pi 1.7.0 runs with your own extensions and settings. Light only adds the plumbing around it.
- **Less memory per agent** *(in progress)*. A stock `pi` process costs about 225 MiB with real extensions. Light's
  shared host runs many sessions in one Node isolate and gives each one private extension state, at about
  35 MiB of footprint per extra session. [Numbers below.](#memory)

## Install

Light needs Node 24 at runtime (tested with 24.16.0), on `PATH` or set in `LIGHT_NODE`.

**From a release** (macOS arm64/x86_64, Linux x86_64/arm64), installed into `~/.local` (override with `PREFIX`):

```sh
gh api repos/jdtzmn/light/contents/scripts/install.sh -H 'Accept: application/vnd.github.raw' | sh
```

Or download `light-<version>-<target>.tar.gz` from [Releases](https://github.com/jdtzmn/light/releases) and
unpack it anywhere: `lightd` finds its host in `share/light/host` next to `bin/`.

**From source** (needs Rust):

```sh
git clone git@github.com:jdtzmn/light.git && cd light
cargo build --release
(cd host && npm ci)     # pins @earendil-works/pi-coding-agent 1.7.0
```

The binaries are `target/release/light` and `target/release/lightd`; they find the host scripts in this checkout.
`scripts/dist.sh` packages the same archive the releases ship.

## Quick start

```sh
export PATH="$PWD/target/release:$PATH"
lightd &                         # the broker; one per user
light new                        # start Pi here, in your cwd with your env
                                 # ...work, then press Ctrl-\ d to detach
light list
light attach <id>
```

Pass Pi arguments after `--`, for example `light new -- --continue`. A real `light list` with one detached
session looks like this:

```console
$ light list
{"op":"list","sessions":[{"activity":"unknown","attached":false,"hostPid":20368,"id":"hc3YPng-3","renderer":"awake"}]}
```

## Commands

| Command | Does |
|---|---|
| `light new -- [pi args]` | Start a Pi session in the current directory and attach to it |
| `light attach ID` | Attach to a session (and wake it if it is napped) |
| `light list` | List sessions as JSON: id, attached, renderer, activity, host pid |
| `light status ID` | One session's status |
| `light detach ID` | Detach whichever client is attached |
| `light nap ID` | Drop the session's renderer. The agent keeps running |
| `light wake ID` | Rebuild the renderer |
| `light kill ID` | Quit the session (forced after 5 s) |

While attached, press **Ctrl-\ then d** to detach. Press Ctrl-\ twice to send one Ctrl-\. One broker holds up to
32 sessions.

## Configuration

All configuration is through environment variables. The variables marked with `lightd` are read when the daemon starts.

| Variable | Default | |
|---|---|---|
| `LIGHT_SOCKET` | `$XDG_RUNTIME_DIR/light/light.sock`, else `/tmp/light-<uid>/light.sock` | Broker socket. It must sit in a private (0700) directory |
| `LIGHT_NODE` | `node` on `PATH` | `lightd`: absolute path to the Node binary for hosts |
| `LIGHT_HOST_MODEL` | `dedicated` | `lightd`: `dedicated`, `worker`, or `shared` (see below) |
| `LIGHT_SESSIONS_PER_HOST` | 5 (`worker`), 50 (`shared`) | `lightd`: sessions per shard process |
| `LIGHT_STORAGE_ROOT` | `<socket dir>/storage` | `lightd`: private per-session storage |
| `LIGHT_PI_HOST`, `LIGHT_WORKER_HOST`, `LIGHT_SHARED_HOST` | `host/*.mjs` in the build checkout | `lightd`: host script for each model |
| `LIGHT_ID_FD` | none | `light new`/`attach`: write the session id to this fd (≥ 3), for scripts |

### Host models

| Model | What it is | Status |
|---|---|---|
| `dedicated` | One Pi process per session on its own PTY | **Default.** Passes parity: 11/11 behaviour, 10/10 screens |
| `worker` | One Node worker thread per session, several per process | Passes parity, but saves nothing with real extensions |
| `shared` | Many sessions in one Node isolate, each with its own extension module state | **Experimental.** Parity testing in progress |

## Memory

Whole-process-tree physical footprint, real extension set, 10 sessions
([children-footprint](docs/benchmarks/children-footprint-2026-12-02.md)):

| | 10 sessions |
|---|---|
| Stock Pi, 10 `pi` processes | 3041 MiB |
| One shared isolate (prototype, no extension isolation) | 1240 MiB (1077 after GC) |

About 770 MiB of that is child processes that extensions spawn, mostly one MCP server pair per session, and a shared
host does not remove them. The prototype above let extensions leak state across sessions. The shared host now
gives each session its own extension instances, which costs about 29 MiB of heap and 35 MiB of footprint per extra
session, against about 225 MiB for a stock process
([vm-loader](docs/benchmarks/shared-isolate-vm-loader-2026-12-02.md)). End-to-end numbers for `lightd` with
`LIGHT_HOST_MODEL=shared` are not measured yet.

Napping a dedicated session saves only 2 to 7% with real extensions
([host bake-off](docs/benchmarks/host-bakeoff-extensions-2026-12-01.md)).

## Development

```sh
cargo test                   # broker and client protocol
(cd host && npm test)        # hosts, extension isolation, storage
```

The parity harness, which replays scenarios against stock Pi and Light, is in [`tests/harness`](tests/harness).
See [parity-2026-12-01](docs/benchmarks/parity-2026-12-01.md) for how to run it.

## Further reading

- [Current plan](docs/plans/pi-server-plan-2026-12-02.md): the shared host, its gates for becoming the default, and open risks
- [Implementation plan](docs/plans/pi-server-implementation.md): boundaries, the terminal protocol, and the nap contract
- [Benchmarks](docs/benchmarks/): host bake-offs, parity, and shared-isolate experiments

## License

TBD.
