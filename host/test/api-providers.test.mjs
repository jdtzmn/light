import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionMap } from '../api-providers.mjs';

// A session map driven by hand: `as(session, fn)` runs fn as that session's code, undefined being the host.
function setup() {
  let current;
  const refused = [];
  const map = sessionMap(
    () => current,
    op => refused.push(op),
  );
  const as = (session, fn) => {
    current = session;
    try {
      return fn();
    } finally {
      current = undefined;
    }
  };
  return { map, as, refused };
}

test("sessionMap: a session copies the host's entries at its first access and keeps its writes to itself", () => {
  const { map, as } = setup();
  map.set('builtin', 1);
  const a = {},
    b = {};
  as(a, () => map.set('a', 2));
  map.set('later', 3);
  as(b, () => map.delete('builtin'));
  assert.deepEqual(
    as(a, () => [...map]),
    [
      ['builtin', 1],
      ['a', 2],
    ],
  );
  assert.deepEqual(
    as(b, () => [...map]),
    [['later', 3]],
  );
  assert.deepEqual(
    [...map],
    [
      ['builtin', 1],
      ['later', 3],
    ],
  );
});

test('sessionMap: once frozen, writes outside every session are refused and change nothing', () => {
  const { map, as, refused } = setup();
  map.set('builtin', 1);
  map.freeze();
  map.set('late', 2);
  assert.equal(map.delete('builtin'), false);
  map.clear();
  assert.deepEqual(refused, ['set of late', 'delete of builtin', 'clear']);
  assert.deepEqual([...map], [['builtin', 1]]);
  assert.deepEqual(
    as({}, () => [...map]),
    [['builtin', 1]],
  );
});

test("sessionMap: a closed session's late writes go to a copy nothing keeps, never to the host", () => {
  const { map, as, refused } = setup();
  map.set('builtin', 1);
  map.freeze();
  const a = {};
  as(a, () => map.set('a', 2));
  map.close(a);
  as(a, () => map.set('late', 3));
  assert.deepEqual(
    as(a, () => [...map]),
    [['builtin', 1]],
  );
  assert.deepEqual([...map], [['builtin', 1]]);
  assert.deepEqual(refused, []);
});
