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

// Pi's bundle (dist/bundle), which the dedicated and worker hosts run, inlines the same function minified into a
// chunk with a hashed name. Those hosts only watch the loads, for startup progress, so a Pi upgrade that changes this
// text costs the progress but never the start: installBundleImporter() says whether it found the text.
export const BUNDLE_PREIMAGE =
  'async function loadExtensionModule(extensionPath,cacheToken){if(isCurrentCacheToken(cacheToken)){let cachedFactory=extensionCache.get(extensionPath);if(cachedFactory)return cachedFactory}let createJitiImpl=await getCreateJiti(),resolutionOptions=usesEmbeddedModules?{virtualModules:await getVirtualModules(),tryNative:!1}:isTypeScriptSourceRuntime?{virtualModules:await getVirtualModules(),tsconfigPaths:!0}:{alias:getAliases()},factory=await createJitiImpl(import.meta.url,{moduleCache:!1,...resolutionOptions}).import(canonicalizePath(extensionPath),{default:!0});if(typeof factory=="function")return isCurrentCacheToken(cacheToken)&&extensionCache.set(extensionPath,factory),factory}';
const BUNDLE_HEAD = 'async function loadExtensionModule(extensionPath,cacheToken){';
const BUNDLE_INSERT =
  'const lightFactory=await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath,cacheToken);if(lightFactory)return lightFactory;';
export const BUNDLE_DRIFT =
  "Pi's bundled loadExtensionModule does not match the text Light patches, so new sessions show no extension progress; Pi changed and host/isolate/extension-importer.mjs needs updating";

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

// The patched bundle source, or undefined unless it holds BUNDLE_PREIMAGE and no other loadExtensionModule.
export function patchBundleSource(source) {
  const start = source.indexOf(BUNDLE_PREIMAGE);
  if (start === -1 || source.indexOf(BUNDLE_HEAD) !== start || source.indexOf(BUNDLE_HEAD, start + 1) !== -1)
    return undefined;
  const body = start + BUNDLE_HEAD.length;
  return source.slice(0, body) + BUNDLE_INSERT + source.slice(body);
}

// Calls loading(resolvedPath) as Pi's bundle under bundleUrl starts each extension load, and Pi loads it as usual.
// Returns patched(): whether a chunk has been patched, final once the bundle's index.js is imported (it imports the
// loader's chunk).
export function installBundleImporter(loading, bundleUrl) {
  globalThis[IMPORTER_SYMBOL] = resolvedPath => {
    try {
      loading(resolvedPath);
    } catch {}
  };
  let patched = false;
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (patched || !url.startsWith(bundleUrl) || result.source == null) return result;
      // Progress is never worth a start: on any surprise, Pi gets its chunk as it was and patched() stays false.
      try {
        const { source } = result;
        // Search the bytes first: decoding every chunk would cost megabytes of strings. An earlier hook may
        // hand back a string, a view or a plain ArrayBuffer.
        const bytes =
          typeof source === 'string'
            ? source
            : ArrayBuffer.isView(source)
              ? Buffer.from(source.buffer, source.byteOffset, source.byteLength)
              : Buffer.from(source);
        if (!bytes.includes(BUNDLE_HEAD)) return result;
        const text = patchBundleSource(String(bytes));
        if (text) [result.source, patched] = [text, true];
      } catch {}
      return result;
    },
  });
  return () => patched;
}
