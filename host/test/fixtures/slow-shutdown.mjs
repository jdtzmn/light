// Test extension: session_shutdown takes 7 s, longer than the shared host's 5 s shutdown deadline.
export default function slowShutdown(pi) {
  pi.on('session_shutdown', () => new Promise(resolve => setTimeout(resolve, 7000)));
}
