import assert from 'node:assert/strict';
import test from 'node:test';
import { replay } from './replay.mjs';
import { assertIndependentScreen, assertTurn, scenarios } from '../scenarios/parity.mjs';

const target = process.env.LIGHT_TEST_TARGET ?? 'stock';
const seed = process.env.LIGHT_TEST_SEED ?? 'parity-1';
const profiles = (process.env.LIGHT_TEST_PROFILE ?? 'fullscreen,regular').split(',');

test('harness rejects misrouted cells and duplicate submits', () => {
  assertIndependentScreen({ rows: ['B-complete'] }, 'A');
  assert.throws(() => assertIndependentScreen({ rows: ['B-complete', '  A-complete'] }, 'A'), /misrouted/);
  const history = [
    { type: 'message', id: '1', message: { role: 'user', content: 'fixture fast Marker' } },
    { type: 'message', parentId: '1', message: { role: 'assistant', content: 'Marker-complete', stopReason: 'stop' } },
  ];
  const request = { type: 'request', marker: 'Marker', afterTool: false };
  assertTurn(history, [request], 'fast', 'Marker');
  assert.throws(
    () => assertTurn(history, [request, request], 'fast', 'Marker'),
    /duplicate or missing provider submit/,
  );
  assert.throws(() => assertTurn([...history, history[0]], [request], 'fast', 'Marker'), /deep-equal/);
});

for (const profile of profiles) {
  for (const scenario of Object.keys(scenarios)) {
    test(`${target}/${profile}/${scenario}`, async () => {
      await replay(scenario, target, seed, profile);
    });
  }
}
