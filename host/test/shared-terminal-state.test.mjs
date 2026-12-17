// What pi-tui learns about a terminal is per session in a shared host (host/terminal-state.mjs): two sessions whose
// terminals answer differently each decode keys, pick an image protocol and size images for their own terminal, and
// style text at their own color level.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { has, typeAndSubmit } from './helpers.mjs';
import { sharedHost, sharedNodeArgs, startSharedHost } from './shared-helpers.mjs';

const fixture = name => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const extension = ['--extension', fixture('terminal-state/extension.mjs')];

// A terminal's replies to pi-tui's queries: the kitty keyboard flags (none: no reply, as on a terminal without the
// protocol) and the cell size in pixels.
const terminal =
  ({ kitty, cell }) =>
  output => {
    let reply = '';
    if (kitty && output.includes('\x1b[?u')) reply += '\x1b[?1u';
    if (output.includes('\x1b[16t')) reply += `\x1b[6;${cell.heightPx};${cell.widthPx}t`;
    return reply;
  };

async function state({ tty, control }) {
  const file = join(control, 'terminal.json');
  rmSync(file, { force: true });
  await typeAndSubmit(tty, '/terminal-state');
  return eventually('terminal state', () => existsSync(file) && JSON.parse(readFileSync(file, 'utf8')));
}

// The session's state once its terminal's replies are in: the replies race the session's start.
async function settles(session, expected) {
  let last;
  const negotiated = async () => {
    last = await state(session);
    return isDeepStrictEqual(last, expected);
  };
  await eventually('terminal negotiated', negotiated, { ms: 15000 }).catch(() => {});
  assert.deepEqual(last, expected);
}

test("shared: each session keeps its own terminal's keyboard protocol, image protocol, cell size and colors", {
  timeout: 90000,
}, async t => {
  // Regular mode: a fullscreen iTerm2 session turns its images off in the alternate screen.
  const sandbox = createSandbox({ profile: 'regular' });
  t.after(() => sandbox.dispose());
  const host = await startSharedHost();
  t.after(() => host.dispose());
  t.after(() => assert.equal(host.strayStderr(), ''));
  const start = async (label, env, replies) => {
    const slot = sandbox.session(label);
    const tty = await host.spawn(
      label,
      { ...slot, args: [...slot.args, ...extension], env: { ...slot.env, ...env } },
      { answer: terminal(replies) },
    );
    t.after(() => tty.dispose());
    await tty.waitForScreen(`${label} ready`, screen => has(screen, 'FIXTURE-READY'), { ms: 20000 });
    return { tty, control: slot.control };
  };
  // kitty: the kitty keyboard protocol and graphics, truecolor, 10x20 cells.
  const a = await start('a', { TERM_PROGRAM: 'kitty' }, { kitty: true, cell: { widthPx: 10, heightPx: 20 } });
  // An iTerm2-protocol terminal without the kitty keyboard protocol or truecolor, with 8x16 cells, and colors off.
  const b = await start(
    'b',
    { COLORTERM: '', PI_IMAGE_PROTOCOL: 'iterm2', FORCE_COLOR: '0' },
    { kitty: false, cell: { widthPx: 8, heightPx: 16 } },
  );

  const kitty = {
    kitty: true,
    escapeEnter: 'shift+enter',
    images: 'kitty',
    colorMode: 'truecolor',
    cell: { widthPx: 10, heightPx: 20 },
    bold: '\x1b[1mx\x1b[22m',
  };
  const iterm = {
    kitty: false,
    escapeEnter: 'alt+enter',
    images: 'iterm2',
    colorMode: '256color',
    cell: { widthPx: 8, heightPx: 16 },
    bold: 'x',
  };
  await settles(a, kitty);
  await settles(b, iterm);
  assert.deepEqual(await state(a), kitty);
});

test('the shared host refuses to start on a pi-tui whose terminal state changed', () => {
  const result = spawnSync(
    process.execPath,
    [...sharedNodeArgs, '--import', fixture('terminal-state/alter-keys.mjs'), sharedHost],
    { encoding: 'utf8', timeout: 60000 },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /keys\.js: _kittyProtocolActive does not match the text Light patches; Pi changed and host\/terminal-state\.mjs needs updating/,
  );
});
