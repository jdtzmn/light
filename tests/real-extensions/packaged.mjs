// A release archive end to end: scripts/dist.sh's tarball (or a given one) installed in a temp prefix and run
// from there, from an unrelated cwd, with a throwaway HOME/TMPDIR and a private LIGHT_SOCKET. For each host model
// one bare `light` starts lightd and a session, runs a fixture turn, `light ls` lists it and `light kill` ends it;
// then lightd exits and leaves no processes or files but its lock and log. Every host process must run the
// prefix's share/light/<release>/host, never the checkout's host/ that lightd falls back to.
// Given the previous release's archive too, it then upgrades a prefix from that release while a session runs on
// it: the new release runs a session beside it, each on its own release's host files, and both keep working.
// Needs `npm ci` in tests/harness (the fixture provider and the pty).
//   node tests/real-extensions/packaged.mjs [TARBALL [PREVIOUS_TARBALL]]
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
import { basename, dirname, join, resolve } from 'node:path';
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

// The socket directories where this user's own lightds run, which no light of this test may see: from there
// `light ls` would list, and `light kill` could end, the user's sessions.
const own = [
  process.env.LIGHT_SOCKET && dirname(process.env.LIGHT_SOCKET),
  process.env.XDG_RUNTIME_DIR && join(process.env.XDG_RUNTIME_DIR, 'light'),
  `/tmp/light-${process.getuid()}`,
]
  .filter(Boolean)
  .map(dir => (existsSync(dir) ? realpathSync(dir) : resolve(dir)));

