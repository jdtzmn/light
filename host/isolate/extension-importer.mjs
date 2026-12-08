// Load-time patch of Pi's extension loader so the host can supply per-session extension factories.
//
// Pi's `loadExtensionModule` (dist/core/extensions/loader.js) is not exported, so a `module.registerHooks`
// load hook rewrites that one file's source as Node loads it: the first statement of the function asks the
// host importer for a factory and returns it when one is given. Everything else (path resolution, trust
// gating, Pi's jiti import and its shared `extensionCache`) is untouched, which matches the upstream
// proposal `importExtension?: (resolvedPath, { cwd }) => Promise<ExtensionFactory | undefined>`.
//
// loader.js cannot import anything of ours, so the importer travels through a well-known global symbol. It also
// gets Pi's cacheToken and hears about clearExtensionCache() (a /reload), so a host can keep Pi's factory cache
// per session; Pi's own cache-clear when the load cwd changes stays silent, as a shared host's sessions differ
// in cwd. Both patches are declared in host/pi-patches.mjs with the 'fail' policy: a Pi upgrade that changes the
// text fails loudly instead of silently loading extensions unisolated.
//
// The dedicated and worker hosts run Pi's bundle instead, where the same function is inlined minified;
// installBundleImporter() patches that copy only to hear each extension load start, for startup progress.
//
// Import this module and call installExtensionImporter() BEFORE importing anything from pi-coding-agent;
// registerHooks only affects modules loaded after it runs.
import { installPatches, PATCHES } from '../pi-patches.mjs';

export const IMPORTER_SYMBOL = Symbol.for('light.extensionImporter');
export const CLEARED_SYMBOL = Symbol.for('light.extensionCacheCleared');
export const LOADING_SYMBOL = Symbol.for('light.extensionsLoading');

let hooked;

// importer(resolvedPath, cacheToken) -> Promise<factory | undefined>; cacheToken is Pi's { cwd, generation } for
// cached loads, undefined otherwise. cleared() runs on every clearExtensionCache(), in the caller's context.
// batch(paths, resolvePath) runs as Pi starts loading a list of extensions, before the first, in the caller's context;
// resolvePath(path) is Pi's resolution of one of them against its cwd.
export function installExtensionImporter(importer, { cleared, batch } = {}) {
  globalThis[IMPORTER_SYMBOL] = importer;
  globalThis[CLEARED_SYMBOL] = cleared;
  globalThis[LOADING_SYMBOL] = batch;
  if (hooked) return;
  hooked = true;
  installPatches([PATCHES.loadExtensionModule, PATCHES.clearExtensionCache, PATCHES.extensionsLoading]);
}

// Calls loading(resolvedPath) as Pi's bundle (dist/bundle, which the dedicated and worker hosts run) starts each
// extension load, and Pi loads it as usual. Returns patched(): whether the bundle's loader chunk has been patched,
// final once the bundle's index.js is imported (it imports that chunk). The patch has the 'degrade' policy: progress
// is never worth a start, so on drift Pi gets its chunk as shipped and the caller shows its warning.
export function installBundleImporter(loading) {
  globalThis[IMPORTER_SYMBOL] = resolvedPath => {
    try {
      loading(resolvedPath);
    } catch {}
  };
  const applied = installPatches([PATCHES.bundleLoadExtensionModule]);
  return () => applied.has(PATCHES.bundleLoadExtensionModule.name);
}
