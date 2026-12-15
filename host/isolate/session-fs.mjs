// Relative paths in an extension's fs calls, resolved against its session's cwd: vm-loader.mjs spreads these over
// the real fs and fs/promises it gives each session. A relative path is joined onto process.cwd(), the calling
// session's cwd in a host that shims it (session-shims.mjs), as stock Pi's resolves against the OS cwd. Joined,
// not path.resolve()d: the OS resolves `..` after symlinks, as it would against a real cwd. Errors, and what
// mkdir, mkdtemp and mkstemp return, keep the path as given.
import path from 'node:path';
import util from 'node:util';

// Functions taking paths, by argument position (`name`, `nameSync` and fs/promises' `name`). symlink's target
// stays as given: it is stored, not resolved.
export const PATH_ARGS = {
  access: [0],
  appendFile: [0],
  chmod: [0],
  chown: [0],
  copyFile: [0, 1],
  cp: [0, 1],
  createReadStream: [0],
  createWriteStream: [0],
  exists: [0],
  lchmod: [0],
  lchown: [0],
  link: [0, 1],
  lstat: [0],
  lutimes: [0],
  mkdir: [0],
  mkdtemp: [0],
  mkdtempDisposable: [0],
  mkstemp: [0],
  open: [0],
  openAsBlob: [0],
  opendir: [0],
  readdir: [0],
  readFile: [0],
  readlink: [0],
  realpath: [0],
  rename: [0, 1],
  rm: [0],
  rmdir: [0],
  stat: [0],
  statfs: [0],
  symlink: [1],
  truncate: [0],
  unlink: [0],
  unwatchFile: [0],
  utimes: [0],
  watch: [0],
  watchFile: [0],
  writeFile: [0],
};
// Classes taking a path; Utf8Stream takes it as its dest option.
export const PATH_CLASSES = ['ReadStream', 'WriteStream', 'FileReadStream', 'FileWriteStream', 'Utf8Stream'];
// Stock returns the given (relative) path from these.
const ECHOES = new Set(['mkdir', 'mkdtemp', 'mkdtempDisposable', 'mkstemp']);
// Their listener's identity is how unwatchFile and removeListener find it.
const LISTENERS = new Set(['watch', 'watchFile', 'unwatchFile']);
const SKIP = new Set(['length', 'name', 'prototype', 'arguments', 'caller']);

const base = () => process.cwd().replace(/\/?$/, '/');
// fds, FileHandles, URLs, absolute and empty paths pass through.
function inCwd(file, dir = base()) {
  if (typeof file === 'string') return file !== '' && !path.isAbsolute(file) ? dir + file : file;
  if (!util.types.isUint8Array(file) || file.length === 0 || file[0] === 0x2f) return file;
  return Buffer.concat([Buffer.from(dir), file]);
}

// Puts the given paths back where the call answers with the joined ones. mkdtemp's and mkstemp's errors name the
// template, the prefix and XXXXXX.
function restore(value, given, dir, echoes) {
  if (value instanceof Error) {
    for (const [joined, original] of given) {
      for (const suffix of ['', 'XXXXXX']) {
        if (value.path === joined + suffix) value.path = original + suffix;
        if (value.dest === joined + suffix) value.dest = original + suffix;
        for (const key of ['message', 'stack'])
          if (typeof value[key] === 'string')
            value[key] = value[key].replaceAll(`'${joined}${suffix}'`, `'${original}${suffix}'`);
      }
    }
  } else if (echoes) {
    const relative = file => (typeof file === 'string' && file.startsWith(dir) ? file.slice(dir.length) : file);
    if (typeof value === 'string') return relative(value);
    // mkstemp's { path, fd } (fs/promises': { path, handle }) and mkdtempDisposable's { path, remove }.
    if (value !== null && typeof value === 'object' && typeof value.path === 'string')
      value.path = relative(value.path);
  }
  return value;
}

function named(wrapped, fn) {
  Object.defineProperty(wrapped, 'name', { value: fn.name, configurable: true });
  Object.defineProperty(wrapped, 'length', { value: fn.length, configurable: true });
  return wrapped;
}

function withPaths(fn, name, at, seen) {
  if (seen.has(fn)) return seen.get(fn);
  const wrapped = function (...args) {
    const dir = base();
    const given = [];
    for (const i of at) {
      if (i >= args.length) continue;
      const joined = inCwd(args[i], dir);
      if (joined !== args[i] && typeof joined === 'string') given.push([joined, args[i]]);
      args[i] = joined;
    }
    if (!given.length) return fn.apply(this, args);
    const back = value => restore(value, given, dir, ECHOES.has(name));
    const last = args.length - 1;
    if (typeof args[last] === 'function' && !LISTENERS.has(name)) {
      const callback = args[last];
      args[last] = (error, ...rest) => callback(back(error), ...rest.map(back));
    }
    let result;
    try {
      result = fn.apply(this, args);
    } catch (error) {
      throw back(error);
    }
    return util.types.isPromise(result)
      ? result.then(back, error => {
          throw back(error);
        })
      : back(result);
  };
  seen.set(fn, wrapped);
  for (const key of Reflect.ownKeys(fn)) {
    if (SKIP.has(key)) continue;
    const d = Reflect.getOwnPropertyDescriptor(fn, key);
    // realpath.native, and exists' promisified form.
    if (typeof d.value === 'function' && (key === 'native' || key === util.promisify.custom))
      d.value = withPaths(d.value, name, at, seen);
    Object.defineProperty(wrapped, key, d);
  }
  return named(wrapped, fn);
}

// A Proxy, so instanceof, statics and subclassing still see the real class.
function withPathClass(Class, name, seen) {
  if (seen.has(Class)) return seen.get(Class);
  const paths = args => {
    if (!args.length) return args;
    const [first, ...rest] = args;
    if (name !== 'Utf8Stream') return [inCwd(first), ...rest];
    return [first && typeof first === 'object' ? { ...first, dest: inCwd(first.dest) } : first, ...rest];
  };
  const proxy = new Proxy(Class, {
    construct: (target, args, newTarget) => Reflect.construct(target, paths(args), newTarget),
    apply: (target, self, args) => Reflect.apply(target, self, paths(args)),
  });
  seen.set(Class, proxy);
  return proxy;
}

// glob's patterns are relative to its cwd option, which Node defaults to '.' and walks with relative paths.
const withGlobCwd = fn =>
  named(function (pattern, ...rest) {
    if (typeof rest[0] !== 'object' || rest[0] === null) rest.unshift({});
    rest[0] = { ...rest[0], cwd: rest[0].cwd == null ? process.cwd() : inCwd(rest[0].cwd) };
    return fn.call(this, pattern, ...rest);
  }, fn);

// The path-taking members of fs or fs/promises, wrapped.
export function withCwd(mod) {
  const seen = new Map();
  const out = {};
  for (const [name, at] of Object.entries(PATH_ARGS))
    for (const key of [name, `${name}Sync`])
      if (typeof mod[key] === 'function') out[key] = withPaths(mod[key], name, at, seen);
  for (const key of ['glob', 'globSync']) if (typeof mod[key] === 'function') out[key] = withGlobCwd(mod[key]);
  for (const key of PATH_CLASSES) if (typeof mod[key] === 'function') out[key] = withPathClass(mod[key], key, seen);
  return out;
}
