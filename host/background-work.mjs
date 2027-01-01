// Work a session has going outside the agent's turn that ending its host would lose, for lightd's idle detection
// (src/idle.rs, `State::tasks`). Two rules, for any extension:
//
// 1. A process started during a tool call still runs: a dev server, a build in the background, a subagent. "During"
//    is by cause, not by time: whatever the tool's execute() goes on to start counts, also after it has returned, and
//    what else starts meanwhile (a timer, a server at session start) does not. A process its owner made to outlive
//    this one (spawned detached, then unref'd: a daemon) does not count either, as ending the host leaves it running.
// 2. An extension says so on the session's event bus, for work Light cannot see (docs/extensions.md):
//
//      pi.events.emit('light:busy', { id: 'my-extension:job-1', busy: true });   // and busy: false once it is done
//
//    It holds until it is released or the extensions that said it are gone (/reload, /new, /resume, quit).
import { AsyncLocalStorage } from 'node:async_hooks';
import childProcess from 'node:child_process';
import { installWrapsOn, PATCHES } from './patcher/index.mjs';

export const BUSY_CHANNEL = 'light:busy';

// The BackgroundWork of the session whose tool call the running code comes from.
const inTool = new AsyncLocalStorage();

// Runs what follows outside any tool call, until the function returned is called: a turn that a background task's end
// starts is the agent's, not the tool's that started the task. Not run(undefined, ...) around the work, whose frames
// would keep a shared host from cutting off a stuck extension command (host/shared-host.mjs, `droppable`).
export function leaveTool() {
  const work = inTool.getStore();
  if (!work) return () => {};
  inTool.enterWith(undefined);
  return () => inTool.enterWith(work);
}

// Has every process a tool call starts reported to its session's BackgroundWork, once per Node process or worker:
// spawn, exec, execFile and fork all end in ChildProcess#spawn.
let watching = false;
function watchSpawns() {
  if (watching) return;
  watching = true;
  const { spawn } = childProcess.ChildProcess.prototype;
  childProcess.ChildProcess.prototype.spawn = function (options) {
    const result = spawn.call(this, options);
    if (this.pid !== undefined) inTool.getStore()?.started(this, Boolean(options?.detached));
    return result;
  };
}

const exited = child => child.exitCode !== null || child.signalCode !== null;

export class BackgroundWork {
  // Processes tool calls started, each with whether it was spawned detached.
  processes = new Map();
  // Holds by id, each with the extensions (Pi's runner, a new one after a /reload) that asked for it.
  holds = new Map();
  tools = new WeakSet();

  // `changed()` is called after the count may have changed, never from inside whoever changed it; `log(text)` writes a
  // line to lightd's log.
  constructor(changed = () => {}, log = () => {}) {
    this.changed = changed;
    this.log = log;
  }

  // Follows the session the mode shows now, before its extensions hear session_start; the one before it is over, and
  // so are its holds. Its processes still run in this host, so they still count. Returns the wraps Pi did not match.
  watch(session) {
    if (this.closed || !session || session === this.session) return [];
    watchSpawns();
    this.unsubscribe?.();
    this.holds.clear();
    this.session = session;
    this.unsubscribe = session.resourceLoader?.eventBus?.on(BUSY_CHANNEL, message => this.hold(message));
    const missing = installWrapsOn([PATCHES.markToolCalls], session, this);
    this.markTools(session);
    return missing;
  }

  // Has each of the session's tools run its execute() as a tool call. Pi makes the tool objects anew for a session each
  // time it refreshes them; those it declares to the model may be copies.
  markTools(session) {
    for (const tool of [...(session._toolRegistry?.values() ?? []), ...(session.agent?.state.tools ?? [])]) {
      const { execute } = tool;
      if (typeof execute !== 'function' || this.tools.has(execute)) continue;
      const work = this;
      tool.execute = function (...args) {
        return inTool.run(work, () => execute.apply(this, args));
      };
      this.tools.add(tool.execute);
    }
  }

  started(child, detached) {
    if (this.closed) return;
    this.processes.set(child, detached);
    child.once('exit', () => {
      this.processes.delete(child);
      this.tell();
    });
    this.tell();
  }

  hold(message) {
    const { id, busy } = message ?? {};
    if (typeof id !== 'string' || typeof busy !== 'boolean') {
      if (!this.complained)
        this.log(`${BUSY_CHANNEL} takes { id: string, busy: boolean }; a message without was ignored`);
      this.complained = true;
      return;
    }
    if (busy) this.holds.set(id, this.session.extensionRunner);
    else this.holds.delete(id);
    this.tell();
  }

  // How much of it is going on now. Counted from the processes themselves, as whoever started one may drop its exit
  // listeners, or unref it later.
  get running() {
    let running = 0;
    for (const [child, detached] of this.processes)
      if (exited(child)) this.processes.delete(child);
      else if (!detached || child._handle?.hasRef?.() !== false) running++;
    for (const [id, runner] of this.holds)
      if (runner === this.session.extensionRunner) running++;
      else this.holds.delete(id);
    return running;
  }

  tell() {
    setImmediate(() => this.closed || this.changed());
  }

  // The session is over: a daemon it started must not keep it in a shared host's memory.
  close() {
    this.closed = true;
    this.unsubscribe?.();
    this.processes.clear();
    this.holds.clear();
    this.session = undefined;
    this.changed = this.log = () => {};
  }
}
