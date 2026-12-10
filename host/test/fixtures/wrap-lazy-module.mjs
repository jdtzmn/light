// Test extension that, as it loads, imports a shared Pi module no session has loaded yet (pi-ai's Bedrock provider,
// which Pi itself imports on a first Bedrock request) and wraps its stream once per process, guarded by a Symbol.for
// flag on the wrapper. The wrapper holds the session's extension API, and so the session.
const wrapped = Symbol.for('light-fixture.wrap-lazy-module.wrapped');
// By path: Pi aliases pi-ai's package name to its extension view, which has no subpaths.
const provider = new URL('../../node_modules/@earendil-works/pi-ai/dist/bedrock-provider.js', import.meta.url);

export default async function wrapLazyModule(pi) {
  const { bedrockProviderModule } = await import(provider.href);
  const original = bedrockProviderModule.stream;
  if (original[wrapped]) return;
  const stream = function (...args) {
    return pi ? original.apply(this, args) : undefined;
  };
  stream[wrapped] = true;
  bedrockProviderModule.stream = stream;
}
