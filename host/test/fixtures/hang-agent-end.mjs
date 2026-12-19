// Test extension: its agent_end handler never returns, so the turn that reaches it never settles (issue #177). It
// holds a timer as a request that never answers would hold its socket, so a process of its own does not just exit.
export default function hangAgentEnd(pi) {
  pi.on('agent_end', () => new Promise(() => setInterval(() => {}, 60000)));
}
