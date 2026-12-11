import { eventually } from '../harness/sandbox.mjs';
import { typeAndSubmit } from '../harness/terminal.mjs';
import { event, markerFor, normalize, open, quit } from './parity.mjs';

const shows = text => screen => screen.rows.some(row => row.includes(text));

// The final screen: the first cell snapshot that matches and then stays unchanged for 500 ms.
async function finalScreen(sandbox, tty, description, predicate) {
  let last, since;
  const screen = await eventually(
    `${description}, then a stable screen`,
    () => {
      const value = tty.cells();
      if (!predicate(value)) {
        last = undefined;
        return;
      }
      const key = JSON.stringify(value);
      if (key !== last) {
        last = key;
        since = performance.now();
        return;
      }
      if (performance.now() - since >= 500) return value;
    },
    { ms: 20000, diagnostic: () => JSON.stringify(tty.screen()) },
  );
  return normalize(screen, sandbox.root);
}

async function parked(sandbox, adapter, name) {
  const slot = sandbox.session('A');
  const marker = markerFor(sandbox.seed, name);
  const live = await open(adapter, slot, 'A');
  await typeAndSubmit(live.tty, `fixture park ${marker}`);
  await event(slot, 'parked', marker);
  await live.tty.waitForScreen('first chunk', shows(`${marker}-chunk1`));
  return { slot, marker, live };
}

async function finish(sandbox, adapter, { slot, marker, live }) {
  slot.release(marker);
  await event(slot, 'completed', marker);
  await event(slot, 'settled');
  const screen = await finalScreen(sandbox, live.tty, 'completed answer', shows(`${marker}-chunk1 ${marker}-complete`));
  await quit(adapter, live, slot);
  return screen;
}

// Each returns the final normalized screen; replay 'both' requires light to match stock cell for cell.
export const screenScenarios = {
  async 'screen-startup'(sandbox, adapter) {
    const slot = sandbox.session('A');
    const live = await open(adapter, slot, 'A');
    const screen = await finalScreen(sandbox, live.tty, 'startup', shows('FIXTURE-READY'));
    await quit(adapter, live, slot);
    return screen;
  },

  async 'screen-long-answer'(sandbox, adapter) {
    const slot = sandbox.session('A');
    const marker = markerFor(sandbox.seed, 'long');
    const live = await open(adapter, slot, 'A');
    await typeAndSubmit(live.tty, `fixture long ${marker}`);
    await event(slot, 'completed', marker);
    await event(slot, 'settled');
    const screen = await finalScreen(sandbox, live.tty, 'long answer', shows(`${marker}-complete`));
    await quit(adapter, live, slot);
    return screen;
  },

  // A pane that naps once its answer is on screen, and wakes on a key, ends as the stock pane does.
  async 'screen-nap-wake'(sandbox, adapter) {
    const slot = sandbox.session('A');
    const marker = markerFor(sandbox.seed, 'nap-wake');
    const live = await open(adapter, slot, 'A');
    await typeAndSubmit(live.tty, `fixture long ${marker}`);
    await event(slot, 'completed', marker);
    await event(slot, 'settled');
    await finalScreen(sandbox, live.tty, 'completed answer', shows(`${marker}-complete`));
    await adapter.nap?.(live);
    await adapter.wake?.(live);
    const screen = await finalScreen(sandbox, live.tty, 'completed answer after the wake', shows(`${marker}-complete`));
    await quit(adapter, live, slot);
    return screen;
  },

  async 'screen-resize'(sandbox, adapter) {
    const turn = await parked(sandbox, adapter, 'resize');
    turn.live.tty.resize(80, 24);
    return finish(sandbox, adapter, turn);
  },
};

screenScenarios['screen-nap-wake'].napMs = 1500;
