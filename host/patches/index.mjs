// Every patch Light makes to Pi and its dependencies, keyed by name. Each is declared in a file of its own in this
// directory; host/patcher/index.mjs installs and verifies them, and scripts/check-pi-patches.mjs checks every one
// listed here on each Pi upgrade.
import ApiProviderRegistry from './api-provider-registry.mjs';
import BuiltinApiProviderInstances from './builtin-api-provider-instances.mjs';
import BundleLoadExtensionModule from './bundle-load-extension-module.mjs';
import CachedCapabilities from './cached-capabilities.mjs';
import CapabilityOverrides from './capability-overrides.mjs';
import CellDimensions from './cell-dimensions.mjs';
import ChalkLevel from './chalk-level.mjs';
import ClearExtensionCache from './clear-extension-cache.mjs';
import ExtensionsLoading from './extensions-loading.mjs';
import KittyProtocolActive from './kitty-protocol-active.mjs';
import LoadExtensionModule from './load-extension-module.mjs';
import TrackedDetachedChildPids from './tracked-detached-child-pids.mjs';

export const PATCHES = Object.freeze({
  loadExtensionModule: new LoadExtensionModule(),
  extensionsLoading: new ExtensionsLoading(),
  clearExtensionCache: new ClearExtensionCache(),
  bundleLoadExtensionModule: new BundleLoadExtensionModule(),
  trackedDetachedChildPids: new TrackedDetachedChildPids(),
  apiProviderRegistry: new ApiProviderRegistry(),
  builtinApiProviderInstances: new BuiltinApiProviderInstances(),
  kittyProtocolActive: new KittyProtocolActive(),
  cachedCapabilities: new CachedCapabilities(),
  capabilityOverrides: new CapabilityOverrides(),
  cellDimensions: new CellDimensions(),
  chalkLevel: new ChalkLevel(),
});
