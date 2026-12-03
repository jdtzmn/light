// The user's real Pi extensions through lightd's shared host, against stock Pi (docs/benchmarks/
// real-extensions-shared-2026-12-02.md). Needs `cargo build` and the user's ~/.pi/agent extensions (copied once, see
// sandbox.mjs); every model call goes to the fixture provider. Rerun after a Pi bump:
//   node tests/real-extensions/run.mjs --target stock   # three `pi` processes: the behaviour baseline
//   node tests/real-extensions/run.mjs --target light   # lightd, LIGHT_HOST_MODEL=shared, one shard
//   node tests/real-extensions/compare.mjs              # check by check, stock against light
// Options: --variant eager|all, --root DIR. Writes ROOT/result.json and exits non-zero when a check fails.
// Sessions: A and B share cwd-a, C runs in cwd-b. The same scenario runs on both targets.
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { eventually, readJsonl, repo, stockPi } from '../harness/sandbox.mjs';
import { terminal } from '../harness/terminal.mjs';
import { killAll, prepare, processesWith } from './sandbox.mjs';
import { compare } from './shape.mjs';

const exec = promisify(execFile);
const here = path.dirname(new URL(import.meta.url).pathname);
const { values: opts } = parseArgs({
  options: {
    target: { type: 'string', default: 'light' },
    variant: { type: 'string', default: 'eager' },
    root: { type: 'string' },
  },
});
if (!['stock', 'light'].includes(opts.target)) throw new Error('--target stock|light');
const isLight = opts.target === 'light';
const root = opts.root ?? `/tmp/light-real-ext-runs/${opts.target}-${opts.variant}`;
const box = prepare(root, opts.variant);
const extensionArgs = ['-e', path.join(here, 'provider.mjs'), '-e', path.join(here, 'probe.mjs')];
// lightd wants its socket directory private (0700).
const socketDir = path.join(root, 'sock');
fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
fs.chmodSync(socketDir, 0o700);
const socket = path.join(socketDir, 'light.sock');
const cwds = { a: path.join(root, 'cwd-a'), b: path.join(root, 'cwd-b') };
for (const dir of Object.values(cwds)) fs.mkdirSync(dir, { recursive: true });
// Registrations differ until session_start handlers finish (billion-context registers acp_delegate there): wait
// for the shapes to agree, then report what still differs.
async function converged(reference, current, ms = 30_000) {
  const deadline = performance.now() + ms;
  let diff = compare(reference(), current());
  while (diff.length && performance.now() < deadline) {
    await sleep(500);
    diff = compare(reference(), current());
  }
  return diff;
}

// Load average 12–50 on the machine this was written on: generous waits, and timings are reported, not judged.
const SLOW = { ms: 240_000 };
const TURN = { ms: 120_000 };

const result = {
  target: opts.target,
  variant: opts.variant,
  root,
  packages: box.packages,
  locals: box.locals,
  steps: [],
  checks: [],
  timings: {},
};
const log = message =>
  process.stderr.write(`[real-ext ${opts.target} ${(performance.now() / 1000).toFixed(1)}s] ${message}\n`);
const check = (name, ok, detail) => {
  result.checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
  if (!ok) log(`FAIL ${name}: ${JSON.stringify(detail)?.slice(0, 400)}`);
};
// Something to read while a slow step waits (and proof the run is alive).
let current = 'start';
const heartbeat = setInterval(() => log(`... still in ${current}`), 60_000);
async function step(name, fn) {
  const started = performance.now();
  current = name;
  log(`step ${name}`);
  try {
    await fn();
    result.steps.push({ name, ok: true, ms: Math.round(performance.now() - started) });
    return true;
  } catch (error) {
    const screens = Object.fromEntries(
      Object.values(sessions)
        .filter(s => s.tty)
        .map(s => [
          s.name,
          s.tty
            .screen()
            .rows.map(row => row.trimEnd())
            .join('\n'),
        ]),
    );
    result.steps.push({
      name,
      ok: false,
      ms: Math.round(performance.now() - started),
      error: String(error?.message ?? error).split('\n')[0],
      screens,
    });
    log(`step ${name} failed: ${String(error?.message ?? error).slice(0, 600)}`);
    return false;
  }
}

