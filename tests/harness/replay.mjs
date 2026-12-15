import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAdapter } from './adapters.mjs';
import { createSandbox, pins } from './sandbox.mjs';
import { geometry } from './terminal.mjs';
import { scenarios as parity } from '../scenarios/parity.mjs';
import { screenScenarios } from '../scenarios/screens.mjs';

const scenarios = { ...parity, ...screenScenarios };
const harness = fileURLToPath(new URL('.', import.meta.url));

// The Node the run must use: the pin, unless the caller says which Node it set up (LIGHT_TEST_NODE, an exact version
// like CI's Node 24 leg's or a major like "24"). Either way a different Node fails, so a wrong binary cannot pass.
function assertExpectedNode() {
  const expected = process.env.LIGHT_TEST_NODE || pins.node;
  const actual = process.versions.node;
  assert.ok(actual === expected || actual.startsWith(`${expected}.`), `use Node ${expected}, not ${actual}`);
}

const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

async function run(name, target, seed, profile, stock) {
  const sandbox = createSandbox({ seed, profile });
  const cleanup = [sandbox.dispose];
  const diagnostics = { commands: [], terminals: [], slots: [] };
  const { session } = sandbox;
  sandbox.session = (...args) => {
    const slot = session(...args);
    diagnostics.slots.push({ label: args[0], slot });
    return slot;
  };
  let failure;
  try {
    assertExpectedNode();
    const adapter = await createAdapter(target, sandbox, diagnostics, cleanup, { napMs: scenarios[name].napMs });
    const actual = await scenarios[name](sandbox, adapter);
    if (stock)
      assert.deepEqual(actual, stock, 'final screen cells / normalized JSONL differ from uninterrupted stock Pi');
    return actual;
  } catch (error) {
    failure = error;
    const directory = join(harness, 'artifacts');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const artifact = join(mkdtempSync(join(directory, `${name}-${target}-`)), 'failure.json');
    const command = [process.execPath, join(harness, 'replay.mjs'), name, stock ? 'both' : target, seed, profile]
      .map(quote)
      .join(' ');
    const terminals = diagnostics.terminals.map(({ label, tty }) => ({ label, ...tty.trace() }));
    const slots = diagnostics.slots.map(({ label, slot }) => ({
      label,
      historyPath: slot.historyPath,
      events: slot.events(),
    }));
    writeFileSync(
      artifact,
      JSON.stringify(
        {
          name,
          target,
          seed,
          profile,
          geometry,
          pins,
          command,
          error: error.stack,
          expected: error.expected,
          actual: error.actual,
          terminals,
          slots,
          commands: diagnostics.commands.slice(-40),
          broker: diagnostics.broker?.(),
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );
    error.message += `\nReplay: ${command}\nSynthetic artifact: ${artifact}`;
    throw error;
  } finally {
    const errors = [];
    for (const dispose of cleanup.reverse()) {
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length) {
      const error = new AggregateError(errors, 'harness cleanup failed');
      if (!failure) {
        // biome-ignore lint/correctness/noUnsafeFinally: throws only when the body succeeded, so no failure is masked
        throw error;
      }
      console.error(error);
    }
  }
}

export async function replay(name, target = 'stock', seed = 'parity-1', profile = 'fullscreen') {
  if (!Object.hasOwn(scenarios, name)) throw new Error(`Unknown scenario: ${name}`);
  if (target === 'both') {
    const stock = await run(name, 'stock', seed, profile);
    return run(name, 'light', seed, profile, stock);
  }
  if (target !== 'stock' && target !== 'light') throw new Error(`Unknown target: ${target}`);
  return run(name, target, seed, profile);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await replay(...process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
