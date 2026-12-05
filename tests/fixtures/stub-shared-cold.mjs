// Stand-in shared host whose session program loads slowly, like the real one loading Pi on a cold first start.
process.env.LIGHT_SHARED_SESSION = new URL('./stub-shared-cold-session.mjs', import.meta.url).pathname;
await import('../../host/shared-host.mjs');
