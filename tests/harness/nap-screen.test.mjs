// What a napped pane shows (#139): the last frame in the alternate screen, marked "napping", until anything would draw
// (#146): input, a resize, a dialog, a warning, an agent turn. Panes nap by themselves once quiet; focus does nothing.
// Real Pi through light on each host model; LIGHT_TEST_MODELS picks them. Needs target/debug/light and lightd.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdapter } from './adapters.mjs';
import { setTimeout as sleep } from 'node:timers/promises';
import { eventually, createSandbox } from './sandbox.mjs';
import { typeAndSubmit } from './terminal.mjs';
import { event, markerFor, open } from '../scenarios/parity.mjs';

const models = (process.env.LIGHT_TEST_MODELS ?? 'dedicated,worker,shared').split(',');
const shows = text => screen => screen.rows.some(row => row.includes(text));
// How long a pane must be quiet before it naps in these tests.
const NAP_MS = 1500;

// A session at its prompt with nothing said yet.
async function idle(t, model, label, napMs = NAP_MS) {
  process.env.LIGHT_HOST_MODEL = model;
  const sandbox = createSandbox();
  const cleanup = [sandbox.dispose];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });
  const diagnostics = { commands: [], terminals: [] };
  const adapter = await createAdapter('light', sandbox, diagnostics, cleanup, { napMs });
  const slot = sandbox.session(label);
  const marker = markerFor(sandbox.seed, label);
  const live = await open(adapter, slot, label);
  return { adapter, slot, live, marker };
}

// A session that has answered one turn, so the screen has content worth keeping.
async function answered(t, model, label, napMs = NAP_MS) {
  const { adapter, slot, live, marker } = await idle(t, model, label, napMs);
  await typeAndSubmit(live.tty, `fixture long ${marker}`);
  await event(slot, 'settled');
  const complete = `${marker}-complete`;
  await live.tty.waitForScreen('completed answer', shows(complete));
  return { adapter, slot, live, complete };
}

for (const model of models) {
  test(`nap-screen/${model}: a napped pane keeps its frame and says napping; a wake restores stock cells`, async t => {
    const { adapter, live, complete } = await answered(t, model, 'keep');
    const awake = live.tty.cells();
    assert.ok(!shows('napping')(awake), 'stock footer has no napping status');
    await adapter.nap(live);
    const napped = await live.tty.waitForScreen('napping status on the held frame', shows('napping'));
    assert.equal(napped.active, 'alternate', 'a napped pane stays on the alternate screen');
    assert.ok(shows(complete)(napped), 'the answer stays on screen while napped');
    await adapter.wake(live);
    const woken = await live.tty.waitForScreen(
      'stock footer again',
      screen => !shows('napping')(screen) && shows(complete)(screen),
    );
    assert.equal(woken.active, 'alternate');
    await eventually(
      'woken cells equal the awake cells',
      () => JSON.stringify(live.tty.cells()) === JSON.stringify(awake) || undefined,
      {
        diagnostic: () => JSON.stringify({ awake, woken: live.tty.cells() }),
      },
    );
  });

  test(`nap-screen/${model}: a resize while napped wakes the pane to a frame at the new size`, async t => {
    const { adapter, live, complete } = await answered(t, model, 'resize');
    await adapter.nap(live);
    await live.tty.waitForScreen('napping status on the held frame', shows('napping'));
    live.tty.resize(80, 24);
    const redrawn = await live.tty.waitForScreen(
      'frame redrawn at the new size, with no wake request',
      screen => shows(complete)(screen) && !shows('napping')(screen),
    );
    assert.equal(redrawn.active, 'alternate');
    await adapter.assertAwake(live);
  });

  test(`nap-screen/${model}: a dialog raised while napped shows at once`, async t => {
    const { adapter, live, slot } = await idle(t, model, 'dialog');
    await adapter.nap(live);
    slot.trigger('dialog');
    await live.tty.waitForScreen('the question, with no key pressed', shows('FIXTURE-QUESTION'));
    assert.ok(!shows('napping')(live.tty.screen()), 'the pane is awake under the question');
    await adapter.assertBlocked(live);
  });

  test(`nap-screen/${model}: a warning raised while napped is on screen after the wake`, async t => {
    const { adapter, live, slot, complete } = await answered(t, model, 'warning');
    await adapter.nap(live);
    slot.trigger('warning');
    const woken = await live.tty.waitForScreen(
      'the warning and the answer, with no key pressed',
      screen => shows('FIXTURE-WARNING')(screen) && shows(complete)(screen) && !shows('napping')(screen),
    );
    assert.equal(woken.active, 'alternate');
    await adapter.assertAwake(live);
  });

  test(`nap-screen/${model}: a turn an extension starts while napped wakes the pane and runs on screen`, async t => {
    const { adapter, live, slot } = await answered(t, model, 'selfstart');
    await adapter.nap(live);
    slot.trigger('agent');
    await live.tty.waitForScreen('the new turn answered, with no key pressed', shows('selfstarted-complete'));
    assert.ok(!shows('napping')(live.tty.screen()), 'the pane is awake while its agent works');
  });

  test(`nap-screen/${model}: a blurred pane with a working agent stays live`, async t => {
    const { adapter, live, slot, marker } = await idle(t, model, 'busy', 500);
    await typeAndSubmit(live.tty, `fixture park ${marker}`);
    await event(slot, 'parked', marker);
    await live.tty.waitForScreen('first chunk', shows(`${marker}-chunk1`));
    // Focus is per pane: the other pane has it. Several quiet periods later this one still draws.
    live.tty.write('\x1b[O');
    await sleep(3000);
    await adapter.assertAwake(live);
    slot.release(marker);
    await live.tty.waitForScreen('the reply, finished while blurred', shows(`${marker}-complete`));
    assert.ok(!shows('napping')(live.tty.screen()), 'never napped mid-reply');
    // Done, and quiet: now it naps, blurred or not.
    await adapter.nap(live);
  });

  test(`nap-screen/${model}: quitting a napped session lands the resume hint on the shell's screen`, async t => {
    const { adapter, live, slot } = await answered(t, model, 'quit');
    await adapter.nap(live);
    await live.tty.waitForScreen('napping status on the held frame', shows('napping'));
    await adapter.command('kill', live.id);
    await event(slot, 'shutdown');
    await live.tty.waitForExit();
    const screen = live.tty.screen();
    assert.equal(screen.active, 'normal', 'the client left the alternate screen');
    assert.ok(
      shows('To resume this session')(screen),
      `resume hint missing from the shell screen: ${JSON.stringify(screen)}`,
    );
  });
}
