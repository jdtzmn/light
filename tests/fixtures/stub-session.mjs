// Stand-in for host/worker-session.mjs in broker tests: stub-host.mjs's line program as one worker of
// host/worker-host.mjs. It reports a relaunch argv that resumes a transcript file, which holds the
// echoed lines (so a session that has echoed nothing has no file to resume). Started with `--session FILE`, it
// first claims that file as Pi's host does, and ends quietly if another session has it.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

let naps = 0;
const state = {
  renderer: 'starting',
  activity: 'idle',
  redraws: 0,
  columns: workerData.columns,
  rows: workerData.rows,
};
const size = () => `size ${state.columns}x${state.rows}`;
const say = line => process.stdout.write(`${line}\r\n`);
process.cwd = () => workerData.cwd;

const argv = process.argv.slice(2);
const flag = argv.indexOf('--session');
const transcript =
  flag === -1
    ? path.join(process.env.PI_CODING_AGENT_SESSION_DIR ?? process.cwd(), `stub-${randomUUID()}.jsonl`)
    : argv[flag + 1];
const args = flag === -1 ? argv : argv.filter((_, index) => index !== flag && index !== flag + 1);
parentPort.postMessage({ type: 'relaunch', session: transcript, args: [...args, '--session', transcript] });

const verdicts = new Map();
const claim = (file, attach, keep = false) =>
  new Promise(resolve => {
    const serial = verdicts.size + 1;
    verdicts.set(serial, resolve);
    parentPort.postMessage({ type: 'claim', claim: { serial, file, attach, keep } });
  });

// The answer to lightd's idle probe: `working` makes the session busy until `done`, and a session with no
// transcript yet has no file to reopen from.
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

parentPort.on('message', message => {
  if (message.type === 'resize') {
    Object.assign(state, { columns: message.columns, rows: message.rows });
    return say(size());
  }
  const { op, request } = message;
  if (op === 'claimed') verdicts.get(request.serial)?.(request.owner);
  if (op === 'notice') state.notice = request.text;
  if (op === 'redraw' || op === 'wake' || op === 'nap') state.woke = undefined;
  if (op === 'redraw') {
    state.renderer = 'awake';
    say(`[redraw ${++state.redraws}] ${size()}${state.notice ? ` notice=${state.notice}` : ''}`);
    state.notice = undefined;
  } else if (op === 'nap' && naps++ < Number(process.env.STUB_DEFER_NAPS ?? 0)) {
    say('[nap deferred]');
    return parentPort.postMessage({
      type: 'reply',
      id: message.id,
      reply: { ok: false, reason: 'waiting for terminal UI' },
    });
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
        : relocation(request)
      : {};
  const reply = () =>
    parentPort.postMessage({
      type: 'reply',
      id: message.id,
      reply: {
        ok: true,
        renderer: state.renderer,
        activity: state.activity,
        reason: `stub ${op}`,
        woke: state.woke,
        ...answer,
      },
    });
  if (op === 'status' && process.env.STUB_STATUS_DELAY_MS) setTimeout(reply, Number(process.env.STUB_STATUS_DELAY_MS));
  else reply();
  // As Pi's host does when it quits to hibernate: its draft and last frame, for lightd.
  if (answer.committed && request.hibernate)
    fs.writeFileSync(
      request.hibernate,
      JSON.stringify({ draft: state.draft ?? '', frame: ['stub frame', `saved ${state.draft ?? ''}`] }),
      { mode: 0o600 },
    );
  if (answer.committed) parentPort.postMessage({ type: 'relocated', resume: answer.resume });
  if ((op === 'quit' && !process.env.STUB_IGNORE_QUIT) || answer.committed)
    setTimeout(() => process.exit(0), Number(process.env.STUB_QUIT_DELAY_MS ?? 0));
});

// `FILE.fail` holds how many more opens of FILE end at once, as a host that cannot open a session does.
const poison = `${transcript}.fail`;
if (flag !== -1 && fs.existsSync(poison)) {
  const left = Number(fs.readFileSync(poison, 'utf8') || 1) - 1;
  if (left > 0) fs.writeFileSync(poison, String(left));
  else fs.unlinkSync(poison);
  process.exit(2);
}
if (flag !== -1 && (await claim(transcript, true))) process.exit(0);
// STUB_WARNING=text is a warning, as when Light cannot watch Pi's loads.
if (process.env.STUB_WARNING) parentPort.postMessage({ type: 'warning', message: process.env.STUB_WARNING });
// STUB_PROGRESS=a,b reports those extension loads and then writes nothing until input; input `late` reports
// one more, silently.
const loads = process.env.STUB_PROGRESS?.split(',') ?? [];
for (const [i, name] of loads.entries()) parentPort.postMessage({ type: 'progress', index: i + 1, name });
if (!loads.length) say(`ready ${size()} argv=${JSON.stringify(argv)}`);
if (process.env.LIGHT_HOST_NOTICE) say(`notice ${process.env.LIGHT_HOST_NOTICE}`);
if (process.env.LIGHT_DRAFT_FILE && fs.existsSync(process.env.LIGHT_DRAFT_FILE)) {
  say(`draft ${JSON.parse(fs.readFileSync(process.env.LIGHT_DRAFT_FILE, 'utf8')).draft}`);
  fs.unlinkSync(process.env.LIGHT_DRAFT_FILE);
}
if (flag !== -1 && fs.existsSync(`${transcript}.crash`)) {
  fs.unlinkSync(`${transcript}.crash`);
  setTimeout(() => process.exit(2), 200);
} else state.renderer = 'awake';
if (fs.existsSync(transcript))
  say(`history ${JSON.stringify(fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean))}`);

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
      if (process.env.STUB_END_REASON) parentPort.postMessage({ type: 'end', reason: process.env.STUB_END_REASON });
      process.exit(Number(arg));
    } else if (command === 'activity') state.activity = arg;
    else if (command === 'burst') {
      process.stdout.write(`${'x'.repeat(Number(arg))}\n<burst-end>\n`);
      process.exit(0);
    } else if (command === 'late') parentPort.postMessage({ type: 'progress', index: 3, name: 'late' });
    else if (command === 'env') {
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
    } else if (command === 'working') state.working = true;
    else if (command === 'draft') state.draft = entered.slice('draft '.length);
    else if (command === 'done') state.working = false;
    else if (command === 'draw') setTimeout(() => say('[draw]'), Number(arg));
    else if (command === 'selfwake')
      setTimeout(() => {
        if (state.renderer !== 'napped') return;
        Object.assign(state, { renderer: 'awake', woke: reason });
        say('[self-woke]');
      }, Number(arg));
    else if (command === 'size') say(size());
    else if (command === 'flood') say(`${'x'.repeat(Number(arg))}<flood-end>`);
    else if (command === 'tick') {
      for (let n = 1; n <= Number(arg); n++) setTimeout(() => say(`tick ${n}`), n * 100);
      setTimeout(() => say('tick done'), (Number(arg) + 1) * 100);
    } else if (command === 'claim' || command === 'keep')
      claim(arg, false, command === 'keep').then(owner =>
        say(`verdict ${owner ? (owner.number ?? 'unnamed') : 'none'}`),
      );
    else {
      const text = `${command}${arg === undefined ? '' : ` ${arg}`}`;
      fs.appendFileSync(transcript, `${text}\n`);
      say(`echo:${text}`);
    }
  }
});
