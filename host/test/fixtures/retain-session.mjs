// Test extension that keeps its session's extension API on a property it adds to Pi's AgentSession class. Light
// keeps only the properties Pi defines per session (isolate/session-layers.mjs), so every closed session stays
// reachable through the shared class.
import { AgentSession } from '@earendil-works/pi-coding-agent';

export default function retainSession(pi) {
  AgentSession.lightFixtureRetained ??= [];
  AgentSession.lightFixtureRetained.push(pi);
}
