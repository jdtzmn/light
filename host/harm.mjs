// Demotion (#66): in the shared host one session's stall freezes every other session in its shard. A session whose
// extension keeps doing that moves to its own process, once its turn is over (shared-host.mjs).

// How far back a session's stalls count.
export const HARM_WINDOW_MS = 60 * 1000;
// Session-seconds of other sessions frozen within HARM_WINDOW_MS that move a session. Checked against the stalls
// lightd.log recorded: at 20 only an extension that freezes the shard over and over reaches it; one-off stalls
// (a slow load, a single sync write) do not.
export const HARM_LIMIT = Number(process.env.LIGHT_TEST_HARM_LIMIT) || 20;
// A single stall this long is stuck, not slow: its turn never ends, so it is cut off and moved at once.
export const STUCK_MS = Number(process.env.LIGHT_TEST_STUCK_MS) || 15 * 1000;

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
  const others = Math.max(...window.map(stall => stall.others));
  const seconds = Math.round(window.reduce((sum, { ms }) => sum + ms, 0) / 1000);
  return `light moved this session to its own process: ${extension} froze ${others} other session${others === 1 ? '' : 's'} for ${seconds} s`;
}

const harmOf = stalls => stalls.reduce((sum, { ms, others }) => sum + ms * others, 0);

export const stuck = extension =>
  `light moved this session to its own process: ${extension ?? 'Pi'} was stuck for ${Math.round(STUCK_MS / 1000)} s, so its turn was stopped`;
