<div align="center">

# Light

*Run many Pi coding agents in a fraction of the memory*

[![CI](https://img.shields.io/github/actions/workflow/status/jdtzmn/light/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/jdtzmn/light/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/jdtzmn/light?include_prereleases&style=flat-square)](https://github.com/jdtzmn/light/releases)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.8-3c873a?style=flat-square)](https://nodejs.org)
[![License](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](LICENSE)

[Features](#features) • [Installation](#installation) • [Usage](#usage) • [Configuration](#configuration) • [Documentation](#documentation)

</div>

Light runs [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding-agent sessions behind one small
Rust daemon. Up to ten sessions share one Node process instead of each starting its own, so twenty agents with twenty
extensions each fit in the memory stock Pi needs for about five. Every session is still stock Pi, with the same TUI,
your extensions and your settings.

![Memory with N Pi sessions open on Linux, PSS plus swap: stock Pi and Light](https://github.com/jdtzmn/light/raw/benchmarks/memory.svg)

<sub>Whole process tree on a 4-vCPU, 16 GB Ubuntu CI runner, 20 extensions loaded, one turn per session. Memory is
proportional set size plus swap, which counts shared pages once. [Method and macOS results](benchmarks/README.md).</sub>

## Features

- **A drop-in for `pi`.** Every argument Light doesn't use goes to Pi, so `alias pi=light` works, and Light and `pi`
  resume each other's sessions.
- **Checked against stock Pi.** Parity tests replay the same scenarios in Light and plain `pi` and compare the screens
  cell by cell.
- **Sessions stay separate.** Each session has its own extension modules, environment, working directory and stdio,
  even when it shares a process.
- **Napping.** Sessions with nothing to draw stop rendering to save memory, and keep their last frame on screen.
- **Hibernating.** Sessions idle for hours free their memory and come back, with any unsent text, at the first key.
- **Protects its neighbours.** A session whose extension keeps freezing the others moves to its own process, and
  `light kill` can stop a stuck session without touching the rest.
- **Comes back after a restart.** In a terminal with program resume, such as Rex, each pane reopens its session
  ([one rule to add](docs/usage.md#resuming-after-the-terminal-restarts)).
- **Upgrades without interruption.** A new release runs beside the old one until the old sessions end.

## Installation

> [!NOTE]
> Light needs Node.js 24.8 or newer on `PATH` (or set `LIGHT_NODE`), and is tested on Node 26 and 24. The Homebrew
> package installs Homebrew's `node` for you, and the Nix package Node 26.

**Install script** (macOS and Linux, arm64 and x86_64), into `~/.local` unless you set `PREFIX`:

```sh
curl -fsSL https://raw.githubusercontent.com/jdtzmn/light/main/scripts/install.sh | sh
```

**Homebrew:**

```sh
brew install jdtzmn/light/light
```

**Nix** (not on Intel Macs):

```sh
nix profile install github:jdtzmn/light     # or `nix run github:jdtzmn/light` to try it once
```

**From source** (needs Rust):

```sh
git clone https://github.com/jdtzmn/light.git && cd light
cargo build --release && (cd host && npm ci)
export PATH="$PWD/target/release:$PATH"
```

> [!WARNING]
> `brew upgrade` deletes the previous release, which a running `lightd` still needs to start new sessions. Upgrade
> with no sessions open, or see [Upgrading](docs/upgrading.md#homebrew).

**Agent skill** (optional): tells your coding agent what Light is and when to use `light` instead of `pi`. Installs
with [skills](https://skills.sh) into the current project, or for every project with `-g`:

```sh
npx skills add jdtzmn/light
```

## Usage

```sh
light              # start Pi in this directory
light ls           # list running sessions, from another terminal
light -c           # continue where you left off after closing the terminal
light kill 2       # quit session 2
```

The first `light` starts the daemon, `lightd`, which exits a few seconds after its last session ends. A session lives
as long as its terminal: closing the terminal quits it as `/quit` does, and `light -c`, `light -r` or
`light --session` picks it up again.

```console
$ light ls
SESSION     FOLDER      MODEL   STATE   ACTIVITY  AGE
1 api-auth  ~/code/api  shared  awake   working   3m
2           ~/code/web  shared  napped  idle      41s
```

| Command | Does |
|---|---|
| `light [pi args]` | Start a Pi session in this terminal |
| `light ls [--json]` | List sessions |
| `light status SESSION` | Print one session's status as JSON |
| `light kill SESSION` | Quit a session (forced after 5 s) |
| `light reload` | Apply changed settings to the running `lightd` |
| `light -- [pi args]` | Pass every argument to Pi, even `ls` or `--help` |

> [!TIP]
> SESSION can be the number from `light ls`, the Pi session name (`-n`), the folder name, a prefix of the session
> ID, the Pi session file, or a prefix of the Pi session ID.

Pi's own commands and non-interactive modes (`light -p`, `light config`, …) run Pi directly, without a session.
`light --help` shows Light's help; `light -- --help` shows Pi's. More in [Using Light](docs/usage.md).

## Configuration

Light reads `~/.config/light/config.json`, then `.light/config.json` in the current directory, and environment
variables override both:

```json
{ "host": { "model": "shared", "sessionsPerShard": 10 }, "nap": { "enabled": true } }
```

| Key | Default | |
|---|---|---|
| `host.model` | `shared` | `shared` runs many sessions per Node process; `dedicated` runs one Pi process per session |
| `host.sessionsPerShard` | 10 | Sessions per shared Node process |
| `nap.enabled` | `true` | Stop rendering sessions with nothing to draw |
| `hibernate.enabled` | `true` | End sessions idle for hours and reopen them at the first key |

`light reload` applies changes to a running `lightd`. Every key and environment variable is in
[Configuration](docs/configuration.md).

## How it works

```
  light ──┐                    ┌── Pi session ┐
  light ──┼── lightd (broker) ─┼── Pi session ├── many in one Node process (shared, default)
  light ──┘    unix socket     └── Pi session ┘   or one process each (dedicated, opt-in)
```

Each `light` is a thin client: it connects your terminal to `lightd` over a unix socket. `lightd` runs the Pi
sessions in hosts. The default shared host runs up to ten sessions in one Node process and gives each its own copy of
every extension.

> [!IMPORTANT]
> Sessions in a shared process share one JavaScript thread, so an extension that blocks it (`spawnSync`, a CPU loop)
> pauses the other sessions until it stops. Light reports and moves sessions that do this. If you'd rather not share,
> set `host.model` to `dedicated`. [Host models](docs/host-models.md) has the full list of trade-offs and the memory
> numbers.

## Documentation

- [Using Light](docs/usage.md): sessions, commands, resuming after a terminal restart, napping, hibernating
- [Configuration](docs/configuration.md): every setting, `light reload`, environment variables
- [Host models](docs/host-models.md): shared and dedicated, their trade-offs, and how memory is measured
- [For extension authors](docs/extensions.md): keeping a session's process while your extension works in the background
- [Troubleshooting](docs/troubleshooting.md): slow or stuck sessions and error messages
- [Upgrading](docs/upgrading.md): upgrading with sessions open
- [Contributing](CONTRIBUTING.md): building, tests, and upgrading Pi
