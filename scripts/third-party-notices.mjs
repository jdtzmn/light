// Writes the third-party notices a release archive ships: name, version, license and license text of every Rust
// crate linked into light/lightd for one target and of every Node package installed in the archive's host. Fails
// when a package has no license that passes the allowlist or no license text to ship, so a release cannot go out
// carrying something unreviewed. scripts/dist.sh runs it after the build, so cargo has fetched the sources it reads.
//   node scripts/third-party-notices.mjs TARGET HOST_DIR OUT_FILE
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// SPDX identifiers that may ship in a release. MPL-2.0 is file-level copyleft: fine for unmodified dependencies. Unlicense is a public-domain
// dedication like CC0-1.0.
const allowed = new Set([
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'CC0-1.0',
  'ISC',
  'MIT',
  'MPL-2.0',
  'Unicode-3.0',
  'Unlicense',
  'Zlib',
]);

// Packages published without a license file, and where their text comes from instead: another package in the set
// built from the same repository (`from`), or the license of the upstream repository kept in scripts/license-texts
// (`file`). Anything not matched here fails the build, so a new package without a text has to be looked at.
const missingText = [
  {
    match: /^npm:@earendil-works\//,
    file: 'pi.txt',
    reason: 'Pi publishes no license file; this is LICENSE of earendil-works/pi',
  },
  {
    match: /^npm:@aws-sdk\//,
    from: 'npm:@aws-sdk/core',
    reason: 'the same repository (aws/aws-sdk-js-v3) ships it in its other packages',
  },
  {
    match: /^npm:proxy-agent-negotiate$/,
    from: 'npm:agent-base',
    reason: 'the same repository (TooTallNate/proxy-agents) ships it in its other packages',
  },
  { match: /^npm:data-uri-to-buffer$/, file: 'data-uri-to-buffer.txt', reason: 'the license section of its README' },
  {
    match: /^npm:standardwebhooks$/,
    file: 'standardwebhooks.txt',
    reason: 'libraries/javascript/LICENSE of standard-webhooks/standard-webhooks',
  },
];

const licenseFile = /^(licen[cs]e|copying|unlicense|notice)([-_. ].*)?$/i;

