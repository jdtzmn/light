import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { connected, has, launch, terminal, typeAndSubmit } from './helpers.mjs';

const stockCli = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url)
  .pathname;

async function started(t, slot, options) {
  const live = launch(slot, options);
  t.after(() => live.tty.dispose());
  await live.tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
  if (live.socket) await connected(live);
  return live;
}

// Napping must leave the PTY silent; anything written would land on the client's screen behind Pi's back.
async function silentWhile(live, action) {
  await new Promise(resolve => setTimeout(resolve, 100));
  const before = live.tty.output();
  await action();
  assert.equal(live.tty.output(), before, 'napped host wrote to its PTY');
}

for (const profile of ['fullscreen', 'regular']) {
  test(`${profile}: host renders the same startup screen as stock Pi`, { timeout: 30000 }, async t => {
    const sandbox = createSandbox({ profile });
    t.after(() => sandbox.dispose());
    // Same label in two sandboxes so cwd-derived text differs only by the sandbox root.
    const stock = createSandbox({ profile });
    t.after(() => stock.dispose());
    const slot = sandbox.session('parity');
    const plain = stock.session('parity');
    const live = await started(t, slot);
    const tty = terminal(process.execPath, [stockCli, ...plain.args], { cwd: plain.cwd, env: plain.env });
    t.after(() => tty.dispose());
    const ready = await tty.waitForScreen('stock fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
    const normalize = (screen, root) => ({ ...screen, rows: screen.rows.map(row => row.replaceAll(root, '<root>')) });
    await eventually(
      'parity',
      () => {
        const ours = normalize(live.tty.screen(), sandbox.root);
        return JSON.stringify(ours) === JSON.stringify(normalize(tty.screen(), stock.root)) || undefined;
      },
      { diagnostic: () => JSON.stringify({ host: live.tty.screen(), stock: ready }) },
    );
  });
}

test('a nap is refused while the agent works, then granted and woken once it has answered', {
  timeout: 30000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('stream');
  const live = await started(t, slot);
  await typeAndSubmit(live.tty, 'fixture park A');
  await live.tty.waitForScreen('first chunk', screen => has(screen, 'A-chunk1'));
  assert.equal((await live.request('status')).activity, 'working');

  const refused = await live.request('nap');
  assert.deepEqual([refused.ok, refused.renderer], [false, 'awake']);
  assert.match(refused.reason, /agent is working/);
  slot.release('A');
  await live.tty.waitForScreen('completed answer', screen => has(screen, 'A-complete'));
  await eventually('idle', async () => (await live.request('status')).activity === 'idle' || undefined);

  const napped = await live.request('nap');
  assert.deepEqual([napped.ok, napped.renderer, napped.activity], [true, 'napped', 'idle']);
  await silentWhile(live, async () => {
    // Keys typed at a napped host are dropped, not echoed or queued into the editor.
    live.tty.write('zzz');
    await new Promise(resolve => setTimeout(resolve, 200));
  });

  const awake = await live.request('wake');
  assert.deepEqual([awake.ok, awake.renderer, awake.activity], [true, 'awake', 'idle']);
  const screen = await live.tty.waitForScreen('completed answer', screen => has(screen, 'A-complete'));
  assert.ok(!has(screen, 'zzz'), 'input typed while napped reached the editor');
  assert.equal(slot.events().filter(event => event.type === 'request').length, 1);
});

test('a turn an extension starts while napped wakes the host at once and streams into one live message', {
  timeout: 30000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('midturn');
  const live = await started(t, slot);
  assert.equal((await live.request('nap')).renderer, 'napped');
  slot.trigger('agent');
  const screen = await live.tty.waitForScreen('completed', screen => has(screen, 'selfstarted-complete'));
  const status = await live.request('status');
  assert.deepEqual([status.renderer, status.woke], ['awake', 'agent']);
  const rows = screen.rows.filter(row => row.includes('selfstarted-complete'));
  assert.equal(rows.length, 1, `assistant message drawn ${rows.length} times`);
  assert.ok(has(screen, 'Warning: ripgrep not found'), 'launch notices survive a nap');
});

test('a warning raised while napped wakes the host and is still there after it', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('warning');
  const live = await started(t, slot);
  assert.equal((await live.request('nap')).renderer, 'napped');
  slot.trigger('warning');
  const screen = await live.tty.waitForScreen('warning', screen => has(screen, 'FIXTURE-WARNING'));
  assert.equal(screen.rows.filter(row => row.includes('FIXTURE-WARNING')).length, 1);
  assert.equal((await live.request('status')).woke, 'notice');
});

