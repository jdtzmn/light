# Installation

> [!NOTE]
> Light needs Node.js 24.8 or newer on `PATH` (or set `LIGHT_NODE`). The Homebrew and Nix packages install it for you.

**Install script** (macOS and Linux, arm64 and x86_64), into `~/.local` unless you set `PREFIX`:

```sh
curl -fsSL https://raw.githubusercontent.com/jdtzmn/light/main/scripts/install.sh | sh
```

**Homebrew:**

```sh
brew install jdtzmn/light/light
```

**Nix** (not on Intel Macs):

```sh
nix profile install github:jdtzmn/light     # or `nix run github:jdtzmn/light` to try it once
```

**From source** (needs Rust):

```sh
git clone https://github.com/jdtzmn/light.git && cd light
cargo build --release && (cd host && npm ci)
export PATH="$PWD/target/release:$PATH"
```

> [!WARNING]
> `brew upgrade` deletes the previous release, which a running `lightd` still needs to start new sessions. Upgrade
> with no sessions open, or see [Upgrading](../guides/upgrading.md#homebrew).

Check the install with `light --version`, which prints Light's version and the Pi version it hosts. Then follow the
[Quick start](quick-start.md).
