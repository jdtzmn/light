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
    watchSession() {},
    work: { running: 0 },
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

test('dialog and ui are told apart, a replaced editor is neither, and a napped or waking pane has neither', () => {
  const { controller } = stub();
  assert.deepEqual(blockedState(controller, 'idle'), { dialog: false, ui: false });
  assert.deepEqual(blockedState(controller, 'blocked'), { dialog: true, ui: false });
  controller.mode.ui.getFocusedComponent = () => ({});
  assert.deepEqual(blockedState(controller, 'idle'), { dialog: false, ui: true }, 'focus is not on the editor');
  controller.mode.ui.getFocusedComponent = () => editor;
  controller.mode.ui.isOverlayFocused = () => true;
  assert.equal(blockedState(controller, 'idle').ui, true, 'a focused overlay');
  controller.mode.ui.isOverlayFocused = () => false;
  controller.mode.ui.hasOverlay = () => true;
  assert.equal(
    blockedState(controller, 'idle').ui,
    false,
    'a HUD overlay that takes no focus does not pin the session',
  );
  // An extension replaced the editor and focus is on its component: an ordinary session, free to nap.
  const replaced = { getText: () => '' };
  controller.mode.editor = replaced;
  controller.mode.ui.getFocusedComponent = () => replaced;
  assert.deepEqual(blockedState(controller, 'idle'), { dialog: false, ui: false });
  // Napped, or waking before the terminal is taken back: no terminal is not "another program's".
  controller.mode.ui.ownsTerminal = false;
  controller.settling = true;
  assert.equal(blockedState(controller, 'idle').ui, false, 'waking');
  controller.settling = false;
  controller.renderer = 'napped';
  assert.equal(blockedState(controller, 'idle').ui, false, 'napped');
});

test('waking a napped pane never reports the terminal as taken', () => {
  const { controller, sent } = stub();
  const feed = new ActivityFeed(controller);
  controller.renderer = 'awake';
  controller.settling = true;
  controller.mode.ui.ownsTerminal = false;
  // Each widget's frame request during rebuild() asks the feed.
  feed.sync();
  feed.sync();
  controller.mode.ui.ownsTerminal = true;
  controller.settling = false;
  feed.sync();
  assert.ok(
    sent.every(snapshot => !snapshot.ui && !snapshot.dialog),
    JSON.stringify(sent),
  );
});

test('a dialog over an errored session is not a new error when it closes', () => {
  const { controller, sent } = stub();
  const feed = new ActivityFeed(controller);
  controller.status = 'error';
  feed.sync();
  controller.status = 'blocked';
  feed.sync();
  controller.status = 'error';
  feed.sync();
  assert.equal(sent.at(-1).errors, 1);
  controller.status = 'idle';
  feed.sync();
  controller.status = 'error';
  feed.sync();
  assert.equal(sent.at(-1).errors, 2);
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
  assert.deepEqual(busyState(controller), { turn: false, tools: 0, background: 0, tasks: 0 });
});

test('a start is said until it ends, since session_start may be waiting on a dialog, but is not one', () => {
  const { controller, sent } = stub();
  controller.renderer = 'starting';
  const feed = new ActivityFeed(controller);
  feed.sync();
  assert.deepEqual([sent.at(-1).starting, sent.at(-1).dialog], [true, false], 'a starting host speaks');
  feed.sync(true);
  assert.equal(sent.length, 2, 'and repeats it');
  controller.renderer = 'awake';
  feed.sync();
  assert.equal(sent.at(-1).starting, false, 'and ready() ends it');
});

test("an extension's component in the editor's place is a dialog, blocked or not", () => {
  const { controller } = stub();
  controller.mode.extensionDialogs = [];
  assert.equal(blockedState(controller, 'idle').dialog, false);
  controller.mode.extensionDialogs.push({ component: {}, blocked: false });
  assert.equal(blockedState(controller, 'idle').dialog, true);
});
