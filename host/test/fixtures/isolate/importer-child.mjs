// Child for isolate-importer.test.mjs: the load hook must be installed before Pi's loader is imported, so
// each run gets a fresh process. Prints one JSON object with the tool names Pi saw per step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installExtensionImporter, IMPORTER_SYMBOL } from '../../../isolate/extension-importer.mjs';
import { PATCHES, patchFileUrl } from '../../../patcher/index.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-importer-'));
const file = path.join(dir, 'ext.mjs');
const tool = name => ({
  name,
  description: name,
  parameters: { type: 'object', properties: {} },
  async execute() {
    return { content: [] };
  },
});
fs.writeFileSync(file, `export default pi => pi.registerTool(${JSON.stringify(tool('from_file'))});`);

const calls = [];
const fromImporter = pi => pi.registerTool(tool('from_importer'));
let current = async resolvedPath => {
  calls.push(resolvedPath);
  return fromImporter;
};
installExtensionImporter((...args) => current(...args));

const { loadExtensionsCached } = await import(patchFileUrl(PATCHES.loadExtensionModule));

const load = async () => {
  const {
    extensions: [ext],
    errors,
  } = await loadExtensionsCached([file], dir);
  if (!ext) return { errors };
  return { path: ext.path, resolvedPath: ext.resolvedPath, tools: [...ext.tools.keys()] };
};
const out = { file, calls };
out.importer = await load();
current = async () => undefined;
out.pi = await load();
out.piAgain = await load();
current = async () => fromImporter;
out.importerOverCache = await load();
delete globalThis[IMPORTER_SYMBOL];
out.noImporter = await load();
fs.rmSync(dir, { recursive: true, force: true });
process.stdout.write(JSON.stringify(out));
