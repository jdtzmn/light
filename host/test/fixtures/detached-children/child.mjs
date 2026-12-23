// Child for detached-children.test.mjs: the load hook must be installed before Pi's shell.js is imported, so
// the checks run in a fresh process. Drives Pi's own bash backend in two stores and prints one JSON object.
import { AsyncLocalStorage } from 'node:async_hooks';
import { installDetachedChildren } from '../../../detached-children.mjs';
import { PATCHES, patchFileUrl } from '../../../patcher/index.mjs';

const shellUrl = patchFileUrl(PATCHES.trackedDetachedChildPids);

const als = new AsyncLocalStorage();
const set = installDetachedChildren(() => als.getStore());
const { killTrackedDetachedChildren, trackDetachedChildPid } = await import(shellUrl);
const { createLocalBashOperations } = await import(new URL('../core/tools/bash.js', shellUrl).href);

const bash = createLocalBashOperations();
const [a, b, c] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
const pids = store => als.run(store, () => [...set]);
const alive = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const run = (store, command) => als.run(store, () => bash.exec(command, process.cwd(), { onData() {} }));
const settled = promise => promise.then(({ exitCode }) => exitCode);
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
// exec checks the cwd before it spawns, so a command is tracked a little after it is started.
const tracked = async (count, store) => {
  while ((store ? pids(store) : [...set]).length < count) await tick(10);
};

const out = {};
// A finished command is untracked from its own exit path, in its own session.
await run(a, 'exit 0');
out.afterExit = { a: pids(a), all: [...set] };

// A session's kill reaches only its own commands.
const [runA, runB] = [settled(run(a, 'sleep 30')), settled(run(b, 'sleep 30'))];
await Promise.all([tracked(1, a), tracked(1, b)]);
const [[pidA], [pidB]] = [pids(a), pids(b)];
out.running = { a: pids(a).length, b: pids(b).length, all: [...set].length };
als.run(a, killTrackedDetachedChildren);
out.aKilled = await runA;
await tick(200);
out.afterA = { a: pids(a), b: pids(b).length, bAlive: alive(pidB), aAlive: alive(pidA) };

// Host code (no store) kills every session's commands, and its own.
const runHost = settled(bash.exec('sleep 30', process.cwd(), { onData() {} }));
await tracked(2);
out.hostSees = [...set].length;
killTrackedDetachedChildren();
out.hostKilled = await Promise.all([runB, runHost]);
out.afterHost = [...set];

// A closed session's set is gone.
als.run(c, () => trackDetachedChildPid(999999));
set.close(c);
out.afterClose = { c: pids(c), all: [...set] };

process.stdout.write(JSON.stringify(out));
