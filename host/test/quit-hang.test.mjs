// Issue #177: Pi's own quit stops its TUI, then waits on extension handlers with no deadline. Light bounds it in
// every host model: it reports the quit, ends it past a deadline or on ^C, logs the phase and extension it hung on,
// and lets Pi finish its quit so the resume hint is the one a clean quit prints.
import assert from 'node:assert/strict';
import { connect } from 'node:net';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, launch, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { startWorkerHost } from './worker-helpers.mjs';

const fixture = name => new URL(`./fixtures/${name}.mjs`, import.meta.url).pathname;
const START = { ms: 60000 };

// The lines lightd would log for a dedicated host: its events stream.
function events(socket) {
  const lines = [];
  const stream = connect(socket, () => stream.write(`${JSON.stringify({ op: 'events' })}\n`));
  stream.setEncoding('utf8');
  let buffer = '';
  stream.on('data', chunk => {
    buffer += chunk;
    const parts = buffer.split('\n');
    buffer = parts.pop();
    lines.push(...parts.filter(Boolean).map(line => JSON.parse(line)));
  });
  stream.on('error', () => {});
  return {
    log: () => lines.flatMap(line => (line.log ? [line.log] : [])).join('\n'),
    end: () => lines.find(line => line.end)?.end,
    close: () => stream.destroy(),
  };
}

// One host model: start a session, read its status, its exit code and what the host logged about it.
async function model(name, t) {
  if (name === 'dedicated') {
    return {
      async start(_id, slot) {
        const live = launch(slot);
        t.after(() => live.tty.dispose());
        const stream = await eventually(
          'control socket',
          async () => {
            try {
              await live.request('status');
              return events(live.socket);
            } catch {
              return undefined;
            }
          },
          START,
        );
        t.after(() => stream.close());
        return {
          tty: live.tty,
          status: () => live.request('status'),
          exit: async () => (await live.tty.waitForExit(START)).exitCode,
          log: stream.log,
          // The reason lightd logs with the ended session (#179): its events stream says it before the host exits.
          reason: stream.end,
        };
      },
    };
  }
  const host = name === 'shared' ? await startSharedHost() : await startWorkerHost();
  t.after(() => host.dispose());
  return {
    async start(id, slot) {
      const tty = await host.spawn(id, slot);
      t.after(() => tty.dispose());
      return {
        tty,
        status: () => host.call({ op: 'status', session: id }),
        exit: async () => (await tty.waitForExit(START)).exitCode,
        log: () => host.stderr(),
        // The reason lightd logs with the ended session (#179): the exit report says it.
        reason: () => tty.waitForExit(START).then(exit => exit.reason),
      };
    },
  };
}

// The command Pi prints under "To resume this session:", unwrapped.
function resumeHint(screen) {
  const rows = screen.rows.map(row => row.trimEnd());
  const start = rows.findIndex(row => row.includes('To resume this session:'));
  if (start === -1) return undefined;
  const command = [];
  for (const row of rows.slice(start + 1)) {
    if (!row) break;
    command.push(row);
  }
  // Where it starts depends on where Pi's last frame left the cursor.
  return command.join('').trim();
}

async function answered(session, slot) {
  await session.tty.waitForScreen('ready', screen => has(screen, 'FIXTURE-READY'), START);
  await typeAndSubmit(session.tty, 'fixture fast m1');
  await slot.waitForProviderEvent(event => event.type === 'completed', 'completed', START);
}

// The hint reaches the client's terminal on its own connection, which can trail the exit report.
const hinted = tty =>
  eventually('Pi to print its resume hint', () => resumeHint(tty.screen()), {
    ms: 10000,
    diagnostic: () => JSON.stringify(tty.screen().rows),
  });

const quitTwice = async tty => {
  tty.write('\x03');
  await sleep(100);
  tty.write('\x03');
};

for (const name of ['shared', 'worker', 'dedicated']) {
  test(`quit-hang/${name}: a quit stuck on agent_end is ended past its deadline, naming the phase`, {
    timeout: 180000,
  }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const host = await model(name, t);
    const slot = sandbox.session('deadline');
    const session = await host.start('deadline', {
      ...slot,
      args: [...slot.args, '--extension', fixture('hang-agent-end')],
      env: { ...slot.env, LIGHT_QUIT_TIMEOUT: '1000' },
    });
    await answered(session, slot);
    await quitTwice(session.tty);
    assert.equal(await session.exit(), 1, 'a quit Light ended exits 1, as light kill does');
    const line = new RegExp(
      `Pi's quit did not finish in 1s: the agent run never settled after its abort, waiting on agent_end in ${fixture('hang-agent-end')}; ending it`,
    );
    const why = new RegExp(`^${line.source.replace(/; ending it$/, '')}$`);
    await eventually('the log line', async () => line.test(session.log()), { ms: 10000, diagnostic: session.log });
    await eventually('the end reason', async () => why.test((await session.reason()) ?? ''), { ms: 10000 });
    await hinted(session.tty);
  });

  test(`quit-hang/${name}: ^C ends a quit stuck on session_shutdown, with the hint a clean quit prints`, {
    timeout: 180000,
  }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const host = await model(name, t);
    const slot = sandbox.session('interrupt');
    const session = await host.start('interrupt', {
      ...slot,
      args: [...slot.args, '--extension', fixture('hang-shutdown')],
      // Only ^C may end this one.
      env: { ...slot.env, LIGHT_QUIT_TIMEOUT: '600000' },
    });
    await answered(session, slot);
    session.tty.write('\x04');
    await eventually(
      'quitting status',
      async () => {
        const status = await session.status();
        return status.renderer === 'stopped' && status.activity === 'quitting' && status;
      },
      { ms: 10000 },
    );
    // Pi swallows input while it drains the terminal; plain Pi's ^C works once its TUI has stopped, and so does this.
    const exited = session.exit();
    let done = false;
    void exited.finally(() => (done = true));
    while (!done) {
      try {
        session.tty.write('\x03');
      } catch {}
      await sleep(300);
    }
    assert.equal(await exited, 130, 'a quit ended by ^C exits as SIGINT would');
    // The fixture provider handles session_shutdown too, and Pi does not say which handler is running.
    const line = new RegExp(
      `\\^C while Pi quit: session_shutdown never returned, waiting on session_shutdown in one of [^;]*${fixture('hang-shutdown')}; ending it`,
    );
    const why = new RegExp(`^${line.source.replace(/; ending it$/, '')}$`);
    await eventually('the log line', async () => line.test(session.log()), { ms: 10000, diagnostic: session.log });
    await eventually('the end reason', async () => why.test((await session.reason()) ?? ''), { ms: 10000 });
    const forced = await hinted(session.tty);

    // The same session again, without the extension that hangs: its clean quit prints the same hint.
    const again = await host.start('clean', slot);
    await again.tty.waitForScreen('ready', screen => has(screen, 'FIXTURE-READY'), START);
    again.tty.write('\x04');
    assert.equal(await again.exit(), 0);
    assert.equal(forced, await hinted(again.tty));
  });
}
