import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { BackgroundWork, BUSY_CHANNEL, leaveTool } from '../background-work.mjs';
import { HostController, SUBMIT_HOLD_MS } from '../controller.mjs';
import { launch, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { cleanup, startWorkerHost } from './worker-helpers.mjs';

const extension = fileURLToPath(new URL('./fixtures/background-work.mjs', import.meta.url));

// A session as Pi's AgentSession has it: its tools, made anew at each refresh, and its extensions' event bus.
function fakeSession(execute) {
  const session = {
    resourceLoader: { eventBus: createEventBus() },
    extensionRunner: {},
    agent: { state: {} },
    _refreshToolRegistry() {
      const tool = { name: 'run', execute };
      this._toolRegistry = new Map([['run', tool]]);
      // Pi declares a copy of a tool whose description a loadout changes.
      this.agent.state.tools = [{ ...tool, description: 'changed' }];
    },
  };
  session._refreshToolRegistry();
  return session;
}

const sleeper = (t, options) => {
  const child = spawn('/bin/sleep', ['60'], { stdio: 'ignore', ...options });
  t.after(() => child.kill('SIGKILL'));
  return child;
};

test('a process counts while it runs if a tool call started it, however late, and not otherwise', async t => {
  let start;
  const session = fakeSession(() => start());
  let changes = 0;
  const work = new BackgroundWork(() => changes++);
  t.after(() => work.close());
  assert.deepEqual(work.watch(session), []);
  const run = () => session._toolRegistry.get('run').execute();

  sleeper(t);
  assert.equal(work.running, 0, 'started outside a tool call');

  start = async () => sleeper(t);
  const child = await run();
  assert.equal(work.running, 1);
  await tick();
  assert.equal(changes, 1);
  // Its owner dropping its listeners must not leave it counted for ever.
  child.removeAllListeners('exit');
  child.kill('SIGKILL');
  await eventually('exit seen', () => work.running === 0);

  const later = Promise.withResolvers();
  start = async () => void setTimeout(() => later.resolve(sleeper(t)), 20);
  await run();
  sleeper(t);
  assert.equal(work.running, 0, 'nothing yet, and one started meanwhile outside it is not the tool call’s');
  const late = await later.promise;
  assert.equal(work.running, 1);
  late.kill('SIGKILL');
  await once(late, 'exit');
  assert.equal(work.running, 0);

  // The tools Pi makes at its next refresh, and the copies it declares, are tool calls too.
  session._refreshToolRegistry();
  start = () => sleeper(t);
  session.agent.state.tools[0].execute();
  assert.equal(work.running, 1);
});

test('a daemon does not count, a detached process its owner waits for does, nor does one that failed to start', async t => {
  let start;
  const session = fakeSession(() => start());
  const work = new BackgroundWork();
  t.after(() => work.close());
  work.watch(session);
  const run = () => session._toolRegistry.get('run').execute();

  start = () => sleeper(t, { detached: true });
  const child = run();
  assert.equal(work.running, 1, 'detached alone is how background jobs are run');
  child.unref();
  assert.equal(work.running, 0, 'let go of: it outlives the host');
  start = () => sleeper(t).unref();
  run();
  assert.equal(work.running, 1, 'unref’d but not detached');

  start = () => spawn('/nonexistent/command').on('error', () => {});
  run();
  assert.equal(work.running, 1);
});

test('a turn started from a tool call’s process is not that tool call', async t => {
  const session = fakeSession(async () => {
    const back = leaveTool();
    sleeper(t);
    back();
  });
  const work = new BackgroundWork();
  t.after(() => work.close());
  work.watch(session);
  await session._toolRegistry.get('run').execute();
  assert.equal(work.running, 0);
});

test('two sessions in one process count apart, and a closed one no more', async t => {
  const works = [new BackgroundWork(), new BackgroundWork()];
  const sessions = works.map(() => fakeSession(() => sleeper(t)));
  works.forEach((work, i) => void work.watch(sessions[i]));
  sessions[0]._toolRegistry.get('run').execute();
  assert.deepEqual(
    works.map(work => work.running),
    [1, 0],
  );
  works[0].close();
  sessions[0]._toolRegistry.get('run').execute();
  works[0].watch(sessions[0]);
  assert.equal(works[0].running, 0);
  works[1].close();
});

test('an extension holds the session busy by id, until it lets go or is gone', async t => {
  const lines = [];
  let changes = 0;
  const work = new BackgroundWork(
    () => changes++,
    line => lines.push(line),
  );
  t.after(() => work.close());
  const session = fakeSession(() => {});
  work.watch(session);
  const say = (id, busy, to = session) => to.resourceLoader.eventBus.emit(BUSY_CHANNEL, { id, busy });

  say('a', true);
  say('a', true);
  say('b', true);
  assert.equal(work.running, 2);
  assert.equal(changes, 0, 'never told from inside the extension');
  await tick();
  assert.equal(changes, 3);
  say('a', false);
  say('never', false);
  assert.equal(work.running, 1);

  for (const message of [undefined, null, 'busy', { id: 'x' }, { busy: true }, { id: 1, busy: true }])
    session.resourceLoader.eventBus.emit(BUSY_CHANNEL, message);
  assert.equal(work.running, 1);
  assert.equal(lines.length, 1, 'said once');
  assert.match(lines[0], /light:busy takes/);

  // A /reload keeps the session and its bus, and has new extensions.
  session.extensionRunner = {};
  assert.equal(work.running, 0);
  say('b', true);
  assert.equal(work.running, 1);

  const next = fakeSession(() => {});
  work.watch(next);
  assert.equal(work.running, 0, 'the session it was said for is over');
  say('b', true);
  assert.equal(work.running, 0);
  say('c', true, next);
  assert.equal(work.running, 1);
});

test('a submit that never settles stops counting after the hold, with a log line', () => {
  const host = new HostController();
  const lines = [];
  host.emit = line => lines.push(line);
  host.submits.set({}, Date.now());
  assert.equal(host.submitting, 1);
  host.submits.set({}, Date.now() - SUBMIT_HOLD_MS);
  assert.equal(host.submitting, 1);
  assert.match(lines[0].log, /a submit has not settled in 30 min/);
});

test("lightd's moves wait for background work, and the shared host's demote of a stalling session does not", () => {
  const host = new HostController();
  const session = fakeSession(() => {});
  host.mode = { session };
  host.work.watch(session);
  session.resourceLoader.eventBus.emit(BUSY_CHANNEL, { id: 'job', busy: true });
  host.notBetweenTurns = () => undefined;
  host.feed = undefined;
  host.status = () => ({ ok: true, activity: 'idle' });
  const reply = host.relocationReply({});
  assert.equal(reply.idle, false);
  assert.equal(reply.busy, 'background work is running');
  assert.equal(host.notBetweenTurns(), undefined, 'boundary() sees a session between turns');
  host.work.close();
});

// Each host model, with a real Pi: { tty, request } for a session of it.
const hosts = {
  async dedicated(slot, after) {
    const live = launch(slot);
    after(() => live.tty.dispose());
    return live;
  },
  async worker(slot, after) {
    const host = await startWorkerHost();
    after(() => host.dispose());
    const tty = await host.spawn('a', slot);
    after(() => tty.dispose());
    return { tty, request: tty.request };
  },
  async shared(slot, after) {
    const host = await startSharedHost();
    after(() => host.dispose());
    const tty = await host.spawn('a', slot);
    after(() => tty.dispose());
    return { tty, request: tty.request };
  },
};

for (const [model, start] of Object.entries(hosts))
  test(`${model} host: a session is not idle to end while a tool call's process runs or an extension says so`, {
    timeout: 120000,
  }, async t => {
    const after = cleanup(t);
    const sandbox = createSandbox();
    after(() => sandbox.dispose());
    const slot = sandbox.session('a');
    slot.args = [...slot.args.slice(0, -2), '--extension', extension, '--tools', 'leave_running'];
    const pids = () => {
      const file = join(slot.control, 'pids');
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(Number) : [];
    };
    const kill = pid => {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    };
    after(() => pids().forEach(kill));
    const { tty, request } = await start(slot, after);
    const relocate = () => request('relocate').catch(() => undefined);
    const idle = what => eventually(what, async () => (await relocate())?.idle, { ms: 20000 });
    const busy = what =>
      eventually(what, async () => (await relocate())?.busy === 'background work is running', { ms: 20000 });
    const call = async (how, count) => {
      const before = pids().length;
      await typeAndSubmit(tty, `fixture call leave_running {"how":"${how}"}`);
      return eventually(`${how} started`, () => pids().length === before + count && pids().at(-1), { ms: 20000 });
    };

    await idle('idle with a process the extension started by itself');
    assert.equal(pids().length, 1);

    const job = await call('job', 1);
    await busy('the job runs');
    const { feed } = await request('status');
    assert.deepEqual([feed.tasks, feed.turn, feed.tools], [1, false, 0]);
    kill(job);
    await idle('the job ended');

    const late = await call('later', 1);
    await busy('the late job runs');
    kill(late);
    await idle('the late job ended');

    await call('daemon', 1);
    await idle('a daemon outlives the host');

    await typeAndSubmit(tty, '/hold on');
    await busy('held');
    await typeAndSubmit(tty, '/hold off');
    await idle('let go');

    // What /reload and /new end, and what they do not.
    await typeAndSubmit(tty, '/hold on');
    await busy('held again');
    await typeAndSubmit(tty, '/reload');
    await idle('reloaded');
    await typeAndSubmit(tty, '/hold on');
    await busy('held by the reloaded extension');
    const kept = await call('job', 1);
    await typeAndSubmit(tty, '/hold off');
    await busy('the job alone');
    await typeAndSubmit(tty, '/new');
    // The new session's own process shows it has started.
    await eventually('new session', () => pids().at(-1) !== kept, { ms: 20000 });
    await eventually('settled', async () => (await request('status')).feed.starting === false);
    await busy('the job still runs in this host');
    kill(kept);
    // A session with no entries has no file yet, so lightd has nothing to move: ask the feed.
    await eventually('no work left', async () => (await request('status')).feed.tasks === 0, { ms: 20000 });

    writeFileSync(join(slot.control, 'hold-at-start'), '');
    await typeAndSubmit(tty, '/new');
    await eventually('held from session_start', async () => (await request('status')).feed.tasks === 1, { ms: 20000 });
  });
