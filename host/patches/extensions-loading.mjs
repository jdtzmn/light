import { SourcePatch } from '../patcher/patch.mjs';

const HEAD = 'async function loadExtensionsInternal(paths, cwd, eventBus, runtime, useCache = false) {\n';
const PREIMAGE =
  HEAD +
  '    const extensions = [];\n    const errors = [];\n    const warnings = [];\n' +
  '    const cacheToken = useCache ? useExtensionCacheCwd(cwd) : undefined;\n' +
  '    const resolvedCwd = cacheToken?.cwd ?? resolvePath(cwd);\n';

// loadExtensionsInternal tells the host every path it is about to load, and how Pi resolves one against its cwd.
export default class ExtensionsLoading extends SourcePatch {
  name = 'extensionsLoading';
  owner = 'host/isolate/extension-importer.mjs';
  why = "A session's extension transforms start together rather than one at a time (#49)";
  // Progress of a kind: never worth a start, so on drift Pi gets its file as shipped (and loads as before).
  policy = 'degrade';
  warning =
    "Pi's loadExtensionsInternal does not match the text Light patches, so a cold start transforms extensions one at a time; Pi changed and host/isolate/extension-importer.mjs needs updating";
  file = 'core/extensions/loader.js';
  // The host resolves each path the way Pi will, so Pi's resolution and the loader calling it are reviewed when
  // they change.
  dependsOn = {
    'utils/paths.js#resolvePath': '4eeabdb86abe',
    'utils/paths.js#normalizePath': 'd146deb99d6e',
    'core/extensions/loader.js#loadExtension': '8e5ebd5c4b6d',
  };
  head = HEAD;
  preimage = PREIMAGE;
  replacement =
    PREIMAGE +
    '    try { globalThis[Symbol.for("light.extensionsLoading")]?.(paths, p => resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true })); } catch { }\n';
}
