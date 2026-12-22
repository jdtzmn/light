import { SourcePatch } from '../patcher/patch.mjs';

const HEAD = 'const trackedDetachedChildPids = new Set();\n';
const PREIMAGE = `${HEAD}export function trackDetachedChildPid(pid) {
    trackedDetachedChildPids.add(pid);
}
export function untrackDetachedChildPid(pid) {
    trackedDetachedChildPids.delete(pid);
}
/** Kill every tracked shell process tree. On Windows this blocks until taskkill finishes. */
export function killTrackedDetachedChildren() {
    if (trackedDetachedChildPids.size === 0)
        return;
    if (process.platform === "win32") {
        // Callers exit right after this. Exiting kills the shell (libuv's job object), and taskkill /T
        // then no longer finds the shell's descendants, so wait for taskkill. windowsHide gives it its own
        // console, so a console close (SIGHUP) does not end it too.
        const pidArgs = [...trackedDetachedChildPids].flatMap((pid) => ["/PID", String(pid)]);
        spawnSync(getTaskkillPath(), ["/F", "/T", ...pidArgs], {
            stdio: "ignore",
            timeout: 2000,
            windowsHide: true,
        });
    }
    else {
        for (const pid of trackedDetachedChildPids) {
            killProcessTree(pid);
        }
    }
    trackedDetachedChildPids.clear();
}
`;

// The module-level Set of detached child pids becomes the host's per-session set.
export default class TrackedDetachedChildPids extends SourcePatch {
  name = 'trackedDetachedChildPids';
  owner = 'host/detached-children.mjs';
  why = "One session's /quit kills only its own detached commands (#7), and a host shutdown still kills every one";
  file = 'utils/shell.js';
  head = HEAD;
  preimage = PREIMAGE;
  replacement =
    'const trackedDetachedChildPids = globalThis[Symbol.for("light.detachedChildren")];\n' +
    PREIMAGE.slice(HEAD.length);
}
