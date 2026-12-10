<div align="center">

# Light

**Run many Pi agents and use less memory.**

</div>

Light hosts [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding-agent sessions behind one
small Rust daemon. A session lives as long as its terminal, as with plain `pi`. You still get stock Pi's TUI,
unchanged, and parity tests compare it cell by cell against plain `pi`.

```
  light ──┐                    ┌── Pi session ┐
  light ──┼── lightd (broker) ─┼── Pi session ├── many in one Node process (shared, default)
  light ──┘    unix socket     └── Pi session ┘   or one process each (dedicated, opt-in)
```

## Why

- **It's just Pi.** Pi 1.9.0 runs with your own extensions and settings. Light only adds the plumbing around it.
- **Less memory per agent.** A stock `pi` process costs about 225 MiB with real extensions. Light's default shared
  host runs many sessions in one Node isolate and gives each one private extension state, at about 35 MiB of
  footprint per extra session. It shares a thread between sessions, so it has [costs](#host-models); `dedicated`
  hosts give each session its own process instead. [Numbers below.](#memory)

## Install

Light needs Node 24.8 or newer at runtime, on `PATH` or set in `LIGHT_NODE`. Node 24 (24.16.0) is the tested baseline; CI runs the tests on Linux for every PR, and on macOS and Node 26 (Linux) in a nightly run and on PRs labelled `macos`.

**From a release** (macOS arm64/x86_64, Linux x86_64/arm64), installed into `~/.local` (override with `PREFIX`):

```sh
curl -fsSL https://raw.githubusercontent.com/jdtzmn/light/main/scripts/install.sh | sh
```

Or download `light-<version>-<target>.tar.gz` from [Releases](https://github.com/jdtzmn/light/releases) and
install it with `light-<version>-<target>/bin/lightd install PREFIX`. Each release's host goes in
`share/light/<version>/host`, so upgrading leaves a running `lightd` on its own release's files; an install removes
the releases no `lightd` runs.

**With Homebrew** (macOS arm64/x86_64, Linux x86_64/arm64), from the release archives:

```sh
brew install jdtzmn/light/light
```

This installs `node@24`, and `light` and `lightd` use it unless `LIGHT_NODE` is set. A running `lightd` needs its own
release's files, and `brew upgrade` deletes the old release, so upgrade with no session running. To upgrade with
sessions open, keep the old release with `HOMEBREW_NO_INSTALL_CLEANUP=1 brew upgrade light` and stop its `lightd`
(`pkill -x lightd`) when its sessions are done; `brew cleanup light` then removes it. A `lightd` whose files are gone
keeps the sessions it has, but one that has to start a new host fails with a "Cannot find module" error.

**With Nix** (macOS arm64, Linux x86_64/arm64), built from source at the revision you name, so `main` works between releases:

```sh
nix run github:jdtzmn/light                          # run it once
nix profile install github:jdtzmn/light              # or install `light` and `lightd`
nix run github:jdtzmn/light/<tag-or-commit>          # or pin a revision (releases from the one after beta.3)
```

The package brings its own Node 24 (`LIGHT_NODE` is set to it unless you set one), so nothing else is needed. Each
store path is one release, so upgrading leaves a running `lightd` on its own files until you garbage-collect it.
nixpkgs dropped Intel Macs in 26.11, so there the flake does not build; use a release archive.

**From source** (needs Rust):

```sh
git clone https://github.com/jdtzmn/light.git && cd light
cargo build --release
(cd host && npm ci)     # pins @earendil-works/pi-coding-agent 1.9.0
```

The binaries are `target/release/light` and `target/release/lightd`; they find the host scripts in this checkout.
`scripts/dist.sh` packages the same archive the releases ship.

## Quick start

```sh
export PATH="$PWD/target/release:$PATH"
light                            # start Pi here, in your cwd with your env
light ls                         # from another terminal: the sessions lightd runs
light -c                         # after /quit or closing the terminal: continue where you left off
```

The first `light` starts the broker, `lightd`, and `lightd` exits a few seconds after its last session ends. Every
argument Light does not use goes to Pi, so `light --continue` is `pi --continue`, and `alias pi=light` works.
Closing the terminal ends its session as `/quit` does, so the session file is complete and `light -c`, `light -r`
or `light --session` resumes it. Sessions are saved where stock Pi saves them (`~/.pi/agent/sessions`, or your
`--session-dir`, `PI_CODING_AGENT_SESSION_DIR` or settings), so `light -c`, `light -r` and `light --session` find
sessions you started with `pi`, and `pi -c` finds Light's. If the session you continue is already open in another
Light session, `light` says which one and exits rather than open the file twice, and Pi's `/resume` inside a
session will not switch to it either; use the terminal that has it. Only hosted sessions are checked: `light -p`, non-TTY runs and stock `pi` can still open a
file a Light session has open. `light ls` with two sessions looks like this:

```console
$ light ls
SESSION       FOLDER                   MODEL   STATE  ACTIVITY  AGE
1 alpha-work  …ate/tmp/l28/proj/alpha  shared  awake  unknown   21s
2             …vate/tmp/l28/proj/beta  shared  awake  unknown   9s
```

## Commands

| Command | Does |
|---|---|
| `light [pi args]` | Start a Pi session in the current directory, in this terminal |
| `light ls [--json]` | List sessions as a table, or as JSON |
| `light status SESSION` | One session's status as JSON |
| `light kill SESSION` | Quit the session (forced after 5 s) |
| `light -- [pi args]` | The same as `light [pi args]`, with every argument going to Pi, even `ls` or `--help` |

SESSION is the session's number from `light ls`, its Pi session name (`-n`), its folder name, or a prefix of its
ID, tried in that order. The first of these that matches any session decides, so a number wins over a name that
looks like one, and a reference that matches several sessions of that kind is an error that lists them. Numbers
count up from 1 for each run of `lightd` and are not reused while it runs, and an ended session's number is an
error rather than a name or folder.

Light automatically drops the renderer after the terminal has been unfocused for two seconds, then rebuilds it on
focus or keyboard input. Until Light receives a focus report, 15 minutes without terminal input triggers a nap
instead. A known-focused terminal stays awake. Light defers auto-nap while a dialog or external editor has the
terminal; the agent can keep working while the renderer naps. A napped fullscreen pane keeps its last frame on
screen, with `napping` in Pi's footer status line, until the session wakes or the pane is resized (a resize clears
it). To turn napping off, set `nap.enabled` to `false` (or `LIGHT_NAP_ENABLED=0`); the `nap.*` settings (see
[Configuration](#configuration)) also change the two waits.

Pi's commands (`install`, `remove`, `uninstall`, `update`, `list`, `config`, `auth`, `mcp`), its non-interactive
modes (`-p`, `--mode json|rpc`, `--export`, `--list-models`) and any run whose stdin or stdout is not a terminal
(where Pi prints instead of starting its TUI) run Pi directly, without a session. `light --help` shows Light's
help; `light -- --help` shows Pi's.

If everything is slow, one session's extension may be blocking the shared host. `light ls --json` and `light status`
give that session a `blocked` field (`count`, `worstMs`, and the `last` stall's `ms`, `extension` and `at`), and
`lightd-<release>.log` has a line for each stall naming the session and extension. Light never prints this into a session.
`light kill` ends a session stuck in a loop: in the shared host it cuts the session's code off and leaves the other
sessions running, or, when the loop is another session's, says which session to kill instead. A loop it cannot cut
off without risk to the other sessions (one inside Light's own code, say) it leaves running, and says why.
A session whose extension keeps blocking the shared host (other sessions frozen for 20 session-seconds within a
minute), or keeps it busy for 15 s at once, moves to its own process: after its turn, or, for one stuck 15 s, by
cutting the turn off (one whose extension hangs while loading for a minute ends instead, as it would hang again
wherever it reopened). It resumes from its session file in the same terminal with a notice saying why, and
`light ls --json` gives it a `moved` field with the same text. A session left waiting on work that a cut-off threw away
restarts the same way in another shared host, and the host it left takes no new sessions and exits after its last one.

A shared host keeps whatever a closed session's extensions leave reachable, so `lightd-<release>.log` names each closed
session still held in memory, and a host that has held enough (or closed 80 sessions) retires: new sessions start
in another host, and the old one stops when its last session ends.

Closing the terminal, or `light` dying, quits its session as `/quit` does: a Light session ends with its terminal
([#88](https://github.com/jdtzmn/light/issues/88)).
The broker has no cap on sessions or clients. When it runs out of file descriptors it refuses a new session or client with `too many open files; close some sessions`, and the sessions it has keep working.

Upgrading Light leaves the older release's `lightd` running its sessions on that release's host files. The new
`light` starts its own `lightd` beside it. `light ls`, `status` and `kill` cover the sessions of both,
and session numbers never repeat between them. `light ls` adds a `RELEASE` column while sessions of another release run,
and marks those of a `lightd` from 0.1.0-beta.2 or earlier `legacy`. A session file open in one release's session
is refused to the other's, as within one release. A `legacy` `lightd` takes no part in that check, so while one runs,
`light -c`, `--session` and `-r` warn that its sessions' files can be opened twice. Each `lightd` exits after its last
session.

If `light` says `lightd at … is from Light …`, `LIGHT_SOCKET` names a socket another release's `lightd` serves. Unset
it, point it elsewhere, or stop that `lightd` with `pkill -x lightd` (this stops every release's): its sessions quit as
with `/quit`, and `light -r` resumes them.

## Configuration

Light reads settings from a user config file, a project config file, and environment variables. For each setting,
an environment variable wins over the project file, which wins over the user file, which wins over the default.

| File | Location |
|---|---|
| User | `$XDG_CONFIG_HOME/light/config.json` (when absolute), else `~/.config/light/config.json` |
| Project | `.light/config.json` in the directory you run `light` from (parent directories are not searched) |

Both are JSON, like Pi's `settings.json`. A missing file is fine. `light` reads them when it starts a session, not
for `light ls` or `kill`.

```json
{ "host": { "model": "shared", "sessionsPerShard": 8 }, "nap": { "afterBlurMs": 5000 } }
```

| Key | Type | Default | Environment variable |
|---|---|---|---|
| `host.model` | `dedicated`, `worker` or `shared` | `shared` | `LIGHT_HOST_MODEL` |
| `host.sessionsPerShard` | positive integer | 5 (`worker`), 10 (`shared`) | `LIGHT_SESSIONS_PER_HOST` |
| `host.workerHeapMb` | positive integer | 2048 | `LIGHT_WORKER_HEAP_MB` |
| `nap.enabled` | `true` or `false` | `true` | `LIGHT_NAP_ENABLED` |
| `nap.afterBlurMs` | positive integer, milliseconds | 2000 | `LIGHT_NAP_BLUR_MS` |
| `nap.afterIdleMs` | positive integer, milliseconds | 900000 (15 minutes) | `LIGHT_NAP_IDLE_MS` |

With `nap.enabled: false`, sessions never nap. `nap.afterBlurMs` is how long the terminal stays unfocused before the
renderer naps, and `nap.afterIdleMs` is how long a terminal that never reports focus may go without input or output.

One `lightd` serves every project and terminal, and it starts with the settings of whichever `light` started it.
That makes every `host.*` and `nap.*` key a user-wide setting, so a project file cannot set them: `light` warns and
ignores them there. Put them in your user file or the environment. A running `lightd` keeps its settings until it
exits or you reload them, so when you start a session, `light` warns if the running daemon's host model or sessions
per shard differ from what your configuration asks for. (`host.workerHeapMb` and the `nap.*` keys are not reported by
the daemon, so they are not compared.) Light does not cap how many sessions one `lightd` holds, so there is no such
key.

### Reloading

`light reload` reads the configuration the way a new session does (environment, then the user file) and sends the
`host.*` and `nap.*` values to the running `lightd`, which uses them for what it starts next, without ending any
session:

- New sessions are placed with the new `host.model` and `host.sessionsPerShard`, and new shards start with the new
  `host.workerHeapMb`.
- Running sessions stay on the hosts they have, and those hosts exit as their sessions end, as they always have. A new
  session never joins a host of the old model, and `light ls` shows each session's own host model.
- A session whose shard crashes is relaunched with the settings in force now.
- The `nap.*` settings are the exception: they apply to running sessions too, since napping is `lightd`'s own timer.
  Turning `nap.enabled` off cancels a nap that was due, turning it on or changing a wait starts the wait again from
  now, and a session that is already napped stays napped until focus or input wakes it.

```console
$ light reload
lightd: host.model dedicated → shared (applies to new sessions; 12 sessions stay on dedicated hosts)
```

It prints `lightd: settings unchanged` when nothing differs, and `lightd is not running; nothing to reload` (without
starting one) when there is no daemon. A mistake in the configuration fails the command and leaves `lightd`'s
settings as they were. Reload replaces all six settings with what a launch from this terminal would start, so a
setting you removed returns to its default, even one a hand-run `lightd` took from its own environment. It does not
move running sessions, and nothing reloads on its own when a file changes.

A mistake in a key Light knows (invalid JSON, a value of the wrong type, `host.model` set to something else, a
count of 0) stops `light` before anything starts, with the file and key in the message. A key Light does not know
is ignored with a warning that lists the valid keys, so a config written for a newer Light still works.

Everything else is environment-only. The variables marked with `lightd` are read when the daemon starts, from the
environment of the `light` that starts it (with the user file's `host.*` and `nap.*` values filled in for any variable
you did not set). `lightd` writes its errors to `lightd-<release>.log` beside the socket, and `light` prints the end of that log
when `lightd` fails to start.

| Variable | Default | |
|---|---|---|
| `LIGHT_SOCKET` | `$XDG_RUNTIME_DIR/light/light-<release>.sock`, else `/tmp/light-<uid>/light-<release>.sock` | Broker socket, one per release. It must sit in a private (0700) directory. `light` also reaches the `lightd`s of the other `*.sock` files beside it |
| `LIGHT_NODE` | `node` on `PATH` | `lightd`: absolute path to the Node binary for hosts, used as given. `light` runs Pi directly with it too. Unset, worker and shared shards run the executable the `node` on `PATH` reports as `process.execPath`, so a version-manager shim works |
| `LIGHT_HOST_MODEL` | `shared` | `lightd`: `dedicated`, `worker`, or `shared` (see below). Also `host.model` |
| `LIGHT_SESSIONS_PER_HOST` | 5 (`worker`), 10 (`shared`) | `lightd`: sessions per shard process. Also `host.sessionsPerShard` |
| `LIGHT_NAP_ENABLED`, `LIGHT_NAP_BLUR_MS`, `LIGHT_NAP_IDLE_MS` | `true`, 2000, 900000 | `lightd`: auto-nap on or off (`true`, `false`, `1`, `0`) and its two waits in milliseconds. Also `nap.*` |
| `LIGHT_PI_HOST`, `LIGHT_WORKER_HOST`, `LIGHT_SHARED_HOST` | `host/*.mjs` in the build checkout | `lightd`: host script for each model. `light` runs Pi directly through `LIGHT_PI_HOST` |
| `LIGHT_ID_FD` | none | New sessions: write the session id to this fd (≥ 3), for scripts |

You can still run `lightd` yourself, for example in the foreground to watch its errors. It then stays up until
its first session has come and gone.

### Host models

| Model | What it is | Status |
|---|---|---|
| `shared` | Many sessions in one Node isolate, each with its own extension module state | **Default.** Passes parity: 11/11 behaviour, 10/10 screens ([parity-shared](docs/benchmarks/parity-shared-2026-12-02.md)); 0 failures with real extensions that stock Pi passes ([real-extensions-shared](docs/benchmarks/real-extensions-shared-2026-12-02.md)) |
| `dedicated` | One Pi process per session on its own PTY | Opt-in. Passes parity: 11/11 behaviour, 10/10 screens. The closest to stock `pi` |
| `worker` | One Node worker thread per session, several per process | Passes parity, but saves nothing with real extensions |

The shared host is the default because it costs a fraction of a process per extra session (see [Memory](#memory)).
What you give up for that:

- **One JS thread per shard.** Up to 10 sessions share a Node process, so an extension that blocks the event loop
  (`spawnSync`, large synchronous file I/O, a CPU loop) freezes the other sessions in its shard until it stops.
  `light ls --json` and `light status` show which session is `blocked`, and `lightd-<release>.log` names the
  extension. A session that keeps doing this moves to its own process (see above).
  Even without a stall, a neighbour that starts or wakes holds the thread briefly. Known limitation
  ([#127](https://github.com/jdtzmn/light/issues/127)): typing in one session can pause for up to ~160 ms (p99) while
  another session wakes, which happens on every focus change because of auto-nap. In a 10-session, 10-extension run
  the p99 was 106 ms while another session started and 161 ms while one woke, against 44 ms and 25 ms on `dedicated`
  hosts. A fix is planned for the next beta.
- **Extensions that patch Pi's shared objects or process-wide state.** Light gives each session its own module
  instances, `process.env`, `process.cwd()` and stdio, but state that is process-wide by nature is not private:
  chalk's color level, the theme and `process.title` ([#11](https://github.com/jdtzmn/light/issues/11)), and
  `/dev/tty` and process-group signals ([#24](https://github.com/jdtzmn/light/issues/24)). A synchronous lock
  one extension takes can wait on another session in its shard ([#67](https://github.com/jdtzmn/light/issues/67)).
- **Terminal capabilities are per shard.** Pi's terminal library keeps the keyboard protocol, cell size and image
  support of one terminal for every session in a shard. This matters only when sessions of one shard are attached from
  different terminal apps, for example Ghostty and Terminal.app ([#130](https://github.com/jdtzmn/light/issues/130)).
- **Slower starts.** `lightd` starts one idle shard with itself (the spare) so the first session does not wait for
  it, and that Node process costs memory until `lightd` exits. A shard's first extension load with an empty transform
  cache took about 31 s and 3–5 s once warm (measured before #109 and #101), and a shard that starts because the others are full pays
  it too ([#23](https://github.com/jdtzmn/light/issues/23)). Opening many sessions at once is
  throughput-limited, and the 8th–10th session of a shard can start 2–4x slower than the 2nd–7th
  ([#99](https://github.com/jdtzmn/light/issues/99)).
- **A crash takes the shard's sessions with it.** If a shard's Node process dies, every session in it is interrupted.
  Those with a session file are relaunched from it in a new shard; the rest end. A dedicated host's crash affects one
  session.

To use `dedicated` hosts instead, set `host.model` in `~/.config/light/config.json`:

```json
{ "host": { "model": "dedicated" } }
```

or set `LIGHT_HOST_MODEL=dedicated` in the environment of the `light` that starts `lightd`. A running `lightd` keeps
its model until it exits, or until `light reload`, which applies to new sessions only; `light` warns when the
model it wants differs from the running `lightd`'s. Upgrading from a release that ran `dedicated` hosts by default
shows that warning until the old `lightd` exits (it exits after its last session).

## Memory

![Memory with N Pi sessions open: stock Pi, Light dedicated and Light shared](https://github.com/jdtzmn/light/raw/benchmarks/memory.svg)

Every session loads the same 20 public Pi extensions, and memory is the macOS physical footprint of the whole
process tree, including the child processes extensions spawn. Stock Pi and Light's `dedicated` host run one
Pi process per session, so they grow at about the same rate. The default `shared` host runs every session in one Node
process and gives each session its own extension instances, so each extra session costs a fraction of a process.
Child processes that extensions start cost the same with or without Light.

The chart comes from the latest run of the [Benchmark workflow](.github/workflows/benchmark.yml) (every release
tag; 5, 10 and 15 sessions on a GitHub `macos-15` runner) and lives on the
[`benchmarks`](https://github.com/jdtzmn/light/tree/benchmarks) branch with the raw data.
[`benchmarks/`](benchmarks/README.md) explains the method and how to run it yourself, including with your own
extensions. Startup time, memory kept after sessions close, and typing latency are in the latest local
[report](docs/benchmarks/), with each gate from the [server plan](docs/plans/pi-server-plan-2026-12-02.md) marked.

## Development

```sh
cargo test                   # broker and client protocol
(cd host && npm test)        # hosts, extension isolation
```

The parity harness, which replays scenarios against stock Pi and Light, is in [`tests/harness`](tests/harness).
See [parity-2026-12-01](docs/benchmarks/parity-2026-12-01.md) for how to run it.

### Upgrading Pi

Light pins Pi in `host/package.json` and `tests/harness/package.json` and patches a few of its functions as
Node loads them. Each patch is declared in [`host/pi-patches.mjs`](host/pi-patches.mjs) with the exact text it
replaces. Before bumping the pins, check the new release:

```sh
scripts/check-pi-upgrade.sh 1.8.0                    # the new Pi, in a temporary copy; the pins stay as they are
scripts/check-pi-upgrade.sh                          # the pinned Pi
scripts/check-pi-upgrade.sh 1.8.0 --real-extensions  # also your own extensions, stock Pi against the shared host
```

It builds the binaries, checks that every patch still matches, runs the host suite, the parity and screen
scenarios against stock Pi under each host model, and the session tests, then prints a pass/fail summary. It
exits non-zero if any step fails and keeps the logs. Run it with Node 24.16.0 first on `PATH`. A patch that no
longer matches names the file and the line where Pi changed: update the patch in `host/pi-patches.mjs` and the
module that relies on it, then bump both pins together.

## Further reading

- [Current plan](docs/plans/pi-server-plan-2026-12-02.md): the shared host, the gates it had to meet to become the default, and open risks
- [Implementation plan](docs/plans/pi-server-implementation.md): boundaries, the terminal protocol, and the nap contract
- [Benchmarks](docs/benchmarks/): host bake-offs, parity, and shared-isolate experiments

## License

MIT, see [LICENSE](LICENSE). Release archives also ship `THIRD_PARTY_NOTICES.md` with the licenses of the bundled
Rust crates and Node packages.
