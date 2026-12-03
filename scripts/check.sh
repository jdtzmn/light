#!/usr/bin/env bash
# Run every lint and format check (CI's lint job runs this). `scripts/check.sh --fix` applies formatting and safe fixes.
# Needs: cargo (rustfmt, clippy), `npm ci` in the repo root (Biome), shellcheck, shfmt, uv, actionlint.
set -euo pipefail
cd "$(dirname "$0")/.."

biome=node_modules/.bin/biome
ruff=(uvx ruff@0.17.6)
shfmt=(shfmt -i 2 -ci)
sh_files=(scripts/*.sh)

if [ "${1:-}" = --fix ]; then
  cargo fmt
  "$biome" check --write
  "${shfmt[@]}" -w "${sh_files[@]}"
  "${ruff[@]}" check --fix
  "${ruff[@]}" format
  exit
fi

step() { printf '\n== %s\n' "$1"; }
step rustfmt && cargo fmt --check
step clippy && cargo clippy --all-targets --locked -- -D warnings
step biome && "$biome" ci --error-on-warnings
step shellcheck && shellcheck "${sh_files[@]}"
step shfmt && "${shfmt[@]}" -d "${sh_files[@]}"
step ruff && "${ruff[@]}" check && "${ruff[@]}" format --check
step actionlint && actionlint
