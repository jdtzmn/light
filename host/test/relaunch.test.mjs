import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from '@earendil-works/pi-coding-agent';
import { relaunchArgs } from '../relaunch.mjs';

test('relaunch argv drops the session choice, messages and @files and resumes the file', () => {
  const argv = [
    '--offline',
    '--continue',
    '-r',
    '--no-session',
    '--session',
    'old.jsonl',
    '--session-id',
    'x',
    '--fork',
    'f.jsonl',
    '--provider',
    'p',
    '--model',
    'a',
    '--thinking',
    'high',
    '--name',
    'n',
    '-t',
    'read',
    '--extension',
    './e.ts',
    'hello',
    '@file.md',
    '--model-ish',
    'value',
    '-c',
    '--',
    'tail',
    '@x',
  ];
  assert.deepEqual(relaunchArgs(parseArgs, argv, '/s.jsonl', { provider: 'fx', id: 'm1' }, 'low'), [
    '--offline',
    '-t',
    'read',
    '--extension',
    './e.ts',
    '--model-ish',
    'value',
    '--provider',
    'fx',
    '--model',
    'm1',
    '--thinking',
    'low',
    '--session',
    '/s.jsonl',
  ]);
  // A flag's value is kept with it even when it looks like a message or an @file.
  assert.deepEqual(relaunchArgs(parseArgs, ['--append-system-prompt', '@rules.md', '--models', 'a,b'], '/s.jsonl'), [
    '--append-system-prompt',
    '@rules.md',
    '--models',
    'a,b',
    '--session',
    '/s.jsonl',
  ]);
  // Without a current model the launch's own model flags stay.
  assert.deepEqual(relaunchArgs(parseArgs, ['--model', 'a', 'go'], '/s.jsonl'), [
    '--model',
    'a',
    '--session',
    '/s.jsonl',
  ]);
});
