// Stand-in for host/shared-session.mjs in broker tests: stub-session.mjs's line program as one session of
// host/shared-host.mjs. The host routes process.stdin/stdout/env/cwd/exit to the calling session, so this
// reads like the worker stub; control requests arrive through dispatch instead of parentPort, and claims leave
// through session.claim.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export default function setup() {
  return session => {
    const state = { renderer: 'starting', activity: 'idle', redraws: 0 };
    let naps = 0;
    let received = 0;
    const size = () => `size ${process.stdout.columns}x${process.stdout.rows}`;
    const say = line => process.stdout.write(`${line}\r\n`);

    const argv = session.args;
    // Ends before the broker attaches, as a session whose Pi fails to start does.
    if (argv.includes('--exit-at-start')) process.exit(3);
    const flag = argv.indexOf('--session');
    const transcript =
      flag === -1
        ? path.join(process.env.PI_CODING_AGENT_SESSION_DIR ?? process.cwd(), `stub-${randomUUID()}.jsonl`)
        : argv[flag + 1];
    const args = flag === -1 ? argv : argv.filter((_, index) => index !== flag && index !== flag + 1);
    session.report(transcript, [...args, '--session', transcript]);
    // `FILE.fail` holds how many more opens of FILE end at once, as a host that cannot open a session does.
    const poison = `${transcript}.fail`;
    if (flag !== -1 && fs.existsSync(poison)) {
      const left = Number(fs.readFileSync(poison, 'utf8') || 1) - 1;
      if (left > 0) fs.writeFileSync(poison, String(left));
      else fs.unlinkSync(poison);
      process.exit(2);
    }
    process.stdout.on('resize', () => say(size()));

    const verdicts = new Map();
    const claim = (file, attach, keep = false) =>
      new Promise(resolve => {
        const serial = verdicts.size + 1;
        verdicts.set(serial, resolve);
        session.claim({ serial, file, attach, keep });
      });
    // STUB_EVICT_MS: moves out by itself that long after it has history in this host, as one that keeps freezing its
    // shared host does. No input is behind it, so the session stays as idle as it was. It feeds its activity as Pi's
    // hosts do: lightd would read the output of one that does not, the host's own notice of the move included.
    let evicting;
    const evictLater = () => {
      const ms = process.env.STUB_EVICT_MS;
      if (!ms || evicting || !fs.existsSync(transcript)) return;
      const idle = { turn: false, tools: 0, background: 0, tasks: 0, dialog: false, starting: false, ui: false };
      session.activity({ v: 1, epoch: Date.now(), seq: 1, ...idle, errors: 0, errored: false });
      evicting = setTimeout(() => session.move('light moved this session to its own process: again'), Number(ms));
    };
    const start = async () => {
      if (flag !== -1 && (await claim(transcript, true))) process.exit(0);
      // STUB_PROGRESS=a,b reports those extension loads and then writes nothing until input; input `late`
      // reports one more, silently.
      const loads = process.env.STUB_PROGRESS?.split(',') ?? [];
      for (const [i, name] of loads.entries()) session.progress({ index: i + 1, name });
      if (flag !== -1 && fs.existsSync(`${transcript}.crash`)) {
        fs.unlinkSync(`${transcript}.crash`);
        return setTimeout(() => process.exit(2), 200);
      }
      state.renderer = 'awake';
      if (!loads.length) say(`ready ${size()} argv=${JSON.stringify(argv)}`);
      if (session.notice) say(`notice ${session.notice}`);
      if (session.draft && fs.existsSync(session.draft)) {
        say(`draft ${JSON.parse(fs.readFileSync(session.draft, 'utf8')).draft}`);
        fs.unlinkSync(session.draft);
      }
      if (fs.existsSync(transcript))
        say(`history ${JSON.stringify(fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean))}`);
      evictLater();
    };
    void start();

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
          if (process.env.STUB_END_REASON) session.endReason = process.env.STUB_END_REASON;
          process.exit(Number(arg));
        } else if (command === 'activity') state.activity = arg;
        else if (command === 'burst') {
          process.stdout.write(`${'x'.repeat(Number(arg))}\n<burst-end>\n`);
          process.exit(0);
        } else if (command === 'late') session.progress({ index: 3, name: 'late' });
        else if (command === 'block') {
          // Holds the host's one event loop for `arg` ms, as a session loading its extensions does.
          say('blocking');
          const end = Date.now() + Number(arg);
          while (Date.now() < end);
        } else if (command === 'env') {
          const env = Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) =>
                key.startsWith('LIGHT_') ||
                key.startsWith('STUB_') ||
                key === 'OSC7577_TOKEN' ||
                key === 'PI_CODING_AGENT_SESSION_DIR' ||
                key === 'NODE_OPTIONS',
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
        else if (command === 'spin') {
          // Holds the shard's event loop, as a session doing synchronous work would.
          const end = Date.now() + Number(arg);
          while (Date.now() < end);
          say('spun');
        } else if (command === 'move') session.move(`light moved this session to its own process: ${arg}`);
        // Asks to move, then ends by itself before lightd can quit it.
        else if (command === 'move-exit') {
          session.move('light moved this session to its own process: leaving');
          process.exit(Number(arg));
        } else if (command === 'restart') session.restart(`light restarted this session: ${arg}`);
        else if (command === 'working') state.working = true;
        else if (command === 'draft') state.draft = entered.slice('draft '.length);
        else if (command === 'done') state.working = false;
        else if (command === 'restart-exit') {
          session.restart('light restarted this session: leaving');
          process.exit(Number(arg));
        } else if (command === 'flood') say(`${'x'.repeat(Number(arg))}<flood-end>`);
        else if (command === 'tick') {
          for (let n = 1; n <= Number(arg); n++) setTimeout(() => say(`tick ${n}`), n * 100);
          setTimeout(() => say('tick done'), (Number(arg) + 1) * 100);
        } else if (command === 'claim' || command === 'keep')
          claim(arg, false, command === 'keep').then(owner => say(`verdict ${owner?.number ?? 'none'}`));
        else {
          const text = `${command}${arg === undefined ? '' : ` ${arg}`}`;
          fs.appendFileSync(transcript, `${text}\n`);
          say(`echo:${text}`);
          evictLater();
        }
      }
    });

    // The answer to lightd's idle probe: `working` makes the session busy until `done`, and a session with no
    // transcript yet has no file to reopen from.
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

    let lost = false;
    return {
      dispatch(op, request) {
        if (op === 'claimed') verdicts.get(request.serial)?.(request.owner);
        if (op === 'notice') state.notice = request.text;
        // Holds the host mid-request, which no cut-off may interrupt; `later` in a continuation, as Pi's controller
        // runs its requests, and `after` in a microtask once the dispatch has answered, before the reply is written.
        const spin = () => {
          for (const end = Date.now() + request.ms; Date.now() < end; );
        };
        if (op === 'spin' && request.after) {
          queueMicrotask(spin);
          return { ok: true, renderer: state.renderer, activity: state.activity, reason: 'stub spin' };
        }
        if (op === 'spin' && request.later)
          return Promise.resolve()
            .then(spin)
            .then(() => ({ ok: true, renderer: state.renderer, activity: state.activity, reason: 'stub spin' }));
        if (op === 'spin') spin();
        if (op === 'redraw' || op === 'wake' || op === 'nap') state.woke = undefined;
        if (op === 'redraw') {
          state.renderer = 'awake';
          say(`[redraw ${++state.redraws}] ${size()}${state.notice ? ` notice=${state.notice}` : ''}`);
          state.notice = undefined;
        } else if (op === 'nap' && naps++ < Number(process.env.STUB_DEFER_NAPS ?? 0)) {
          say('[nap deferred]');
          return { ok: false, reason: 'waiting for terminal UI' };
        } else if (op === 'nap') {
          state.renderer = 'napped';
        } else if (op === 'wake') {
          state.renderer = 'awake';
          say('[woke]');
        }
        // STUB_HANG_ON_QUIT, a file it makes first, blocks the whole host without spinning, so it answers nothing
        // more, not even the kill after the quit.
        if (op === 'quit' && process.env.STUB_HANG_ON_QUIT) {
          fs.writeFileSync(process.env.STUB_HANG_ON_QUIT, '');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        // STUB_LOSE_GONE: after the lost answer, the host process says the session is gone, as a real one does.
        if (op === 'relocate' && lost && process.env.STUB_LOSE_GONE)
          return { ok: false, gone: true, renderer: 'exited', reason: 'unknown session' };
        // STUB_LOSE_BUSY: after the lost answer, re-asks are refused as busy (a host that lies about having quit).
        if (op === 'relocate' && lost && process.env.STUB_LOSE_BUSY) return { ok: false, reason: 'a turn is running' };
        // STUB_BIG_BUSY: a refusal whose reason is far over what lightd reads.
        if (op === 'relocate' && process.env.STUB_BIG_BUSY) return { ok: false, reason: 'x'.repeat(9000) };
        const answer =
          op === 'relocate'
            ? process.env.STUB_NO_RELOCATE
              ? { ok: false, reason: 'unknown op relocate' }
              : relocation(request)
            : {};
        if (answer.committed && process.env.STUB_BIG_RESUME) answer.resume.args.push('x'.repeat(5000));
        if (answer.committed && request.hibernate)
          fs.writeFileSync(
            request.hibernate,
            JSON.stringify({ draft: state.draft ?? '', frame: ['stub frame', `saved ${state.draft ?? ''}`] }),
            { mode: 0o600 },
          );
        if (answer.committed) session.relocated?.(answer.resume);
        // STUB_LOSE_ANSWER: the host commits and exits, and its answer never arrives.
        if (answer.committed && process.env.STUB_LOSE_ANSWER) {
          lost = true;
          setTimeout(() => process.exit(0), Math.max(Number(process.env.STUB_LOSE_ANSWER), 100) || 100);
          return new Promise(() => {});
        }
        if ((op === 'quit' && !process.env.STUB_IGNORE_QUIT) || answer.committed)
          setTimeout(() => process.exit(0), Number(process.env.STUB_QUIT_DELAY_MS ?? 0));
        else if (op === 'quit') say('quit ignored');
        const reply = {
          ok: true,
          renderer: state.renderer,
          activity: state.activity,
          reason: `stub ${op}`,
          woke: state.woke,
          ...answer,
        };
        // STUB_RELOCATE_DELAY_MS holds a `relocate` reply that is not a commit for that long.
        if (op === 'relocate' && process.env.STUB_RELOCATE_DELAY_MS && !answer.committed)
          return new Promise(resolve => setTimeout(resolve, Number(process.env.STUB_RELOCATE_DELAY_MS), reply));
        if (op === 'status' && process.env.STUB_STATUS_DELAY_MS)
          return new Promise(resolve => setTimeout(resolve, Number(process.env.STUB_STATUS_DELAY_MS), reply));
        return reply;
      },
    };
  };
}
