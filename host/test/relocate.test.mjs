import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { startSharedHost } from './shared-helpers.mjs';
import { clip, HostController } from '../controller.mjs';

const replaceEditor = fileURLToPath(new URL('./fixtures/replace-editor.mjs', import.meta.url));

// The `relocate` control op (HostController.relocation in host/controller.mjs): lightd asks whether a session is
// between turns and, if so, how to resume it (src/relocate.rs, Probe).
test('relocate: a session is idle with nothing running or typed, and says how to resume; else it says why not', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', slot);
  t.after(() => tty.dispose());
  await eventually('awake', async () => (await tty.request('status')).renderer === 'awake' || undefined, { ms: 20000 });

  const idle = await eventually('idle', async () => (await tty.request('relocate')).idle || undefined, { ms: 20000 });
  assert.equal(idle, true);
  const reply = await tty.request('relocate');
  assert.equal(reply.ok, true);
  assert.equal(reply.resume.args.at(-2), '--session');
  assert.equal(reply.resume.args.at(-1), reply.resume.session);

  // An unsent draft would be lost by ending the session.
  tty.write('draft');
  await tty.waitForScreen('draft typed', screen => has(screen, 'draft'));
  assert.deepEqual(
    await eventually('draft', async () => {
      const r = await tty.request('relocate');
      return r.idle === false && r;
    }).then(({ idle, busy }) => ({ idle, busy })),
    { idle: false, busy: 'a draft is unsent' },
  );
  tty.write('\x15');

  // A turn that has not answered yet is not an idle point.
  await typeAndSubmit(tty, 'fixture park held');
  const running = await eventually('running', async () => {
    const r = await tty.request('relocate');
    return r.idle === false && r;
  });
  assert.match(running.busy, /working|turn is running|queued/);
  assert.equal(running.resume, undefined);
});

// With `commit` and the bytes lightd has sent, the same dispatch that finds the session idle also quits it, and only if
// everything lightd sent has been read: the check and the quit cannot be split by a keystroke.
test('relocate: commit quits an idle session only when the input lightd sent has arrived', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', slot);
  t.after(() => tty.dispose());
  const idle = await eventually(
    'idle',
    async () => {
      const reply = await tty.request('relocate');
      return reply.idle ? reply : undefined;
    },
    { ms: 20000 },
  );

  const ask = sent => host.call({ op: 'relocate', session: 'a', commit: true, sent });
  const short = await ask(idle.input + 5);
  assert.equal(short.idle, false);
  assert.equal(short.busy, 'input is on its way');
  assert.equal((await tty.request('status')).renderer, 'awake', 'a refused commit leaves the session running');

  const done = await ask(idle.input);
  assert.equal(done.committed, true);
  assert.equal(done.resume.session, idle.resume.session);
  const again = await ask(idle.input);
  // A commit lightd repeats (it heard nothing) gets the same answer: the session has quit, and it is not refused.
  assert.equal(again.committed, true);
  assert.equal(again.resume.session, idle.resume.session);
});

// Half a bracketed paste is in pi-tui's input buffer, not yet in the editor: neither a draft nor a turn, but ending the
// session would drop it.
test('relocate: a paste that has begun and not ended is not an idle point', { timeout: 90000 }, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', slot);
  t.after(() => tty.dispose());
  await eventually('idle', async () => (await tty.request('relocate')).idle || undefined, { ms: 20000 });

  tty.write('\x1b[200~half a paste');
  const half = await eventually('half read', async () => {
    const r = await tty.request('relocate');
    return r.idle === false && r;
  });
  assert.equal(half.busy, 'input is half read');
  tty.write(' and the rest\x1b[201~');
  await tty.waitForScreen('paste landed', screen => has(screen, 'and the rest'));
  assert.equal((await tty.request('relocate')).busy, 'a draft is unsent');
});

// Ctrl-G stops Pi's terminal and hands it to $EDITOR, with the prompt empty behind it: not an idle point, or the
// editor would be killed with what is typed in it.
test('relocate: a session whose terminal is with an external editor is not an idle point', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  slot.env = { ...slot.env, VISUAL: 'sleep 60', EDITOR: 'sleep 60' };
  const tty = await host.spawn('a', slot);
  t.after(() => tty.dispose());
  await eventually('idle', async () => (await tty.request('relocate')).idle || undefined, { ms: 20000 });

  tty.write('\x07');
  const edit = await eventually('editor open', async () => {
    const r = await tty.request('relocate');
    return r.idle === false && r;
  });
  assert.equal(edit.busy, 'the terminal is in use by another program');
});

// pi-zentui and pi-image-view put an editor of their own in Pi's place: the session is still at an idle point with
// nothing typed in it, and what is typed there is a draft as it is in Pi's editor.
test('relocate: a session whose editor an extension replaced is idle with nothing typed in that editor', {
  timeout: 90000,
}, async t => {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  const slot = sandbox.session('a');
  const tty = await host.spawn('a', { ...slot, args: [...slot.args, '--extension', replaceEditor] });
  t.after(() => tty.dispose());
  await tty.waitForScreen('editor replaced', screen => has(screen, 'EDITOR-REPLACED'), { ms: 20000 });
  const idle = await eventually('idle', async () => (await tty.request('relocate')).idle || undefined, { ms: 20000 });
  assert.equal(idle, true);

  tty.write('draft');
  await tty.waitForScreen('draft typed', screen => has(screen, 'draft'));
  assert.equal((await tty.request('relocate')).busy, 'a draft is unsent');
  tty.write('\x15');
  assert.equal(await eventually('idle again', async () => (await tty.request('relocate')).idle || undefined), true);
});

test('relocate: an editor whose text cannot be read is never taken for an empty one', () => {
  const draft = editor => HostController.prototype.draft(editor);
  assert.equal(draft({ getText: () => '' }), '');
  assert.equal(draft({ getText: () => 'typed' }), 'typed');
  assert.equal(
    draft({
      getText() {
        throw new Error('broken');
      },
    }),
    undefined,
  );
  assert.equal(draft({ getText: () => 7 }), undefined);
  assert.equal(draft({}), undefined);
});

test('relocate: a long reason is cut by code point, so the reply is valid JSON', () => {
  const reason = '😀'.repeat(400);
  const cut = clip(reason, 300);
  assert.equal(Array.from(cut).length, 301);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(cut)));
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(cut));
  assert.equal(clip('short', 300), 'short');
});

test('relocate: a committed reply that would pass 4096 bytes leaves the resume out', () => {
  const small = { session: '/s.jsonl', args: ['--session', '/s.jsonl'] };
  assert.deepEqual(HostController.prototype.smallReply(small), { resume: small });
  const big = { session: '/s.jsonl', args: ['x'.repeat(3600)] };
  assert.deepEqual(HostController.prototype.smallReply(big), {});
});
