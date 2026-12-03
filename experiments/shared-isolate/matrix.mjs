// Driver. Each run is a fresh child process (sandbox env must exist before Pi loads):
//   node matrix.mjs crosstalk <variant>...      variants: none | all | eager | pkg:<name> | local:<file> | each
//   node matrix.mjs memory <same|distinct> <count>... [--none|--eager]
//   node matrix.mjs churn <count> [--eager] | percopy [--eager]
// Copies experiment (2026-12-02): --copies=own|graph, --ledger, --out=<dir under here>, --rep=<n> (name suffix).
// VM loader experiment (2026-12-02): --vm (per-session module registries, vm-loader.mjs); differential scenario.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LOCAL_EXTENSIONS, NODE, packageName, prepare, userSettings } from './sandbox.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const [scenario, ...args] = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith('--')));
const rest = args.filter(a => !a.startsWith('--'));
const option = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const outDir = path.join(here, option('out') ?? 'results');
fs.mkdirSync(outDir, { recursive: true });
const copies = option('copies');
const vm = flags.has('--vm');
const extra = { ...(copies ? { copies } : {}), ...(flags.has('--ledger') ? { ledger: true } : {}), ...(vm ? { vm: true } : {}), ...(option('snapshots') ? { snapshots: option('snapshots').split(',') } : {}), ...(option('share') ? { share: option('share').split(',') } : {}) };
const suffix = `${copies ? `-copies-${copies}` : vm ? `-vm${option('share') ? '-share' : ''}` : flags.has('--ledger') ? '-ledger' : ''}${option('rep') ? `-r${option('rep')}` : ''}`;

// Every installed package that can carry extensions, plus each local extension file.
export const eachVariant = () => [
  ...userSettings().packages.map(packageName).filter(name => !['entities', 'highlight.js'].includes(name)).map(name => `pkg:${name}`),
  ...LOCAL_EXTENSIONS.map(file => `local:${file}`),
];

function footprint(pid) {
  try {
    const out = execFileSync('/usr/bin/footprint', ['-p', String(pid)], { encoding: 'utf8' });
    const match = /phys_footprint:\s*([\d.]+)\s*([KMG]B)/.exec(out) ?? /Footprint:\s*([\d.]+)\s*([KMG]B)/.exec(out);
    if (!match) return undefined;
    return Number(match[1]) * { KB: 1 / 1024, MB: 1, GB: 1024 }[match[2]];
  } catch { return undefined; }
}
const rssMiB = pid => Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) / 1024;

// Extensions start detached daemons/brokers (premind, pi-intercom, pi-sessions). They inherit the run's sandbox
// HOME, so every process whose environment (ps -E) carries it is this run's to kill.
function killStrays(home) {
  const rows = execFileSync('/bin/ps', ['-axE', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 << 20 }).split('\n');
  const strays = rows.filter(r => r.includes(`HOME=${home} `)).map(r => Number(r.trim().split(/\s+/)[0])).filter(pid => pid !== process.pid);
  for (const pid of strays) try { process.kill(pid, 'SIGKILL'); } catch {}
  return strays.length;
}

function runChild(name, variant, config) {
  const sandbox = prepare(variant, name);
  const full = { name, outDir, root: sandbox.root, cwdA: sandbox.cwdA, cwdB: sandbox.cwdB, ...extra, ...config };
  return new Promise(resolve => {
    const started = Date.now();
    // vm.SourceTextModule (hooks.mjs detects bindings a module already declares) and vm.SyntheticModule (vm-loader.mjs)
    // need --experimental-vm-modules; vm-loader.mjs resolves with import.meta.resolve(specifier, parent).
    const nodeFlags = copies ? ['--experimental-vm-modules', '--no-warnings'] : vm ? ['--experimental-vm-modules', '--experimental-import-meta-resolve', '--no-warnings'] : [];
    const child = spawn(NODE, ['--expose-gc', ...nodeFlags, path.join(here, 'run.mjs'), JSON.stringify(full)], {
      cwd: sandbox.cwdA, env: { ...sandbox.env, ...(process.env.LIGHT_VM_CACHE ? { LIGHT_VM_CACHE: process.env.LIGHT_VM_CACHE } : {}) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const measured = {};
    let stdout = 0, stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.length; });
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    child.on('message', message => {
      if (!message?.measure) return;
      measured[message.measure] = { footprintMiB: footprint(child.pid), rssMiB: rssMiB(child.pid) };
      child.send(`measured:${message.measure}`);
    });
    const kill = setTimeout(() => child.kill('SIGKILL'), (config.deadlineMs ?? 240000) + 30000);
    child.on('exit', (code, signal) => {
      clearTimeout(kill);
      const strays = killStrays(sandbox.env.HOME);
      const file = path.join(outDir, `${name}.json`);
      const result = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { name, missing: true };
      Object.assign(result, { variant, packages: sandbox.packages, locals: sandbox.locals, exit: { code, signal }, wallMs: Date.now() - started, straysKilled: strays, realStdoutBytes: stdout, stderrTail: stderr.slice(-4000), measured });
      fs.writeFileSync(file, JSON.stringify(result, null, 1));
      const failed = (result.steps ?? []).filter(s => !s.ok).map(s => s.name);
      const badChecks = (result.checks ?? []).filter(c => !c.ok).map(c => c.name);
      console.log(`${name}: exit ${code ?? signal} ${result.wallMs}ms steps-failed=${JSON.stringify(failed)} checks-failed=${JSON.stringify(badChecks)} failures=${result.failures?.length ?? '?'} retained=${JSON.stringify(result.retention?.retained)} ${JSON.stringify(measured)}`);
      resolve(result);
    });
  });
}

const slug = variant => variant.replace(/[^a-zA-Z0-9.-]+/g, '_');
if (scenario === 'crosstalk') {
  const variants = rest.flatMap(v => (v === 'each' ? eachVariant() : [v]));
  for (const variant of variants) {
    await runChild(`crosstalk-${slug(variant)}${suffix}`, variant, { scenario: 'crosstalk', heapSnapshot: flags.has('--heap') });
  }
} else if (scenario === 'memory') {
  const [layout, ...counts] = rest;
  const variant = flags.has('--none') ? 'none' : flags.has('--eager') ? 'eager' : 'all';
  for (const count of counts.map(Number)) {
    await runChild(`memory-${variant}-${layout}-${count}${suffix}`, variant, { scenario: 'memory', layout, count, deadlineMs: 600000 });
  }
} else if (scenario === 'churn' || scenario === 'percopy' || scenario === 'differential') {
  const variant = flags.has('--eager') ? 'eager' : 'all';
  const count = Number(rest[0] ?? 6);
  await runChild(`${scenario}-${variant}${scenario === 'churn' ? `-${count}` : ''}${suffix}`, variant, { scenario, count, deadlineMs: 900000 });
} else {
  console.error('usage: matrix.mjs crosstalk <variant>... [--heap] | memory <same|distinct> <count>... [--none|--eager] | churn <count> | percopy  [--copies=own|graph] [--ledger] [--out=dir] [--rep=n]');
  process.exitCode = 2;
}