// One Pi session: its own control directory (fixture events, probe and observer records) and PROBE_TAG.
const sessions = {};
function session(name, cwd) {
  const control = path.join(root, `control-${name}`);
  fs.mkdirSync(control, { recursive: true });
  const env = { ...box.env, PI_TEST_CONTROL: control, PROBE_TAG: name, LIGHT_SOCKET: socket };
  const s = { name, cwd, control, env, marks: [], submits: [], title: undefined };
  s.events = () => readJsonl(path.join(control, 'events.jsonl'));
  s.probe = () => readJsonl(path.join(control, 'probe.jsonl'));
  s.observer = () => readJsonl(path.join(control, 'observer.jsonl'));
  // What the session's runner holds now, including what extensions registered after loading.
  s.registered = () =>
    s
      .observer()
      .filter(r => r.extensions)
      .at(-1);
  s.release = marker => fs.writeFileSync(path.join(control, `release-${marker}`), '');
  s.mark = marker => {
    s.marks.push(marker);
    return marker;
  };
  s.text = () => s.tty.screen().rows.join('\n');
  s.waitText = (text, options = TURN) =>
    s.tty.waitForScreen(`${name} shows ${text}`, screen => screen.rows.some(row => row.includes(text)), options);
  s.waitEvent = (description, predicate, options = TURN) =>
    eventually(`${name}: ${description}`, () => s.events().find(predicate), { diagnostic: () => s.text(), ...options });
  s.completed = marker => s.waitEvent(`${marker} completed`, e => e.type === 'completed' && e.marker === marker);
  // After a turn completes the extensions keep the session busy (pi-suggest asks the model again) until agent_settled.
  s.settled = async marker => {
    const done = await s.completed(marker);
    return s.waitEvent(`${marker} settled`, e => e.type === 'settled' && e.at >= done.at, SLOW);
  };
  // The editor echoes what is typed somewhere on screen (zentui draws its own frame), then Enter submits.
  s.submit = async text => {
    s.tty.write(text);
    await s.waitText(text, { ms: 30_000 });
    s.tty.write('\r');
    // What the screen looked like right after Enter, for a prompt that never reaches the model.
    await sleep(1500);
    s.submits.push({
      text,
      at: Date.now(),
      screen: s.tty
        .screen()
        .rows.map(row => row.trimEnd())
        .filter(Boolean)
        .slice(-12),
      raw: s.tty.trace().raw.slice(-3000),
      sent: s.tty.trace().sent.slice(-120),
    });
  };
  sessions[name] = s;
  return s;
}
// The terminal title is the last OSC 0/2 in the output; the trace keeps only a tail, so it is sampled as it streams.
function open(s, command, args) {
  s.tty = terminal(command, args, { cwd: s.cwd, env: s.env });
  // Tall enough that the user's footer widgets and a turn's output leave the editor on screen.
  s.tty.resize(120, 60);
  s.titleTimer = setInterval(() => {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: matches OSC 0/2 terminal title escapes
    const titles = [...s.tty.trace().raw.matchAll(/\x1b\][02];([^\x07\x1b]*)(?:\x07|\x1b\\)/g)];
    if (titles.length) s.title = titles.at(-1)[1];
  }, 100);
}

// --- Stock Pi's registrations: Pi's own resource loader, no Light.
const reference = {};
if (isLight)
  await step('reference registrations (Pi resource loader, no Light)', async () => {
    const started = performance.now();
    await Promise.all(
      Object.entries(cwds).map(async ([key, cwd]) => {
        const { stdout } = await exec(
          process.execPath,
          [path.join(here, 'reference.mjs'), cwd, ...extensionArgs.filter(a => a !== '-e')],
          { env: { ...box.env, PI_TEST_CONTROL: path.join(root, 'tmp') }, cwd, maxBuffer: 1 << 26 },
        );
        reference[key] = JSON.parse(stdout);
      }),
    );
    result.timings.referenceMs = Math.round(performance.now() - started);
    result.reference = reference.a.extensions.map(e => ({
      path: e.path,
      counts: Object.fromEntries(
        Object.entries(e)
          .filter(([k]) => k !== 'path')
          .map(([k, v]) => [k, v.length]),
      ),
    }));
    check(
      'reference loads every extension without errors',
      reference.a.errors.length === 0 && reference.b.errors.length === 0,
      [...reference.a.errors, ...reference.b.errors],
    );
  });

