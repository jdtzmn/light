import { spawn } from 'node:child_process';
import { join } from 'node:path';

// An extension that leaves a process behind and whose shutdown never finishes, like one still committing its work
// when Light's deadline passes: only a forced end stops the session, and the process outlives it unless that ends it
// too. The shell exits at once and leaves `sleep` running in the shard's process group, started by nothing the shared
// host's ledger tracks, as an extension's native code starts a child of its own.
export default function leaky(pi) {
  pi.on('session_start', () => {
    const file = join(process.env.PI_TEST_CONTROL, 'child.pid');
    spawn('sh', ['-c', 'sleep 60 >/dev/null 2>&1 </dev/null & echo $! > "$0"', file], { stdio: 'ignore' });
  });
  pi.on('session_shutdown', () => new Promise(() => {}));
}
