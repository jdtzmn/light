import assert from 'node:assert/strict';
import test from 'node:test';
import { als } from '../isolate/context.mjs';
import { closeSession, install, layerLoaded } from '../isolate/session-layers.mjs';

const stock = { defineProperty: Object.defineProperty, defineProperties: Object.defineProperties };
install(new URL('fixtures/layers/', import.meta.url).href);
const { Widget, hooks, data } = await import('./fixtures/layers/shared.mjs');
await layerLoaded();
const as = (session, fn) => als.run({ session }, fn);

test('layers: a session writes its own layer, dropped when it closes', () => {
  const wrapped = () => 'wrapped';
  as('a', () => {
    Widget.prototype.greet = wrapped;
    hooks.run = () => 'a';
    hooks.nested.check = () => false;
    Widget.count = 5;
  });
  assert.deepEqual(
    as('a', () => [new Widget().greet(), hooks.run(), hooks.nested.check(), Widget.count]),
    ['wrapped', 'a', false, 5],
  );
  assert.deepEqual(
    as('b', () => [new Widget().greet(), hooks.run(), hooks.nested.check(), Widget.count]),
    ['stock', 'stock', true, 0],
  );
  assert.deepEqual([new Widget().greet(), hooks.run(), Widget.count], ['stock', 'stock', 0]);
  closeSession('a');
  assert.deepEqual(
    as('a', () => [new Widget().greet(), hooks.run(), Widget.count]),
    ['stock', 'stock', 0],
  );
});

test('layers: a write outside any session sets what every session sees', () => {
  Widget.count = 7;
  assert.deepEqual([as('a', () => Widget.count), as('b', () => Widget.count)], [7, 7]);
  Widget.count = 0;
});

test('layers: instances and subclasses assigning a layered name get their own property', () => {
  class Counted extends Widget {
    constructor() {
      super();
      this.greet = () => 'own';
    }
  }
  as('a', () => {
    Counted.count = 3;
  });
  const counted = new Counted();
  assert.equal(counted.greet(), 'own');
  assert.ok(Object.hasOwn(counted, 'greet'));
  assert.deepEqual([Counted.count, Object.hasOwn(Counted, 'count'), Widget.count], [3, true, 0]);
  closeSession('a');
  assert.equal(Counted.count, 3);
});

test('layers: a plain object with no code in it stays shared', () => {
  assert.ok('value' in Object.getOwnPropertyDescriptor(data, 'limit'));
  assert.ok('get' in Object.getOwnPropertyDescriptor(hooks.nested, 'limit'));
});

test('layers: redefining a layered property explains itself', () => {
  const message =
    "Light's shared host keeps Widget.prototype.greet per session and cannot redefine it; run this extension with " +
    'LIGHT_HOST_MODEL=dedicated';
  assert.throws(() => Object.defineProperty(Widget.prototype, 'greet', { value: () => 'x' }), {
    name: 'TypeError',
    message,
  });
  assert.throws(() => Object.defineProperties(Widget.prototype, { other: { value: 1 }, greet: { value: () => 'x' } }), {
    name: 'TypeError',
    message,
  });
  assert.throws(() => Object.defineProperty(hooks, 'run', { get: () => 1 }), /keeps hooks\.run per session/);
});

test('layers: defineProperty and defineProperties on other objects behave as stock', () => {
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
  assert.deepEqual(
    [
      Object.defineProperty.name,
      Object.defineProperty.length,
      Object.defineProperties.name,
      Object.defineProperties.length,
    ],
    [
      stock.defineProperty.name,
      stock.defineProperty.length,
      stock.defineProperties.name,
      stock.defineProperties.length,
    ],
  );
});

test('layers: only modules loaded since the last pass are layered', async () => {
  const { Later } = await import('./fixtures/layers/later.mjs');
  assert.ok('value' in Object.getOwnPropertyDescriptor(Later.prototype, 'greet'));
  await layerLoaded();
  assert.ok('get' in Object.getOwnPropertyDescriptor(Later.prototype, 'greet'));
  assert.ok(!Object.getOwnPropertyDescriptor(Later.prototype, 'greet').configurable);
});
