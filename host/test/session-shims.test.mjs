import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

const shims = new URL('../session-shims.mjs', import.meta.url).href;
const bundle = new URL('../node_modules/@earendil-works/pi-coding-agent/dist/bundle/index.js', import.meta.url).href;

// Runs `body` in a worker whose session cwd is `cwd` while the host's OS cwd stays elsewhere; the
// worker's stdout stands in for the session's terminal. Resolves with { result, output }.
function inSession(cwd, body) {
  const worker = new Worker(
    `
    import { parentPort } from 'node:worker_threads';
    import { installSessionShims } from ${JSON.stringify(shims)};
    const { stdin, stdout, stderr } = process;
    Object.assign(stdout, { columns: 90, rows: 30 });
    const session = { cwd: ${JSON.stringify(cwd)}, stdin, stdout, stderr, exit: code => { throw new Error('exit ' + code); } };
    installSessionShims(() => session);
    parentPort.postMessage(await (async () => { ${body} })());
  `,
    { eval: true, stdout: true, stdin: true },
  );
  let output = '';
  worker.stdout.on('data', data => {
    output += data;
  });
  return new Promise((resolve, reject) => {
    let result;
    worker.on('message', message => {
      result = message;
      worker.stdin.end();
      setTimeout(() => worker.terminate(), 500).unref();
    });
    worker.on('error', reject);
    worker.on('exit', () => resolve({ result, output }));
  });
}

