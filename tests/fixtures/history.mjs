import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { api, model, provider } from './provider.mjs';

const timestamp = '2025-01-01T00:00:00.000Z';
const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function syntheticId(seed, label) {
  const hex = createHash('sha256').update(`${seed}:${label}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// Whole, connected Pi v3 entries. The requested size is a floor; padding is synthetic text only.
export function writeSyntheticHistory(path, { cwd, id, bytes }) {
  const lines = [JSON.stringify({ type: 'session', version: 3, id, timestamp, cwd })];
  let size = Buffer.byteLength(lines[0]) + 1;
  let parentId = null;
  function append(role, text) {
    const entry = {
      type: 'message',
      id: lines.length.toString(16).padStart(8, '0'),
      parentId,
      timestamp,
      message: {
        role,
        content: [{ type: 'text', text }],
        timestamp: Date.parse(timestamp),
        ...(role === 'assistant' ? { api, provider, model, usage, stopReason: 'stop' } : {}),
      },
    };
    parentId = entry.id;
    const json = JSON.stringify(entry);
    lines.push(json);
    size += Buffer.byteLength(json) + 1;
  }
  while (size < bytes || lines.length === 1) {
    append('user', `Synthetic history ${lines.length}`);
    append(
      'assistant',
      `Synthetic answer ${'sample text. '.repeat(Math.ceil(Math.min(4096, Math.max(0, bytes - size)) / 13))}`,
    );
  }
  writeFileSync(path, lines.join('\n') + '\n', { flag: 'wx', mode: 0o600 });
  return size;
}
