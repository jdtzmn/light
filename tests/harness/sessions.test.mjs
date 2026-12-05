// Real Pi 1.7.0 through `light` and stock `pi` in one throwaway HOME: hosted sessions live where stock Pi
// keeps them, so -c, -r and --session see both, and one session file never has two hosted writers (#43).
// Needs target/debug/light and lightd (cargo build); LIGHT_TEST_MODELS picks the host models.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { model, provider } from '../fixtures/provider.mjs';
import { eventually, fixture, hostScripts, readJsonl, repo, stockPi } from './sandbox.mjs';
import { terminal, typeAndSubmit } from './terminal.mjs';

const exec = promisify(execFile);
const light = resolve(process.env.LIGHT_TEST_LIGHT ?? join(repo, 'target/debug/light'));
const models = (process.env.LIGHT_TEST_MODELS ?? 'dedicated,worker,shared').split(',');
// Pi takes seconds to start on a loaded machine.
const slow = { ms: 60000 };

function world(t, hostModel, extraEnv = {}, settings = {}) {
  const root = mkdtempSync('/tmp/light-s-');
  const home = join(root, 'home');
  const agent = join(home, '.pi/agent');
  const project = join(root, 'project');
  const control = join(root, 'control');
  for (const path of [agent, project, control, join(root, 'tmp')]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // Pi's own defaults (no --session-dir, no PI_CODING_AGENT_DIR): sessions go to ~/.pi/agent/sessions.
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      extensions: [fixture],
      quietStartup: true,
      ...settings,
    }),
  );
  const env = {
    HOME: home,
    TMPDIR: join(root, 'tmp'),
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    SHELL: '/bin/sh',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TZ: 'UTC',
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TEST_CONTROL: control,
    // `light` starts its own lightd on this socket, as it would for the user.
    LIGHT_SOCKET: join(root, 'light.sock'),
    LIGHT_NODE: process.execPath,
    LIGHT_HOST_MODEL: hostModel,
    ...hostScripts,
    ...extraEnv,
  };
  const ttys = [];
  const open = (command, args) => {
    const tty = terminal(command, args, { cwd: project, env });
    ttys.push(tty);
    return tty;
  };
  const run = async (...args) => (await exec(light, args, { env, cwd: project, timeout: 20000 })).stdout;
  const list = async () => JSON.parse(await run('ls', '--json')).sessions;
  t.after(async () => {
    const errors = [];
    try {
      for (const tty of ttys) await tty.dispose();
      const sessions = await list().catch(() => []);
      for (const { id } of sessions) await run('kill', id).catch(error => errors.push(error));
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
    if (errors.length) throw new AggregateError(errors, 'teardown could not kill every session');
  });
  return {
    root,
    run,
    list,
    light: args => open(light, args),
    pi: args => open(process.execPath, [stockPi, ...args]),
    files: () =>
      readdirSync(join(agent, 'sessions'), { recursive: true })
        .filter(name => name.endsWith('.jsonl'))
        .map(name => join(agent, 'sessions', name)),
    // lightd exits 3 s after its last session if no client connects meanwhile, and leaves its socket refusing.
    async stopped() {
      await eventually(
        'lightd idle exit',
        async () => {
          await sleep(3500);
          return new Promise(done => {
            const socket = connect(env.LIGHT_SOCKET, () => {
              socket.end();
              done(false);
            });
            socket.on('error', error => done(error.code === 'ECONNREFUSED' || error.code === 'ENOENT'));
          });
        },
        slow,
      );
    },
  };
}

const shows = (tty, text, what = text) =>
  tty.waitForScreen(what, screen => screen.rows.some(row => row.includes(text)), slow);
const ready = tty => shows(tty, 'FIXTURE-READY', 'Pi ready');

async function say(tty, marker) {
  await ready(tty);
  await typeAndSubmit(tty, `fixture fast ${marker}`);
  await shows(tty, `${marker}-complete`);
}

async function quit(tty) {
  await ready(tty);
  tty.write('/quit\r');
  assert.deepEqual(await tty.waitForExit(), { exitCode: 0, signal: 0 });
}

