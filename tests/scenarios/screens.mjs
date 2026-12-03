import { eventually } from '../harness/sandbox.mjs';
import { typeAndSubmit } from '../harness/terminal.mjs';
import { event, markerFor, open, quit } from './parity.mjs';

const shows = text => screen => screen.rows.some(row => row.includes(text));

// The sandbox root differs per run; replace its random suffix in place so columns do not shift.
function normalize(screen, root) {
  const placeholder = root.replace(/[^-]{6}$/, 'XXXXXX');
  const rows = screen.rows.map(row =>
    row.replaceAll(`/private${root}`, `/private${placeholder}`).replaceAll(root, placeholder),
  );
  return { ...screen, rows };
}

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

async function finish(sandbox, adapter, { slot, marker, live }, settle) {
  slot.release(marker);
  await event(slot, 'completed', marker);
  await event(slot, 'settled');
  await settle?.();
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

  // Stock has no detach: its uninterrupted final screen is the reference.
  async 'screen-detach-reattach'(sandbox, adapter) {
    const turn = await parked(sandbox, adapter, 'detach');
    await adapter.detach?.(turn.live);
    return finish(sandbox, adapter, turn, () => adapter.reattach?.(turn.live));
  },

  async 'screen-nap-wake'(sandbox, adapter) {
    const turn = await parked(sandbox, adapter, 'nap-wake');
    await adapter.nap?.(turn.live);
    await adapter.wake?.(turn.live);
    return finish(sandbox, adapter, turn);
  },

  async 'screen-resize'(sandbox, adapter) {
    const turn = await parked(sandbox, adapter, 'resize');
    turn.live.tty.resize(80, 24);
    return finish(sandbox, adapter, turn);
  },
};
