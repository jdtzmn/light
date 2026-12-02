// One Pi session = AgentSessionRuntime + InteractiveMode on a FakeTerminal, built the way Pi's main.js
// builds it (dist/main.js:662-868), inside an AsyncLocalStorage context naming the session.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { als, exits, failures, setOnSessionExit } from './instrument.mjs';
import { sessionInfo } from './ledger.mjs';
import { FakeTerminal } from './terminal.mjs';

// Exports only an "import" condition, so require.resolve cannot find it.
const piEntry = new URL('../../host/node_modules/@earendil-works/pi-coding-agent/dist/index.js', import.meta.url).pathname;
const pi = await import(pathToFileURL(piEntry).href);
const { onThemeChange } = await import(pathToFileURL(path.join(path.dirname(piEntry), 'modes/interactive/theme/theme.js')).href);
const { builtInExtensions } = await import(pathToFileURL(path.join(path.dirname(piEntry), 'extensions/index.js')).href);
// Internal (not in Pi's public index): the loader's factory cache (core/extensions/loader.js:91-105,487-514).
export const { clearExtensionCache, loadExtensions } = await import(pathToFileURL(path.join(path.dirname(piEntry), 'core/extensions/loader.js')).href);
// copies: each session loads its own extension modules, so the cached factories of another session must not be reused.
// vm: Light loads extension paths per session (vm-loader.mjs) and hands Pi the factories (options.vm = the loader).
export const options = { copies: false, vm: undefined };
const { createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices, DefaultPackageManager, InteractiveMode, SessionManager, SettingsManager, initTheme } = pi;
export { builtInExtensions };
export const { loadExtensionFromFactory, createExtensionRuntime } = await import(pathToFileURL(path.join(path.dirname(piEntry), 'core/extensions/loader.js')).href);

// The enabled extension paths Pi's resource loader would load (resource-loader.js reload(): packageManager.resolve(),
// enabled entries), resolved with a package manager built the way its constructor builds one.
export const { createEventBus } = pi;
export async function enabledExtensionPaths(cwd, settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true })) {
  const builtinExtensions = builtInExtensions.filter(input => typeof input !== 'function' && input.builtin === true).map(input => input.name);
  const packageManager = new DefaultPackageManager({ cwd, agentDir, settingsManager, builtinExtensions, commandOutput: 'capture' });
  const resolved = await packageManager.resolve();
  return resolved.extensions.filter(r => r.enabled).map(r => r.path);
}

// Pi without its own file loading: noExtensions keeps only CLI paths (the harness files and builtin:<name> entries),
// the user's extension files arrive as named inline factories Light loaded for this session.
async function vmResourceOptions(id, cwd, settingsManager) {
  const paths = await enabledExtensionPaths(cwd, settingsManager);
  const factories = [], errors = [];
  for (const file of paths.filter(p => !p.startsWith('builtin:'))) {
    try { factories.push({ name: file, factory: await options.vm.loadFactory(id, file) }); }
    catch (error) { errors.push({ type: 'error', message: `Failed to load extension "${file}" (vm): ${String(error?.stack ?? error).slice(0, 600)}` }); }
  }
  return {
    errors,
    resourceLoaderOptions: {
      packageCommandOutput: 'capture', noExtensions: true,
      additionalExtensionPaths: [FIXTURE, PROBE, PROBE_TS, ...paths.filter(p => p.startsWith('builtin:'))],
      extensionFactories: [...builtInExtensions, ...factories],
    },
  };
}

export const FIXTURE = new URL('./fixture-provider.mjs', import.meta.url).pathname;
export const PROBE = new URL('./probe-extension.mjs', import.meta.url).pathname;
export const PROBE_TS = new URL('./probe-count.ts', import.meta.url).pathname;
const agentDir = process.env.PI_CODING_AGENT_DIR;

