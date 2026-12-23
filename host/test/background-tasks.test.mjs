import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { BackgroundTasks, CHANGED, REQUEST, RESPONSE, backgroundTasks } from '../background-tasks.mjs';
import { HostController, SUBMIT_HOLD_MS } from '../controller.mjs';

// Pi's event bus, as an extension sees it: emit(channel, data) and on(channel, handler) returning an unsubscribe.
function bus() {
  const emitter = new EventEmitter();
  return {
    requests: [],
    emit: (channel, data) => emitter.emit(channel, data),
    on(channel, handler) {
      emitter.on(channel, handler);
      return () => emitter.off(channel, handler);
    },
    listeners: channel => emitter.listenerCount(channel),
  };
}

// pi-background-tasks' host service, answering subscriptions with `running` tasks for `activationId`.
function service(events, state) {
  events.on(REQUEST, request => {
    events.requests.push(request);
    const ok = state.activationId !== undefined;
    events.emit(RESPONSE, {
      schema_version: 'pi-background-tasks.host-response.v1',
      request_id: request.request_id,
      operation: request.operation,
      ok,
      ...(ok
        ? { result: { leaseId: 'L', activationId: state.activationId, counts: { running: state.running } } }
        : { error: { code: 'UNAVAILABLE' } }),
    });
  });
}

test('the running count follows subscribe, changed and closed frames', async () => {
  const events = bus();
  const state = { activationId: 'A1', running: 2 };
  service(events, state);
  let changes = 0;
  const tasks = new BackgroundTasks(events, () => changes++);
  tasks.subscribe();
  assert.equal(events.requests[0].operation, 'subscribe');
  assert.deepEqual(events.requests[0].payload, { clientId: 'light' });
  assert.equal(tasks.running, 2);
  events.emit(CHANGED, { kind: 'changed', activationId: 'A1', counts: { running: 1 } });
  assert.equal(tasks.running, 1);
  events.emit(CHANGED, { kind: 'changed', activationId: 'OTHER', counts: { running: 5 } });
  assert.equal(tasks.running, 1, 'another activation is not ours');
  events.emit(CHANGED, { kind: 'closed', activationId: 'A1' });
  assert.equal(tasks.running, 0);
  assert.equal(changes, 0, 'never told from inside the caller');
  await tick();
  assert.equal(changes, 3);
  tasks.dispose();
  assert.equal(events.listeners(CHANGED), 0);
});

test('a watcher that asked before the extension started subscribes when it says ready', () => {
  const events = bus();
  const state = { activationId: undefined, running: 0 };
  service(events, state);
  const tasks = new BackgroundTasks(events);
  tasks.subscribe();
  assert.equal(tasks.running, 0, 'UNAVAILABLE');
  Object.assign(state, { activationId: 'A2', running: 3 });
  events.emit(CHANGED, { kind: 'ready', activationId: 'A2' });
  assert.equal(events.requests.length, 2);
  assert.equal(tasks.running, 3);
  events.emit(CHANGED, { kind: 'ready', activationId: 'A2' });
  assert.equal(events.requests.length, 2, 'its own activation again is no news');
});

test('one watcher per session, and a session with no bus or no extension counts none', () => {
  const events = bus();
  service(events, { activationId: 'A3', running: 4 });
  const session = { resourceLoader: { eventBus: events } };
  assert.equal(
    backgroundTasks(session, () => {}),
    4,
  );
  assert.equal(
    backgroundTasks(session, () => {}),
    4,
  );
  assert.equal(events.requests.length, 1);
  assert.equal(
    backgroundTasks({ resourceLoader: { eventBus: bus() } }, () => {}),
    0,
    'nobody answers',
  );
  assert.equal(
    backgroundTasks({}, () => {}),
    0,
  );
  assert.equal(
    backgroundTasks(undefined, () => {}),
    0,
  );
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

test("lightd's moves wait for running tasks, and the shared host's demote of a stalling session does not", () => {
  const events = bus();
  const state = { activationId: 'A4', running: 1 };
  service(events, state);
  const host = new HostController();
  host.mode = { session: { resourceLoader: { eventBus: events } } };
  host.notBetweenTurns = () => undefined;
  host.feed = undefined;
  host.status = () => ({ ok: true, activity: 'idle' });
  const reply = host.relocationReply({});
  assert.equal(reply.idle, false);
  assert.equal(reply.busy, 'background tasks are running');
  assert.equal(host.notBetweenTurns(), undefined, 'boundary() sees a session between turns');
});
