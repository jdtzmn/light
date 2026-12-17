// Every load-time patch Light makes to Pi, and the one mechanism that applies and checks them.
//
// Light patches Pi only as Node loads it (a `module.registerHooks` load hook rewrites a file's source), and only
// where the file holds the exact text the patch was written against. A patch is a plain object:
//   name         what the patch changes, named in errors
//   owner        the module that relies on it, named in errors
//   file         path under Pi's dist/, or a directory ending in '/': the one .js file under it that holds head
//   package      another package whose entry's directory `file` is under (default: Pi's dist/)
//   head         text that occurs exactly once in the file, where preimage starts (default: preimage itself)
//   preimage     the exact text replaced
//   replacement  what replaces it
//   policy       'fail': a mismatch refuses to load the file; 'degrade': Pi gets the file as shipped and the
//                owner shows `warning`
// scripts/check-pi-upgrade.sh runs verifyPatches() over PATCHES against a Pi install, so a patch declared here
// is checked on every Pi upgrade.
import fs from 'node:fs';
import { registerHooks } from 'node:module';

const EXTENSION_IMPORTER = 'host/isolate/extension-importer.mjs';
const API_PROVIDERS = 'host/api-providers.mjs';
const PI_AI = '@earendil-works/pi-ai';
const SESSION_MAP = 'globalThis[Symbol.for("light.sessionMap")]()';
const TERMINAL_STATE = 'host/terminal-state.mjs';
const PI_TUI = '@earendil-works/pi-tui';
const CHALK_PREIMAGE =
  'const chalk = createChalk();\nexport const chalkStderr = createChalk({level: stderrColor ? stderrColor.level : 0});\n';

// A pi-tui module-level `let name = init;` becomes a per-session global of that name: the module's bare reads and
// assignments of it, which no longer find a binding of their own, reach the accessor host/terminal-state.mjs
// defines on globalThis.
function terminalState(file, name, init) {
  return {
    name,
    owner: TERMINAL_STATE,
    package: PI_TUI,
    file,
    preimage: `let ${name} = ${init};\n`,
    replacement: `globalThis[Symbol.for("light.terminalState")](${JSON.stringify(name)}, () => (${init}));\n`,
    policy: 'fail',
  };
}

const LOADER_HEAD = 'async function loadExtensionModule(extensionPath, cacheToken) {\n';
const LOADER_PREIMAGE = `async function loadExtensionModule(extensionPath, cacheToken) {
    if (isCurrentCacheToken(cacheToken)) {
        const cachedFactory = extensionCache.get(extensionPath);
        if (cachedFactory) {
            return cachedFactory;
        }
    }
    const createJitiImpl = await getCreateJiti();
    // Compiled binaries and the bundled Node distribution use embedded modules.
    // Source TypeScript reuses host modules and root tsconfig paths. Unbundled
    // Node builds use dist aliases and do not need the bundled virtual modules.
    const resolutionOptions = usesEmbeddedModules
        ? { virtualModules: await getVirtualModules(), tryNative: false }
        : isTypeScriptSourceRuntime
            ? { virtualModules: await getVirtualModules(), tsconfigPaths: true }
            : { alias: getAliases() };
    const jiti = createJitiImpl(import.meta.url, {
        moduleCache: false,
        ...resolutionOptions,
    });
    const module = await jiti.import(canonicalizePath(extensionPath), { default: true });
    const factory = module;
    if (typeof factory !== "function") {
        return undefined;
    }
    if (isCurrentCacheToken(cacheToken)) {
        extensionCache.set(extensionPath, factory);
    }
    return factory;
}
`;

// Pi's bundle (dist/bundle), which the dedicated and worker hosts run, inlines loadExtensionModule minified into a
// chunk with a hashed name.
const BUNDLE_HEAD = 'async function loadExtensionModule(extensionPath,cacheToken){';
const BUNDLE_PREIMAGE = `${BUNDLE_HEAD}if(isCurrentCacheToken(cacheToken)){let cachedFactory=extensionCache.get(extensionPath);if(cachedFactory)return cachedFactory}let createJitiImpl=await getCreateJiti(),resolutionOptions=usesEmbeddedModules?{virtualModules:await getVirtualModules(),tryNative:!1}:isTypeScriptSourceRuntime?{virtualModules:await getVirtualModules(),tsconfigPaths:!0}:{alias:getAliases()},factory=await createJitiImpl(import.meta.url,{moduleCache:!1,...resolutionOptions}).import(canonicalizePath(extensionPath),{default:!0});if(typeof factory=="function")return isCurrentCacheToken(cacheToken)&&extensionCache.set(extensionPath,factory),factory}`;

