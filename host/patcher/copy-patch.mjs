// A copy: Light does part of what a Pi function does itself, instead of calling it, and installs nothing. It is a
// patch so the upgrade check reviews it: when the function changes, so may what the copy must do.
// Its fields, besides every patch's (host/patcher/patch.mjs):
//   target       the Pi function copied, as a ref like dependsOn's:
//                'core/agent-session-runtime.js#AgentSessionRuntime.dispose'
//   fingerprint  the fingerprint of target when the copy was last checked against it (host/patcher/fingerprint.mjs)
import { verifyRef } from './fingerprint.mjs';
import { Patch } from './patch.mjs';

export class CopyPatch extends Patch {
  constructor(fields = {}) {
    super();
    Object.assign(this, fields);
  }

  required() {
    return [...super.required(), 'target', 'fingerprint'];
  }

  // The function copied is the one dependency, so a change to it is reported as drift.
  get dependsOn() {
    return { [this.target]: this.fingerprint };
  }

  verify(dist) {
    return verifyRef(this.target, dist);
  }
}
