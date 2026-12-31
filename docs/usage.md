# Using Light

## Sessions

The first `light` starts the broker, `lightd`, which exits a few seconds after its last session ends. Light passes
every argument it doesn't use to Pi, so `light --continue` is `pi --continue` and `alias pi=light` works.

A session ends with its terminal: closing the terminal, or `light` dying, quits the session as `/quit` does, so its
file is complete and `light -c`, `light -r` or `light --session` resumes it. Light saves sessions where stock Pi does
(`~/.pi/agent/sessions`, or the directory your `--session-dir`, `PI_CODING_AGENT_SESSION_DIR` or settings name), so
Light resumes sessions you started with `pi`, and `pi -c` resumes Light's.

Light won't open a session file twice. If the session you continue is open in another terminal, `light` says which
one and how to quit it there (`light kill N`), and asks whether to move it here; on yes, the other terminal says the
session moved and exits, and the session, with any turn in progress, carries on in this one. If that session's
terminal is gone (for example, a `light` stopped with no shell to continue it), `light` moves it here without asking.
Pi's `/resume` won't switch to a session open elsewhere either. The check covers hosted sessions only: `light -p`,
runs without a terminal and stock `pi` can still open the file.

## Commands

| Command | Does |
|---|---|
| `light [pi args]` | Start a Pi session in the current directory, in this terminal |
| `light ls [--json]` | List sessions as a table, or as JSON |
| `light status SESSION` | Print one session's status as JSON |
| `light kill SESSION` | Quit a session (forced after 5 s) |
| `light reload` | Apply changed `host.*`, `nap.*` and `hibernate.*` settings to the running `lightd` ([Reloading](configuration.md#reloading)) |
| `light -- [pi args]` | Like `light [pi args]`, but every argument goes to Pi, even `ls` or `--help` |

SESSION is a session's number from `light ls`, its Pi session name (`-n`), its folder name, a prefix of its ID, the
Pi session file it has open, or a prefix of its Pi session ID (the one `pi --session` takes). Light tries them in that
order, and the first kind that matches any session decides: `2` means session 2 even if a folder is named `2`, and a
Light ID prefix wins over a Pi session ID prefix. A reference that matches several sessions of one kind is an error
that lists them. Numbers count up from 1 for each `lightd` and aren't reused while it runs, so an ended session's
number is an error, not a folder or name.

Pi's own commands (`install`, `remove`, `uninstall`, `update`, `list`, `config`, `auth`, `mcp`), its non-interactive
modes (`-p`, `--mode json|rpc`, `--export`, `--list-models`) and any run whose stdin or stdout isn't a terminal run Pi
directly, without a session. `light --help` shows Light's help; `light -- --help` shows Pi's.

## Resuming after the terminal restarts

A terminal that supports the
[Program Resume Protocol (OSC 7577)](https://www.superlogical.com/rex/docs/build/program-resume), such as Rex, can
bring each pane back into its session after a restart, an update or a crash. Light tells the terminal which command
does that, `light --session <id>`, and the terminal runs it in the session's directory.

Rex runs the command only if a rule trusts it, and it has no built-in rule for Light. Add one to Rex's `init.lua`:

```lua
rex.set("resume.trust.light", { command = { "light", "--session", rex.match.uuid } })
```

That rule covers `light` with Pi's default folders and none of the flags below. Otherwise the command is longer, the
same as Pi's, and Rex needs a rule for each form you use:

- **Another agent or session folder:** `--agent-dir` and `--session-dir` come before `--session`, whether you set the
  folder with a flag, an environment variable (`PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`) or in Pi's settings.
- **Restrictions and resources:** the flags for tools, extensions, skills, prompt templates, themes, context files,
  system prompts, project trust and `--models` come after the ID, in the order you typed them, so that a restricted
  session doesn't come back without its restrictions.

```lua
rex.set("resume.trust.light_work", {
  command = { "light", "--agent-dir", "/home/you/.pi/work/agent", "--session", rex.match.uuid },
})
rex.set("resume.trust.light_readonly", { command = { "light", "--session", rex.match.uuid, "-t", "read,grep" } })
```

To see the exact command Rex has for a pane, run `rex block call -b BLOCK program_resume_records`.

A pane whose command no rule lists comes back as a plain shell. So does a session file opened from outside the
session directory, unless a rule names its path: the command has the path instead of the ID.

Light updates the command when you start, resume or fork a session, and once a new session has its first message. It
removes the command while there is nothing to resume, when you quit (`/quit`, `Ctrl+D`, `Ctrl+C` twice) or run
`light kill`, and when the session moves to another terminal. A `light` started with flags also removes it when you open a
session from another directory, because relative paths in the flags would point elsewhere. When the terminal goes away
or something else ends `light`, the command stays, so the terminal can use it. A command too long for a 2048-byte
report, the most every terminal has to accept, is removed instead of reported.

Light reports only when the terminal sets `OSC7577_TOKEN`. The token stays in the `light` process: `lightd`,
extensions and the commands Pi runs don't get it.

`light` has to be on the pane's `PATH`. With `alias pi=light` the rule is still the one for `light`.

## Napping

A session naps after 60 s with no output or input: its renderer stops, to save memory. Which pane has focus doesn't
matter, so a pane beside the one you're typing in keeps updating while its agent works. A session doesn't nap
while the agent is working (a turn, a tool, a retry or a compaction), a dialog or an external editor has the
terminal, or its extensions keep drawing; a napped pane looks the same as an awake one.

Anything Pi would draw wakes it: the agent starting work (including work an extension starts), a dialog or prompt, a
warning or an extension notification, a keypress, or a resize. It naps again after another 60 s of quiet. Warnings
and notifications that arrive while it naps are on screen after it wakes. A napped fullscreen session keeps its last
frame on screen until it wakes, and a terminal that shows Pi's icon or status on its tab (such as Rex) keeps showing it.

If something wakes a session with nothing to show for it (for example an extension that redraws on a timer), Light
waits twice as long before each next nap, up to 16 times the usual wait, until you type. `lightd.log` records each time a session
wakes itself, with the reason, so you can find the extension.

To turn napping off, set `nap.enabled` to `false` (or `LIGHT_NAP_ENABLED=0`). `nap.afterIdleMs` changes the 60 s
([settings](configuration.md)).

## Hibernating

A session idle for 8 hours (1 hour if its last turn ended in an error) hibernates: Light quits it through Pi, so its
file is saved as on exit, and its process memory is freed. The pane keeps the last frame, dimmed, with
`Hibernated, press any key to resume` on the bottom line, and `light ls` shows it as `hibernated` with no host.

The first key or paste resumes it in the same pane, from its session file, with a one-line notice of how long it
slept. That key isn't sent to Pi. Focus changes, mouse movement and scrolling, key releases and the terminal's answers
to queries don't resume it. Text you typed but didn't send is saved when it hibernates and is back in the editor when
it resumes, including pasted text. Extension state that lives only in memory is lost, as with any restart.

A session doesn't hibernate while the agent is working, a dialog is open or a message is queued. Nor does it while a
process that one of its tool calls started is still running (a dev server, a build, a subagent), or an extension says
it is busy: [what counts, and how an extension says so](extensions.md).

If a session can't resume, for example because its folder is gone, the pane says why and the next key tries again.
`light kill` ends a hibernated session at once.

Hibernation lasts as long as `lightd`: a hibernated session ends when `lightd` stops, and its unsent text is lost with
it. The session file is intact, so `light -c` or `light --session` opens it again.

To turn hibernating off, set `hibernate.enabled` to `false` (or `LIGHT_HIBERNATE_ENABLED=0`)
([settings](configuration.md)). Sessions that have already hibernated stay so until a key resumes them.

