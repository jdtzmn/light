// Test extension that wraps Pi's AgentSession.prototype.compact the way pi-subagents' compaction capture does: once
// per process, guarded by a Symbol.for flag on the wrapper, which closes over the method it replaced. Unless
// LIGHT_FIXTURE_NO_WRAP is set, it wraps as it loads. `/wrapped` writes into $PI_TEST_CONTROL/wrapped.json how many
// wrappers the session's compact goes through and whether the outermost is this module instance's.
import { AgentSession } from '@earendil-works/pi-coding-agent';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const wrappedFlag = Symbol.for('light-fixture.wrap-prototype.wrapped');
// A string key, unlike the flag, so the chain counts across sessions: Light keeps a Symbol.for registry per session.
const originalKey = 'lightFixtureOriginal';
let mine;

function install() {
  const prototype = AgentSession.prototype;
  const original = prototype.compact;
  if (original[wrappedFlag]) return;
  const compact = async function (...args) {
    return await original.apply(this, args);
  };
  compact[wrappedFlag] = true;
  compact[originalKey] = original;
  prototype.compact = mine = compact;
}

export default function wrapPrototype(pi) {
  if (!process.env.LIGHT_FIXTURE_NO_WRAP) install();
  pi.registerCommand('wrapped', {
    description: 'Record the wrappers this session sees on AgentSession.prototype.compact',
    handler: async () => {
      let depth = 0;
      for (let fn = AgentSession.prototype.compact; fn[originalKey]; fn = fn[originalKey]) depth++;
      const own = mine !== undefined && AgentSession.prototype.compact === mine;
      writeFileSync(join(process.env.PI_TEST_CONTROL, 'wrapped.json'), JSON.stringify({ depth, own }));
    },
  });
}
