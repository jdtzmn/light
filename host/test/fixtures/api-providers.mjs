// Test extension: `/api-register NAME` registers the API provider `light-test-NAME` with pi-ai's
// registerApiProvider(), and `/api-list` records into $PI_TEST_CONTROL/apis.json the APIs this session sees, as
// { test: the light-test-* ones, builtins: the rest, sameBuiltin: whether anthropic-messages is still the provider
// the first /api-list saw }. Each load (startup, /reload) appends a line to $PI_TEST_CONTROL/loads.
import { getApiProvider, getApiProviders, registerApiProvider } from '@earendil-works/pi-ai';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const never = () => {
  throw new Error('the light-test API providers never stream');
};
let builtin;

export default function apiProviders(pi) {
  appendFileSync(join(process.env.PI_TEST_CONTROL, 'loads'), 'load\n');
  pi.registerCommand('api-register', {
    description: 'Register a test API provider',
    handler: async args =>
      registerApiProvider({ api: `light-test-${args.trim()}`, stream: never, streamSimple: never }),
  });
  pi.registerCommand('api-list', {
    description: 'Record the API providers this session sees',
    handler: async () => {
      const apis = getApiProviders()
        .map(provider => provider.api)
        .sort();
      builtin ??= getApiProvider('anthropic-messages');
      const record = {
        test: apis.filter(api => api.startsWith('light-test-')),
        builtins: apis.filter(api => !api.startsWith('light-test-')),
        sameBuiltin: getApiProvider('anthropic-messages') === builtin,
      };
      // Written aside and renamed, so a reader never sees half a file.
      const file = join(process.env.PI_TEST_CONTROL, 'apis.json');
      writeFileSync(`${file}.tmp`, JSON.stringify(record));
      renameSync(`${file}.tmp`, file);
    },
  });
}
