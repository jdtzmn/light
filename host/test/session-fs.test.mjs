// The session's fs (isolate/session-fs.mjs) against stock fs: relative paths land in the session's cwd and
// everything else is untouched. process.cwd() stands in for the per-session one the shared host installs.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { PATH_ARGS, PATH_CLASSES, withCwd } from '../isolate/session-fs.mjs';
import { installSessionChdir } from '../session-shims.mjs';

const sfs = withCwd(fs);
const sfsp = withCwd(fsPromises);
const session = { cwd: undefined };
const als = new AsyncLocalStorage();
const realCwd = process.cwd;
process.cwd = () => (als.getStore() ?? session).cwd ?? realCwd();
installSessionChdir(() => als.getStore() ?? session);

function inDirectory(t) {
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/light-fs-'));
  session.cwd = dir;
  t.after(() => {
    session.cwd = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// Functions that take no path: fds, or a FileHandle's.
const FD_ONLY = [
  'close',
  'fchmod',
  'fchown',
  'fdatasync',
  'fstat',
  'fsync',
  'ftruncate',
  'futimes',
  'read',
  'readv',
  'write',
  'writev',
  '_toUnixTimestamp',
  'Dir',
  'Dirent',
  'Stats',
];

test('every fs and fs/promises function is either wrapped or takes no path', () => {
  const known = new Set([...Object.keys(PATH_ARGS), ...PATH_CLASSES, 'glob', ...FD_ONLY]);
  for (const [name, mod] of [
    ['fs', fs],
    ['fs/promises', fsPromises],
  ]) {
    const unknown = Object.keys(mod).filter(k => typeof mod[k] === 'function' && !known.has(k.replace(/Sync$/, '')));
    assert.deepEqual(unknown, [], `${name}: add to PATH_ARGS, PATH_CLASSES or FD_ONLY`);
  }
});

test('relative paths, in strings and bytes, land in the session cwd; others pass through', async t => {
  const dir = inDirectory(t);
  const elsewhere = fs.realpathSync(fs.mkdtempSync('/tmp/light-fs-'));
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  sfs.writeFileSync('string.txt', 'a');
  sfs.writeFileSync(Buffer.from('buffer.txt'), 'b');
  sfs.writeFileSync(new TextEncoder().encode('bytes.txt'), 'c');
  sfs.writeFileSync(`${elsewhere}/absolute.txt`, 'd');
  sfs.writeFileSync(pathToFileURL(`${elsewhere}/url.txt`), 'e');
  const fd = sfs.openSync('fd.txt', 'w');
  sfs.writeFileSync(fd, 'f');
  fs.closeSync(fd);
  const handle = await sfsp.open('handle.txt', 'w');
  await sfsp.writeFile(handle, 'g');
  await handle.close();
  sfs.renameSync('string.txt', 'renamed.txt');
  sfs.copyFileSync('renamed.txt', 'copied.txt');
  await sfsp.rename('bytes.txt', 'bytes-renamed.txt');
  sfs.symlinkSync('copied.txt', 'link');
  assert.equal(fs.readlinkSync(`${dir}/link`), 'copied.txt');
  assert.equal(sfs.readFileSync('link', 'utf8'), 'a');
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    'buffer.txt',
    'bytes-renamed.txt',
    'copied.txt',
    'fd.txt',
    'handle.txt',
    'link',
    'renamed.txt',
  ]);
  assert.deepEqual(fs.readdirSync(elsewhere).sort(), ['absolute.txt', 'url.txt']);
});

test('errors and the paths mkdir, mkdtemp and mkstemp return keep the relative path, as stock', async t => {
  const dir = inDirectory(t);
  // Stock fs, run from a real cwd of dir.
  const stock = fn => {
    session.cwd = undefined;
    const host = process.cwd();
    process.chdir(dir);
    try {
      return fn();
    } finally {
      process.chdir(host);
      session.cwd = dir;
    }
  };
  const caught = fn => {
    try {
      fn();
    } catch ({ message, path, dest, code }) {
      return { message, path, dest, code };
    }
  };
  const missing = mod => caught(() => mod.readFileSync('missing'));
  const moved = mod => caught(() => mod.renameSync('missing', 'other'));
  assert.deepEqual(
    missing(sfs),
    stock(() => missing(fs)),
  );
  assert.deepEqual(
    moved(sfs),
    stock(() => moved(fs)),
  );
  assert.match(missing(sfs).message, /open 'missing'$/);
  const rejected = await sfsp.readFile('missing').catch(e => e);
  assert.equal(rejected.path, 'missing');
  assert.match(rejected.message, /open 'missing'$/);
  const callback = await new Promise(resolve => sfs.stat('missing', resolve));
  assert.equal(callback.path, 'missing');
  assert.equal(sfs.mkdirSync('a/b', { recursive: true }), 'a');
  assert.equal(await sfsp.mkdir('c/d', { recursive: true }), 'c');
  assert.equal(await new Promise(resolve => sfs.mkdir('e/f', { recursive: true }, (_, made) => resolve(made))), 'e');
  assert.match(sfs.mkdtempSync('t-'), /^t-\w{6}$/);
  assert.match(await sfsp.mkdtemp('t-'), /^t-\w{6}$/);
  const templated = mod => caught(() => mod.mkdtempSync('missing/t-'));
  assert.deepEqual(
    templated(sfs),
    stock(() => templated(fs)),
  );
  if (fs.mkdtempDisposableSync) {
    const disposable = sfs.mkdtempDisposableSync('u-');
    assert.match(disposable.path, /^u-\w{6}$/);
    disposable.remove();
    assert.ok(!fs.existsSync(`${dir}/${disposable.path}`));
  }
  // Node 26's mkstemp: a file from a template, as { path, fd } (fs/promises: { path, handle }).
  if (fs.mkstempSync) {
    const sync = sfs.mkstempSync('s-');
    fs.closeSync(sync.fd);
    const promised = await sfsp.mkstemp('s-');
    await promised.handle.close();
    const called = await new Promise((resolve, reject) =>
      sfs.mkstemp('s-', (error, made) => (error ? reject(error) : resolve(made))),
    );
    fs.closeSync(called.fd);
    for (const { path } of [sync, promised, called]) {
      assert.match(path, /^s-\w{6}$/);
      assert.ok(fs.existsSync(`${dir}/${path}`));
    }
    const failed = mod => caught(() => mod.mkstempSync('missing/s-'));
    assert.deepEqual(
      failed(sfs),
      stock(() => failed(fs)),
    );
    assert.equal(failed(sfs).path, 'missing/s-XXXXXX');
  }
  assert.ok(fs.existsSync(`${dir}/a/b`) && fs.existsSync(`${dir}/c/d`) && fs.existsSync(`${dir}/e/f`));
});

test('streams, their classes and glob follow the session cwd', async t => {
  const dir = inDirectory(t);
  fs.mkdirSync(`${dir}/sub`);
  const finished = stream => new Promise((resolve, reject) => stream.on('close', resolve).on('error', reject));
  const streams = [
    new sfs.WriteStream('write-stream.txt'),
    sfs.WriteStream('called.txt'),
    new sfs.FileWriteStream('file-write-stream.txt'),
    sfs.createWriteStream('created.txt'),
  ];
  for (const stream of streams) {
    assert.ok(stream instanceof fs.WriteStream);
    stream.end('x');
  }
  await Promise.all(streams.map(finished));
  const read = new sfs.ReadStream('created.txt');
  assert.ok(read instanceof sfs.ReadStream && read instanceof fs.ReadStream);
  read.resume();
  await finished(read);
  const utf8 = new sfs.Utf8Stream({ dest: 'utf8.txt', sync: true });
  utf8.write('u');
  utf8.end();
  assert.equal(fs.readFileSync(`${dir}/utf8.txt`, 'utf8'), 'u');
  assert.deepEqual(sfs.globSync('*.txt').sort(), [
    'called.txt',
    'created.txt',
    'file-write-stream.txt',
    'utf8.txt',
    'write-stream.txt',
  ]);
  fs.writeFileSync(`${dir}/sub/inner.txt`, '');
  assert.deepEqual(sfs.globSync('*.txt', { cwd: 'sub' }), ['inner.txt']);
  assert.deepEqual(await Array.fromAsync(sfsp.glob('*.txt', { cwd: 'sub' })), ['inner.txt']);
});

test('wrapped functions keep their name and length', () => {
  for (const [key, fn] of Object.entries(sfs)) {
    assert.equal(fn.name, fs[key].name, key);
    assert.equal(fn.length, fs[key].length, key);
  }
});

test('a chdir in one session does not move relative I/O running in another', async t => {
  const a = { cwd: inDirectory(t) };
  const b = { cwd: inDirectory(t) };
  fs.mkdirSync(`${a.cwd}/sub`);
  const writes = als.run(b, async () => {
    for (let i = 0; i < 20; i++) {
      await sfsp.writeFile(`${i}.txt`, '');
      await new Promise(setImmediate);
    }
  });
  const moves = als.run(a, async () => {
    for (let i = 0; i < 20; i++) {
      process.chdir(i % 2 ? '..' : 'sub');
      await new Promise(setImmediate);
    }
    return process.cwd();
  });
  const [, aCwd] = await Promise.all([writes, moves]);
  assert.equal(aCwd, a.cwd);
  assert.equal(b.cwd, fs.realpathSync(b.cwd));
  assert.equal(fs.readdirSync(b.cwd).length, 20);
  assert.deepEqual(fs.readdirSync(a.cwd), ['sub']);
});
