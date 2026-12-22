#!/usr/bin/env bash
# Check that Light still works with a Pi release: every load-time patch still matches, the host suite (with the
# differential loader and /reload tests) passes, and behaviour and screens match stock Pi under every host model.
#
#   scripts/check-pi-upgrade.sh                    # the Pi pinned in host/ and tests/harness/
#   scripts/check-pi-upgrade.sh 1.8.0              # another Pi, installed into a temporary copy; pins untouched
#   scripts/check-pi-upgrade.sh --real-extensions  # also run tests/real-extensions/ (needs your ~/.pi/agent)
#
# Needs the harness's Node first on PATH (its pin, or LIGHT_TEST_NODE: an exact version or a major like 24), cargo,
# and `npm ci` in host/ and tests/harness/. Runs every step even after a failure and exits non-zero if any fails.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
repo=$PWD

real_extensions=
version=
for arg in "$@"; do
  case $arg in
    --real-extensions) real_extensions=1 ;;
    -h | --help)
      sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      echo "unknown option: $arg" >&2
      exit 2
      ;;
    *) version=$arg ;;
  esac
done

node_pin=$(sed -n "s/^export const pins = { node: '\([^']*\)'.*/\1/p" tests/harness/sandbox.mjs)
node_want=${LIGHT_TEST_NODE:-$node_pin}
node_have=$(node --version)
node_have=${node_have#v}
# The parity steps check the same (tests/harness/replay.mjs), so fail here rather than in every one of them.
if [ "$node_have" != "$node_want" ] && [ "${node_have#"$node_want".}" = "$node_have" ]; then
  echo "need Node $node_want first on PATH (LIGHT_TEST_NODE or the harness pin), found v$node_have" >&2
  exit 2
fi
pinned=$(node -p "require('./host/package.json').dependencies['@earendil-works/pi-coding-agent']")
if [ -n "$version" ]; then
  # Resolve a tag or range (latest, 1.8) to the one release npm would install.
  if ! found=$(npm view "@earendil-works/pi-coding-agent@$version" version --json 2>/dev/null); then
    echo "no published Pi matches $version" >&2
    exit 2
  fi
  version=$(node -p '[].concat(JSON.parse(process.argv[1])).at(-1)' "$found")
fi
version=${version:-$pinned}

work=$(mktemp -d "${TMPDIR:-/tmp}/light-pi-upgrade.XXXXXX")
logs=$work/logs
mkdir -p "$logs"
trap 'echo; echo "interrupted; logs and the copy under test are in $work" >&2; exit 130' INT TERM
results=()
failed=0

# step NAME DIR COMMAND...: runs COMMAND in DIR with its output in a log, and records whether it passed.
step() {
  local name=$1 dir=$2 log=$logs/${1//[^a-zA-Z0-9.]/-}.log start result
  shift 2
  printf '%-36s ' "$name"
  start=$SECONDS
  if (cd "$dir" && "$@") >"$log" 2>&1; then
    result="PASS $(printf '%5ss' $((SECONDS - start)))  $name"
  else
    result="FAIL $(printf '%5ss' $((SECONDS - start)))  $name  ($log)"
    failed=$((failed + 1))
  fi
  results+=("$result")
  echo "${result:0:11}"
}

step build "$repo" cargo build --locked

root=$repo
if [ "$version" != "$pinned" ]; then
  # A copy of the checkout with the other Pi: lightd runs the copy's host scripts (the harness passes
  # LIGHT_*_HOST), so the binaries built here serve both.
  root=$work/light
  mkdir -p "$root"
  rsync -a --exclude /host/node_modules --exclude /tests/harness/node_modules --exclude artifacts host tests scripts "$root/"
  ln -s "$repo/target" "$root/target"
  node -e 'const fs = require("fs"), [file, from, to] = process.argv.slice(1), text = fs.readFileSync(file, "utf8");
    if (!text.includes(from)) throw new Error(file + " has no " + from);
    fs.writeFileSync(file, text.replace(from, to));' \
    "$root/tests/harness/sandbox.mjs" "pi: '$pinned'" "pi: '$version'"
  for dir in host tests/harness; do
    (cd "$root/$dir" && node -e 'const fs = require("fs"), p = JSON.parse(fs.readFileSync("package.json"));
      for (const name in p.dependencies) if (name.startsWith("@earendil-works/")) p.dependencies[name] = process.argv[1];
      fs.writeFileSync("package.json", JSON.stringify(p, null, 2) + "\n");' "$version")
  done
  # Install scripts stay on: both packages depend on node-pty, which builds itself where it has no prebuild (Linux),
  # and tests/harness's postinstall fixes node-pty's spawn-helper.
  for dir in host tests/harness; do
    step "install Pi $version in $dir" "$root/$dir" npm install --no-audit --no-fund
  done
fi

for dir in host tests/harness; do
  installed=$(node -p "require('$root/$dir/node_modules/@earendil-works/pi-coding-agent/package.json').version" 2>/dev/null)
  if [ "$installed" != "$version" ]; then
    echo "$dir has Pi ${installed:-none} installed, not $version (logs in $logs)" >&2
    exit 1
  fi
done

# Against another Pi version, show how each function a patch depends on changed from the pinned one.
from=()
[ "$root" != "$repo" ] && from=(--from "$repo/host")
step "load-time patches" "$root" node scripts/check-pi-patches.mjs ${from[@]+"${from[@]}"}
step "host tests" "$root/host" npm test
step "parity stock" "$root/tests/harness" env LIGHT_TEST_TARGET=stock npm test
for model in dedicated worker shared; do
  step "parity light $model" "$root/tests/harness" env LIGHT_TEST_TARGET=light LIGHT_HOST_MODEL=$model npm test
  step "screens $model" "$root/tests/harness" env LIGHT_HOST_MODEL=$model node --test --test-concurrency=1 screens.test.mjs
  step "nap screen $model" "$root/tests/harness" env LIGHT_TEST_MODELS=$model node --test --test-concurrency=1 nap-screen.test.mjs
done
step "sessions" "$root/tests/harness" npm run test:sessions
if [ -n "$real_extensions" ]; then
  for target in stock light; do
    step "real extensions $target" "$root" node tests/real-extensions/run.mjs --target $target --root "$work/real-$target"
  done
  step "real extensions compare" "$root" node tests/real-extensions/compare.mjs \
    "$work/real-stock/result.json" "$work/real-light/result.json"
fi

echo
echo "Pi $version (pinned $pinned):"
printf '  %s\n' "${results[@]}"
if [ $failed -gt 0 ]; then
  # Keep the logs and the copy's sources, not its installs.
  [ "$root" != "$repo" ] && rm -rf "$root/host/node_modules" "$root/tests/harness/node_modules"
  echo "$failed step(s) failed; logs are in $logs"
  exit 1
fi
rm -rf "$work"
echo "Light works with Pi $version"
