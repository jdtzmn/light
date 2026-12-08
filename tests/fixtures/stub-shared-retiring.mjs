// Stand-in shared host that retires after its first closed session (host/shared-host.mjs).
process.env.LIGHT_RETIRE_CLOSES = '1';
await import('./stub-shared.mjs');
