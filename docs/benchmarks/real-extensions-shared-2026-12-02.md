# Real extensions through lightd's shared host, 2026-12-02

Phase 3 of `docs/plans/pi-server-plan-2026-12-02.md`: the user's real Pi extensions running through `lightd` with
`LIGHT_HOST_MODEL=shared`, compared check by check with stock Pi running the same scenario.

## Setup

- Harness: `tests/real-extensions/` (`run.mjs --target stock|light`, `compare.mjs`). Pi 1.7.0, Node 24.16.0, macOS.
- A sandbox HOME holds a copy of the user's `~/.pi/agent`: packages, local extensions and safe configs. Model calls go
  to the fixture provider (`provider.mjs`). `probe.mjs` records each session's cwd, env and markers.
- Stock: three `pi` processes. Light: one `lightd` and one shared shard holding all three sessions.
- Sessions: A and B in `cwd-a`, C in `cwd-b`.
- Variants: `eager` drops pi-lazy so every package registers at startup (42 extensions per session). `all` is the
  user's settings as configured, with pi-lazy deferring most packages.

## Scenario

1. Open A, B and C. Registrations (tools, commands, handlers, renderers, flags, shortcuts) must match a stock
   reference.
2. Probe marks (status, widget, notify): no session's screen shows another session's marker.
3. Titles name each session's own cwd.
4. Concurrent turns: A parked, a long turn in B, a fast turn in C.
5. A fixture input dialog in A only. Light status reports A as blocked and B and C as not, and A gets its own answer.
6. `/reload` in A while B is mid-turn. A registers what stock does, and B's runner and turn are untouched.
7. `/quit` A while B is mid-turn.
8. State isolation:
   - the model context holds only the session's own prompts;
   - context-mode injects on every turn, and B and C still get it after A quits;
   - cwd and env are each session's own;
   - pi-lens ran `session_start` in every session and didn't patch the host console;
   - there's no process-wide claude-bridge registry.
9. Close B with `/quit` and C with SIGKILL. No processes are left from any closed session.

## Results

| Variant | Stock | Light | Fails on light only |
|---|---|---|---|
| eager | 34/34 | 46/46 | 0 |
| all | 30/34 | 42/46 | 0 |

Light has 12 more checks than stock: shard sharing, registrations against the stock reference, the status of each
session, and leftover processes after lightd stops.

In the `all` variant, stock and light fail the same four checks: "context-mode injected into every turn" for A, B and
C, and "B and C still injected after A quit". In that variant pi-lazy defers context-mode, so it isn't loaded on these
turns. The checks assume eager loading. This isn't a Light bug.

## Bug found and fixed

- **7b104c0:** `os.homedir()` and `os.tmpdir()` returned the host's values, not the session's. They now read
  `HOME`/`TMPDIR` from the session's env, as `process.env` already did. A test is in
  `host/test/session-shims.test.mjs`.

## Open

- **`ask_user_question` is exempted** (`tests/real-extensions/run.mjs`, `shortcut:` comment). Keys typed right after
  its dialog closes are intermittently lost even on stock Pi. Most likely the harness types before the editor is
  ready again. Restore the step once the harness waits for the editor to be ready. Until then, light status for a
  session blocked on `ask_user_question` is untested; the earlier r2 run reported C as `working`.
- **The `all`-variant context-mode checks** should skip or wait for lazily loaded packages instead of assuming eager
  loading.
- **`tests/real-extensions/packaged.mjs`** is unfinished. It extracts a `scripts/dist.sh` archive, runs one shared
  session with the real extensions, then checks shutdown. Its run didn't finish within the worker's time limit, so
  it isn't committed.
- **Load caveat:** the machine's load average was 30–35, mostly from Sophos and Backblaze. Timing-dependent steps
  needed generous timeouts on both targets. Stock had intermittent failures on the dropped `ask_user_question` path.