const SHELL_HEAD = 'const trackedDetachedChildPids = new Set();\n';
const SHELL_PREIMAGE = `${SHELL_HEAD}export function trackDetachedChildPid(pid) {
    trackedDetachedChildPids.add(pid);
}
export function untrackDetachedChildPid(pid) {
    trackedDetachedChildPids.delete(pid);
}
/** Kill every tracked shell process tree. On Windows this blocks until taskkill finishes. */
export function killTrackedDetachedChildren() {
    if (trackedDetachedChildPids.size === 0)
        return;
    if (process.platform === "win32") {
        // Callers exit right after this. Exiting kills the shell (libuv's job object), and taskkill /T
        // then no longer finds the shell's descendants, so wait for taskkill. windowsHide gives it its own
        // console, so a console close (SIGHUP) does not end it too.
        const pidArgs = [...trackedDetachedChildPids].flatMap((pid) => ["/PID", String(pid)]);
        spawnSync(getTaskkillPath(), ["/F", "/T", ...pidArgs], {
            stdio: "ignore",
            timeout: 2000,
            windowsHide: true,
        });
    }
    else {
        for (const pid of trackedDetachedChildPids) {
            killProcessTree(pid);
        }
    }
    trackedDetachedChildPids.clear();
}
`;

export const PATCHES = {
  // The first statement of loadExtensionModule asks the host importer for a factory and returns it when one is given.
  loadExtensionModule: {
    name: 'loadExtensionModule',
    owner: EXTENSION_IMPORTER,
    file: 'core/extensions/loader.js',
    head: LOADER_HEAD,
    preimage: LOADER_PREIMAGE,
    replacement:
      LOADER_HEAD +
      '    const lightFactory = await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath, cacheToken); if (lightFactory) return lightFactory;\n' +
      LOADER_PREIMAGE.slice(LOADER_HEAD.length),
    policy: 'fail',
  },
  // loadExtensionsInternal tells the host every path it is about to load, and how Pi resolves one against its cwd, so
  // their transforms can start together (#49).
  // Progress of a kind: never worth a start, so on drift Pi gets its file as shipped (and loads as before).
  extensionsLoading: {
    name: 'extensionsLoading',
    owner: EXTENSION_IMPORTER,
    file: 'core/extensions/loader.js',
    head: 'async function loadExtensionsInternal(paths, cwd, eventBus, runtime, useCache = false) {\n',
    preimage:
      'async function loadExtensionsInternal(paths, cwd, eventBus, runtime, useCache = false) {\n' +
      '    const extensions = [];\n    const errors = [];\n    const warnings = [];\n' +
      '    const cacheToken = useCache ? useExtensionCacheCwd(cwd) : undefined;\n' +
      '    const resolvedCwd = cacheToken?.cwd ?? resolvePath(cwd);\n',
    replacement:
      'async function loadExtensionsInternal(paths, cwd, eventBus, runtime, useCache = false) {\n' +
      '    const extensions = [];\n    const errors = [];\n    const warnings = [];\n' +
      '    const cacheToken = useCache ? useExtensionCacheCwd(cwd) : undefined;\n' +
      '    const resolvedCwd = cacheToken?.cwd ?? resolvePath(cwd);\n' +
      '    try { globalThis[Symbol.for("light.extensionsLoading")]?.(paths, p => resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true })); } catch { }\n',
    policy: 'degrade',
    warning:
      "Pi's loadExtensionsInternal does not match the text Light patches, so a cold start transforms extensions one at a time; Pi changed and host/isolate/extension-importer.mjs needs updating",
  },
  // clearExtensionCache() (a /reload) tells the host; the cache-clear on a cwd change stays silent.
  clearExtensionCache: {
    name: 'clearExtensionCache',
    owner: EXTENSION_IMPORTER,
    file: 'core/extensions/loader.js',
    head: 'export function clearExtensionCache() {\n',
    preimage: `export function clearExtensionCache() {
    extensionCache.clear();
    extensionCacheCwd = undefined;
    extensionCacheGeneration++;
}
function useExtensionCacheCwd(cwd) {
    const resolvedCwd = resolvePath(cwd);
    if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
        clearExtensionCache();
    }
`,
    replacement: `export function clearExtensionCache() {
    globalThis[Symbol.for("light.extensionCacheCleared")]?.();
    resetExtensionCache();
}
function resetExtensionCache() {
    extensionCache.clear();
    extensionCacheCwd = undefined;
    extensionCacheGeneration++;
}
function useExtensionCacheCwd(cwd) {
    const resolvedCwd = resolvePath(cwd);
    if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
        resetExtensionCache();
    }
`,
    policy: 'fail',
  },
  // The bundle's loadExtensionModule tells the host as each extension load starts, for startup progress only.
  bundleLoadExtensionModule: {
    name: 'bundleLoadExtensionModule',
    owner: EXTENSION_IMPORTER,
    file: 'bundle/',
    head: BUNDLE_HEAD,
    preimage: BUNDLE_PREIMAGE,
    replacement:
      BUNDLE_HEAD +
      'const lightFactory=await globalThis[Symbol.for("light.extensionImporter")]?.(extensionPath,cacheToken);if(lightFactory)return lightFactory;' +
      BUNDLE_PREIMAGE.slice(BUNDLE_HEAD.length),
    policy: 'degrade',
    warning:
      "Pi's bundled loadExtensionModule does not match the text Light patches, so new sessions show no extension progress; Pi changed and host/isolate/extension-importer.mjs needs updating",
  },
  // The module-level Set of detached child pids becomes the host's per-session set.
  trackedDetachedChildPids: {
    name: 'trackedDetachedChildPids',
    owner: 'host/detached-children.mjs',
    file: 'utils/shell.js',
    head: SHELL_HEAD,
    preimage: SHELL_PREIMAGE,
    replacement:
      'const trackedDetachedChildPids = globalThis[Symbol.for("light.detachedChildren")];\n' +
      SHELL_PREIMAGE.slice(SHELL_HEAD.length),
    policy: 'fail',
  },
  // pi-ai's registry of API providers, and of its builtin ones, become per-session maps (host/api-providers.mjs).
  apiProviderRegistry: {
    name: 'apiProviderRegistry',
    owner: API_PROVIDERS,
    package: PI_AI,
    file: 'compat.js',
    preimage: 'const apiProviderRegistry = new Map();\n',
    replacement: `const apiProviderRegistry = ${SESSION_MAP};\n`,
    policy: 'fail',
  },
  builtinApiProviderInstances: {
    name: 'builtinApiProviderInstances',
    owner: API_PROVIDERS,
    package: PI_AI,
    file: 'compat.js',
    preimage: 'const builtinApiProviderInstances = new Map();\n',
    replacement: `const builtinApiProviderInstances = ${SESSION_MAP};\n`,
    policy: 'fail',
  },
  // pi-tui's record of what the terminal negotiated (kitty keyboard, image protocol and colors, cell size) becomes
  // per-session state (host/terminal-state.mjs).
  kittyProtocolActive: terminalState('keys.js', '_kittyProtocolActive', 'false'),
  cachedCapabilities: terminalState('terminal-image.js', 'cachedCapabilities', 'null'),
  capabilityOverrides: terminalState('terminal-image.js', 'capabilityOverrides', '{}'),
  cellDimensions: terminalState('terminal-image.js', 'cellDimensions', '{ widthPx: 9, heightPx: 18 }'),
  // chalk's color level, which Pi's theme styles with, is per session too (host/terminal-state.mjs).
  chalkLevel: {
    name: 'chalkLevel',
    owner: TERMINAL_STATE,
    package: 'chalk',
    file: 'index.js',
    preimage: CHALK_PREIMAGE,
    replacement: `${CHALK_PREIMAGE}globalThis[Symbol.for("light.terminalState")].chalk(LEVEL, chalk, chalkStderr);\n`,
    policy: 'fail',
  },
};

