// What one loaded extension registered, in registration order (experiments/shared-isolate/differential.mjs):
// tools, commands, handlers with per-event counts, renderers, flags and shortcuts.
export const FIELDS = ['tools', 'commands', 'handlers', 'messageRenderers', 'entryRenderers', 'flags', 'shortcuts'];

export const shape = extension => ({
  path: extension.path,
  tools: [...extension.tools.keys()],
  commands: [...extension.commands.keys()],
  handlers: [...extension.handlers].map(([event, list]) => `${event}x${list.length}`),
  messageRenderers: [...extension.messageRenderers.keys()],
  entryRenderers: [...extension.entryRenderers.keys()],
  flags: [...extension.flags.keys()],
  shortcuts: [...extension.shortcuts.keys()],
});

// Field-by-field differences between two extension lists, matched by position (order is part of parity).
export function compare(reference, actual) {
  const diffs = [];
  for (let i = 0; i < Math.max(reference.length, actual.length); i++) {
    const [a, b] = [reference[i], actual[i]];
    if (!a || !b || a.path !== b.path) {
      diffs.push({ index: i, reference: a?.path, actual: b?.path });
      continue;
    }
    for (const field of FIELDS) {
      if (JSON.stringify(a[field]) !== JSON.stringify(b[field]))
        diffs.push({ path: a.path, field, reference: a[field], actual: b[field] });
    }
  }
  return diffs;
}
