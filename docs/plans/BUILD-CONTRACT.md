# Light build contract (shared by all build agents)

Worktree: `<WT>` (branch `pi-server-build`).
Design docs: `docs/plans/pi-server.md`, `docs/plans/pi-server-audit.md`, `docs/plans/pi-server-implementation.md`.
Everything under `src/ host/ tests/ benchmarks/ experiments/` is a **partial, untested draft** written by
earlier agents that ran out of quota mid-task. Reuse it where it is right; rewrite where it is not.

## Goal

Run many stock Pi 1.7.0 TUI sessions behind one small Rust broker so a user can detach/reattach terminals and
idle sessions "nap" (drop renderer memory) while staying behaviourally identical to running `pi` directly.
The default host is **a shared Node process holding up to 10 Pi sessions, each isolated by an AsyncLocalStorage store and its own extension module state, owned by the broker**. One dedicated Pi Node process per session, on its own PTY, is the opt-in alternative (`LIGHT_HOST_MODEL=dedicated`).

## Fixed facts

- Pi 1.7.0 pinned and installed in `host/node_modules` and `tests/harness/node_modules`. Never patch it.
- Pinned Node: `/path/to/node` (PATH may resolve Node 26 — always use the pinned one via `LIGHT_NODE`).
- node-pty 1.1.0 darwin-arm64 ships `spawn-helper` mode 0644 → `posix_spawnp failed`; run `tests/harness/prepare-pty.mjs` (chmod +x) first.
- Machine: M1 Max 32 GiB, macOS, ~11 GiB disk free. Keep artefacts small, no 50+ session runs.
- Tests use a synthetic HOME/sandbox only (`tests/harness/sandbox.mjs`). Never read the user's real `~/.pi`, secrets, or any `.env`. No network model calls: use the fixture provider.

## Wire / CLI contract

- Socket: `$LIGHT_SOCKET`, else `$XDG_RUNTIME_DIR/light/light-<release>.sock`, else `/tmp/light-<uid>/light-<release>.sock`
  (dir 0700). Each release's `lightd` has its own; `light` lists and controls the sessions of every `*.sock` beside it.
- Frames: 4-byte big-endian length + JSON, max 1 MiB (`src/wire.rs`).
- Messages: `hello{version:1}` → `hello{version:1,model}` (the daemon's host model); `create{cwd,env,argv,cols,rows,progress?}` →
  `grant{id,epoch,hostPid}`; `attach{id,cols,rows}`; `input{epoch,data(base64)}` / `output{epoch,data(base64)}`;
  `resize{cols,rows}`; `list` → `{sessions:[{id,number,name,cwd,model,age,attached,renderer,activity,hostPid,reason?}]}`;
  `ok`, `error{message}`, `revoke{epoch,reason}`, `exit{code}`.
- Startup progress: a `create` with `progress:true` (sent by `light`, which shows a spinner on a TTY) also gets
  `progress{epoch,index,name}` for each extension the new session loads, `index` counting from 1 (no total), from
  after the `grant` until the session's first `output`. A client that did not ask never gets it, nor does an attach.
  A broker may skip a step: a host repeats only the latest one to a late listener.
- Sessions: `number` counts from 1 per `lightd` run and is never reused while it runs; `name` is the Pi `-n`/`--name`
  from argv (or null); `age` is seconds since create. The `id` of `attach`, `status`, `detach` and `kill`
  is a reference, matched as an exact id, then a number, a name, a cwd basename and a non-empty id prefix: the first
  kind with any match decides, and several matches of that kind are an error naming them. An ended session's number
  is the error `session N has ended`.
- CLI: `light [pi args]` creates a session; `light attach [SESSION]` (no SESSION: the only session, a picker on a
  terminal, else the table and exit 1); `light ls [--json]`; `light status|detach|kill SESSION`. `light --
  [args]` skips Light's verbs and flags. Pi's commands, its non-interactive modes and any run without a terminal on
  stdin and stdout (Pi prints then) exec Pi directly (`node $LIGHT_PI_HOST`) without the broker. A create's host env
  is the client's, scrubbed, so hosted Pi keeps sessions where stock Pi would (`--session-dir` >
  `PI_CODING_AGENT_SESSION_DIR` > settings > `~/.pi/agent/sessions/<cwd>`).
  `LIGHT_ID_FD=<fd≥3>` makes a new session or attach write the granted id to that fd (for scripts/tests).
