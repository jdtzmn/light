// A shard's read end of a pipe whose write end only lightd holds (src/broker/shard.rs). The pipe reaches
// end of file when lightd is gone, however it died: SIGKILLed, it cannot stop its shards itself.
import { Socket } from 'node:net';

const fd = process.env.LIGHT_HOST_LIFELINE;
delete process.env.LIGHT_HOST_LIFELINE;

// Until the host registers its shutdown it is still loading, with no sessions to end, so it just exits.
let gone = () => process.exit(0);
if (fd) {
  // A socket, so the event loop polls the pipe; a file stream would hold a threadpool thread in read().
  new Socket({ fd: Number(fd), readable: true, writable: false })
    .on('error', () => {})
    .once('close', () => gone())
    .unref()
    .resume();
}

export function onLightdGone(callback) {
  gone = callback;
}