function directory(t) {
  const path = realpathSync(mkdtempSync('/tmp/light-shims-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('process.kill refuses the host, its group and every-process targets', async () => {
  const { result } = await inSession(
    '/',
    `
    const { execFileSync, spawn } = await import('node:child_process');
    const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }));
    const refused = [[0, 'SIGTSTP'], [-1, 'SIGTERM'], [process.pid, 'SIGTERM'], [-process.pid, 'SIGKILL'], [-group, 'SIGTSTP']]
      .map(([pid, signal]) => { try { process.kill(pid, signal); return 'sent'; } catch (error) { return error.code; } });
    const child = spawn('sleep', ['10']);
    const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal)));
    process.kill(child.pid, 'SIGTERM');
    return { refused, probe: process.kill(process.pid, 0), winch: process.kill(process.pid, 'SIGWINCH'), child: await exited };
  `,
  );
  assert.deepEqual(result, {
    refused: ['EPERM', 'EPERM', 'EPERM', 'EPERM', 'EPERM'],
    probe: true,
    winch: true,
    child: 'SIGTERM',
  });
});

test("os.homedir() and os.tmpdir() follow the session's environment, like process.env", async () => {
  // Node reads both from the process's own environment; a shared host replaces process.env with the session's.
  const { result } = await inSession(
    '/',
    `
    const os = await import('node:os');
    const { homedir, tmpdir } = os;
    process.env = { ...process.env, HOME: '/session-home', TMPDIR: '/session-tmp/' };
    return { homedir: os.homedir(), tmpdir: os.tmpdir(), named: [homedir(), tmpdir()] };
  `,
  );
  assert.deepEqual(result, {
    homedir: '/session-home',
    tmpdir: '/session-tmp',
    named: ['/session-home', '/session-tmp'],
  });
});

test('process.exit goes to the session instead of the host', async () => {
  const { result } = await inSession(
    '/',
    `
    try { process.exit(7); } catch (error) { return error.message; }
  `,
  );
  assert.equal(result, 'exit 7');
});

test("children default to the session's cwd and inherit its terminal", async t => {
  const cwd = directory(t);
  const { result, output } = await inSession(
    cwd,
    `
    const { spawn, execFileSync, execSync, spawnSync } = await import('node:child_process');
    const run = (stdio, script) => new Promise(resolve => spawn('sh', ['-c', script], { stdio }).on('close', resolve));
    await run('inherit', 'test -t 0 && test -t 1 && echo tty-child; pwd');
    await run(['ignore', 'inherit', 'inherit'], 'echo piped-child');
    return {
      execFileSync: execFileSync('pwd', { encoding: 'utf8' }).trim(),
      execSync: execSync('pwd', { encoding: 'utf8' }).trim(),
      spawnSync: spawnSync('pwd', [], { encoding: 'utf8' }).stdout.trim(),
      cwd: process.cwd(),
    };
  `,
  );
  assert.deepEqual(result, { execFileSync: cwd, execSync: cwd, spawnSync: cwd, cwd });
  assert.match(output, /tty-child\r?\n/);
  assert.ok(output.includes(cwd), output);
  assert.match(output, /piped-child\n/);
});

test("a child's relative cwd option is relative to the session's cwd", async t => {
  const cwd = directory(t);
  mkdirSync(`${cwd}/sub`);
  const { result } = await inSession(
    cwd,
    `
    const { spawn, execFileSync, execSync, spawnSync } = await import('node:child_process');
    let spawned = '';
    await new Promise(resolve => spawn('pwd', { cwd: 'sub' }).on('close', resolve).stdout.on('data', data => { spawned += data; }));
    return {
      spawn: spawned.trim(),
      execFileSync: execFileSync('pwd', { cwd: 'sub', encoding: 'utf8' }).trim(),
      execSync: execSync('pwd', { cwd: 'sub', encoding: 'utf8' }).trim(),
      spawnSync: spawnSync('pwd', [], { cwd: 'sub', encoding: 'utf8' }).stdout.trim(),
    };
  `,
  );
  const sub = `${cwd}/sub`;
  assert.deepEqual(result, { spawn: sub, execFileSync: sub, execSync: sub, spawnSync: sub });
});

test("Pi's built-in tools work against the session's cwd, not the host's", async t => {
  const cwd = directory(t);
  writeFileSync(`${cwd}/a.txt`, 'hello needle\n');
  const { result } = await inSession(
    cwd,
    `
    const pi = await import(${JSON.stringify(bundle)});
    const at = process.cwd();
    const tools = { read: pi.createReadTool(at), write: pi.createWriteTool(at), edit: pi.createEditTool(at), bash: pi.createBashTool(at),
      grep: pi.createGrepTool(at), find: pi.createFindTool(at), ls: pi.createLsTool(at) };
    const run = async (name, args) => (await tools[name].execute('id', args, undefined, () => {})).content.map(part => part.text).join('');
    await run('write', { path: 'w.txt', content: 'written\\n' });
    await run('edit', { path: 'w.txt', edits: [{ oldText: 'written', newText: 'edited' }] });
    return {
      read: await run('read', { path: 'w.txt' }), bash: await run('bash', { command: 'pwd' }),
      grep: await run('grep', { pattern: 'needle' }), find: await run('find', { pattern: '*.txt' }), ls: await run('ls', {}),
    };
  `,
  );
  assert.match(result.read, /edited/);
  assert.equal(result.bash.trim(), cwd);
  assert.match(result.grep, /a\.txt:1: hello needle/);
  assert.match(result.find, /a\.txt[\s\S]*w\.txt/);
  assert.match(result.ls, /a\.txt[\s\S]*w\.txt/);
});

test('process.chdir moves only the session, with stock answers and errors', async t => {
  const cwd = directory(t);
  mkdirSync(`${cwd}/sub`);
  symlinkSync(`${cwd}/sub`, `${cwd}/link`);
  mkdirSync(`${cwd}/real/deep`, { recursive: true });
  symlinkSync(`${cwd}/real/deep`, `${cwd}/deep-link`);
  writeFileSync(`${cwd}/file`, '');
  const { result } = await inSession(
    cwd,
    `
    const { installSessionChdir } = await import(${JSON.stringify(shims)});
    installSessionChdir(() => session);
    const { execFileSync } = await import('node:child_process');
    const { resolve } = await import('node:path');
    const errors = ['missing', 'file', ''].map(dir => {
      try { process.chdir(dir); } catch (error) { return { message: error.message, ...error }; }
    });
    // The OS follows the link before '..'.
    process.chdir('deep-link/..');
    const linkParent = process.cwd();
    process.chdir('..');
    process.chdir('link');
    const linked = process.cwd();
    process.chdir('..');
    process.chdir('sub');
    return { errors, linkParent, linked, cwd: process.cwd(), resolved: resolve('x'), pwd: execFileSync('pwd', { encoding: 'utf8' }).trim() };
  `,
  );
  const error = (code, errno, description, dest) => ({
    message: `${code}: ${description}, chdir '${cwd}' -> '${dest}'`,
    errno,
    code,
    syscall: 'chdir',
    path: cwd,
    dest,
  });
  assert.deepEqual(result, {
    errors: [
      error('ENOENT', -2, 'no such file or directory', 'missing'),
      error('ENOTDIR', -20, 'not a directory', 'file'),
      error('ENOENT', -2, 'no such file or directory', ''),
    ],
    linkParent: `${cwd}/real`,
    linked: `${cwd}/sub`,
    cwd: `${cwd}/sub`,
    resolved: `${cwd}/sub/x`,
    pwd: `${cwd}/sub`,
  });
});
