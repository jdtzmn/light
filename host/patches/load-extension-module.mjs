import { SourcePatch } from '../patcher/patch.mjs';

const HEAD = 'async function loadExtensionModule(extensionPath, cacheToken) {\n';
const PREIMAGE = `async function loadExtensionModule(extensionPath, cacheToken) {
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

// The first statement of loadExtensionModule asks the host importer for a factory and returns it when one is given.
export default class LoadExtensionModule extends SourcePatch {
  name = 'loadExtensionModule';
  owner = 'host/isolate/extension-importer.mjs';
  why = "The shared host supplies each session's extension factories, so sessions do not share extension modules";
  file = 'core/extensions/loader.js';
  head = HEAD;
  preimage = PREIMAGE;
  replacement =
    HEAD +
    '    const lightFactory = await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath, cacheToken); if (lightFactory) return lightFactory;\n' +
    PREIMAGE.slice(HEAD.length);
}
