// A shared module for test/session-layers.test.mjs: a class with statics, an object of functions, and plain data.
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
