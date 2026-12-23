// Stand-in for host/shared-session.mjs in broker tests: stub-session.mjs's line program as one session of
// host/shared-host.mjs. The host routes process.stdin/stdout/env/cwd/exit to the calling session, so this
// reads like the worker stub; control requests arrive through dispatch instead of parentPort, and claims leave
// through session.claim.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export default function setup() {
  return session => {
    const state = { renderer: 'awake', activity: 'idle', redraws: 0 };
    let naps = 0;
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
    process.stdout.on('resize', () => say(size()));

    const verdicts = new Map();
    const claim = (file, attach, keep = false) =>
      new Promise(resolve => {
        const serial = verdicts.size + 1;
        verdicts.set(serial, resolve);
        session.claim({ serial, file, attach, keep });
      });
    const start = async () => {
      if (flag !== -1 && (await claim(transcript, true))) process.exit(0);
      // STUB_PROGRESS=a,b reports those extension loads and then writes nothing until input; input `late`
      // reports one more, silently.
      const loads = process.env.STUB_PROGRESS?.split(',') ?? [];
      for (const [i, name] of loads.entries()) session.progress({ index: i + 1, name });
      if (!loads.length) say(`ready ${size()} argv=${JSON.stringify(argv)}`);
      if (session.notice) say(`notice ${session.notice}`);
      if (fs.existsSync(transcript))
        say(`history ${JSON.stringify(fs.readFileSync(transcript, 'utf8').split('\n').filter(Boolean))}`);
    };
    void start();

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
        }
      }
    });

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
        if (op === 'quit' && !process.env.STUB_IGNORE_QUIT) setImmediate(() => process.exit(0));
        else if (op === 'quit') say('quit ignored');
        const reply = {
          ok: true,
          renderer: state.renderer,
          activity: state.activity,
          reason: `stub ${op}`,
          woke: state.woke,
        };
        if (op === 'status' && process.env.STUB_STATUS_DELAY_MS)
          return new Promise(resolve => setTimeout(resolve, Number(process.env.STUB_STATUS_DELAY_MS), reply));
        return reply;
      },
    };
  };
}
