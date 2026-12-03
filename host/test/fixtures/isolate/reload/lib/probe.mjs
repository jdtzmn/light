// Shared by the reload fixtures. Each extension load is a generation (counted on globalThis, which /reload
// keeps) whose interval ticks into $PI_TEST_CONTROL/ticks-<name>-<generation> and whose exit listener
// appends <name>-<generation> to $PI_TEST_CONTROL/exits. Stock Pi never stops either on /reload.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export let evaluations = 0;
evaluations++;

export function generation(name) {
  const control = process.env.PI_TEST_CONTROL;
  const key = `lightReload:${name}`;
  const n = (globalThis[key] = (globalThis[key] ?? 0) + 1);
  setInterval(() => appendFileSync(join(control, `ticks-${name}-${n}`), '.'), 100);
  process.on('exit', () => appendFileSync(join(control, 'exits'), `${name}-${n}\n`));
  return n;
}

export function record(name, state) {
  writeFileSync(
    join(process.env.PI_TEST_CONTROL, `${name}-state.json`),
    JSON.stringify({ ...state, helper: evaluations }),
  );
}
