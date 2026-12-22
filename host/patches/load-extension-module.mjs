import { SourcePatch } from '../patcher/patch.mjs';

const HEAD = 'async function loadExtensionModule(extensionPath, cacheToken) {\n';

// The first statement of loadExtensionModule asks the host importer for a factory and returns it when one is given.
export default class LoadExtensionModule extends SourcePatch {
  name = 'loadExtensionModule';
  owner = 'host/isolate/extension-importer.mjs';
  why = "The shared host supplies each session's extension factories, so sessions do not share extension modules";
  file = 'core/extensions/loader.js';
  // The host's own importer (host/isolate/vm-loader.mjs) mirrors the jiti options Pi loads an extension with.
  dependsOn = { 'core/extensions/loader.js#loadExtensionModule': '1435938b5a01' };
  head = HEAD;
  preimage = HEAD;
  replacement =
    HEAD +
    '    const lightFactory = await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath, cacheToken); if (lightFactory) return lightFactory;\n';
}
