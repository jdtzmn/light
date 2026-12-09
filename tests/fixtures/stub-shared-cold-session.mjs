// stub-shared-session.mjs after 4 s of loading a module a second: longer than the 2 s start timeout the test sets
// (LIGHT_TEST_START_TIMEOUT_MS, src/broker/shard.rs), but the host reports each load (host/start-progress.mjs).
for (let i = 0; i < 4; i++) {
  await new Promise(resolve => setTimeout(resolve, 1000));
  await import(`data:text/javascript,export default ${i}`);
}
export { default } from './stub-shared-session.mjs';
