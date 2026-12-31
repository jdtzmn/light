# Configuration

Light reads settings from a user file, a project file and the environment. For each setting, the environment wins
over the project file, which wins over the user file, which wins over the default.

| File | Location |
|---|---|
| User | `$XDG_CONFIG_HOME/light/config.json` (when absolute), else `~/.config/light/config.json` |
| Project | `.light/config.json` in the directory you run `light` from (parent directories are not searched) |

Both are JSON, like Pi's `settings.json`, and both are optional. `light` reads them when it starts a session, not
for `light ls` or `kill`.

```json
{ "host": { "model": "shared", "sessionsPerShard": 8 }, "nap": { "afterIdleMs": 120000 } }
```

| Key | Type | Default | Environment variable |
|---|---|---|---|
| `host.model` | `dedicated`, `worker` or `shared` | `shared` | `LIGHT_HOST_MODEL` |
| `host.sessionsPerShard` | positive integer | 5 (`worker`), 10 (`shared`) | `LIGHT_SESSIONS_PER_HOST` |
| `host.workerHeapMb` | positive integer | 2048 | `LIGHT_WORKER_HEAP_MB` |
| `nap.enabled` | `true` or `false` | `true` | `LIGHT_NAP_ENABLED` |
| `nap.afterIdleMs` | positive integer, milliseconds | 60000 (60 s) | `LIGHT_NAP_IDLE_MS` |
| `hibernate.enabled` | `true` or `false` | `true` | `LIGHT_HIBERNATE_ENABLED` |

`nap.afterIdleMs` is how long a session goes with no output or input before it naps, whether or not its terminal has
focus. A session whose agent is working, or that has a dialog open, doesn't nap.
`nap.afterBlurMs` and `LIGHT_NAP_BLUR_MS` from earlier builds no longer exist; the file key is ignored with a warning.

`hibernate.enabled` turns [hibernating](usage.md#hibernating) on or off: ending sessions idle for 8 hours (1 hour after
an error) and reopening them at the first key.

A mistake in a key Light knows (invalid JSON, a value of the wrong type, an unknown `host.model`, a count of 0) stops
`light` before anything starts, and the message names the file and key. A key Light doesn't know only gets a warning
listing the valid keys, so a config written for a newer Light still works.

One `lightd` serves every project and terminal, and it takes its settings from the `light` that started it. That makes
every `host.*`, `nap.*` and `hibernate.*` key user-wide: `light` ignores them in a project file, with a warning, so put
them in your user file or the environment. A running `lightd` keeps its settings until it exits or you
[reload](#reloading) them. When you start a session, `light` warns if the running `lightd`'s host model or sessions per
shard differ from your configuration. (`lightd` doesn't report `host.workerHeapMb`, the `nap.*` keys or
`hibernate.enabled`, so those aren't compared.)

## Reloading

`light reload` reads your configuration as a new session would (the environment, then the user file) and sends the
`host.*`, `nap.*` and `hibernate.*` values to the running `lightd`. No session is cut off:

- New sessions are placed with the new `host.model` and `host.sessionsPerShard`, and new shards start with the new
  `host.workerHeapMb`.
- A running session on a host of the old model moves to the new one at its next idle point, and nothing is moved that
  is not idle: no turn, tool, retry or compaction running, no message queued, no overlay open, no unsent text in the editor, no
  [background work](extensions.md) running. `lightd` asks each
  such session every second, two at a time, and a session that is busy is asked again later. To move it, `lightd`
  quits the session through Pi, so it saves as it would on exit, and reopens it from its session file on a host of the
  new model, in the same terminal. You see the screen redraw once and a one-line notice, and your chat history is there
  as you left it. Extension state that lives only in memory is lost, as with any restart. What you type while it moves
  is held and sent once the new host is up. The host checks it is idle and quits in one step, after `lightd` has
  stopped forwarding input, so a turn cannot start in between. If the new host cannot open the session, `lightd` reopens it where it was and says why. If that
  fails too the session ends with its file intact, so `light` can resume it. Sessions that are not running Pi yet, or
  have no session file, stay where they are, as do sessions on a host too old to move them (`lightd` logs that). The old host exits when its last session leaves it.
- A new session never joins a host of the old model, and `light ls` shows each session's own host model.
- A session whose shard crashes is relaunched with the settings in force now.
- The `nap.*` settings also apply to running sessions, since napping is `lightd`'s own timer. Turning `nap.enabled`
  off cancels any nap that was due; turning it on or changing the wait starts the wait again from now. A napped session
  stays napped until something it draws, or your input, wakes it.
- `hibernate.enabled` also applies to running sessions. Turning it off cancels any hibernation that was due; a session
  that has already hibernated stays so until a key resumes it.

```console
$ light reload
lightd: host.model dedicated → shared (applies to new sessions; 12 running sessions on dedicated hosts move when idle)
```

It prints `lightd: settings unchanged` when nothing differs, and `lightd is not running; nothing to reload` (without
starting one) when no `lightd` runs. A mistake in the configuration fails the command and leaves `lightd`'s settings
as they were. Reload replaces all seven settings with what a launch from this terminal would use, so a setting you
removed goes back to its default, even one a hand-started `lightd` took from its own environment. Nothing reloads on
its own when a file changes.

## Environment variables

Everything else is set in the environment. Variables marked `lightd` are read when the daemon starts, from the
environment of the `light` that starts it, with the user file's `host.*`, `nap.*` and `hibernate.*` values filling in
any you didn't set. `lightd` writes its errors to `lightd-<release>.log` beside its socket, and `light` prints the end
of that log when `lightd` fails to start.

| Variable | Default | |
|---|---|---|
| `LIGHT_SOCKET` | `$XDG_RUNTIME_DIR/light/light-<release>.sock`, else `/tmp/light-<uid>/light-<release>.sock` | Broker socket, one per release. It must sit in a private (0700) directory. `light` also reaches the `lightd`s of the other `*.sock` files beside it |
| `LIGHT_NODE` | `node` on `PATH` | `lightd`: absolute path to the Node binary for hosts, used as given. `light` also runs Pi directly with it. When unset, worker and shared shards run the executable that `node` on `PATH` reports as `process.execPath`, so a version-manager shim works |
| `LIGHT_HOST_MODEL` | `shared` | `lightd`: `dedicated`, `worker` or `shared` (see [Host models](host-models.md)). Also `host.model` |
| `LIGHT_SESSIONS_PER_HOST` | 5 (`worker`), 10 (`shared`) | `lightd`: sessions per shard process. Also `host.sessionsPerShard` |
| `LIGHT_NAP_ENABLED`, `LIGHT_NAP_IDLE_MS` | `true`, 60000 | `lightd`: napping on or off (`true`, `false`, `1`, `0`) and the quiet period in milliseconds. Also `nap.*` |
| `LIGHT_HIBERNATE_ENABLED` | `true` | `lightd`: hibernating on or off (`true`, `false`, `1`, `0`). Also `hibernate.enabled` |
| `LIGHT_PI_HOST`, `LIGHT_WORKER_HOST`, `LIGHT_SHARED_HOST` | `host/*.mjs` in the build checkout | `lightd`: host script for each model. `light` runs Pi directly through `LIGHT_PI_HOST` |
| `LIGHT_ID_FD` | none | New sessions: write the session ID to this fd (≥ 3), for scripts |

You can also run `lightd` yourself, for example in the foreground to watch its errors. It then stays up until its
first session has come and gone.
