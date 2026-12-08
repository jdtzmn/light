// A release archive end to end: scripts/dist.sh's tarball (or a given one) installed in a temp prefix and run
// from there, from an unrelated cwd, with a throwaway HOME/TMPDIR and a private LIGHT_SOCKET. For each host model
// one bare `light` starts lightd and a session, runs a fixture turn, `light ls` lists it and `light kill` ends it;
// then lightd exits and leaves no processes or files but its lock and log. Every host process must run the
// prefix's share/light/<release>/host, never the checkout's host/ that lightd falls back to.
// Needs `npm ci` in tests/harness (the fixture provider and the pty).
//   node tests/real-extensions/packaged.mjs [TARBALL]
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { model, provider } from '../fixtures/provider.mjs';
import { eventually, fixture, repo } from '../harness/sandbox.mjs';
import { terminal, typeAndSubmit } from '../harness/terminal.mjs';

const exec = promisify(execFile);
// Pi takes seconds to start on a loaded machine.
const slow = { ms: 60000 };
const started = performance.now();
const log = message => console.log(`[packaged ${((performance.now() - started) / 1000).toFixed(1)}s] ${message}`);

async function timed(what, work) {
  const start = performance.now();
  const result = await work();
  log(`${what}: ${((performance.now() - start) / 1000).toFixed(1)}s`);
  return result;
}

// Every process whose arguments or environment mention `root`, and their descendants: Pi retitles its host
// process to "pi", which hides the host's arguments (and on macOS its environment) from ps.
function processes(root) {
  const all = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [, pid, ppid, command] = line.match(/^\s*(\d+)\s+(\d+)\s(.*)$/);
      return { pid: Number(pid), ppid: Number(ppid), command };
    })
    .filter(({ pid }) => pid !== process.pid);
  const found = new Set(mentioning(root));
  for (let size = -1; size !== found.size; ) {
    size = found.size;
    for (const { pid, ppid } of all) if (found.has(ppid)) found.add(pid);
  }
  return all.filter(({ pid }) => found.has(pid));
}

