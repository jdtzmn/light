import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HostController, LEAVE_ALT_SCREEN, SHOW_CURSOR } from '../controller.mjs';

// What Pi 1.7.0's fullscreen stop() writes: terminal.showCursor(), then afterTerminalStop's synchronized restore.
const BEGIN = '\x1b[?2026h';
const END = '\x1b[?2026l';
const stopWrites = [
  SHOW_CURSOR,
  `${BEGIN}${LEAVE_ALT_SCREEN}${SHOW_CURSOR}${END}`,
  '\x1b[?1006l\x1b[?7h',
  '\x1b[>4;0m',
];

// A controller whose Pi terminal is a recorder: stopKeepingScreen() only needs ui.mode, ui.terminal.write and ui.stop.
function napping(mode, writes = stopWrites) {
  const out = [];
  const host = new HostController();
  const warnings = [];
  host.warn = text => warnings.push(text);
  const terminal = { write: data => out.push(data) };
  host.mode = {
    ui: {
      mode,
      terminal,
      stop(options) {
        assert.deepEqual(options, { preserveScreen: true });
        for (const data of writes) this.terminal.write(data);
      },
    },
  };
  return { host, out, warnings, terminal };
}

test('Pi still writes the two sequences nap holds back when it stops', () => {
  const chunks = fileURLToPath(
    new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/chunks/', import.meta.url),
  );
  // Chunk names change with the Pi version, so look through all of them.
  const source = readdirSync(chunks)
    .map(name => readFileSync(`${chunks}${name}`, 'utf8'))
    .find(text => text.includes('afterTerminalStop(options){'));
  assert.ok(source, 'Pi has no afterTerminalStop');
  // Pi's own constant, and the fullscreen stop that writes both after leaving the renderer.
  assert.ok(source.includes('EXIT_ALT_SCREEN="\\x1B[?1049l"'));
  assert.ok(
    source.includes(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Pi's source text
      'this.terminal.write(`${BEGIN_SYNCHRONIZED_OUTPUT}${EXIT_ALT_SCREEN}\\x1B[?25h${END_SYNCHRONIZED_OUTPUT}`)',
    ),
  );
  assert.equal(LEAVE_ALT_SCREEN, '\x1b[?1049l');
  assert.equal(SHOW_CURSOR, '\x1b[?25h');
});

test('stopKeepingScreen drops exactly the alternate-screen exit and cursor show, and only while stopping', () => {
  const { host, out, warnings, terminal } = napping('fullscreen');
  const write = terminal.write;
  host.stopKeepingScreen();
  assert.deepEqual(out, ['', `${BEGIN}${END}`, '\x1b[?1006l\x1b[?7h', '\x1b[>4;0m']);
  assert.equal(host.holdingScreen, true);
  assert.deepEqual(warnings, []);
  assert.equal(terminal.write, write, 'the real write is back once stop() returns');
  terminal.write(`${LEAVE_ALT_SCREEN}${SHOW_CURSOR}`);
  assert.equal(out.at(-1), `${LEAVE_ALT_SCREEN}${SHOW_CURSOR}`, 'writes after the stop pass through');
});

test('stopKeepingScreen restores the terminal when stop() throws', () => {
  const { host, terminal } = napping('fullscreen');
  const write = terminal.write;
  host.mode.ui.stop = () => {
    throw new Error('stop failed');
  };
  assert.throws(() => host.stopKeepingScreen(), /stop failed/);
  assert.equal(terminal.write, write);
});

test('a fullscreen stop that never leaves the alternate screen is logged; regular mode has nothing to hold', () => {
  const quiet = napping('fullscreen', ['\x1b[?7h']);
  quiet.host.stopKeepingScreen();
  assert.equal(quiet.host.holdingScreen, false);
  assert.equal(quiet.warnings.length, 1);
  assert.match(quiet.warnings[0], /did not leave the alternate screen/);

  const regular = napping('regular', ['\x1b[?7h']);
  regular.host.stopKeepingScreen();
  assert.deepEqual(regular.warnings, []);
});
