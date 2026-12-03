// A sandboxed HOME and agent dir that load the user's real Pi extensions (experiments/shared-isolate/sandbox.mjs,
// made repeatable). Extension code comes from a copy of ~/.pi/agent/{npm,git,extensions,skills} (CLONE); the
// user's ~/.pi is only read. Only non-secret config files are copied: never auth.json, mcp*.json, telegram.json,
// models-store.json, trust.json or any .env file. The model is the fixture provider (provider.mjs), never a real one.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NODE = process.env.LIGHT_NODE ?? process.execPath;
export const CLONE = process.env.LIGHT_REAL_EXT_CLONE ?? '/tmp/shared-isolate-ext';
const REAL_AGENT = path.join(os.homedir(), '.pi/agent');
const SAFE_CONFIGS = [
  'AGENTS.md',
  'lazy.json',
  'zentui.json',
  'reflect.json',
  'keybindings.json',
  'claude-bridge.json',
  'hermes-memory-config.json',
];

// The copy is made once (APFS makes a later `cp -c` cheap, but cp cannot skip files): rsync without .env files.
export function ensureClone() {
  if (fs.existsSync(CLONE)) return;
  fs.mkdirSync(CLONE, { recursive: true });
  for (const name of ['npm', 'git', 'extensions', 'skills']) {
    execFileSync('rsync', [
      '-a',
      '--exclude=.env',
      '--exclude=.env.*',
      '--exclude=auth.json',
      `${path.join(REAL_AGENT, name)}/`,
      `${path.join(CLONE, name)}/`,
    ]);
  }
}

export const userSettings = () => JSON.parse(fs.readFileSync(path.join(REAL_AGENT, 'settings.json'), 'utf8'));
const sourceOf = entry => (typeof entry === 'string' ? entry : entry.source);
// "npm:@scope/name@1.2.3" -> "@scope/name", "git:github.com/owner/repo@sha" -> "git:owner/repo"
export function packageName(entry) {
  const source = sourceOf(entry);
  if (source.startsWith('git:')) return `git:${source.slice(4).split('@')[0].split('/').slice(1).join('/')}`;
  const spec = source.slice(4);
  return spec.startsWith('@') ? `@${spec.slice(1).split('@')[0]}` : spec.split('@')[0];
}
// A package pi-lazy manages is listed with `extensions: []`; loading it eagerly means listing it directly.
const direct = entry =>
  typeof entry === 'object' && Array.isArray(entry.extensions) && entry.extensions.length === 0 ? entry.source : entry;

// variant: 'all' (the user's settings as configured, pi-lazy deferring most packages) or 'eager' (pi-lazy
// dropped, every package it manages loaded at startup, so every extension registers before the first turn).
export function prepare(root, variant = 'eager') {
  ensureClone();
  fs.rmSync(root, { recursive: true, force: true });
  const home = path.join(root, 'home');
  const agentDir = path.join(home, '.pi/agent');
  const tmp = path.join(root, 'tmp');
  for (const dir of [agentDir, tmp, path.join(agentDir, 'extensions')]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['npm', 'git', 'skills']) fs.symlinkSync(path.join(CLONE, name), path.join(agentDir, name));
  for (const name of SAFE_CONFIGS) {
    if (fs.existsSync(path.join(REAL_AGENT, name)))
      fs.copyFileSync(path.join(REAL_AGENT, name), path.join(agentDir, name));
  }
  // Permission-system policy lives in agent/extensions/pi-permission-system (config only, no code).
  fs.cpSync(
    path.join(CLONE, 'extensions/pi-permission-system/config.json'),
    path.join(agentDir, 'extensions/pi-permission-system/config.json'),
  );

  const user = userSettings();
  let packages;
  if (variant === 'all') packages = user.packages;
  else if (variant === 'eager')
    packages = user.packages.filter(p => packageName(p) !== '@rahularya01/pi-lazy').map(direct);
  else throw new Error(`unknown variant ${variant}`);
  const locals = fs
    .readdirSync(path.join(CLONE, 'extensions'))
    .filter(name => name.endsWith('.ts'))
    .sort();
  for (const file of locals)
    fs.symlinkSync(path.join(CLONE, 'extensions', file), path.join(agentDir, 'extensions', file));

  const { defaultProvider, defaultModel, enabledModels, ...rest } = user;
  fs.writeFileSync(
    path.join(agentDir, 'settings.json'),
    JSON.stringify(
      {
        ...rest,
        packages,
        defaultProvider: 'light-fixture',
        defaultModel: 'synthetic-v1',
        quietStartup: true,
        fullscreenExitOutput: 'resume-hint',
      },
      null,
      2,
    ),
  );

  const env = {
    HOME: home,
    USER: process.env.USER,
    LOGNAME: process.env.LOGNAME,
    SHELL: '/bin/bash',
    LANG: 'en_US.UTF-8',
    PATH: `${path.dirname(NODE)}:/opt/homebrew/bin:/usr/local/bin:/run/current-system/sw/bin:/usr/bin:/bin`,
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_STATE_HOME: path.join(home, '.local/state'),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TEST_DIALOG: '1',
  };
  return { root, home, agentDir, env, packages: packages.map(packageName), locals };
}

// Every running process whose environment holds `name=value` (ps -E appends it to the command), as {pid, command}.
// HOME finds everything a sandbox started, extension daemons included; PI_TEST_CONTROL one session's children.
export function processesWith(name, value) {
  const out = execFileSync('ps', ['-axwwE', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out
    .split('\n')
    .filter(line => line.includes(` ${name}=${value} `) || line.endsWith(` ${name}=${value}`))
    .map(line => {
      const [, pid, command] = /^\s*(\d+)\s+(.*)$/.exec(line);
      return { pid: Number(pid), command: command.split(/ [A-Z_]+=/)[0].slice(0, 400) };
    })
    .filter(({ pid }) => pid !== process.pid);
}
export function killAll(home) {
  for (const { pid } of processesWith('HOME', home))
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
}
