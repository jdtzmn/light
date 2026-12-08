// The transform process (#41), forked by transform-relay.mjs: transforms each requested file into the cache and
// replies with the entry's path; a transform error goes back field by field so the host can throw the same error.
// It reads the source itself: passing a 7 MB source through the host's message buffers leaves ~27 MB of freed
// malloc memory in the host. Exits with the relay.
import fs from 'node:fs';
import { transformToCache } from './transform.mjs';

process.on('message', ({ id, file, async }) => {
  try {
    process.send({ id, cached: transformToCache(file, fs.readFileSync(file, 'utf8'), async).cached });
  } catch (error) {
    const { name, message } = error;
    process.send({ id, error: { name, message, props: { ...error } } });
  }
});
process.on('disconnect', () => process.exit(0));