export const sessions = new Map();
setOnSessionExit((id, code) => {
  const session = sessions.get(id);
  if (session) { session.exited = code; session.closed = true; }
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let loadChain = Promise.resolve();
// In copies mode Pi's extension cache (loader.js:91-105) must not hand one session's factories to the next, nor keep
// the last session's factory (and its closure) alive after the load; the chain itself must not hold results either.
const loading = fn => {
  if (!options.copies) return fn();
  const run = loadChain.then(async () => {
    clearExtensionCache();
    try { return await fn(); } finally { clearExtensionCache(); }
  });
  loadChain = run.then(() => {}, () => {});
  return run;
};

export async function openSession(id, cwd) {
  const session = { id, cwd, term: new FakeTerminal(), closed: false };
  sessions.set(id, session);
  sessionInfo.set(id, { cwd });
  await als.run({ session: id, cwd }, async () => {
    const createRuntime = async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
      const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
      const vm = options.vm ? await vmResourceOptions(id, cwd, settingsManager) : undefined;
      // Serialized: two concurrent loads could take the same cache generation token and share factories.
      const services = await loading(() => createAgentSessionServices({
        cwd, agentDir, settingsManager,
        resourceLoaderOptions: vm?.resourceLoaderOptions ?? { packageCommandOutput: 'capture', additionalExtensionPaths: [FIXTURE, PROBE, PROBE_TS], extensionFactories: builtInExtensions },
      }));
      if (vm) services.diagnostics.push(...vm.errors);
      const model = services.modelRuntime.getModel('light-fixture', 'synthetic-v1');
      const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model });
      const loaded = services.resourceLoader.getExtensions();
      const diagnostics = [
        ...services.diagnostics,
        ...loaded.errors.map(({ path, error }) => ({ type: 'error', message: `Failed to load extension "${path}": ${error}` })),
      ];
      return { ...created, services, diagnostics };
    };
    const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: SessionManager.create(cwd) });
    initTheme(runtime.services.settingsManager.getTheme(), true);
    session.runtime = runtime;
    session.diagnostics = runtime.diagnostics.map(d => `${d.type}: ${d.message}`);
    session.extensions = runtime.services.resourceLoader.getExtensions().extensions.map(e => e.path);
    session.mode = new InteractiveMode(runtime, { terminal: session.term, startupDiagnostics: runtime.takeUnreportedDiagnostics() });
    session.running = session.mode.run().catch(error => { failures.push({ kind: 'run() rejected', session: id, message: String(error?.stack ?? error).slice(0, 600) }); });
  });
  await waitFor(session, text => text.includes('synthetic-v1') || text.includes('light-fixture'), 20000).catch(() => {});
  return session;
}

export function type(session, text) {
  als.run({ session: session.id, cwd: session.cwd }, () => session.term.input(text));
}
export async function submit(session, text) {
  type(session, text);
  await sleep(30);
  type(session, '\r');
}

export async function waitFor(session, predicate, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const text = await session.term.history();
    if (predicate(text)) return text;
    await sleep(50);
  }
  const tail = (session.runtime?.session.messages ?? []).slice(-5).map(m => ({
    role: m.role, customType: m.customType, stop: m.stopReason, error: m.errorMessage?.slice(0, 200),
    text: JSON.stringify(m.content ?? '').slice(0, 160),
  }));
  throw new Error(`${session.id}: timed out waiting; last messages: ${JSON.stringify(tail)}\nscreen:\n${(await session.term.screen()).slice(0, 1500)}`);
}
export const waitText = (session, needle, ms) => waitFor(session, text => text.includes(needle), ms);

export function release(marker) {
  fs.writeFileSync(path.join(process.env.PI_TEST_CONTROL, `release-${marker}`), '');
}

export function view(session) {
  const mode = session.mode;
  return {
    statuses: Object.fromEntries(mode.footerDataProvider?.getExtensionStatuses?.() ?? []),
    widgets: [...mode.extensionWidgetsAbove.keys(), ...mode.extensionWidgetsBelow.keys()],
    title: session.term.title,
  };
}

// The nap from host/controller.mjs: stop the TUI, drop widgets and every cached line of the chat view.
export function nap(session) {
  const mode = session.mode;
  mode.ui.stop({ preserveScreen: true });
  mode.clearExtensionWidgets();
  mode.chatContainer.clear();
  const forget = component => {
    if (!component || !('childLines' in component)) return;
    component.childLines = undefined;
    for (const child of component.children) forget(child);
  };
  forget(mode.renderer);
  forget(mode.fullscreenLayoutRoot);
  mode.renderer.resetRenderState();
  if ('lastDocument' in mode.renderer) mode.renderer.lastDocument = [];
  mode.ui.invalidate();
}

// Only the hooks Pi itself leaves behind (brief step 4): runtime rebind hooks and bindExtensions fields.
export function clearKnownHooks(runtime, agentSessions) {
  runtime.setRebindSession?.(undefined);
  runtime.setBeforeSessionInvalidate?.(undefined);
  for (const s of agentSessions) {
    for (const field of ['_extensionUIContext', '_extensionMode', '_extensionCommandContextActions', '_extensionAbortHandler', '_extensionShutdownHandler', '_extensionErrorListener']) s[field] = undefined;
    s._extensionsBound = false;
  }
}

// Pi core keeps ONE module-level theme-change callback (theme.js:526,584), set by every InteractiveMode.init
// (interactive-mode.js:893): the last-initialised mode wins and stays reachable after it closes. Re-point it at a
// survivor, the same callback interactive-mode.js:893 installs.
export function repointThemeCallback(survivor) {
  const { mode } = survivor;
  onThemeChange(() => { mode.ui.invalidate(); mode.updateEditorBorderColor(); mode.ui.requestRender(); });
}

export { exits, failures };
