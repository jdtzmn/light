// Stand-in for host/worker-session.mjs in broker tests: stub-host.mjs's line program as one worker of
// host/worker-host.mjs. It reports a relaunch argv that resumes a transcript file, which holds the
// echoed lines (so a session that has echoed nothing has no file to resume). Started with `--session FILE`, it
// first claims that file as Pi's host does, and ends quietly if another session has it.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

let naps = 0;
const state = { renderer: 'awake', activity: 'idle', redraws: 0, columns: workerData.columns, rows: workerData.rows };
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
  const reply = () =>
    parentPort.postMessage({
      type: 'reply',
      id: message.id,
      reply: { ok: true, renderer: state.renderer, activity: state.activity, reason: `stub ${op}`, woke: state.woke },
    });
  if (op === 'status' && process.env.STUB_STATUS_DELAY_MS) setTimeout(reply, Number(process.env.STUB_STATUS_DELAY_MS));
  else reply();
  if (op === 'quit' && !process.env.STUB_IGNORE_QUIT) setImmediate(() => process.exit(0));
});

if (flag !== -1 && (await claim(transcript, true))) process.exit(0);
// STUB_WARNING=text is a warning, as when Light cannot watch Pi's loads.
if (process.env.STUB_WARNING) parentPort.postMessage({ type: 'warning', message: process.env.STUB_WARNING });
// STUB_PROGRESS=a,b reports those extension loads and then writes nothing until input; input `late` reports
// one more, silently.
const loads = process.env.STUB_PROGRESS?.split(',') ?? [];
for (const [i, name] of loads.entries()) parentPort.postMessage({ type: 'progress', index: i + 1, name });
if (!loads.length) say(`ready ${size()} argv=${JSON.stringify(argv)}`);
if (fs.existsSync(transcript))
  say(`history ${JSON.stringify(fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean))}`);

let line = '';
process.stdin.on('data', chunk => {
  for (const char of chunk.toString('utf8')) {
    if (char !== '\r' && char !== '\n') {
      line += char;
      continue;
    }
    const [command, arg, reason] = line.split(' ');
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
    } else if (command === 'draw') setTimeout(() => say('[draw]'), Number(arg));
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
