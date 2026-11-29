import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RemoteDef } from '../../manifest/types.js';
import type { GateProcessRunner, ProcessOutcome } from '../../workflow/gates/run.js';
import { headlessExecArgs } from '../docker/dockerRunArgs.js';
import { fakeSshProcess } from './fakeSshProcess.js';
import { sshDockerGateProcess, sshDockerGateScript } from './sshDockerGate.js';
import { createSshGateRegistry, sshGateKey } from './sshGateRegistry.js';
import { addKillPending, hasKillPending, readSshPending } from './sshPending.js';

const REMOTE: RemoteDef = { host: 'fake.example.com', user: 'karst', mode: 'docker', remoteDir: '/srv/karst' };
const CONTROL = '/tmp/karst-ssh-0/';
const WS = '/srv/karst/karst-abcdef12-7-opencode';
const RUN_ID = 'abcd1234';
const EXIT_READ = 'karst-ssh-gate-exit';
const CONTAINER = 'karst-abcdef12-7-opencode';
const DOCKER_EXEC = ['exec', '--interactive', '--workdir', '/work/repo', CONTAINER, 'sh', '-c', 'npm test'];

type Ssh = ReturnType<typeof fakeSshProcess>;

/** Decode the ONE quoting layer of `sshArgv` (`sh -c '<script>'`). */
function scriptOf(args: readonly string[]): string {
  return (args.at(-1) ?? '').replace(/^sh -c '/s, '').replace(/'$/s, '').split(`'\\''`).join("'");
}

function makeGate(ssh: Ssh, over: Partial<Parameters<typeof sshDockerGateProcess>[0]> & { readonly gateProcess?: GateProcessRunner; readonly newRunId?: () => string } = {}) {
  return sshDockerGateProcess({
    ssh, sshBin: 'ssh', remote: REMOTE, remoteName: 'devbox', controlDir: CONTROL,
    workspace: WS, hostWorktreePath: '/wt',
    newRunId: over.newRunId ?? (() => RUN_ID),
    gateProcess: over.gateProcess ?? (async (): Promise<ProcessOutcome> => ({ kind: 'completed', exitCode: 0, output: '' })),
    ...over,
  });
}

type Recorded = { readonly command: string; readonly args: readonly string[] };