function prompts(file) {
  const entries = readJsonl(file);
  // Every entry written once: a second writer would repeat or interleave them.
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length, `duplicate entries in ${file}`);
  return entries
    .filter(entry => entry.message?.role === 'user')
    .map(({ message: { content } }) => (typeof content === 'string' ? content : content[0].text));
}

// Every way a user ends Pi prints how to resume as its last bytes (#52), the way stock Pi does for the same session.
const quits = { '/quit': '/quit\r', 'Ctrl+D': '\x04', 'double Ctrl+C': '\x03\x03' };

// The last two non-empty rows above the cursor once the terminal exits, where the shell's prompt comes next: the
// resume hint and its command.
async function quitWith(tty, keys) {
  await ready(tty);
  tty.write(keys);
  assert.deepEqual(await tty.waitForExit(slow), { exitCode: 0, signal: 0 });
  const { rows, cursor } = tty.screen();
  return rows
    .slice(0, cursor[1])
    .map(row => row.trimEnd())
    .filter(Boolean)
    .slice(-2);
}

for (const hostModel of models) {
  for (const [name, keys] of Object.entries(quits)) {
    test(`${hostModel}: ${name} prints how to resume the session, as stock pi does`, async t => {
      const w = world(t, hostModel);
      const tty = w.light([]);
      await say(tty, 'Bye');
      const hosted = await quitWith(tty, keys);
      const [file] = w.files();
      const { id } = readJsonl(file)[0];
      const stock = await quitWith(w.pi(['--session', id]), keys);
      assert.equal(stock[1], `pi --session ${id}`);
      assert.deepEqual(hosted, stock);
    });
  }

  test(`${hostModel}: detaching leaves the shell's cursor below Pi's UI (#63)`, async t => {
    const w = world(t, hostModel, {}, { tuiMode: 'regular' });
    const tty = w.light([]);
    await say(tty, 'Away');
    tty.write('\x1cd');
    assert.deepEqual(await tty.waitForExit(slow), { exitCode: 0, signal: 0 });
    const { rows, cursor } = tty.screen();
    const last = rows.findLastIndex(row => row.trim());
    assert.ok(cursor[1] > last, `cursor on row ${cursor[1]}, Pi's last content on row ${last}`);

    // Pi's idea of where its cursor is went stale; the next attach redraws all of it, once.
    const back = w.light(['attach', '1']);
    await shows(back, 'Away-complete');
    await ready(back);
    const screen = back.screen();
    assert.equal(screen.rows.filter(row => row.includes('Away-complete')).length, 1, screen.rows.join('\n'));
    back.write('/quit\r');
    assert.deepEqual(await back.waitForExit(slow), { exitCode: 0, signal: 0 });
  });

  test(`${hostModel}: light -c continues the last session and light -r resumes it`, async t => {
    const w = world(t, hostModel);
    let tty = w.light([]);
    await say(tty, 'One');
    await quit(tty);
    const [file] = w.files();
    assert.ok(file, 'the session is in ~/.pi/agent/sessions');
    assert.ok(!existsSync(join(w.root, 'storage')), 'nothing beside the socket holds history');

    tty = w.light(['-c']);
    await shows(tty, 'One-complete');
    await say(tty, 'Two');
    await quit(tty);

    tty = w.light(['-r']);
    await shows(tty, 'Resume Session');
    await shows(tty, 'fixture fast One');
    tty.write('\r');
    await shows(tty, 'Two-complete');
    await quit(tty);
    assert.deepEqual(w.files(), [file]);
    assert.deepEqual(prompts(file), ['fixture fast One', 'fixture fast Two']);
  });

  test(`${hostModel}: stock pi and light continue each other's sessions`, async t => {
    const w = world(t, hostModel);
    let tty = w.pi([]);
    await say(tty, 'Three');
    await quit(tty);
    tty = w.light(['-c']);
    await shows(tty, 'Three-complete');
    await say(tty, 'Four');
    await quit(tty);
    tty = w.pi(['-c']);
    await shows(tty, 'Four-complete');
    await quit(tty);
    const [file, ...others] = w.files();
    assert.deepEqual(others, []);
    assert.deepEqual(prompts(file), ['fixture fast Three', 'fixture fast Four']);
  });

  test(`${hostModel}: light --session opens that session file`, async t => {
    const w = world(t, hostModel);
    let tty = w.pi([]);
    await say(tty, 'Five');
    await quit(tty);
    const [file] = w.files();
    // A later session, which -c would pick.
    tty = w.light([]);
    await say(tty, 'Six');
    await quit(tty);
    tty = w.light(['--session', file]);
    await shows(tty, 'Five-complete');
    assert.ok(!tty.screen().rows.some(row => row.includes('Six-complete')));
    await quit(tty);
  });

  // A shared session's forced quit is a message to its shard, which a blocked shard never reads.
  const blocksShard = hostModel === 'shared' && 'a busy Pi blocks its whole shard';
  test(`${hostModel}: light kill forces a Pi that will not quit and reports it`, { skip: blocksShard }, async t => {
    const w = world(t, hostModel, { PI_TEST_SHUTDOWN: 'hang' });
    await ready(w.light([]));
    const [{ id }] = await w.list();
    const start = performance.now();
    // lightd forces the quit after 5 s; the client used to give up first.
    const reply = JSON.parse(await w.run('kill', id));
    assert.equal(reply.forced, true, JSON.stringify(reply));
    assert.ok(performance.now() - start >= 4900, `forced only after the quit timeout: ${performance.now() - start}ms`);
    assert.deepEqual(await w.list(), []);
  });

  test(`${hostModel}: history survives a lightd restart`, async t => {
    const w = world(t, hostModel);
    let tty = w.light([]);
    await say(tty, 'Seven');
    await quit(tty);
    await w.stopped();
    tty = w.light(['-c']);
    await shows(tty, 'Seven-complete');
    await quit(tty);
  });

  test(`${hostModel}: opening a session that is open in light joins it instead of writing it twice`, async t => {
    const w = world(t, hostModel);
    const first = w.light([]);
    await say(first, 'Eight');
    const [file] = w.files();
    const before = readJsonl(file).length;

    // -c with a flag the running session cannot take: the client joins session 1 and says so.
    const second = w.light(['-c', '--thinking', 'off']);
    assert.deepEqual(await first.waitForExit(), { exitCode: 0, signal: 0 });
    await shows(second, 'Eight-complete');
    await shows(second, 'this session was already open in light session 1');
    await say(second, 'Nine');
    // The joining session added nothing of its own (no thinking level, no model): only the turn taken in it.
    const kinds = readJsonl(file)
      .slice(before)
      .map(entry => entry.message?.role ?? entry.type);
    assert.deepEqual(kinds, ['user', 'assistant']);
    // The joining host exits on its own once lightd answers its claim.
    await eventually('one session', async () => (await w.list()).length === 1, slow);

    // --session and the -r picker join it too.
    const third = w.light(['--session', file]);
    assert.deepEqual(await second.waitForExit(), { exitCode: 0, signal: 0 });
    await shows(third, 'Nine-complete');
    const fourth = w.light(['-r']);
    await shows(fourth, 'Resume Session');
    await shows(fourth, 'fixture fast Eight');
    fourth.write('\r');
    assert.deepEqual(await third.waitForExit(), { exitCode: 0, signal: 0 });
    await shows(fourth, 'Nine-complete');
    await eventually('one session', async () => (await w.list()).length === 1, slow);

    // A running session cannot /resume onto it.
    const other = w.light([]);
    await ready(other);
    other.write('/resume\r');
    await shows(other, 'Resume Session');
    await shows(other, 'fixture fast Eight');
    other.write('\r');
    await shows(other, 'that session is open in light session 1');
    assert.equal((await w.list()).length, 2);
    await quit(other);

    await say(fourth, 'Ten');
    await quit(fourth);
    assert.deepEqual(w.files(), [file]);
    assert.deepEqual(prompts(file), ['fixture fast Eight', 'fixture fast Nine', 'fixture fast Ten']);
  });
}
