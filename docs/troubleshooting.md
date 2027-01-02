# Troubleshooting

## Everything is slow

One session's extension may be blocking the shared host. `light ls --json` and `light status` give that session a
`blocked` field (`count`, `worstMs`, and the `last` stall's `ms`, `extension` and `at`), and `lightd-<release>.log`
logs each stall with the session and extension. Light never prints these into a session.

## A session is stuck in a loop

`light kill` ends it. In the shared host it cuts that session's code off and leaves the other sessions running. If
the loop is another session's, it tells you which one to kill instead. If it can't cut the loop off without risk to
the other sessions (a loop inside Light's own code, say), it leaves the session running and says why.

## What Light does on its own

- **A session that keeps freezing its neighbours moves to its own process.** That's one whose extension freezes other
  sessions for 20 session-seconds within a minute, or keeps the host busy for 15 s at once. It moves after its turn,
  or, if it's stuck for 15 s, Light cuts the turn off first. The session resumes from its file in the same terminal
  with a notice saying why, and `light ls --json` gives it a `moved` field with the same text. After 10 minutes idle
  it moves back to a shared host the same way, and the `moved` field goes. If it freezes its neighbours again within
  the hour, it moves out again and waits twice as long before the next move back (20, 40, then at most 80 minutes).
  A session whose extension hangs for a minute while loading ends instead, since it would hang again wherever it
  reopened.
- **A session left waiting on cut-off work restarts** in another shared host. The host it left takes no new sessions
  and exits after its last one.
- **A host that holds too much memory retires.** A shared host keeps whatever a closed session's extensions leave
  reachable, and `lightd-<release>.log` names each closed session it still holds. Once it holds enough of them, or
  has closed 80 sessions, new sessions start in another host and the old one exits after its last session.
- **A shared host that has grown, or has few sessions, is emptied.** A host gives most of its memory back only when it
  exits, so Light empties one that for 10 minutes has been over 1 GiB or over three times its fresh size, one that holds
  only one or two sessions while other hosts have room for them, and one that has retired (above). Each of its sessions
  moves once it has been idle for 10 minutes, one at a time, and the host exits after the last. A session resumes from its
  file in the same terminal, with a notice. One with an unsent draft, a running turn, or [work left
  running](extensions.md) stays until that is done. `lightd-<release>.log` names each host emptied for its size and each
  session moved.

## `too many open files; close some sessions`

`lightd` has no cap on sessions or clients. When it runs out of file descriptors it refuses new sessions and clients
with this message, and the sessions it has keep working.

## `lightd at … is from Light …`

`LIGHT_SOCKET` names a socket another release's `lightd` serves. Unset it, point it elsewhere, or stop that `lightd`
with `pkill -x lightd`. That stops every release's `lightd`: their sessions quit as with `/quit`, and `light -r`
resumes them.

## `Cannot find module` after `brew upgrade`

`brew upgrade` deleted the previous release's files while its `lightd` was still running. That `lightd` keeps the
sessions it has but can't start new hosts. See [Upgrading with Homebrew](upgrading.md#homebrew).

## `lightd` won't start

`lightd` writes its errors to `lightd-<release>.log` beside its socket, and `light` prints the end of that log when
`lightd` fails to start. To watch it directly, run `lightd` yourself in the foreground; it then stays up until its
first session has come and gone.