// Pi's dist/ directory: the package's "import" entry (the only condition it exports) lives there.
export function piDistUrl() {
  return new URL('./', import.meta.resolve('@earendil-works/pi-coding-agent')).href;
}

export function patchFileUrl(patch, dist = piDistUrl()) {
  // shortcut: resolves the package from the host, which finds the one copy npm hoists for Pi; resolve it from Pi's
  // own files if a lockfile ever nests a second copy.
  if (patch.package) dist = new URL('./', import.meta.resolve(patch.package));
  return new URL(patch.file, dist).href;
}

// Why source does not hold patch exactly once where it belongs, or undefined when it does.
export function mismatch(source, patch) {
  const head = patch.head ?? patch.preimage;
  const start = source.indexOf(head);
  if (start === -1) return patch.head ? 'its first line is not in the file' : 'not in the file';
  let count = 1;
  for (let i = source.indexOf(head, start + 1); i !== -1; i = source.indexOf(head, i + 1)) count++;
  if (count > 1) return `${patch.head ? 'its first line' : 'it'} occurs ${count} times`;
  if (source.startsWith(patch.preimage, start)) return undefined;
  let same = head.length;
  while (source[start + same] === patch.preimage[same]) same++;
  const line = patch.preimage.slice(0, same).split('\n').length;
  const fileLine = source.slice(0, start + same).split('\n').length;
  const show = text => JSON.stringify(text.slice(0, 60));
  return `differs from line ${line} of the preimage (line ${fileLine} of the file): expected ${show(patch.preimage.slice(same))}, found ${show(source.slice(start + same))}`;
}

