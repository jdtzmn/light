// Test extension: `/where` records the directory this session's extension sees, from process.cwd() and
// from a `pwd` child (sync and async), into $PI_TEST_CONTROL/where.json. `calls` counts /where in this module
// instance: with per-session extension isolation every session has its own, so it starts at 1 in each.
import { execFileSync, spawn } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let calls = 0;

export default function where(pi) {
  pi.registerCommand('where', {
    description: "Record this session's working directory",
    handler: async () => {
      const child = spawn('pwd', { stdio: ['ignore', 'pipe', 'ignore'] });
      let pwd = '';
      child.stdout.on('data', data => {
        pwd += data;
      });
      await new Promise(resolve => child.on('close', resolve));
      const record = {
        cwd: process.cwd(),
        pwdSync: execFileSync('pwd', { encoding: 'utf8' }).trim(),
        pwd: pwd.trim(),
        control: process.env.PI_TEST_CONTROL,
        calls: ++calls,
      };
      // Atomic: the test polls for where.json and must never read it half-written.
      const file = join(process.env.PI_TEST_CONTROL, 'where.json');
      writeFileSync(`${file}.tmp`, JSON.stringify(record));
      renameSync(`${file}.tmp`, file);
    },
  });
}
