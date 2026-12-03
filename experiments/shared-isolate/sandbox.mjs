// Sandboxed HOME and agent dir per run. Extensions come from an APFS clone of the user's real
// ~/.pi/agent/{npm,git,extensions,skills} at /tmp/shared-isolate-ext (made once with `cp -c -R`).
// Only non-secret config files are copied: never auth.json, mcp*.json, telegram.json, models-store.json or .env.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const NODE = '/Users/jacob/.asdf/installs/nodejs/24.16.0/bin/node';
export const CLONE = '/tmp/shared-isolate-ext';
export const RUNS = process.env.SHARED_ISOLATE_RUNS ?? '/tmp/shared-isolate-runs';
const REAL_AGENT = path.join(os.homedir(), '.pi/agent');
const SAFE_CONFIGS = ['AGENTS.md', 'lazy.json', 'zentui.json', 'reflect.json', 'keybindings.json', 'claude-bridge.json', 'hermes-memory-config.json'];
export const LOCAL_EXTENSIONS = fs.readdirSync(path.join(REAL_AGENT, 'extensions')).filter(name => name.endsWith('.ts')).sort();

export const userSettings = () => JSON.parse(fs.readFileSync(path.join(REAL_AGENT, 'settings.json'), 'utf8'));
export const sourceOf = entry => (typeof entry === 'string' ? entry : entry.source);
// "npm:@scope/name@1.2.3" -> "@scope/name", "git:github.com/owner/repo@sha" -> "git:owner/repo"
export function packageName(entry) {
  const source = sourceOf(entry);
  if (source.startsWith('git:')) return `git:${source.slice(4).split('@')[0].split('/').slice(1).join('/')}`;
  const spec = source.slice(4);
  return spec.startsWith('@') ? `@${spec.slice(1).split('@')[0]}` : spec.split('@')[0];
}
// A package pi-lazy manages is listed with `extensions: []`; testing it alone means loading it directly.
const direct = entry => (typeof entry === 'object' && Array.isArray(entry.extensions) && entry.extensions.length === 0 ? entry.source : entry);

// variant: 'none' | 'all' (as configured) | 'eager' (lazy-managed loaded directly, pi-lazy dropped)
//          | 'pkg:<name>' (that package only) | 'local:<file>' (that ~/.pi/agent/extensions file only)
export function prepare(variant, runName) {
  const root = path.join(RUNS, runName);
  fs.rmSync(root, { recursive: true, force: true });
  const home = path.join(root, 'home');
  const agentDir = path.join(home, '.pi/agent');
  const control = path.join(root, 'control');
  const tmp = path.join(root, 'tmp');
  for (const dir of [agentDir, control, tmp, path.join(agentDir, 'extensions'), path.join(root, 'cwd-a'), path.join(root, 'cwd-b')]) fs.mkdirSync(dir, { recursive: true });
  for (const name of ['npm', 'git', 'skills']) fs.symlinkSync(path.join(CLONE, name), path.join(agentDir, name));
  for (const name of SAFE_CONFIGS) {
    if (fs.existsSync(path.join(REAL_AGENT, name))) fs.copyFileSync(path.join(REAL_AGENT, name), path.join(agentDir, name));
  }
  // Permission-system policy lives in agent/extensions/pi-permission-system (config only, no code).
  fs.cpSync(path.join(CLONE, 'extensions/pi-permission-system/config.json'), path.join(agentDir, 'extensions/pi-permission-system/config.json'));

  const user = userSettings();
  let packages = [], locals = [];
  if (variant === 'all') { packages = user.packages; locals = LOCAL_EXTENSIONS; }
  else if (variant === 'eager') { packages = user.packages.filter(p => packageName(p) !== '@rahularya01/pi-lazy').map(direct); locals = LOCAL_EXTENSIONS; }
  else if (variant.startsWith('pkg:')) packages = user.packages.filter(p => packageName(p) === variant.slice(4)).map(direct);
  else if (variant.startsWith('local:')) locals = [variant.slice(6)];
  else if (variant !== 'none') throw new Error(`unknown variant ${variant}`);
  if (variant.startsWith('pkg:') && packages.length !== 1) throw new Error(`no package ${variant}`);
  for (const file of locals) fs.symlinkSync(path.join(CLONE, 'extensions', file), path.join(agentDir, 'extensions', file));

  const { defaultProvider, defaultModel, enabledModels, lastChangelogVersion, ...rest } = user;
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
    ...rest, lastChangelogVersion, packages,
    defaultProvider: 'light-fixture', defaultModel: 'synthetic-v1',
    quietStartup: true, fullscreenExitOutput: 'resume-hint',
  }, null, 2));

  const env = {
    HOME: home, USER: process.env.USER, LOGNAME: process.env.LOGNAME, SHELL: '/bin/bash', LANG: 'en_US.UTF-8',
    PATH: `${path.dirname(NODE)}:/opt/homebrew/bin:/usr/local/bin:/run/current-system/sw/bin:/usr/bin:/bin`,
    TMPDIR: tmp, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_CACHE_HOME: path.join(home, '.cache'), XDG_STATE_HOME: path.join(home, '.local/state'),
    TERM: 'xterm-256color', COLORTERM: 'truecolor',
    PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1',
    PI_TEST_CONTROL: control, PI_TEST_DIALOG: '1',
  };
  return { root, home, agentDir, control, env, cwdA: path.join(root, 'cwd-a'), cwdB: path.join(root, 'cwd-b'), packages: packages.map(packageName), locals };
}