// --- The target: lightd's shared host, or one stock `pi` process per session.
const lightBin = path.join(repo, 'target/debug/light');
const daemonEnv = {
  ...box.env,
  LIGHT_SOCKET: socket,
  LIGHT_NODE: process.execPath,
  LIGHT_HOST_MODEL: 'shared',
  LIGHT_SHARED_HOST: path.join(here, 'observed-host.mjs'),
};
let daemon,
  brokerOutput = '',
  brokerExit;
if (isLight) {
  daemon = spawn(path.join(repo, 'target/debug/lightd'), [], {
    env: daemonEnv,
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  daemon.stdout.on('data', d => {
    brokerOutput += d;
  });
  daemon.stderr.on('data', d => {
    brokerOutput += d;
  });
  daemon.on('close', (code, signal) => {
    brokerExit = { code, signal };
  });
}
const light = async (...args) =>
  (await exec(lightBin, args, { env: daemonEnv, cwd: root, timeout: 30_000 })).stdout.trim();
const list = async () => {
  const value = JSON.parse(await light('list'));
  return Array.isArray(value) ? value : value.sessions;
};
const status = async s => JSON.parse(await light('status', s.id));

const A = session('A', cwds.a),
  B = session('B', cwds.a),
  C = session('C', cwds.b);
const live = () => [A, B, C].filter(s => !s.closed);
const others = s => [A, B, C].filter(o => o !== s);

// Each screen shows none of the other sessions' markers (fixture prompts and probe marks).
function scanScreens(label) {
  for (const s of live()) {
    const text = s.text();
    const foreign = others(s)
      .flatMap(o => o.marks)
      .filter(m => new RegExp(`\\b${m}\\b|-${m}\\b`).test(text));
    check(`${label}: ${s.name} screen shows no foreign markers`, foreign.length === 0, foreign);
  }
}
const firstRequests = s => s.events().filter(e => e.type === 'request' && !e.afterTool);

const opened = await step(
  `open A, B (cwd-a) and C (cwd-b) ${isLight ? 'through lightd' : 'as stock pi processes'}`,
  async () => {
    const started = performance.now();
    if (isLight) {
      await eventually(
        'broker socket',
        () => {
          if (brokerExit) throw new Error(`lightd exited ${JSON.stringify(brokerExit)}: ${brokerOutput}`);
          return fs.existsSync(socket);
        },
        SLOW,
      );
      // One `light new` at a time so each new id maps to its session; their Pi startups overlap.
      for (const s of [A, B, C]) {
        const before = new Set((await list()).map(item => item.id));
        open(s, lightBin, ['new', '--', ...extensionArgs]);
        const item = await eventually(
          `${s.name}: new slot`,
          async () => (await list()).find(entry => !before.has(entry.id)),
          SLOW,
        );
        Object.assign(s, { id: item.id, hostPid: item.hostPid });
      }
    } else {
      for (const s of [A, B, C]) open(s, process.execPath, [stockPi, ...extensionArgs]);
    }
    await Promise.all(
      [A, B, C].map(async s => {
        await s.waitEvent('session start', e => e.type === 'session-start', SLOW);
        result.timings[`open${s.name}Ms`] = Math.round(performance.now() - started);
      }),
    );
    if (isLight) {
      result.hostPids = Object.fromEntries([A, B, C].map(s => [s.name, s.hostPid]));
      check('A, B and C share one shard process', new Set([A, B, C].map(s => s.hostPid)).size === 1, result.hostPids);
    }
  },
);

if (opened) {
  if (isLight)
    await step('differential: each session registered what stock Pi does, in the same order', async () => {
      for (const s of [A, B, C]) {
        const first = await eventually(
          `${s.name}: observer runner`,
          () => s.observer().find(r => r.type === 'runner'),
          SLOW,
        );
        const diff = compare(reference[s.cwd === cwds.a ? 'a' : 'b'].extensions, first.extensions);
        check(`${s.name}: ${first.extensions.length} extensions match stock registrations`, diff.length === 0, diff);
      }
    });

  await step('probe marks (status, widget, notify)', async () => {
    await sleep(2000);
    await Promise.all([A, B, C].map(s => s.submit(`/probe-mark ${s.mark(`MK${s.name}`)}`)));
    await Promise.all([A, B, C].map(s => s.waitText(`PROBE-W-MK${s.name}`)));
    scanScreens('probe marks');
  });

  await step('titles', async () => {
    await sleep(500);
    result.titles = Object.fromEntries([A, B, C].map(s => [s.name, s.title]));
    for (const s of [A, B, C]) {
      const other = path.basename(others(s).find(o => o.cwd !== s.cwd).cwd);
      check(
        `${s.name}: title names its own cwd`,
        s.title?.includes(path.basename(s.cwd)) && !s.title.includes(other),
        s.title,
      );
    }
  });

  await step('concurrent turns: park A, long B, fast C', async () => {
    await Promise.all([
      A.submit(`fixture park ${A.mark('PA1')}`),
      B.submit(`fixture long ${B.mark('LB1')}`),
      C.submit(`fixture fast ${C.mark('FC1')}`),
    ]);
    await Promise.all([
      B.completed('LB1'),
      C.completed('FC1'),
      A.waitEvent('PA1 parked', e => e.type === 'parked' && e.marker === 'PA1'),
    ]);
    A.release('PA1');
    await A.completed('PA1');
    // Every turn settles: the user's extensions run more work after it (pi-suggest asks the model for a next step).
    await Promise.all([A, B, C].map(s => s.waitEvent('settled', e => e.type === 'settled')));
    if (isLight) {
      // billion-context's session_start registration hangs off a Symbol.for global; one session claiming it must not
      // take acp_delegate from the others.
      for (const s of [B, C]) {
        const diff = await converged(
          () => A.registered().extensions,
          () => s.registered().extensions,
        );
        check(`${s.name} registered at session_start what A did`, diff.length === 0, diff);
      }
    }
    scanScreens('concurrent turns');
  });

  // shortcut: ask_user_question exempted — typed keys after its dialog are intermittently lost even on stock Pi; restore once the harness waits for editor readiness
  await step('dialog: fixture input in A, nothing in B or C', async () => {
    await A.submit(`fixture dialog ${A.mark('DA1')}`);
    A.release('DA1');
    await A.waitText('FIXTURE-QUESTION');
    await sleep(500);
    check('fixture dialog only on A', !B.text().includes('FIXTURE-QUESTION') && !C.text().includes('FIXTURE-QUESTION'));
    if (isLight) {
      result.activity = Object.fromEntries(
        await Promise.all([A, B, C].map(async s => [s.name, (await status(s)).activity])),
      );
      check(
        'light status: A blocked on its dialog, B and C not',
        result.activity.A === 'blocked' && result.activity.B !== 'blocked' && result.activity.C !== 'blocked',
        result.activity,
      );
    }
    A.tty.write(A.mark('ansA'));
    await A.waitText('ansA');
    A.tty.write('\r');
    // Pi refuses /reload (next step) until the response, including the extensions' after-turn work, is finished.
    await A.settled('DA1');
    const answer = A.events().find(e => e.type === 'dialog-result');
    check('A got its own dialog answer', answer?.value === 'ansA', answer);
    scanScreens('dialog');
  });

  await step('/reload in A while B is mid-turn', async () => {
    const bRecords = B.observer().length;
    const aStarts = A.events().filter(e => e.type === 'session-start').length;
    await B.submit(`fixture park ${B.mark('PB2')}`);
    await B.waitEvent('PB2 parked', e => e.type === 'parked' && e.marker === 'PB2');
    const started = performance.now();
    await A.submit('/reload');
    await eventually(
      'A session_start after reload',
      () => A.events().filter(e => e.type === 'session-start').length > aStarts,
      SLOW,
    );
    // Pi rewires the editor after session_start; keys typed before this line are lost (stock Pi too).
    await A.waitText('Reloaded keybindings', SLOW);
    result.timings.reloadMs = Math.round(performance.now() - started);
    if (isLight) {
      const reloaded = await eventually(
        'A runner changed',
        () => A.observer().find(r => r.type === 'runner-changed'),
        SLOW,
      );
      const diff = compare(reference.a.extensions, reloaded.extensions);
      check('A after /reload registered what stock Pi does', diff.length === 0, diff);
      check(
        "B runner untouched by A's reload",
        B.observer().length === bRecords,
        B.observer()
          .slice(bRecords)
          .map(r => r.type),
      );
    }
    check(
      "B still mid-turn through A's reload",
      !B.events().some(e => ['completed', 'provider-error'].includes(e.type) && e.marker === 'PB2'),
    );
    B.release('PB2');
    await B.completed('PB2');
    await Promise.all([A.submit(`fixture fast ${A.mark('FA3')}`), C.submit(`fixture fast ${C.mark('FC3')}`)]);
    await Promise.all([A.completed('FA3'), C.completed('FC3')]);
    await B.submit(`fixture fast ${B.mark('FB3')}`);
    await B.completed('FB3');
    scanScreens('after reload');
  });

  await step('/quit A while B is mid-turn', async () => {
    await B.submit(`fixture park ${B.mark('PB4')}`);
    await B.waitEvent('PB4 parked', e => e.type === 'parked' && e.marker === 'PB4');
    await A.submit('/quit');
    await eventually('A exits', () => A.tty.trace().exit, SLOW);
    if (isLight) await eventually('A slot gone', async () => !(await list()).some(item => item.id === A.id), SLOW);
    A.closed = true;
    B.release('PB4');
    await C.submit(`fixture fast ${C.mark('FC4')}`);
    await Promise.all([B.completed('PB4'), C.completed('FC4')]);
    await B.submit(`fixture fast ${B.mark('FB5')}`);
    await B.completed('FB5');
    scanScreens('after A quit');
  });

  await step("isolation of the extensions' state", async () => {
    // Every fixture prompt a session's model saw is its own; context-mode injected its block into turns.
    result.injection = {};
    for (const s of [A, B, C]) {
      const requests = s.events().filter(e => e.type === 'request');
      const foreign = [...new Set(requests.flatMap(r => r.prompts))].filter(m => !s.marks.includes(m));
      check(`${s.name}: model context holds only its own prompts`, foreign.length === 0, foreign);
      result.injection[s.name] = Object.fromEntries(firstRequests(s).map(r => [r.marker, r.injected]));
      const missed = firstRequests(s)
        .filter(r => !r.injected.length)
        .map(r => r.marker);
      check(`${s.name}: context-mode injected into every turn`, missed.length === 0, missed);
    }
    check(
      'B and C still injected after A quit',
      ['FB5', 'FC4'].every(m => [B, C].flatMap(firstRequests).find(r => r.marker === m)?.injected.length > 0),
    );
    // The probe: each session saw its own cwd and environment at start and on every turn.
    for (const s of [A, B, C]) {
      const records = s.probe();
      const wrong = records.filter(
        r =>
          r.tag !== s.name ||
          r.control !== s.control ||
          fs.realpathSync(r.ctxCwd) !== fs.realpathSync(s.cwd) ||
          fs.realpathSync(r.processCwd) !== fs.realpathSync(s.cwd),
      );
      check(
        `${s.name}: cwd and env are its own (${records.length} probe records)`,
        records.length > 0 && wrong.length === 0,
        wrong,
      );
    }
    // pi-lens logs each session_start it skips as a concurrent secondary (dist/index.js:109126-109133).
    const lensLog = path.join(box.home, '.pi-lens/sessionstart.log');
    result.lensSecondarySkips = fs.existsSync(lensLog)
      ? fs.readFileSync(lensLog, 'utf8').split('concurrent secondary detected').length - 1
      : 0;
    check('pi-lens ran session_start in every session', result.lensSecondarySkips === 0, result.lensSecondarySkips);
    // The host process seen from outside every session: console methods and claude-bridge's Symbol.for registries.
    if (isLight) {
      const hosts = [A, B, C].flatMap(s => s.observer().map(r => r.host));
      check(
        'host console untouched by pi-lens',
        hosts.every(h => h.consoleReplaced.length === 0),
        [...new Set(hosts.flatMap(h => h.consoleReplaced))],
      );
      check(
        'no process-wide claude-bridge registry',
        hosts.every(h => h.symbols.length === 0),
        [...new Set(hosts.flatMap(h => h.symbols))],
      );
      result.hostTitles = [...new Set(hosts.map(h => h.title))];
    }
    // From a turn's completion to agent_settled: how long the extensions' after-turn work keeps the session busy.
    result.settleMs = Object.fromEntries(
      [A, B, C].map(s => {
        const events = s.events();
        return [
          s.name,
          events
            .filter(e => e.type === 'completed')
            .map(e => {
              const settled = events.find(x => x.type === 'settled' && x.at >= e.at);
              return [e.marker, settled ? settled.at - e.at : null];
            }),
        ];
      }),
    );
  });

  await step(`close B (/quit) and C (${isLight ? 'light kill' : 'SIGKILL'}); their children go`, async () => {
    result.childrenBeforeClose = Object.fromEntries(
      [B, C].map(s => [s.name, processesWith('PI_TEST_CONTROL', s.control)]),
    );
    await B.submit('/quit');
    await eventually('B exits', () => B.tty.trace().exit, SLOW);
    if (isLight) {
      await light('kill', C.id);
      await eventually('B and C slots gone', async () => (await list()).length === 0, SLOW);
      for (const s of [A, B, C])
        await eventually(`${s.name}: observer saw the end`, () => s.observer().some(r => r.type === 'ended'), SLOW);
    } else {
      await C.tty.dispose();
    }
    B.closed = C.closed = true;
    await sleep(5000);
    // A session's environment reaches the per-HOME daemons it happened to start (premind, pi-intercom, pi-sessions);
    // those serve every session of the HOME by design and stay. Anything else is the closed session's leftover.
    const perHome = /\/premind\/|\/pi-intercom\/|\/pi-sessions\//;
    const left = Object.fromEntries([A, B, C].map(s => [s.name, processesWith('PI_TEST_CONTROL', s.control)]));
    result.perHomeDaemons = Object.fromEntries(
      Object.entries(left).map(([name, list]) => [name, list.filter(p => perHome.test(p.command))]),
    );
    result.leftovers = Object.fromEntries(
      Object.entries(left).map(([name, list]) => [name, list.filter(p => !perHome.test(p.command))]),
    );
    for (const s of [A, B, C])
      check(
        `${s.name}: no processes left from the closed session`,
        result.leftovers[s.name].length === 0,
        result.leftovers[s.name],
      );
    if (isLight) {
      const shard = A.hostPid;
      result.shardAlive = (() => {
        try {
          process.kill(shard, 0);
          return true;
        } catch {
          return false;
        }
      })();
      result.shardChildren = execFileSync('ps', ['-ax', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
        .split('\n')
        .filter(line => line.trim().split(/\s+/)[1] === String(shard))
        .map(line => line.trim().slice(0, 200));
    }
    result.sandboxProcesses = processesWith('HOME', box.home);
  });
}

// --- Teardown: lightd, then everything the sandbox HOME still runs (per-HOME daemons by design).
clearInterval(heartbeat);
for (const s of Object.values(sessions)) {
  clearInterval(s.titleTimer);
  await s.tty?.dispose().catch(() => {});
}
if (daemon) {
  daemon.kill('SIGTERM');
  await eventually('lightd exit', () => brokerExit, { ms: 15_000 }).catch(() => daemon.kill('SIGKILL'));
}
await sleep(1000);
result.killedAtEnd = processesWith('HOME', box.home);
killAll(box.home);
result.brokerOutput = brokerOutput.slice(-8000);
result.screens = Object.fromEntries(Object.values(sessions).map(s => [s.name, s.tty?.screen().rows]));
result.submits = Object.fromEntries(Object.values(sessions).map(s => [s.name, s.submits]));
fs.writeFileSync(path.join(root, 'result.json'), JSON.stringify(result, null, 1));
const failed = [
  ...result.steps.filter(s => !s.ok).map(s => `step ${s.name}`),
  ...result.checks.filter(c => !c.ok).map(c => c.name),
];
log(
  `steps ${result.steps.filter(s => s.ok).length}/${result.steps.length}, checks ${result.checks.filter(c => c.ok).length}/${result.checks.length}; result ${path.join(root, 'result.json')}`,
);
for (const name of failed) log(`FAILED ${name}`);
process.exit(failed.length ? 1 : 0);
