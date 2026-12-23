// A shared module for test/session-layers.test.mjs: a class with statics, an object of functions, and plain data.
import { EventEmitter } from 'node:events';
export class Widget {
  greet() {
    return 'stock';
  }
}
Widget.count = 0;

export const hooks = { run: () => 'stock', nested: { limit: 1, check: () => true } };

export const data = { limit: 1 };

// A subclass Pi would export alongside its base.
export class Special extends Widget {}

// A subclass only the closed-session test writes through.
export class Quiet extends Widget {}

// A subclass of a class Light does not layer (Node's), whose methods sit above the root.
export class Emitting extends EventEmitter {
  describe() {
    return 'emitting';
  }
}

// A class whose base the module keeps private: the base's setter sits above the root.
const assigned = [];
class Hidden {
  set label(value) {
    assigned.push(value);
  }
}
export class Labeled extends Hidden {
  describe() {
    return 'labeled';
  }
}
export const labelsAssigned = () => assigned;

// A class only the __proto__ test reparents.
export class Swapped {
  describe() {
    return 'swapped';
  }
}

// A class with nothing of its own but a constructor: Light puts no root over it.
export class Bare {}