- Daemon lifecycle: a create with no broker listening starts `lightd` (setsid, cwd `/`, stderr appended to
  `lightd-<release>.log` beside the socket, which the lightd that wins the socket lock empties). Concurrent starters race on
  the socket's lock; losers exit 3 and their clients connect to the winner. Once it has had a create, `lightd` exits `IDLE_EXIT` (3 s) after it last had no sessions and
  no clients, stopping the spare shard.
- Attach semantics: a new attach redraws for the new client **before** revoking the old writer (old client gets `revoke`).
  Detach leaves the host running. Exactly one writer at a time.
- One writer per session file: each host claims every session file its Pi opens (startup, `/resume`, `/new`, `/fork`)
  as `{"claim":{"serial","file","attach","keep"}}`, on the dedicated control socket's `{"op":"events"}` stream or a shard's
  `wait` stream; lightd sets `LIGHT_HOST_CLAIMS=1` for hosts it reads claims from (hosts drop it before Pi runs). The
  broker answers with control op `{"op":"claimed","serial","owner":null|{"number","id"}}`, owner being another live
  session holding the same file (canonical path, or canonical parent + name before Pi creates it); a session's own
  re-claim, as after a crash relaunch, is not a conflict. A claim replaces the files a session holds; `keep` adds
  to them, which `/resume` uses until the switch is made. A session holds its files until it is removed (a dedicated
  host's closed terminal frees them early). Until its startup verdict the host holds the entries Pi appends. Owned
  at startup (`attach:true`): the broker moves the new session's writer to the owner as an attach (old writer
  revoked `replaced`), sends the owner `{"op":"notice","text"}` naming argv and prompt the join could not apply,
  and the new host exits without appending (Pi's open may still normalize the file, as stock Pi's does). Owned
  later (`/resume`): the host cancels the switch with a warning naming `light attach N`. A host with no claims
  reader connected (or no answer in 15 s) runs as stock Pi would and warns once; a Pi missing the hooked methods
  runs unchecked.

## Broker → host contract

`LIGHT_HOST_MODEL` picks the host: `shared` (default), `dedicated` or `worker`. Unset means `shared`; `host.model` in the user config file sets the same. With real extensions the worker host saves no memory per session (docs/benchmarks/host-bakeoff-extensions-2026-12-01.md).

**Worker.** The broker runs a pool of shards, `$LIGHT_NODE $LIGHT_WORKER_HOST(=host/worker-host.mjs)`, each
holding at most `LIGHT_SESSIONS_PER_HOST` (default 5) sessions as Node workers. A new shard starts when every shard is
full; an empty shard stops. Protocol on the shard's `LIGHT_HOST_CONTROL` is documented at the top of
`host/worker-host.mjs`: `spawn` creates, one long-lived `attach` connection per session carries terminal bytes, `resize`
is a control op, other control ops name their `session`, and `wait` streams `{relaunch:{session,args}}`, `{claim}`,
`{progress:{index,name}}` and `{warning}` (logged once by `lightd`) lines, then the exit code. `hostPid` in grants and `list` is the shard pid. If a shard process dies, each of its sessions whose Pi session
file exists is relaunched into one new shard with its reported `--session <file>` argv; its writer gets a new `grant`
(higher epoch, `light` follows it) and a cleared screen, and input sent under the old epoch is dropped. Sessions
without a session file exit with the shard's status (128+signal). There is no idle relaunch.

