// An extension that sets its status line every second, like a status bar showing background work: the text never
// changes, but Pi redraws each time, which writes a few bytes to the terminal. A session with one must still nap.
export default function statusTicker(pi) {
  pi.on('session_start', (_event, ctx) => {
    const tick = () => ctx.ui.setStatus('status-ticker', 'ticking');
    tick();
    const timer = setInterval(tick, 1000);
    timer.unref();
  });
}
