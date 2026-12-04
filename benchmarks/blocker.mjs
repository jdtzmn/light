// Benchmark extension for stalls.py: `/stall <kind> <size>` does synchronous work the way extensions do, then
// shows STALL-DONE-<n> in the footer. Kinds: cpu <ms> (a busy loop), spawn <ms> (spawnSync of sleep),
// fs <MiB> (write, fsync, read back and delete a file synchronously), import <KiB> (import a module of that
// size that has never been loaded, so it is read and compiled cold).
import { spawnSync } from 'node:child_process';
import { closeSync, fsyncSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let done = 0;

const kinds = {
  cpu(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end);
  },
  spawn(ms) {
    spawnSync('/bin/sleep', [String(ms / 1000)]);
  },
  fs(mib) {
    const file = join(tmpdir(), `stall-${process.pid}-${done}.bin`);
    const chunk = Buffer.alloc(1024 * 1024, 7);
    const fd = openSync(file, 'w');
    try {
      for (let i = 0; i < mib; i++) writeSync(fd, chunk);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    readFileSync(file);
    unlinkSync(file);
  },
  async import(kib) {
    // Distinct functions, so the parser and compiler cannot shortcut repeated text.
    const lines = [];
    for (let i = 0, size = 0; size < kib * 1024; i++) {
      const line = `export function f${i}(a, b) { const s = { k${i}: a + ${i}, m: [b, ${i % 97}] }; return s.k${i} * s.m.length - ${i}; }\n`;
      lines.push(line);
      size += line.length;
    }
    const file = join(tmpdir(), `stall-${process.pid}-${Date.now()}-${done}.mjs`);
    writeFileSync(file, lines.join(''));
    await import(pathToFileURL(file).href);
    unlinkSync(file);
  },
};

export default function blocker(pi) {
  pi.registerCommand('stall', {
    description: 'Do synchronous work: /stall cpu|spawn|fs|import <size>',
    handler: async (args, ctx) => {
      const [kind, size] = args.trim().split(/\s+/);
      await kinds[kind](Number(size));
      ctx.ui.setStatus('stall', `STALL-DONE-${++done}`);
    },
  });
}
