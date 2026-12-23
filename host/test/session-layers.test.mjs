import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { als } from '../isolate/context.mjs';
import { closeSession, install, stats } from '../isolate/session-layers.mjs';

const stock = {
  defineProperty: Object.defineProperty,
  defineProperties: Object.defineProperties,
  reflectDefineProperty: Reflect.defineProperty,
};
// A shared directory reached through a symlink, as /tmp, pnpm and npm link give: Node loads from the real path.
const linked = fs.mkdtempSync(path.join(os.tmpdir(), 'light-layers-'));
fs.mkdirSync(path.join(linked, 'real'));
fs.writeFileSync(path.join(linked, 'real', 'linked.mjs'), "export class Linked { greet() { return 'stock'; } }\n");
fs.symlinkSync(path.join(linked, 'real'), path.join(linked, 'link'));
test.after(() => fs.rmSync(linked, { recursive: true, force: true }));
install([new URL('fixtures/layers/', import.meta.url).href, pathToFileURL(path.join(linked, 'link', path.sep)).href]);
const { Widget, Special, Quiet, Emitting, Labeled, Swapped, Bare, labelsAssigned, hooks, data } = await import(
  './fixtures/layers/shared.mjs'
);
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

// A session: its store, which the default context.mjs keys its layers by. Each test uses sessions of its own.
const session = id => {
  const store = { session: id };
  return { run: fn => als.run(store, fn), close: () => closeSession(store) };
};

test('layers: a session writes its own layer, dropped when it closes', () => {
  const [a, b] = [session('a'), session('b')];
  const wrapped = () => 'wrapped';
  a.run(() => {
    Widget.prototype.greet = wrapped;
    hooks.run = () => 'a';
    hooks.nested.check = () => false;
    Widget.count = 5;
  });
  assert.deepEqual(
    a.run(() => [new Widget().greet(), hooks.run(), hooks.nested.check(), Widget.count]),
    ['wrapped', 'a', false, 5],
  );
  assert.deepEqual(
    b.run(() => [new Widget().greet(), hooks.run(), hooks.nested.check(), Widget.count]),
    ['stock', 'stock', true, 0],
  );
  assert.deepEqual([new Widget().greet(), hooks.run(), Widget.count], ['stock', 'stock', 0]);
  a.close();
  assert.deepEqual(
    a.run(() => [new Widget().greet(), hooks.run(), Widget.count]),
    ['stock', 'stock', 0],
  );
});

test('layers: what a closed session wrote, or writes later, is dropped', async () => {
  const late = session('late');
  let payload = { big: new Array(1000).fill(1) };
  const written = new WeakRef(payload);
  late.run(() => {
    hooks.run = () => payload;
  });
  payload = undefined;
  late.close();
  // Its pending work still runs in its store, after the close.
  const dropped = stats.droppedWrites;
  late.run(() => {
    hooks.run = () => 'late';
    Widget.count = 9;
    // A layered subclass keeps its shape: no layer of its own is made for a write nothing will read.
    Quiet.prototype.greet = () => 'late';
  });
  assert.equal(stats.droppedWrites - dropped, 3);
  assert.ok(!Object.hasOwn(Quiet.prototype, 'greet'));
  assert.deepEqual(
    late.run(() => [hooks.run(), Widget.count]),
    ['stock', 0],
  );
  assert.deepEqual([hooks.run(), Widget.count], ['stock', 0]);
  await new Promise(resolve => setImmediate(resolve));
  gc();
  assert.equal(written.deref(), undefined);
});

test('layers: a session sees its layer across timers and awaits, and in what emitters it set up deliver', async () => {
  const [a, b] = [session('async-a'), session('async-b')];
  a.run(() => {
    hooks.run = () => 'a';
  });
  const seen = [];
  const later = (s, label) => s.run(() => new Promise(resolve => setTimeout(() => resolve(`${label}:${hooks.run()}`))));
  const awaited = (s, label) =>
    s.run(async () => {
      await new Promise(resolve => setImmediate(resolve));
      return `${label}:${hooks.run()}`;
    });
  seen.push(...(await Promise.all([later(a, 'a'), later(b, 'b'), awaited(a, 'a'), awaited(b, 'b')])));
  // An emitter calls its listeners in the context of what emits: here a timer session a set.
  const emitter = new EventEmitter();
  const heard = new Promise(resolve => b.run(() => emitter.on('event', () => resolve(`b heard:${hooks.run()}`))));
  a.run(() => setTimeout(() => emitter.emit('event')));
  seen.push(await heard);
  assert.deepEqual(seen, ['a:a', 'b:stock', 'a:a', 'b:stock', 'b heard:a']);
  a.close();
});