describe('sshDockerGateProcess', () => {
  it('a >1 MiB gate that exits 255 reads 255 from <ws>/gates/<runId>.exit, never from the output head', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { stdout: `${RUN_ID}:255\n` } });
    const noise = 'x'.repeat(2 * 1024 * 1024);
    const recorded: Recorded[] = [];
    const gateProcess: GateProcessRunner = async (command, args, _cwd, opts) => {
      recorded.push({ command, args });
      opts?.onOutput?.({ stream: 'stdout', text: noise });
      opts?.onOutput?.({ stream: 'stderr', text: noise });
      return { kind: 'completed', exitCode: 255, output: noise.slice(0, 4000) };
    };
    const outcome = await makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt');
    expect(outcome).toMatchObject({ kind: 'completed', exitCode: 255 });
    // The exit file is the only record that survived the truncation.
    expect(ssh.calls).toHaveLength(1);
    expect(scriptOf(ssh.calls[0]!.args)).toContain('# karst-ssh-gate-exit');
    expect(ssh.calls[0]!.opts?.maxStdoutBytes).toBe(4 * 1024);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.command).toBe('ssh');
  });

  it('runs the docker argv on the remote and records the exit OUTSIDE the container (no gates bind mount)', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    const recorded: Recorded[] = [];
    const gateProcess: GateProcessRunner = async (command, args) => {
      recorded.push({ command, args });
      return { kind: 'completed', exitCode: 0, output: '' };
    };
    await expect(makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt')).resolves.toMatchObject({
      kind: 'completed', exitCode: 0,
    });
    const script = scriptOf(recorded[0]!.args);
    expect(script.startsWith('# karst-ssh-docker-gate')).toBe(true);
    expect(script).toContain(`mkdir -p -m 700 '${WS}/gates'`);
    expect(script).toContain(`docker 'exec' '--interactive' '--workdir' '/work/repo' '${CONTAINER}'`);
    expect(script).toContain(`'${WS}/gates/${RUN_ID}.exit'`);
    expect(script).toContain('KARST_GATE_EXIT=');
    expect(script).toContain('exit $rc');
    // The gate dir is a HOST-side path: it is never mounted into the container.
    expect(script).not.toContain('--mount');
    expect(script).not.toContain(`${WS}/gates:`);
  });

  it('falls back to the LAST stderr marker when the exit file is gone, even after >1 MiB of stderr', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { code: 3 } });
    const noise = 'y'.repeat(2 * 1024 * 1024);
    const gateProcess: GateProcessRunner = async (_command, _args, _cwd, opts) => {
      opts?.onOutput?.({ stream: 'stderr', text: noise });
      opts?.onOutput?.({ stream: 'stderr', text: `\nKARST_GATE_EXIT=${RUN_ID}:3\n` });
      return { kind: 'completed', exitCode: 3, output: noise.slice(0, 2000) };
    };
    await expect(makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt')).resolves.toMatchObject({
      kind: 'completed', exitCode: 3,
    });
  });

  it('a marker of ANOTHER run id is ignored (a late line from a previous gate is not this verdict)', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { code: 3 } });
    const gateProcess: GateProcessRunner = async (_command, _args, _cwd, opts) => {
      opts?.onOutput?.({ stream: 'stderr', text: `\nKARST_GATE_EXIT=deadbeef:0\n` });
      return { kind: 'completed', exitCode: 1, output: '' };
    };
    await expect(makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt')).resolves.toMatchObject({ kind: 'spawnFailed' });
  });

  it('exit 255 with neither an exit file nor a marker is a transport failure: spawnFailed, no verdict', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { code: 3 } });
    const gateProcess: GateProcessRunner = async (): Promise<ProcessOutcome> => ({ kind: 'completed', exitCode: 255, output: 'Connection closed\n' });
    const outcome = await makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt');
    expect(outcome.kind).toBe('spawnFailed');
    if (outcome.kind === 'spawnFailed') expect(outcome.message).toContain('ssh transport failed');
  });

  it('a record the local exit contradicts is no verdict (confirmRecord)', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    const gateProcess: GateProcessRunner = async (): Promise<ProcessOutcome> => ({ kind: 'completed', exitCode: 1, output: '' });
    const outcome = await makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt');
    expect(outcome.kind).toBe('spawnFailed');
    if (outcome.kind === 'spawnFailed') expect(outcome.message).toContain('the gate record says 0, but the gate wrapper exited 1');
  });

  it('an unreadable exit file (transport) still uses the stderr marker', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { code: 255, transport: true } });
    const gateProcess: GateProcessRunner = async (_command, _args, _cwd, opts) => {
      opts?.onOutput?.({ stream: 'stderr', text: `\nKARST_GATE_EXIT=${RUN_ID}:7\n` });
      return { kind: 'completed', exitCode: 7, output: '' };
    };
    await expect(makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt')).resolves.toMatchObject({
      kind: 'completed', exitCode: 7,
    });
  });

  it('a transport-flagged read is never trusted, even when it carries code 0 and a record', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { code: 0, transport: true, stdout: `${RUN_ID}:0\n` } });
    const gateProcess: GateProcessRunner = async (_command, _args, _cwd, opts) => {
      opts?.onOutput?.({ stream: 'stderr', text: `\nKARST_GATE_EXIT=${RUN_ID}:4\n` });
      return { kind: 'completed', exitCode: 4, output: '' };
    };
    // The exit file's `0` cannot confirm the local 4; the marker can.
    await expect(makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt')).resolves.toMatchObject({
      kind: 'completed', exitCode: 4,
    });
  });

  it('returns a timeout and an abort as they are: createDockerSessionRunner killed the container already', async () => {
    const ssh = fakeSshProcess();
    const timedOut: ProcessOutcome = { kind: 'timedOut', output: 'timeout' };
    const gateProcess: GateProcessRunner = async () => timedOut;
    await expect(makeGate(ssh, { gateProcess })('docker', DOCKER_EXEC, '/wt')).resolves.toEqual(timedOut);
    const aborted: ProcessOutcome = { kind: 'aborted', output: 'stopped' };
    await expect(makeGate(ssh, { gateProcess: async () => aborted })('docker', DOCKER_EXEC, '/wt')).resolves.toEqual(aborted);
    // No exit-file read: there is no verdict to collect.
    expect(ssh.calls).toHaveLength(0);
  });

  it('refuses a non-docker command before spawning anything', async () => {
    const ssh = fakeSshProcess();
    const recorded: Recorded[] = [];
    const outcome = await makeGate(ssh, {
      gateProcess: async (command, args) => {
        recorded.push({ command, args });
        return { kind: 'completed', exitCode: 0, output: '' };
      },
    })('git', ['status'], '/wt');
    expect(outcome).toMatchObject({ kind: 'spawnFailed' });
    if (outcome.kind === 'spawnFailed') expect(outcome.message).toBe('ssh docker gate: refusing non-docker command "git"');
    expect(recorded).toHaveLength(0);
    expect(ssh.calls).toHaveLength(0);
  });
});

