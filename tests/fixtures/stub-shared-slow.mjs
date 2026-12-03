// Stand-in shared host that, like the real one loading Pi, blocks for a while before it listens.
const end = Date.now() + 1500;
while (Date.now() < end);
await import("./stub-shared.mjs");
