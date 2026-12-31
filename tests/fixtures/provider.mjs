import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { createAssistantMessageEventStream } from '../harness/node_modules/@earendil-works/pi-ai/dist/index.js';

export const version = 1;
export const provider = 'light-fixture';
export const model = 'synthetic-v1';
export const api = 'light-fixture-v1';
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } };

export default function fixture(pi) {
  const dir = process.env.PI_TEST_CONTROL ?? process.env.LIGHT_TEST_CONTROL;
  const mode = process.env.PI_TEST_DIALOG ?? process.env.LIGHT_TEST_DIALOG;
  const dialogMs = Number(process.env.PI_TEST_DIALOG_MS ?? process.env.LIGHT_TEST_DIALOG_MS);
  if (!dir) throw new Error('Fixture requires PI_TEST_CONTROL');
  const record = (type, details = {}) =>
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ type, ...details })}\n`);
  const wait = async (gate, signal) => {
    while (!existsSync(join(dir, gate))) await setTimeout(10, undefined, { signal });
    signal?.throwIfAborted();
  };

  // Things an extension does on its own, with nobody typing: a file in the control dir asks for each, once. They are how
  // tests reach a napped pane (#146): a warning, a question, or a turn the extension starts.
  const triggers = {
    'trigger-warning': ctx => {
      ctx.ui.notify('FIXTURE-WARNING', 'warning');
      record('warning-raised');
    },
    'trigger-dialog': async ctx => {
      const controller = new AbortController();
      if (mode === 'abort')
        void wait('dialog-abort', controller.signal).then(
          () => controller.abort(),
          () => {},
        );
      record('dialog-open', { hasUI: ctx.hasUI });
      try {
        const value = await ctx.ui.input('FIXTURE-QUESTION', 'enter test answer', {
          signal: controller.signal,
          timeout: mode === 'timeout' ? dialogMs : undefined,
        });
        record('dialog-result', { value: value ?? null });
      } finally {
        controller.abort();
      }
    },
    // Chrome an extension redraws on a timer (#187): the same status text, a changed one, a widget cleared that was never set,
    // and one that is set; and a status set right before a dialog.
    'trigger-status-same': ctx => ctx.ui.setStatus('light-test', 'FIXTURE-READY'),
    'trigger-status-changed': ctx => ctx.ui.setStatus('light-test', 'FIXTURE-CHANGED'),
    'trigger-widget-clear-absent': ctx => ctx.ui.setWidget('never-set', undefined),
    'trigger-widget-clear-present': ctx => ctx.ui.setWidget('test-view', undefined),
    'trigger-status-then-dialog': async ctx => {
      ctx.ui.setStatus('light-test', 'FIXTURE-READY');
      await triggers['trigger-dialog'](ctx);
    },
    // An extension's error notice is not the session erroring.
    'trigger-error-notice': ctx => ctx.ui.notify('FIXTURE-NOTICE', 'error'),
    'trigger-agent': () => {
      pi.sendUserMessage('fixture fast selfstarted');
    },
  };

  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setStatus('light-test', 'FIXTURE-READY');
    setInterval(() => {
      for (const [gate, run] of Object.entries(triggers)) {
        if (!existsSync(join(dir, gate))) continue;
        unlinkSync(join(dir, gate));
        void Promise.resolve(run(ctx)).catch(() => {});
      }
    }, 50).unref();
    if (mode) {
      ctx.ui.setWidget('test-view', () => {
        record('view-create');
        return { render: () => ['FIXTURE-WIDGET'], invalidate() {}, dispose: () => record('view-dispose') };
      });
    }
    record('session-start', { historyPath: ctx.sessionManager.getSessionFile(), hasUI: ctx.hasUI });
  });
  pi.on('agent_settled', () => record('settled'));
  pi.on('session_shutdown', () => {
    record('shutdown');
    // A Pi that never finishes quitting, which only a forced kill ends. Busy, since Pi stops waiting for a
    // pending handler.
    if (process.env.PI_TEST_SHUTDOWN === 'hang') for (const end = Date.now() + 60000; Date.now() < end; );
  });

  pi.registerTool({
    name: 'fixture_dialog',
    label: 'Fixture dialog',
    description: 'Ask the deterministic test question',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_id, _params, signal, _update, ctx) {
      const controller = new AbortController();
      const dialogSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      if (mode === 'abort')
        void wait('dialog-abort', dialogSignal).then(
          () => controller.abort(),
          () => {},
        );
      record('dialog-open', { hasUI: ctx.hasUI });
      try {
        const value = await ctx.ui.input('FIXTURE-QUESTION', 'enter test answer', {
          signal: dialogSignal,
          timeout: mode === 'timeout' ? dialogMs : undefined,
        });
        record('dialog-result', { value: value ?? null });
        return { content: [{ type: 'text', text: value ?? 'cancelled' }], details: {} };
      } finally {
        controller.abort();
      }
    },
  });

  // A tool call that runs, with no output, until its gate opens.
  // An extension command that runs until its gate opens: a prompt being submitted that no turn shows yet.
  pi.registerCommand('fixture-slow', {
    description: 'Wait for the test',
    async handler() {
      record('command-running');
      await wait('release-SLOW');
      record('command-done');
    },
  });

  pi.registerTool({
    name: 'fixture_quiet',
    label: 'Fixture quiet',
    description: 'Wait for the test',
    parameters: { type: 'object', properties: { marker: { type: 'string' } }, additionalProperties: false },
    async execute(_id, { marker }, signal) {
      record('tool-running', { marker });
      await wait(`release-${marker}`, signal);
      return { content: [{ type: 'text', text: 'quiet done' }], details: {} };
    },
  });

  pi.registerProvider(provider, {
    baseUrl: 'http://127.0.0.1:1',
    apiKey: 'synthetic-not-a-credential',
    api,
    models: [
      {
        id: model,
        name: 'Fixture synthetic',
        reasoning: false,
        input: ['text'],
        cost,
        contextWindow: 1048576,
        maxTokens: 1024,
      },
    ],
    streamSimple(selected, context, options) {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: 'assistant',
        content: [],
        api,
        provider,
        model: selected.id,
        usage,
        stopReason: 'stop',
        timestamp: Date.now(),
      };
      const user = context.messages.findLast(entry => entry.role === 'user');
      const prompt =
        typeof user?.content === 'string'
          ? user.content
          : user?.content
              .filter(block => block.type === 'text')
              .map(block => block.text)
              .join('');
      const match =
        /^fixture (fast|park|dialog|quiet|long) ([a-zA-Z0-9]{1,64})$/.exec(prompt) ??
        // Any tool, with its arguments: `fixture call bg_run {"command":"sleep 60"}`.
        /^fixture (call) ([a-zA-Z0-9_]{1,64}) \{.*\}$/.exec(prompt);
      const afterTool = context.messages.at(-1)?.role === 'toolResult';
      const [, kind, marker] = match ?? [];
      const push = (type, props = {}) => stream.push({ type, partial: message, ...props });
      void (async () => {
        try {
          if (!match) throw new Error('Expected fixture fast|park|dialog|quiet|long MARKER, or call TOOL {ARGUMENTS}');
          options?.signal?.throwIfAborted();
          record('request', { marker, kind, afterTool });
          push('start');
          if (['dialog', 'quiet', 'call'].includes(kind) && !afterTool) {
            if (kind === 'dialog') await wait(`release-${marker}`, options?.signal);
            push('toolcall_start', { contentIndex: 0 });
            const toolCall =
              kind === 'dialog'
                ? { type: 'toolCall', id: `fixture-${marker}`, name: 'fixture_dialog', arguments: {} }
                : kind === 'quiet'
                  ? { type: 'toolCall', id: `fixture-${marker}`, name: 'fixture_quiet', arguments: { marker } }
                  : {
                      type: 'toolCall',
                      id: `fixture-${marker}`,
                      name: marker,
                      arguments: JSON.parse(prompt.slice(prompt.indexOf('{'))),
                    };
            message.content.push(toolCall);
            push('toolcall_delta', { contentIndex: 0, delta: '{}' });
            push('toolcall_end', { contentIndex: 0, toolCall });
            message.stopReason = 'toolUse';
          } else {
            const text = { type: 'text', text: '' };
            message.content.push(text);
            push('text_start', { contentIndex: 0 });
            if (kind === 'park') {
              const delta = `${marker}-chunk1`;
              text.text += delta;
              push('text_delta', { contentIndex: 0, delta });
              record('parked', { marker });
              await wait(`release-${marker}`, options?.signal);
            }
            if (kind === 'long') {
              const paragraph = 'Synthetic transcript padding for a fixed-size test fixture.\n\n';
              const padding = paragraph.repeat(Math.floor((256 * 1024) / paragraph.length));
              text.text += padding;
              push('text_delta', { contentIndex: 0, delta: padding });
            }
            const delta = `${kind === 'park' ? ' ' : ''}${marker}-complete`;
            text.text += delta;
            push('text_delta', { contentIndex: 0, delta });
            push('text_end', { contentIndex: 0, content: text.text });
          }
          stream.push({ type: 'done', reason: message.stopReason, message });
        } catch (error) {
          message.stopReason = options?.signal?.aborted ? 'aborted' : 'error';
          message.errorMessage = String(error);
          stream.push({ type: 'error', reason: message.stopReason, error: message });
          record('provider-error', { marker, error: message.errorMessage });
        } finally {
          stream.end();
          if (message.stopReason === 'stop') record('completed', { marker });
        }
      })();
      return stream;
    },
  });
}