function mentioning(root) {
  if (existsSync('/proc/self/environ')) {
    return readdirSync('/proc')
      .filter(pid => /^\d+$/.test(pid))
      .filter(pid => {
        try {
          return ['cmdline', 'environ'].some(file => readFileSync(`/proc/${pid}/${file}`, 'utf8').includes(root));
        } catch {
          return false;
        }
      })
      .map(Number);
  }
  // macOS: -E appends the environment of the user's own processes to the command.
  return execFileSync('ps', ['-axwwE', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\n')
    .filter(line => line.includes(root))
    .map(line => Number(line.match(/^\s*(\d+)/)[1]));
}

const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function refuses(socket) {
  return new Promise(done => {
    const client = connect(socket, () => {
      client.end();
      done(false);
    });
    client.on('error', error => done(error.code === 'ECONNREFUSED' || error.code === 'ENOENT'));
  });
}

async function session(prefix, root, hostModel) {
  const home = join(root, 'home');
  const agent = join(home, '.pi/agent');
  const project = join(root, 'project');
  const control = join(root, 'control');
  const run = join(root, 'run');
  const tmp = join(root, 'tmp');
  for (const path of [agent, project, control, run, tmp]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // Records the host script that loaded it: the one place the host's own arguments still show.
  const probe = join(root, 'probe.mjs');
  const argv = join(root, 'argv.json');
  writeFileSync(
    probe,
    `import { writeFileSync } from 'node:fs';\nexport default () => writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv));\n`,
  );
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      defaultProvider: provider,
      defaultModel: model,
      extensions: [fixture, probe],
      quietStartup: true,
    }),
  );
  const env = {
    HOME: home,
    TMPDIR: tmp,
    PATH: `${join(prefix, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
    SHELL: '/bin/sh',
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    TZ: 'UTC',
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TEST_CONTROL: control,
    LIGHT_SOCKET: join(run, `light-${release}.sock`),
    ...(hostModel === 'dedicated' ? {} : { LIGHT_HOST_MODEL: hostModel }),
  };
  const light = join(prefix, 'bin/light');
  const cli = async (...args) => (await exec(light, args, { env, cwd: project, timeout: 20000 })).stdout;
  const shows = (tty, text) => tty.waitForScreen(text, screen => screen.rows.some(row => row.includes(text)), slow);

  const tty = terminal(light, [], { cwd: project, env });
  try {
    await timed(`${hostModel}: lightd and Pi start`, () => shows(tty, 'FIXTURE-READY'));
    await timed(`${hostModel}: fixture turn`, async () => {
      await typeAndSubmit(tty, 'fixture fast Packaged');
      await shows(tty, 'Packaged-complete');
    });

    const { sessions } = JSON.parse(await cli('ls', '--json'));
    assert.equal(sessions.length, 1, `light ls lists the session: ${JSON.stringify(sessions)}`);
    assert.equal(sessions[0].cwd, project);
    assert.equal(sessions[0].model, hostModel);

    // The dedicated host's script, or the Pi CLI that the shared host gives each session as its argv.
    const [, host] = JSON.parse(readFileSync(argv, 'utf8'));
    assert.ok(
      host.startsWith(join(prefix, 'share/light', release, 'host/')),
      `the host comes from the prefix: ${host}`,
    );
    const running = processes(root);
    const commands = running.map(({ command }) => command).join('\n');
    assert.ok(
      running.some(({ command }) => command.startsWith(join(prefix, 'bin/lightd'))),
      `lightd from the prefix:\n${commands}`,
    );
    assert.ok(!commands.includes(join(repo, 'host')), `nothing from the checkout's host/:\n${commands}`);

    await timed(`${hostModel}: kill and lightd exit`, async () => {
      const kill = performance.now();
      const reply = await cli('kill', sessions[0].id).catch(error => {
        error.message += ` after ${((performance.now() - kill) / 1000).toFixed(1)}s`;
        throw error;
      });
      log(`${hostModel}: kill replied ${reply.trim()}`);
      assert.equal(JSON.parse(reply).forced, false, 'Pi quits gracefully, without lightd forcing it');
      const exit = await tty.waitForExit();
      assert.deepEqual(exit, { exitCode: 0, signal: 0 }, 'the client exits when its session is killed');
      // lightd exits 3 s after its last session; nothing polls it meanwhile, which would keep it up.
      const left = () => [...processes(root), ...running.filter(({ pid }) => alive(pid))];
      await eventually('lightd and its hosts exit', () => left().length === 0, {
        ...slow,
        diagnostic: () =>
          left()
            .map(({ command }) => command)
            .join('\n'),
      });
    });
    assert.ok(await refuses(env.LIGHT_SOCKET), 'the socket refuses');
    assert.deepEqual(
      readdirSync(run).sort(),
      ['claims', `light-${release}.lock`, `lightd-${release}.log`, 'numbers'],
      'only the lock, log, session-number counter and claims directory stay beside the socket',
    );
    assert.deepEqual(readdirSync(join(run, 'claims')), [], 'no session file is claimed');
    // Pi's own caches (jiti's for extensions, Node's compile cache), which stock Pi leaves too.
    const caches = ['jiti', 'node-compile-cache'];
    const leftover = readdirSync(tmp).filter(name => !caches.includes(name));
    assert.deepEqual(leftover, [], "nothing of light's in TMPDIR");
  } catch (error) {
    const log = join(run, `lightd-${release}.log`);
    console.error(`lightd-${release}.log:\n${existsSync(log) ? readFileSync(log, 'utf8') : '(none)'}`);
    throw error;
  } finally {
    await tty.dispose();
  }
}

const archive = process.argv[2]
  ? resolve(process.argv[2])
  : await timed('scripts/dist.sh', () =>
      join(
        repo,
        execFileSync(join(repo, 'scripts/dist.sh'), {
          cwd: repo,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'inherit'],
        })
          .trim()
          .split('\n')
          .at(-1),
      ),
    );
// Under /tmp, not TMPDIR: macOS's is too long for a socket path. Real, as lightd sees its own executable.
let release;
const root = realpathSync(mkdtempSync('/tmp/light-pk-'));
try {
  const prefix = await timed('install', () => {
    mkdirSync(join(root, 'archive'));
    execFileSync('tar', ['-xzf', archive, '-C', join(root, 'archive')]);
    const [name, ...rest] = readdirSync(join(root, 'archive'));
    assert.equal(rest.length, 0, 'the archive has one top-level directory');
    const prefix = join(root, 'prefix');
    execFileSync(join(root, 'archive', name, 'bin/lightd'), ['install', prefix], { stdio: 'inherit' });
    // The installed release, and nothing of the installer's left beside it.
    const releases = readdirSync(join(prefix, 'share/light')).filter(entry => !entry.startsWith('.'));
    assert.equal(releases.length, 1, `one release installed: ${releases}`);
    release = releases[0];
    // As an install by another user, or a read-only volume: nothing may write into it at run time.
    execFileSync('chmod', ['-R', 'a-w', prefix]);
    return prefix;
  });
  for (const hostModel of ['dedicated', 'shared']) await session(prefix, join(root, hostModel), hostModel);
  log('passed');
} finally {
  await timed('cleanup', async () => {
    try {
      for (const { pid } of processes(root)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      await sleep(100);
    } catch (error) {
      console.error('cleanup could not list processes:', error);
    }
    // Reported rather than thrown, which would hide the test's own failure.
    try {
      execFileSync('chmod', ['-R', 'u+w', root]);
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      console.error(`cleanup could not remove ${root}:`, error);
      process.exitCode = 1;
    }
  });
}
