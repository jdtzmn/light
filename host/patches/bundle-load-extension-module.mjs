import { SourcePatch } from '../patcher/patch.mjs';

// Pi's bundle (dist/bundle), which the dedicated and worker hosts run, inlines loadExtensionModule minified into a
// chunk with a hashed name.
const HEAD = 'async function loadExtensionModule(extensionPath,cacheToken){';
const PREIMAGE = `${HEAD}if(isCurrentCacheToken(cacheToken)){let cachedFactory=extensionCache.get(extensionPath);if(cachedFactory)return cachedFactory}let createJitiImpl=await getCreateJiti(),resolutionOptions=usesEmbeddedModules?{virtualModules:await getVirtualModules(),tryNative:!1}:isTypeScriptSourceRuntime?{virtualModules:await getVirtualModules(),tsconfigPaths:!0}:{alias:getAliases()},factory=await createJitiImpl(import.meta.url,{moduleCache:!1,...resolutionOptions}).import(canonicalizePath(extensionPath),{default:!0});if(typeof factory=="function")return isCurrentCacheToken(cacheToken)&&extensionCache.set(extensionPath,factory),factory}`;

// The bundle's loadExtensionModule tells the host as each extension load starts.
export default class BundleLoadExtensionModule extends SourcePatch {
  name = 'bundleLoadExtensionModule';
  owner = 'host/isolate/extension-importer.mjs';
  why = 'A new session in the dedicated or worker host shows its extensions loading, for startup progress only';
  policy = 'degrade';
  warning =
    "Pi's bundled loadExtensionModule does not match the text Light patches, so new sessions show no extension progress; Pi changed and host/isolate/extension-importer.mjs needs updating";
  file = 'bundle/';
  head = HEAD;
  preimage = PREIMAGE;
  replacement =
    HEAD +
    'const lightFactory=await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath,cacheToken);if(lightFactory)return lightFactory;' +
    PREIMAGE.slice(HEAD.length);
}
