// #170, dedicated and worker hosts: these run one session's Pi as stock Pi runs, so what Node itself loads for its
// extensions (native ESM such as a type:module package, and CommonJS) stays in Node's module caches until the
// process or thread exits, and a /reload after an update runs the extension against the old copy. A new session
// starts in a new process or thread, which loads what is on disk. This notes each file Node loads outside Pi and
// Light, and after a /reload tells the session which have changed since, and that a new session has the update.
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function stampOf(file) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return 'missing';
  }
}

const loaded = new Map(); // file -> its stamp when Node loaded it

// Notes the files Node loads from now on, except those under `ignore` (directories: Pi's and Light's own).
export function watchNativeLoads(ignore) {
  const roots = ignore.map(dir => dir.replace(/\/?$/, path.sep));
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url.startsWith('file:')) {
        const file = fileURLToPath(url);
        if (!loaded.has(file) && !roots.some(root => file.startsWith(root))) loaded.set(file, stampOf(file));
      }
      return result;
    },
  });
}

// The files changed on disk since Node loaded them: the session runs the copy it loaded until it ends.
export function changedNativeLoads() {
  return [...loaded].filter(([file, stamp]) => stampOf(file) !== stamp).map(([file]) => file);
}

const packageOf = file => /.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(file)?.[1] ?? file;
export function staleNotice(files) {
  const names = [...new Set(files.map(packageOf))];
  const shown = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
  return (
    `Updated on disk, but this session still runs the copy it loaded: ${shown}. ` +
    'Node keeps natively loaded modules until the session ends; start a new session to use the update.'
  );
}

// After each /reload, a warning in the session naming what it still runs the old copy of.
export function warnOnReload(InteractiveMode) {
  const handleReload = InteractiveMode.prototype.handleReloadCommand;
  if (typeof handleReload !== 'function') return false;
  InteractiveMode.prototype.handleReloadCommand = async function (...args) {
    const result = await handleReload.apply(this, args);
    const changed = changedNativeLoads();
    if (changed.length) this.showWarning(staleNotice(changed));
    return result;
  };
  return true;
}
