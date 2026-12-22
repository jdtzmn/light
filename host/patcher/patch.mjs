// The classes every patch Light makes to Pi is an instance of. Each patch is a subclass in a file of its own under
// host/patches/, declaring only what is particular to it; host/patcher/index.mjs installs and verifies them.
//
// Every patch declares, as class fields:
//   name      what the patch changes, named in errors
//   owner     the module that relies on it, named in errors
//   why       what Light needs the change for
//   policy    'fail' (the default): a patch that does not match refuses to load; 'degrade': Pi runs as shipped and
//             the owner shows `warning`
//   warning   what a degraded patch costs, shown to the user; required with 'degrade'
//   upstream  the Pi issue or pull request that would make the patch unnecessary, once there is one (#134)
//   dependsOn the Pi functions the patch relies on without changing them, as { ref: fingerprint }; checked with
//             the patch, so a change to any of them is reviewed (host/patcher/fingerprint.mjs)
import fs from 'node:fs';

const POLICIES = ['fail', 'degrade'];

export class Patch {
  policy = 'fail';

  constructor() {
    if (new.target === Patch) throw new TypeError('Patch is abstract: extend one of its kinds, such as SourcePatch');
  }

  // The fields a declaration must give, each a non-empty string.
  required() {
    return ['name', 'owner', 'why', ...(this.policy === 'degrade' ? ['warning'] : [])];
  }

  // Throws when the declaration is incomplete, so a patch missing a field fails its tests and
  // scripts/check-pi-patches.mjs rather than being applied half-declared.
  assertDeclared() {
    const missing = this.required().filter(key => typeof this[key] !== 'string' || !this[key]);
    const who = this.name ?? this.constructor.name;
    if (missing.length) throw new TypeError(`patch ${who} does not declare ${missing.join(', ')}`);
    if (!POLICIES.includes(this.policy))
      throw new TypeError(`patch ${who} has policy ${JSON.stringify(this.policy)}, not 'fail' or 'degrade'`);
    return this;
  }

  // Checks the patch against the Pi install at dist: { file, error }, error undefined when it matches.
  verify(_dist) {
    throw new TypeError(`${this.constructor.name} does not implement verify()`);
  }
}

// Pi's dist/ directory: the package's "import" entry (the only condition it exports) lives there.
export function piDistUrl() {
  return new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent')).href;
}

// The URL of a target ({ file, package? }) under Pi's dist/, or under another package's entry directory.
export function patchFileUrl(target, dist = piDistUrl()) {
  // shortcut: resolves the package from the host, which finds the one copy npm hoists for Pi; resolve it from Pi's
  // own files if a lockfile ever nests a second copy.
  if (target.package) dist = new URL('./', import.meta.resolve(target.package));
  return new URL(target.file, dist).href;
}

// A load-time rewrite: as Node loads the file, the exact text `preimage` becomes `replacement`, but only where the
// file holds it exactly once. Its fields, besides every patch's:
//   file         path under Pi's dist/, or a directory ending in '/': the one .js file under it that holds head
//   package      another package whose entry's directory `file` is under (default: Pi's dist/)
//   head         text that occurs exactly once in the file, where preimage starts (default: preimage itself)
//   preimage     the exact text replaced
//   replacement  what replaces it
// A subclass may give any of them as a getter instead of a field. `new SourcePatch(fields)` declares one inline,
// for tests.
export class SourcePatch extends Patch {
  constructor(fields = {}) {
    super();
    Object.assign(this, fields);
  }

  required() {
    return [...super.required(), 'file', 'preimage', 'replacement'];
  }

  // Why source does not hold the patch exactly once where it belongs, or undefined when it does.
  mismatch(source) {
    const head = this.head ?? this.preimage;
    const start = source.indexOf(head);
    if (start === -1) return this.head ? 'its first line is not in the file' : 'not in the file';
    let count = 1;
    for (let i = source.indexOf(head, start + 1); i !== -1; i = source.indexOf(head, i + 1)) count++;
    if (count > 1) return `${this.head ? 'its first line' : 'it'} occurs ${count} times`;
    if (source.startsWith(this.preimage, start)) return undefined;
    let same = head.length;
    while (source[start + same] === this.preimage[same]) same++;
    const line = this.preimage.slice(0, same).split('\n').length;
    const fileLine = source.slice(0, start + same).split('\n').length;
    const show = text => JSON.stringify(text.slice(0, 60));
    return `differs from line ${line} of the preimage (line ${fileLine} of the file): expected ${show(this.preimage.slice(same))}, found ${show(source.slice(start + same))}`;
  }

  // A directory target must have exactly one .js file holding the patch's head.
  verify(dist) {
    const target = patchFileUrl(this, dist);
    let files = [target];
    if (target.endsWith('/')) {
      const head = this.head ?? this.preimage;
      files = fs
        .readdirSync(new URL(target), { recursive: true })
        .filter(name => name.endsWith('.js'))
        .map(name => new URL(name, target).href)
        .filter(file => fs.readFileSync(new URL(file), 'utf8').includes(head));
      if (files.length !== 1)
        return { file: target, error: `${files.length} files hold its first line, not exactly one` };
    }
    const [file] = files;
    if (!fs.existsSync(new URL(file))) return { file, error: 'the file is missing' };
    return { file, error: this.mismatch(fs.readFileSync(new URL(file), 'utf8')) };
  }
}
