// Load-time patch of Pi's detached-child tracking so a shared host's sessions each kill only their own commands.
//
// Pi's bash tool spawns every command detached and tracks its pid in one module-level Set
// (dist/utils/shell.js), and Pi's quit and signal paths kill everything in it with killTrackedDetachedChildren().
// In a shared host every session shares that module, so one session's /quit killed the others' commands (#7).
// A `module.registerHooks` load hook swaps the Set for one that answers from the calling code's store: inside a
// session it is that session's own set, outside every session (the host itself) it is all of them, so a host
// shutdown still kills every command. The patch is declared in host/patches/ with the 'fail' policy: a Pi
// upgrade that changes the text fails loudly instead of silently sharing the set again.
//
// Call installDetachedChildren() BEFORE importing anything from pi-coding-agent; registerHooks only affects
// modules loaded after it runs.
import { installPatches, PATCHES } from './patcher/index.mjs';

// A Set's methods (add, delete, has, size, clear and iteration), on the calling store's set, or on every set (the
// host's own included) outside any store. Each store gets its set on first use; close(store) drops it.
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
    has: pid => visible().some(set => set.has(pid)),
    get size() {
      return visible().reduce((sum, set) => sum + set.size, 0);
    },
    *values() {
      for (const set of visible()) yield* set;
    },
    keys() {
      return this.values();
    },
    *entries() {
      for (const pid of this.values()) yield [pid, pid];
    },
    forEach(callback, thisArg) {
      for (const pid of this.values()) callback.call(thisArg, pid, pid, this);
    },
    [Symbol.iterator]() {
      return this.values();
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
export function installDetachedChildren(current) {
  if (installed) throw new Error('installDetachedChildren() was already called');
  installed = sessionPidSet(current);
  globalThis[Symbol.for('light.detachedChildren')] = installed;
  installPatches([PATCHES.trackedDetachedChildPids]);
  return installed;
}
