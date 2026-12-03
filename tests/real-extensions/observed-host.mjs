// The shared host (host/shared-host.mjs) unchanged, with observed-session.mjs as each session's program, which
// runs host/shared-session.mjs and reports what the session loaded. lightd runs this as LIGHT_SHARED_HOST; the
// shard's environment is cleared, so this sets LIGHT_SHARED_SESSION itself.
import { fileURLToPath } from 'node:url';

// The host's own console before any session runs: a session's extension must not replace it.
globalThis[Symbol.for('light.test.realConsole')] = { ...console };
process.env.LIGHT_SHARED_SESSION = fileURLToPath(new URL('./observed-session.mjs', import.meta.url));
await import('../../host/shared-host.mjs');
