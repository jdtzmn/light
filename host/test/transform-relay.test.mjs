// The transform relay (transform-relay.mjs) driven directly, as transpile-cache.mjs drives it: a timeout fails only the
// request whose child timed out, and closing the port leaves no child behind and starts none (#49).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'light-relay-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const line = i =>
  `export function f${i}(value: number, label: string = 'x${i}'): { s: string } { return { s: label + value }; }\n`;
function writeModule(name, mib) {
  const file = path.join(dir, name);
  const lines = [];
  for (let i = 0, size = 0; size < mib * 2 ** 20; i++) {
    lines.push(line(i));
    size += lines.at(-1).length;
  }
  fs.writeFileSync(file, lines.join(''));
  return file;
}
const big = writeModule('big.ts', 7);
const smalls = [0, 1, 2].map(i => writeModule(`small-${i}.ts`, 0.01));

function startRelay({ workers, timeout }) {
  const cache = fs.mkdtempSync(path.join(dir, 'cache-'));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('../isolate/transform-relay.mjs', import.meta.url), {
    execArgv: [],
    env: { ...process.env, LIGHT_VM_CACHE: cache },
    workerData: { port: port2, env: { ...process.env, LIGHT_VM_CACHE: cache }, timeout, workers },
    transferList: [port2],
  });
  const replies = new Map();
  const waiting = new Map();
  port1.on('message', reply => {
    replies.set(reply.id, reply);
    waiting.get(reply.id)?.(reply);
  });
  let lastId = 0;
  return {
    cache,
    port: port1,
    exited: new Promise(resolve => worker.on('exit', resolve)),
    request: (file, extra = {}) => {
      const id = ++lastId;
      port1.postMessage({ id, request: { file, async: true, size: fs.statSync(file).size, ...extra } });
      return new Promise(resolve => (replies.has(id) ? resolve(replies.get(id)) : waiting.set(id, resolve)));
    },
  };
}

// ps, not pgrep: macOS pgrep skips defunct children, and a child nobody reaped must count as still there.
const children = () =>
  execFileSync('ps', ['-A', '-o', 'ppid=,comm='], { encoding: 'utf8' })
    .split('\n')
    .map(row => row.trim().split(/\s+/))
    .filter(([ppid, comm]) => ppid === String(process.pid) && comm !== 'ps').length;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a transform that times out fails its request only, and the requests in flight beside it complete (#49)', async () => {
  // The 7 MB module takes longer than this; the small ones, run beside it, a fraction of it.
  const relay = startRelay({ workers: 3, timeout: 5000 });
  const [bigReply, ...smallReplies] = await Promise.all([
    relay.request(big),
    ...smalls.map(file => relay.request(file)),
  ]);
  assert.deepEqual([bigReply.failed, bigReply.fatal], ['no reply in 5 s', true]);
  for (const reply of smallReplies) assert.ok(fs.existsSync(reply.cached), JSON.stringify(reply));
  // The pool carries on with a fresh child.
  const after = await relay.request(smalls[0], { priority: 'prefetch' });
  assert.ok(after.cached, JSON.stringify(after));
  relay.port.close();
  await relay.exited;
});

test('closing the port kills the children and starts none for the requests it drops (#49)', async () => {
  const relay = startRelay({ workers: 1, timeout: 120_000 });
  relay.request(big);
  relay.request(smalls[0]); // queued behind the big one: the only child is busy
  while (!children()) await sleep(20);
  relay.port.close();
  assert.equal(await relay.exited, 0);
  assert.equal(children(), 0, 'no child outlives the relay');
  await sleep(200);
  assert.equal(children(), 0, 'and none is started afterwards');
  assert.deepEqual(
    fs.readdirSync(relay.cache).filter(name => name.endsWith('.js')),
    [],
    'the dropped requests were never transformed',
  );
});
