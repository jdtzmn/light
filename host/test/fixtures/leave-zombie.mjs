// Test extension (issue #38): `/leave-zombie` starts a child from a Worker thread that is then terminated. The
// worker's loop, which would have reaped it, is gone, and the host's own loop never knew the pid: the child stays
// <defunct> under the host, the shape a native addon's child takes when the addon never waits on it.
import { Worker } from 'node:worker_threads';

export default function leaveZombie(pi) {
  pi.registerCommand('leave-zombie', {
    description: 'Leave a defunct child under the host',
    handler: async () => {
      const worker = new Worker(
        `const { spawn } = require('node:child_process');
         const { parentPort } = require('node:worker_threads');
         const child = spawn('sleep', ['1'], { stdio: 'ignore' });
         parentPort.postMessage(child.pid);`,
        { eval: true },
      );
      await new Promise(resolve => worker.once('message', resolve));
      await worker.terminate();
    },
  });
}