describe('sshDockerGateScript', () => {
  it('keeps the wrapper outside the container and always writes both records', () => {
    const script = sshDockerGateScript(WS, RUN_ID, ['exec', CONTAINER, 'sh', '-c', 'true']);
    expect(script.split('\n')[0]).toBe('# karst-ssh-docker-gate');
    expect(script).toContain(`mkdir -p -m 700 '${WS}/gates'`);
    expect(script).toContain(`docker 'exec' '${CONTAINER}' 'sh' '-c' 'true'`);
    expect(script).toContain(`printf '%s:%s\\n' '${RUN_ID}' "$rc" > '${WS}/gates/${RUN_ID}.exit'`);
    expect(script).toContain(`printf '\\nKARST_GATE_EXIT=%s:%s\\n' '${RUN_ID}' "$rc" >&2`);
    expect(script.trimEnd().endsWith('exit $rc')).toBe(true);
  });

  it('quotes every docker argument (a gate command with quotes survives the two quoting layers)', () => {
    const script = sshDockerGateScript(WS, RUN_ID, ['run', '--rm', '--name', 'n', 'sh', '-c', `echo "it's $HOME"`]);
    expect(script).toContain(`docker 'run' '--rm' '--name' 'n' 'sh' '-c' 'echo "it'\\''s $HOME"'`);
  });
});

