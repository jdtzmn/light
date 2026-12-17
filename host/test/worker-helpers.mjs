import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import xterm from '@xterm/headless';
import { eventually } from '../../tests/harness/sandbox.mjs';

export const workerHost = fileURLToPath(new URL('../worker-host.mjs', import.meta.url));

// Registers cleanups that run newest first, each even if an earlier one throws. Plain t.after hooks run oldest
// first and stop at the first throw, so a sandbox removed before its worker host died would leak the host.
export function cleanup(t) {
  const steps = [];
  t.after(async () => {
    const errors = [];
    for (const step of steps.reverse()) {
      try {
        await step();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 1) throw new AggregateError(errors, 'cleanup failed');
    if (errors.length) throw errors[0];
  });
  return step => steps.push(step);
}

// One NDJSON request per connection, as the broker would send it; resolves with the last reply line.
export function call(path, request) {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', chunk => {
      reply += chunk;
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(reply.trimEnd().split('\n').at(-1)));
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', reject);
  });
}

export async function startWorkerHost({ nodeArgs = [], env = {} } = {}) {
  const dir = mkdtempSync('/tmp/light-worker-host-');
  const socket = join(dir, 'host.sock');
  const child = spawn(process.execPath, [...nodeArgs, workerHost], {
    env: { ...process.env, ...env, LIGHT_HOST_CONTROL: socket },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', data => {
    stderr += data;
  });
  await eventually(
    'worker host socket',
    async () => {
      if (child.exitCode !== null) throw new Error(`worker host exited: ${stderr}`);
      try {
        return (await call(socket, { op: 'list' })).ok;
      } catch {
        return false;
      }
    },
    { ms: 10000 },
  );
  return {
    pid: child.pid,
    socket,
    stderr: () => stderr,
    call: request => call(socket, request),
    async spawn(id, slot, { columns = 100, rows = 28 } = {}) {
      const reply = await call(socket, {
        op: 'spawn',
        session: id,
        args: slot.args,
        cwd: slot.cwd,
        env: slot.env,
        columns,
        rows,
      });
      if (!reply.ok) throw new Error(reply.reason);
      return session(socket, id, { columns, rows });
    },
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await eventually('worker host exit', () => child.exitCode !== null || child.signalCode !== null);
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// A client terminal on one session: the same surface host/test/helpers.mjs gives a PTY. answer(output), if given,
// stands in for the terminal's own replies to queries xterm does not answer: what it returns is sent first.
export async function session(path, id, { columns = 100, rows = 28, answer } = {}) {
  const term = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true, scrollback: 100 });
  let socket,
    exit,
    pending = 0,
    bytes = 0,
    closed = false;
  const show = data => {
    pending++;
    term.write(data, () => {
      pending--;
    });
  };
  const attach = () =>
    new Promise((resolve, reject) => {
      const next = connect(path);
      let head = Buffer.alloc(0);
      const onData = chunk => {
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf(10);
        if (end === -1) return;
        next.off('data', onData);
        const reply = JSON.parse(head.subarray(0, end).toString('utf8'));
        if (!reply.ok) return reject(new Error(reply.reason));
        const deliver = data => {
          bytes += data.length;
          const reply = answer?.(data.toString('latin1'));
          if (reply) next.write(reply);
          show(data);
        };
        next.on('data', deliver);
        const rest = head.subarray(end + 1);
        if (rest.length) deliver(rest);
        resolve(next);
      };
      next.on('connect', () => next.write(`${JSON.stringify({ op: 'attach', session: id })}\n`));
      next.on('data', onData);
      next.on('error', reject);
    });
  socket = await attach();
  term.onData(reply => {
    if (!closed) socket.write(reply);
  });
  call(path, { op: 'wait', session: id }).then(
    reply => {
      exit = reply;
    },
    () => {},
  );
  const screen = () => {
    const { active } = term.buffer;
    const lines = Array.from(
      { length: term.rows },
      (_, row) => active.getLine(active.viewportY + row)?.translateToString(true) ?? '',
    );
    return { active: active.type, rows: lines };
  };
  const diagnostic = () => JSON.stringify({ ...screen(), exit });
  return {
    id,
    screen,
    output: () => bytes,
    write: data => socket.write(data),
    request: op => call(path, { op, session: id }),
    clearLocal: () => show('\x1b[2J'),
    async resize(cols, rowCount) {
      term.resize(cols, rowCount);
      await call(path, { op: 'resize', session: id, columns: cols, rows: rowCount });
    },
    waitForScreen: (description, predicate, options) =>
      eventually(
        description,
        () => {
          const value = screen();
          if (pending === 0 && predicate(value)) return value;
          if (exit && pending === 0) throw new Error(`session exited before ${description}\n${diagnostic()}`);
        },
        { diagnostic, ...options },
      ),
    waitForExit: options => eventually('session exit', () => pending === 0 && exit, { diagnostic, ...options }),
    async dispose() {
      closed = true;
      socket.destroy();
      term.dispose();
    },
  };
}
