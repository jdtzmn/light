// Children this process never waited for — spawned by a native addon, or by a worker thread that ended before they
// exited — stay <defunct> under a long-lived host: Node on macOS reaps only children it spawned itself (#38). This
// watches for them so a shared host can retire; its exit lets init reap them.
import { execFile } from 'node:child_process';

// ps, not pgrep: macOS pgrep skips defunct children, and a child nobody reaped must count as still there.
function defunctChildren() {
  return new Promise(resolve => {
    execFile('ps', ['-A', '-o', 'ppid=,stat='], { encoding: 'utf8' }, (error, stdout) => {
      if (error) return resolve(0);
      const own = String(process.pid);
      let count = 0;
      for (const line of stdout.split('\n')) {
        const [ppid, stat] = line.trim().split(/\s+/);
        if (ppid === own && stat?.startsWith('Z')) count++;
      }
      resolve(count);
    });
  });
}

// Calls onDefunct(count) once, when a check finds any; checking stops then. The host calls start() once it has a
// session, so a spare host that never hosted one does not poll.
export function watchDefunctChildren(onDefunct, { intervalMs }) {
  let timer;
  let checking = false;
  let done = false;
  const check = async () => {
    if (checking || done) return;
    checking = true;
    const count = await defunctChildren();
    checking = false;
    if (!count || done) return;
    done = true;
    clearInterval(timer);
    onDefunct(count);
  };
  return {
    start() {
      if (timer || done) return;
      timer = setInterval(check, intervalMs);
      timer.unref();
    },
    stop() {
      done = true;
      clearInterval(timer);
    },
  };
}
