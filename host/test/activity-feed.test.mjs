import assert from 'node:assert/strict';
import test from 'node:test';
import { ActivityFeed, blockedState, busyState, settled } from '../activity-feed.mjs';

// A controller as the feed reads it, with what it needs and nothing else.
function stub(extra = {}) {
  const sent = [];
  const controller = {
    renderer: 'awake',
    toolsRunning: 0,
    submitting: 0,
    mode: {
      session: {},
      ui: { ownsTerminal: true, hasOverlay: () => false, getFocusedComponent: () => editor },
      editor,
    },
    status: 'idle',
    programActivity() {
      return { activity: this.status };
    },
    watchSubmits() {},
    activity: snapshot => sent.push(snapshot),
    ...extra,
  };
  controller.mode.editor = editor;
  controller.mode.defaultEditor = editor;
  return { controller, sent };
}
const editor = { getText: () => '' };

test('a busy host repeats its state with a new number, an idle one sends nothing', async t => {
  const { controller, sent } = stub();
  const feed = new ActivityFeed(controller);
  t.after(() => feed.stop());
  feed.start(20);
  feed.sync();
  assert.equal(sent.length, 1);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sent.length, 1, 'idle: nothing repeated');
  controller.toolsRunning = 1;
  feed.sync();
  const busy = sent.length;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.ok(sent.length >= busy + 3, `heartbeats while busy: ${sent.length - busy}`);
  const [last, before] = [sent.at(-1), sent.at(-2)];
  assert.equal(last.seq, before.seq + 1);
  assert.deepEqual([last.tools, last.epoch], [1, before.epoch]);
  controller.toolsRunning = 0;
  feed.sync();
  const quiet = sent.length;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(sent.length, quiet, 'idle again: silent');
});

test('what counts as a turn includes a prompt on its way to the agent', () => {
  for (const [name, session, extra] of [
    ['an input hook', { _promptPreflightCount: 1 }, {}],
    ['agent_settled handlers', { _isEmittingAgentSettled: true }, {}],
    ['a deferred prompt', { _deferredSettledActions: [() => {}] }, {}],
    ['an extension command', {}, { submitting: 1 }],
  ]) {
    const { controller } = stub({ ...extra });
    controller.mode.session = session;
    assert.equal(busyState(controller).turn, true, name);
  }
  assert.equal(busyState(stub().controller).turn, false);
});

test('blocked covers a dialog, a replaced editor and focus off the editor, but not a napped pane', () => {
  const { controller } = stub();
  assert.equal(blockedState(controller, 'idle'), false);
  assert.equal(blockedState(controller, 'blocked'), true);
  controller.mode.ui.getFocusedComponent = () => ({});
  assert.equal(blockedState(controller, 'idle'), true, 'focus is not on the editor');
  controller.renderer = 'napped';
  assert.equal(blockedState(controller, 'idle'), false);
  controller.renderer = 'awake';
  controller.mode.ui.getFocusedComponent = () => editor;
  controller.mode.editor = {};
  assert.equal(blockedState(controller, 'idle'), true, 'an extension replaced the editor');
});

test('errored follows the session status, and a rise in errors is counted once per entry', () => {
  const { controller, sent } = stub();
  const feed = new ActivityFeed(controller);
  feed.sync();
  controller.status = 'error';
  feed.sync();
  feed.sync();
  assert.deepEqual([sent.at(-1).errored, sent.at(-1).errors], [true, 1]);
  controller.status = 'idle';
  feed.sync();
  assert.deepEqual([sent.at(-1).errored, sent.at(-1).errors], [false, 1]);
});

test('agent_settled clears counts whose end was missed', () => {
  const { controller } = stub();
  Object.assign(controller, { toolsRunning: 2, awaitingModel: true, compacting: true, agentRunning: true });
  assert.equal(busyState(controller).turn, true);
  settled(controller);
  assert.deepEqual(busyState(controller), { turn: false, tools: 0, background: 0 });
});
