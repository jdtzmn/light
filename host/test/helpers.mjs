import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import xterm from '@xterm/headless';
import { spawn } from 'node-pty';
import { eventually } from '../../tests/harness/sandbox.mjs';

// node-pty 1.1.0 publishes its macOS spawn-helper without the executable bit.
const helper = join(
  dirname(createRequire(import.meta.url).resolve('node-pty/package.json')),
  `prebuilds/darwin-${process.arch}/spawn-helper`,
);
if (process.platform === 'darwin' && !(statSync(helper).mode & 0o100)) chmodSync(helper, 0o755);

export const host = fileURLToPath(new URL('../light-host.mjs', import.meta.url));

export function launch(slot, { control = true, nodeArgs = [] } = {}) {
  const socket = control ? join(slot.control, 'host.sock') : undefined;
  const env = { ...slot.env, ...(socket ? { LIGHT_HOST_CONTROL: socket } : {}) };
  const tty = terminal(process.execPath, [...nodeArgs, host, ...slot.args], { cwd: slot.cwd, env });
  return { tty, socket, request: op => request(socket, op) };
}

export function request(path, op) {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify({ op })}\n`));
    socket.on('data', chunk => {
      reply += chunk;
    });
    socket.on('end', () => {
      try {
        resolve(JSON.parse(reply));
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', reject);
  });
}

export async function connected(live) {
  return eventually(
    'control socket',
    async () => {
      try {
        const status = await live.request('status');
        return status.renderer === 'awake' && status;
      } catch {
        return undefined;
      }
    },
    { ms: 10000 },
  );
}

export function memory(pid) {
  const rss = Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' }).trim()) * 1024;
  const footprint = execFileSync('footprint', ['-p', String(pid)], { encoding: 'utf8' });
  const match = /phys_footprint:\s*([\d.]+)\s*([KMG]?B)/.exec(footprint);
  const scale = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3 }[match[2]];
  return { rss, footprint: Math.round(Number(match[1]) * scale) };
}

// The shared harness terminal cannot import @xterm/headless 5.5.0 under Node 24, so the host keeps its own.
export function terminal(command, args, { cwd, env }) {
  const pty = spawn(command, args, { cwd, env, name: env.TERM, cols: 100, rows: 28 });
  const term = new xterm.Terminal({ cols: 100, rows: 28, allowProposedApi: true, scrollback: 100 });
  // Program status reports (OSC 7501), in order, without the support queries.
  const statuses = [];
  term.parser.registerOscHandler(7501, body => {
    if (body !== '?') statuses.push(body);
    return true;
  });
  let exit,
    pending = 0,
    bytes = 0;
  pty.onExit(value => {
    exit = value;
  });
  const show = data => {
    pending++;
    term.write(data, () => {
      pending--;
    });
  };
  pty.onData(data => {
    bytes += data.length;
    show(data);
  });
  term.onData(reply => {
    if (!exit) pty.write(reply);
  });
  const screen = () => {
    const { active } = term.buffer;
    const rows = Array.from(
      { length: term.rows },
      (_, row) => active.getLine(active.viewportY + row)?.translateToString(true) ?? '',
    );
    return { active: active.type, rows };
  };
  const diagnostic = () => JSON.stringify({ ...screen(), exit });
  return {
    pid: pty.pid,
    screen,
    output: () => bytes,
    statuses: () => [...statuses],
    write: data => pty.write(data),
    // Full reset (RIS): blank screen, normal buffer and default modes, as a fresh client's terminal.
    clearLocal: () => show('\x1bc'),
    resize: (cols, rows) => {
      pty.resize(cols, rows);
      term.resize(cols, rows);
    },
    waitForScreen: (description, predicate, options) =>
      eventually(
        description,
        () => {
          const value = screen();
          if (pending === 0 && predicate(value)) return value;
          if (exit && pending === 0) throw new Error(`PTY exited before ${description}\n${diagnostic()}`);
        },
        { diagnostic, ...options },
      ),
    waitForExit: options => eventually('PTY exit', () => pending === 0 && exit, { diagnostic, ...options }),
    async dispose() {
      if (!exit) {
        try {
          pty.kill('SIGKILL');
        } catch (error) {
          if (error.code !== 'ESRCH') throw error;
        }
        await eventually('PTY cleanup', () => exit);
      }
      term.dispose();
    },
  };
}

export const has = (screen, text) => screen.rows.some(row => row.includes(text));

export async function typeAndSubmit(tty, prompt) {
  tty.write(prompt);
  await tty.waitForScreen(`editor contains ${prompt}`, screen => has(screen, prompt));
  tty.write('\r');
}
