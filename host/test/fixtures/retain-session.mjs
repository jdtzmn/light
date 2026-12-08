// Test extension that wraps a method of Pi's AgentSession once per process, guarded by a Symbol.for flag on the
// wrapper (pi-subagents' compaction capture does this), and closes over its session's extension API. Under the
// shared host the guard misses, so each session's wrapper keeps the previous ones, and their sessions, reachable.
import { AgentSession } from '@earendil-works/pi-coding-agent';

const wrapped = Symbol.for('light-fixture.retain-session.wrapped');

export default function retainSession(pi) {
  const original = AgentSession.prototype.getContextUsage;
  if (original[wrapped]) return;
  const wrapper = function (...args) {
    return pi ? original.apply(this, args) : undefined;
  };
  wrapper[wrapped] = true;
  AgentSession.prototype.getContextUsage = wrapper;
}
