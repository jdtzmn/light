# For extension authors

Light runs Pi extensions unchanged. This page is for an extension that works in the background, outside the agent's
turn, and has to keep Light from ending the session's process meanwhile.

## What keeps a session's process

Light quits an idle session in two cases: to move it to another process, where it resumes it from its session file, and
to [hibernate](usage.md#hibernating) it after hours of quiet. Work that lives in the old process would be lost, so
Light does neither while:

- the agent is working or a dialog is open
- a process started by one of the session's tool calls still runs
- an extension says it is busy

None of these stops a session from [napping](usage.md#napping), which leaves its process and everything in it running,
or from being moved when it keeps freezing the other sessions in a shared process.

## Processes a tool call starts

You don't have to do anything for these. Any process your tool's `execute()` starts through `node:child_process`
counts until it exits, including one it starts after it has returned, from a timer or a promise.

These don't count:

- **A daemon:** a process spawned with `detached: true` and then `unref()`'d. It goes on running without Light.
- **What a shell command leaves behind:** after `npm run dev &`, the shell Light saw has exited. The process it left
  isn't stopped when the session's process ends.
- **Anything started outside a tool call:** by a slash command, an event handler such as `session_start`, or a server
  Pi starts with the session.
- **Work with no such process:** a worker thread, a `node-pty` terminal, a request in flight.

A helper that a tool call starts and leaves running, such as a language server, counts like any other process. Stop it
when it has been idle for a while, or start it detached and `unref()` it if it can outlive the session.

## Say that you are busy

For work Light doesn't see, emit `light:busy` on Pi's event bus when it starts, and again when it ends:

```js
export default function (pi) {
  pi.registerCommand('index', {
    description: 'Index the project in the background',
    handler: async () => {
      const id = 'my-extension:index';
      pi.events.emit('light:busy', { id, busy: true });
      void buildIndex().finally(() => pi.events.emit('light:busy', { id, busy: false }));
    },
  });
}
```

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Names the piece of work. Start it with your extension's name: ids are shared by all the session's extensions. |
| `busy` | boolean | `true` holds the session, `false` lets it go. |

- **One hold per id.** Saying `true` twice for an id is the same as once, and one `false` releases it. Use an id per
  job if several can run at once.
- **From `session_start` on.** Light doesn't hear what an extension emits while it is loading.
- **Holds don't expire.** Release yours when the work fails, too: one you forget keeps the session's process until the
  session ends.
- **Light releases them** when your extension goes away: on `/reload`, `/new`, `/resume`, `/fork` and quit. If the work
  goes on after one of those, say so again from `session_start`.

In stock Pi nothing listens to the event, so you don't have to check for Light. A message with other fields missing or
of the wrong type is ignored, and `lightd.log` says so once per session.
