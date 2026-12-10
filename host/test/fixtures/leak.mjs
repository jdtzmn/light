// Test extension that never cleans up, the ways real extensions don't: a timer, process and stdin listeners and a
// global. Each holds this module instance's 4 MiB payload, so anything that outlives the session keeps it on the
// shared host's heap.
const payload = new Array(2 ** 19).fill(1);

export default function leak() {
  setInterval(() => payload.length, 60000);
  process.on('exit', () => payload.length);
  process.on('SIGTERM', () => payload.length);
  process.stdin.on('end', () => payload.length);
  globalThis.lightFixtureLeak = payload;
}
