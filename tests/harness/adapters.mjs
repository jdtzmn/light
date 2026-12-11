import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { eventually, hostScripts, repo, stockPi } from './sandbox.mjs';
import { terminal } from './terminal.mjs';

const exec = promisify(execFile);

// napMs is the quiet period a pane waits before it naps (LIGHT_NAP_IDLE_MS); without one panes never nap, so a
// scenario that does not look at napping sees none.
export async function createAdapter(target, sandbox, diagnostics, cleanup, { napMs } = {}) {
  function start(label, command, args, slot) {
    const tty = terminal(command, args, slot);
    diagnostics.terminals.push({ label, tty });
    cleanup.push(() => tty.dispose());
    return tty;
  }
  async function assertExit(tty) {
    assert.deepEqual(await tty.waitForExit(), { exitCode: 0, signal: 0 });
  }
  const quit = async live => {
    live.tty.write('/quit\r');
    await assertExit(live.tty);
  };
  if (target === 'stock') {
    return {
      open: (slot, label) => ({ tty: start(label, process.execPath, [stockPi, ...slot.args], slot) }),
      quit,
    };
  }
  assert.equal(target, 'light');
  const light = resolve(process.env.LIGHT_TEST_LIGHT ?? resolve(repo, 'target/debug/light'));
  const lightd = resolve(process.env.LIGHT_TEST_LIGHTD ?? resolve(repo, 'target/debug/lightd'));
  assert.ok(existsSync(light) && existsSync(lightd), `build both binaries first: ${light}, ${lightd}`);
  // Unset is lightd's default, shared; set dedicated or worker for the others. light warns when it asks for another
  // model than lightd runs.
  const model = process.env.LIGHT_HOST_MODEL ? { LIGHT_HOST_MODEL: process.env.LIGHT_HOST_MODEL } : {};
  const env = {
    ...sandbox.env,
    LIGHT_NODE: process.execPath,
    ...hostScripts,
    LIGHT_PI_HOST: resolve(process.env.LIGHT_PI_HOST ?? hostScripts.LIGHT_PI_HOST),
    ...model,
    ...(napMs ? { LIGHT_NAP_IDLE_MS: String(napMs) } : { LIGHT_NAP_ENABLED: 'false' }),
  };
  const daemon = spawn(lightd, [], { env, cwd: sandbox.root, stdio: ['ignore', 'pipe', 'pipe'] });
  let brokerOutput = '',
    brokerExit,
    brokerError;
  const capture = data => {
    brokerOutput = (brokerOutput + data).slice(-16_384);
  };
  daemon.stdout.on('data', capture);
  daemon.stderr.on('data', capture);
  daemon.on('error', error => {
    brokerError = error;
  });
  daemon.on('close', (code, signal) => {
    brokerExit = { code, signal };
  });
  diagnostics.broker = () => ({ output: brokerOutput, exit: brokerExit, error: brokerError?.message });
  cleanup.push(async () => {
    if (brokerExit) return;
    daemon.kill('SIGTERM');
    try {
      await eventually('broker cleanup', () => brokerExit, { ms: 7000 });
    } catch {
      daemon.kill('SIGKILL');
      await eventually('forced broker cleanup', () => brokerExit);
    }
  });
  await eventually('private broker socket', () => {
    if (brokerError) throw brokerError;
    if (brokerExit) throw new Error(`broker exited: ${JSON.stringify(diagnostics.broker())}`);
    return existsSync(sandbox.socket);
  });
  const command = async (...args) => {
    const { stdout, stderr } = await exec(light, args, {
      env,
      cwd: sandbox.root,
      timeout: 5000,
      maxBuffer: 128 * 1024,
    });
    diagnostics.commands.push({ args, stdout, stderr });
    return stdout.trim();
  };
  const list = async () => {
    const value = JSON.parse(await command('ls', '--json'));
    return Array.isArray(value) ? value : value.sessions;
  };
  const status = async live => JSON.parse(await command('status', live.id));
  const waitStatus = (live, description, predicate) =>
    eventually(`${live.label}: ${description}`, async () => predicate(await status(live)), {
      ms: 15000,
      diagnostic: () => JSON.stringify(diagnostics.commands.at(-1)),
    });
  const assertNapped = live =>
    waitStatus(live, 'renderer napped', value => value.view === 'napped' || value.renderer === 'napped');
  const phase = value => value.activity ?? value.agent ?? value.phase;
  return {
    async open(slot, label) {
      const before = new Set((await list()).map(item => item.id));
      const tty = start(label, light, slot.args, { ...slot, env: { ...slot.env, ...model } });
      const item = await eventually(`${label}: unique light slot`, async () =>
        (await list()).find(entry => !before.has(entry.id)),
      );
      assert.ok(item.id, 'new slot has an ID');
      cleanup.push(async () => {
        if (!brokerExit && (await list()).some(entry => entry.id === item.id)) await command('kill', item.id);
      });
      return { id: item.id, tty, slot, label };
    },
    async quit(live) {
      try {
        await quit(live);
      } catch (error) {
        // Record who is still running: the broker's slot and the host process tree.
        const host = (await list().catch(() => []))[0]?.hostPid;
        const { stdout } = await exec('ps', ['-A', '-o', 'pid,ppid,stat,wchan,command']).catch(() => ({ stdout: '' }));
        // Pi retitles its process, so match the host by pid rather than by command.
        const tree = stdout
          .split('\n')
          .filter(line => /light/.test(line) || (host && line.trim().split(/\s+/).slice(0, 2).includes(String(host))));
        diagnostics.commands.push({ args: ['ps', String(host)], stdout: tree.join('\n') });
        if (host) {
          const sample = await exec('sample', [String(host), '1']).catch(error => ({ stdout: String(error) }));
          diagnostics.commands.push({ args: ['sample', String(host)], stdout: sample.stdout.slice(0, 20000) });
        }
        throw error;
      }
      await eventually(
        `${live.label}: removed slot after /quit`,
        async () => !(await list()).some(entry => entry.id === live.id),
      );
    },
    // Naps by itself once the pane has been quiet for napMs; a blur does nothing.
    async nap(live) {
      await assertNapped(live);
    },
    assertNapped,
    command,
    // A key is input, so it wakes the pane; Escape does nothing in an idle editor.
    async wake(live) {
      live.tty.write('\x1b');
      await waitStatus(live, 'renderer awake', value => value.view === 'awake' || value.renderer === 'awake');
    },
    assertAwake: live =>
      waitStatus(live, 'renderer awake', value => value.view === 'awake' || value.renderer === 'awake'),
    assertBlocked: live => waitStatus(live, 'dialog blocked', value => phase(value) === 'blocked'),
    assertNotBlocked: live =>
      waitStatus(live, 'dialog no longer blocked', value => !!phase(value) && phase(value) !== 'blocked'),
  };
}
