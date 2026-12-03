// Differential loader test: every enabled extension path loaded by Pi's own loader (loadExtensions: jiti import +
// factory) and by Light's (vm-loader.mjs loadFactory + Pi's loadExtensionFromFactory). The registrations must match:
// map keys and their order for tools, commands, handlers (with per-event handler counts), renderers, flags, shortcuts.
// Light loads every path twice in two registries: the first pays transpile + compile, the second only evaluates.
import { als } from './instrument.mjs';
import { sessionInfo } from './ledger.mjs';
import { createEventBus, createExtensionRuntime, enabledExtensionPaths, loadExtensionFromFactory, loadExtensions } from './session.mjs';
import * as vmLoader from './vm-loader.mjs';

const shape = extension => ({
  tools: [...extension.tools.keys()],
  commands: [...extension.commands.keys()],
  handlers: [...extension.handlers].map(([event, list]) => `${event}x${list.length}`),
  messageRenderers: [...extension.messageRenderers.keys()],
  entryRenderers: [...extension.entryRenderers.keys()],
  flags: [...extension.flags.keys()],
  shortcuts: [...extension.shortcuts.keys()],
});
const FIELDS = ['tools', 'commands', 'handlers', 'messageRenderers', 'entryRenderers', 'flags', 'shortcuts'];

export async function differential({ config, result, step, check, closeOut, info }) {
  const cwd = config.cwdA;
  const paths = (await enabledExtensionPaths(cwd)).filter(p => !p.startsWith('builtin:'));
  result.differential = [];
  const sids = ['DPI', 'DVM1', 'DVM2'];
  for (const sid of sids) sessionInfo.set(sid, { cwd });
  for (const file of paths) {
    await step(`differential ${file}`, async () => {
      const row = { file, pkg: info(file)?.pkg };
      let started = performance.now();
      const pi = await als.run({ session: 'DPI', cwd }, () => loadExtensions([file], cwd));
      row.piMs = Math.round(performance.now() - started);
      row.piError = pi.errors[0]?.error?.slice(0, 300);
      const light = [];
      for (const sid of ['DVM1', 'DVM2']) {
        started = performance.now();
        try {
          const extension = await als.run({ session: sid, cwd }, async () => {
            const factory = await vmLoader.loadFactory(sid, file);
            return loadExtensionFromFactory(factory, cwd, createEventBus(), createExtensionRuntime(), file);
          });
          light.push({ extension, ms: Math.round(performance.now() - started) });
        } catch (error) {
          light.push({ error: String(error?.stack ?? error).slice(0, 600), ms: Math.round(performance.now() - started) });
        }
      }
      row.vmFirstMs = light[0].ms;
      row.vmSecondMs = light[1].ms;
      row.vmError = light[0].error ?? light[1].error;
      const a = pi.extensions[0] && shape(pi.extensions[0]);
      const b = light[0].extension && shape(light[0].extension);
      const c = light[1].extension && shape(light[1].extension);
      row.diff = a && b ? FIELDS.filter(f => JSON.stringify(a[f]) !== JSON.stringify(b[f])).map(f => ({ field: f, pi: a[f], vm: b[f] })) : undefined;
      row.secondDiffers = b && c ? FIELDS.filter(f => JSON.stringify(b[f]) !== JSON.stringify(c[f])) : undefined;
      row.counts = a && Object.fromEntries(FIELDS.map(f => [f, a[f].length]));
      row.parity = Boolean(a && b && c && row.diff.length === 0 && row.secondDiffers.length === 0);
      result.differential.push(row);
      check(`parity ${row.pkg ?? file}`, row.parity, row.diff ?? row.vmError ?? row.piError);
    });
  }
  result.vmSessions = Object.fromEntries(['DVM1', 'DVM2'].map(sid => [sid, vmLoader.sessionStats(sid)]));
  result.closed = Object.fromEntries(sids.map(sid => [sid, closeOut(sid).ledger.total]));
}
