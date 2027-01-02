---
name: light
description: Prefer `light` over `pi` when it is installed. Light runs the same Pi sessions, with the same arguments, behind one shared daemon (lightd) so many sessions fit in far less memory. Use whenever you would run `pi` (opening a Pi session in a new terminal or pane, resuming one), or when the user mentions Light or lightd, asks which Pi sessions are running, or wants one inspected or stopped.
---

# Light

Light runs Pi sessions behind one small daemon, `lightd`, so many sessions share a few Node processes instead of each
starting its own. Every session is still stock Pi, with the same TUI, extensions, settings and session files, so
`light` and `pi` resume each other's sessions.

## `light` or `pi`

- If `light` is on PATH, run it wherever you would run `pi`, with the same arguments (`light -c`,
  `light -n fixer "fix the build"`), unless the user asks for `pi`. Pi's commands and non-interactive modes (`-p`,
  `--mode json|rpc`) and runs without a terminal go straight to Pi, so nothing is lost.
- A session lives as long as its terminal: closing the terminal quits it as `/quit` does, and `light -c` or `light -r`
  resumes it.
- Light keeps each session file open in one session at a time. A resume of one whose terminal is gone moves it to the
  new terminal. If it is open in another terminal, `light` says where and asks `Move it here?`; answer no unless the
  user asked to move it.

## Commands

| Command | Does |
|---|---|
| `light ls [--json]` | List sessions with their number, folder, state and activity |
| `light status SESSION` | Print one session's status as JSON |
| `light kill SESSION` | Quit one session (forced after 5 s) |
| `light reload` | Apply changed settings to the running `lightd` |
| `light -- [pi args]` | Pass every argument to Pi, even `ls` or `--help` |

SESSION is the number from `light ls`, a Pi session name (`-n`), a folder name, an ID prefix, a session file or a Pi
session ID prefix, tried in that order.
`light --help` shows Light's help and `light -- --help` shows Pi's.

Other sessions may belong to the user or to other agents. Kill one only when the user asks, by its number.

## Slow or stuck sessions

Sessions in a shared process share one JavaScript thread, so an extension that blocks it pauses its neighbours.
`light ls --json` and `light status` give such a session a `blocked` field naming the extension and the stall, and a
`moved` field while Light has it in its own process (it moves back after 10 minutes idle, longer if it keeps being
moved). A session idle for 10 minutes may also move to another shared process, with a new `hostPid`, when its own has
grown too large or has few sessions left. `lightd-<release>.log`, beside the socket, has the details.

More: [docs](https://github.com/jdtzmn/light/tree/main/docs) for configuration, host models and troubleshooting.
