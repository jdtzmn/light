// Test extension: its session_shutdown handler never returns, so Pi's own quit never gets past it (issue #177). It
// holds a timer as a request that never answers would hold its socket, so a process of its own does not just exit.
export default function hangShutdown(pi) {
  pi.on('session_shutdown', () => new Promise(() => setInterval(() => {}, 60000)));
}
