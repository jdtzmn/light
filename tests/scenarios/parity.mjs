import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { answerScreen, typeAndSubmit } from '../harness/terminal.mjs';

export const event = (slot, type, marker) =>
  slot.waitForProviderEvent(
    entry => entry.type === type && (marker === undefined || entry.marker === marker),
    `${type}${marker ? ` ${marker}` : ''}`,
  );
const records = (slot, type, marker) =>
  slot.events().filter(entry => entry.type === type && (marker === undefined || entry.marker === marker));
const text = message =>
  typeof message.content === 'string'
    ? message.content
    : message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('');
const question = screen => screen.rows.some(row => /FIXTURE-QUESTION/.test(row));
export const markerFor = (seed, name) =>
  `S${createHash('sha256').update(`${seed}:${name}`).digest('hex').slice(0, 10)}`;

// The sandbox root differs per run; replace its random suffix in place so columns do not shift.
export function normalize(screen, root) {
  const placeholder = root.replace(/[^-]{6}$/, 'XXXXXX');
  const rows = screen.rows.map(row =>
    row.replaceAll(`/private${root}`, `/private${placeholder}`).replaceAll(root, placeholder),
  );
  return { ...screen, rows };
}

export function assertIndependentScreen(screen, forbidden) {
  assert.ok(!screen.rows.some(row => row.includes(forbidden)), `misrouted ${forbidden} in terminal cells`);
}

export function assertTurn(history, events, kind, marker) {
  const expectedAnswer = `${kind === 'park' ? `${marker}-chunk1 ` : ''}${marker}-complete`;
  const matches = history.filter(entry => entry.type === 'message' && text(entry.message).includes(marker));
  const expectedMessages = [
    ['user', `fixture ${kind} ${marker}`, null],
    ['assistant', expectedAnswer, 'stop'],
  ];
  const requests = events.filter(entry => entry.type === 'request' && entry.marker === marker);
  assert.deepEqual(
    requests.map(entry => entry.afterTool),
    kind === 'dialog' ? [false, true] : [false],
    `duplicate or missing provider submit for ${marker}`,
  );
  assert.deepEqual(
    matches.map(({ message }) => [message.role, text(message), message.stopReason ?? null]),
    expectedMessages,
  );
  if (kind !== 'dialog') assert.equal(matches[1].parentId, matches[0].id, 'answer follows its unique submit');
  return expectedMessages;
}

export async function open(adapter, slot, label) {
  const live = await adapter.open(slot, label);
  const start = await event(slot, 'session-start');
  assert.equal(start.historyPath, slot.historyPath);
  assert.equal(start.hasUI, true);
  await live.tty.waitForScreen('fixture startup', screen => screen.rows.some(row => row.includes('FIXTURE-READY')));
  return live;
}

async function completed(slot, tty, kind, marker, profile) {
  await event(slot, 'completed', marker);
  await slot.waitForProviderEvent(
    entry => entry.type === 'settled' && records(slot, 'settled').length >= records(slot, 'completed').length,
    `settled after ${marker}`,
  );
  const answer = `${kind === 'park' ? `${marker}-chunk1 ` : ''}${marker}-complete`;
  const frame = await answerScreen(tty, answer, profile);
  return { frame, turn: assertTurn(slot.history(), slot.events(), kind, marker) };
}

export async function quit(adapter, live, slot) {
  await adapter.quit(live);
  await event(slot, 'shutdown');
  assert.equal(records(slot, 'shutdown').length, 1);
}

