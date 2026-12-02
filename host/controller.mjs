import { createServer } from 'node:net';
import { rmSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

// The broker starts hosts without --expose-gc; napping still wants one full collection.
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');

// A hibernated host exits with this code (EX_TEMPFAIL) so the broker can tell it from a quit or crash.
export const HIBERNATED_EXIT = 75;

// Owns one InteractiveMode's renderer lifecycle. Napping stops only the view: the mode stays
// subscribed to the session, so the agent loop, extensions and dialogs keep their normal paths.
export class HostController {
  renderer = 'starting';
  serial = Promise.resolve();
  // Nap level when a request names none. LIGHT_NAP=hibernate: a napped session holding nothing exits;
  // the broker relaunches it with the reply's argv.
  level = process.env.LIGHT_NAP === 'hibernate' ? 'hibernate' : 'nap';

  // Plugin widgets by key, as set: napping disposes their views and wake rebuilds them from these.
  widgets = new Map();

  attach(mode) {
    if (this.mode) return;
    this.mode = mode;
    const set = mode.setExtensionWidget.bind(mode);
    const clear = mode.clearExtensionWidgets.bind(mode);
    this.showWidgets = () => { for (const [key, args] of this.widgets) set(key, ...args); };
    this.hideWidgets = clear;
    mode.setExtensionWidget = (key, content, options) => {
      if (content === undefined) this.widgets.delete(key);
      else this.widgets.set(key, [content, options]);
      if (this.renderer !== 'napped') set(key, content, options);
    };
    mode.clearExtensionWidgets = () => { this.widgets.clear(); clear(); };
    // Launch notices (managed tool warnings, scope notices) sit above the transcript and are not in the session.
    const renderInitial = mode.renderInitialMessages.bind(mode);
    mode.renderInitialMessages = () => {
      this.launchNotices = [...mode.chatContainer.children];
      renderInitial();
    };
  }

  ready(mode) {
    if (mode === this.mode && this.renderer === 'starting') this.renderer = 'awake';
  }

  status(reason) {
    const status = this.mode?.programStatus.currentStatus();
    const activity = !status ? 'idle' : status.state === 'done' ? 'idle' : status.state;
    reason ??= activity === 'blocked' || activity === 'error' ? status.message : undefined;
    return { ok: true, renderer: this.renderer, activity, ...(reason ? { reason } : {}) };
  }

  refuse(reason) { return { ...this.status(), ok: false, reason }; }

  nap(level = this.level) {
    const mode = this.mode;
    const settle = () => level === 'hibernate' ? this.hibernate() : this.status();
    if (this.renderer === 'hibernated') return this.status();
    if (this.renderer === 'napped') return settle();
    if (this.renderer !== 'awake') return this.refuse('renderer is starting');
    if (mode.isShuttingDown) return this.refuse('shutting down');
    this.renderer = 'napped';
    // Keep the PTY quiet: stop() restores the terminal, then nothing reaches it until wake.
    mode.ui.stop({ preserveScreen: true });
    this.muteOutput();
    this.discardInput();
    this.hideWidgets();
    this.releaseView();
    // Collect once the current render and event stacks have unwound, so the old view is unreachable.
    // A plain gc() frees the heap but V8 keeps the pages; last-resort compacts and returns them.
    setTimeout(() => collect({ type: 'major', execution: 'sync', flavor: 'last-resort' }), 0);
    return settle();
  }

  // What a relaunch from the session file would lose, or undefined when nothing.
  held() {
    const { session, sessionManager, editor } = this.mode;
    const activity = this.status().activity;
    if (activity !== 'idle') return `session is ${activity}`;
    if (session.isStreaming || session.isCompacting || session.isBashRunning || session.isRetrying) return 'session is busy';
    const { steering, followUp } = this.mode.getAllQueuedMessages();
    if (steering.length || followUp.length) return 'messages are queued';
    if ((editor.getExpandedText?.() ?? editor.getText()).trim()) return 'editor holds a draft';
    if (!sessionManager.flushed || !sessionManager.getSessionFile()) return 'session is not on disk yet';
  }

  // Napped and holding nothing: exit like a signal shutdown (extensions get session_shutdown, no resume hint).
  // Output stays muted, so the PTY sees nothing. A held session stays napped; the broker may nap again later.
  hibernate() {
    const reason = this.held();
    if (reason) return { ...this.status(), reason };
    const session = this.mode.sessionManager.getSessionFile();
    const { model, thinkingLevel } = this.mode.session;
    const relaunch = relaunchArgs(this.parseArgs, process.argv.slice(2), session, model, thinkingLevel);
    this.renderer = 'hibernated';
    const exit = process.exit;
    process.exit = () => exit.call(process, HIBERNATED_EXIT);
    setImmediate(() => void this.mode.shutdown({ fromSignal: true }));
    return { ...this.status(), session, relaunch };
  }

  // Drop everything that only exists to draw the transcript; wake rebuilds it from the session.
  releaseView() {
    const mode = this.mode;
    mode.chatContainer.clear();
    // Container.clear() keeps childLines, which still holds the old children and their lines.
    const forget = component => {
      if (!component || !('childLines' in component)) return;
      component.childLines = undefined;
      for (const child of component.children) forget(child);
    };
    forget(mode.renderer);
    forget(mode.fullscreenLayoutRoot);
    mode.renderer.resetRenderState();
    if ('lastDocument' in mode.renderer) mode.renderer.lastDocument = [];
    mode.ui.invalidate();
  }

  wake() {
    const mode = this.mode;
    if (this.renderer === 'awake') return this.status();
    if (this.renderer === 'hibernated') return this.refuse('hibernated; relaunch with --session');
    if (this.renderer !== 'napped') return this.refuse('renderer is starting');
    // handleEvent kept the live assistant message and its tool rows while napped; keep them.
    const live = mode.streamingComponent ? [...mode.pendingTools] : [];
    // Pi's rebuildChatFromMessages, with launch notices first: the transcript spaces itself from them as at launch.
    mode.chatContainer.clear();
    for (const notice of this.launchNotices ?? []) mode.chatContainer.addChild(notice);
    mode.renderSessionEntries(mode.sessionManager.buildContextEntries());
    if (mode.streamingComponent) mode.chatContainer.addChild(mode.streamingComponent);
    for (const [id, component] of live) {
      if (mode.pendingTools.has(id)) continue;
      mode.pendingTools.set(id, component);
      mode.chatContainer.addChild(component);
    }
    this.restoreInput();
    this.restoreOutput();
    this.renderer = 'awake';
    this.showWidgets();
    this.startTerminal();
    mode.updatePendingMessagesDisplay();
    this.redraw();
    return this.status();
  }

  // Terminal setup as Pi's switchTuiMode restarts it: alternate screen, keyboard protocol, paste, progress.
  startTerminal() {
    const mode = this.mode;
    mode.ui.start();
    mode.themeController.rebindTui();
    mode.rebindExtensionTerminalInputListeners();
    if (mode.settingsManager.getShowTerminalProgress() && (mode.session.isStreaming || mode.session.isCompacting)) {
      mode.ui.terminal.setProgress(true);
    }
  }

  // A new client's terminal has default modes (the previous client reset its own), so set them up again.
  reattach() {
    if (this.renderer !== 'awake') return;
    this.mode.ui.stop({ preserveScreen: true });
    this.startTerminal();
    this.redraw();
  }

  redraw() {
    if (this.renderer !== 'awake') return;
    // The broker resizes the PTY just before asking; its SIGWINCH may not have landed yet.
    const [columns, rows] = process.stdout.getWindowSize?.() ?? [];
    if (columns && (columns !== process.stdout.columns || rows !== process.stdout.rows)) {
      Object.assign(process.stdout, { columns, rows });
      process.stdout.emit('resize');
    }
    this.mode.ui.invalidate();
    this.mode.ui.requestRender(true);
  }

  muteOutput() {
    this.writes = [process.stdout.write, process.stderr.write];
    for (const stream of [process.stdout, process.stderr]) {
      stream.write = (_chunk, encoding, callback) => {
        (typeof encoding === 'function' ? encoding : callback)?.();
        return true;
      };
    }
  }

  restoreOutput() {
    if (!this.writes) return;
    [process.stdout.write, process.stderr.write] = this.writes;
    this.writes = undefined;
  }

  // Raw mode stops the PTY echoing keystrokes; stale keys cannot target a view that is not shown.
  discardInput() {
    this.wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode?.(true);
    this.napInput = () => {};
    process.stdin.on('data', this.napInput);
    process.stdin.resume();
  }

  restoreInput() {
    if (!this.napInput) return;
    process.stdin.off('data', this.napInput);
    process.stdin.setRawMode?.(this.wasRaw);
    process.stdin.pause();
    this.napInput = undefined;
  }

  quit() {
    if (this.quitting || this.renderer === 'hibernated') return this.status();
    this.quitting = true;
    const result = this.status();
    if (this.renderer === 'napped') {
      // shutdown() stops the renderer again and prints the resume hint, so give it the terminal back.
      this.restoreInput();
      this.restoreOutput();
    }
    setImmediate(() => this.mode ? void this.mode.shutdown() : process.exit(0));
    return result;
  }

  dispatch(op, level) {
    const run = () => {
      switch (op) {
        case 'status': return this.status();
        case 'redraw': this.reattach(); return this.status();
        case 'nap':
          if (level !== undefined && level !== 'nap' && level !== 'hibernate') return this.refuse(`unknown nap level ${level}`);
          return this.nap(level);
        case 'wake': case 'focus': return this.wake();
        case 'quit': return this.quit();
        default: return this.refuse(`unknown op ${op}`);
      }
    };
    const result = this.serial.then(run);
    this.serial = result.catch(() => {});
    return result;
  }

  listen(path) {
    rmSync(path, { force: true });
    const server = createServer(socket => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('error', () => {});
      socket.on('data', async chunk => {
        buffer += chunk;
        const end = buffer.indexOf('\n');
        if (end === -1) return;
        socket.removeAllListeners('data');
        let reply;
        try {
          const { op, level } = JSON.parse(buffer.slice(0, end));
          reply = await this.dispatch(op, level);
        } catch (error) {
          reply = { ...this.status(), ok: false, reason: error.message };
        }
        socket.end(`${JSON.stringify(reply)}\n`);
      });
    });
    server.unref();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => resolve(server));
    });
  }
}

// Flags a relaunch from the session file must not repeat: they pick or start another session, rename it
// again (--name appends a session_info entry over any later /name), or they would override a /model or
// thinking change made since launch (the current values are appended instead).
const SESSION_FLAGS = new Set(['--continue', '-c', '--resume', '-r', '--no-session', '--session', '--session-id', '--fork', '--name', '-n']);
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
    if (!positional && !SESSION_FLAGS.has(arg) && !(model && CURRENT_FLAGS.has(arg))) kept.push(...argv.slice(i, i + width));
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
  return !(parsed.messages.includes(probe) || parsed.fileArgs.includes('\0') || parsed.unknownFlags.has('-\0')
    || parsed.diagnostics.some(({ message }) => message.includes('-\0')));
}
