import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

// The broker starts hosts without --expose-gc; napping still wants one full collection.
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

// A plain gc() frees the heap but V8 keeps the pages; last-resort compacts and returns them.
const lastResort = () => gc({ type: 'major', execution: 'sync', flavor: 'last-resort' });

// Captured before the session ledger wraps the timers (isolate/ledger.mjs, installed once shared-host.mjs
// has imported everything): the timer that arms a collection belongs to the shard, not to the session whose nap asked, or that
// session closing would clear it and leave `timer` set, so nothing would ever collect again.
const { setTimeout, clearTimeout } = globalThis;

// How long a shard must go without input or requests before it is idle enough to collect.
export const IDLE_MS = 500;

// The collection a nap asks for. A dedicated host has nothing else to stall, so it collects at once; on the shared
// shard it blocks every session's input for as long as the whole heap takes (150 ms with ten sessions), so it waits
// until nobody is typing and a session that wakes first no longer needs it.
export class Collector {
  constructor({ collect = lastResort } = {}) {
    this.collect = collect;
  }

  // Ask for a collection; returns a function that withdraws the request.
  request() {
    const timer = setTimeout(this.collect, 0);
    return () => clearTimeout(timer);
  }

  // Nothing to track: only the shared shard notices activity.
  touch() {}
}

export class IdleCollector extends Collector {
  owners = new Set();
  timer = undefined;
  last = 0;

  // `busy` says whether any session on the shard has a turn running, which a collection would pause mid-reply.
  constructor({ collect = lastResort, idleMs = IDLE_MS, now = () => performance.now(), busy = () => false } = {}) {
    super({ collect });
    this.idleMs = idleMs;
    this.now = now;
    this.busy = busy;
  }

  // Input or a request reached a session: the shard is busy until idleMs after the latest.
  touch() {
    this.last = this.now();
  }

  request() {
    const owner = {};
    this.owners.add(owner);
    this.schedule();
    return () => this.owners.delete(owner);
  }

  schedule() {
    if (this.timer) return;
    // The first check is idleMs on, whether or not the shard was busy: a nap is itself a request, and the old view
    // is only unreachable once its render and event stacks have unwound.
    this.timer = setTimeout(() => this.check(), this.idleMs);
    // Memory not yet returned is not worth holding a host open for.
    this.timer.unref();
  }

  check() {
    this.timer = undefined;
    if (!this.owners.size) return;
    const wait = this.last + this.idleMs - this.now();
    if (wait > 0) {
      this.timer = setTimeout(() => this.check(), wait);
      this.timer.unref();
      return;
    }
    // A turn streaming on the shard is a pane someone is watching: held until it is over, which only delays the memory
    // coming back. A nap's collection is never worth a stall in a live reply.
    if (this.busy()) {
      this.timer = setTimeout(() => this.check(), this.idleMs);
      this.timer.unref();
      return;
    }
    // One collection covers every nap asked for so far.
    this.owners.clear();
    this.collect();
  }
}

// The shared shard's: one per host process, since the heap is.
export const shardCollector = new IdleCollector();
