import assert from 'node:assert/strict';
import test from 'node:test';
import { wrapRenderRequests } from '../controller.mjs';

// A stub of Pi's renderer. Pi 1.11 adds `requestFrame`; Pi 1.9 has only the first two.
function stub(methods) {
  const calls = [];
  const ui = {};
  for (const method of methods)
    ui[method] = function (...args) {
      calls.push([method, this === ui, ...args]);
    };
  return { ui, calls };
}

test('every render method the renderer has runs the one hook, then the original', () => {
  const { ui, calls } = stub(['requestViewRender', 'requestImmediateRender', 'requestFrame']);
  const seen = [];
  wrapRenderRequests(ui, () => seen.push(calls.length));
  ui.requestFrame('a');
  ui.requestViewRender();
  ui.requestImmediateRender();
  assert.deepEqual(seen, [0, 1, 2], 'the hook runs before each original');
  assert.deepEqual(calls, [
    ['requestFrame', true, 'a'],
    ['requestViewRender', true],
    ['requestImmediateRender', true],
  ]);
});

test('a renderer without requestFrame (Pi 1.9) is wrapped without inventing one', () => {
  const { ui } = stub(['requestViewRender', 'requestImmediateRender']);
  let hooks = 0;
  wrapRenderRequests(ui, () => hooks++);
  assert.equal('requestFrame' in ui, false);
  ui.requestViewRender();
  assert.equal(hooks, 1);
});
