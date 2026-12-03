// tests/fixtures/provider.mjs for the user's real extensions (from experiments/shared-isolate/fixture-provider.mjs).
// Differences, marked below: it tolerates extension-injected messages, records them and every fixture prompt in
// the context, and adds `fixture ask MARKER`, which calls the user's ask_user_question tool (rpiv-ask-user-question).
import { appendFileSync, existsSync } from 'node:fs';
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
  // Real-extensions copy: records carry a timestamp, to compare when turns settle with stock Pi.
  const record = (type, details = {}) =>
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify({ type, at: Date.now(), ...details })}\n`);
  const wait = async (gate, signal) => {
    while (!existsSync(join(dir, gate))) await setTimeout(10, undefined, { signal });
    signal?.throwIfAborted();
  };

  pi.on('session_start', (_event, ctx) => {
    ctx.ui.setStatus('light-test', 'FIXTURE-READY');
    if (mode) {
      ctx.ui.setWidget('test-view', () => {
        record('view-create');
        return { render: () => ['FIXTURE-WIDGET'], invalidate() {}, dispose: () => record('view-dispose') };
      });
    }
    record('session-start', { historyPath: ctx.sessionManager.getSessionFile(), hasUI: ctx.hasUI });
  });
  pi.on('agent_settled', () => record('settled'));
  pi.on('session_shutdown', () => record('shutdown'));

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
      // Real-extensions copy: context-mode appends its own user message after the prompt, so take the last fixture prompt
      // and count the extension-injected user messages that follow it.
      const text = entry =>
        typeof entry.content === 'string'
          ? entry.content
          : entry.content
              .filter(block => block.type === 'text')
              .map(block => block.text)
              .join('');
      const pattern = /^fixture (fast|park|dialog|ask|long) ([a-zA-Z0-9]{1,64})$/;
      const promptIndex = context.messages.findLastIndex(entry => entry.role === 'user' && pattern.test(text(entry)));
      const match = promptIndex < 0 ? null : pattern.exec(text(context.messages[promptIndex]));
      const injected = context.messages
        .slice(promptIndex + 1)
        .filter(entry => entry.role === 'user')
        .map(entry => text(entry).length);
      // Every fixture prompt this session's context holds: one from another session would be cross-talk.
      const prompts = context.messages
        .filter(entry => entry.role === 'user')
        .map(text)
        .filter(value => pattern.test(value))
        .map(value => pattern.exec(value)[2]);
      // Real-extensions copy: an extension in the user's set appends an empty role:'system' message after tool results.
      const afterTool = context.messages.filter(entry => entry.role !== 'system').at(-1)?.role === 'toolResult';
      const [, kind, marker] = match ?? [];
      const push = (type, props = {}) => stream.push({ type, partial: message, ...props });
      void (async () => {
        try {
          if (!match) throw new Error('Expected fixture fast|park|dialog|long MARKER');
          options?.signal?.throwIfAborted();
          record('request', { marker, kind, afterTool, injected, prompts });
          push('start');
          if ((kind === 'dialog' || kind === 'ask') && !afterTool) {
            await wait(`release-${marker}`, options?.signal);
            push('toolcall_start', { contentIndex: 0 });
            // Real-extensions copy: `ask` opens the user's ask_user_question questionnaire instead of the fixture's input.
            const toolCall =
              kind === 'dialog'
                ? { type: 'toolCall', id: `fixture-${marker}`, name: 'fixture_dialog', arguments: {} }
                : {
                    type: 'toolCall',
                    id: `fixture-${marker}`,
                    name: 'ask_user_question',
                    arguments: {
                      questions: [
                        {
                          question: `ASKQ-${marker}?`,
                          header: 'Fixture',
                          options: [
                            { label: `yes-${marker}`, description: 'first' },
                            { label: 'no', description: 'second' },
                          ],
                        },
                      ],
                    },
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