// Chrome an extension redraws on a timer must not wake a napped host, but a change to what it shows must (#187).
for (const [name, trigger, woke, options] of [
  ['the same status text', 'status-same', undefined, {}],
  ['a widget cleared that was never set', 'widget-clear-absent', undefined, {}],
  ['a changed status text', 'status-changed', 'render', {}],
  ['a set widget cleared', 'widget-clear-present', 'widget', { widgets: true }],
]) {
  test(`${name} while napped ${woke ? 'wakes the host' : 'leaves it napped and silent'}`, {
    timeout: 30000,
  }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const slot = sandbox.session('chrome', options.widgets ? { dialog: 'answer' } : {});
    const live = await started(t, slot);
    assert.equal((await live.request('nap')).renderer, 'napped');
    await slot.waitForProviderEvent(event => event.type === 'session-start', 'session started');
    if (woke) {
      slot.trigger(trigger);
      await eventually('wakes', async () => (await live.request('status')).renderer === 'awake' || undefined);
      assert.equal((await live.request('status')).woke, woke);
    } else {
      await silentWhile(live, async () => {
        slot.trigger(trigger);
        await new Promise(resolve => setTimeout(resolve, 600));
      });
      const status = await live.request('status');
      assert.deepEqual([status.renderer, status.woke], ['napped', undefined]);
    }
  });
}

test('a status set right before a dialog still wakes the host for the dialog', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('statusdialog', { dialog: 'answer' });
  const live = await started(t, slot);
  assert.equal((await live.request('nap')).renderer, 'napped');
  slot.trigger('status-then-dialog');
  await live.tty.waitForScreen('dialog', screen => has(screen, 'FIXTURE-QUESTION'));
  const status = await live.request('status');
  assert.deepEqual([status.renderer, status.activity, status.woke], ['awake', 'blocked', 'dialog']);
});

const feedOf = async (live, wanted) =>
  eventually('feed', async () => {
    const feed = (await live.request('status')).feed;
    return wanted(feed) ? feed : undefined;
  });

test('the activity feed numbers its snapshots and reports a turn and a running tool', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('feed');
  const live = await started(t, slot);
  const idle = (await live.request('status')).feed;
  assert.deepEqual(
    [idle.v, idle.turn, idle.tools, idle.dialog, idle.ui, idle.errored],
    [1, false, 0, false, false, false],
  );
  await typeAndSubmit(live.tty, 'fixture park F1');
  const working = await feedOf(live, feed => feed.turn);
  assert.equal(working.epoch, idle.epoch);
  assert.ok(working.seq > idle.seq);
  const refused = await live.request('nap');
  assert.match(refused.reason, /agent is working/);
  slot.release('F1');
  await feedOf(live, feed => !feed.turn && feed.tools === 0);

  await typeAndSubmit(live.tty, 'fixture quiet Q1');
  const tool = await feedOf(live, feed => feed.tools === 1);
  assert.equal(tool.turn, true);
  slot.release('Q1');
  await feedOf(live, feed => !feed.turn && feed.tools === 0);
});

test('a held turn ended by /new leaves the feed idle, with nothing submitting and no error', {
  timeout: 30000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('feednew');
  const live = await started(t, slot);
  await typeAndSubmit(live.tty, 'fixture park N1');
  await feedOf(live, feed => feed.turn);
  await typeAndSubmit(live.tty, '/new');
  const after = await feedOf(live, feed => !feed.turn && feed.tools === 0);
  const status = await live.request('status');
  assert.deepEqual([after.turn, after.tools, after.dialog, after.ui, after.errored], [false, 0, false, false, false]);
  assert.equal(status.activity, 'idle');
  // And it stays so: a leftover submit or tool count would show up as a heartbeat.
  await new Promise(resolve => setTimeout(resolve, 500));
  const later = (await live.request('status')).feed;
  assert.deepEqual([later.turn, later.tools, later.errored], [false, 0, false]);
});

