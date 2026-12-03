#!/usr/bin/env bash
# Build release binaries for this machine and package dist/light-<version>-<target>.tar.gz (+ .sha256).
# Layout is an install prefix: bin/{light,lightd} find share/light/host beside them. Node 24 is not bundled.
set -euo pipefail
cd "$(dirname "$0")/.."

version=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -n1)
target=$(rustc -vV | sed -n 's/^host: //p')
name=light-$version-$target
stage=dist/$name
share=$stage/share/light

cargo build --release --locked --bin light --bin lightd

rm -rf "$stage" "dist/$name.tar.gz" "dist/$name.tar.gz.sha256"
mkdir -p "$stage/bin" "$share/host" "$share/storage"
cp target/release/light target/release/lightd "$stage/bin/"
# The host without its tests or dev installs; it imports ../storage/lease.mjs.
cp host/*.mjs host/package.json host/package-lock.json "$share/host/"
cp -R host/isolate "$share/host/"
cp storage/lease.mjs "$share/storage/"
npm ci --prefix "$share/host" --omit=dev --no-audit --no-fund

cat >"$stage/INSTALL.md" <<EOF
# Light $version ($target)

Requires Node.js 24 (>= 24.8). lightd runs \`node\` from PATH, or set LIGHT_NODE to an absolute path.

Install by copying \`bin/\` and \`share/\` into a prefix, keeping them side by side:

    tar -xzf $name.tar.gz --strip-components=1 -C ~/.local $name/bin $name/share

lightd finds its host at <prefix>/share/light/host; LIGHT_PI_HOST, LIGHT_WORKER_HOST and
LIGHT_SHARED_HOST still override it. Run \`light [pi args]\` to start a session (the first one starts lightd),
then \`light ls\` and \`light attach [SESSION]\`. LIGHT_SOCKET selects the broker socket.
EOF

# COPYFILE_DISABLE keeps macOS tar from adding ._ resource-fork files.
COPYFILE_DISABLE=1 tar -czf "dist/$name.tar.gz" -C dist "$name"
(cd dist && shasum -a 256 "$name.tar.gz" >"$name.tar.gz.sha256")
echo "dist/$name.tar.gz"
