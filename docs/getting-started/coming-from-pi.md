# Coming from Pi

Light runs Pi, not a lookalike. Each session is stock Pi with the same TUI, so what you know about Pi still applies.
This page lists what stays the same, what differs, and what to watch for.

## Try it

Run `light` where you would run `pi`:

```sh
cd ~/code/api
light
```

To make it the default, alias it:

```sh
alias pi=light
```

Every argument Light doesn't use goes to Pi, so `light --continue` is `pi --continue`. Light itself takes only `ls`,
`kill`, `status` and `reload` as its first argument, plus `--help` and `--version`. To send those words to Pi, put `--`
first: `light -- ls`.

## What stays the same

- **Your setup.** Light doesn't change where Pi looks for settings, extensions and credentials, so the ones you have
  already apply.
- **Your sessions.** Light saves sessions where stock Pi does, so `light -c` resumes a session you started with `pi`,
  and `pi -c` resumes one Light saved. See [Sessions](../guides/using-light.md#sessions).
- **Pi's own commands.** `install`, `remove`, `uninstall`, `update`, `list`, `config`, `auth` and `mcp` run Pi
  directly, as do `-p`, `--mode json|rpc`, `--export` and `--list-models`. So does any run whose stdin or stdout isn't
  a terminal, which keeps scripts and pipes working.
- **Screens.** Light's parity tests replay the same scenarios in Light and stock `pi` and compare the screens cell by
  cell.

## What differs

| | Stock Pi | Light |
|---|---|---|
| Pi version | The one you installed | The one Light bundles, shown by `light --version` |
| Process | One Node process per session | Up to ten sessions per Node process by default ([Host models](../concepts/host-models.md)) |
| A session with no output or input for 60 s | Keeps rendering | Stops rendering and keeps its last frame, then wakes as soon as Pi draws ([Napping](../guides/using-light.md#napping)) |
| Listing and stopping sessions | Your shell's job control | `light ls`, `light status`, `light kill` from any terminal |
| Opening a session file twice | Not checked | Refused when a Light session already has it open |
| Node.js | Whatever Pi needs | 24.8 or newer on `PATH`, or `LIGHT_NODE` ([Installation](installation.md)) |

### Light runs its own Pi

Light bundles one pinned Pi release (`host/package.json`) and runs that, not the `pi` on your `PATH`. The two can differ in
version: `light --version` prints Light's version and the Pi version it hosts, and `pi --version` prints yours.

### Extensions in a shared process

By default Light runs several sessions in one Node process and gives each session its own copy of every extension, its
own environment and working directory. An extension that blocks the JavaScript thread (`spawnSync`, a CPU loop) pauses
the other sessions in that process until it stops. Light reports such sessions and moves them to their own process.
If you would rather not share at all, set `host.model` to `dedicated` for one Pi process per session; see
[Host models](../concepts/host-models.md) for the trade-offs.

### One writer per session file

Light won't open a session file that another Light session has open. If you continue a session that is open in another
terminal, `light` says which one and exits. The check covers sessions Light hosts only: stock `pi` and `light -p` can
still open the file, so avoid running both on the same session at once.

## If something looks wrong

Run the same command with `pi` to see whether the behaviour is Light's or Pi's. If you suspect sharing, set
`host.model` to `dedicated` (see [Configuration](../reference/configuration.md)) so the session gets its own Pi
process, as in stock Pi. [Troubleshooting](../reference/troubleshooting.md) lists the error messages Light prints and
what to do about each.
