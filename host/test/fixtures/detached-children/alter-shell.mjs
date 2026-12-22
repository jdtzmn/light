// Preload for detached-children.test.mjs: gives the host a shell.js whose tracking differs from the text Light
// patches, as a Pi upgrade might. Hooks registered later run first, so the host's hook sees this text.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/dist/utils/shell.js'))
      result.source = String(result.source).replace(
        'const trackedDetachedChildPids = new Set();',
        'let trackedDetachedChildPids = new Set();',
      );
    return result;
  },
});