// pi-tidy guards its prototype patches this way: a new key on the prototype says "already patched".
test('layers: a new key a session adds to a layered object stays in its layer', () => {
  const [a, b] = [session('marker-a'), session('marker-b')];
  const frame = () => {
    const proto = Widget.prototype;
    if (proto.__framed) return;
    proto.__framed = true;
    const original = proto.greet;
    proto.greet = function () {
      return `framed ${original.call(this)}`;
    };
  };
  a.run(frame);
  b.run(frame);
  const read = s => s.run(() => [new Widget().greet(), Widget.prototype.__framed]);
  assert.deepEqual(read(a), ['framed stock', true]);
  assert.deepEqual(read(b), ['framed stock', true]);
  assert.deepEqual([new Widget().greet(), Widget.prototype.__framed], ['stock', undefined]);
  a.close();
  b.close();
  assert.deepEqual(read(session('marker-c')), ['stock', undefined]);
});

test('layers: sessions whose loads interleave at awaits, or that add a key later, each keep their own', async () => {
  const [a, b, c] = [session('await-a'), session('await-b'), session('await-c')];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const frame = async () => {
    await tick();
    const proto = Special.prototype;
    if (proto.__awaited) return 'skipped';
    await tick();
    proto.__awaited = true;
    const original = proto.greet;
    proto.greet = function () {
      return `framed ${original.call(this)}`;
    };
    return 'framed';
  };
  assert.deepEqual(await Promise.all([a.run(frame), b.run(frame)]), ['framed', 'framed']);
  for (const s of [a, b])
    assert.deepEqual(
      s.run(() => new Special().greet()),
      'framed stock',
    );
  assert.deepEqual(
    [new Special().greet(), Special.prototype.__awaited, new Widget().greet()],
    ['stock', undefined, 'stock'],
  );
  await c.run(
    () =>
      new Promise(resolve =>
        setTimeout(() => {
          Widget.prototype.__late = 1;
          resolve();
        }),
      ),
  );
  assert.deepEqual(
    [c.run(() => Widget.prototype.__late), a.run(() => Widget.prototype.__late), Widget.prototype.__late],
    [1, undefined, undefined],
  );
  for (const s of [a, b, c]) s.close();
});

test('layers: a session overriding what a layered prototype inherits from above (toString, emit) keeps it', () => {
  const [a, b] = [session('above-a'), session('above-b')];
  a.run(() => {
    Widget.prototype.toString = () => 'a widget';
    Emitting.prototype.emit = name => `a ${name}`;
  });
  const read = () => [String(new Widget()), new Emitting().emit('ping')];
  assert.deepEqual(a.run(read), ['a widget', 'a ping']);
  assert.deepEqual(b.run(read), ['[object Object]', false]);
  assert.deepEqual(read(), ['[object Object]', false]);
  // Defined with a value, as with an assignment.
  b.run(() => Object.defineProperty(Widget.prototype, 'toString', { value: () => 'b widget' }));
  assert.deepEqual([a.run(read)[0], b.run(read)[0], read()[0]], ['a widget', 'b widget', '[object Object]']);
  a.close();
  b.close();
});

test('layers: assigning a name a setter above the root takes runs the setter, in place of a layer', () => {
  const a = session('setter-a');
  const other = { kind: 'other' };
  a.run(() => {
    Labeled.prototype.label = 'a';
    // biome-ignore lint/suspicious/noProto: the assignment is what this test checks
    Swapped.prototype.__proto__ = other;
  });
  assert.deepEqual(labelsAssigned(), ['a']);
  assert.ok(!Object.hasOwn(Labeled.prototype, 'label'));
  // __proto__ stays an ordinary prototype change, which every session sees.
  assert.equal(Object.getPrototypeOf(Swapped.prototype), other);
  assert.ok(!Object.hasOwn(Swapped.prototype, '__proto__'));
  assert.deepEqual([a.run(() => new Swapped().kind), new Swapped().kind], ['other', 'other']);
  a.close();
});

