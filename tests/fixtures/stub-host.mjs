// Stand-in for host/light-host.mjs in broker tests: a line-oriented terminal program plus the
// LIGHT_HOST_CONTROL socket with canned replies. Input lines: `exit N`, `env`, `size`, `flood N`, `burst N` (N bytes and a
// marker on bare newlines, as Pi prints its resume hint, then exit), `claim FILE`, `keep FILE`;
// anything else is echoed back as `echo:<line>`. Like Pi's host, it claims its `--session FILE` on its `events`
// stream before it starts, and ends quietly if another session has the file. STUB_PROGRESS=a,b reports those
// extension loads on `events` requests and then writes nothing until input; input `late` reports one more, silently.
// Input `resume N` reports a resume command N bytes long, silently.
// STUB_DEFER_NAPS=N refuses the first N `nap` requests, as a dialog or editor holds the terminal; input `tick N` writes
// a line every 100 ms, N times, then `tick done`; input `selfwake MS REASON` wakes the napped renderer by itself after
// MS ms and reports REASON as why, as Pi's host does when something it draws wakes it. STUB_WARNING=text is a warning on every `events` request. STUB_IGNORE_QUIT=1 acknowledges `quit` and keeps running.
// Input `draft TEXT` leaves TEXT as an unsent draft: a `relocate` probe with `hibernate: FILE` saves it to FILE with the
// last frame (`["stub frame", "draft TEXT"]`), as Pi's host does, and a host started with LIGHT_DRAFT_FILE says
// `draft TEXT` when ready and deletes the file.
// Input `draw MS` writes `[draw]` after MS ms, napped or not, as Pi's output does; STUB_STATUS_DELAY_MS=N holds each `status` reply for N ms.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const control = process.env.LIGHT_HOST_CONTROL;
const state = { renderer: 'starting', activity: 'idle', redraws: 0 };
let naps = 0;
const size = () => `size ${process.stdout.columns}x${process.stdout.rows}`;
const say = line => process.stdout.write(`${line}\r\n`);
const argv = process.argv.slice(2);
// Like the other stubs, it keeps the echoed lines in a transcript that a reopened session shows as its history, and
// answers lightd's idle probe (`relocate`) with how to reopen it: `working` makes it busy until `done`.
const flag = argv.indexOf('--session');
const transcript =
  flag === -1
    ? path.join(process.env.PI_CODING_AGENT_SESSION_DIR ?? process.cwd(), `stub-${randomUUID()}.jsonl`)
    : argv[flag + 1];
const args = flag === -1 ? argv : argv.filter((_, index) => index !== flag && index !== flag + 1);
let received = 0;
const relocation = request =>
  state.working
    ? { idle: false, busy: 'a turn is running' }
    : !fs.existsSync(transcript)
      ? { idle: false, busy: 'the session has no file to resume' }
      : request?.commit && request.sent !== received
        ? { idle: false, busy: 'input is on its way' }
        : {
            idle: true,
            committed: Boolean(request?.commit),
            resume: { session: transcript, args: [...args, '--session', transcript] },
          };

// The `events` streams the broker reads, and what was emitted before one connected.
const events = new Set();
const backlog = [];
const verdicts = new Map();
const claim = (file, attach, keep = false) =>
  new Promise(resolve => {
    const serial = verdicts.size + 1;
    verdicts.set(serial, resolve);
    const line = `${JSON.stringify({ claim: { serial, file, attach, keep } })}\n`;
    if (events.size === 0) backlog.push(line);
    for (const socket of events) socket.write(line);
  });

