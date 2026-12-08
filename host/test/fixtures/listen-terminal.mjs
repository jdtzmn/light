// Test extension that puts a listener closing over its session's extension API on the terminal it writes to, and
// never takes it off (billion-context's bundled undici does this). Whatever work is still pending from the
// session's start keeps its store, and so the terminal, reachable after it closes.
export default function listenTerminal(pi) {
  process.stderr.on('error', () => pi);
}
