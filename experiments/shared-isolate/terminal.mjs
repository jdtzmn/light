// A pi-tui Terminal backed by @xterm/headless: one per session, never touching process stdio.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

export const hostRequire = createRequire(new URL('../../host/package.json', import.meta.url));
const { Terminal } = hostRequire('@xterm/headless');
const { StdinBuffer } = await import(pathToFileURL(hostRequire.resolve('@earendil-works/pi-tui')).href);

export class FakeTerminal {
  title = '';
  bytes = 0;
  programStatus;

  constructor({ columns = 100, rows = 30 } = {}) {
    this.xterm = new Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 20000 });
  }

  start(onInput, onResize) {
    this.onInput = onInput;
    this.onResize = onResize;
    this.buffer = new StdinBuffer({ escapeTimeout: 10 });
    this.buffer.on('data', sequence => this.onInput?.(sequence));
    this.buffer.on('paste', content => this.onInput?.(`\x1b[200~${content}\x1b[201~`));
  }

  stop() {
    this.buffer?.destroy?.();
    this.buffer = this.onInput = this.onResize = undefined;
  }

  async drainInput() {}
  write(data) { this.bytes += data.length; this.xterm.write(data); }
  get columns() { return this.xterm.cols; }
  get rows() { return this.xterm.rows; }
  get kittyProtocolActive() { return false; }
  get modifyOtherKeysActive() { return false; }
  moveBy(lines) { if (lines) this.write(lines > 0 ? `\x1b[${lines}B` : `\x1b[${-lines}A`); }
  hideCursor() { this.write('\x1b[?25l'); }
  showCursor() { this.write('\x1b[?25h'); }
  clearLine() { this.write('\x1b[K'); }
  clearFromCursor() { this.write('\x1b[J'); }
  clearScreen() { this.write('\x1b[2J\x1b[H'); }
  setTitle(title) { this.title = title; }
  setProgress() {}
  setProgramStatus(status) { this.programStatus = status; }

  // Keystrokes from this session's client.
  input(data) { this.buffer?.process(data); }

  async screen() {
    await new Promise(resolve => this.xterm.write('', resolve));
    const { active } = this.xterm.buffer;
    return Array.from({ length: this.xterm.rows }, (_, row) => active.getLine(active.viewportY + row)?.translateToString(true) ?? '').join('\n');
  }

  // Everything drawn, scrollback included: cross-talk checks look for foreign markers anywhere.
  async history() {
    await new Promise(resolve => this.xterm.write('', resolve));
    const { active } = this.xterm.buffer;
    const lines = [];
    for (let i = 0; i < active.length; i++) lines.push(active.getLine(i)?.translateToString(true) ?? '');
    return lines.join('\n');
  }

  dispose() { this.stop(); this.xterm.dispose(); }
}
