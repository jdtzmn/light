// How to start a session again from its file after its host crashed: `pi <relaunchArgs>` resumes it.

import { installWraps, logMissing, PATCHES } from './patcher/index.mjs';

// Flags a relaunch must not repeat: they pick or start another session, or rename it again (--name
// appends a session_info entry over any later /name). Model and thinking flags are replaced by the
// current values, so a /model or thinking change made since launch survives.
const SESSION_FLAGS = new Set([
  '--continue',
  '-c',
  '--resume',
  '-r',
  '--no-session',
  '--session',
  '--session-id',
  '--fork',
  '--name',
  '-n',
]);
const CURRENT_FLAGS = new Set(['--provider', '--model', '--thinking']);

// The launch argv without its session choice, initial messages and @files, plus the current model and
// --session <file>. Pi's parseArgs decides what each word is and whether a flag takes the next word.
export function relaunchArgs(parseArgs, argv, session, model, thinkingLevel) {
  const kept = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    const width = takesNext(parseArgs, arg, argv[i + 1]) ? 2 : 1;
    const { messages, fileArgs } = parseArgs([arg]);
    const positional = messages.includes(arg) || fileArgs.includes(arg.slice(1));
    if (!positional && !SESSION_FLAGS.has(arg) && !(model && CURRENT_FLAGS.has(arg)))
      kept.push(...argv.slice(i, i + width));
    i += width - 1;
  }
  if (model) kept.push('--provider', model.provider, '--model', model.id);
  if (model && thinkingLevel) kept.push('--thinking', thinkingLevel);
  return [...kept, '--session', session];
}

// Pi decides from the next word's prefix alone (-, ---, @ or plain), so a probe with the same prefix shows
// whether the flag consumes it: an unconsumed probe surfaces as a message, @file, unknown flag or diagnostic.
function takesNext(parseArgs, arg, next) {
  if (next === undefined) return false;
  const probe = next.startsWith('---') ? '---\0' : next.startsWith('-') ? '-\0' : next.startsWith('@') ? '@\0' : '\0';
  const parsed = parseArgs([arg, probe]);
  return !(
    parsed.messages.includes(probe) ||
    parsed.fileArgs.includes('\0') ||
    parsed.unknownFlags.has('-\0') ||
    parsed.diagnostics.some(({ message }) => message.includes('-\0'))
  );
}

// Calls report() whenever what a relaunch resumes changes: the session file (/new, /resume, /fork rebind), the model or
// the thinking level (host/patches/relaunch-on-rebind.mjs, relaunch-on-model-change.mjs). Each that this Pi does not
// match is logged and left out; returns whether both were installed.
export function reportRelaunches(pi, report) {
  const patches = [PATCHES.relaunchOnRebind, PATCHES.relaunchOnModelChange];
  return logMissing(patches.flatMap(patch => installWraps([patch], pi, { report })));
}