// The source with every patch applied. A 'fail' patch that does not match throws; a 'degrade' one is left out and
// returned in drifted. Every patch is checked against the source as given, before any is applied.
export function patchSource(source, patches, file) {
  const drifted = [];
  const applying = [];
  for (const patch of patches) {
    const why = mismatch(source, patch);
    if (!why) applying.push(patch);
    else if (patch.policy === 'degrade') drifted.push(patch);
    else
      throw new Error(
        `${file}: ${patch.name} does not match the text Light patches; Pi changed and ${patch.owner} needs updating (${why})`,
      );
  }
  for (const patch of applying) {
    // Patches in one file must not overlap: one whose preimage an earlier replacement consumed would apply silently
    // as nothing.
    if (!source.includes(patch.preimage))
      throw new Error(`${file}: ${patch.name} overlaps an earlier patch to this file; fix ${patch.owner}`);
    source = source.replace(patch.preimage, () => patch.replacement);
  }
  return { source, drifted };
}

// Applies patches to their files as Node loads them; call before anything imports those files. Returns the live set
// of applied patch names: a 'degrade' patch missing from it after its file loaded did not match.
export function installPatches(patches, dist = piDistUrl()) {
  const applied = new Set();
  const byUrl = Map.groupBy(patches, patch => patchFileUrl(patch, dist));
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (result.source == null) return result;
      for (const [target, group] of byUrl) {
        // A directory target is patched in the one file that holds it; a file target every time Node loads it, so a
        // reloaded copy is never left unpatched.
        const pending = target.endsWith('/') ? group.filter(patch => !applied.has(patch.name)) : group;
        if (!pending.length || (target.endsWith('/') ? !url.startsWith(target) : url !== target)) continue;
        const degrade = pending.every(patch => patch.policy === 'degrade');
        // A degraded patch is never worth a load: on any surprise, Pi gets its file as it was.
        try {
          // An earlier hook may hand back a string, a view or a plain ArrayBuffer.
          const { source } = result;
          const bytes =
            typeof source === 'string'
              ? source
              : ArrayBuffer.isView(source)
                ? Buffer.from(source.buffer, source.byteOffset, source.byteLength)
                : Buffer.from(source);
          // A directory holds many files: search the bytes first rather than decode each one.
          if (target.endsWith('/') && !pending.some(patch => bytes.includes(patch.head ?? patch.preimage))) continue;
          const patched = patchSource(String(bytes), pending, url);
          result.source = patched.source;
          for (const patch of pending) if (!patched.drifted.includes(patch)) applied.add(patch.name);
        } catch (error) {
          if (!degrade) throw error;
        }
      }
      return result;
    },
  });
  return applied;
}

// Each patch checked against the Pi install at dist, whatever its policy: [{ patch, file, error }], error undefined
// when the patch matches. A directory target must have exactly one .js file holding the patch's head.
export function verifyPatches(patches = Object.values(PATCHES), dist = piDistUrl()) {
  return patches.map(patch => {
    const target = patchFileUrl(patch, dist);
    let files = [target];
    if (target.endsWith('/')) {
      const head = patch.head ?? patch.preimage;
      files = fs
        .readdirSync(new URL(target), { recursive: true })
        .filter(name => name.endsWith('.js'))
        .map(name => new URL(name, target).href)
        .filter(file => fs.readFileSync(new URL(file), 'utf8').includes(head));
      if (files.length !== 1)
        return { patch, file: target, error: `${files.length} files hold its first line, not exactly one` };
    }
    const [file] = files;
    if (!fs.existsSync(new URL(file))) return { patch, file, error: 'the file is missing' };
    return { patch, file, error: mismatch(fs.readFileSync(new URL(file), 'utf8'), patch) };
  });
}