test('the feed says blocked while a dialog is open', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('feedblocked', { dialog: 'answer' });
  const live = await started(t, slot);
  slot.trigger('dialog');
  await live.tty.waitForScreen('dialog', screen => has(screen, 'FIXTURE-QUESTION'));
  await feedOf(live, feed => feed.dialog);
});

test('a slow extension command counts as a turn, and an error notice is not an error', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('feedcommand');
  const live = await started(t, slot);
  await typeAndSubmit(live.tty, '/fixture-slow');
  const submitting = await feedOf(live, feed => feed.turn);
  assert.equal(submitting.tools, 0, 'no agent turn yet, but a prompt is being run');
  slot.trigger('error-notice');
  await live.tty.waitForScreen('notice', screen => has(screen, 'FIXTURE-NOTICE'));
  const during = (await live.request('status')).feed;
  assert.deepEqual([during.errors, during.errored], [0, false]);
  slot.release('SLOW');
  await feedOf(live, feed => !feed.turn);
});

test('waking a napped session with a widget never reports a dialog or the terminal taken', {
  timeout: 30000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('wakefeed', { dialog: 'answer' });
  const live = await started(t, slot);
  const heard = [];
  const socket = connect(live.socket);
  t.after(() => socket.destroy());
  socket.on('connect', () => socket.write(`${JSON.stringify({ op: 'events' })}\n`));
  createInterface({ input: socket }).on('line', line => heard.push(JSON.parse(line)));
  await eventually('listening', () => heard.some(line => line.activity) || undefined);
  for (let round = 0; round < 3; round++) {
    assert.equal((await live.request('nap')).renderer, 'napped');
    heard.length = 0;
    assert.equal((await live.request('wake')).renderer, 'awake');
    await new Promise(resolve => setTimeout(resolve, 300));
    const snapshots = heard.filter(line => line.activity).map(line => line.activity);
    assert.ok(
      snapshots.every(snapshot => !snapshot.dialog && !snapshot.ui),
      `wake ${round}: ${JSON.stringify(snapshots)}`,
    );
  }
});

test('a dialog raised while napped wakes the host and is shown at once', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('dialog', { dialog: 'answer' });
  const live = await started(t, slot);
  assert.equal((await live.request('nap')).renderer, 'napped');
  // Napping disposes plugin widget views; wake rebuilds them from their factories.
  const views = type => slot.events().filter(event => event.type === type).length;
  await slot.waitForProviderEvent(event => event.type === 'view-dispose', 'widget disposed on nap');

  slot.trigger('dialog');
  const open = await slot.waitForProviderEvent(event => event.type === 'dialog-open', 'dialog opens while napped');
  assert.equal(open.hasUI, true);
  await live.tty.waitForScreen(
    'dialog without a wake request',
    screen => has(screen, 'FIXTURE-QUESTION') && has(screen, 'FIXTURE-WIDGET'),
  );
  const status = await live.request('status');
  assert.deepEqual([status.renderer, status.activity, status.woke], ['awake', 'blocked', 'dialog']);
  assert.deepEqual([views('view-create'), views('view-dispose')], [2, 1]);
  const deferred = await live.request('nap');
  assert.deepEqual([deferred.ok, deferred.renderer], [false, 'awake'], 'an active dialog defers nap');
  live.tty.write('held-answer');
  await live.tty.waitForScreen('typed answer', screen => has(screen, 'held-answer'));
  live.tty.write('\r');
  const result = await slot.waitForProviderEvent(event => event.type === 'dialog-result', 'dialog result');
  assert.equal(result.value, 'held-answer');
  await eventually('idle after dialog', async () => (await live.request('status')).activity === 'idle' || undefined);
});

