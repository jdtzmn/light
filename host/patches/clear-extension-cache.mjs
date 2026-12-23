import { SourcePatch } from '../patcher/patch.mjs';

// clearExtensionCache() (a /reload) tells the host; the cache-clear on a cwd change stays silent.
export default class ClearExtensionCache extends SourcePatch {
  name = 'clearExtensionCache';
  owner = 'host/isolate/extension-importer.mjs';
  why = "A /reload tells the host, so it can drop the session's cached extension factories";
  file = 'core/extensions/loader.js';
  head = 'export function clearExtensionCache() {\n';
  preimage = `export function clearExtensionCache() {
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
  replacement = `export function clearExtensionCache() {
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
}
