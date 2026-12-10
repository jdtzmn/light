// Test extension: `/relative` writes and reads relative paths through every way an extension (or a dependency in
// its node_modules) reaches fs, then chdirs into `sub` and records where it ended up, into
// $PI_TEST_CONTROL/relative.json. Stock Pi resolves all of these against the session's directory.
import { execFileSync } from 'node:child_process';
import fs, { createReadStream, createWriteStream, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { finished } from 'node:stream/promises';
import { write } from 'relative-dep';

const require = createRequire(import.meta.url);

export default function relative(pi) {
  pi.registerCommand('relative', {
    description: 'Write and read relative paths, then chdir',
    handler: async () => {
      fs.writeFileSync('default-import.txt', 'default-import');
      writeFileSync('named-import.txt', 'named-import');
      await new Promise((done, fail) => fs.writeFile('callback.txt', 'callback', e => (e ? fail(e) : done())));
      await fs.promises.writeFile('promises-property.txt', 'promises-property');
      await writeFile('fs-promises.txt', 'fs-promises');
      // biome-ignore lint/style/useNodejsImportProtocol: the unprefixed name is one of the ways in.
      require('fs').writeFileSync('require.txt', 'require');
      process.getBuiltinModule('fs').writeFileSync('builtin-module.txt', 'builtin-module');
      write('dependency.txt', 'dependency');
      await finished(createWriteStream('stream.txt').end('stream'));
      fs.mkdirSync('sub', { recursive: true });
      const temp = fs.mkdtempSync('temp-');

      let stream = '';
      for await (const chunk of createReadStream('stream.txt', 'utf8')) stream += chunk;
      const dir = await fs.promises.opendir('.');
      const opened = [];
      for await (const entry of dir) opened.push(entry.name);
      const record = {
        reads: {
          sync: readFileSync('named-import.txt', 'utf8'),
          callback: await new Promise((done, fail) =>
            fs.readFile('callback.txt', 'utf8', (e, data) => (e ? fail(e) : done(data))),
          ),
          promises: await readFile('fs-promises.txt', 'utf8'),
          stream,
        },
        tempIsDirectory: fs.statSync(temp).isDirectory(),
        directories: fs
          .readdirSync('.', { withFileTypes: true })
          .filter(entry => entry.isDirectory())
          .map(entry => entry.name.replace(/^temp-.*/, 'temp-'))
          .sort(),
        opened: opened.map(name => name.replace(/^temp-.*/, 'temp-')).sort(),
      };

      process.chdir('sub');
      writeFileSync('after-chdir.txt', 'after-chdir');
      Object.assign(record, {
        cwd: process.cwd(),
        resolved: resolve('x'),
        pwd: execFileSync('pwd', { encoding: 'utf8' }).trim(),
      });
      // Atomic: the test polls for relative.json and must never read it half-written.
      const file = join(process.env.PI_TEST_CONTROL, 'relative.json');
      writeFileSync(`${file}.tmp`, JSON.stringify(record));
      renameSync(`${file}.tmp`, file);
    },
  });
}
