#!/usr/bin/env bash
# Memory matrix for the copies experiment: eager extension set, same cwd, 1/5/10 sessions,
# baseline (shared modules) vs --copies=own vs --copies=graph, reps given as args (default 1 2 3).
# vm: per-session vm module registries (vm-loader.mjs). OUT=<results dir> (default results-copies).
# usage: bash copies-memory.sh <baseline|own|graph|vm> [rep...]
set -euo pipefail
cd "$(dirname "$0")"
export SHARED_ISOLATE_RUNS=/tmp/light-copies-runs
NODE=/Users/jacob/.asdf/installs/nodejs/24.16.0/bin/node
variant=$1; shift
flag=(); [ "$variant" = vm ] && flag=(--vm); [ "$variant" = own ] || [ "$variant" = graph ] && flag=(--copies="$variant")
for rep in "${@:-1 2 3}"; do
  for rep1 in $rep; do
    "$NODE" matrix.mjs memory same 1 5 10 --eager "${flag[@]}" --rep="$rep1" --out="${OUT:-results-copies}" 2>&1 | grep -E '^memory-'
  done
done
