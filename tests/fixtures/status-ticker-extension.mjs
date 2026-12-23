// An extension that updates its status line every second, like a status bar showing background work. A session with
// one must still nap. LIGHT_TICKER selects what it shows:
//   constant (default): the same status text and a widget cleared when it is absent, as pi-background-tasks does;
//   changing: an elapsed counter as status and a spinner widget, so every tick changes what is drawn.
export default function statusTicker(pi) {
  pi.on('session_start', (_event, ctx) => {
    const changing = process.env.LIGHT_TICKER === 'changing';
    const frames = ['|', '/', '-', '\\'];
    let n = 0;
    const tick = () => {
      n++;
      ctx.ui.setStatus('status-ticker', changing ? `elapsed ${n}s` : 'ticking');
      if (changing) ctx.ui.setWidget('status-ticker', [`working ${frames[n % 4]}`]);
      ctx.ui.setWidget('status-ticker-idle', undefined);
    };
    tick();
    const timer = setInterval(tick, 1000);
    timer.unref();
  });
}