test('redraw repaints a blank screen; nap and wake are idempotent', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const live = await started(t, sandbox.session('redraw'));
  const before = live.tty.screen();
  // Wipe only the headless terminal, as a fresh client would see it, then ask the host to repaint.
  live.tty.clearLocal();
  await live.tty.waitForScreen('cleared', screen => screen.active === 'normal' && screen.rows.every(row => row === ''));
  assert.equal((await live.request('redraw')).ok, true);
  await eventually('repainted', () => JSON.stringify(live.tty.screen()) === JSON.stringify(before) || undefined, {
    diagnostic: () => JSON.stringify({ before, after: live.tty.screen() }),
  });

  assert.equal((await live.request('nap')).renderer, 'napped');
  assert.equal((await live.request('nap')).renderer, 'napped');
  const redraw = await live.request('redraw');
  assert.deepEqual([redraw.ok, redraw.renderer], [true, 'napped']);
  assert.equal((await live.request('focus')).renderer, 'awake');
  assert.equal((await live.request('wake')).renderer, 'awake');
  const unknown = await live.request('bogus');
  assert.equal(unknown.ok, false);
});

test('wake and redraw lay out at the size the PTY has now', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const live = await started(t, sandbox.session('resize'));
  // Grow rather than shrink, so a full-width rule can only come from a repaint, not from reflow.
  const ruled = columns => screen => screen.rows.some(row => row.includes('\u2500'.repeat(columns)));
  assert.equal((await live.request('nap')).renderer, 'napped');
  live.tty.resize(120, 30);
  assert.equal((await live.request('wake')).renderer, 'awake');
  await live.tty.waitForScreen('woke at 120 columns', ruled(120));

  live.tty.resize(140, 30);
  assert.equal((await live.request('redraw')).ok, true);
  await live.tty.waitForScreen('redrawn at 140 columns', ruled(140));
});

// The terminal shows Pi's icon and state on the tab from the program status (OSC 7501), which Pi clears as it stops.
test('a nap leaves the program status as it was; a wake reports it again', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const slot = sandbox.session('program-status');
  slot.env.PI_PROGRAM_STATUS = '1';
  const live = await started(t, slot);
  const before = await eventually('a status', () => live.tty.statuses().length > 0 && live.tty.statuses());
  assert.match(before.at(-1), /state=idle.*app=pi|app=pi.*state=idle/);
  assert.equal((await live.request('nap')).renderer, 'napped');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(live.tty.statuses(), before, 'the nap neither cleared nor changed it');
  assert.equal((await live.request('wake')).renderer, 'awake');
  const after = await eventually(
    'the status again',
    () => live.tty.statuses().length > before.length && live.tty.statuses(),
  );
  assert.equal(after.at(-1), before.at(-1));
});

for (const napped of [false, true]) {
  test(`quit exits cleanly when ${napped ? 'napped' : 'awake'}`, { timeout: 30000 }, async t => {
    const sandbox = createSandbox();
    t.after(() => sandbox.dispose());
    const slot = sandbox.session(napped ? 'quit-napped' : 'quit-awake');
    const live = await started(t, slot);
    if (napped) assert.equal((await live.request('nap')).renderer, 'napped');
    assert.equal((await live.request('quit')).ok, true);
    const exit = await live.tty.waitForExit({ ms: 10000 });
    assert.equal(exit.exitCode, 0);
    await slot.waitForProviderEvent(event => event.type === 'shutdown', 'session shutdown');
  });
}

// Pi's own suspend waits for a SIGCONT nothing in a dedicated host's process group sends, which froze the session.
test('Ctrl+Z reports suspend unsupported and the session keeps answering', { timeout: 30000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const live = await started(t, sandbox.session('suspend'));
  live.tty.write('\x1a');
  await live.tty.waitForScreen('unsupported status', screen => has(screen, 'not supported in a Light session'));
  await typeAndSubmit(live.tty, 'fixture fast Z1');
  await live.tty.waitForScreen('answer after Ctrl+Z', screen => has(screen, 'Z1-complete'));
  assert.equal((await live.request('status')).renderer, 'awake');
});