// A throwaway HOME, project and TMPDIR under `root` for running `prefix`'s light with the fixture provider. `env`
// sets LIGHT_SOCKET or XDG_RUNTIME_DIR, whose socket directory must be under `root`: light finds the lightds of
// every release in its socket's directory.
function sandbox(prefix, root, env) {
  const sockets = env.LIGHT_SOCKET
    ? dirname(env.LIGHT_SOCKET)
    : env.XDG_RUNTIME_DIR && join(env.XDG_RUNTIME_DIR, 'light');
  assert.ok(
    sockets?.startsWith(`${root}/`) && !own.includes(sockets),
    `refusing to run light with sockets in ${sockets}, outside the test's ${root}`,
  );
  const home = join(root, 'home');
  const agent = join(home, '.pi/agent');
  const project = join(root, 'project');
  const control = join(root, 'control');
  const run = join(root, 'run');
  const tmp = join(root, 'tmp');
  for (const path of [agent, project, control, run, tmp]) mkdirSync(path, { recursive: true, mode: 0o700 });
  // Records the host script of each session that loads it, a line each, with the label `open` gave the session: the
  // one place the host's own arguments still show.
  const probe = join(root, 'probe.mjs');
  const argv = join(root, 'argv.jsonl');
  writeFileSync(
    probe,
    `import { appendFileSync } from 'node:fs';\nexport default () => appendFileSync(${JSON.stringify(argv)}, JSON.stringify([process.env.PROBE_LABEL, process.argv[1]]) + '\\n');\n`,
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
  env = {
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
    ...env,
  };
  const light = join(prefix, 'bin/light');
  return {
    env,
    project,
    run,
    tmp,
    // The host script of each session, by its label.
    hosts: () =>
      Object.fromEntries(
        readFileSync(argv, 'utf8')
          .trim()
          .split('\n')
          .map(line => JSON.parse(line)),
      ),
    cli: async (...args) => (await exec(light, args, { env, cwd: project, timeout: 20000 })).stdout,
    // A session labelled `label`, which its host passes on to Pi; `extra` adds to the environment.
    open: (label, extra = {}) => terminal(light, [], { cwd: project, env: { ...env, ...extra, PROBE_LABEL: label } }),
  };
}

const shows = (tty, text) => tty.waitForScreen(text, screen => screen.rows.some(row => row.includes(text)), slow);

async function turn(tty, word) {
  await typeAndSubmit(tty, `fixture fast ${word}`);
  await shows(tty, `${word}-complete`);
}

async function session(prefix, root, hostModel) {
  const run = join(root, 'run');
  const { env, project, tmp, hosts, cli, open } = sandbox(prefix, root, {
    LIGHT_SOCKET: join(run, `light-${release}.sock`),
    // Shared is the default, so its run leaves the model unset and proves that.
    ...(hostModel === 'shared' ? {} : { LIGHT_HOST_MODEL: hostModel }),
  });
  const tty = open('session');
  try {
    await timed(`${hostModel}: lightd and Pi start`, () => shows(tty, 'FIXTURE-READY'));
    await timed(`${hostModel}: fixture turn`, () => turn(tty, 'Packaged'));

    const { sessions } = JSON.parse(await cli('ls', '--json'));
    assert.equal(sessions.length, 1, `light ls lists the session: ${JSON.stringify(sessions)}`);
    assert.equal(sessions[0].cwd, project);
    assert.equal(sessions[0].model, hostModel);

    // The dedicated host's script, or the Pi CLI that the shared host gives each session as its argv.
    const host = hosts().session;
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

// Installs `archive` in `prefix` the way its release installed itself: a flat share/light/host (0.1.0-beta.2 and
// earlier) unpacked over the prefix as their install.sh did, a later one by its own `lightd install`. Returns
// its directory in share/light.
function install(archive, root, prefix) {
  const unpacked = mkdtempSync(join(root, 'archive-'));
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  const [name, ...rest] = readdirSync(unpacked);
  assert.equal(rest.length, 0, 'the archive has one top-level directory');
  const [entry, ...others] = readdirSync(join(unpacked, name, 'share/light'));
  assert.equal(others.length, 0, 'the archive has one release');
  if (entry === 'host') {
    mkdirSync(prefix, { recursive: true });
    execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', prefix, `${name}/bin`, `${name}/share`]);
  } else {
    execFileSync(join(unpacked, name, 'bin/lightd'), ['install', prefix], {
      stdio: 'inherit',
      env: { PATH: '/usr/bin:/bin' },
    });
  }
  rmSync(unpacked, { recursive: true });
  return entry;
}

// The previous release's session runs on through this release's install, and a session of this release starts
// beside it: each lightd runs its own release's host files, and one `light` lists and kills both.
async function upgrade(previous, root) {
  mkdirSync(root);
  const prefix = join(root, 'prefix');
  const share = join(prefix, 'share/light');
  const host = entry => (entry === 'host' ? join(share, 'host') : join(share, entry, 'host'));
  const old = await timed('upgrade: install the previous release', () => install(previous, root, prefix));
  assert.notEqual(old, release, 'the previous release is another release');
  const run = join(root, 'run');
  // No LIGHT_SOCKET: each release's light finds its own socket, and this one the other's, in XDG_RUNTIME_DIR.
  const { hosts, cli, open } = sandbox(prefix, root, { XDG_RUNTIME_DIR: run });
  // The previous release's light is also pinned to its socket there, so even one that ignored XDG_RUNTIME_DIR could
  // not reach the user's own lightd; this release's `light`, which does the listing and killing, sees only `run`.
  const pinned = join(run, 'light', old === 'host' ? 'light.sock' : `light-${old}.sock`);
  const ttys = [];
  try {
    const before = open('before', { LIGHT_SOCKET: pinned });
    ttys.push(before);
    await timed('upgrade: the previous release starts a session', () => shows(before, 'FIXTURE-READY'));
    await turn(before, 'Before');
    assert.ok(existsSync(pinned), `the previous release's lightd listens at ${pinned}`);

    assert.equal(await timed('upgrade: install this release', () => install(archive, root, prefix)), release);
    assert.ok(existsSync(host(old)), `the running release keeps its host files: ${readdirSync(share)}`);
    const after = open('after');
    ttys.push(after);
    await timed('upgrade: this release starts a session beside it', () => shows(after, 'FIXTURE-READY'));
    await turn(after, 'After');
    await turn(before, 'During');

    const { before: first, after: second } = hosts();
    assert.ok(first?.startsWith(`${host(old)}/`), `the previous release's session runs its host: ${first}`);
    assert.ok(second?.startsWith(`${host(release)}/`), `this release's session runs its host: ${second}`);
    const { sessions } = JSON.parse(await cli('ls', '--json'));
    assert.deepEqual(
      sessions.map(session => [session.number, session.release]),
      [
        [1, old === 'host' ? null : old],
        [2, release],
      ],
      `light ls lists both releases' sessions: ${JSON.stringify(sessions)}`,
    );

    await timed('upgrade: kill both and their lightds exit', async () => {
      for (const number of ['1', '2']) await cli('kill', number);
      for (const tty of ttys) assert.deepEqual(await tty.waitForExit(), { exitCode: 0, signal: 0 });
      await eventually('both lightds and their hosts exit', () => processes(root).length === 0, {
        ...slow,
        diagnostic: () =>
          processes(root)
            .map(({ command }) => command)
            .join('\n'),
      });
    });
    // The next install removes the previous release's host files, now that no lightd of this prefix runs them.
    install(archive, root, prefix);
    const kept = readdirSync(share).filter(entry => !entry.startsWith('.'));
    assert.deepEqual(kept, [release], 'only this release stays installed');
  } catch (error) {
    for (const name of existsSync(join(run, 'light')) ? readdirSync(join(run, 'light')) : []) {
      if (name.endsWith('.log')) console.error(`${name}:\n${readFileSync(join(run, 'light', name), 'utf8')}`);
    }
    throw error;
  } finally {
    for (const tty of ttys) await tty.dispose();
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
    const prefix = join(root, 'prefix');
    release = install(archive, root, prefix);
    assert.notEqual(release, 'host', 'the release installs in its own directory');
    // Nothing of the installer's left beside it.
    const releases = readdirSync(join(prefix, 'share/light')).filter(entry => !entry.startsWith('.'));
    assert.deepEqual(releases, [release], 'one release installed');
    // The licenses travel with the install: ours, and the third-party notices naming Pi and the crates.
    const shipped = join(prefix, 'share/light', release);
    assert.match(readFileSync(join(shipped, 'LICENSE'), 'utf8'), /^MIT License/);
    assert.match(
      readFileSync(join(shipped, 'THIRD_PARTY_NOTICES.md'), 'utf8'),
      /@earendil-works\/pi-coding-agent .*MIT/,
    );
    // As an install by another user, or a read-only volume: nothing may write into it at run time.
    execFileSync('chmod', ['-R', 'a-w', prefix]);
    return prefix;
  });
  for (const hostModel of ['dedicated', 'shared']) await session(prefix, join(root, hostModel), hostModel);
  if (process.argv[3]) {
    const previous = resolve(process.argv[3]);
    await upgrade(previous, join(root, 'upgrade')).catch(error => {
      error.message = `upgrading from ${basename(previous)}: ${error.message}`;
      throw error;
    });
  }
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
