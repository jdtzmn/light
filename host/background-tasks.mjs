// How many tasks pi-background-tasks is running for a session, read through its public host interface on the
// session's event bus (pi-background-tasks docs/api/eventbus-host-v1.md), for lightd's idle detection.
//
// These tasks (bg_run commands, delegates) live in the host process: a nap leaves them running, but anything that ends
// the process (hibernation, a move to another host) kills them. So they are their own field in the feed, `tasks`,
// which holds those back and not nap. Pi's `isBashRunning` sees none of them.
//
// The interface is request/response on the bus. `subscribe` returns the current counts and a lease; with a lease the
// service publishes a `changed` frame (at most one per 100 ms) whenever its tasks change. A fresh activation (the
// extension's session_start, or a /reload) publishes `ready`, so a watcher that subscribed too early, or to an
// activation that closed, subscribes again then. A session without the extension never answers: it counts zero.

export const REQUEST = 'pi-background-tasks:host:request:v1';
export const RESPONSE = 'pi-background-tasks:host:response:v1';
export const CHANGED = 'pi-background-tasks:host:changed:v1';
const REQUEST_SCHEMA = 'pi-background-tasks.host-request.v1';
const CLIENT_ID = 'light';

let requests = 0;

export class BackgroundTasks {
  running = 0;
  activationId = undefined;
  pending = undefined;

  // `bus` is the session's event bus (`session.resourceLoader.eventBus`); `changed()` is called when `running` changes,
  // never from inside a call of the caller's (the feed reads `running` as it builds its state). Call `subscribe()` to
  // start.
  constructor(bus, changed = () => {}) {
    this.bus = bus;
    this.changed = changed;
    this.offs = [bus.on(RESPONSE, frame => this.response(frame)), bus.on(CHANGED, frame => this.frame(frame))];
  }

  subscribe() {
    const id = `light-${process.pid}-${++requests}`;
    this.pending = id;
    this.bus.emit(REQUEST, {
      schema_version: REQUEST_SCHEMA,
      request_id: id,
      operation: 'subscribe',
      payload: { clientId: CLIENT_ID },
    });
  }

  response(frame) {
    if (frame?.request_id !== this.pending || frame.operation !== 'subscribe') return;
    this.pending = undefined;
    // UNAVAILABLE before the extension's session_start: its `ready` frame comes next.
    if (frame.ok !== true) return;
    this.activationId = frame.result?.activationId;
    this.set(frame.result?.counts?.running);
  }

  frame(frame) {
    if (frame?.kind === 'ready') {
      if (frame.activationId !== this.activationId) this.subscribe();
      return;
    }
    if (frame?.activationId === undefined || frame.activationId !== this.activationId) return;
    if (frame.kind === 'closed') {
      // The session the tasks belonged to shut down; a fresh activation that kept some says `ready`.
      this.activationId = undefined;
      this.set(0);
      return;
    }
    if (frame.kind === 'changed') this.set(frame.counts?.running);
  }

  set(running) {
    const count = Number.isSafeInteger(running) && running > 0 ? running : 0;
    if (count === this.running) return;
    this.running = count;
    setImmediate(this.changed);
  }

  dispose() {
    for (const off of this.offs.splice(0)) off();
  }
}

// One watcher per session, created on first sight: Pi gives each session (a /new or /resume included) its own bus.
const watchers = new WeakMap();

export function backgroundTasks(session, changed) {
  if (!session) return 0;
  let watcher = watchers.get(session);
  if (watcher === undefined) {
    const bus = session.resourceLoader?.eventBus;
    watcher =
      typeof bus?.on === 'function' && typeof bus.emit === 'function' ? new BackgroundTasks(bus, changed) : null;
    watchers.set(session, watcher);
    watcher?.subscribe();
  }
  return watcher?.running ?? 0;
}
