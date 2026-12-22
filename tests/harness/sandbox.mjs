import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout } from 'node:timers/promises';
import { syntheticId, writeSyntheticHistory } from '../fixtures/history.mjs';
import { model, provider } from '../fixtures/provider.mjs';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
export const fixture = fileURLToPath(new URL('../fixtures/provider.mjs', import.meta.url));
export const stockPi = fileURLToPath(
  new URL('./node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url),
);
// lightd runs this checkout's host scripts rather than those its binary finds, so scripts/check-pi-upgrade.sh can
// test a copy of the checkout with another Pi against the same binaries.
export const hostScripts = {
  LIGHT_PI_HOST: join(repo, 'host/light-host.mjs'),
  LIGHT_WORKER_HOST: join(repo, 'host/worker-host.mjs'),
  LIGHT_SHARED_HOST: join(repo, 'host/shared-host.mjs'),
};
export const pins = { node: '26.15.0', pi: '1.11.0', pty: '1.1.0', xterm: '5.5.0', fixture: 1 };

export async function eventually(description, check, { ms = 5000, diagnostic } = {}) {
  const end = performance.now() + ms;
  do {
    const result = await check();
    if (result) return result;
    await setTimeout(15);
  } while (performance.now() < end);
  throw new Error(`Timed out: ${description}${diagnostic ? `\n${diagnostic()}` : ''}`);
}

export function readJsonl(path) {
  try {
    // Ignore a trailing partial append; completed invalid lines still fail.
    return readFileSync(path, 'utf8')
      .split('\n')
      .slice(0, -1)
      .map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export function createSandbox({ seed = 'parity-1', profile = 'fullscreen', parent = '/tmp' } = {}) {
  if (!['fullscreen', 'regular'].includes(profile)) throw new Error(`Unknown terminal profile ${profile}`);
  const root = mkdtempSync(join(parent, 'light-pi-'));
  chmodSync(root, 0o700);
  function directory(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  }
  function environment(path) {
    const home = directory(join(path, 'home'));
    return {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: directory(join(path, 'config')),
      XDG_DATA_HOME: directory(join(path, 'data')),
      XDG_CACHE_HOME: directory(join(path, 'cache')),
      XDG_STATE_HOME: directory(join(path, 'state')),
      TMPDIR: directory(join(path, 'tmp')),
      PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
      SHELL: '/bin/sh',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TZ: 'UTC',
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PI_OFFLINE: '1',
      PI_SKIP_VERSION_CHECK: '1',
    };
  }
  const socket = join(root, 'light.sock');
  const env = {
    ...environment(join(root, 'broker')),
    LIGHT_SOCKET: socket,
    // The run's own transform cache (host/test/global-setup.mjs), which lightd hands its shared hosts.
    ...(process.env.LIGHT_VM_CACHE && { LIGHT_VM_CACHE: process.env.LIGHT_VM_CACHE }),
  };
  function session(label, { bytes = 0, dialog, dialogMs } = {}) {
    if (!/^[a-zA-Z0-9-]+$/.test(label)) throw new Error('Invalid fixture label');
    const slot = join(root, label);
    const cwd = directory(join(slot, 'cwd'));
    const agent = directory(join(slot, 'agent'));
    const sessions = directory(join(slot, 'sessions'));
    const control = directory(join(slot, 'control'));
    const historyPath = join(sessions, `${label}.jsonl`);
    writeSyntheticHistory(historyPath, { cwd, id: syntheticId(seed, label), bytes });
    writeFileSync(
      join(agent, 'settings.json'),
      JSON.stringify({ tuiMode: profile, quietStartup: true, fullscreenExitOutput: 'resume-hint' }),
      { mode: 0o600 },
    );
    const sessionEnv = {
      ...environment(slot),
      LIGHT_SOCKET: socket,
      // `light` warns on screen when its host model differs from the running lightd's.
      ...(process.env.LIGHT_HOST_MODEL ? { LIGHT_HOST_MODEL: process.env.LIGHT_HOST_MODEL } : {}),
      PI_CODING_AGENT_DIR: agent,
      PI_TEST_CONTROL: control,
      // The broker strips LIGHT_* from client env, so the fixture contract uses PI_TEST_*.
      ...(dialog ? { PI_TEST_DIALOG: dialog } : {}),
      ...(dialogMs !== undefined ? { PI_TEST_DIALOG_MS: String(dialogMs) } : {}),
    };
    const events = () => readJsonl(join(control, 'events.jsonl'));
    const release = marker => {
      if (!/^[a-zA-Z0-9]+$/.test(marker)) throw new Error('Invalid fixture marker');
      writeFileSync(join(control, `release-${marker}`), '', { flag: 'wx', mode: 0o600 });
    };
    return {
      cwd,
      env: sessionEnv,
      historyPath,
      control,
      events,
      release,
      args: [
        '--offline',
        '--agent-dir',
        agent,
        '--session-dir',
        sessions,
        '--session',
        historyPath,
        '--no-extensions',
        '--no-skills',
        '--no-themes',
        '--no-context-files',
        '--no-prompt-templates',
        '--extension',
        fixture,
        '--provider',
        provider,
        '--model',
        model,
        '--tools',
        'fixture_dialog,fixture_quiet',
      ],
      history: () => readJsonl(historyPath),
      // Asks the fixture extension to do something on its own, with nobody typing: warning, dialog or agent.
      trigger: name => writeFileSync(join(control, `trigger-${name}`), '', { mode: 0o600 }),
      abortDialog: () => writeFileSync(join(control, 'dialog-abort'), '', { flag: 'wx', mode: 0o600 }),
      waitForProviderEvent: (predicate, description, options) =>
        eventually(`${label}: ${description}`, () => events().find(predicate), {
          diagnostic: () => JSON.stringify(events()),
          ...options,
        }),
    };
  }
  return {
    root,
    socket,
    env,
    profile,
    seed,
    session,
    dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  };
}
