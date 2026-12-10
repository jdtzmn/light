#!/usr/bin/env bash
# Render the Homebrew formula for a release: scripts/render-homebrew-formula.sh VERSION DIR [URL_BASE] > light.rb
# DIR holds the release's light-VERSION-<target>.tar.gz.sha256 files (shasum format), one for each target.
set -euo pipefail

version=${1:?usage: render-homebrew-formula.sh VERSION DIR [URL_BASE]}
dir=${2:?usage: render-homebrew-formula.sh VERSION DIR [URL_BASE]}
url_base=${3:-https://github.com/jdtzmn/light/releases/download}
template=$(dirname "$0")/../packaging/homebrew/light.rb.in

formula=$(<"$template")
formula=${formula//@VERSION@/$version}
formula=${formula//@URL_BASE@/$url_base}
for target in aarch64-apple-darwin x86_64-apple-darwin aarch64-unknown-linux-gnu x86_64-unknown-linux-gnu; do
  file=$dir/light-$version-$target.tar.gz.sha256
  sha=$(awk '{print $1}' "$file")
  [[ $sha =~ ^[0-9a-f]{64}$ ]] || {
    echo "render-homebrew-formula: no sha256 in $file" >&2
    exit 1
  }
  placeholder=@SHA_$(tr 'a-z-' 'A-Z_' <<<"$target")@
  formula=${formula//"$placeholder"/$sha}
done
printf '%s\n' "$formula"
