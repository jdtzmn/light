// stub-shared-session.mjs after 4 s of loading a module every 500 ms: twice the 2 s start timeout the test sets
// (LIGHT_TEST_START_TIMEOUT_MS, src/broker/shard.rs), but each gap is a quarter of it, and the host reports each load
// (host/start-progress.mjs).
for (let i = 0; i < 8; i++) {
  await new Promise(resolve => setTimeout(resolve, 500));
  await import(`data:text/javascript,export default ${i}`);
}
export { default } from './stub-shared-session.mjs';
