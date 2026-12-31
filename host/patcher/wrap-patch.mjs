// A runtime wrap: once Pi is loaded, a method of a class Pi exports is replaced by wrap(original, context, method), on
// the class (host/patcher/index.mjs installWraps()) or on one instance of it, for one session (installWrapsOn()).
// Its fields, besides every patch's (host/patcher/patch.mjs):
//   target   the method, as a ref like dependsOn's: 'modes/interactive/interactive-mode.js#InteractiveMode.init'.
//            host/patcher/index.mjs installWraps() finds the class by that name among the exports it is given.
//   wrap(original, context, method)  the method that replaces it: original is the method as found (Pi's own, or an
//            earlier wrap's), context what the owner passes to installWraps().
//   methods(object)  the names wrapped, for a patch that wraps several alike (default: the one target names)
// Keep a wrap thin: what Pi's method should do differently, calling back into its owner through context for the rest.
import { parseRef, verifyRef } from './fingerprint.mjs';
import { Patch } from './patch.mjs';

export class WrapPatch extends Patch {
  constructor(fields = {}) {
    super();
    Object.assign(this, fields);
  }

  required() {
    return [...super.required(), 'target'];
  }

  wrap(_original, _context, _method) {
    throw new TypeError(`${this.constructor.name} does not implement wrap()`);
  }

  methods(_object) {
    return [parseRef(this.target).name];
  }

  // { object, methods } to wrap among the classes given (Pi's exports, or { Name: Class }): the class's prototype, or
  // why there is none.
  find(classes) {
    const { owner } = parseRef(this.target);
    const prototype = classes?.[owner]?.prototype;
    if (!prototype) return `Pi exports no class ${owner}`;
    return this.findOn(prototype);
  }

  // { object, methods } to wrap on one object (a prototype, or an instance of the target's class), or why there are none.
  findOn(object) {
    const { owner, name } = parseRef(this.target);
    if (!object) return `there is no ${owner}`;
    const methods = this.methods(object);
    const missing = methods.filter(method => typeof object[method] !== 'function');
    if (!methods.length) return `${owner} has no ${name} to wrap`;
    if (missing.length) return `${owner} has no ${missing.join(', ')}`;
    return { object, methods };
  }

  // The target must still be declared where the ref says: Pi's installed source, not a class at runtime.
  verify(dist) {
    return verifyRef(this.target, dist);
  }
}
