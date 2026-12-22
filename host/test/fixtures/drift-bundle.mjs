// Preloaded with --import: changes Pi's bundled loadExtensionModule the way a Pi upgrade might.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.includes('/dist/bundle/')) return result;
    const source = String(result.source);
    if (source.includes('async function loadExtensionModule(')) {
      result.source = source.replace(
        'async function loadExtensionModule(extensionPath,cacheToken){',
        'async function loadExtensionModule(extensionPath,cacheToken,options){',
      );
    }
    return result;
  },
});
