// Starts the transforms of a batch of extensions before their loads ask for them (#49). Pi loads extensions one after
// another, and a cold import() awaits each file's transform in turn, so a cold start waits out the sum of the
// transforms; the transform pool (transform-relay.mjs) can only overlap what it is asked for. This reads each
// extension's entry and follows its static imports (import/export ... from 'x', import 'x'), asking for every file
// whose transform is not cached, largest first (the relay's order). It reads no further than a file whose transform
// is cached, and skips what a load reaches some other way (import(), require(), computed paths): those are
// transformed when the load gets there, as before, so a miss costs nothing but the lost overlap.
import fs from 'node:fs';
import { formatOf, inHost, prefetch } from './transpile-cache.mjs';
import { entryOf, resolve } from './vm-loader.mjs';

// The walk reads and hashes megabytes on the host thread: it yields to the event loop this often (the stall watchdog
// and the sessions' own loads run in the gaps). Captured before the session ledger wraps the timers.
const { setImmediate } = globalThis;
const SLICE_MS = 15;
// A runaway graph (a symlink loop resolve() did not collapse) stops here.
const MAX_FILES = 5000;
// `import x from 'a'`, `import { y } from "b"`, `export * from 'c'`, `import 'd'`; not `import type ... from`.
const STATIC_IMPORT = /(?<![\w$.])(?:import|export)\s+(?!type\b)(?:[\w$*{},\s]+?\s+from\s+)?(['"])([^'"\n]+)\1/g;

const seen = new Set();

export const staticImports = source => [...source.matchAll(STATIC_IMPORT)].map(match => match[2]);

// -> a promise that settles once the walk is done; never rejects.
export function prefetchExtensions(paths) {
  return inHost(async () => {
    const queue = [];
    for (const extensionPath of paths) {
      try {
        const file = entryOf(extensionPath);
        if (!seen.has(file)) queue.push(file);
      } catch {} // Pi reports an extension it cannot resolve
    }
    let sliceStart = performance.now();
    for (let file = queue.shift(); file !== undefined && seen.size < MAX_FILES; file = queue.shift()) {
      if (seen.has(file)) continue;
      seen.add(file);
      try {
        if (formatOf(file).format !== 'esm') continue;
        // Not readSource(): its cache keeps every source for the host's life, and most of these are read only once.
        const source = fs.readFileSync(file, 'utf8');
        if (!prefetch(file, source)) continue;
        for (const spec of staticImports(source)) {
          try {
            const target = resolve(spec, file, 'import');
            if (target.kind === 'file') queue.push(target.file);
          } catch {} // the load reports an import it cannot resolve
        }
      } catch {} // a file that cannot be read is the load's to report
      if (performance.now() - sliceStart > SLICE_MS) {
        await new Promise(resolve => setImmediate(resolve));
        sliceStart = performance.now();
      }
    }
  });
}
