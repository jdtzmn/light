// Preload for shared-terminal-state.test.mjs: gives the host a pi-tui keys.js whose kitty keyboard state differs from
// the text Light patches, as a pi-tui upgrade might. Hooks registered later run first, so the host's hook sees this.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url.endsWith('/pi-tui/dist/keys.js'))
      result.source = String(result.source).replace(
        'let _kittyProtocolActive = false;',
        'let _kittyProtocolActive = Boolean(0);',
      );
    return result;
  },
});
