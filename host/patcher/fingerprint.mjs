// Fingerprints of the Pi functions a patch depends on without changing them: code it calls, mirrors or relies on.
// A patch lists them in `dependsOn`, as { ref: fingerprint }. A ref names a function in a file of Pi's dist/:
//   'core/extensions/loader.js#loadExtensionModule'  a function, or every method of that name in the file
//   'modes/interactive/interactive-mode.js#InteractiveMode.init'  a method of one class
//   '@earendil-works/pi-tui:tui.js#TuiBase.requestRender'  a file of another package, under its entry's directory
// For example, a patch that passes an option to Pi's resolvePath declares the function that reads the option:
//   dependsOn = { 'utils/paths.js#normalizePath': 'd146deb99d6e' };
// The fingerprint is a hash of the function's text, so any change to it, however small, shows up when Light checks
// its patches (host/test/patcher.test.mjs in CI, and scripts/check-pi-patches.mjs on a Pi upgrade). Reading the
// text relies on Pi's dist being tsc output: a declaration on a line of its own ending in '{', closed by a '}' at
// the same indentation. To get a fingerprint, declare any value and run scripts/check-pi-patches.mjs: its DRIFT
// line shows the one found.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { patchFileUrl } from './patch.mjs';

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// { package?, file, name, owner? } from a ref; owner is the class of a 'Class.method' name.
export function parseRef(ref) {
  const match = /^(?:(@[^:]+):)?([^#:]+\.js)#([\w$]+)(?:\.([\w$]+))?$/.exec(ref);
  if (!match) throw new TypeError(`${JSON.stringify(ref)} is not a ref like 'core/file.js#name'`);
  const [, pkg, file, first, second] = match;
  return { ...(pkg && { package: pkg }), file, ...(second ? { owner: first, name: second } : { name: first }) };
}

// The lines from each declaration line matched by `declaration` to the '}' that closes it, within lines[from, to).
function blocks(lines, declaration, from = 0, to = lines.length) {
  const found = [];
  for (let i = from; i < to; i++) {
    const match = declaration.exec(lines[i]);
    // A call taking a callback (`name(() => {`) also ends in '{'; it declares nothing.
    if (!match || !lines[i].trimEnd().endsWith('{') || /=>\s*\{$/.test(lines[i].trimEnd())) continue;
    const end = lines.indexOf(`${match[1]}}`, i + 1);
    if (end === -1 || end >= to) continue;
    found.push({ start: i, end });
    i = end;
  }
  return found;
}

// The text of the function or method named, every declaration of it joined (a getter and setter pair), or
// undefined when the source has none.
export function functionText(source, { name, owner }) {
  const lines = source.split('\n');
  let scopes = [{ start: -1, end: lines.length }];
  if (owner) {
    const cls = new RegExp(`^(\\s*)(?:export\\s+)?(?:default\\s+)?class\\s+${escapeRegExp(owner)}\\b`);
    scopes = blocks(lines, cls);
  }
  const fn = new RegExp(
    `^(\\s*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function\\s*\\*?\\s*)?(?:static\\s+)?(?:async\\s+)?(?:get\\s+|set\\s+)?\\*?${escapeRegExp(name)}\\s*\\(`,
  );
  const texts = scopes.flatMap(scope =>
    blocks(lines, fn, scope.start + 1, scope.end).map(({ start, end }) => lines.slice(start, end + 1).join('\n')),
  );
  return texts.length ? texts.join('\n') : undefined;
}

export const fingerprint = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);

// The URL of the file a ref names, under the Pi install at dist.
export const refFileUrl = (ref, dist) => patchFileUrl(parseRef(ref), dist);

// The text a ref names in the file at url, or undefined when the file or the function is missing.
export function refTextAt(ref, url) {
  if (!fs.existsSync(new URL(url))) return undefined;
  return functionText(fs.readFileSync(new URL(url), 'utf8'), parseRef(ref));
}

// The text a ref names in the Pi install at dist, or undefined when the file or the function is missing.
export const refText = (ref, dist) => refTextAt(ref, refFileUrl(ref, dist));

// Each dependency of a patch checked against the Pi install at dist: [{ ref, declared, found }], found undefined when
// the function is missing. A dependency has drifted when found differs from declared.
export function checkDependencies(dependsOn = {}, dist) {
  return Object.entries(dependsOn).map(([ref, declared]) => {
    const text = refText(ref, dist);
    return { ref, declared, found: text === undefined ? undefined : fingerprint(text) };
  });
}

// Whether the function a ref names is still declared in the Pi install at dist: { file, error }, error undefined when
// it is. A patch whose target is a Pi function checks this.
export function verifyRef(ref, dist) {
  const file = refFileUrl(ref, dist);
  if (!fs.existsSync(new URL(file))) return { file, error: 'the file is missing' };
  const { file: path, owner = path, name } = parseRef(ref);
  return { file, error: refTextAt(ref, file) === undefined ? `${owner} declares no ${name}` : undefined };
}
