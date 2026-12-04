// A shard's read end of a pipe whose write end only lightd holds (src/broker/shard.rs). The pipe reaches
// end of file when lightd is gone, however it died: SIGKILLed, it cannot stop its shards itself.
import { Socket } from 'node:net';

const fd = process.env.LIGHT_HOST_LIFELINE;
delete process.env.LIGHT_HOST_LIFELINE;

export function onLightdGone(callback) {
  if (!fd) return;
  // A socket, so the event loop polls the pipe; a file stream would hold a threadpool thread in read().
  const lifeline = new Socket({ fd: Number(fd), readable: true, writable: false });
  lifeline
    .on('error', () => {})
    .once('close', callback)
    .unref()
    .resume();
}
