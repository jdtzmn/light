// Notices closed sessions the shared host still holds. A close hands over the session's main objects; once two rounds
// of full collections have run after it, the ones still reachable mean something outlived the session (an
// extension's wrap of a shared Pi method, a listener Light did not remove) and keeps its whole graph on the heap.
// Nothing is forced: the verdict waits for the collections V8 runs anyway, so a host with no memory pressure
// gives none. WeakRefs rather than a FinalizationRegistry, whose callbacks run as a later task and would race the
// verdict; nothing derefs them before it, so the check itself keeps nothing alive.
import { PerformanceObserver, constants } from 'node:perf_hooks';

// Rounds, not collections: what holds a session just after its close can let go only once code that runs after a
// collection has (measured: a round of several collections right after a close still finds the session reachable,
// the next round does not). A round is the collections one observer callback reports.
const ROUNDS = 2;

// closed(id, roots) watches a closed session's { name: object } roots; onRetained(id, names) reports one still
// reachable after ROUNDS rounds of collections. retained() lists those not collected since, watching() counts
// those with no verdict yet too.
export function watchClosed({ onRetained }) {
  const watched = new Map(); // id -> { since, rounds, roots: [[name, WeakRef]], reported }
  const reachable = entry => entry.roots.filter(([, ref]) => ref.deref() !== undefined).map(([name]) => name);
  const observer = new PerformanceObserver(list => {
    const majors = list.getEntries().filter(gc => gc.detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR);
    for (const [id, entry] of watched) {
      if (!majors.some(gc => gc.startTime >= entry.since) || ++entry.rounds < ROUNDS) continue;
      const names = reachable(entry);
      if (names.length === 0) watched.delete(id);
      else if (!entry.reported) {
        entry.reported = true;
        onRetained(id, names);
      }
    }
  });
  observer.observe({ entryTypes: ['gc'] });
  return {
    closed(id, roots) {
      const refs = Object.entries(roots)
        .filter(([, object]) => object !== null && typeof object === 'object')
        .map(([name, object]) => [name, new WeakRef(object)]);
      watched.set(id, { since: performance.now(), rounds: 0, roots: refs, reported: false });
    },
    retained: () => [...watched].filter(([, entry]) => entry.reported).map(([id]) => id),
    watching: () => watched.size,
  };
}
