// What the slow-load extensions share: a 1 ms timer counting the event loop's turns, and each extension's load
// (a few ms of synchronous work in its module body) logged with the count and the session's step so far.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

let ticks = 0;
setInterval(() => ticks++, 1).unref();

export function loaded(name, work = 12) {
  for (const end = performance.now() + work; performance.now() < end; );
  appendFileSync(join(process.env.PI_TEST_CONTROL, 'slow-load.log'), `${name} ${ticks}\n`);
}
