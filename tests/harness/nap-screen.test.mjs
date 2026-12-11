// What a napped pane shows (#139): the last frame in the alternate screen, marked "napping", until a wake or a resize.
// Real Pi through light on each host model; LIGHT_TEST_MODELS picks them. Needs target/debug/light and lightd.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdapter } from './adapters.mjs';
import { eventually, createSandbox } from './sandbox.mjs';
import { typeAndSubmit } from './terminal.mjs';
import { event, markerFor, open } from '../scenarios/parity.mjs';

const models = (process.env.LIGHT_TEST_MODELS ?? 'dedicated,worker,shared').split(',');
const shows = text => screen => screen.rows.some(row => row.includes(text));
const blank = screen => screen.rows.every(row => row.trim() === '');

// A session that has answered one turn, so the screen has content worth keeping.
async function answered(t, model, label) {
  process.env.LIGHT_HOST_MODEL = model;
  const sandbox = createSandbox();
  const cleanup = [sandbox.dispose];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose();
  });
  const diagnostics = { commands: [], terminals: [] };
  const adapter = await createAdapter('light', sandbox, diagnostics, cleanup);
  const slot = sandbox.session(label);
  const marker = markerFor(sandbox.seed, label);
  const live = await open(adapter, slot, label);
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

  test(`nap-screen/${model}: a resize while napped clears the stale frame`, async t => {
    const { adapter, live, complete } = await answered(t, model, 'resize');
    await adapter.nap(live);
    await live.tty.waitForScreen('napping status on the held frame', shows('napping'));
    live.tty.resize(80, 24);
    const cleared = await live.tty.waitForScreen('cleared at the new size', blank);
    assert.equal(cleared.active, 'alternate');
    await adapter.wake(live);
    await live.tty.waitForScreen('frame redrawn at the new size', shows(complete));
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
