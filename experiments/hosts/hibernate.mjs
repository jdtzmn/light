// Candidate C: what a hibernated dedicated host costs to wake. Each round napps an idle host with
// LIGHT_NAP=hibernate, waits for it to exit, then relaunches it with the same args (which name the
// session file) and times the relaunch, against a plain nap/wake of a live host.
//   node hibernate.mjs [--rounds 10]
import { performance } from 'node:perf_hooks';
import { createSandbox, eventually } from '../../tests/harness/sandbox.mjs';
import { connected, has, launch, memory, typeAndSubmit } from '../../host/test/helpers.mjs';

const index = process.argv.indexOf('--rounds');
const rounds = index === -1 ? 10 : Number(process.argv[index + 1]);
const mib = bytes => Number((bytes / 1024 ** 2).toFixed(1));
const stats = samples => {
  samples = [...samples].sort((a, b) => a - b);
  const pick = q => Number(samples[Math.min(samples.length - 1, Math.floor(q * samples.length))].toFixed(0));
  return { p50: pick(0.5), p99: pick(0.99), max: pick(1) };
};
const ready = tty => tty.waitForScreen('fixture ready', screen => has(screen, 'FIXTURE-READY'), { ms: 60000 });

for (const [transcript, bytes] of [['empty', 0], ['2m', 2 * 1024 * 1024]]) {
  const sandbox = createSandbox();
  const slot = sandbox.session('hibernate', { bytes });
  slot.env.LIGHT_NAP = 'hibernate';
  const exits = [], firstPaint = [], readyAt = [], controlAt = [], plainWake = [];
  let live = launch(slot), footprint;
  try {
    await ready(live.tty);
    await connected(live);
    await typeAndSubmit(live.tty, 'fixture fast LAST');
    await live.tty.waitForScreen('answer', screen => has(screen, 'LAST-complete'));
    for (let round = 0; round < rounds; round++) {
      await eventually('idle', async () => (await live.request('status')).activity === 'idle' || undefined);
      footprint ??= memory(live.tty.pid).footprint;
      let start = performance.now();
      const reply = await live.request('nap');
      if (reply.renderer !== 'hibernated') throw new Error(`did not hibernate: ${JSON.stringify(reply)}`);
      await live.tty.waitForExit({ ms: 10000 });
      exits.push(performance.now() - start);
      await live.tty.dispose();

      // Relaunch: the broker would spawn the same command on a fresh PTY and attach the client.
      start = performance.now();
      live = launch(slot);
      await eventually('first output', () => live.tty.output() > 0 || undefined, { ms: 30000 });
      firstPaint.push(performance.now() - start);
      await live.tty.waitForScreen('transcript', screen => has(screen, 'LAST-complete'), { ms: 30000 });
      readyAt.push(performance.now() - start);
      await connected(live);
      controlAt.push(performance.now() - start);
    }
    // The same host napped and woken without exiting, for comparison.
    slot.env.LIGHT_NAP = '';
    await live.request('quit');
    await live.tty.waitForExit({ ms: 10000 });
    await live.tty.dispose();
    live = launch(slot);
    await ready(live.tty);
    await connected(live);
    for (let round = 0; round < rounds; round++) {
      await live.request('nap');
      live.tty.clearLocal();
      const start = performance.now();
      await live.request('wake');
      await live.tty.waitForScreen('transcript', screen => has(screen, 'LAST-complete'), { ms: 30000 });
      plainWake.push(performance.now() - start);
    }
  } finally {
    await live.tty.dispose();
    sandbox.dispose();
  }
  console.log(JSON.stringify({
    transcript, awakeFootprint: mib(footprint), hibernatedFootprint: 0,
    napToExit: stats(exits), relaunchFirstOutput: stats(firstPaint), relaunchTranscriptPainted: stats(readyAt),
    relaunchControlReady: stats(controlAt), plainWakeRepaint: stats(plainWake),
  }));
}