const server = net.createServer(socket => {
  let request = '';
  socket.on('data', chunk => {
    request += chunk;
    if (!request.includes('\n')) return;
    const message = JSON.parse(request.slice(0, request.indexOf('\n')));
    const { op } = message;
    if (op === 'events') {
      const names = process.env.STUB_PROGRESS?.split(',') ?? [];
      socket.write(names.map((name, i) => `${JSON.stringify({ progress: { index: i + 1, name } })}\n`).join(''));
      if (process.env.STUB_WARNING) socket.write(`${JSON.stringify({ warning: process.env.STUB_WARNING })}\n`);
      events.add(socket);
      socket.on('close', () => events.delete(socket));
      socket.write(backlog.splice(0).join(''));
      announce();
      return;
    }
    if (op === 'claimed') verdicts.get(message.serial)?.(message.owner);
    if (op === 'notice') state.notice = message.text;
    if (op === 'redraw' || op === 'wake' || op === 'nap') state.woke = undefined;
    if (op === 'redraw') {
      state.renderer = 'awake';
      // The broker resizes just before asking; SIGWINCH may not have been processed yet.
      process.stdout._refreshSize();
      say(`[redraw ${++state.redraws}] ${size()}${state.notice ? ` notice=${state.notice}` : ''}`);
      state.notice = undefined;
    } else if (op === 'nap' && naps++ < Number(process.env.STUB_DEFER_NAPS ?? 0)) {
      say('[nap deferred]');
      socket.end(`${JSON.stringify({ ok: false, reason: 'waiting for terminal UI' })}\n`);
      return;
    } else if (op === 'nap') {
      state.renderer = 'napped';
    } else if (op === 'wake') {
      state.renderer = 'awake';
      say('[woke]');
    }
    const answer =
      op === 'relocate'
        ? process.env.STUB_NO_RELOCATE
          ? { ok: false, reason: 'unknown op relocate' }
          : relocation(message)
        : {};
    if (answer.committed && message.hibernate)
      fs.writeFileSync(
        message.hibernate,
        JSON.stringify({ draft: state.draft ?? '', frame: ['stub frame', `saved ${state.draft ?? ''}`] }),
        { mode: 0o600 },
      );
    const reply = `${JSON.stringify({ ok: true, renderer: state.renderer, activity: state.activity, reason: `stub ${op}`, woke: state.woke, ...answer })}\n`;
    const leaving = (op === 'quit' && !process.env.STUB_IGNORE_QUIT) || answer.committed;
    if (op === 'status' && process.env.STUB_STATUS_DELAY_MS) {
      // lightd gives up on a slow reply and closes the socket first.
      socket.on('error', () => {});
      setTimeout(() => socket.end(reply), Number(process.env.STUB_STATUS_DELAY_MS));
    } else socket.end(reply);
    if (leaving)
      socket.on('close', () => setTimeout(() => process.exit(0), Number(process.env.STUB_QUIT_DELAY_MS ?? 0)));
  });
});
// Like Pi's host, which waits for lightd's events stream before it loads Pi, say ready once it is open. Never after
// STUB_PROGRESS's loads: they go through the socket and this through the terminal, so lightd could read this first.
let announced = false;
const announce = () => {
  if (announced || events.size === 0 || process.env.STUB_PROGRESS) return;
  announced = true;
  say(`ready ${size()} argv=${JSON.stringify(argv)}`);
  if (process.env.LIGHT_HOST_NOTICE) say(`notice ${process.env.LIGHT_HOST_NOTICE}`);
  const draft = process.env.LIGHT_DRAFT_FILE;
  if (draft && fs.existsSync(draft)) {
    say(`draft ${JSON.parse(fs.readFileSync(draft, 'utf8')).draft}`);
    fs.unlinkSync(draft);
  }
  if (fs.existsSync(transcript))
    say(`history ${JSON.stringify(fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean))}`);
};
server.listen(control, async () => {
  // `FILE.fail` holds how many more opens of FILE end at once, as a host that cannot open a session does.
  const poison = `${transcript}.fail`;
  if (flag !== -1 && fs.existsSync(poison)) {
    const left = Number(fs.readFileSync(poison, 'utf8') || 1) - 1;
    if (left > 0) fs.writeFileSync(poison, String(left));
    else fs.unlinkSync(poison);
    process.exit(2);
  }
  if (flag !== -1 && (await claim(transcript, true))) process.exit(0);
  process.stdin.setRawMode(true);
  announce();
  // `FILE.crash` makes the open print and then end without ever being up, as a host that fails late does.
  if (flag !== -1 && fs.existsSync(`${transcript}.crash`)) {
    fs.unlinkSync(`${transcript}.crash`);
    return setTimeout(() => process.exit(2), 200);
  }
  // STUB_OPEN_DELAY_MS: the session draws but is not up for that long, as one still loading is.
  if (process.env.STUB_OPEN_DELAY_MS && flag !== -1)
    await new Promise(r => setTimeout(r, Number(process.env.STUB_OPEN_DELAY_MS)));
  state.renderer = 'awake';
});

process.stdout.on('resize', () => say(size()));

let line = '';
process.stdin.on('data', chunk => {
  received += Buffer.byteLength(chunk);
  for (const char of chunk.toString('utf8')) {
    if (char !== '\r' && char !== '\n') {
      line += char;
      continue;
    }
    const [command, arg, reason] = line.split(' ');
    const entered = line;
    line = '';
    if (command === 'exit') {
      const code = Number(arg);
      const reason = process.env.STUB_END_REASON;
      if (!reason || events.size === 0) process.exit(code);
      else {
        let left = events.size;
        for (const socket of events)
          socket.write(`${JSON.stringify({ end: reason })}\n`, () => --left || process.exit(code));
      }
    } else if (command === 'activity') state.activity = arg;
    else if (command === 'burst') {
      process.stdout.write(`${'x'.repeat(Number(arg))}\n<burst-end>\n`);
      process.exit(0);
    } else if (command === 'late') {
      for (const socket of events) socket.write(`${JSON.stringify({ progress: { index: 3, name: 'late' } })}\n`);
    } else if (command === 'resume') {
      const line = JSON.stringify({ programResume: { command: { argv: ['x'.repeat(Number(arg))], cwd: '/' } } });
      for (const socket of events) socket.write(`${line}\n`);
    } else if (command === 'env') {
      const env = Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            key.startsWith('LIGHT_') ||
            key.startsWith('STUB_') ||
            key === 'OSC7577_TOKEN' ||
            key === 'NODE_OPTIONS' ||
            key === 'PI_CODING_AGENT_SESSION_DIR',
        ),
      );
      say(`env ${JSON.stringify({ env, cwd: process.cwd() })}`);
    } else if (command === 'size') say(size());
    else if (command === 'flood') say(`${'x'.repeat(Number(arg))}<flood-end>`);
    else if (command === 'draw') setTimeout(() => say('[draw]'), Number(arg));
    else if (command === 'selfwake')
      setTimeout(() => {
        if (state.renderer !== 'napped') return;
        Object.assign(state, { renderer: 'awake', woke: reason });
        say('[self-woke]');
      }, Number(arg));
    else if (command === 'tick') {
      for (let n = 1; n <= Number(arg); n++) setTimeout(() => say(`tick ${n}`), n * 100);
      setTimeout(() => say('tick done'), (Number(arg) + 1) * 100);
    } else if (command === 'claim' || command === 'keep')
      claim(arg, false, command === 'keep').then(owner =>
        say(`verdict ${owner ? (owner.number ?? 'unnamed') : 'none'}`),
      );
    else if (command === 'working') state.working = true;
    else if (command === 'draft') state.draft = entered.slice('draft '.length);
    else if (command === 'done') state.working = false;
    else {
      const text = `${command}${arg === undefined ? '' : ` ${arg}`}`;
      fs.appendFileSync(transcript, `${text}\n`);
      say(`echo:${text}`);
    }
  }
});
