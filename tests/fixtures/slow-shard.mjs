// Stand-in worker host that, like the shared host loading Pi, blocks for a while before it listens.
const end = Date.now() + 2000;
while (Date.now() < end);
await import('./stub-shard.mjs');