export const scenarios = {
  // B1, B3, M33; F1, F22
  async 'stream-detach-isolation'(sandbox, adapter) {
    const a = sandbox.session('A');
    const b = sandbox.session('B');
    const aMarker = markerFor(sandbox.seed, 'A');
    const bMarker = markerFor(sandbox.seed, 'B');
    const bAgain = markerFor(sandbox.seed, 'B-again');
    const aLive = await open(adapter, a, 'A');
    const bLive = await open(adapter, b, 'B');
    let misroute;
    bLive.tty.observe(screen => {
      try {
        assertIndependentScreen(screen, aMarker);
      } catch (error) {
        misroute ??= error;
      }
    });

    await typeAndSubmit(aLive.tty, `fixture park ${aMarker}`);
    await event(a, 'parked', aMarker);
    await answerScreen(aLive.tty, `${aMarker}-chunk1`, sandbox.profile);
    await adapter.detach?.(aLive);
    await typeAndSubmit(bLive.tty, `fixture fast ${bMarker}`);
    const bResult = await completed(b, bLive.tty, 'fast', bMarker, sandbox.profile);
    assert.equal(records(a, 'completed', aMarker).length, 0, 'A is still parked while B completes');
    assert.equal(records(a, 'shutdown').length, 0, 'detach does not quit A');

    a.release(aMarker);
    await event(a, 'completed', aMarker);
    await adapter.reattach?.(aLive);
    const aResult = await completed(a, aLive.tty, 'park', aMarker, sandbox.profile);
    assert.equal(records(a, 'session-start').length, 1, 'reattach does not restart A');
    await quit(adapter, aLive, a);
    await typeAndSubmit(bLive.tty, `fixture fast ${bAgain}`);
    const bFollowup = await completed(b, bLive.tty, 'fast', bAgain, sandbox.profile);
    assertIndependentScreen(bLive.tty.screen(), aMarker);
    if (misroute) throw misroute;
    assert.ok(!a.history().some(entry => entry.type === 'message' && text(entry.message).includes(bMarker)));
    assert.ok(!b.history().some(entry => entry.type === 'message' && text(entry.message).includes(aMarker)));
    await quit(adapter, bLive, b);
    return { aResult, bResult, bFollowup };
  },

  // #52: after /quit, Pi's resume hint stays on screen with the cursor below it, where the shell's prompt goes.
  async 'quit-and-resume'(sandbox, adapter) {
    const slot = sandbox.session('A');
    const marker = markerFor(sandbox.seed, 'quit');
    const live = await open(adapter, slot, 'A');
    await typeAndSubmit(live.tty, `fixture fast ${marker}`);
    const { turn } = await completed(slot, live.tty, 'fast', marker, sandbox.profile);
    await quit(adapter, live, slot);
    return { turn, screen: normalize(live.tty.cells(), sandbox.root) };
  },

  // M13, M14, M17: the provider and JSONL advance before any wake request.
  async 'napped-live-turn'(sandbox, adapter) {
    const slot = sandbox.session('A');
    const marker = markerFor(sandbox.seed, 'nap');
    const live = await open(adapter, slot, 'A');
    await typeAndSubmit(live.tty, `fixture park ${marker}`);
    await event(slot, 'parked', marker);
    await answerScreen(live.tty, `${marker}-chunk1`, sandbox.profile);
    await adapter.nap?.(live);
    slot.release(marker);
    await event(slot, 'completed', marker);
    await event(slot, 'settled');
    assertTurn(slot.history(), slot.events(), 'park', marker);
    await adapter.assertNapped?.(live);
    await adapter.wake?.(live);
    const result = await completed(slot, live.tty, 'park', marker, sandbox.profile);
    assert.equal(records(slot, 'session-start').length, 1, 'wake did not relaunch Pi');
    await quit(adapter, live, slot);
    return result;
  },

  // M15, M18: a napped dialog blocks, then either presents on wake or cancels exactly once.
  ...Object.fromEntries(
    ['answer', 'abort', 'timeout'].map(mode => [
      `plugin-dialog-${mode}`,
      async (sandbox, adapter) => {
        const slot = sandbox.session('A', { dialog: mode, dialogMs: 1250 });
        const marker = markerFor(sandbox.seed, `dialog-${mode}`);
        const live = await open(adapter, slot, 'A');
        await event(slot, 'view-create');
        await typeAndSubmit(live.tty, `fixture dialog ${marker}`);
        await event(slot, 'request', marker);
        if (adapter.nap) {
          await adapter.nap(live);
          await event(slot, 'view-dispose');
        }
        const viewsBefore = records(slot, 'view-create').length;
        slot.release(marker);
        const opened = await event(slot, 'dialog-open');
        assert.equal(opened.hasUI, true, 'napped plugin still has a UI');
        await adapter.assertBlocked?.(live);
        if (adapter.nap) {
          assert.equal(records(slot, 'view-create').length, viewsBefore, 'dialog must not construct a view');
          assert.ok(!question(live.tty.screen()), 'dialog must not render while napped');
        }
        if (mode === 'answer') {
          await adapter.wake?.(live);
          await live.tty.waitForScreen('plugin question is visible', question);
          await typeAndSubmit(live.tty, 'synthetic-answer', '> synthetic-answer');
        } else if (mode === 'abort') {
          slot.abortDialog();
        } else {
          await adapter.expireDialog?.(live, slot);
        }
        const result = await event(slot, 'dialog-result');
        const value = mode === 'answer' ? 'synthetic-answer' : null;
        assert.equal(result.value, value);
        if (mode !== 'answer') {
          await event(slot, 'settled');
          await adapter.assertNapped?.(live);
          await adapter.assertNotBlocked?.(live);
          if (adapter.nap)
            assert.equal(records(slot, 'view-create').length, viewsBefore, 'cancel must not construct a view');
          await adapter.wake?.(live);
        }
        const outcome = await completed(slot, live.tty, 'dialog', marker, sandbox.profile);
        assert.ok(!question(live.tty.screen()), 'no stale question after settlement');
        assert.equal(records(slot, 'session-start').length, 1);
        await quit(adapter, live, slot);
        assert.equal(records(slot, 'dialog-result').length, 1);
        const tools = slot
          .history()
          .filter(entry => entry.type === 'message' && entry.message.toolCallId === `fixture-${marker}`);
        assert.deepEqual(
          tools.map(entry => text(entry.message)),
          [value ?? 'cancelled'],
        );
        return { ...outcome, value };
      },
    ]),
  ),
};
