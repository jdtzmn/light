// Stand-in shared host for broker tests: host/shared-host.mjs running tests/fixtures/stub-shared-session.mjs.
process.env.LIGHT_SHARED_SESSION = new URL("./stub-shared-session.mjs", import.meta.url).pathname;
await import("../../host/shared-host.mjs");
