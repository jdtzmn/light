// Until the shared host listens, it tells lightd it is still loading: a line on stdout at most every PERIOD
// while modules load. lightd's start deadline (src/broker/shard.rs) resets on each line, so a cold first start,
// which reads every file of a new install for the first time, gets the time it needs, and a host that hangs is
// still reported soon. Import this first; registerHooks only sees modules loaded after it runs.
import fs from 'node:fs';
import { registerHooks } from 'node:module';

// The real one: shared-host.mjs later routes fs.writeSync(1) to the calling session.
const { writeSync } = fs;

const PERIOD = 200;
let last = 0;
const hooks = registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (Date.now() - last >= PERIOD) {
      last = Date.now();
      try {
        writeSync(1, 'loading\n');
      } catch {} // stdout closed: nobody is waiting
    }
    return loaded;
  },
});

// The host listens: no more reports.
export const started = () => hooks.deregister();
