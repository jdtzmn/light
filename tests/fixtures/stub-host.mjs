// Stand-in for host/light-host.mjs in broker tests: a line-oriented terminal program plus the
// LIGHT_HOST_CONTROL socket with canned replies. Input lines: `exit N`, `env`, `size`, `flood N`;
// anything else is echoed back as `echo:<line>`.
import fs from 'node:fs';
import net from 'node:net';

const control = process.env.LIGHT_HOST_CONTROL;
const state = { renderer: 'awake', activity: 'idle', redraws: 0 };
const size = () => `size ${process.stdout.columns}x${process.stdout.rows}`;
const say = line => process.stdout.write(`${line}\r\n`);

const server = net.createServer(socket => {
  let request = '';
  socket.on('data', chunk => {
    request += chunk;
    if (!request.includes('\n')) return;
    const { op } = JSON.parse(request.slice(0, request.indexOf('\n')));
    if (op === 'redraw') {
      state.renderer = 'awake';
      // The broker resizes just before asking; SIGWINCH may not have been processed yet.
      process.stdout._refreshSize();
      say(`[redraw ${++state.redraws}] ${size()}`);
    } else if (op === 'nap') {
      state.renderer = 'napped';
    } else if (op === 'wake') {
      state.renderer = 'awake';
      say('[woke]');
    } else if (op === 'focus' && process.env.STUB_REFUSE_FOCUS) {
      socket.end(`${JSON.stringify({ ok: false, reason: 'focus refused by stub' })}\n`);
      return;
    }
    socket.end(
      `${JSON.stringify({ ok: true, renderer: state.renderer, activity: state.activity, reason: `stub ${op}` })}\n`,
    );
    if (op === 'quit') socket.on('close', () => process.exit(0));
  });
});
server.listen(control, () => {
  process.stdin.setRawMode(true);
  say(`ready ${size()} argv=${JSON.stringify(process.argv.slice(2))}`);
});

process.stdout.on('resize', () => say(size()));

let line = '';
process.stdin.on('data', chunk => {
  for (const char of chunk.toString('utf8')) {
    if (char !== '\r' && char !== '\n') {
      line += char;
      continue;
    }
    const [command, arg] = line.split(' ');
    line = '';
    if (command === 'exit') process.exit(Number(arg));
    else if (command === 'env') {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            key.startsWith('LIGHT_') || key.startsWith('STUB_') || key === 'OSC7577_TOKEN' || key === 'NODE_OPTIONS',
        ),
      );
      const mode = (fs.statSync(process.env.LIGHT_STORAGE_ROOT).mode & 0o777).toString(8);
      say(`env ${JSON.stringify({ env, storageMode: mode, cwd: process.cwd() })}`);
    } else if (command === 'size') say(size());
    else if (command === 'flood') say(`${'x'.repeat(Number(arg))}<flood-end>`);
    else say(`echo:${command}${arg === undefined ? '' : ` ${arg}`}`);
  }
});