test('layers: instances and classes an extension makes keep stock own properties under a root', () => {
  const a = session('instances-a');
  class Mine extends Widget {}
  const [widget, mine] = a.run(() => {
    const widget = new Widget();
    widget.extra = 1;
    Mine.prototype.own = 1;
    return [widget, new Mine()];
  });
  assert.deepEqual(Object.getOwnPropertyDescriptor(widget, 'extra'), {
    value: 1,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  assert.ok(Object.getOwnPropertyDescriptor(Mine.prototype, 'own').writable);
  assert.equal(mine.own, 1);
  assert.ok(
    new Special() instanceof Widget && new Special() instanceof Object && new Emitting() instanceof EventEmitter,
  );
  assert.ok(Object.prototype.isPrototypeOf.call(Object.prototype, Widget.prototype));
  // A write outside any session to a new key is process-wide, as before.
  Widget.prototype.__outside = 1;
  assert.deepEqual([a.run(() => Widget.prototype.__outside), Object.hasOwn(Widget.prototype, '__outside')], [1, true]);
  delete Widget.prototype.__outside;
  a.close();
});

test('layers: a new key defined with a value keeps the enumerable it was given, in its layer', () => {
  const a = session('enumerable-a');
  a.run(() => {
    Object.defineProperty(Widget.prototype, '__hidden', { value: 1 });
    Reflect.defineProperty(Widget.prototype, '__shown', { value: 2, enumerable: true });
  });
  const read = () => [Widget.prototype.__hidden, Widget.prototype.__shown];
  assert.deepEqual(
    [a.run(read), read()],
    [
      [1, 2],
      [undefined, undefined],
    ],
  );
  const enumerable = key => Object.getOwnPropertyDescriptor(Widget.prototype, key).enumerable;
  assert.deepEqual([enumerable('__hidden'), enumerable('__shown')], [false, true]);
  a.close();
});

test('layers: patching what is above a root, reached through Object.getPrototypeOf, patches it', () => {
  const base = Object.getPrototypeOf(Emitting.prototype);
  assert.notEqual(base, EventEmitter.prototype);
  const stock = EventEmitter.prototype.emit;
  base.emit = function emit(...args) {
    return `patched ${stock.apply(this, args)}`;
  };
  try {
    assert.equal(EventEmitter.prototype.emit, base.emit);
    assert.equal(new EventEmitter().emit('ping'), 'patched false');
    assert.equal(Object.getOwnPropertyDescriptor(base, 'emit').value, base.emit);
    assert.ok(Reflect.ownKeys(base).includes('emit'));
  } finally {
    base.emit = stock;
  }
  assert.equal(EventEmitter.prototype.emit, stock);
  Object.defineProperty(base, '__added', { value: 1, configurable: true });
  assert.equal(EventEmitter.prototype.__added, 1);
  delete base.__added;
  assert.ok(!('__added' in EventEmitter.prototype));
  // A class with nothing but a constructor gets no root.
  assert.equal(Object.getPrototypeOf(Bare.prototype), Object.prototype);
});

test('layers: a write outside any session sets what every session sees', () => {
  const [a, b] = [session('outside-a'), session('outside-b')];
  Widget.count = 7;
  assert.deepEqual([a.run(() => Widget.count), b.run(() => Widget.count)], [7, 7]);
  Widget.count = 0;
});

test('layers: instances and unlayered subclasses assigning a layered name get their own property', () => {
  const a = session('own-a');
  class Counted extends Widget {
    constructor() {
      super();
      this.greet = () => 'own';
    }
  }
  a.run(() => {
    Counted.count = 3;
  });
  const counted = new Counted();
  assert.equal(counted.greet(), 'own');
  assert.ok(Object.hasOwn(counted, 'greet'));
  assert.deepEqual([Counted.count, Object.hasOwn(Counted, 'count'), Widget.count], [3, true, 0]);
  a.close();
  assert.equal(Counted.count, 3);
});

test("layers: a write through a layered subclass lands in the session's layer of that subclass", () => {
  const [a, b] = [session('sub-a'), session('sub-b')];
  b.run(() => {
    Widget.prototype.greet = () => 'b base';
  });
  a.run(() => {
    Special.prototype.greet = () => 'a special';
    Special.count = 4;
  });
  const greet = s => s.run(() => [new Special().greet(), new Widget().greet(), Special.count, Widget.count]);
  assert.deepEqual(greet(a), ['a special', 'stock', 4, 0]);
  // Where it has no layer of its own, the subclass still inherits, from the reader's layer of the base.
  assert.deepEqual(greet(b), ['b base', 'b base', 0, 0]);
  assert.deepEqual([new Special().greet(), Special.count], ['stock', 0]);
  assert.ok('get' in Object.getOwnPropertyDescriptor(Special.prototype, 'greet'));
  a.close();
  assert.deepEqual(greet(a), ['stock', 'stock', 0, 0]);
  b.close();
});

test('layers: a subclass with a layer of its own still sees a later write outside any session to its base', () => {
  const [a, b] = [session('host-a'), session('host-b')];
  a.run(() => {
    Special.prototype.greet = () => 'a special';
  });
  const greet = Widget.prototype.greet;
  Widget.prototype.greet = () => 'host';
  assert.deepEqual(
    [a.run(() => new Special().greet()), b.run(() => new Special().greet()), new Special().greet()],
    ['a special', 'host', 'host'],
  );
  Widget.prototype.greet = greet;
  a.close();
});

test('layers: a plain object with no code in it stays shared', () => {
  assert.ok('value' in Object.getOwnPropertyDescriptor(data, 'limit'));
  assert.ok('get' in Object.getOwnPropertyDescriptor(hooks.nested, 'limit'));
});

test('layers: defining a layered property with a value writes the layer', () => {
  const [a, b] = [session('define-a'), session('define-b')];
  a.run(() => {
    assert.equal(
      Object.defineProperty(Widget.prototype, 'greet', { value: () => 'defined', writable: true }),
      Widget.prototype,
    );
    assert.equal(Reflect.defineProperty(hooks, 'run', { value: () => 'reflected' }), true);
    Object.defineProperties(hooks.nested, { check: { value: () => 'many' } });
    Object.defineProperty(Special.prototype, 'greet', { value: () => 'special' });
  });
  const read = s => s.run(() => [new Widget().greet(), hooks.run(), hooks.nested.check(), new Special().greet()]);
  assert.deepEqual(read(a), ['defined', 'reflected', 'many', 'special']);
  assert.deepEqual(read(b), ['stock', 'stock', true, 'stock']);
  a.close();
  assert.deepEqual(read(a), ['stock', 'stock', true, 'stock']);
});

test('layers: defining a layered property as an accessor explains itself', () => {
  const message =
    "Light's shared host keeps Widget.prototype.greet per session and cannot redefine it; run this extension with " +
    'LIGHT_HOST_MODEL=dedicated';
  assert.throws(() => Object.defineProperty(Widget.prototype, 'greet', { get: () => () => 'x' }), {
    name: 'TypeError',
    message,
  });
  assert.throws(
    () => Object.defineProperties(Widget.prototype, { other: { value: 1 }, greet: { get: () => () => 'x' } }),
    { name: 'TypeError', message },
  );
  assert.ok(!Object.hasOwn(Widget.prototype, 'other'), 'as stock, nothing is defined when one key fails');
  assert.throws(() => Object.defineProperty(hooks, 'run', { get: () => 1 }), /keeps hooks\.run per session/);
  assert.equal(Reflect.defineProperty(hooks, 'run', { get: () => 1 }), false);
  assert.equal(new Widget().greet(), 'stock');
});

test('layers: defineProperty, defineProperties and Reflect.defineProperty on other objects behave as stock', () => {
  const outcome = (fn, ...args) => {
    try {
      const result = fn(...args);
      return { result: result === args[0] ? 'object' : result, keys: Object.getOwnPropertyDescriptors(args[0]) };
    } catch (error) {
      return { error: [error.constructor, error.message] };
    }
  };
  const cases = [
    [() => ({}), 'x', { value: 1, enumerable: true }],
    [() => Object.freeze({ x: 1 }), 'x', { value: 2 }],
    [() => Object.defineProperty({}, 'x', { value: 1 }), 'x', { get: () => 2 }],
    [() => [], 'length', { value: 'no' }],
    [() => ({}), Symbol.for('k'), { value: 1, writable: true }],
    [() => ({}), 'x', { value: 1, get: () => 1 }],
    [() => 1, 'x', { value: 1 }],
    [() => ({}), 'x', 'not a descriptor'],
  ];
  for (const [make, key, descriptor] of cases)
    assert.deepEqual(
      outcome(Object.defineProperty, make(), key, descriptor),
      outcome(stock.defineProperty, make(), key, descriptor),
    );
  for (const [make, key, descriptor] of cases)
    assert.deepEqual(
      outcome(Object.defineProperties, make(), { [key]: descriptor }),
      outcome(stock.defineProperties, make(), { [key]: descriptor }),
    );
  for (const [make, key, descriptor] of cases)
    assert.deepEqual(
      outcome(Reflect.defineProperty, make(), key, descriptor),
      outcome(stock.reflectDefineProperty, make(), key, descriptor),
    );
  assert.deepEqual(
    [
      Object.defineProperty.name,
      Object.defineProperty.length,
      Object.defineProperties.name,
      Object.defineProperties.length,
      Reflect.defineProperty.name,
      Reflect.defineProperty.length,
    ],
    [
      stock.defineProperty.name,
      stock.defineProperty.length,
      stock.defineProperties.name,
      stock.defineProperties.length,
      stock.reflectDefineProperty.name,
      stock.reflectDefineProperty.length,
    ],
  );
});

test('layers: defineProperties on a layered object checks every descriptor before it applies any', () => {
  const a = session('many-a');
  for (const bad of ['not a descriptor', { value: 1, get: () => 1 }])
    assert.throws(
      () =>
        a.run(() =>
          Object.defineProperties(Widget.prototype, { greet: { value: () => 'a' }, other: { value: 1 }, bad }),
        ),
      TypeError,
    );
  assert.deepEqual(
    [
      a.run(() => new Widget().greet()),
      Object.hasOwn(Widget.prototype, 'other'),
      Object.hasOwn(Widget.prototype, 'bad'),
    ],
    ['stock', false, false],
  );
  a.run(() =>
    Object.defineProperties(Widget.prototype, { greet: { value: () => 'a' }, other: { value: 1, configurable: true } }),
  );
  // A new key a session defines with a value lands in its layer, as an assigned one does.
  assert.deepEqual(
    [
      a.run(() => new Widget().greet()),
      new Widget().greet(),
      a.run(() => Widget.prototype.other),
      Widget.prototype.other,
    ],
    ['a', 'stock', 1, undefined],
  );
  a.close();
});

test('layers: a shared CommonJS module and a shared directory behind a symlink are layered', async () => {
  const { Tool, helpers } = createRequire(import.meta.url)('./fixtures/layers/common.cjs');
  const { Linked } = await import(pathToFileURL(path.join(linked, 'link', 'linked.mjs')).href);
  for (const [object, key] of [
    [Tool.prototype, 'run'],
    [helpers, 'go'],
    [Linked.prototype, 'greet'],
  ])
    assert.ok('get' in Object.getOwnPropertyDescriptor(object, key), key);
});

test('layers: a module first loaded under a session is layered as it finishes evaluating', async () => {
  const a = session('later-a');
  const { Later } = await a.run(() => import('./fixtures/layers/later.mjs'));
  assert.ok('get' in Object.getOwnPropertyDescriptor(Later.prototype, 'greet'));
  assert.ok(!Object.getOwnPropertyDescriptor(Later.prototype, 'greet').configurable);
  a.run(() => {
    Later.prototype.greet = () => 'a';
  });
  assert.deepEqual([a.run(() => new Later().greet()), new Later().greet()], ['a', 'stock']);
  a.close();
});
