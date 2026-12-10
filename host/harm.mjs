// Demotion (#66): in the shared host one session's stall freezes every other session in its shard. A session whose
// extension keeps doing that moves to its own process, once its turn is over (shared-host.mjs).

// How far back a session's stalls count.
export const HARM_WINDOW_MS = 60 * 1000;
// Session-seconds of other sessions frozen within HARM_WINDOW_MS that move a session. Checked against the stalls
// lightd.log recorded: at 20 only an extension that freezes the shard over and over reaches it; one-off stalls
// (a slow load, a single sync write) do not.
export const HARM_LIMIT = Number(process.env.LIGHT_TEST_HARM_LIMIT) || 20;
// A stall counts at most this many other sessions, as many as a shard holds by default (src/config.rs): the limit was
// checked against shards that size, and in a bigger one a short stall would otherwise move a session.
export const HARM_OTHERS = 9;
// A single stall this long is stuck, not slow: its turn never ends, so it is cut off and moved at once. Counted in
// main-thread CPU time as well (host/stall-watch.mjs): on a loaded machine wall time overstates a stall.
// Wall time alone measures harm: the stalls that hurt most, sync writes and Atomics.wait, use almost no CPU.
export const STUCK_MS = Number(process.env.LIGHT_TEST_STUCK_MS) || 15 * 1000;
// A session still starting may load for longer (a heavy extension on a loaded machine), but one stuck this long hangs
// as it loads: it ends, as it would only hang again wherever it reopened.
export const LOAD_STUCK_MS = 4 * STUCK_MS;

// Adds `stall` ({at, ms, others, extension}: when it ended, how long, how many other sessions it froze, whose it
// was) to a session's `window`, drops what has aged out of it, and returns why the session moves once the
// window's harm reaches HARM_LIMIT, or undefined.
export function harm(window, stall) {
  window.push(stall);
  while (window[0].at <= stall.at - HARM_WINDOW_MS) window.shift();
  if (harmOf(window) < HARM_LIMIT * 1000) return;
  const [[extension]] = [...Map.groupBy(window, ({ extension }) => extension)]
    .map(([extension, stalls]) => [extension, harmOf(stalls)])
    .sort(([, a], [, b]) => b - a);
  const seconds = Math.round(window.reduce((sum, { ms }) => sum + ms, 0) / 1000);
  return `light moved this session to its own process: ${extension} froze the other sessions for ${seconds} s within a minute`;
}

const harmOf = stalls => stalls.reduce((sum, { ms, others }) => sum + ms * Math.min(others, HARM_OTHERS), 0);

export const hungLoading = extension =>
  `light ended this session: ${extension} hung while loading (stuck for ${Math.round(LOAD_STUCK_MS / 1000)} s)`;

export const stuck = extension =>
  `light moved this session to its own process: ${extension ?? 'Pi'} was stuck for ${Math.round(STUCK_MS / 1000)} s, so its turn was stopped`;
