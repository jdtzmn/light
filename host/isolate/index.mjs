// Per-session extension isolation for a host that runs many Pi sessions in one process: extension code is
// compiled once and shared, extension state (module registry, Node built-in process state, resources) is
// private to the session that loaded it. See docs/benchmarks/shared-isolate-vm-loader-2026-12-02.md.
//
// Call installExtensionIsolation() before importing Pi (dist/main.js or dist/index.js): it patches Pi's loader as
// Node loads it. Pi keeps resolving paths, gating trust and handling /reload; while sessionOf() names a session,
// each extension path is evaluated into that session's registry instead of Pi's shared jiti cache. Outside a
// session Pi loads extensions itself, unchanged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { setSessionOf } from './context.mjs';
import { PATCHES, patchFileUrl } from '../patcher/index.mjs';
import { installExtensionImporter } from './extension-importer.mjs';
import * as ledger from './ledger.mjs';
import { prefetchExtensions } from './prefetch.mjs';
import * as sessionGlobals from './session-globals.mjs';
import * as sessionLayers from './session-layers.mjs';
import * as vmLoader from './vm-loader.mjs';

// vm.SyntheticModule (import() from CommonJS extensions) and import.meta.resolve(spec, parent) (resolving from an
// extension's own directory) are behind these flags in Node 24; without them loads would fail midway.
export const REQUIRED_NODE_FLAGS = ['--experimental-vm-modules', '--experimental-import-meta-resolve'];
function checkNodeFlags() {
  const parentHonoured =
    import.meta.resolve('./x.mjs', 'file:///light-flag-probe/') === 'file:///light-flag-probe/x.mjs';
  if (typeof vm.SyntheticModule !== 'function' || !parentHonoured) {
    throw new Error(`extension isolation needs node ${REQUIRED_NODE_FLAGS.join(' ')} (execArgv or NODE_OPTIONS)`);
  }
}

// Labels ledger entries by npm package; extension sources themselves are 'extension'.
function info(file) {
  const at = file.lastIndexOf('/node_modules/');
  if (at === -1) return { pkg: 'extension' };
  const [scope, name] = file.slice(at + '/node_modules/'.length).split('/');
  return { pkg: scope.startsWith('@') ? `${scope}/${name}` : scope };
}

let installed;

// sessionOf() -> session id of the running code, or undefined for host code. sessionKeyOf() -> an object standing
// for the running session for as long as it lasts (its store), or undefined; closeSession() takes it back. `shared`
// lists extra absolute directories whose modules every session shares (Pi's own @earendil-works packages always
// are). loading(file), if given, hears of each extension a session loads, before it loads.
export async function installExtensionIsolation({ sessionOf, sessionKeyOf, shared = [], loading } = {}) {
  if (installed) throw new Error('installExtensionIsolation() was already called');
  if (typeof sessionOf !== 'function') throw new TypeError('installExtensionIsolation needs sessionOf()');
  if (typeof sessionKeyOf !== 'function') throw new TypeError('installExtensionIsolation needs sessionKeyOf()');
  checkNodeFlags();
  installed = true;
  setSessionOf(sessionOf);
  ledger.install();
  sessionGlobals.install();

  const loaderUrl = patchFileUrl(PATCHES.loadExtensionModule);
  const piPackagesUrl = new URL('../../../../', loaderUrl); // .../@earendil-works/
  sessionLayers.install(
    [piPackagesUrl.href, ...shared.map(dir => pathToFileURL(path.join(dir, path.sep)).href)],
    sessionKeyOf,
  );
  // Pi's jiti comes from Pi's own loader, so the hook must be in place before loader.js is first imported.
  installExtensionImporter(() => undefined);
  const { loadExtensions } = await import(loaderUrl);
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-alias-'));
  let jiti;
  try {
    jiti = await vmLoader.capturePiJiti(loadExtensions, probeDir);
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
  const piPackages = fileURLToPath(piPackagesUrl);
  vmLoader.configure({ jiti, shared: [piPackages, ...shared], info });

  installExtensionImporter(
    (resolvedPath, cacheToken) => {
      const sid = sessionOf();
      if (!sid) return undefined;
      // Progress is never worth a load.
      try {
        loading?.(resolvedPath);
      } catch {}
      return vmLoader.loadFactory(sid, resolvedPath, cacheToken);
    },
    {
      // A session's /reload clears Pi's extension cache: only that session's cached factories go.
      cleared: () => {
        const sid = sessionOf();
        if (sid) vmLoader.clearFactories(sid);
      },
      // The extensions a session is about to load: a new load epoch (vm-loader.mjs begin(): what changed on disk since
      // the last batch is read afresh), then their cold transforms start together (#49).
      // -> the walk's promise (Pi ignores it; the tests await it).
      batch: (paths, resolvePath) => {
        const sid = sessionOf();
        if (!sid) return undefined;
        vmLoader.begin(sid);
        return prefetchExtensions(paths, resolvePath).catch(() => {});
      },
    },
  );

  return {
    // The extension a stack ([{file, line}], innermost first) is running, named by its npm package or entry
    // file ({extension, at}); just {at} in a dependency several extensions share; undefined for other code.
    blame(frames) {
      const found = vmLoader.blame(frames);
      if (!found) return undefined;
      const home = os.homedir();
      const tilde = file => (file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file);
      const pkg = found.extension && info(found.extension).pkg;
      return {
        ...(found.extension && { extension: pkg === 'extension' ? tilde(found.extension) : pkg }),
        ...(found.at && { at: tilde(found.at) }),
      };
    },
    // Whether file is session sid's extension code, one instance per session, rather than code Node loaded once for
    // the shard.
    loaded: (file, sid) => vmLoader.loaded(file, sid),
    // A cut-off is about to drop the running task, and with it the finally blocks that restore this module state.
    cutting() {
      ledger.forgetForced();
      vmLoader.forgetEvaluating();
    },
    // Ends what the session's extensions left running, then forgets their modules and its layers. `key` is what
    // sessionKeyOf() gave while it ran.
    closeSession(sid, key) {
      const resources = ledger.drain(sid);
      const globals = sessionGlobals.closeSession(sid);
      const registry = vmLoader.close(sid);
      sessionLayers.closeSession(key);
      return {
        resources,
        exitListeners: globals.exitListeners,
        errors: [...resources.errors, ...globals.errors],
        modules: registry?.modules ?? 0,
      };
    },
  };
}
