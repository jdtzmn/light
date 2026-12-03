// Load-time patch of Pi's detached-child tracking so a shared host's sessions each kill only their own commands.
//
// Pi's bash tool spawns every command detached and tracks its pid in one module-level Set
// (dist/utils/shell.js), and Pi's quit and signal paths kill everything in it with killTrackedDetachedChildren().
// In a shared host every session shares that module, so one session's /quit killed the others' commands (#7).
// A `module.registerHooks` load hook swaps the Set for one that answers from the calling code's store: inside a
// session it is that session's own set, outside every session (the host itself) it is all of them, so a host
// shutdown still kills every command. The original text is checked against PREIMAGE first: a Pi upgrade that
// changes it fails loudly instead of silently sharing the set again.
//
// Call installDetachedChildren() BEFORE importing anything from pi-coding-agent; registerHooks only affects
// modules loaded after it runs.
import { registerHooks } from 'node:module';

export const PREIMAGE = `const trackedDetachedChildPids = new Set();
export function trackDetachedChildPid(pid) {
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
const HEAD = 'const trackedDetachedChildPids = new Set();\n';
const PATCHED_HEAD = 'const trackedDetachedChildPids = globalThis[Symbol.for("light.detachedChildren")];\n';

export function shellFileUrl() {
  return new URL('./utils/shell.js', import.meta.resolve('@earendil-works/pi-coding-agent')).href;
}

export function patchShellSource(source, file = shellFileUrl()) {
  const start = source.indexOf(HEAD);
  if (start === -1 || source.indexOf(HEAD, start + 1) !== -1 || !source.startsWith(PREIMAGE, start)) {
    throw new Error(
      `${file}: trackedDetachedChildPids does not match the text Light patches; Pi changed and host/detached-children.mjs needs updating`,
    );
  }
  return source.replace(HEAD, PATCHED_HEAD);
}

// The Set operations Pi uses (add, delete, size, iteration, clear), on the calling store's set, or on every set
// (the host's own included) outside any store. Each store gets its set on first use; close(store) drops it.
export function sessionPidSet(current) {
  const host = {};
  const sets = new Map();
  const own = () => {
    const store = current() ?? host;
    if (!sets.has(store)) sets.set(store, new Set());
    return sets.get(store);
  };
  const visible = () => (current() ? [own()] : [...sets.values()]);
  return {
    add(pid) {
      own().add(pid);
      return this;
    },
    delete: pid => visible().some(set => set.delete(pid)),
    get size() {
      return visible().reduce((sum, set) => sum + set.size, 0);
    },
    *[Symbol.iterator]() {
      for (const set of visible()) yield* set;
    },
    clear() {
      for (const set of visible()) set.clear();
    },
    close: store => sets.delete(store),
  };
}

let installed;

// current() -> the calling code's session store, or undefined for host code. Returns the set, whose
// close(store) the host calls when a session ends.
export function installDetachedChildren(current, { shellUrl = shellFileUrl() } = {}) {
  if (installed) throw new Error('installDetachedChildren() was already called');
  installed = sessionPidSet(current);
  globalThis[Symbol.for('light.detachedChildren')] = installed;
  registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url === shellUrl) result.source = patchShellSource(String(result.source), url);
      return result;
    },
  });
  return installed;
}
