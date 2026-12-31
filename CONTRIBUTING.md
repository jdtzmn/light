# Contributing

## Development

```sh
cargo test                   # broker and client protocol
(cd host && npm test)        # hosts, extension isolation
```

The parity harness, which replays scenarios against stock Pi and Light, is in [`tests/harness`](tests/harness).
[parity-2026-12-01](docs/benchmarks/parity-2026-12-01.md) explains how to run it.

### Upgrading Pi

Light pins Pi in `host/package.json` and `tests/harness/package.json` and patches a few of its functions. Each patch
is a small class in its own file under [`host/patches/`](host/patches/), saying why Light needs it. A `SourcePatch`
replaces exact text as Node loads a file; a `WrapPatch` wraps a method of a class Pi exports once it has loaded, on the class or on one session's object; a
`CopyPatch` installs nothing, but records a Pi function Light does part of itself, so the check below flags a change
to it. [`host/patcher/`](host/patcher/) installs and checks them all.
Before bumping the pins, check the new release:

```sh
scripts/check-pi-upgrade.sh 1.12.0                    # the new Pi, in a temporary copy; the pins stay as they are
scripts/check-pi-upgrade.sh                           # the pinned Pi
scripts/check-pi-upgrade.sh 1.12.0 --real-extensions  # also your own extensions, stock Pi against the shared host
```

It builds the binaries, checks that every patch still matches, and runs the host suite, the parity and screen
scenarios against stock Pi under each host model, and the session tests. It prints a pass/fail summary, exits
non-zero if any step fails, and keeps the logs. Run it with Node 26.15.0 (the harness pin) first on `PATH`, or set
`LIGHT_TEST_NODE=24` with Node 24 first to check on Node 24. A patch that no longer matches names the file and line
where Pi changed: update the patch in `host/patches/` and the module that relies on it, then bump both pins
together.

A patch can still match while a Pi function it relies on has changed, such as an option it passes that Pi no longer
reads. A patch lists those functions in its `dependsOn`, each with a fingerprint of its text
([`host/patcher/fingerprint.mjs`](host/patcher/fingerprint.mjs)). Against another release, the check prints a
`DRIFT` line and a diff of each changed function. Review the diff against the patch's owner, then declare the
function's new fingerprint. CI fails if a fingerprint doesn't match the pinned Pi.

## Design docs

- [Current plan](docs/plans/pi-server-plan-2026-12-02.md): the shared host, the gates it had to meet to become the default, and open risks
- [Implementation plan](docs/plans/pi-server-implementation.md): boundaries, the terminal protocol, and the nap contract
- [Benchmarks](docs/benchmarks/): host bake-offs, parity, and shared-isolate experiments
