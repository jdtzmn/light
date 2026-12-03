// Stand-in worker host for broker tests: host/worker-host.mjs running tests/fixtures/stub-session.mjs.
process.env.LIGHT_WORKER_SESSION = new URL('./stub-session.mjs', import.meta.url).pathname;
await import('../../host/worker-host.mjs');
