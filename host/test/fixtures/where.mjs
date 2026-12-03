// Test extension: `/where` records the directory this session's extension sees, from process.cwd() and
// from a `pwd` child (sync and async), into $PI_TEST_CONTROL/where.json.
import { execFileSync, spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export default function where(pi) {
  pi.registerCommand('where', {
    description: 'Record this session\'s working directory',
    handler: async () => {
      const child = spawn('pwd', { stdio: ['ignore', 'pipe', 'ignore'] });
      let pwd = '';
      child.stdout.on('data', data => { pwd += data; });
      await new Promise(resolve => child.on('close', resolve));
      const record = { cwd: process.cwd(), pwdSync: execFileSync('pwd', { encoding: 'utf8' }).trim(), pwd: pwd.trim(), control: process.env.PI_TEST_CONTROL };
      writeFileSync(join(process.env.PI_TEST_CONTROL, 'where.json'), JSON.stringify(record));
    },
  });
}
