#!/usr/bin/env bash
# Build release binaries for this machine and package dist/light-<version>-<target>.tar.gz (+ .sha256).
# Layout is an install prefix: bin/{light,lightd} find share/light/<version>/host beside them. Node is not bundled.
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -n1)
target=$(rustc -vV | sed -n 's/^host: //p')
name=light-$version-$target
stage=dist/$name
share=$stage/share/light/$version

cargo build --release --locked --bin light --bin lightd

rm -rf "$stage" "dist/$name.tar.gz" "dist/$name.tar.gz.sha256"
mkdir -p "$stage/bin" "$share/host"
cp target/release/light target/release/lightd "$stage/bin/"
# The host without its tests or dev installs.
cp host/*.mjs host/package.json host/package-lock.json "$share/host/"
cp -R host/isolate host/patcher host/patches "$share/host/"
npm ci --prefix "$share/host" --omit=dev --no-audit --no-fund

# The licenses of everything shipped; fails on a package without an allowed license. After the build, which fetched
# the crates' sources. The installer copies share/light/<version> whole, so an installed prefix keeps them too.
node scripts/third-party-notices.mjs "$target" "$share/host" "$share/THIRD_PARTY_NOTICES.md"
cp LICENSE "$share/"
cp LICENSE "$share/THIRD_PARTY_NOTICES.md" "$stage/"

cat >"$stage/INSTALL.md" <<EOF
# Light $version ($target)

Requires Node.js >= 24.8 (tested on 26 and 24). lightd runs \`node\` from PATH, or set LIGHT_NODE to an absolute path.

Install into a prefix with the bundled installer, from the extracted archive:

    tar -xzf $name.tar.gz && $name/bin/lightd install ~/.local

It adds this release's host beside the ones a running lightd still uses, so upgrading never stops a running
session, and removes releases no lightd runs. Each lightd runs its own release's host,
<prefix>/share/light/$version/host; LIGHT_PI_HOST, LIGHT_WORKER_HOST and
LIGHT_SHARED_HOST still override it. Run \`light [pi args]\` to start a session (the first one starts lightd),
then \`light ls\`, which lists every release's sessions. LIGHT_SOCKET selects the broker socket.

Each lightd refuses its sessions a session file that a session of another release's lightd has open, so one file
never has two writers. Light 0.1.0-beta.2 and earlier take no part in this: while a lightd from one of them runs,
\`light -c\`, \`--session\` and \`-r\` warn that a session file open there can be opened again.
EOF

# COPYFILE_DISABLE keeps macOS tar from adding ._ resource-fork files.
COPYFILE_DISABLE=1 tar -czf "dist/$name.tar.gz" -C dist "$name"
(cd dist && shasum -a 256 "$name.tar.gz" >"$name.tar.gz.sha256")
echo "dist/$name.tar.gz"
