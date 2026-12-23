import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { screenLines } from '../controller.mjs';

// lightd hibernates an idle session (src/broker/hibernation.rs) through a relocation whose request names a file
// (`hibernate`): the host saves the unsent draft and the frame there before it quits, and the host that reopens the
// session puts the draft back in the editor (LIGHT_DRAFT_FILE).
test('hibernate: an unsent draft, a long paste with it, is saved and comes back in the next host', {
  timeout: 120000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', slot);
  t.after(() => tty.dispose());
  const idle = await eventually('idle', async () => (await tty.request('relocate')).idle || undefined, { ms: 20000 });
  assert.equal(idle, true);

  // pi-tui shows a long paste as a marker; the draft is the text itself.
  const pasted = Array.from({ length: 30 }, (_, i) => `pasted line ${i}`).join('\n');
  tty.write(`half a thought \x1b[200~${pasted}\x1b[201~`);
  await tty.waitForScreen('draft typed', screen => has(screen, 'half a thought'));
  assert.equal((await tty.request('relocate')).busy, 'a draft is unsent', 'only a hibernation takes the draft along');

  const file = join(slot.control, 'a.hibernate');
  const ask = async sent => host.call({ op: 'relocate', session: 'a', commit: true, sent, hibernate: file });
  // A probe without `hibernate` is busy with the draft and says no input count; a commit with the wrong count says it.
  let sent;
  let last;
  const done = await eventually('committed', async () => {
    last = await ask(sent);
    sent = last.input ?? sent;
    return last.committed ? last : undefined;
  }).catch(error => {
    throw new Error(`${error.message}: ${JSON.stringify(last)}`);
  });
  assert.equal(done.committed, true);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.draft, `half a thought ${pasted}`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(
    saved.frame.some(line => line.includes('half a thought')),
    'the frame is what was on screen',
  );
  assert.ok(
    saved.frame.every(line => !line.includes('\x1b_pi:c')),
    'without the cursor marker',
  );

  // The next host: the draft is in the editor, and typing goes on after it.
  const next = sandbox.session('b');
  next.env = { ...next.env, LIGHT_DRAFT_FILE: file };
  const again = await host.spawn('b', next);
  t.after(() => again.dispose());
  await eventually('awake', async () => (await again.request('status')).renderer === 'awake' || undefined, {
    ms: 20000,
  });
  await again.waitForScreen('draft back', screen => has(screen, 'pasted line 29'));
  await eventually('file gone', () => !existsSync(file) || undefined);
  again.write(' and more');
  await again.waitForScreen('typed after', screen => has(screen, 'and more'));
});

test('hibernate: a draft file that cannot be read is reported, and the session starts without it', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const file = join(slot.control, 'broken.draft');
  writeFileSync(file, 'not json');
  slot.env = { ...slot.env, LIGHT_DRAFT_FILE: file };
  const tty = await host.spawn('a', slot);
  t.after(() => tty.dispose());
  await eventually('awake', async () => (await tty.request('status')).renderer === 'awake' || undefined, { ms: 20000 });
  // Kept: it may be all that is left of the draft.
  await eventually('relocate answers', async () => (await tty.request('relocate')).idle || undefined, { ms: 20000 });
  assert.ok(existsSync(file));
});

// lightd reopens a session under its own id, here on the shard it left (a resume, or a restart): the new placement's
// timers run, so the notice it was reopened with draws without a key.
test('hibernate: a session reopened under its id on the same shard draws its notice', { timeout: 90000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const first = await host.spawn('a', slot);
  t.after(() => first.dispose());
  await eventually('awake', async () => (await first.request('status')).renderer === 'awake' || undefined, {
    ms: 20000,
  });
  assert.deepEqual(await host.call({ op: 'kill', session: 'a' }), { ok: true });
  await first.waitForExit({ ms: 5000 });

  slot.env = { ...slot.env, LIGHT_HOST_NOTICE: 'Resumed after 8 h hibernated' };
  const again = await host.spawn('a', slot);
  t.after(() => again.dispose());
  await again.waitForScreen('notice', screen => has(screen, 'Resumed after 8 h hibernated'), { ms: 20000 });
});

test('screenLines: the rows on screen, without images or the cursor marker', () => {
  const main = {
    previousLines: ['scrolled away', 'top', 'with \x1b_pi:c\x07cursor', '\x1b_Gf=100;image\x1b\\', 'bottom'],
    previousViewportTop: 1,
    previousHeight: 4,
  };
  assert.deepEqual(screenLines(main), ['top', 'with cursor', '', 'bottom']);
  const alt = { getScreenLines: () => ['a', '\x1b]1337;File=inline=1:AAAA\x07', 'b'] };
  assert.deepEqual(screenLines(alt), ['a', '', 'b']);
  assert.deepEqual(screenLines(undefined), []);
});
