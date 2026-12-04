// Preloaded with --import: hands Pi's bundle on as plain ArrayBuffers, as another loader hook might.
import { registerHooks } from 'node:module';

registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (url.includes('/dist/bundle/') && result.source != null) {
      result.source = new TextEncoder().encode(String(result.source)).buffer;
    }
    return result;
  },
});
