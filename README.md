<div align="center">

# Light

**Run many Pi agents and use less memory.**

</div>

Light runs [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding-agent sessions behind one small
Rust daemon, so up to ten agents share one Node process instead of each starting its own. Each session is still stock
Pi: the same TUI, your extensions and settings, and it lives as long as its terminal. Parity tests compare Light's
screen with plain `pi`, cell by cell.

```
  light ──┐                    ┌── Pi session ┐
  light ──┼── lightd (broker) ─┼── Pi session ├── many in one Node process (shared, default)
  light ──┘    unix socket     └── Pi session ┘   or one process each (dedicated, opt-in)
```

## Why

- **It's just Pi.** Light runs Pi 1.9.0 with your own extensions and settings and only adds the plumbing around it.
  `alias pi=light` works.
- **Less memory per agent.** A stock `pi` process with real extensions takes about 225 MiB. Light's default shared
  host runs many sessions in one Node process, each with its own extension state, for about 35 MiB per extra session
  ([numbers](#memory)). Sharing a thread has [costs](#host-models); the `dedicated` host gives each session its own
  process instead.

## Install

Light needs Node 24.8 or newer, on `PATH` or named by `LIGHT_NODE`. CI tests Node 24.16.0 on macOS and Linux for every
PR, and Node 26 on Linux every night. The Homebrew and Nix packages bring their own Node.

**From a release** (macOS arm64/x86_64, Linux x86_64/arm64):

```sh
curl -fsSL https://raw.githubusercontent.com/jdtzmn/light/main/scripts/install.sh | sh
```

This installs into `~/.local`; set `PREFIX` to change that. You can also download `light-<version>-<target>.tar.gz`
from [Releases](https://github.com/jdtzmn/light/releases) and run `light-<version>-<target>/bin/lightd install PREFIX`.
Each release keeps its files in `share/light/<version>`, so an upgrade never pulls files out from under a running
`lightd`, and an install removes the releases no `lightd` is using.

**With Homebrew** (macOS arm64/x86_64, Linux x86_64/arm64):

```sh
brew install jdtzmn/light/light
```

The formula installs `node@24` and uses it unless you set `LIGHT_NODE`. `brew upgrade` deletes the previous release's
files, which a running `lightd` needs to start new hosts: it keeps the sessions it has, but starting another fails
with "Cannot find module". Upgrade when no sessions are open, or keep the old release until its sessions end:

```sh
HOMEBREW_NO_INSTALL_CLEANUP=1 brew upgrade light
brew cleanup light      # later, once the old release's sessions have ended
```

**With Nix** (macOS arm64, Linux x86_64/arm64), built from source, so you can run any revision, including `main`
between releases:

```sh
nix run github:jdtzmn/light                          # run it once
nix profile install github:jdtzmn/light              # or install `light` and `lightd`
nix run github:jdtzmn/light/<tag-or-commit>          # or pin a revision (release tags from v0.1.0-beta.4)
```

The package brings its own Node 24. Each release is its own store path, so an upgrade leaves a running `lightd` on
its files until you garbage-collect them. nixpkgs dropped Intel Macs in 26.11, so use a release archive there.

**From source** (needs Rust and Node):

```sh
git clone https://github.com/jdtzmn/light.git && cd light
cargo build --release
(cd host && npm ci)                          # pins @earendil-works/pi-coding-agent 1.9.0
export PATH="$PWD/target/release:$PATH"
```

The binaries find the host scripts in the checkout. `scripts/dist.sh` builds the same archive a release ships.

## Quick start

```sh
light            # start Pi in this directory, with your environment
light ls         # in another terminal: list the running sessions
light -c         # after /quit or closing the terminal: continue where you left off
```

The first `light` starts the broker, `lightd`, which exits a few seconds after its last session ends. Light passes
every argument it doesn't use to Pi, so `light --continue` is `pi --continue`.

A session ends with its terminal: closing the terminal, or `light` dying, quits the session as `/quit` does, so its
file is complete and `light -c`, `light -r` or `light --session` resumes it. Light saves sessions where stock Pi does
(`~/.pi/agent/sessions`, or the directory your `--session-dir`, `PI_CODING_AGENT_SESSION_DIR` or settings name), so
Light resumes sessions you started with `pi`, and `pi -c` resumes Light's.

Light won't open a session file twice. If the session you continue is open in another terminal, `light` says which
one and exits, and Pi's `/resume` won't switch to it either. The check covers hosted sessions only: `light -p`, runs
without a terminal and stock `pi` can still open the file.

`light ls` with two sessions:

```console
$ light ls
SESSION     FOLDER      MODEL   STATE   ACTIVITY  AGE
1 api-auth  ~/code/api  shared  awake   working   3m
2           ~/code/web  shared  napped  idle      41s
```

## Commands

| Command | Does |
|---|---|
| `light [pi args]` | Start a Pi session in the current directory, in this terminal |
| `light ls [--json]` | List sessions as a table, or as JSON |
| `light status SESSION` | Print one session's status as JSON |
| `light kill SESSION` | Quit a session (forced after 5 s) |
| `light reload` | Apply changed `host.*` and `nap.*` settings to the running `lightd` ([Reloading](#reloading)) |
| `light -- [pi args]` | Like `light [pi args]`, but every argument goes to Pi, even `ls` or `--help` |

SESSION is a session's number from `light ls`, its Pi session name (`-n`), its folder name, or a prefix of its ID.
Light tries them in that order, and the first kind that matches any session decides: `2` means session 2 even if a
folder is named `2`. A reference that matches several sessions of one kind is an error that lists them. Numbers count
up from 1 for each `lightd` and aren't reused while it runs, so an ended session's number is an error, not a folder
or name.

Pi's own commands (`install`, `remove`, `uninstall`, `update`, `list`, `config`, `auth`, `mcp`), its non-interactive
modes (`-p`, `--mode json|rpc`, `--export`, `--list-models`) and any run whose stdin or stdout isn't a terminal run Pi
directly, without a session. `light --help` shows Light's help; `light -- --help` shows Pi's.

### Napping

When a session isn't on screen, Light stops its renderer to save memory and CPU: two seconds after its terminal loses
focus, or after 15 minutes without input if the terminal never reports focus. Focus or a keypress wakes it. The agent
keeps working while the renderer naps, and a session doesn't nap while a dialog or an external editor has the
terminal. A napped fullscreen session keeps its last frame on screen, with `napping` in Pi's footer, until it wakes
or you resize the pane (resizing clears it).

To turn napping off, set `nap.enabled` to `false` (or `LIGHT_NAP_ENABLED=0`). The other `nap.*`
[settings](#configuration) change the two waits.

### When something goes wrong

If everything is slow, one session's extension may be blocking the shared host. `light ls --json` and `light status`
give that session a `blocked` field (`count`, `worstMs`, and the `last` stall's `ms`, `extension` and `at`), and
`lightd-<release>.log` logs each stall with the session and extension. Light never prints these into a session.

`light kill` ends a session stuck in a loop. In the shared host it cuts that session's code off and leaves the other
sessions running. If the loop is another session's, it tells you which one to kill instead. If it can't cut the loop
off without risk to the other sessions (a loop inside Light's own code, say), it leaves the session running and says
why.

Light also steps in on its own:

- **A session that keeps freezing its neighbours moves to its own process.** That's one whose extension freezes other
  sessions for 20 session-seconds within a minute, or keeps the host busy for 15 s at once. It moves after its turn,
  or, if it's stuck for 15 s, Light cuts the turn off first. The session resumes from its file in the same terminal
  with a notice saying why, and `light ls --json` gives it a `moved` field with the same text. A session whose
  extension hangs for a minute while loading ends instead, since it would hang again wherever it reopened.
- **A session left waiting on cut-off work restarts** in another shared host. The host it left takes no new sessions
  and exits after its last one.
- **A host that holds too much memory retires.** A shared host keeps whatever a closed session's extensions leave
  reachable, and `lightd-<release>.log` names each closed session it still holds. Once it holds enough of them, or
  has closed 80 sessions, new sessions start in another host and the old one exits after its last session.

`lightd` has no cap on sessions or clients. If it runs out of file descriptors, it refuses new sessions and clients
with `too many open files; close some sessions`, and the sessions it has keep working.

### Upgrading

An upgrade doesn't stop running sessions. The older release's `lightd` keeps running its sessions on that release's
files, and the new `light` starts its own `lightd` beside it. `light ls`, `status` and `kill` cover both, and session
numbers never repeat between them. While another release's sessions run, `light ls` adds a `RELEASE` column, which
says `legacy` for a `lightd` from 0.1.0-beta.2 or earlier. Each `lightd` exits after its last session.

A session file open in one release is refused to the other, as within one release. A `legacy` `lightd` takes no part
in that check, so while one runs, `light -c`, `--session` and `-r` warn that its sessions' files can be opened twice.

If `light` says `lightd at … is from Light …`, `LIGHT_SOCKET` names a socket another release's `lightd` serves. Unset
it, point it elsewhere, or stop that `lightd` with `pkill -x lightd`. That stops every release's `lightd`: their
sessions quit as with `/quit`, and `light -r` resumes them.

## Configuration

Light reads settings from a user file, a project file and the environment. For each setting, the environment wins
over the project file, which wins over the user file, which wins over the default.

| File | Location |
|---|---|
| User | `$XDG_CONFIG_HOME/light/config.json` (when absolute), else `~/.config/light/config.json` |
| Project | `.light/config.json` in the directory you run `light` from (parent directories are not searched) |

Both are JSON, like Pi's `settings.json`, and both are optional. `light` reads them when it starts a session, not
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

`nap.afterBlurMs` is how long a terminal stays unfocused before its session naps. `nap.afterIdleMs` is how long a
terminal that never reports focus can go without input or output.

A mistake in a key Light knows (invalid JSON, a value of the wrong type, an unknown `host.model`, a count of 0) stops
`light` before anything starts, and the message names the file and key. A key Light doesn't know only gets a warning
listing the valid keys, so a config written for a newer Light still works.

One `lightd` serves every project and terminal, and it takes its settings from the `light` that started it. That
makes every `host.*` and `nap.*` key user-wide: `light` ignores them in a project file, with a warning, so put them in
your user file or the environment. A running `lightd` keeps its settings until it exits or you [reload](#reloading)
them. When you start a session, `light` warns if the running `lightd`'s host model or sessions per shard differ from
your configuration. (`lightd` doesn't report `host.workerHeapMb` or the `nap.*` keys, so those aren't compared.)

### Reloading

`light reload` reads your configuration as a new session would (the environment, then the user file) and sends the
`host.*` and `nap.*` values to the running `lightd`. No session ends:

- New sessions are placed with the new `host.model` and `host.sessionsPerShard`, and new shards start with the new
  `host.workerHeapMb`.
- Running sessions stay on their hosts, which exit as their sessions end. A new session never joins a host of the old
  model, and `light ls` shows each session's own host model.
- A session whose shard crashes is relaunched with the settings in force now.
- The `nap.*` settings also apply to running sessions, since napping is `lightd`'s own timer. Turning `nap.enabled`
  off cancels any nap that was due; turning it on or changing a wait starts the wait again from now. A napped session
  stays napped until focus or input wakes it.

```console
$ light reload
lightd: host.model dedicated → shared (applies to new sessions; 12 sessions stay on dedicated hosts)
```

It prints `lightd: settings unchanged` when nothing differs, and `lightd is not running; nothing to reload` (without
starting one) when no `lightd` runs. A mistake in the configuration fails the command and leaves `lightd`'s settings
as they were. Reload replaces all six settings with what a launch from this terminal would use, so a setting you
removed goes back to its default, even one a hand-started `lightd` took from its own environment. Nothing reloads on
its own when a file changes.

### Environment variables

Everything else is set in the environment. Variables marked `lightd` are read when the daemon starts, from the
environment of the `light` that starts it, with the user file's `host.*` and `nap.*` values filling in any you didn't
set. `lightd` writes its errors to `lightd-<release>.log` beside its socket, and `light` prints the end of that log
when `lightd` fails to start.

| Variable | Default | |
|---|---|---|
| `LIGHT_SOCKET` | `$XDG_RUNTIME_DIR/light/light-<release>.sock`, else `/tmp/light-<uid>/light-<release>.sock` | Broker socket, one per release. It must sit in a private (0700) directory. `light` also reaches the `lightd`s of the other `*.sock` files beside it |
| `LIGHT_NODE` | `node` on `PATH` | `lightd`: absolute path to the Node binary for hosts, used as given. `light` also runs Pi directly with it. When unset, worker and shared shards run the executable that `node` on `PATH` reports as `process.execPath`, so a version-manager shim works |
| `LIGHT_HOST_MODEL` | `shared` | `lightd`: `dedicated`, `worker` or `shared` (see [Host models](#host-models)). Also `host.model` |
| `LIGHT_SESSIONS_PER_HOST` | 5 (`worker`), 10 (`shared`) | `lightd`: sessions per shard process. Also `host.sessionsPerShard` |
| `LIGHT_NAP_ENABLED`, `LIGHT_NAP_BLUR_MS`, `LIGHT_NAP_IDLE_MS` | `true`, 2000, 900000 | `lightd`: napping on or off (`true`, `false`, `1`, `0`) and its two waits in milliseconds. Also `nap.*` |
| `LIGHT_PI_HOST`, `LIGHT_WORKER_HOST`, `LIGHT_SHARED_HOST` | `host/*.mjs` in the build checkout | `lightd`: host script for each model. `light` runs Pi directly through `LIGHT_PI_HOST` |
| `LIGHT_ID_FD` | none | New sessions: write the session ID to this fd (≥ 3), for scripts |

You can also run `lightd` yourself, for example in the foreground to watch its errors. It then stays up until its
first session has come and gone.

### Host models

| Model | What it is | Status |
|---|---|---|
| `shared` | Many sessions in one Node isolate, each with its own extension module state | **Default.** Passes parity: 11/11 behaviour, 10/10 screens ([parity-shared](docs/benchmarks/parity-shared-2026-12-02.md)); 0 failures with real extensions that stock Pi passes ([real-extensions-shared](docs/benchmarks/real-extensions-shared-2026-12-02.md)) |
| `dedicated` | One Pi process per session on its own PTY | Opt-in. Passes parity: 11/11 behaviour, 10/10 screens. The closest to stock `pi` |
| `worker` | One Node worker thread per session, several per process | Passes parity, but saves nothing with real extensions |

The shared host is the default because each extra session costs a fraction of a process (see [Memory](#memory)).
What you give up for that:

- **One JS thread per shard.** Up to 10 sessions share a Node process, so an extension that blocks the event loop
  (`spawnSync`, large synchronous file I/O, a CPU loop) freezes the other sessions in its shard until it stops.
  [When something goes wrong](#when-something-goes-wrong) covers how to find it and what Light does about it. Even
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
its model until it exits or until `light reload`, which applies to new sessions only. `light` warns when the model it
wants differs from the running `lightd`'s, so after upgrading from a release that ran `dedicated` hosts by default you
see that warning until the old `lightd` exits after its last session.

## Memory

![Memory with N Pi sessions open: stock Pi and Light](https://github.com/jdtzmn/light/raw/benchmarks/memory.svg)

Every session loads the same 20 public Pi extensions, and memory is the macOS physical footprint of the whole process
tree, including the child processes extensions spawn. Stock Pi runs one process per session. Light's default shared
host runs every session in one Node process with its own extension instances, so each extra session costs a fraction
of a process. (Light's `dedicated` host, one Pi process per session, tracks stock Pi closely and isn't shown.) Child
processes that extensions start cost the same with or without Light.

The chart comes from the latest run of the [Benchmark workflow](.github/workflows/benchmark.yml) (every release tag;
5, 10 and 15 sessions on a GitHub `macos-15` runner) and lives with the raw data on the
[`benchmarks`](https://github.com/jdtzmn/light/tree/benchmarks) branch. [`benchmarks/`](benchmarks/README.md) explains
the method and how to run it yourself, including with your own extensions. Startup time, memory kept after sessions
close, and typing latency are in the latest local [report](docs/benchmarks/), with each gate from the
[server plan](docs/plans/pi-server-plan-2026-12-02.md) marked.

## Development

```sh
cargo test                   # broker and client protocol
(cd host && npm test)        # hosts, extension isolation
```

The parity harness, which replays scenarios against stock Pi and Light, is in [`tests/harness`](tests/harness).
[parity-2026-12-01](docs/benchmarks/parity-2026-12-01.md) explains how to run it.

### Upgrading Pi

Light pins Pi in `host/package.json` and `tests/harness/package.json` and patches a few of its functions as Node
loads them. Each patch is declared in [`host/pi-patches.mjs`](host/pi-patches.mjs) with the exact text it replaces.
Before bumping the pins, check the new release:

```sh
scripts/check-pi-upgrade.sh 1.10.0                    # the new Pi, in a temporary copy; the pins stay as they are
scripts/check-pi-upgrade.sh                           # the pinned Pi
scripts/check-pi-upgrade.sh 1.10.0 --real-extensions  # also your own extensions, stock Pi against the shared host
```

It builds the binaries, checks that every patch still matches, and runs the host suite, the parity and screen
scenarios against stock Pi under each host model, and the session tests. It prints a pass/fail summary, exits
non-zero if any step fails, and keeps the logs. Run it with Node 24.16.0 first on `PATH`. A patch that no longer
matches names the file and line where Pi changed: update the patch in `host/pi-patches.mjs` and the module that relies
on it, then bump both pins together.

## Further reading

- [Current plan](docs/plans/pi-server-plan-2026-12-02.md): the shared host, the gates it had to meet to become the default, and open risks
- [Implementation plan](docs/plans/pi-server-implementation.md): boundaries, the terminal protocol, and the nap contract
- [Benchmarks](docs/benchmarks/): host bake-offs, parity, and shared-isolate experiments

## License

MIT, see [LICENSE](LICENSE). Release archives also ship `THIRD_PARTY_NOTICES.md` with the licenses of the bundled Rust
crates and Node packages.
