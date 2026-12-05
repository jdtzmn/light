// stub-shared-session.mjs after 12 s of loading a module a second: longer than lightd's 10 s start timeout
// (src/broker/shard.rs), but the host reports each load (host/start-progress.mjs).
for (let i = 0; i < 12; i++) {
  await new Promise(resolve => setTimeout(resolve, 1000));
  await import(`data:text/javascript,export default ${i}`);
}
export { default } from './stub-shared-session.mjs';