function fail(problems) {
  console.error(`third-party notices: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

// Whether an SPDX expression is allowed: OR needs one allowed side, AND both, `X WITH exception` is X.
function permits(expression) {
  const tokens = expression.replace(/\//g, ' OR ').match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const peek = () => tokens[at]?.toUpperCase();
  function atom() {
    const token = tokens[at++];
    if (token === '(') {
      const value = or();
      if (tokens[at++] !== ')') throw new Error(`unbalanced parentheses in ${expression}`);
      return value;
    }
    if (token === undefined || token === ')') throw new Error(`cannot parse ${expression}`);
    if (peek() === 'WITH') at += 2;
    return allowed.has(token.replace(/\+$/, ''));
  }
  function and() {
    let value = atom();
    while (peek() === 'AND') {
      at++;
      value = atom() && value;
    }
    return value;
  }
  function or() {
    let value = and();
    while (peek() === 'OR') {
      at++;
      value = and() || value;
    }
    return value;
  }
  const value = or();
  if (at !== tokens.length) throw new Error(`cannot parse ${expression}`);
  return value;
}

function texts(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && licenseFile.test(entry.name))
    .map(entry => ({
      file: entry.name,
      text: readFileSync(join(dir, entry.name), 'utf8').replace(/\r\n?/g, '\n').trim(),
    }))
    .filter(({ text }) => text)
    .sort((a, b) => a.file.localeCompare(b.file));
}

// The crates built into the binaries for `target`, by `cargo tree` for its features and platform: normal
// dependencies of the root crate (not dev or build-only). `cargo metadata` lists optional dependencies the build
// does not enable (termwiz), so it only supplies each crate's license and directory.
function rustPackages(target) {
  const cargo = (...args) =>
    execFileSync('cargo', [...args, '--locked', '--offline'], { encoding: 'utf8', maxBuffer: 256 << 20 });
  const built = new Set(
    cargo('tree', '--target', target, '--edges', 'normal', '--prefix', 'none', '--format', '{p}')
      .split('\n')
      .slice(1) // The root crate, Light itself.
      .map(line => line.match(/^(\S+) v(\S+)/))
      .filter(Boolean)
      .map(([, name, version]) => `${name}@${version}`),
  );
  const metadata = JSON.parse(cargo('metadata', '--format-version', '1', '--filter-platform', target));
  return metadata.packages
    .filter(pkg => built.has(`${pkg.name}@${pkg.version}`))
    .map(pkg => ({
      key: `rust:${pkg.name}`,
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? undefined,
      source: pkg.repository ?? pkg.homepage ?? undefined,
      files: texts(dirname(pkg.manifest_path)),
    }));
}

// The packages installed under `<host>/node_modules`, nested ones included. The host's own package is not among them.
function nodePackages(host) {
  const found = [];
  const visit = modules => {
    if (!existsSync(modules)) return;
    for (const entry of readdirSync(modules, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const dirs = entry.name.startsWith('@')
        ? readdirSync(join(modules, entry.name)).map(name => join(modules, entry.name, name))
        : [join(modules, entry.name)];
      for (const dir of dirs) {
        if (existsSync(join(dir, 'package.json'))) {
          const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
          const declared = pkg.license ?? pkg.licenses;
          const license = Array.isArray(declared)
            ? declared.map(item => item.type ?? item).join(' OR ')
            : (declared?.type ?? declared);
          const repository = pkg.repository?.url ?? pkg.repository ?? pkg.homepage;
          found.push({
            key: `npm:${pkg.name}`,
            name: pkg.name,
            version: pkg.version,
            license,
            source: typeof repository === 'string' ? repository : undefined,
            files: texts(dir),
          });
        }
        visit(join(dir, 'node_modules'));
      }
    }
  };
  visit(join(host, 'node_modules'));
  return found;
}

const [target, host, out] = process.argv.slice(2);
if (!target || !host || !out) {
  console.error('usage: third-party-notices.mjs TARGET HOST_DIR OUT_FILE');
  process.exit(2);
}

const unique = new Map();
for (const pkg of [...rustPackages(target), ...nodePackages(host)]) unique.set(`${pkg.key}@${pkg.version}`, pkg);
const packages = [...unique.values()].sort((a, b) => a.key.localeCompare(b.key) || a.version.localeCompare(b.version));

const problems = [];
const supplied = [];
for (const pkg of packages) {
  const id = `${pkg.key}@${pkg.version}`;
  try {
    if (!pkg.license) problems.push(`${id} declares no license`);
    else if (!permits(pkg.license)) problems.push(`${id} has a license outside the allowlist: ${pkg.license}`);
  } catch (error) {
    problems.push(`${id}: ${error.message}`);
  }
  if (!pkg.files.length) {
    const rule = missingText.find(({ match }) => match.test(pkg.key));
    const donor = rule?.from && packages.find(other => other.key === rule.from && other.files.length);
    if (rule?.file) {
      pkg.files = [{ file: rule.file, text: readFileSync(join(here, 'license-texts', rule.file), 'utf8').trim() }];
      supplied.push(`${id}: ${rule.reason}`);
    } else if (donor) {
      pkg.files = donor.files;
      supplied.push(`${id}: ${rule.reason}`);
    } else problems.push(`${id} has no license text to ship`);
  }
}
if (problems.length) fail(problems);

// Packages sharing one license text are listed together above it.
const groups = new Map();
for (const pkg of packages) {
  const text = pkg.files.map(({ file, text }) => (pkg.files.length > 1 ? `[${file}]\n${text}` : text)).join('\n\n');
  if (!groups.has(text)) groups.set(text, []);
  groups.get(text).push(pkg);
}

const lines = [
  '# Third-party notices',
  '',
  `This Light release links the Rust crates (built for ${target}) and bundles the Node packages below.`,
  'Each is distributed under the license shown with its text.',
  '',
];
for (const [text, members] of groups) {
  lines.push('---', '');
  for (const pkg of members) {
    lines.push(
      `- ${pkg.name} ${pkg.version} (${pkg.key.split(':')[0] === 'rust' ? 'Rust crate' : 'npm package'}): ${pkg.license}${pkg.source ? `, ${pkg.source}` : ''}`,
    );
  }
  lines.push('', '```text', text, '```', '');
}
writeFileSync(out, `${lines.join('\n')}\n`);

const count = new Map();
for (const { license } of packages) count.set(license, (count.get(license) ?? 0) + 1);
console.log(`${packages.length} third-party packages in ${out}; licenses:`);
for (const [license, n] of [...count].sort((a, b) => b[1] - a[1]))
  console.log(`  ${String(n).padStart(4)}  ${license}`);
if (supplied.length)
  console.log(`license text supplied for ${supplied.length} package(s):\n  ${supplied.join('\n  ')}`);
