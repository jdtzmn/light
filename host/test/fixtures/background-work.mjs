// An extension with work outside the agent's turn (host/background-work.mjs): a tool that leaves a process running, a
// process of the extension's own, and /hold, which says on the event bus that the session is busy. Each process's pid
// goes to the control directory, for the test to end.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const control = process.env.PI_TEST_CONTROL;

function sleeper(options = {}) {
  const child = spawn('/bin/sleep', ['300'], { stdio: 'ignore', ...options });
  appendFileSync(join(control, 'pids'), `${child.pid}\n`);
  return child;
}

export default function (pi) {
  pi.on('session_start', () => {
    // Not a tool call's, so it never counts.
    sleeper();
    if (existsSync(join(control, 'hold-at-start'))) pi.events.emit('light:busy', { id: 'start', busy: true });
  });
  pi.registerCommand('hold', {
    description: 'Say whether the session is busy',
    handler: async args => pi.events.emit('light:busy', { id: 'command', busy: args === 'on' }),
  });
  pi.registerTool({
    name: 'leave_running',
    label: 'Leave running',
    description: 'Starts a process that outlives the call',
    parameters: { type: 'object', properties: { how: { type: 'string' } }, additionalProperties: false },
    async execute(_id, { how }) {
      if (how === 'daemon') sleeper({ detached: true }).unref();
      // As an extension that queues its work does: started by the call, after it has returned.
      else if (how === 'later') setTimeout(() => sleeper({ detached: true }), 200);
      else sleeper({ detached: true });
      return { content: [{ type: 'text', text: `left ${how}` }], details: {} };
    },
  });
}
