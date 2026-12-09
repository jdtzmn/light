// Test extension: `/api-register NAME` registers the API provider `light-test-NAME` with pi-ai's
// registerApiProvider(), and `/api-list` records the light-test-* providers this session sees into
// $PI_TEST_CONTROL/apis.json. Each load (startup, /reload) appends a line to $PI_TEST_CONTROL/loads.
import { getApiProviders, registerApiProvider } from '@earendil-works/pi-ai';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const never = () => {
  throw new Error('the light-test API providers never stream');
};

export default function apiProviders(pi) {
  appendFileSync(join(process.env.PI_TEST_CONTROL, 'loads'), 'load\n');
  pi.registerCommand('api-register', {
    description: 'Register a test API provider',
    handler: async args =>
      registerApiProvider({ api: `light-test-${args.trim()}`, stream: never, streamSimple: never }),
  });
  pi.registerCommand('api-list', {
    description: 'Record the test API providers this session sees',
    handler: async () => {
      const apis = getApiProviders()
        .map(provider => provider.api)
        .filter(api => api.startsWith('light-test-'));
      writeFileSync(join(process.env.PI_TEST_CONTROL, 'apis.json'), JSON.stringify(apis.sort()));
    },
  });
}
