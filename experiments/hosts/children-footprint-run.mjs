// Child entry for children-footprint.mjs mode I: one Node isolate holding N Pi sessions open and idle.
// node --expose-gc children-footprint-run.mjs '<json {count, layout, root, cwdA}>'. The driver measures from outside over IPC:
// events {ev:'ready'|'gc-done'|'quit-done'}, commands 'gc' | 'quit-all' | 'exit'. instrument.mjs must load before Pi.
import { harnessWrite, realExit } from '../shared-isolate/instrument.mjs';
import fs from 'node:fs';
import path from 'node:path';
import v8 from 'node:v8';
import { openSession, submit, waitText } from '../shared-isolate/session.mjs';

const config = JSON.parse(process.argv[2]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = message => harnessWrite(`[children-run] ${message}\n`);
const stats = () => ({ ...process.memoryUsage(), heap: v8.getHeapStatistics() });
const opened = [];

for (let i = 0; i < config.count; i++) {
  const cwd = config.layout === 'distinct' ? path.join(config.root, `cwd-${i}`) : config.cwdA;
  fs.mkdirSync(cwd, { recursive: true });
  const s = await openSession(`S${i}`, cwd);
  opened.push(s);
  await sleep(1200);
  await submit(s, `fixture fast M${i}`);
  await waitText(s, `M${i}-complete`, 30000);
  log(`session ${i} ready`);
}
process.send({ ev: 'ready', stats: stats() });

process.on('message', async command => {
  if (command === 'gc') {
    for (let i = 0; i < 3; i++) { globalThis.gc({ type: 'major', execution: 'sync', flavor: 'last-resort' }); await sleep(50); }
    process.send({ ev: 'gc-done', stats: stats() });
  } else if (command === 'quit-all') {
    for (const s of opened) await submit(s, '/quit');
    const deadline = Date.now() + 20000;
    while (opened.some(s => !s.closed) && Date.now() < deadline) await sleep(100);
    process.send({ ev: 'quit-done', closed: opened.filter(s => s.closed).length, stats: stats() });
  } else if (command === 'exit') realExit(0);
});
// Keep the isolate alive while sessions idle; the driver ends it.
setInterval(() => {}, 60000);
