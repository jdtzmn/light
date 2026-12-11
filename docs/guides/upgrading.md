# Upgrading

An upgrade doesn't stop running sessions. The older release's `lightd` keeps running its sessions on that release's
files, and the new `light` starts its own `lightd` beside it. `light ls`, `status` and `kill` cover both, and session
numbers never repeat between them. While another release's sessions run, `light ls` adds a `RELEASE` column, which
says `legacy` for a `lightd` from 0.1.0-beta.2 or earlier. Each `lightd` exits after its last session.

A session file open in one release is refused to the other, as within one release. A `legacy` `lightd` takes no part
in that check, so while one runs, `light -c`, `--session` and `-r` warn that its sessions' files can be opened twice.

## Install script and release archives

Each release keeps its files in `share/light/<version>`, so an upgrade never pulls files out from under a running
`lightd`, and an install removes the releases no `lightd` is using. To install from an archive by hand, download
`light-<version>-<target>.tar.gz` from [Releases](https://github.com/jdtzmn/light/releases) and run
`light-<version>-<target>/bin/lightd install PREFIX`.

## Homebrew

`brew upgrade` deletes the previous release's files, which a running `lightd` needs to start new hosts: it keeps the
sessions it has, but starting another fails with "Cannot find module". Upgrade when no sessions are open, or keep the
old release until its sessions end:

```sh
HOMEBREW_NO_INSTALL_CLEANUP=1 brew upgrade light
brew cleanup light      # later, once the old release's sessions have ended
```

## Nix

Each release is its own store path, so an upgrade leaves a running `lightd` on its files until you garbage-collect
them.

## From a host model that is no longer the default

`light` warns when the host model it wants differs from the running `lightd`'s, so after upgrading from a release that
ran `dedicated` hosts by default you see that warning until the old `lightd` exits after its last session.
