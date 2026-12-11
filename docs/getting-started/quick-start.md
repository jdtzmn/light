# Quick start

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
> SESSION can be the number from `light ls`, the Pi session name (`-n`), the folder name, or a prefix of the session
> ID.

Pi's own commands and non-interactive modes (`light -p`, `light config`, …) run Pi directly, without a session.
`light --help` shows Light's help; `light -- --help` shows Pi's.

## Next

- Already use Pi? [Coming from Pi](coming-from-pi.md) lists what stays the same and what differs.
- [Using Light](../guides/using-light.md) covers sessions, commands and napping in full.
- [Configuration](../reference/configuration.md) lists every setting.
