import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
const { Terminal } = xterm;
import { spawn } from 'node-pty';
import { setTimeout } from 'node:timers/promises';
import { eventually } from './sandbox.mjs';

export const geometry = { cols: 100, rows: 28 };
const traceLimit = 64 * 1024;

export function terminal(command, args, { cwd, env }) {
  const pty = spawn(command, args, { cwd, env, name: env.TERM, ...geometry });
  const xterm = new Terminal({ ...geometry, allowProposedApi: true, scrollback: 100 });
  let exit,
    raw = '',
    sent = '',
    lostBytes = 0,
    pending = 0;
  const observers = new Set();
  const resumeReports = [];
  const listeners = [
    pty.onExit(value => {
      exit = value;
    }),
    pty.onData(data => {
      const output = raw + data;
      lostBytes += Math.max(0, output.length - traceLimit);
      raw = output.slice(-traceLimit);
      pending++;
      xterm.write(data, () => {
        pending--;
        if (observers.size) for (const observe of observers) observe(screen());
      });
    }),
    xterm.onData(reply => {
      if (!exit) pty.write(reply);
    }),
  ];
  // xterm answers DA/DSR itself; supplement its headless color-query behavior.
  for (const [osc, color] of [
    [10, 'd0d0/d0d0/d0d0'],
    [11, '1212/1212/1212'],
  ]) {
    listeners.push(
      xterm.parser.registerOscHandler(osc, data => {
        if (data !== '?') return false;
        if (!exit) pty.write(`\x1b]${osc};rgb:${color}\x07`);
        return true;
      }),
    );
  }

  listeners.push(
    xterm.parser.registerOscHandler(7577, data => {
      resumeReports.push(data);
      return true;
    }),
  );

  function screen() {
    const { active } = xterm.buffer;
    const rows = Array.from(
      { length: xterm.rows },
      (_, row) => active.getLine(active.viewportY + row)?.translateToString(true) ?? '',
    );
    return { active: active.type, cursor: [active.cursorX, active.cursorY], rows };
  }
  // The viewport cell by cell: text rows plus, per row, runs of `column:fg/bg/flags` styles.
  function cells() {
    const { active } = xterm.buffer;
    const cell = active.getNullCell();
    const styles = Array.from({ length: xterm.rows }, (_, row) => {
      const line = active.getLine(active.viewportY + row);
      const runs = [];
      let last;
      for (let x = 0; line && x < xterm.cols; x++) {
        line.getCell(x, cell);
        const flags = [
          cell.isBold(),
          cell.isDim(),
          cell.isItalic(),
          cell.isUnderline(),
          cell.isInverse(),
          cell.isStrikethrough(),
          cell.isInvisible(),
        ]
          .map(Number)
          .join('');
        const style = `${cell.getFgColorMode()}.${cell.getFgColor()}/${cell.getBgColorMode()}.${cell.getBgColor()}/${flags}`;
        if (style !== last) runs.push(`${x}:${style}`);
        last = style;
      }
      return runs.join(' ');
    });
    return { ...screen(), size: [xterm.cols, xterm.rows], styles };
  }
  const diagnostic = () => JSON.stringify({ ...screen(), exit, rawTail: raw.slice(-1200) });
  return {
    pid: pty.pid,
    screen,
    cells,
    // The Program Resume Protocol reports (OSC 7577) written so far.
    resumeReports: () => [...resumeReports],
    trace: () => ({ ...screen(), exit, raw, sent, droppedOutputCharacters: lostBytes }),
    observe(callback) {
      observers.add(callback);
      return () => observers.delete(callback);
    },
    resize(cols, rows) {
      xterm.resize(cols, rows);
      pty.resize(cols, rows);
    },
    write(data) {
      assert.equal(exit, undefined, 'cannot send input to an exited PTY');
      sent = (sent + data).slice(-traceLimit);
      pty.write(data);
    },
    waitForScreen(description, predicate, options) {
      return eventually(
        description,
        () => {
          const value = screen();
          if (predicate(value)) return value;
          if (exit && pending === 0) throw new Error(`PTY exited before ${description}\n${diagnostic()}`);
        },
        { diagnostic, ...options },
      );
    },
    // The terminal's window closes: its side of the PTY goes, whatever the process is doing.
    close() {
      pty.destroy();
    },
    waitForExit: options =>
      eventually('PTY exit and terminal drain', () => pending === 0 && exit, { diagnostic, ...options }),
    async dispose() {
      if (!exit) {
        try {
          pty.kill('SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        await eventually('PTY cleanup', () => exit);
      }
      // The native read callback may already be scheduled even if onExit fired.
      if (pending) await setTimeout(20);
      for (const listener of listeners) listener.dispose();
      xterm.dispose();
    },
  };
}

export function cellLine({ rows }, text) {
  return rows.find(row => row.trim() === text);
}

// `row` is the trimmed cell row that echoes the input; extension input dialogs prefix it with "> ".
export async function typeAndSubmit(tty, prompt, row = prompt) {
  tty.write(prompt);
  await tty.waitForScreen(`editor contains ${row}`, screen => cellLine(screen, row) !== undefined);
  tty.write('\r');
}

export async function answerScreen(tty, answer, profile) {
  const screen = await tty.waitForScreen(
    `assistant rendered ${answer}`,
    value => cellLine(value, answer) !== undefined,
  );
  assert.equal(screen.active, profile === 'fullscreen' ? 'alternate' : 'normal');
  return { text: cellLine(screen, answer).trim(), active: screen.active };
}
