// The release the archive test upgrades from: `node scripts/previous-release.mjs VERSION` prints the highest of the
// release tags on stdin, one a line, that comes before VERSION by Semantic Versioning, or nothing. Tags other than
// vX.Y.Z[-PRERELEASE] are ignored.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const parse = text => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(text);
  return match && { core: match.slice(1, 4).map(Number), pre: match[4]?.split('.') ?? [] };
};

// Core numbers first; then a prerelease comes before its release, and prereleases compare identifier by identifier.
function compare(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]];
    if (x === y) continue;
    const [m, n] = [/^\d+$/.test(x), /^\d+$/.test(y)];
    if (m && n) return Number(x) - Number(y);
    if (m !== n) return m ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return a.pre.length - b.pre.length;
}

function previous(version, tags) {
  const current = parse(version);
  assert.ok(current, `${version} is not a release version`);
  return tags
    .map(tag => [tag, parse(tag)])
    .filter(([, parsed]) => parsed && compare(parsed, current) < 0)
    .sort(([, a], [, b]) => compare(b, a))[0]?.[0];
}

const tags = ['v0.0.9', 'v0.1.0-alpha', 'v0.1.0-beta.2', 'v0.1.0-beta.10', 'v0.1.0', 'v0.2.0', 'nightly'];
assert.equal(previous('0.1.0', tags), 'v0.1.0-beta.10');
assert.equal(previous('0.1.0-beta.3', tags), 'v0.1.0-beta.2');
assert.equal(previous('0.1.0-beta', tags), 'v0.1.0-alpha');
assert.equal(previous('0.1.1', tags), 'v0.1.0');
assert.equal(previous('0.0.9', tags), undefined);

const [version] = process.argv.slice(2);
if (version) console.log(previous(version, readFileSync(0, 'utf8').split('\n').filter(Boolean)) ?? '');
