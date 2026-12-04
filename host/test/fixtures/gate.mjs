// Test extension: Pi's start waits in this extension's load until $PI_TEST_CONTROL/gate exists, so a test
// can start listening to a session while it is surely still starting.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export default async function gate() {
  while (!existsSync(join(process.env.PI_TEST_CONTROL, 'gate'))) await sleep(20);
}
