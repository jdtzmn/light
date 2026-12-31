// Test extension that wraps Pi's AgentSession.prototype.compact the way pi-tidy frames its components: guarded by a
// new string key on the prototype that says "already patched". Unless LIGHT_FIXTURE_NO_WRAP is set, it wraps as it
// loads. `/framed` writes into $PI_TEST_CONTROL/framed.json whether the session's compact is this module
// instance's wrapper, and what the guard key reads.
import { AgentSession } from '@earendil-works/pi-coding-agent';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let mine;

function install() {
  const prototype = AgentSession.prototype;
  if (prototype.__lightFixtureFramed) return;
  prototype.__lightFixtureFramed = true;
  const original = prototype.compact;
  prototype.compact = mine = async function (...args) {
    return await original.apply(this, args);
  };
}

export default function markerPrototype(pi) {
  if (!process.env.LIGHT_FIXTURE_NO_WRAP) install();
  pi.registerCommand('framed', {
    description: 'Record whether this session sees its own wrap of AgentSession.prototype.compact',
    handler: async () => {
      const own = mine !== undefined && AgentSession.prototype.compact === mine;
      const marker = AgentSession.prototype.__lightFixtureFramed ?? null;
      const file = join(process.env.PI_TEST_CONTROL, 'framed.json');
      // Renamed into place: the test reads it as soon as it exists.
      writeFileSync(`${file}.tmp`, JSON.stringify({ own, marker }));
      renameSync(`${file}.tmp`, file);
    },
  });
}
