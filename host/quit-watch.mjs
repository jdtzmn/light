// Pi's interactive quit (Ctrl+C twice, Ctrl+D, /quit) stops its TUI, then awaits the session's dispose: the agent run
// settling after its abort, then session_shutdown. Extension handlers run there with no deadline, so one that never
// returns leaves the pane on a stopped screen. Plain Pi still ends on ^C, which the cooked terminal turns into SIGINT;
// in a Light pane the client keeps the terminal raw. This module tells which phase a stuck quit waits on, and which
// extensions handle the event it waits for.

// How long a session's own quit may take before Light ends it, as the hosts allow Pi's quit on SIGTERM.
export const QUIT_TIMEOUT = 5000;

// Extension events in flight, per ExtensionRunner: event type -> how many emits of it have not settled.
const inFlight = new WeakMap();
const tracked = new WeakSet();

// The event an emit method sends: its event argument's type, or its name (emitBeforeAgentStart: before_agent_start).
function eventOf(method, args) {
  const type = args[0]?.type;
  if (typeof type === 'string') return type;
  return method.slice(4).replace(/[A-Z]/g, (letter, index) => `${index ? '_' : ''}${letter.toLowerCase()}`);
}

// Counts every runner's async emits as they start and settle. Hosts call this once, outside any session, with the
// ExtensionRunner class Pi exports: in the shared host a session's write to Pi's prototypes lands in a layer of its own
// (isolate/session-layers.mjs). Returns whether the class could be wrapped; the deadline does not depend on it, only
// the extension names in its log line do.
export function trackExtensionEvents(ExtensionRunner) {
  const prototype = ExtensionRunner?.prototype;
  if (typeof prototype?.emit !== 'function') return false;
  if (tracked.has(prototype)) return true;
  tracked.add(prototype);
  for (const method of Object.getOwnPropertyNames(prototype)) {
    const emit = prototype[method];
    if (!method.startsWith('emit') || typeof emit !== 'function') continue;
    prototype[method] = function (...args) {
      const result = emit.apply(this, args);
      if (typeof result?.then !== 'function') return result;
      const counts = inFlight.get(this) ?? new Map();
      inFlight.set(this, counts);
      const type = eventOf(method, args);
      counts.set(type, (counts.get(type) ?? 0) + 1);
      const settled = () => {
        const left = counts.get(type) - 1;
        if (left > 0) counts.set(type, left);
        else counts.delete(type);
      };
      result.then(settled, settled);
      return result;
    };
  }
  return true;
}

// Whether this runner's events are counted.
export const trackingEvents = runner => Boolean(runner) && tracked.has(Object.getPrototypeOf(runner));

// The extensions with a handler for `type`. Pi runs them in turn and does not say which one is running.
function handlersOf(runner, type) {
  const paths = (runner?.extensions ?? []).filter(ext => ext.handlers?.get(type)?.length).map(ext => ext.path);
  if (!paths.length) return `${type}`;
  return `${type} in ${paths.length > 1 ? 'one of ' : ''}${paths.join(', ')}`;
}

// Which phase of Pi's dispose a stuck quit is in, read from the session's state rather than Pi's call stack.
export function describeQuitHang(mode) {
  const session = mode?.session;
  const runner = session?.extensionRunner;
  const pending = [...(inFlight.get(runner)?.keys() ?? [])];
  let phase;
  let waiting;
  if (session && session.isIdle === false) {
    phase = 'the agent run never settled after its abort';
    waiting = pending.filter(type => type !== 'session_shutdown');
  } else if (pending.includes('session_shutdown')) {
    phase = 'session_shutdown never returned';
    waiting = ['session_shutdown'];
  } else {
    phase = "Pi's dispose did not return";
    waiting = pending;
  }
  return waiting.length ? `${phase}, waiting on ${waiting.map(type => handlersOf(runner, type)).join('; ')}` : phase;
}