describe('sshDockerGateProcess: kill-pending retry (D830, part C)', () => {
  const KEY = sshGateKey('devbox', CONTAINER);
  const RETRY = 'karst-ssh-docker-kill-retry';

  function pendingDir(): string {
    return mkdtempSync(join(tmpdir(), 'karst-ssh-kill-pending-'));
  }

  it('retries the pending kill INSIDE the container first, then runs the gate and clears the mark', async () => {
    const dir = pendingDir();
    await addKillPending(dir, KEY);
    const ssh = fakeSshProcess({ [RETRY]: { code: 0 }, [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    const recorded: Recorded[] = [];
    const gateProcess: GateProcessRunner = async (command, args) => {
      recorded.push({ command, args });
      return { kind: 'completed', exitCode: 0, output: '' };
    };
    await expect(makeGate(ssh, { gateProcess, pendingDir: dir, container: CONTAINER, registryKey: KEY })('docker', DOCKER_EXEC, '/wt'))
      .resolves.toMatchObject({ kind: 'completed', exitCode: 0 });
    const retry = ssh.calls.map((c) => scriptOf(c.args)).find((s) => s.includes(`# ${RETRY}`))!;
    expect(retry).toContain('docker \'exec\'');
    expect(retry).toContain('for f in /tmp/karst-run-*.pid');
    expect(retry).toContain('kill -KILL "$p"');
    // The retry is the FIRST remote call: no gate ran before the kill was retried.
    expect(ssh.calls[0]!.args.join(' ')).toContain(RETRY);
    expect(hasKillPending(readSshPending(dir), KEY)).toBe(false);
    expect(recorded).toHaveLength(1);
  });

  it('never kills a run id the registry reports live (the other lane of the ticket)', async () => {
    const dir = pendingDir();
    await addKillPending(dir, KEY);
    const registry = createSshGateRegistry();
    registry.add(KEY, RUN_ID);
    const ssh = fakeSshProcess({ [RETRY]: { code: 0 }, [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    await makeGate(ssh, { pendingDir: dir, container: CONTAINER, registry, registryKey: KEY })('docker', DOCKER_EXEC, '/wt');
    const retry = ssh.calls.map((c) => scriptOf(c.args)).find((s) => s.includes(`# ${RETRY}`))!;
    expect(retry).toContain('set --');
    expect(retry).toContain(RUN_ID);
    expect(retry).toContain(`[ "$skip" = 1 ] && continue`);
  });

  it('a running docker exec gate keeps its pid-file run id live, so the other lane retry never kills it', async () => {
    const dir = pendingDir();
    const registry = createSshGateRegistry();
    const PID_ID = 'abcdef99';
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    const gateProcess: GateProcessRunner = async () => {
      started();
      await new Promise<void>((r) => { release = r; });
      return { kind: 'completed', exitCode: 0, output: '' };
    };
    const ssh = fakeSshProcess({ [RETRY]: { code: 0 }, [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    const laneA = makeGate(ssh, { gateProcess, registry, registryKey: KEY })('docker', headlessExecArgs(CONTAINER, PID_ID, 'npm', ['test']), '/wt');
    await running;
    expect([...registry.live(KEY)].sort()).toEqual([RUN_ID, PID_ID].sort());
    await addKillPending(dir, KEY);
    await makeGate(ssh, { pendingDir: dir, container: CONTAINER, registry, registryKey: KEY, newRunId: () => 'b0b0b0b1' })('docker', DOCKER_EXEC, '/wt');
    const retry = ssh.calls.map((c) => scriptOf(c.args)).find((s) => s.includes(`# ${RETRY}`))!;
    expect(retry).toContain(PID_ID);
    release();
    await expect(laneA).resolves.toMatchObject({ kind: 'completed', exitCode: 0 });
    expect([...registry.live(KEY)]).toEqual([]);
  });

  it('a pid-file run id the retry would refuse (not hex) is not registered; only the gate run id is', async () => {
    const registry = createSshGateRegistry();
    const seen: string[][] = [];
    const gateProcess: GateProcessRunner = async () => {
      seen.push([...registry.live(KEY)]);
      return { kind: 'completed', exitCode: 0, output: '' };
    };
    const ssh = fakeSshProcess({ [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    await makeGate(ssh, { gateProcess, registry, registryKey: KEY })('docker', headlessExecArgs(CONTAINER, 'r1', 'npm', ['test']), '/wt');
    expect(seen).toEqual([[RUN_ID]]);
  });

  it('a retry that cannot kill refuses the gate: earlier gate may still run, nothing starts', async () => {
    const dir = pendingDir();
    await addKillPending(dir, KEY);
    const ssh = fakeSshProcess({ [RETRY]: { code: 1, stderr: 'still alive' } });
    const recorded: Recorded[] = [];
    const gateProcess: GateProcessRunner = async (command, args) => {
      recorded.push({ command, args });
      return { kind: 'completed', exitCode: 0, output: '' };
    };
    const outcome = await makeGate(ssh, { gateProcess, pendingDir: dir, container: CONTAINER, registryKey: KEY })('docker', DOCKER_EXEC, '/wt');
    expect(outcome).toMatchObject({ kind: 'spawnFailed', message: 'ssh remote devbox: earlier gate may still run' });
    expect(recorded).toHaveLength(0);
    // The mark stays, so the next gate retries it again.
    expect(hasKillPending(readSshPending(dir), KEY)).toBe(true);
    expect(ssh.calls.some((c) => scriptOf(c.args).startsWith('# karst-ssh-gate-exit'))).toBe(false);
  });

  it('an unreachable remote at the retry refuses the gate too', async () => {
    const dir = pendingDir();
    await addKillPending(dir, KEY);
    const ssh = fakeSshProcess({ [RETRY]: { code: 255, transport: true, stderr: 'connection refused' } });
    const outcome = await makeGate(ssh, { pendingDir: dir, container: CONTAINER, registryKey: KEY })('docker', DOCKER_EXEC, '/wt');
    expect(outcome).toMatchObject({ kind: 'spawnFailed', message: 'ssh remote devbox: earlier gate may still run' });
    expect(hasKillPending(readSshPending(dir), KEY)).toBe(true);
  });

  it('a container that is gone leaves nothing to kill: the mark drops and the gate runs', async () => {
    const dir = pendingDir();
    await addKillPending(dir, KEY);
    const ssh = fakeSshProcess({
      [RETRY]: { code: 1, stderr: `Error response from daemon: No such container: ${CONTAINER}` },
      [EXIT_READ]: { stdout: `${RUN_ID}:0\n` },
    });
    await expect(makeGate(ssh, { pendingDir: dir, container: CONTAINER, registryKey: KEY })('docker', DOCKER_EXEC, '/wt'))
      .resolves.toMatchObject({ kind: 'completed', exitCode: 0 });
    expect(hasKillPending(readSshPending(dir), KEY)).toBe(false);
  });

  it('no mark: no retry call at all', async () => {
    const ssh = fakeSshProcess({ [EXIT_READ]: { stdout: `${RUN_ID}:0\n` } });
    await makeGate(ssh, { pendingDir: pendingDir(), container: CONTAINER, registryKey: KEY })('docker', DOCKER_EXEC, '/wt');
    expect(ssh.calls).toHaveLength(1);
    expect(scriptOf(ssh.calls[0]!.args).startsWith('# karst-ssh-gate-exit')).toBe(true);
  });
});
