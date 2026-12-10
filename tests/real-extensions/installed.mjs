// An installed `light` that tests/real-extensions/packaged.mjs cannot unpack (the Nix package, whose binaries sit in
// libexec): one session from a bare `light` with a throwaway HOME, project and private LIGHT_SOCKET, and a PATH with no
// Node, so the package's own LIGHT_NODE default is what starts Pi. The fixture turn runs, `light ls` lists the
// session, `light kill` ends it, then lightd exits and nothing of it is left running. The host must come from the
// package, never the checkout's host/.
// Needs `npm ci` in tests/harness (the fixture provider and the pty).
//   node tests/real-extensions/installed.mjs PATH_TO_LIGHT
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { model, provider } from '../fixtures/provider.mjs';
import { eventually, fixture, repo } from '../harness/sandbox.mjs';
import { terminal, typeAndSubmit } from '../harness/terminal.mjs';

const exec = promisify(execFile);
const slow = { ms: 60000 };
const release = readFileSync(join(repo, 'Cargo.toml'), 'utf8').match(/^version = "(.*)"$/m)[1];

const command = resolve(process.argv[2]);
const root = realpathSync(mkdtempSync('/tmp/light-in-'));
const home = join(root, 'home');
const project = join(root, 'project');
const run = join(root, 'run');
const tmp = join(root, 'tmp');
const control = join(root, 'control');
const agent = join(home, '.pi/agent');
for (const path of [agent, project, run, tmp, control]) mkdirSync(path, { recursive: true, mode: 0o700 });
// The host script of the session, recorded by a probe extension: the one place the host's own arguments still show.
const probe = join(root, 'probe.mjs');
const argv = join(root, 'argv.jsonl');
writeFileSync(
  probe,
  `import { appendFileSync } from 'node:fs';\nexport default () => appendFileSync(${JSON.stringify(argv)}, process.argv[1] + '\\n');\n`,
);
writeFileSync(
  join(agent, 'settings.json'),
  JSON.stringify({ defaultProvider: provider, defaultModel: model, extensions: [fixture, probe], quietStartup: true }),
);
const env = {
  HOME: home,
  TMPDIR: tmp,
  // No Node: process.execPath runs this test, but `light` must find its own.
  PATH: '/usr/bin:/bin',
  SHELL: '/bin/sh',
  TERM: 'xterm-256color',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'en_US.UTF-8',
  TZ: 'UTC',
  PI_OFFLINE: '1',
  PI_SKIP_VERSION_CHECK: '1',
  PI_TEST_CONTROL: control,
  LIGHT_SOCKET: join(run, `light-${release}.sock`),
};
const cli = async (...args) => (await exec(command, args, { env, cwd: project, timeout: 20000 })).stdout;
const tty = terminal(command, [], { cwd: project, env });
const shows = text => tty.waitForScreen(text, screen => screen.rows.some(row => row.includes(text)), slow);

try {
  assert.match(await cli('--version'), new RegExp(`^light ${release.replaceAll('.', '\\.')}\n`), 'light --version');
  await shows('FIXTURE-READY');
  await typeAndSubmit(tty, 'fixture fast Installed');
  await shows('Installed-complete');

  const { sessions } = JSON.parse(await cli('ls', '--json'));
  assert.equal(sessions.length, 1, `light ls lists the session: ${JSON.stringify(sessions)}`);
  assert.equal(sessions[0].cwd, project);

  const host = readFileSync(argv, 'utf8').trim();
  assert.ok(host.includes(`/share/light/${release}/host/`), `the host comes from the package: ${host}`);
  assert.ok(!host.startsWith(join(repo, 'host')), `not the checkout's host: ${host}`);

  const reply = JSON.parse(await cli('kill', sessions[0].id));
  assert.equal(reply.forced, false, 'Pi quits gracefully, without lightd forcing it');
  assert.deepEqual(await tty.waitForExit(), { exitCode: 0, signal: 0 }, 'the client exits when its session is killed');
  const left = () => {
    try {
      return execFileSync('pgrep', ['-f', root], { encoding: 'utf8' }).trim();
    } catch {
      return '';
    }
  };
  await eventually('lightd and its hosts exit', () => left() === '', { ...slow, diagnostic: left });
  console.log(`installed: ${command} ran a fixture session on its own host and left nothing behind`);
} catch (error) {
  console.error(
    `lightd log:\n${execFileSync('sh', ['-c', `cat ${run}/lightd-*.log 2>/dev/null || true`], { encoding: 'utf8' })}`,
  );
  throw error;
} finally {
  await tty.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
