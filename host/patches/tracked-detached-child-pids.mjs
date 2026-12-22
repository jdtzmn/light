import { SourcePatch } from '../patcher/patch.mjs';

const HEAD = 'const trackedDetachedChildPids = new Set();\n';

// The module-level Set of detached child pids becomes the host's per-session set.
export default class TrackedDetachedChildPids extends SourcePatch {
  name = 'trackedDetachedChildPids';
  owner = 'host/detached-children.mjs';
  why = "One session's /quit kills only its own detached commands (#7), and a host shutdown still kills every one";
  file = 'utils/shell.js';
  // What a session's own set must answer for: which pids each call sees and kills. host/test/detached-children.test.mjs
  // also checks that the set implements every method shell.js calls on it.
  dependsOn = {
    'utils/shell.js#trackDetachedChildPid': 'becf8469ea7b',
    'utils/shell.js#untrackDetachedChildPid': '6632b2ee7ca6',
    'utils/shell.js#killTrackedDetachedChildren': 'd4b4f5077c69',
  };
  head = HEAD;
  preimage = HEAD;
  replacement = 'const trackedDetachedChildPids = globalThis[Symbol.for("light.detachedChildren")];\n';
}
