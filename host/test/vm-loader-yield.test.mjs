import assert from 'node:assert/strict';
import test from 'node:test';
import { close, liveSessions, loadFactory } from '../isolate/vm-loader.mjs';

test('a session that closes while its next load waits for a turn loads nothing and leaves no registry', async () => {
  // Busy past the slice, so the load yields before it starts.
  for (const end = performance.now() + 20; performance.now() < end; );
  const load = loadFactory('closing', '/nonexistent/extension.mjs');
  assert.deepEqual(liveSessions(), ['closing']);
  close('closing');
  await assert.rejects(load, { code: 'ERR_LIGHT_SESSION_CLOSED' });
  assert.deepEqual(liveSessions(), []);
});
