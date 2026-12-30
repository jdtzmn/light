// Real Pi 1.11.0 through `light` and stock `pi` in one throwaway HOME: hosted sessions live where stock Pi
// keeps them, so -c, -r and --session see both, and one session file never has two hosted writers (#43).
// Needs target/debug/light and lightd (cargo build); LIGHT_TEST_MODELS picks the host models.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { promisify } from 'node:util';
import { syntheticId, writeSyntheticHistory } from '../fixtures/history.mjs';
import { model, provider } from '../fixtures/provider.mjs';
import { eventually, fixture, hostScripts, readJsonl, repo, stockPi } from './sandbox.mjs';
import { terminal, typeAndSubmit } from './terminal.mjs';

const exec = promisify(execFile);
const light = resolve(process.env.LIGHT_TEST_LIGHT ?? join(repo, 'target/debug/light'));
const models = (process.env.LIGHT_TEST_MODELS ?? 'dedicated,worker,shared').split(',');
// Pi takes seconds to start on a loaded machine.
const slow = { ms: 60000 };

// extraEnv may depend on the world's root; a null in it removes that variable.
function world(t, hostModel, extraEnv = {}) {
  const root = mkdtempSync('/tmp/light-s-');
  if (typeof extraEnv === 'function') extraEnv = extraEnv(root);
  const home = join(root, 'home');
  const agent = join(home, '.pi/agent');
  const project = join(root, 'project');
  const control = join(root, 'control');
  for (const path of [agent, project, control, join(root, 'tmp')]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // Pi's own defaults (no --session-dir, no PI_CODING_AGENT_DIR): sessions go to ~/.pi/agent/sessions.
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({ defaultProvider: provider, defaultModel: model, extensions: [fixture], quietStartup: true }),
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
  for (const [key, value] of Object.entries(extraEnv)) if (value === null) delete env[key];
  const ttys = [];
  const open = (command, args, moreEnv = {}) => {
    const tty = terminal(command, args, { cwd: project, env: { ...env, ...moreEnv } });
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
    env,
    open,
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

const resumeToken = 'synthetic-resume-token';

// What the terminal has been told of how to resume its pane (OSC 7577), each report checked as a terminal checks it:
// the program, its arguments and the directory, or 'clear'.
function resumes(tty) {
  return tty.resumeReports().map(report => {
    const [body, mac] = report.split(':mac=');
    assert.equal(mac, createHash('sha256').update(`${body}:${resumeToken}`).digest('hex'));
    const keys = Object.fromEntries(body.split(':').map(pair => [pair.split('=', 1)[0], pair.replace(/^[a-z]+=/, '')]));
    assert.equal(Number(keys.pid), tty.pid, 'the process in the terminal');
    assert.ok(Math.abs(Date.now() / 1000 - keys.time) < 600, `time ${keys.time}`);
    if (keys.clear) return 'clear';
    const text = base64 => Buffer.from(base64, 'base64').toString();
    const [program, ...args] = keys.argv.split(',').map(text);
    return { program, args, cwd: text(keys.cwd) };
  });
}
const resumed = (tty, count) =>
  eventually(`${count} resume reports`, () => resumes(tty).length >= count && resumes(tty), {
    ...slow,
    diagnostic: () => JSON.stringify(resumes(tty)),
  });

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
  test(`${hostModel}: a blurred pane stays live while its agent works, then naps and wakes to a long session's answer`, async t => {
    // A quiet period short enough to see; the default is a minute.
    const w = world(t, hostModel, { LIGHT_NAP_IDLE_MS: '500' });
    const session = join(w.root, 'focus.jsonl');
    writeSyntheticHistory(session, {
      cwd: join(w.root, 'project'),
      id: syntheticId(hostModel, 'focus'),
      bytes: 1024 ** 2,
    });
    const tty = w.light(['--session', session, '--tui-mode', 'fullscreen']);
    await ready(tty);
    const [{ id }] = await w.list();
    const status = async () => JSON.parse(await w.run('status', id));
    await typeAndSubmit(tty, 'fixture park FocusWake');
    await shows(tty, 'FocusWake-chunk1');

    // Focus belongs to another pane. This one is mid-reply, so it keeps drawing: no nap, however long the blur.
    tty.write('\x1b[O');
    await sleep(3000);
    assert.equal((await status()).renderer, 'awake', 'a blurred pane with a working agent never naps');
    writeFileSync(join(w.root, 'control', 'release-FocusWake'), '');
    await shows(tty, 'FocusWake-complete');
    assert.equal((await status()).renderer, 'awake');

    // Once the reply is over and the pane quiet, it naps, focused or not.
    await eventually('nap once quiet', async () => (await status()).renderer === 'napped', slow);
    tty.write('\x1b[I');
    await sleep(1000);
    assert.equal((await status()).renderer, 'napped', 'focus does not wake a napped pane');

    // The napped pane already shows the answer and the PTY is silent, so the first output after input is the wake's frame.
    let painted;
    const complete = screen => screen.rows.some(row => row.includes('FocusWake-complete'));
    assert.ok(complete(tty.screen()), 'the napped pane holds the answer');
    const typed = performance.now();
    const stop = tty.observe(() => {
      painted ??= performance.now();
    });
    try {
      // Escape does nothing at an idle prompt, but it is input.
      tty.write('\x1b');
      await eventually('awake', async () => (await status()).renderer === 'awake', slow);
      await eventually('the awake frame', () => painted !== undefined, slow);
    } finally {
      stop();
    }
    t.diagnostic(`1 MiB history, input to first awake frame: ${(painted - typed).toFixed(0)} ms`);
    tty.write('/quit\r');
    assert.deepEqual(await tty.waitForExit(slow), { exitCode: 0, signal: 0 });
  });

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

  test(`${hostModel}: the terminal hears how to resume the session as stock pi would have it`, async t => {
    for (const target of ['pi', 'light']) {
      const w = world(t, hostModel, { OSC7577_TOKEN: resumeToken });
      const tty = w[target]([]);
      await ready(tty);
      assert.deepEqual(resumes(tty), [], 'a session without a message has no file to resume');
      await say(tty, 'One');
      await resumed(tty, 1);
      const [first] = w.files();
      tty.write('/new\r');
      await resumed(tty, 2);
      await say(tty, 'Two');
      await resumed(tty, 3);
      tty.write('/clone\r');
      await resumed(tty, 4);
      await shows(tty, 'Cloned to new session');
      tty.write('/resume\r');
      await shows(tty, 'Resume Session');
      tty.write('fixture fast One');
      await shows(tty, '› fixture fast One', 'the first session selected');
      tty.write('\r');
      await shows(tty, 'One-complete');
      await resumed(tty, 5);
      await quit(tty);
      const reports = resumes(tty);
      const ids = [...new Set(reports.filter(report => report.args).map(report => report.args[1]))];
      assert.equal(ids[0], readJsonl(first)[0].id);
      assert.deepEqual(
        [...ids].sort(),
        w
          .files()
          .map(file => readJsonl(file)[0].id)
          .sort(),
      );
      const cwd = realpathSync(join(w.root, 'project'));
      const session = n => ({ program: target, args: ['--session', ids[n]], cwd });
      assert.deepEqual(reports, [session(0), 'clear', session(1), session(2), session(0), 'clear'], target);
    }
  });

  test(`${hostModel}: the resume command keeps the directories and restrictions stock pi keeps`, async t => {
    const w = world(t, hostModel, { OSC7577_TOKEN: resumeToken });
    const agent = join(w.root, 'agent');
    cpSync(join(w.root, 'home/.pi/agent'), agent, { recursive: true });
    const sessions = join(w.root, 'sessions');
    const flags = ['-t', 'read,grep', '--no-skills', '--append-system-prompt', "it's\u00e9"];
    let tty = w.pi(['--agent-dir', agent, '--session-dir', sessions]);
    await say(tty, 'Kept');
    await quit(tty);
    const [name] = readdirSync(sessions);
    const outside = join(w.root, 'outside.jsonl');
    copyFileSync(join(sessions, name), outside);
    const { id } = readJsonl(outside)[0];
    for (const [args, expected] of [
      [
        ['--agent-dir', agent, '--session-dir', sessions, ...flags, '--session', id, '--thinking', 'off'],
        ['--agent-dir', agent, '--session-dir', sessions, '--session', id, ...flags],
      ],
      [
        ['--session', outside],
        ['--session', outside],
      ],
      // A command longer than the protocol carries is no command.
      [['--session', outside, '--append-system-prompt', 'x'.repeat(4000)], undefined],
    ]) {
      const told = [];
      for (const target of ['pi', 'light']) {
        tty = w[target](args);
        await resumed(tty, 1);
        await quit(tty);
        const reports = resumes(tty);
        if (expected) {
          assert.deepEqual([reports[0].program, reports[0].args, ...reports.slice(1)], [target, expected, 'clear']);
          told.push(reports[0].cwd);
        } else assert.deepEqual(new Set(reports), new Set(['clear']), target);
      }
      assert.equal(told[1], told[0]);
    }
  });

  test(`${hostModel}: the resume command outlives lightd and follows the session between terminals and hosts`, async t => {
    const w = world(t, hostModel, { OSC7577_TOKEN: resumeToken });
    let tty = w.light([]);
    await say(tty, 'Lasting');
    const [command] = await resumed(tty, 1);
    // lightd ends its sessions through Pi as it stops, as at a reboot, where the terminal is about to need the command.
    const [{ hostPid }] = await w.list();
    const lightd = Number((await exec('ps', ['-o', 'ppid=', '-p', String(hostPid)])).stdout);
    for (const pid of [lightd, hostPid]) {
      const { stdout } = await exec('ps', ['eww', '-o', 'command=', '-p', String(pid)]);
      if (pid === lightd) assert.match(stdout, /LIGHT_SOCKET=/, 'ps shows the environment');
      assert.ok(!stdout.includes(resumeToken), 'the token stays in the client');
    }
    process.kill(lightd, 'SIGTERM');
    await tty.waitForExit(slow);
    assert.deepEqual(resumes(tty), [command]);

    tty = w.light(command.args);
    await shows(tty, 'Lasting-complete');
    assert.deepEqual(await resumed(tty, 1), [command], 'a resumed session reports before it is typed into');

    // Another terminal takes the session: it resumes there from now on.
    const second = w.light(command.args);
    await shows(second, 'Move it here? [y/N]');
    second.write('y\r');
    await shows(second, 'Lasting-complete');
    await resumed(second, 1);
    await tty.waitForExit(slow);
    assert.deepEqual(resumes(tty), [command, 'clear']);

    // Its host changes with the configured model, then dies.
    const other = hostModel === 'dedicated' ? 'shared' : 'dedicated';
    const [{ hostPid: before }] = await w.list();
    await exec(light, ['reload'], { env: { ...w.env, LIGHT_HOST_MODEL: other } });
    await eventually('the session moves', async () => (await w.list())[0]?.model === other, slow);
    await resumed(second, 2);
    await say(second, 'Moved');
    const [{ hostPid: after }] = await w.list();
    assert.notEqual(after, before);
    if (other === 'shared') {
      const count = resumes(second).length;
      process.kill(after, 'SIGKILL');
      await resumed(second, count + 1);
      await shows(second, 'Moved-complete');
    }
    for (const report of resumes(second)) assert.deepEqual(report, command);
    const [{ id }] = await w.list();
    await w.run('kill', id);
    await second.waitForExit(slow);
    assert.equal(resumes(second).at(-1), 'clear', 'light kill quits the session');
  });

  test(`${hostModel}: neither extensions nor commands of a session see a resume token`, async t => {
    const w = world(t, hostModel, { OSC7577_TOKEN: resumeToken });
    const seen = join(w.root, 'seen');
    const extension = join(w.root, 'env.mjs');
    writeFileSync(
      extension,
      `import { appendFileSync } from 'node:fs';
      const see = where => appendFileSync(${JSON.stringify(seen)}, where + '=' + process.env.OSC7577_TOKEN + '\\n');
      see('load');
      export default pi => { see('factory'); pi.on('session_start', () => see('start')); };`,
    );
    const tty = w.light(['--extension', extension]);
    await ready(tty);
    await typeAndSubmit(tty, `!echo "command=\${OSC7577_TOKEN-undefined}" >> ${seen}`);
    await eventually('the command', () => readFileSync(seen, 'utf8').includes('command='), slow);
    assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), [
      'load=undefined',
      'factory=undefined',
      'start=undefined',
      'command=undefined',
    ]);
    await quit(tty);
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

  // Pi 1.8 keeps /new, /fork and /clone of a session opened by path in the cwd's default directory, not beside the
  // file. Light must put them where stock Pi does, so the same steps run on both and the layouts are compared.
  test(`${hostModel}: --session <path> then /new and /clone put sessions where stock pi puts them`, async t => {
    const layouts = [];
    for (const target of ['pi', 'light']) {
      const w = world(t, hostModel);
      let tty = w.pi([]);
      await say(tty, 'Alpha');
      await quit(tty);
      const [original] = w.files();
      // The file the way `pi --session <path>` meets one from another place: outside the sessions directory.
      const elsewhere = join(w.root, 'elsewhere');
      mkdirSync(elsewhere);
      const opened = join(elsewhere, basename(original));
      copyFileSync(original, opened);
      rmSync(original);

      tty = w[target](['--session', opened]);
      await shows(tty, 'Alpha-complete');
      await say(tty, 'Beta');
      tty.write('/new\r');
      await tty.waitForScreen('a new session', screen => !screen.rows.some(row => row.includes('Beta-complete')), slow);
      await say(tty, 'Gamma');
      tty.write('/clone\r');
      await shows(tty, 'Cloned to new session');
      await quit(tty);

      const names = dir => (existsSync(dir) ? readdirSync(dir, { recursive: true }).sort() : []);
      // Paths relative to the world, with its random names and the session files' timestamps and ids removed.
      const shape = path =>
        path
          .replace(w.root, 'ROOT')
          .replace(/light-s-[A-Za-z0-9]+/g, 'ROOT')
          .replace(/\d{4}-\d\d-\d\dT[\d-]+Z_[0-9a-f-]+\.jsonl$/, 'SESSION.jsonl');
      const found = [...w.files(), ...names(elsewhere).map(name => join(elsewhere, name))].map(shape).sort();
      layouts.push({
        target,
        found,
        prompts: [opened, ...w.files()]
          .filter(existsSync)
          .map(file => prompts(file).join(','))
          .sort(),
      });
    }
    assert.deepEqual(layouts[1].found, layouts[0].found, 'the session files are where stock pi puts them');
    assert.deepEqual(layouts[1].prompts, layouts[0].prompts, 'each session holds what stock pi puts in it');
  });

  // A shared session's forced quit cuts off the stall that holds its shard (host/stall-watch.mjs).
  test(`${hostModel}: light kill forces a Pi that will not quit and reports it`, async t => {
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

  // #165: the Pi session ID, which `pi --session` and Pi's own listings show, or the session file names a session too.
  test(`${hostModel}: light status and kill find a session by its Pi session ID or file`, async t => {
    const w = world(t, hostModel);
    const tty = w.light([]);
    await say(tty, 'Named');
    const [file] = w.files();
    const [session] = await w.list();
    const piId = JSON.parse(readFileSync(file, 'utf8').split('\n')[0]).id;
    assert.equal(session.piSessionId, piId);
    assert.equal(realpathSync(session.sessionFile), realpathSync(file));
    // A path as typed, relative or through a symlink, names the file it leads to.
    assert.equal(JSON.parse(await w.run('status', file)).id, session.id);
    assert.equal(JSON.parse(await w.run('status', relative(join(w.root, 'project'), file))).id, session.id);
    const reply = JSON.parse(await w.run('kill', piId.slice(0, 13)));
    assert.equal(reply.id, session.id, JSON.stringify(reply));
    await tty.waitForExit();
    assert.deepEqual(await w.list(), []);
  });

  // #165: a terminal app that runs light itself has no shell to continue a stopped client, so a suspend that stopped
  // it left the session running, holding its file, after the window closed.
  test(`${hostModel}: closing a terminal after a suspend request ends the session`, async t => {
    const w = world(t, hostModel);
    const tty = w.light([]);
    await say(tty, 'Suspended');
    process.kill(tty.pid, 'SIGTSTP');
    await sleep(300);
    tty.close();
    await eventually('the session ends with its terminal', async () => (await w.list()).length === 0, slow);
    const [file] = w.files();
    const again = w.light(['--session', file]);
    await shows(again, 'Suspended-complete');
    await quit(again);
  });

  // Linux continues a stopped session leader when its terminal hangs up, so a session cannot outlive its terminal there.
  const linux = process.platform !== 'darwin' && 'Linux continues a stopped light when its terminal hangs up';
  test(`${hostModel}: a session whose terminal is gone carries on in the next terminal to open it`, {
    skip: linux,
  }, async t => {
    const w = world(t, hostModel);
    const first = w.light([]);
    await say(first, 'Orphan');
    await typeAndSubmit(first, 'fixture park Midturn');
    await shows(first, 'Midturn-chunk1');
    // A client stopped where no shell will continue it never hears its terminal close, so lightd still has it (#165).
    process.kill(first.pid, 'SIGSTOP');
    first.close();
    const [{ id }] = await w.list();
    const [file] = w.files();

    // Opening it again takes the session over, mid-reply, instead of starting another Pi on its file.
    const again = w.light(['--session', file]);
    await shows(again, 'Resumed session 1 — its previous terminal was gone.');
    await shows(again, 'Midturn-chunk1');
    writeFileSync(join(w.root, 'control', 'release-Midturn'), '');
    await shows(again, 'Midturn-complete');
    await eventually('only the first session', async () => (await w.list()).map(s => s.id).join() === id, slow);
    process.kill(first.pid, 'SIGCONT');
    await say(again, 'After');
    await quit(again);
    assert.deepEqual(prompts(file), ['fixture fast Orphan', 'fixture park Midturn', 'fixture fast After']);
  });

  test(`${hostModel}: opening a session while it quits waits for it to end`, async t => {
    const w = world(t, hostModel, { PI_TEST_SHUTDOWN: 'hang' });
    const first = w.light([]);
    await say(first, 'Quitting');
    const [{ id }] = await w.list();
    const [file] = w.files();
    // Its Pi hangs on the way out, so the quit takes until lightd forces it, 5 s on.
    const killed = w.run('kill', id);
    await sleep(1500);
    const again = w.light(['--session', file]);
    await shows(again, 'Quitting-complete');
    assert.equal(JSON.parse(await killed).forced, true);
    const [reopened] = await w.list();
    assert.notEqual(reopened.id, id);
    // Its Pi hangs on the way out too, so it is killed here rather than left to the teardown.
    assert.equal(JSON.parse(await w.run('kill', reopened.id)).forced, true);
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

  test(`${hostModel}: opening a session that is open in light is refused instead of writing it twice`, async t => {
    const w = world(t, hostModel);
    const first = w.light([]);
    await say(first, 'Eight');
    const [file] = w.files();
    const before = readJsonl(file).length;

    // A session lives in one terminal (#88): -c, --session and the -r picker each say where it is and how to quit it
    // there (#165), and offer to move it here; declined, they exit.
    const refused = async tty => {
      await shows(tty, 'Session 1 is open in another terminal');
      await shows(tty, '`light kill 1`');
      await shows(tty, 'Move it here? [y/N]');
      tty.write('n\r');
      assert.deepEqual(await tty.waitForExit(), { exitCode: 1, signal: 0 });
    };
    await refused(w.light(['-c', '--thinking', 'off']));
    await refused(w.light(['--session', file]));
    const picked = w.light(['-r']);
    await shows(picked, 'Resume Session');
    await shows(picked, 'fixture fast Eight');
    picked.write('\r');
    await refused(picked);
    // The refused opens added nothing, and the first session keeps its terminal.
    assert.equal(readJsonl(file).length, before);
    await eventually('one session', async () => (await w.list()).length === 1, slow);
    await say(first, 'Nine');

    // A running session cannot /resume onto it.
    const other = w.light([]);
    await ready(other);
    other.write('/resume\r');
    await shows(other, 'Resume Session');
    await shows(other, 'fixture fast Eight');
    other.write('\r');
    await shows(other, 'that session is already open in light session 1');
    await shows(other, '`light kill 1`');
    assert.equal((await w.list()).length, 2);
    await quit(other);

    // Moved here, the session carries on in this terminal, and the one it left says so and exits.
    const [{ id }] = await w.list();
    const moved = w.light(['--session', file]);
    await shows(moved, 'Move it here? [y/N]');
    moved.write('y\r');
    await shows(first, 'Session 1 moved to another terminal.');
    assert.deepEqual(await first.waitForExit(), { exitCode: 0, signal: 0 });
    await shows(moved, 'Nine-complete');
    assert.deepEqual(
      (await w.list()).map(session => session.id),
      [id],
    );
    await say(moved, 'Ten');
    await quit(moved);
    assert.deepEqual(w.files(), [file]);
    assert.deepEqual(prompts(file), ['fixture fast Eight', 'fixture fast Nine', 'fixture fast Ten']);
  });

  // Upgrading (#94): a session of the installed release keeps running on its own lightd and host files while the next
  // release installs beside it, and the two lightds keep one writer per session file between them.
  test(`${hostModel}: a session runs on through an upgrade, and the new release will not open its file`, async t => {
    const w = world(t, hostModel, root => {
      const run = join(root, 'run');
      mkdirSync(run, { mode: 0o700 });
      // Each release's lightd on its own socket there, and on the host installed with it.
      const unset = Object.fromEntries(Object.keys(hostScripts).map(key => [key, null]));
      return { ...unset, LIGHT_SOCKET: null, XDG_RUNTIME_DIR: run };
    });
    const prefix = join(w.root, 'prefix');
    const hosts = join(w.root, 'hosts');
    const install = async release => {
      // A release archive's layout, from this build; only Pi's packages are shared, by a link.
      const stage = join(w.root, `stage-${release}`);
      const host = join(stage, 'share/light', release, 'host');
      mkdirSync(join(stage, 'bin'), { recursive: true });
      for (const name of ['light', 'lightd']) copyFileSync(join(dirname(light), name), join(stage, 'bin', name));
      for (const name of readdirSync(join(repo, 'host')).filter(name => name !== 'node_modules'))
        cpSync(join(repo, 'host', name), join(host, name), { recursive: true });
      symlinkSync(join(repo, 'host/node_modules'), join(host, 'node_modules'));
      // Each entry records its pid and path: Pi renames its process, so on Linux `ps` no longer shows the script.
      for (const script of Object.values(hostScripts).map(path => join(host, basename(path)))) {
        const [shebang, ...rest] = readFileSync(script, 'utf8').split('\n');
        const record = `import { appendFileSync as recordHost } from 'node:fs'; recordHost(${JSON.stringify(hosts)}, \`\${process.pid} \${import.meta.filename}\\n\`);`;
        writeFileSync(script, [shebang, record, ...rest].join('\n'));
      }
      const env = { ...w.env, LIGHT_RELEASE: release };
      await exec(join(stage, 'bin/lightd'), ['install', prefix], { env, timeout: 20000 });
    };
    const at = release => args => w.open(join(prefix, 'bin/light'), args, { LIGHT_RELEASE: release });
    const [older, newer] = [at('old'), at('new')];

    await install('old');
    const first = older([]);
    await say(first, 'One');
    const [file] = w.files();
    await install('new');
    assert.ok(existsSync(join(prefix, 'share/light/old/host')), 'the running release keeps its host files');
    await say(first, 'Two');
    const second = newer([]);
    await say(second, 'Three');

    const listed = JSON.parse((await exec(join(prefix, 'bin/light'), ['ls', '--json'], { env: w.env })).stdout);
    assert.deepEqual(
      listed.sessions.map(({ number, release }) => [number, release]),
      [
        [1, 'old'],
        [2, 'new'],
      ],
    );
    const ran = readFileSync(hosts, 'utf8').split('\n');
    for (const { hostPid, release } of listed.sessions) {
      const host = join(realpathSync(prefix), 'share/light', release, 'host');
      const own = ran.filter(line => line.startsWith(`${hostPid} `));
      assert.ok(
        own.length > 0 && own.every(line => line.startsWith(`${hostPid} ${host}/`)),
        `${release} host ran ${own}`,
      );
    }

    // The other lightd's session cannot move here, but it says where it is.
    const refused = newer(['--session', file]);
    await shows(refused, 'Session 1 is open in another terminal');
    await shows(refused, '`light kill 1`');
    assert.deepEqual(await refused.waitForExit(), { exitCode: 1, signal: 0 });
    await say(first, 'Four');
    await quit(first);
    await quit(second);
    assert.deepEqual(prompts(file), ['fixture fast One', 'fixture fast Two', 'fixture fast Four']);
  });
}

// A shared session stuck in its extension for LIGHT_TEST_STUCK_MS is cut off and resumes in its own Pi host, in the
// same terminal (host/harm.mjs, relocate in src/broker.rs).
if (models.includes('shared'))
  test('shared: a session stuck in its extension moves to its own process and carries on', async t => {
    const spin = join(repo, 'host/test/fixtures/spin.mjs');
    const w = world(t, 'shared', { LIGHT_TEST_STUCK_MS: '2000' });
    const neighbour = w.light([]);
    await say(neighbour, 'Ten');
    const tty = w.light(['--extension', spin]);
    await say(tty, 'Eleven');
    const [{ hostPid: shard }, { id, hostPid }] = await w.list();
    assert.equal(hostPid, shard);
    await typeAndSubmit(tty, '/spin sync');
    // The notice names the extension's full path, so it wraps where that path's length puts it: read it as one line.
    await tty.waitForScreen(
      'the move notice',
      screen =>
        /light moved this session to its own process: \S*spin\.mjs was stuck for 2 s, so its turn was stopped/.test(
          screen.rows.map(row => row.trim()).join(' '),
        ),
      slow,
    );
    await shows(tty, 'Eleven-complete');
    const [kept, moved] = await w.list();
    assert.equal(moved.id, id);
    assert.notEqual(moved.hostPid, hostPid);
    assert.match(moved.moved, /spin\.mjs was stuck for 2 s/);
    // The neighbour stays in the shard and is told nothing.
    assert.equal(kept.hostPid, shard);
    assert.ok(!kept.moved);
    await say(neighbour, 'Thirteen');
    assert.ok(!neighbour.screen().rows.some(row => row.includes('moved')));
    await say(tty, 'Twelve');
    await quit(tty);
    await quit(neighbour);
    const files = w.files().map(prompts);
    assert.deepEqual(files.sort(), [
      ['fixture fast Eleven', 'fixture fast Twelve'],
      ['fixture fast Ten', 'fixture fast Thirteen'],
    ]);
  });
