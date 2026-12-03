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
// in cwd. The original texts are checked against PREIMAGE and CACHE_PREIMAGE first: a Pi upgrade that changes
// them fails loudly instead of silently loading extensions unisolated.
//
// Import this module and call installExtensionImporter() BEFORE importing anything from pi-coding-agent;
// registerHooks only affects modules loaded after it runs.
import { registerHooks } from 'node:module';

export const IMPORTER_SYMBOL = Symbol.for('light.extensionImporter');
export const CLEARED_SYMBOL = Symbol.for('light.extensionCacheCleared');

export const CACHE_PREIMAGE = `export function clearExtensionCache() {
    extensionCache.clear();
    extensionCacheCwd = undefined;
    extensionCacheGeneration++;
}
function useExtensionCacheCwd(cwd) {
    const resolvedCwd = resolvePath(cwd);
    if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
        clearExtensionCache();
    }
`;
const CACHE_PATCHED = `export function clearExtensionCache() {
    globalThis[Symbol.for("light.extensionCacheCleared")]?.();
    resetExtensionCache();
}
function resetExtensionCache() {
    extensionCache.clear();
    extensionCacheCwd = undefined;
    extensionCacheGeneration++;
}
function useExtensionCacheCwd(cwd) {
    const resolvedCwd = resolvePath(cwd);
    if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
        resetExtensionCache();
    }
`;

export const PREIMAGE = `async function loadExtensionModule(extensionPath, cacheToken) {
    if (isCurrentCacheToken(cacheToken)) {
        const cachedFactory = extensionCache.get(extensionPath);
        if (cachedFactory) {
            return cachedFactory;
        }
    }
    const createJitiImpl = await getCreateJiti();
    // Compiled binaries and the bundled Node distribution use embedded modules.
    // Source TypeScript reuses host modules and root tsconfig paths. Unbundled
    // Node builds use dist aliases and do not need the bundled virtual modules.
    const resolutionOptions = usesEmbeddedModules
        ? { virtualModules: await getVirtualModules(), tryNative: false }
        : isTypeScriptSourceRuntime
            ? { virtualModules: await getVirtualModules(), tsconfigPaths: true }
            : { alias: getAliases() };
    const jiti = createJitiImpl(import.meta.url, {
        moduleCache: false,
        ...resolutionOptions,
    });
    const module = await jiti.import(canonicalizePath(extensionPath), { default: true });
    const factory = module;
    if (typeof factory !== "function") {
        return undefined;
    }
    if (isCurrentCacheToken(cacheToken)) {
        extensionCache.set(extensionPath, factory);
    }
    return factory;
}
`;

const HEAD = 'async function loadExtensionModule(extensionPath, cacheToken) {\n';
const INSERT =
  '    const lightFactory = await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath, cacheToken); if (lightFactory) return lightFactory;\n';

// The loader lives next to the package's "import" entry (the only condition it exports).
export function loaderFileUrl() {
  return new URL('./core/extensions/loader.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href;
}

export function patchLoaderSource(source, file = loaderFileUrl()) {
  const start = source.indexOf(HEAD);
  if (start === -1 || source.indexOf(HEAD, start + 1) !== -1 || !source.startsWith(PREIMAGE, start)) {
    throw new Error(
      `${file}: loadExtensionModule does not match the text Light patches; Pi changed and host/isolate/extension-importer.mjs needs updating`,
    );
  }
  const cache = source.indexOf(CACHE_PREIMAGE);
  if (cache === -1 || source.indexOf(CACHE_PREIMAGE, cache + 1) !== -1) {
    throw new Error(
      `${file}: clearExtensionCache does not match the text Light patches; Pi changed and host/isolate/extension-importer.mjs needs updating`,
    );
  }
  const body = start + HEAD.length;
  const patched = source.slice(0, body) + INSERT + source.slice(body);
  return patched.replace(CACHE_PREIMAGE, CACHE_PATCHED);
}

let hooked;

// importer(resolvedPath, cacheToken) -> Promise<factory | undefined>; cacheToken is Pi's { cwd, generation } for
// cached loads, undefined otherwise. cleared() runs on every clearExtensionCache(), in the caller's context.
export function installExtensionImporter(importer, { loaderUrl = loaderFileUrl(), cleared } = {}) {
  globalThis[IMPORTER_SYMBOL] = importer;
  globalThis[CLEARED_SYMBOL] = cleared;
  if (hooked) return;
  hooked = loaderUrl;
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url === loaderUrl) result.source = patchLoaderSource(String(result.source), url);
      return result;
    },
  });
}
