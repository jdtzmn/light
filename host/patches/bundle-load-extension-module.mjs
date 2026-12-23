import { SourcePatch } from '../patcher/patch.mjs';

// Pi's bundle (dist/bundle), which the dedicated and worker hosts run, inlines loadExtensionModule minified into a
// chunk with a hashed name.
const HEAD = 'async function loadExtensionModule(extensionPath,cacheToken){';

// The bundle's loadExtensionModule tells the host as each extension load starts.
export default class BundleLoadExtensionModule extends SourcePatch {
  name = 'bundleLoadExtensionModule';
  owner = 'host/isolate/extension-importer.mjs';
  why = 'A new session in the dedicated or worker host shows its extensions loading, for startup progress only';
  policy = 'degrade';
  warning =
    "Pi's bundled loadExtensionModule does not match the text Light patches, so new sessions show no extension progress; Pi changed and host/isolate/extension-importer.mjs needs updating";
  file = 'bundle/';
  // The bundle is built from the same source; its minified text has no lines to fingerprint.
  dependsOn = { 'core/extensions/loader.js#loadExtensionModule': '1435938b5a01' };
  head = HEAD;
  preimage = HEAD;
  replacement =
    HEAD +
    'const lightFactory=await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath,cacheToken);if(lightFactory)return lightFactory;';
}
