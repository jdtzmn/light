# Memory estimate: one pi process per session vs. a shared pi server

Measured 2026-11-30 on macOS, 32 GiB RAM, pi 1.7.0, with the user's installed plugins.

> **Scope:** The shared-server columns below model the original same-isolate design, not the worker or dedicated hosts in the [post-audit plan](../../plans/pi-server-implementation.md). Plugin-enabled screen collection and worker density are unproven; the new plan specifies the comparison needed.

## Summary

| Sessions | Today, resident / macOS footprint | Server, all awake | Server, mostly napped | Napped + shared browse MCP |
|---|---|---|---|---|
| 1 | 0.3 / 0.5 GB | 0.42 GB | 0.42 GB | 0.41 GB |
| 5 | 1.6 / 2.5 GB | 0.5 GB | 0.48 GB | 0.44 GB |
| 10 | 3.1 / 5 GB | 0.6 GB | 0.55 GB | 0.47 GB |
| 50 | 15.5 / 25 GB | 1.4 GB | 1.15 GB | 0.75 GB |
| 100 | 31 / 50 GB (exceeds 32 GB RAM) | 2.4 GB | 1.9 GB | 1.1 GB |
| 1000 | not possible | ~24 GB (10 servers) | ~19 GB | ~11 GB |

None of these include pi-claude-bridge's `claude` subprocesses (see below). Each one costs
270–330 MB and costs the same in both designs.

The server design does most of the saving. Napping and a shared browse MCP add about 1.3–2×
more and matter most at large session counts.

## Today: one process per session

Taken from the 13 `pi` processes running when measured:

- 11 idle processes, 15 days old: 186–360 MB resident (about 300 MB typical); macOS
  footprint 395–804 MB (about 500 MB typical) once compressed memory is counted.
- 2 active processes: 670 MB and 865 MB resident.
- Children of each session:
  - `node ~/.bun/bin/browse mcp`: 8 MB idle, up to 58 MB in use.
  - pi-claude-bridge `claude`: 266–331 MB, only while a turn is running.
  - premind `tsx` daemon: 18 MB, one only.
- Fixed cost of a bare process: plain `node` is 41 MB; `pi --mode rpc --no-extensions`
  is 131–133 MB.

Model used: about 310 MB per session (300 MB plus the browse child), or about 500 MB by footprint.

## Proposed: one server process holding many sessions

Many `InteractiveMode`s ran in one Node process, each against a fake `Terminal`, with
these plugins loaded:

- hashline-edit, subagents, ask-user, todo, ultra-compact, web-access, lens, btw, hop, plan-mode
- open-pr, image-view, zentui, claude-bridge, permission-system, background-tasks
- lmstudio, suggest, rewrite, reflect, ponytail

| Sessions with screen (empty transcript) | Resident |
|---|---|
| 2 | 307 MB |
| 5 | 379 MB |
| 11 | 446 MB |
| 20 | 505 MB |
| 51 | 604 MB |

- **Base:** about 400 MB, reached once the first session has loaded the plugins.
- **Each extra session:** about 4 MB resident (heap grows about 2 MB).
- **Transcripts:**

  | JSONL size | Session state | Screen adds | Session after nap |
  |---|---|---|---|
  | 3.6 MB | 6.5 MB | 13–17 MB | 6.6 MB |
  | 8.9 MB | 13.3 MB | 27 MB | 13.4 MB |

  Session state is about 1.5× the file size and the screen about 2–4×. The 77 sessions from
  the last 30 days average 1.5 MB (median 0.4 MB, 90th percentile 2.7 MB, largest 47 MB).
  That adds about 8 MB per session awake or 3 MB napped.
- **Browse MCP child:** 8 MB per session unless one process is shared.
- **Sharding:** each server runs on one Node thread, so assume one server per ~100 sessions.
  1000 sessions means 10 servers, adding about 4 GB of base.

Per session, that comes to about 20 MB awake and 15 MB napped, or 12 MB and 7 MB with a
shared browse MCP.

## Napping (the idle state)

Napping drops the server-side screen (`InteractiveMode`) and keeps the `AgentSession`, so
agents keep running. On stock pi, `stop()` frees nothing, because three things still hold
the screen:

1. **Two runtime hooks:** `rebindSession` and `beforeSessionInvalidate`. Clear them with
   `setRebindSession(undefined)` and `setBeforeSessionInvalidate(undefined)`.
2. **The session's plugin UI binding:** `_extensionUIContext`, `_extensionAbortHandler` and
   the related handlers in `core/agent-session.js:2765`. These are private, and
   `bindExtensions` emits `session_start` again, so pi needs a new unbind API.
3. **Plugins that keep their own reference to `ctx.ui`.** Examples are pi-subagents'
   `FleetList` and a markdown transformer.

Without plugins, clearing 1 and 2 freed 5 of 5 screens. With plugins, 0 of N were freed
because of 3.

The fix is one upstream change: give plugins a stable UI object owned by the session. It
forwards calls to the current screen, or holds them while napped. It also records each
plugin's widgets, footer, header, status and editor component, and replays them into the
new screen on wake.

## pi-claude-bridge

- The bridge calls the Agent SDK's `query()` once per turn (`src/index.ts:2072`). Each
  call starts a Claude Code CLI process of about 300 MB, which exits after the `result`
  message. Idle sessions therefore have none.
- The bridge's own JavaScript is shared by the server design. The CLI processes can't be:
  each one serves a single conversation, and the SDK has no way to run several
  conversations in one process. Its `spawnClaudeCodeProcess` option only moves the process
  somewhere else.
- Ways to limit the cost:
  - Cap how many bridge turns run at once, and queue the rest. Memory becomes the cap
    times about 300 MB; for example, 10 turns at once cost about 3 GB.
  - Use a provider that calls the API directly from inside the server, with no subprocess.

## Not checked

- Excluded plugins: premind, herdr, orca, agent-progress, bili-claude-route,
  billion-context and pi-lazy weren't loaded. Lazy-loaded plugins were loaded at startup
  instead.
- Long-running growth: today's processes grew from about 300 MB to about 500 MB over 15
  days. Whether a server grows the same way per session is untested.
- Wake time and very high session counts: waking wasn't timed, and the 1000-session row is
  extrapolated from 51 sessions.
