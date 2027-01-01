// Every patch Light makes to Pi and its dependencies, keyed by name: rewrites of their source as Node loads it, then
// wraps of Pi's methods once it is loaded, then the parts of Pi's functions Light copies. Each is declared in a file of
// its own in this directory; host/patcher/index.mjs installs and verifies them, and scripts/check-pi-patches.mjs checks every one
// listed here on each Pi upgrade.
import ApiProviderRegistry from './api-provider-registry.mjs';
import AttachController from './attach-controller.mjs';
import BuiltinApiProviderInstances from './builtin-api-provider-instances.mjs';
import BundleLoadExtensionModule from './bundle-load-extension-module.mjs';
import CachedCapabilities from './cached-capabilities.mjs';
import CapabilityOverrides from './capability-overrides.mjs';
import CellDimensions from './cell-dimensions.mjs';
import ChalkLevel from './chalk-level.mjs';
import ClaimOnInit from './claim-on-init.mjs';
import ClaimOnRebind from './claim-on-rebind.mjs';
import ClaimOnSwitch from './claim-on-switch.mjs';
import ClearExtensionCache from './clear-extension-cache.mjs';
import CountAgentEvents from './count-agent-events.mjs';
import CountSubmits from './count-submits.mjs';
import CrashReason from './crash-reason.mjs';
import ExtensionEventCount from './extension-event-count.mjs';
import ExtensionsLoading from './extensions-loading.mjs';
import FinishDispose from './finish-dispose.mjs';
import HoldPersist from './hold-persist.mjs';
import KeepLaunchNotices from './keep-launch-notices.mjs';
import KittyProtocolActive from './kitty-protocol-active.mjs';
import LoadExtensionModule from './load-extension-module.mjs';
import MarkToolCalls from './mark-tool-calls.mjs';
import MountWatchesRenderer from './mount-watches-renderer.mjs';
import NoPersistAfterEnd from './no-persist-after-end.mjs';
import NoSuspend from './no-suspend.mjs';
import NoticesWhileNapped from './notices-while-napped.mjs';
import ProgramResume from './program-resume.mjs';
import RebuildChat from './rebuild-chat.mjs';
import RelaunchOnModelChange from './relaunch-on-model-change.mjs';
import RelaunchOnRebind from './relaunch-on-rebind.mjs';
import ReleaseDispose from './release-dispose.mjs';
import ReloadWarning from './reload-warning.mjs';
import RenderWakesNap from './render-wakes-nap.mjs';
import StartMarksDrawing from './start-marks-drawing.mjs';
import StartTerminal from './start-terminal.mjs';
import TerminalLostReason from './terminal-lost-reason.mjs';
import ThemeRedrawsEverySession from './theme-redraws-every-session.mjs';
import TrackedDetachedChildPids from './tracked-detached-child-pids.mjs';
import UnchangedStatusStaysNapped from './unchanged-status-stays-napped.mjs';
import WatchQuit from './watch-quit.mjs';
import WidgetsWhileNapped from './widgets-while-napped.mjs';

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
  terminalLostReason: new TerminalLostReason(),
  crashReason: new CrashReason(),
  reloadWarning: new ReloadWarning(),
  noSuspend: new NoSuspend(),
  extensionEventCount: new ExtensionEventCount(),
  holdPersist: new HoldPersist(),
  claimOnInit: new ClaimOnInit(),
  claimOnSwitch: new ClaimOnSwitch(),
  claimOnRebind: new ClaimOnRebind(),
  attachController: new AttachController(),
  relaunchOnRebind: new RelaunchOnRebind(),
  relaunchOnModelChange: new RelaunchOnModelChange(),
  noPersistAfterEnd: new NoPersistAfterEnd(),
  themeRedrawsEverySession: new ThemeRedrawsEverySession(),
  mountWatchesRenderer: new MountWatchesRenderer(),
  startMarksDrawing: new StartMarksDrawing(),
  renderWakesNap: new RenderWakesNap(),
  noticesWhileNapped: new NoticesWhileNapped(),
  unchangedStatusStaysNapped: new UnchangedStatusStaysNapped(),
  widgetsWhileNapped: new WidgetsWhileNapped(),
  keepLaunchNotices: new KeepLaunchNotices(),
  countAgentEvents: new CountAgentEvents(),
  countSubmits: new CountSubmits(),
  markToolCalls: new MarkToolCalls(),
  watchQuit: new WatchQuit(),
  releaseDispose: new ReleaseDispose(),
  rebuildChat: new RebuildChat(),
  startTerminal: new StartTerminal(),
  finishDispose: new FinishDispose(),
  programResume: new ProgramResume(),
});
