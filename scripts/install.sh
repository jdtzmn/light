#!/bin/sh
# Install the latest Light release into $PREFIX (default ~/.local): curl -fsSL <url>/install.sh | sh
# Uses `gh` when present (needed while the repo is private), otherwise public release URLs.
set -eu

repo=jdtzmn/light
prefix=${PREFIX:-$HOME/.local}

case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) target=aarch64-apple-darwin ;;
  Darwin-x86_64) target=x86_64-apple-darwin ;;
  Linux-x86_64) target=x86_64-unknown-linux-gnu ;;
  Linux-aarch64 | Linux-arm64) target=aarch64-unknown-linux-gnu ;;
  *)
    echo "light: unsupported platform $(uname -s) $(uname -m)" >&2; exit 1
    ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"

if command -v gh >/dev/null 2>&1; then
  gh release download --repo "$repo" --pattern "light-*-$target.tar.gz*"
else
  tag=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest")
  tag=${tag##*/}
  base=https://github.com/$repo/releases/download/$tag/light-${tag#v}-$target.tar.gz
  curl -fsSLO "$base"
  curl -fsSLO "$base.sha256"
fi

if command -v sha256sum >/dev/null 2>&1; then sha256sum -c ./*.sha256; else shasum -a 256 -c ./*.sha256; fi

name=$(basename ./*.tar.gz .tar.gz)
mkdir -p "$prefix"
# Replace the old host tree so removed files don't linger.
rm -rf "$prefix/share/light"
tar -xzf "$name.tar.gz" --strip-components=1 -C "$prefix" "$name/bin" "$name/share"
echo "Installed $name to $prefix (needs Node.js 24 on PATH or LIGHT_NODE)."
