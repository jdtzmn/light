// Stock Pi's view of the extensions: Pi's own resource loader (no Light, no isolation), as `pi` builds it at
// startup, in this plain process with the sandbox's HOME and agent dir. Prints the extension shapes as JSON.
// Usage: node reference.mjs CWD EXTENSION... (extensions as `pi -e` would add them, absolute paths).
import { DefaultResourceLoader } from '../../host/node_modules/@earendil-works/pi-coding-agent/dist/index.js';
import { builtInExtensions } from '../../host/node_modules/@earendil-works/pi-coding-agent/dist/extensions/index.js';
import { shape } from './shape.mjs';

const [cwd, ...additionalExtensionPaths] = process.argv.slice(2);
const loader = new DefaultResourceLoader({
  cwd,
  agentDir: process.env.PI_CODING_AGENT_DIR,
  additionalExtensionPaths,
  extensionFactories: builtInExtensions,
});
await loader.reload();
const { extensions, errors } = loader.getExtensions();
process.stdout.write(
  JSON.stringify({
    extensions: extensions.map(shape),
    errors: errors.map(({ path, error }) => ({ path, error: String(error).slice(0, 300) })),
  }),
);
// Extensions keep timers and daemons alive; the caller has what it needs.
process.exit(0);
