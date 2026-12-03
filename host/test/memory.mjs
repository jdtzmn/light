// Measures one host awake vs napped after a long transcript: node test/memory.mjs [turns]
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { connected, has, launch, memory, typeAndSubmit } from './helpers.mjs';

const turns = Number(process.argv[2] ?? 8);
const settle = () => new Promise(resolve => setTimeout(resolve, 3000));
const mib = bytes => (bytes / 1024 ** 2).toFixed(1);

const sandbox = createSandbox();
const slot = sandbox.session('memory');
const live = launch(slot);
try {
  await live.tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 15000 });
  await connected(live);
  for (let turn = 0; turn < turns; turn++) {
    await typeAndSubmit(live.tty, `fixture long L${turn}`);
    await slot.waitForProviderEvent(event => event.type === 'completed' && event.marker === `L${turn}`, `L${turn}`, {
      ms: 30000,
    });
    await eventually('idle', async () => (await live.request('status')).activity === 'idle' || undefined, {
      ms: 30000,
    });
  }
  const samples = [];
  const sample = async label => {
    await settle();
    samples.push({ label, ...memory(live.tty.pid) });
  };
  await sample('awake');
  // Baseline for napping: how far V8's own memory reducer shrinks an idle awake host.
  await new Promise(resolve => setTimeout(resolve, 60000));
  await sample('awake idle 60s');
  await live.request('nap');
  await sample('napped');
  await live.request('wake');
  await live.tty.waitForScreen('woke', screen => has(screen, `L${turns - 1}-complete`));
  await sample('awake after wake');
  await live.request('nap');
  await sample('napped again');
  console.log(`transcript: ${turns} x fixture long (~${turns * 256} KiB)`);
  for (const { label, rss, footprint } of samples)
    console.log(`${label.padEnd(18)} rss ${mib(rss)} MiB  phys_footprint ${mib(footprint)} MiB`);
} finally {
  await live.tty.dispose();
  sandbox.dispose();
}
