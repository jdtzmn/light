// ESM with module-level state, Node built-ins, a session-owned timer and performance observer, and a process
// 'exit' listener.
import fs from 'node:fs';
import path from 'node:path';
import { PerformanceObserver } from 'node:perf_hooks';
import process from 'node:process';

let count = 0;
export default function (pi) {
  const ticker = setInterval(() => {}, 60_000);
  ticker.unref();
  const marks = [];
  new PerformanceObserver(list => marks.push(...list.getEntries().map(entry => entry.name))).observe({
    entryTypes: ['mark'],
  });
  process.on('exit', code =>
    fs.appendFileSync(process.env.LIGHT_ISOLATE_EXIT_LOG, `exit ${code} env=${process.env.LIGHT_ISOLATE_FIXTURE}\n`),
  );
  process.env.LIGHT_ISOLATE_FIXTURE = String(Number(process.env.LIGHT_ISOLATE_FIXTURE ?? 0) + 1);
  pi.registerTool({
    name: 'counter',
    description: path.basename('/counts/calls'),
    parameters: { type: 'object', properties: {} },
    async execute() {
      count++;
      return { content: [], details: { count, ticker, marks, env: process.env.LIGHT_ISOLATE_FIXTURE } };
    },
  });
}