**Shared.** Placement, crash relaunch and the shard protocol are the worker model's, but the shard is
`$LIGHT_NODE --experimental-vm-modules --experimental-import-meta-resolve $LIGHT_SHARED_HOST(=host/shared-host.mjs)`
and holds at most `LIGHT_SESSIONS_PER_HOST` (default 10) sessions on its one thread. Each session is stock Pi
(`main()` from the unbundled dist, never `dist/bundle`) routed by an AsyncLocalStorage store: `process.stdin/stdout/stderr`,
`process.env`, `process.cwd()`, `process.exit`, `fs.writeSync(1|2)` and `tty.isatty` answer for the calling session;
extensions load per session through `host/isolate/`. `spawn` replies `{ok, session, pid}` (the shard pid). Only the
shard receives signals; SIGTERM/SIGINT/SIGHUP quit every session like the worker host. `LIGHT_SHARED_SESSION` (tests
only) swaps the per-session program. `lightd` starts one shard when it starts (the spare), so the first session lands on
a loaded host; a session that arrives while the spare loads waits for it. The last shard stays running when its last
session ends, until `lightd` exits. If the spare fails to start or dies while empty, `lightd` logs it to stderr and starts shards on demand.

**Dedicated.** Broker spawns `$LIGHT_NODE $LIGHT_PI_HOST(=host/light-host.mjs) ...piArgs` on a fresh PTY (setsid + controlling tty)
with env:
- `LIGHT_HOST_CONTROL=<unix socket path>` — host listens; one NDJSON request per connection:
  `{op:"status"|"redraw"|"nap"|"wake"|"focus"|"quit"}` → `{ok, renderer:"starting"|"awake"|"napped"|"stopped", activity:"idle"|"working"|"blocked"|"error"|"quitting", reason?}`
  (`stopped`/`quitting` once Pi's own quit has begun, which the host ends past `QUIT_TIMEOUT` or on ^C).
  `{op:"events"}` stays open until the host exits and streams NDJSON lines with one top-level key: the broker opens
  it as soon as the host listens and reads `{claim}` (see above), `{progress:{index,name}}` while Pi loads extensions,
  `{warning}` (logged once by `lightd`), `{log}` (logged each time, such as a hung quit the host ended) and `{end}`
  (why the session is about to end, which `lightd` logs with it: a lost terminal, a crash, a quit the host ended).
- Broker strips all client-supplied `LIGHT_*` and `OSC7577_TOKEN` from the create env.
- Fixture env names: `PI_TEST_CONTROL`, `PI_TEST_DIALOG` (`answer|abort|timeout`), `PI_TEST_DIALOG_MS` (fixture also accepts `LIGHT_TEST_*` aliases for direct runs).

## Napping semantics (host side)

- Napped = Pi session, agent loop, extensions and in-flight work stay alive; the TUI renderer/component tree and
  its screen buffers are torn down (or never painted) so memory drops. Agent turns keep running while napped.
- A napped session that raises an extension UI prompt (`ctx.ui.*`) holds it **without auto-waking**; `hasUI` stays true;
  status reports `activity:"blocked"`, reason names the prompt. Wake rebuilds the TUI and shows the pending prompt.
- Wake on terminal focus or input; the broker naps a session after its terminal has been blurred for 2 s, or, until the terminal reports focus, after 15 minutes without input or output.

## Fixture provider

`tests/fixtures/provider.mjs`, loaded via `pi --no-extensions --extension <path> --provider light-fixture --model synthetic-v1`.
Prompts: `fixture fast M`, `fixture park M` (stream parks after `M-chunk1` until released via `PI_TEST_CONTROL`), `fixture long M` (~256 KiB ending `M-complete`).

## Working rules

- Commit after each validated slice on branch `pi-server-build` (signed; if signing fails retry with `git -c commit.gpgsign=false commit`). Imperative concise messages.
- Only touch the files your task owns; another agent may be editing other areas concurrently. Do not `git add -A` — stage your own paths.
- Run long commands bounded; never leave stray processes (kill brokers/hosts you started; use unique `LIGHT_SOCKET` paths under a temp dir).
- Report: what works (with the command that proved it), what does not, and what you skipped.
