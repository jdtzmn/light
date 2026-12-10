// Test extension that wraps a method of Pi's AgentSession once per process, guarded by a Symbol.for flag on the
// wrapper (pi-subagents' compaction capture does this). The wrapper holds this module instance's 4 MiB payload.
import { AgentSession } from '@earendil-works/pi-coding-agent';

const payload = new Array(2 ** 19).fill(1);
const wrapped = Symbol.for('light-fixture.leak-prototype.wrapped');

export default function leakPrototype() {
  const original = AgentSession.prototype.getContextUsage;
  if (original[wrapped]) return;
  const wrapper = function (...args) {
    return payload.length ? original.apply(this, args) : undefined;
  };
  wrapper[wrapped] = true;
  AgentSession.prototype.getContextUsage = wrapper;
}
