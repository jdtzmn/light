// Gives a sandbox session the user's real Pi packages and extensions instead of --no-extensions.
// Package code (npm/, git/, extensions/) is cloned once with copy-on-write so extensions that write beside
// their code never touch ~/.pi/agent. Per-session state (settings, memory, intercom) stays in the slot's own
// agent dir. auth.json, mcp-auth.json, mcp-oauth and telegram.json are never copied.
//   mode 'real':  settings.json as the user has it, so pi-lazy decides what loads at start.
//   mode 'eager': every package loads at start (no pi-lazy, no `extensions: []` opt-outs): the worst case.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const source = join(homedir(), '.pi/agent');
const clone = '/tmp/light-real-ext';
const copied = ['AGENTS.md', 'claude-bridge.json', 'hermes-memory-config.json', 'keybindings.json', 'lazy.json', 'mcp.json', 'mcp-cache.json', 'reflect.json', 'trust.json', 'zentui.json'];
// Never started in the sandbox: needs network auth or would talk to the user's real service.
const excluded = ['@llblab/pi-telegram'];

export function prepareClone() {
  if (existsSync(join(clone, '.done'))) return clone;
  execFileSync('rm', ['-rf', clone]);
  execFileSync('mkdir', ['-p', clone]);
  for (const name of ['npm', 'git', 'extensions', 'skills']) execFileSync('cp', ['-c', '-R', `${source}/${name}`, join(clone, name)]);
  writeFileSync(join(clone, '.done'), '');
  return clone;
}

export function realSettings(mode) {
  const real = JSON.parse(readFileSync(join(source, 'settings.json'), 'utf8'));
  let packages = real.packages.filter(entry => !excluded.some(name => (entry.source ?? entry).includes(name)));
  if (mode === 'eager') {
    packages = packages.filter(entry => !(entry.source ?? entry).includes('pi-lazy')).map(entry => typeof entry === 'string' ? entry : { ...entry, extensions: entry.extensions?.length ? entry.extensions : undefined });
  }
  return { packages, npmCommand: real.npmCommand, theme: real.theme };
}

// Mutates a sandbox slot (sandbox.session(...)) so it runs the user's packages. Returns the slot.
export function withRealExtensions(slot, mode = 'real') {
  const agent = slot.env.PI_CODING_AGENT_DIR;
  const base = prepareClone();
  const own = JSON.parse(readFileSync(join(agent, 'settings.json'), 'utf8'));
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ ...realSettings(mode), ...own }, null, 2), { mode: 0o600 });
  for (const name of copied) if (existsSync(join(source, name))) copyFileSync(join(source, name), join(agent, name));
  for (const name of ['npm', 'git', 'extensions', 'skills']) symlinkSync(join(base, name), join(agent, name));
  // The packages' own commands (browse for MCP, bun, git) must resolve as they do for the user.
  slot.env.PATH = `${slot.env.PATH}:${homedir()}/.bun/bin:/usr/local/bin:/opt/homebrew/bin`;
  slot.args = slot.args.filter(arg => arg !== '--no-extensions');
  return slot;
}
