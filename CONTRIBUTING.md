# Contributing

## Development

```sh
cargo test                   # broker and client protocol
(cd host && npm test)        # hosts, extension isolation
```

The parity harness, which replays scenarios against stock Pi and Light, is in [`tests/harness`](tests/harness).
[parity-2026-12-01](docs/benchmarks/parity-2026-12-01.md) explains how to run it.

### Docs

The documentation site is [VitePress](https://vitepress.dev) over the Markdown in [`docs/`](docs), published to
<https://jdtzmn.github.io/light/> from `main` by [`docs.yml`](.github/workflows/docs.yml). Preview it with live reload:

```sh
cd docs && npm ci && npm run dev
```

`npm run build` makes the static site in `docs/.vitepress/dist`, and fails on a broken link between pages. CI also
runs [lychee](https://lychee.cli.rs) over the built HTML, the README and this file, for links and `#fragments`;
`docs/plans` and `docs/benchmarks` stay off the site. Pages link to each other with relative `.md` paths, and to files
outside `docs/` with GitHub URLs.

### Upgrading Pi

Light pins Pi in `host/package.json` and `tests/harness/package.json` and patches a few of its functions as Node
loads them. Each patch is declared in [`host/pi-patches.mjs`](host/pi-patches.mjs) with the exact text it replaces.
Before bumping the pins, check the new release:

```sh
scripts/check-pi-upgrade.sh 1.10.0                    # the new Pi, in a temporary copy; the pins stay as they are
scripts/check-pi-upgrade.sh                           # the pinned Pi
scripts/check-pi-upgrade.sh 1.10.0 --real-extensions  # also your own extensions, stock Pi against the shared host
```

It builds the binaries, checks that every patch still matches, and runs the host suite, the parity and screen
scenarios against stock Pi under each host model, and the session tests. It prints a pass/fail summary, exits
non-zero if any step fails, and keeps the logs. Run it with Node 24.16.0 first on `PATH`. A patch that no longer
matches names the file and line where Pi changed: update the patch in `host/pi-patches.mjs` and the module that relies
on it, then bump both pins together.

## Design docs

- [Current plan](docs/plans/pi-server-plan-2026-12-02.md): the shared host, the gates it had to meet to become the default, and open risks
- [Implementation plan](docs/plans/pi-server-implementation.md): boundaries, the terminal protocol, and the nap contract
- [Benchmarks](docs/benchmarks/): host bake-offs, parity, and shared-isolate experiments
