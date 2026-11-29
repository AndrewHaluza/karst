import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeDockerProcess } from '../../agent/docker/fakeDockerProcess.js';
import { dockerNames } from '../../agent/docker/dockerNames.js';
import { fakeSbxProcess } from '../../agent/sbx/fakeSbxProcess.js';
import { sbxName } from '../../agent/sbx/sbxName.js';
import { startSandboxService } from '../../agent/sandboxServices.js';
import type { Manifest } from '../../manifest/types.js';
import { openStore } from '../../store/db.js';
import { createTicket, updateTicketFields } from '../../store/tickets.js';
import type { TicketPlacement } from '../../store/placement.js';
import {
  reattachTicketSandbox, resolveTicketSandbox, ticketGateProcess, ticketKillContextOf, ticketRemoteStopOf, ticketSandboxContext, ticketSandboxRunner, type TicketSandboxDeps,
} from './sandboxTicketOps.js';
import { onceByMessage } from './sandboxSetupOp.js';
import { fakeSshProcess, type FakeSshProcess } from '../../agent/ssh/fakeSshProcess.js';
import { FAKE_DOCKER_REMOTE, FAKE_INSTALL_ID, fakeSshDockerRunnerDeps, fakeSshPlacement, fakeSshRunnerDeps, fakeTrustDir } from './fakeSshRunnerDeps.js';
import { remoteTrustKey } from '../../agent/ssh/remoteTrust.js';
import { sshProjectPrefix } from '../../agent/ssh/sshNames.js';
import type { RemoteDef } from '../../manifest/types.js';
import { SSH_DEPS_MISSING } from './sshRunnerFor.js';
import { fakeTunnels } from '../../agent/ssh/fakeTunnels.js';

vi.mock('../../workflow/gates/run.js', async (orig) => ({
  ...(await orig<typeof import('../../workflow/gates/run.js')>()),
  runProcess: vi.fn(() => Promise.resolve({ kind: 'completed', exitCode: 0, output: 'host' })),
}));

const SBX = sbxName({ projectRoot: '/p', ticketId: 7, core: 'claude' });
const bridge = { dir: '/g/events/7', runDir: '/karst-bridge/7' } as never;

function deps(over: Partial<TicketSandboxDeps> = {}): TicketSandboxDeps {
  return { backends: () => ({ claude: 'sbx', codex: 'sbx' }), projectRoot: () => '/p', coreOf: () => 'claude', sandboxLimits: () => ({ workers: false }), ...over };
}

describe('ticketSandboxRunner (arch:AC-32)', () => {
  it('sbx hosts claude/codex only; docker hosts opencode/opencode2 only; else undefined', () => {
    expect(ticketSandboxRunner(deps(), 7)).toMatchObject({ sandboxName: SBX, runner: { kind: 'sbx' } });
    expect(ticketSandboxRunner(deps({ coreOf: () => 'codex' }), 7)?.runner.kind).toBe('sbx');
    expect(ticketSandboxRunner(deps({ coreOf: () => 'opencode' }), 7)).toBeUndefined();
    expect(ticketSandboxRunner(deps({ backends: () => ({ opencode: 'docker', opencode2: 'docker' }), coreOf: () => 'opencode' }), 7)).toMatchObject({
      sandboxName: dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode' }).container, runner: { kind: 'docker' },
    });
    expect(ticketSandboxRunner(deps({ backends: () => ({ opencode: 'docker', opencode2: 'docker' }), coreOf: () => 'claude' }), 7)).toBeUndefined();
    expect(ticketSandboxRunner(deps({ backends: () => ({}) }), 7)).toBeUndefined();
    expect(ticketSandboxRunner(deps({ backends: () => undefined }), 7)).toBeUndefined();
    expect(ticketSandboxRunner(deps({ coreOf: () => null }), 7)).toBeUndefined();
  });

  it('an ssh placement without the ssh deps gets a refusing runner: gates refuse, never a host gate (D826)', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const ssh = fakeSshPlacement();
    const found = ticketSandboxRunner(deps({ placementOf: () => ssh }), 7);
    expect(found).toMatchObject({ runner: { kind: 'ssh' }, sandboxName: ssh.sandboxName });
    expect(ticketSandboxRunner(deps({ placementOf: () => ({ ...ssh, sandboxName: null }) }), 7)).toMatchObject({ runner: { kind: 'ssh' }, sandboxName: '' });
    expect(await found!.runner.runGate!('true', [], '/wt')).toMatchObject({ kind: 'spawnFailed', message: SSH_DEPS_MISSING });
    const gate = ticketGateProcess(deps({ placementOf: () => ssh }), 7);
    expect(await gate!('true', [], '/wt')).toMatchObject({ kind: 'spawnFailed', message: expect.stringContaining(SSH_DEPS_MISSING) });
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('exports the bridge as the gate evidence dir (sbx: host path, docker: mount path)', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    await ticketSandboxRunner(deps({ bridgeOf: () => bridge, proc: fakeSbxProcess() }), 7)!.runner.runGate!('true', [], '/wt');
    expect(vi.mocked(runProcess).mock.calls[0]![1]).toEqual(['exec', '--env', 'KARST_SANDBOX=1', '--env', 'KARST_EVIDENCE_DIR=/g/events/7', SBX, '--', 'true']);
    const proc = fakeDockerProcess({ 'docker container inspect': { stdout: 'true' } });
    await ticketSandboxRunner(deps({ backends: () => ({ opencode: 'docker', opencode2: 'docker' }), coreOf: () => 'opencode', bridgeOf: () => bridge, dockerProc: proc, platform: 'linux' }), 7)!
      .runner.runGate!('true', [], '/wt');
    expect(vi.mocked(runProcess).mock.calls[1]![1]).toContain('KARST_EVIDENCE_DIR=/karst-bridge/7');
    vi.mocked(runProcess).mockClear();
    await ticketSandboxRunner(deps({ proc: fakeSbxProcess() }), 7)!.runner.runGate!('true', [], '/wt');
    expect(vi.mocked(runProcess).mock.calls[0]![1]).toEqual(['exec', '--env', 'KARST_SANDBOX=1', SBX, '--', 'true']);
  });
});

describe('ticketSandboxContext', () => {
  it('only when the sandbox exists', async () => {
    const live = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` } });
    await expect(ticketSandboxContext(deps({ proc: live }), 7)).resolves.toMatchObject({ sandboxName: SBX });
    await expect(ticketSandboxContext(deps({ proc: fakeSbxProcess() }), 7)).resolves.toBeUndefined();
    await expect(ticketSandboxContext(deps({ backends: () => ({}) }), 7)).resolves.toBeUndefined();
  });
});

describe('ticketGateProcess', () => {
  it('is undefined for a core the backend does not host', () => {
    expect(ticketGateProcess(deps({ coreOf: () => 'agy' }), 7)).toBeUndefined();
  });

  it('runs inside the sandbox when it exists, else on the host', async () => {
    const debug = vi.fn();
    const live = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` }, 'sbx exec': { code: 0 } });
    const inside = ticketGateProcess(deps({ proc: live, debug }), 7)!;
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    await inside('npm', ['test'], '/wt');
    expect(vi.mocked(runProcess).mock.calls[0]!.slice(0, 2)).toEqual(['sbx', ['exec', '--env', 'KARST_SANDBOX=1', SBX, '--', 'npm', 'test']]);
    expect(debug).toHaveBeenCalledWith(`[gate] ticket 7: npm runs in sbx (${SBX})`);
    vi.mocked(runProcess).mockClear();
    const host = ticketGateProcess(deps({ proc: fakeSbxProcess(), debug }), 7)!;
    await expect(host('npm', ['test'], '/wt')).resolves.toMatchObject({ output: 'host' });
    expect(vi.mocked(runProcess).mock.calls[0]!.slice(0, 2)).toEqual(['npm', ['test']]);
    expect(debug).toHaveBeenCalledWith('[gate] ticket 7: npm runs on the host (no sandbox)');
  });
});

describe('ticketGateProcess resolves the sandbox from the listing (F4)', () => {
  const DOCKER = dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode2' }).container;
  const listed = (...boxes: Array<[string, string]>) => () => Promise.resolve(boxes.map(([core, name]) => ({
    runner: core === 'claude' || core === 'codex' ? 'sbx' as const : 'docker' as const, name, ticketId: 7, core, state: 'running' as const,
  })));
  const dockerDeps = (over: Partial<TicketSandboxDeps> = {}) => deps({
    backends: () => ({ opencode: 'docker', opencode2: 'docker' }), coreOf: () => null,
    dockerProc: fakeDockerProcess({ 'docker container inspect': { stdout: 'true' } }), platform: 'linux', ...over,
  });

  it('a null session provider still runs the gate in the listed docker sandbox, never on the host', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const gate = ticketGateProcess(dockerDeps({ inventory: listed(['opencode2', DOCKER]) }), 7)!;
    await gate('npm', ['test'], '/wt');
    expect(vi.mocked(runProcess).mock.calls[0]![0]).toBe('docker');
  });

  it('refuses the gate when the ticket has a sandbox but the backend config cannot run it (no host fallback)', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const gate = ticketGateProcess(dockerDeps({ backends: () => ({ claude: 'sbx' }), inventory: listed(['opencode2', DOCKER]) }), 7)!;
    await expect(gate('npm', ['test'], '/wt')).resolves.toMatchObject({ kind: 'spawnFailed', message: expect.stringContaining('never run on the host') });
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('with no sandbox listed and no provider the gate runs on the host (a host ticket)', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const gate = ticketGateProcess(dockerDeps({ inventory: listed() }), 7)!;
    await expect(gate('npm', ['test'], '/wt')).resolves.toMatchObject({ output: 'host' });
    expect(vi.mocked(runProcess).mock.calls[0]!.slice(0, 2)).toEqual(['npm', ['test']]);
  });

  it('with two sandboxes the one matching the session provider wins; the choice is logged', async () => {
    const debug = vi.fn();
    const d = deps({ backends: () => ({ claude: 'sbx', opencode2: 'docker' }), coreOf: () => 'claude', proc: fakeSbxProcess(), debug,
      inventory: listed(['claude', SBX], ['opencode2', DOCKER]) });
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    await ticketGateProcess(d, 7)!('npm', ['test'], '/wt');
    expect(vi.mocked(runProcess).mock.calls[0]!.slice(0, 2)).toEqual(['sbx', ['exec', '--env', 'KARST_SANDBOX=1', SBX, '--', 'npm', 'test']]);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('has 2 sandboxes'));
  });

  it('a failing listing falls back to the session provider and never throws', async () => {
    const d = deps({ proc: fakeSbxProcess(), inventory: () => Promise.reject(new Error('docker down')) });
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    await expect(ticketGateProcess(d, 7)!('npm', [], '/wt')).resolves.toBeDefined();
  });
});

describe('resolveTicketSandbox after a reload (null session provider, F4/Reattach)', () => {
  const DOCKER = dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode2' });
  const listing = (core: string, name: string) => () => Promise.resolve([{ runner: 'docker' as const, name, ticketId: 7, core, state: 'running' as const }]);

  it('builds the same docker runner (name, bridge evidence dir) the launch built', async () => {
    const d = deps({ backends: () => ({ opencode2: 'docker' }), coreOf: () => null, bridgeOf: () => bridge, inventory: listing('opencode2', DOCKER.container), platform: 'linux' });
    const { found, listed } = await resolveTicketSandbox(d, 7);
    expect(listed?.core).toBe('opencode2');
    expect(found).toMatchObject({ sandboxName: DOCKER.container, runner: { kind: 'docker', enforcesSandbox: true } });
    const launched = ticketSandboxRunner(deps({ backends: () => ({ opencode2: 'docker' }), coreOf: () => 'opencode2', bridgeOf: () => bridge, platform: 'linux' }), 7);
    expect(found!.sandboxName).toBe(launched!.sandboxName);
    expect(found!.runner.bridgeRunDir?.(bridge)).toBe(launched!.runner.bridgeRunDir?.(bridge));
  });

  it('sbx: the listed claude sandbox yields the sbx runner with the clone under the project dir', async () => {
    const listed = () => Promise.resolve([{ runner: 'sbx' as const, name: SBX, ticketId: 7, core: 'claude', state: 'running' as const }]);
    const { found } = await resolveTicketSandbox(deps({ coreOf: () => null, projectRoot: () => '/p/.karst/karst.yml', inventory: listed }), 7);
    expect(found?.runner.kind).toBe('sbx');
  });

  it('remembers the listed core so the sync readers (pointer channel, services) agree', async () => {
    const remember = vi.fn();
    await resolveTicketSandbox(deps({ backends: () => ({ opencode2: 'docker' }), coreOf: () => null, inventory: listing('opencode2', DOCKER.container), remember }), 7);
    expect(remember).toHaveBeenCalledWith(7, 'opencode2');
  });
});

describe('reattachTicketSandbox', () => {
  const manifest = { repositories: { db: { repoPath: '/r/db', service: { start: 'x', ports: [{ name: 'pg', default: 5432 }] } } } } as unknown as Manifest;

  it('is null without a sandbox', async () => {
    const store = openStore(':memory:');
    await expect(reattachTicketSandbox(deps({ proc: fakeSbxProcess() }), store, manifest, 7, () => Promise.resolve(true))).resolves.toBeNull();
  });

  it('allows the baseline ports, then republishes a missing mapping', async () => {
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO baseline_refs (ticket_id, repo) VALUES (7, 'db')").run();
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` }, [`sbx ports ${SBX}`]: { stdout: 'No published ports\n' } });
    const ctx = (await ticketSandboxContext(deps({ proc }), 7))!;
    await startSandboxService({
      store, runner: { ...ctx.runner, runGate: () => Promise.resolve({ kind: 'completed', exitCode: 0, output: '' }) },
      sandboxName: SBX, ticketId: 7, service: 'api', command: 'node', args: [], env: {}, worktree: '/wt', serviceCwd: '/wt',
      port: 4100, healthUrlFor: () => 'u', logPath: '/l', reallocate: () => Promise.resolve(1), waitHealthy: () => Promise.resolve(),
    });
    proc.calls.length = 0;
    const debug = vi.fn();
    await expect(reattachTicketSandbox(deps({ proc, debug }), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toEqual({ republished: ['api'], dropped: [] });
    const lines = proc.calls.map((c) => [c.command, ...c.args].join(' '));
    expect(lines).toContain(`sbx policy allow network --sandbox ${SBX} localhost:5432,host.docker.internal:5432`);
    expect(lines).toContain(`sbx ports ${SBX} --publish 127.0.0.1:4100:4100`);
    expect(debug).toHaveBeenCalledWith('[runtime] ticket 7: sandbox re-verify republished [api], dropped []');
  });

  it('logs and warns on a failed baseline allow and still re-verifies', async () => {
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO baseline_refs (ticket_id, repo) VALUES (7, 'db')").run();
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` }, 'sbx policy': { code: 1, stderr: 'nope' } });
    const debug = vi.fn();
    const warn = vi.fn();
    await expect(reattachTicketSandbox(deps({ proc, debug, warn }), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toEqual({ republished: [], dropped: [] });
    expect(debug).toHaveBeenCalledWith('[runtime] ticket 7: baseline allow failed: sbx policy allow failed: nope');
    expect(warn).toHaveBeenCalledWith('The sandbox of T7 cannot reach its baseline services on the host: sbx policy allow failed: nope');
  });

  it('a failed baseline allow with no warn seam still re-verifies', async () => {
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO baseline_refs (ticket_id, repo) VALUES (7, 'db')").run();
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` }, 'sbx policy': { code: 1, stderr: 'nope' } });
    await expect(reattachTicketSandbox(deps({ proc }), store, manifest, 7, () => Promise.resolve(true))).resolves.toEqual({ republished: [], dropped: [] });
  });

  it('warns once (deduped) when a sandboxed repo has a lockfile and no sandbox.setup; never without a sandbox', async () => {
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-1', title: 't' });
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch, base_ref, deps_mode) VALUES (1, 'db', '/wt/db', 'b', 'main', 'none')").run();
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${sbxName({ projectRoot: '/p', ticketId: 1, core: 'claude' })}\n` }, 'sbx exec': { code: 0 } });
    const warn = vi.fn();
    const once = onceByMessage(warn);
    await reattachTicketSandbox(deps({ proc, warn: once }), store, manifest, 1, () => Promise.resolve(true));
    await reattachTicketSandbox(deps({ proc, warn: once }), store, manifest, 1, () => Promise.resolve(true));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('sandbox repo db has a lockfile');
    expect(warn.mock.calls[0]![0]).toContain('`sandbox.setup: npm ci`');
    const host = vi.fn();
    await reattachTicketSandbox(deps({ proc: fakeSbxProcess(), warn: host }), store, manifest, 1, () => Promise.resolve(true));
    expect(host).not.toHaveBeenCalled();
  });

  it('logs nothing about re-verify when the sandbox cannot list', async () => {
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status, sandbox) VALUES (7, 'api', '127.0.0.1', 4100, 'running', ?)").run(`sbx:${SBX}:4100`);
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` }, [`sbx ports ${SBX}`]: { code: 1 } });
    const debug = vi.fn();
    await expect(reattachTicketSandbox(deps({ proc, debug }), store, manifest, 7, () => Promise.resolve(true))).resolves.toBeNull();
    expect(debug).not.toHaveBeenCalled();
  });
});

describe('scheduleSandboxReattach / withSandboxSpin / createTicketSandboxBindings', () => {
  const m = (agentBackend?: string) => ({ repositories: {}, agentBackends: agentBackend ? { claude: agentBackend } : undefined }) as unknown as Manifest;

  it('schedules nothing without deps, manifest or a sandbox backend', async () => {
    const { scheduleSandboxReattach } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const ok = () => Promise.resolve(true);
    expect(scheduleSandboxReattach(undefined, store, m('sbx'), 7, ok, vi.fn())).toBe(false);
    expect(scheduleSandboxReattach(deps(), store, undefined, 7, ok, vi.fn())).toBe(false);
    expect(scheduleSandboxReattach(deps(), store, m(), 7, ok, vi.fn())).toBe(false);
    expect(scheduleSandboxReattach(deps(), store, m('host'), 7, ok, vi.fn())).toBe(false);
  });

  it('re-verifies after the delay and reports a failure', async () => {
    vi.useFakeTimers();
    try {
      const { scheduleSandboxReattach, SANDBOX_REATTACH_DELAY_MS } = await import('./sandboxTicketOps.js');
      expect(SANDBOX_REATTACH_DELAY_MS).toBe(15_000);
      const store = openStore(':memory:');
      const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` } });
      const onError = vi.fn();
      const broken = { ...deps({ proc }), coreOf: () => { throw new Error('boom'); } };
      expect(scheduleSandboxReattach(broken, store, m('sbx'), 7, () => Promise.resolve(true), onError, 100)).toBe(true);
      await vi.advanceTimersByTimeAsync(99);
      expect(onError).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onError).toHaveBeenCalledWith(new Error('boom'));
      proc.calls.length = 0;
      scheduleSandboxReattach(deps({ proc }), store, m('sbx'), 7, () => Promise.resolve(true), onError);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(proc.calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(proc.calls[0]!.args).toEqual(['ls', '--json']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('withSandboxSpin adds the sandbox only when it exists', async () => {
    const { withSandboxSpin } = await import('./sandboxTicketOps.js');
    const spin = vi.fn((_s: unknown, _m: unknown, _id: number, _hot: string[], o?: object) => Promise.resolve(o));
    const live = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` } });
    await expect(withSandboxSpin(() => deps({ proc: live }), spin)(1, 2, 7, ['a'], { signal: 's' })).resolves.toMatchObject({ signal: 's', sandbox: { sandboxName: SBX } });
    await expect(withSandboxSpin(() => deps({ proc: fakeSbxProcess() }), spin)(1, 2, 7, ['a'])).resolves.toEqual({});
    await expect(withSandboxSpin(() => undefined, spin)(1, 2, 7, ['a'], { x: 1 })).resolves.toEqual({ x: 1 });
    expect(spin.mock.calls[0]!.slice(0, 4)).toEqual([1, 2, 7, ['a']]);
  });

  it('bindings: bridge paths from the root, baseline host ports, gate runner, reattach', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO baseline_refs (ticket_id, repo) VALUES (7, 'db')").run();
    const manifest = { agentBackends: { claude: 'sbx' }, repositories: { db: { repoPath: '/r/db', service: { start: 'x', ports: [{ name: 'pg', default: 5432 }] } } } } as unknown as Manifest;
    let root: string | undefined;
    const b = createTicketSandboxBindings({ ...deps({ proc: fakeSbxProcess() }), store, manifest: () => manifest, onError: vi.fn(), bridgeRoot: () => root });
    expect(b.deps.bridgeOf!(7)).toBeUndefined();
    root = '/g';
    expect(b.deps.bridgeOf!(7)?.dir).toContain('/g');
    expect(b.hostPorts(7)).toEqual([5432]);
    expect(b.gateProcessFor(7)).toBeTypeOf('function');
    expect(b.reattach(7, 1)).toBe(true);
    const none = createTicketSandboxBindings({ ...deps(), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    expect(none.hostPorts(7)).toEqual([]);
    expect(none.reattach(7)).toBe(false);
  });

  it('bindings: remoteStopOf gives the stop of a recorded ssh placement only (D830)', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const placed = createTicketSandboxBindings({ ...deps({ placementOf: () => fakeSshPlacement(7) }), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    expect(await placed.remoteStopOf(7)!()).toBe('untrusted');
    const host = createTicketSandboxBindings({ ...deps({ placementOf: () => null }), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    expect(host.remoteStopOf(7)).toBeUndefined();
  });

  it('bindings: warn is notify.warn deduped by message, absent without notify', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const warn = vi.fn();
    const notify = { info: vi.fn(), warn, error: vi.fn(() => Promise.resolve()) };
    const b = createTicketSandboxBindings({ ...deps(), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined, notify });
    b.deps.warn!('m'); b.deps.warn!('m');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('m');
    expect(createTicketSandboxBindings({ ...deps(), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined }).deps.warn).toBeUndefined();
  });
});

describe('bindings.stopTicket (review fix)', () => {
  it('stops the sandboxed services inside the sandbox, with the ticket runner', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status, cwd, sandbox) VALUES (7, 'api', '127.0.0.1', 4100, 'running', '/wt', ?)").run(`sbx:${SBX}:4100`);
    const proc = fakeSbxProcess();
    const b = createTicketSandboxBindings({ ...deps({ proc }), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    await b.stopTicket(store, 7);
    expect(proc.calls.map((c) => c.args.join(' '))).toContain(`ports ${SBX} --unpublish 127.0.0.1:4100:4100`);
    expect(store.db.prepare('SELECT status FROM servers').get()).toEqual({ status: 'stopped' });
  });
});

describe('bindings.userUat (decisions 7-8)', () => {
  async function make(over: Partial<TicketSandboxDeps> = {}, manifest?: Manifest) {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const b = createTicketSandboxBindings({ ...deps(over), store, manifest: () => manifest, onError: vi.fn(), bridgeRoot: () => undefined });
    return { store, b };
  }

  it('keeps the stack only when a running row is sandboxed and the backend hosts the core', async () => {
    const { store, b } = await make();
    expect(b.userUat.keepStackForUserUat(7)).toBe(false);
    store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status) VALUES (7, 'h', '127.0.0.1', 1, 'running')").run();
    expect(b.userUat.keepStackForUserUat(7)).toBe(false);
    store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status, sandbox) VALUES (7, 's', '127.0.0.1', 2, 'stopped', ?)").run(`sbx:${SBX}:2`);
    expect(b.userUat.keepStackForUserUat(7)).toBe(false);
    store.db.prepare("UPDATE servers SET status = 'running' WHERE repo = 's'").run();
    expect(b.userUat.keepStackForUserUat(7)).toBe(true);
    expect(b.userUat.keepStackForUserUat(8)).toBe(false);
    const other = await make({ coreOf: () => 'agy' });
    other.store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status, sandbox) VALUES (7, 's', '127.0.0.1', 2, 'running', ?)").run(`sbx:${SBX}:2`);
    expect(other.b.userUat.keepStackForUserUat(7)).toBe(false);
  });

  const hostManifest = (uat: boolean): Manifest =>
    ({
      ...(uat ? { uat: { keepStackForUser: true } } : {}),
      repositories: { api: { repoPath: '/r', service: { start: 'x', reset: 'npm run reset', ports: [{ name: 'http', default: 1 }] } } },
    }) as unknown as Manifest;
  const HOST_ROW = "INSERT INTO servers (ticket_id, repo, host, port, status, cwd, sandbox) VALUES (7, 'api', '127.0.0.1', 4100, 'running', '/wt', NULL)";

  it('keeps a running host stack only when uat.keepStackForUser is true', async () => {
    const on = await make({ coreOf: () => null }, hostManifest(true));
    expect(on.b.userUat.keepStackForUserUat(7)).toBe(false);
    on.store.db.prepare(HOST_ROW).run();
    expect(on.b.userUat.keepStackForUserUat(7)).toBe(true);
    expect(on.b.userUat.keepStackForUserUat(8)).toBe(false);
    const off = await make({ coreOf: () => null }, hostManifest(false));
    off.store.db.prepare(HOST_ROW).run();
    expect(off.b.userUat.keepStackForUserUat(7)).toBe(false);
    const none = await make({ coreOf: () => null });
    none.store.db.prepare(HOST_ROW).run();
    expect(none.b.userUat.keepStackForUserUat(7)).toBe(false);
  });

  it('resets the kept host services on the host when uat.keepStackForUser is true', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    const on = await make({ coreOf: () => null }, hostManifest(true));
    on.store.db.prepare(HOST_ROW).run();
    vi.mocked(runProcess).mockClear();
    vi.mocked(runProcess).mockResolvedValue({ kind: 'completed', exitCode: 0, output: '' });
    await expect(on.b.userUat.prepareUserUat(on.store, 7)).resolves.toEqual([]);
    expect(vi.mocked(runProcess).mock.calls[0]).toEqual(['sh', ['-c', 'npm run reset'], '/wt', { timeoutMs: 30_000 }]);
    const off = await make({ coreOf: () => null }, hostManifest(false));
    off.store.db.prepare(HOST_ROW).run();
    vi.mocked(runProcess).mockClear();
    await expect(off.b.userUat.prepareUserUat(off.store, 7)).resolves.toEqual([]);
    expect(runProcess).not.toHaveBeenCalled();
  });

  const placedManifest = {
    repositories: { api: { repoPath: '/r', service: { start: 'x', reset: 'npm run reset', sandbox: 'host', ports: [{ name: 'http', default: 1 }] } } },
  } as unknown as Manifest;

  it('keeps a sandboxed ticket whose only running service is sandbox: host', async () => {
    const { store, b } = await make({}, placedManifest);
    store.db.prepare(HOST_ROW).run();
    expect(b.userUat.keepStackForUserUat(7)).toBe(true);
    expect(b.userUat.keepStackForUserUat(8)).toBe(false);
  });

  it('does not keep a host row of a sandboxed ticket without sandbox: host', async () => {
    const { store, b } = await make({}, hostManifest(false));
    store.db.prepare(HOST_ROW).run();
    expect(b.userUat.keepStackForUserUat(7)).toBe(false);
  });

  it('resets sandbox: host services on the host for a sandboxed ticket without the opt-in', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    const { store, b } = await make({ proc: fakeSbxProcess() }, placedManifest);
    store.db.prepare(HOST_ROW).run();
    vi.mocked(runProcess).mockClear();
    vi.mocked(runProcess).mockResolvedValue({ kind: 'completed', exitCode: 0, output: '' });
    await expect(b.userUat.prepareUserUat(store, 7)).resolves.toEqual([]);
    expect(vi.mocked(runProcess)).toHaveBeenCalledWith('sh', ['-c', 'npm run reset'], '/wt', { timeoutMs: 30_000 });
  });

  it('does not reset a host row without sandbox: host on a sandboxed ticket', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    const { store, b } = await make({ proc: fakeSbxProcess() }, hostManifest(false));
    store.db.prepare(HOST_ROW).run();
    vi.mocked(runProcess).mockClear();
    await b.userUat.prepareUserUat(store, 7);
    expect(vi.mocked(runProcess)).not.toHaveBeenCalledWith('sh', ['-c', 'npm run reset'], expect.anything(), expect.anything());
  });

  it('ignores a running host row whose service is not in the manifest', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    const { store, b } = await make({ proc: fakeSbxProcess() }, placedManifest);
    store.db.prepare(HOST_ROW.replace("'api'", "'ghost'")).run();
    expect(b.userUat.keepStackForUserUat(7)).toBe(false);
    vi.mocked(runProcess).mockClear();
    await expect(b.userUat.prepareUserUat(store, 7)).resolves.toEqual([]);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('withholds the link between start and end, per ticket', async () => {
    const { b } = await make();
    b.userUat.agentUatPhase(7, 'start');
    expect(b.userUatWithheld(7)).toBe(true);
    expect(b.userUatWithheld(8)).toBe(false);
    b.userUat.agentUatPhase(7, 'end');
    expect(b.userUatWithheld(7)).toBe(false);
  });

  it('runs declared resets through the sandbox runner; nothing without manifest or runner', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    const manifest = { repositories: { api: { repoPath: '/r', service: { start: 'x', reset: 'npm run reset', ports: [{ name: 'http', default: 1 }] } } } } as unknown as Manifest;
    const { store, b } = await make({ proc: fakeSbxProcess() }, manifest);
    store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status, cwd, sandbox) VALUES (7, 'api', '127.0.0.1', 4100, 'running', '/wt', ?)").run(`sbx:${SBX}:4100`);
    vi.mocked(runProcess).mockClear();
    await expect(b.userUat.prepareUserUat(store, 7)).resolves.toEqual([]);
    expect(vi.mocked(runProcess).mock.calls[0]![1]).toEqual(expect.arrayContaining(['exec', SBX, 'karst-reset', '/wt', 'npm run reset']));
    const noManifest = await make();
    await expect(noManifest.b.userUat.prepareUserUat(store, 7)).resolves.toEqual([]);
    const noRunner = await make({ coreOf: () => null }, manifest);
    await expect(noRunner.b.userUat.prepareUserUat(store, 7)).resolves.toEqual([]);
  });
});

describe('bindings.stopTicket on archive: only this ticket (task 9)', () => {
  it('unpublishes ticket 7 mappings and leaves the bystander ticket 8 running and published', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const SBX8 = sbxName({ projectRoot: '/p', ticketId: 8, core: 'claude' });
    const ins = store.db.prepare("INSERT INTO servers (ticket_id, repo, host, port, status, cwd, sandbox) VALUES (?, 'api', '127.0.0.1', ?, 'running', '/wt', ?)");
    ins.run(7, 4100, `sbx:${SBX}:4100`);
    ins.run(8, 4200, `sbx:${SBX8}:4200`);
    const proc = fakeSbxProcess();
    const b = createTicketSandboxBindings({ ...deps({ proc }), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    await b.stopTicket(store, 7);
    const lines = proc.calls.map((c) => c.args.join(' '));
    expect(lines).toContain(`ports ${SBX} --unpublish 127.0.0.1:4100:4100`);
    expect(lines.join('\n')).not.toContain(SBX8);
    expect(store.db.prepare('SELECT ticket_id AS t, status FROM servers ORDER BY t').all()).toEqual([{ t: 7, status: 'stopped' }, { t: 8, status: 'running' }]);
  });
});

describe('bindings: listing-backed core cache, channel, resume guard (F4/F10/F16)', () => {
  const DOCKER = dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode2' });
  const box = { runner: 'docker' as const, name: DOCKER.container, ticketId: 7, core: 'opencode2', state: 'running' as const };
  async function make(over: Partial<TicketSandboxDeps> = {}, inventory: TicketSandboxDeps['inventory'] = async () => [box]) {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    return createTicketSandboxBindings({
      ...deps({ backends: () => ({ opencode2: 'docker' }), coreOf: () => null, platform: 'linux', ...over }),
      store: openStore(':memory:'), manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => '/g', inventory,
    });
  }

  it('sandboxChannel is undefined until a launch or the listing remembered a core, then names the container run dir', async () => {
    const b = await make();
    expect(b.sandboxChannel(7)).toBeUndefined();
    b.remember(7, 'opencode2');
    expect(b.sandboxChannel(7)).toEqual({ kind: 'sandbox', runDir: '/karst-bridge/7', core: 'opencode2' });
    b.remember(7, null);
    expect(b.sandboxChannel(7)).toBeUndefined();
  });

  it('sandboxChannel needs a bridge: without the hook endpoint there is no channel', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const b = createTicketSandboxBindings({ ...deps({ backends: () => ({ opencode2: 'docker' }), coreOf: () => null }), store: openStore(':memory:'), manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    b.remember(7, 'opencode2');
    expect(b.sandboxChannel(7)).toBeUndefined();
  });

  it('sandboxChannel is undefined when the remembered core has no runner under the backend config', async () => {
    const b = await make({ backends: () => ({}) });
    b.remember(7, 'opencode2');
    expect(b.sandboxChannel(7)).toBeUndefined();
  });

  it('hasSandbox reflects the listing and the remembered core feeds the sync readers', async () => {
    const b = await make();
    await expect(b.hasSandbox(7)).resolves.toBe(true);
    expect(b.deps.coreOf(7)).toBe('opencode2');
    await expect(b.hasSandbox(8)).resolves.toBe(false);
  });

  it('a forgotten stray never counts as the ticket sandbox: hasSandbox stays false (D824)', async () => {
    const b = await make({}, async () => [{ ...box, stray: true as const }]);
    await expect(b.hasSandbox(7)).resolves.toBe(false);
    expect(b.deps.coreOf(7)).toBeNull();
  });

  it('an ssh listing item matches the ticket only through its recorded <remote>/<name> (D824)', async () => {
    const placement = fakeSshPlacement(7);
    const item = { runner: 'ssh' as const, name: `${sshProjectPrefix('/p', FAKE_INSTALL_ID)}-7-claude`, ticketId: 7, core: 'claude', state: 'running' as const, remote: 'devbox' };
    const match = await resolveTicketSandbox(deps({ placementOf: () => placement, inventory: async () => [item] }), 7);
    expect(match.listed).toEqual(item);
    const wrongRemote = await resolveTicketSandbox(deps({ placementOf: () => placement, inventory: async () => [{ ...item, remote: 'other' }] }), 7);
    expect(wrongRemote.listed).toBeUndefined();
    const stray = await resolveTicketSandbox(deps({ placementOf: () => placement, inventory: async () => [{ ...item, stray: true as const }] }), 7);
    expect(stray.listed).toBeUndefined();
  });

  it('default listing: only a CONFIGURED runner that fails to list makes the answer unknown', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const mk = (backends: Record<string, 'sbx' | 'docker'>) => createTicketSandboxBindings({
      ...deps({ backends: () => backends, coreOf: () => null, proc: fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'spawn sbx ENOENT' } }), dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { stdout: '' } }), { pipe: vi.fn() }) }),
      store: openStore(':memory:'), manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => '/g',
    });
    await expect(mk({ claude: 'sbx' }).probeSandbox(7)).resolves.toMatchObject({ state: 'unknown', reason: expect.stringContaining('sbx ls failed') });
    await expect(mk({ opencode2: 'docker' }).probeSandbox(7)).resolves.toEqual({ state: 'absent' });
    const own = sbxName({ projectRoot: '/p', ticketId: 7, core: 'claude' });
    const found = createTicketSandboxBindings({
      ...deps({ backends: () => ({ claude: 'sbx' }), coreOf: () => null, proc: fakeSbxProcess({ 'sbx ls': { stdout: `NAME\n${own}` } }), dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { code: 1, stderr: 'daemon down' } }), { pipe: vi.fn() }) }),
      store: openStore(':memory:'), manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => '/g',
    });
    await expect(found.probeSandbox(7)).resolves.toEqual({ state: 'present' });
    await expect(found.probeSandbox(8)).resolves.toEqual({ state: 'absent' });
  });

  it('probeSandbox: listed = present, empty listing = absent, a failing listing = unknown (arch:AC-39)', async () => {
    const b = await make();
    await expect(b.probeSandbox(7)).resolves.toEqual({ state: 'present' });
    await expect(b.probeSandbox(8)).resolves.toEqual({ state: 'absent' });
    const down = await make({}, async () => { throw new Error('sbx ls failed: spawn sbx ENOENT'); });
    await expect(down.probeSandbox(7)).resolves.toEqual({ state: 'unknown', reason: 'sbx ls failed: spawn sbx ENOENT' });
    await expect(down.hasSandbox(7)).resolves.toBe(false);
  });

  it('a listing without the ticket forgets the remembered core', async () => {
    const b = await make({}, async () => []);
    b.remember(7, 'opencode2');
    await b.hasSandbox(7);
    expect(b.deps.coreOf(7)).toBeNull();
  });

  it('guardResume refuses a host resume of a ticket with a sandbox, allows the rest', async () => {
    const b = await make();
    await expect(b.guardResume({ resume: 'ses_1', tracking: { ticketId: 7 } })).rejects.toThrow(/has a sandbox/);
    await expect(b.guardResume({ resume: 'ses_1', tracking: { ticketId: 8 } })).resolves.toBeUndefined();
    await expect(b.guardResume({ tracking: { ticketId: 7 } })).resolves.toBeUndefined();
    await expect(b.guardResume({ resume: 'ses_1' })).resolves.toBeUndefined();
    await expect(b.guardResume({ resume: 'ses_1', tracking: { ticketId: null } })).resolves.toBeUndefined();
  });

  it('guardResume allows a resume for a ticket the listing does not show', async () => {
    const b = await make({}, async () => []);
    await expect(b.guardResume({ resume: 'ses_1', tracking: { ticketId: 7 } })).resolves.toBeUndefined();
  });

  it('the default inventory lists through the injected sbx/docker processes with the per-ticket project root', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const dockerProc = Object.assign(fakeDockerProcess({ 'docker ps': { stdout: `${DOCKER.container}\trunning\n` } }), {});
    const projectRoot = vi.fn(() => '/p');
    const b = createTicketSandboxBindings({
      ...deps({ backends: () => ({ opencode2: 'docker' }), coreOf: () => null, proc: fakeSbxProcess(), dockerProc, projectRoot, platform: 'linux' }),
      store: openStore(':memory:'), manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => '/g',
    });
    await expect(b.hasSandbox(7)).resolves.toBe(true);
    expect(projectRoot).toHaveBeenCalledWith(7);
    expect(dockerProc.calls.some((c) => c.args[0] === 'ps')).toBe(true);
  });
});

describe('resolveTicketSandbox / ticketSandboxContext edge cases', () => {
  it('a listing failure is logged and the session provider decides', async () => {
    const debug = vi.fn();
    const r = await resolveTicketSandbox(deps({ debug, inventory: () => Promise.reject(new Error('docker down')) }), 7);
    expect(r.listed).toBeUndefined();
    expect(r.found?.sandboxName).toBe(SBX);
    expect(debug).toHaveBeenCalledWith('[sandbox] ticket 7: listing failed (docker down); using the session provider');
  });

  it('a runner that cannot be built for the resolved core is logged, not thrown', async () => {
    const debug = vi.fn();
    const r = await resolveTicketSandbox(deps({ debug, backends: () => ({ claude: 'sbx' }), coreOf: () => 'claude', projectRoot: () => { throw new Error('no root'); } }), 7);
    expect(r.found).toBeUndefined();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('no runner for core claude (no root)'));
  });

  it('services context: a listed sandbox needs no extra probe; an unlisted one must answer hasSandbox', async () => {
    const listed = () => Promise.resolve([{ runner: 'sbx' as const, name: SBX, ticketId: 7, core: 'claude', state: 'running' as const }]);
    const probe = fakeSbxProcess();
    await expect(ticketSandboxContext(deps({ proc: probe, inventory: listed }), 7)).resolves.toMatchObject({ sandboxName: SBX });
    expect(probe.calls).toHaveLength(0);
    await expect(ticketSandboxContext(deps({ proc: fakeSbxProcess(), inventory: async () => [] }), 7)).resolves.toBeUndefined();
  });

  it('gate refusal is logged with the reason; a gate with no sandbox backend and no provider stays undefined', async () => {
    const debug = vi.fn();
    const DOCKER = dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode2' });
    const inventory = async () => [{ runner: 'docker' as const, name: DOCKER.container, ticketId: 7, core: 'opencode2', state: 'running' as const }];
    const gate = ticketGateProcess(deps({ debug, backends: () => ({ claude: 'sbx' }), coreOf: () => null, inventory }), 7)!;
    await gate('npm', [], '/wt');
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('[gate] gate refused: ticket 7 has a sandbox'));
    expect(ticketGateProcess(deps({ backends: () => ({}), coreOf: () => null, inventory }), 7)).toBeUndefined();
    // Listing configured but no sandbox backend selected: legacy behaviour (core-only decision).
    expect(ticketGateProcess(deps({ backends: () => ({}), coreOf: () => 'claude', inventory }), 7)).toBeUndefined();
  });
});

describe('bindings.provision / provisionInBackground (arch:AC-36)', () => {
  const boxFor = (id: number) => ({ runner: 'sbx' as const, name: sbxName({ projectRoot: '/p', ticketId: id, core: 'claude' }), ticketId: id, core: 'claude', state: 'running' as const });
  const HASH = 'd'.repeat(64);
  async function make(opts: { listed?: (box: ReturnType<typeof boxFor>) => Promise<readonly ReturnType<typeof boxFor>[]>; withNotify?: boolean; setupExit?: number; emptyClone?: boolean; noLockfile?: boolean; extra?: Record<string, unknown>; pick?: string } = {}) {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const { runProcess } = await import('../../workflow/gates/run.js');
    const ran: string[] = [];
    vi.mocked(runProcess).mockImplementation((_c, args) => {
      const joined = args.join(' ');
      if (joined.includes('[ -e package-lock.json ] || [ -e pnpm-lock.yaml ]')) return Promise.resolve({ kind: 'completed', exitCode: opts.noLockfile ? 2 : 0, output: '', stdout: '' }) as never;
      if (joined.includes('git rev-parse')) return Promise.resolve({ kind: 'completed', exitCode: opts.emptyClone ? 1 : 0, output: '', stdout: '' }) as never;
      if (joined.includes('-w node_modules')) return Promise.resolve({ kind: 'completed', exitCode: 0, output: '', stdout: '' }) as never;
      const fp = joined.includes('command -v node');
      ran.push(joined);
      return Promise.resolve({ kind: 'completed', exitCode: fp ? 0 : (opts.setupExit ?? 0), output: fp ? HASH : 'boom', stdout: fp ? HASH : '' }) as never;
    });
    const store = openStore(':memory:');
    const t = createTicket(store, { key: 'FEAT-X', title: 't' });
    const box = boxFor(t.id);
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, deps_mode) VALUES (?, 'app', '/wt', 'none')").run(t.id);
    const manifest = { agentBackends: { claude: 'sbx' }, repositories: { app: { repoPath: '/r', sandbox: { setup: 'npm ci' } } } } as unknown as Manifest;
    const errors: string[] = [];
    const infos: string[] = [];
    const offered: string[][] = [];
    const notify = {
      info: (m: string) => { infos.push(m); }, warn: () => undefined, error: (m: string) => { errors.push(m); return Promise.resolve(); },
      ...(opts.pick === undefined ? {} : { errorActions: (m: string, a: readonly string[]) => { errors.push(m); offered.push([...a]); return Promise.resolve(offered.length === 1 ? opts.pick : undefined); } }),
    };
    const root = mkdtempSync(join(tmpdir(), 'prov-'));
    const b = createTicketSandboxBindings({
      ...deps({ proc: fakeSbxProcess(), inventory: () => (opts.listed ?? ((x) => Promise.resolve([x])))(box), projectRoot: () => '/p', coreOf: () => 'claude' }),
      store, manifest: () => manifest, onError: vi.fn(), bridgeRoot: () => root, ...(opts.withNotify === false ? {} : { notify }), ...opts.extra,
    });
    return { b, errors, infos, offered, ran, id: t.id, root };
  }

  it('without a notify seam, or when no sandbox is listed, nothing runs (never the host fallback)', async () => {
    const a = await make({ withNotify: false });
    expect(await a.b.provision(a.id)).toEqual({ ok: true });
    const u = await make({ listed: async () => [] });
    expect(await u.b.provision(u.id)).toEqual({ ok: true });
    expect(a.ran).toHaveLength(0);
    expect(u.ran).toHaveLength(0);
  });

  it('a listed sandbox runs the declared setup; failure is a refusal notified once with the ticket key', async () => {
    const ok = await make();
    expect(await ok.b.provision(ok.id)).toEqual({ ok: true });
    expect(ok.ran.some((a) => a.includes('exec sh -c'))).toBe(true);
    const bad = await make({ setupExit: 2 });
    expect(await bad.b.provision(bad.id)).toMatchObject({ ok: false });
    expect(bad.errors).toHaveLength(1);
    expect(bad.errors[0]).toContain('The sandbox setup of ');
  });

  it('rerunSetup forgets the recorded setup, runs it again and says so', async () => {
    const m = await make({ withNotify: true });
    await m.b.provision(m.id);
    const runs = () => m.ran.filter((a) => a.includes('exec sh -c')).length;
    expect(runs()).toBe(1);
    await m.b.provision(m.id);
    expect(runs()).toBe(1); // recorded ok + same fingerprint: skipped
    await m.b.rerunSetup(m.id);
    expect(runs()).toBe(2);
  });

  it('failure buttons: Re-run setup re-runs and re-drives; Show setup log opens the log; Docker memory help explains', async () => {
    const redrive = vi.fn();
    const openFile = vi.fn();
    const debug = vi.fn();
    const bareDebug = vi.fn();
    const bare = await make({ setupExit: 2, pick: 'Re-run setup', extra: { debug: bareDebug } });
    await bare.b.provision(bare.id);
    await vi.waitFor(() => expect(bare.offered.length).toBeGreaterThan(1), { timeout: 10_000 }); // no redrive/openFile bound: re-run still completes
    const bareLog = await make({ setupExit: 2, pick: 'Show setup log', extra: { debug: bareDebug } });
    await bareLog.b.provision(bareLog.id);
    await new Promise((res) => setTimeout(res, 20));
    expect(bareDebug.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('action failed'))).toEqual([]);
    const a = await make({ setupExit: 2, pick: 'Re-run setup', extra: { redriveAfterSetup: redrive, openFile, debug } });
    await a.b.provision(a.id);
    await vi.waitFor(() => expect(redrive).toHaveBeenCalledWith(a.id), { timeout: 10_000 });
    expect(a.offered[0]).toEqual(['Re-run setup', 'Show setup log']);
    const b = await make({ setupExit: 2, pick: 'Show setup log', extra: { redriveAfterSetup: redrive, openFile } });
    await b.b.provision(b.id);
    await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(openFile.mock.calls[0]![0]).toMatch(/setup\.log$/);
    expect(redrive).toHaveBeenCalledTimes(1);
    const c = await make({ setupExit: 2, pick: 'Docker memory help', extra: { debug } });
    await c.b.provision(c.id);
    await vi.waitFor(() => expect(c.infos).toHaveLength(1), { timeout: 10_000 });
    expect(c.infos[0]).toContain('Memory');
    expect(debug).toHaveBeenCalled();
  });

  /** Advance the fake clock until `p` settles (the 60 s kill-retry delay is armed after some awaits). */
  // A timed-out test must not leak fake timers into the next one (it made the next test's waitFor hang).
  afterEach(() => { vi.useRealTimers(); });

  const tick = async <T>(p: Promise<T>): Promise<T> => {
    let done = false;
    void p.finally(() => { done = true; });
    // Yield a real macrotask each round (setImmediate is not faked) so a slow CI worker can finish
    // the real async work that schedules the retry timer before the next advance.
    // Bound by wall-clock, not round count: a slow worker burns 200 fast rounds before the real work arms the timer.
    for (const deadline = Date.now() + 20_000; Date.now() < deadline && !done; ) {
      await new Promise<void>((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(1000);
    }
    return p;
  };

  it('a kill in a docker sandbox carries the Docker VM context into the reason; sbx and unknown cores do not', async () => {
    const dockerProc = fakeDockerProcess({ 'docker info': { stdout: String(4 * 2 ** 30) }, 'docker ps': { stdout: 'karst-a img\n' } });
    const dockerBox = (id: number) => ({ runner: 'docker' as const, name: dockerNames({ projectRoot: '/p', ticketId: id, core: 'opencode2' }).container, ticketId: id, core: 'opencode2', state: 'running' as const });
    const k = await make({ setupExit: 137, extra: { backends: () => ({ opencode2: 'docker' }), coreOf: () => 'opencode2', dockerProc, platform: 'linux', inventory: async () => [dockerBox(1)] } });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const pending = k.b.provision(k.id);
    const r = await tick(pending);
    vi.useRealTimers();
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('likely out of memory (Docker VM 4.0 GB, 1 karst/playwright container running)') });
    const sbx = await make({ setupExit: 137, extra: { dockerProc } });
    const noCore = await make({ setupExit: 137, extra: { dockerProc, coreOf: () => null } });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const sp = sbx.b.provision(sbx.id);
    const sr = await tick(sp);
    vi.useRealTimers();
    expect(sr).toMatchObject({ ok: false, reason: expect.not.stringContaining('Docker VM') });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const nr = await tick(noCore.b.provision(noCore.id));
    vi.useRealTimers();
    expect(nr).toMatchObject({ ok: false, reason: expect.not.stringContaining('Docker VM') });
  });

  it('provisionInBackground returns at once, waits for the listing, then provisions', async () => {
    let polls = 0;
    const m = await make({ setupExit: 2, listed: async (box) => (++polls < 3 ? [] : [box]) });
    const wait = vi.fn(() => Promise.resolve());
    expect(m.b.provisionInBackground(m.id, wait)).toBeUndefined();
    await vi.waitFor(() => expect(m.errors).toHaveLength(1), { timeout: 10_000 });
    expect(wait).toHaveBeenCalledTimes(2);
    expect(wait).toHaveBeenCalledWith(5_000);
  });

  it('provisionInBackground on a clone with no checkout writes no state and notifies nothing', async () => {
    const m = await make({ setupExit: 1, emptyClone: true });
    const wait = vi.fn(() => Promise.resolve());
    m.b.provisionInBackground(m.id, wait);
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(12), { timeout: 10_000 });
    expect(m.ran).toHaveLength(0);
    expect(m.errors).toHaveLength(0);
    expect(m.infos).toHaveLength(0);
  });

  it('a background ci-style setup with no lockfile is skipped: no state, no notify', async () => {
    const m = await make({ setupExit: 1, noLockfile: true });
    await m.b.provision(m.id, { background: true });
    expect(m.ran).toHaveLength(0);
    expect(m.errors).toHaveLength(0);
  });

  it('provisionInBackground gives up waiting after 12 polls and provisions nothing', async () => {
    const m = await make({ listed: async () => [] });
    const wait = vi.fn(() => Promise.resolve());
    m.b.provisionInBackground(m.id, wait);
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(12), { timeout: 10_000 });
    expect(m.ran).toHaveLength(0);
  });
});

describe('recorded placement is the source of truth (D245)', () => {
  const host = { backend: 'host', core: 'claude', sandboxName: null, reason: null } as const;
  const sbx = { backend: 'sbx', core: 'claude', sandboxName: SBX, reason: null } as const;
  it('recorded host: no runner, no listing, no gate override, even for an sbx-capable core', async () => {
    const proc = fakeSbxProcess();
    const inventory = vi.fn(async () => []);
    const d = deps({ proc, inventory, placementOf: () => host });
    expect(ticketSandboxRunner(d, 7)).toBeUndefined();
    expect(await resolveTicketSandbox(d, 7)).toStrictEqual({ found: undefined, listed: undefined });
    expect(ticketGateProcess(d, 7)).toBeUndefined();
    expect(inventory).not.toHaveBeenCalled();
    expect(proc.calls).toEqual([]);
  });
  it('recorded sandbox: the recorded core and backend win over a null session provider and a changed config', () => {
    const d = deps({ coreOf: () => null, backends: () => ({}), placementOf: () => sbx });
    expect(ticketSandboxRunner(d, 7)).toMatchObject({ sandboxName: SBX, runner: { kind: 'sbx' } });
  });
  it('recorded sandbox: the listing only confirms existence, with the recorded core as the hint', async () => {
    const d = deps({ coreOf: () => null, placementOf: () => sbx, inventory: async () => [{ name: SBX, ticketId: 7, core: 'claude', runner: 'sbx', state: 'running' } as never] });
    const r = await resolveTicketSandbox(d, 7);
    expect(r.listed?.name).toBe(SBX);
    expect(r.found?.sandboxName).toBe(SBX);
  });
  it('recorded host ignores a listed sandbox of the same ticket', async () => {
    const inventory = vi.fn(async () => [{ name: SBX, ticketId: 7, core: 'claude', runner: 'sbx', state: 'running' } as never]);
    expect(await resolveTicketSandbox(deps({ placementOf: () => host, inventory }), 7)).toStrictEqual({ found: undefined, listed: undefined });
  });
  it('unrecorded (legacy) keeps the old core-derived behaviour', () => {
    expect(ticketSandboxRunner(deps({ placementOf: () => null }), 7)?.runner.kind).toBe('sbx');
  });
});

describe('bindings read the recorded placement from the store (D245)', () => {
  const mk = async (backend: 'host' | 'sbx') => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const { createTicket } = await import('../../store/tickets.js');
    const { recordPlacement } = await import('../../store/placement.js');
    const store = openStore(':memory:');
    const id = createTicket(store, { key: 'K-9', title: 't' }).id;
    const name = sbxName({ projectRoot: '/p', ticketId: id, core: 'claude' });
    recordPlacement(store, id, { backend, core: 'claude', sandboxName: backend === 'sbx' ? name : null, reason: null }, null);
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${name}\n` } });
    const b = createTicketSandboxBindings({ ...deps({ proc, coreOf: () => null }), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => '/g' });
    b.remember(id, 'claude');
    return { b, id, proc };
  };
  it('recorded host: no gate runner, no channel, no sandbox, nothing spawned', async () => {
    const { b, id, proc } = await mk('host');
    expect(b.gateProcessFor(id)).toBeUndefined();
    expect(b.sandboxChannel(id)).toBeUndefined();
    expect(await b.hasSandbox(id)).toBe(false);
    expect(proc.calls).toEqual([]);
  });
  it('recorded sandbox: channel and gate runner exist with no remembered core and a null session provider', async () => {
    const { b, id } = await mk('sbx');
    expect(b.gateProcessFor(id)).toBeTypeOf('function');
    expect(b.sandboxChannel(id)).toBeDefined();
    expect(await b.hasSandbox(id)).toBe(true);
  });
});

describe('a sandbox gate takes a project-wide gate slot', () => {
  const LIVE = (id: number): ReturnType<typeof fakeSbxProcess> => fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${sbxName({ projectRoot: '/p', ticketId: id, core: 'claude' })}\n` }, 'sbx exec': { code: 0 } });
  const slotsDuringGate = async (run: () => Promise<unknown>, store: ReturnType<typeof openStore>): Promise<{ projectId: number | null }[]> => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    let seen: { projectId: number | null }[] = [];
    vi.mocked(runProcess).mockImplementationOnce(() => {
      seen = store.db.prepare('SELECT project_id AS projectId FROM gate_slots').all() as { projectId: number | null }[];
      return Promise.resolve({ kind: 'completed', exitCode: 0, output: 'sandbox' });
    });
    await run();
    return seen;
  };
  const slotDeps = (store: ReturnType<typeof openStore>) => ({ store, projectIdOf: () => 1, owner: 'w' });

  it('holds a slot only for a slotted gate, and releases it after the gate', async () => {
    const store = openStore(':memory:');
    const over = { proc: LIVE(7), gateSlots: slotDeps(store), sandboxLimits: () => ({ workers: false, gateSlots: 1 }) };
    await expect(slotsDuringGate(() => ticketGateProcess(deps(over), 7, { slotted: true })!('npm', [], '/wt'), store)).resolves.toEqual([{ projectId: 1 }]);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM gate_slots').get()).toEqual({ n: 0 });
    await expect(slotsDuringGate(() => ticketGateProcess(deps(over), 7)!('npm', [], '/wt'), store)).resolves.toEqual([]);
  });

  it('runs a slotted gate with no slot row when the limit is 0', async () => {
    const store = openStore(':memory:');
    const over = { proc: LIVE(7), gateSlots: slotDeps(store), sandboxLimits: () => ({ gateSlots: 0 }) };
    await expect(slotsDuringGate(() => ticketGateProcess(deps(over), 7, { slotted: true })!('npm', [], '/wt'), store)).resolves.toEqual([]);
  });

  it('uses the default limit when the deps have no sandbox limits', async () => {
    const store = openStore(':memory:');
    const { sandboxLimits: _unused, ...noLimits } = deps({ proc: LIVE(7), gateSlots: slotDeps(store) });
    await expect(slotsDuringGate(() => ticketGateProcess(noLimits, 7, { slotted: true })!('npm', [], '/wt'), store)).resolves.toEqual([{ projectId: 1 }]);
  });

  describe('createTicketSandboxBindings', () => {
    const setup = async (limits?: { gateSlots: number }, debug?: (m: string) => void) => {
      const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
      const { upsertProject } = await import('../../store/projects.js');
      const store = openStore(':memory:');
      const projectId = upsertProject(store, { slug: 'p', rootPath: '/p' }).id;
      const id = createTicket(store, { key: 'K-1', title: 't', projectId }).id;
      const manifest = { repositories: {}, ...(limits ? { sandboxLimits: limits } : {}) } as unknown as Manifest;
      const b = createTicketSandboxBindings({ ...deps({ proc: LIVE(id) }), store, manifest: () => manifest, onError: vi.fn(), bridgeRoot: () => undefined, ...(debug ? { debug } : {}) });
      return { b, store, id, projectId };
    };

    it('gateProcessFor takes a slot in the project of the ticket', async () => {
      const { b, store, id, projectId } = await setup();
      await expect(slotsDuringGate(() => b.gateProcessFor(id)!('npm', [], '/wt'), store)).resolves.toEqual([{ projectId }]);
    });

    it('reads the slot limit from the manifest', async () => {
      const { b, store, id } = await setup({ gateSlots: 0 });
      await expect(slotsDuringGate(() => b.gateProcessFor(id)!('npm', [], '/wt'), store)).resolves.toEqual([]);
    });

    it('passes its debug callback to the slot waiter', async () => {
      const debug = vi.fn();
      const { b, store, id, projectId } = await setup({ gateSlots: 1 }, debug);
      store.db.prepare("INSERT INTO gate_slots (ticket_id, project_id, owner, claimed_at, touched_at) VALUES (99, ?, 'other', strftime('%Y-%m-%d %H:%M:%f', 'now'), strftime('%Y-%m-%d %H:%M:%f', 'now'))").run(projectId);
      const ctl = new AbortController();
      const waiting = b.gateProcessFor(id)!('npm', [], '/wt', { signal: ctl.signal });
      await vi.waitFor(() => expect(debug).toHaveBeenCalledWith(`[gate] ticket ${id}: Waiting for a gate slot (1 running)`));
      ctl.abort();
      await expect(waiting).resolves.toMatchObject({ kind: 'aborted', output: '' });
    });
  });
});


describe('an ssh placement on a mode: docker remote uses the ssh docker runner (D822)', () => {
  const PLACED = fakeSshPlacement(7, 'opencode');
  const dockerTicket = (ssh: FakeSshProcess, over: Partial<TicketSandboxDeps> = {}): TicketSandboxDeps =>
    deps({
      placementOf: () => PLACED, worktreeOf: () => '/wt', backends: () => ({ opencode: 'ssh:devbox', opencode2: 'ssh:devbox' }), coreOf: () => 'opencode',
      sshRunner: fakeSshDockerRunnerDeps(ssh), proc: fakeSbxProcess(), ...over,
    });
  /** The remote script as the remote shell parses it (`sh -c 'docker '\''exec'\'' …'` → `docker exec …`). */
  const remoteScript = (args: readonly string[]): string =>
    (args.at(-1) ?? '').replaceAll(`'\\''`, "'").replaceAll("'", '').replace(/^sh -c /, '');

  describe('reattach restarts the ssh evidence bridge forwarder (D556 edit 6)', () => {
    const manifest = { repositories: {} } as unknown as Manifest;
    const ok = () => Promise.resolve(true);

    it('starts the forwarder of an ssh ticket once', async () => {
      const startSshBridge = vi.fn(async () => 'started' as const);
      await reattachTicketSandbox(dockerTicket(fakeSshProcess(), { startSshBridge }), openStore(':memory:'), manifest, 7, ok);
      expect(startSshBridge.mock.calls).toEqual([[7]]);
    });

    it('an ssh ticket without the forwarder seam reattaches without it', async () => {
      const debug = vi.fn();
      await expect(reattachTicketSandbox(dockerTicket(fakeSshProcess(), { debug }), openStore(':memory:'), manifest, 7, ok)).resolves.not.toBeNull();
      expect(debug.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('ssh bridge'))).toEqual([]);
    });

    it('a rejected start is logged with its exact text and the reattach goes on', async () => {
      const debug = vi.fn();
      const startSshBridge = vi.fn(() => Promise.reject(new Error('ssh down')));
      await expect(reattachTicketSandbox(dockerTicket(fakeSshProcess(), { startSshBridge, debug }), openStore(':memory:'), manifest, 7, ok)).resolves.not.toBeNull();
      expect(debug).toHaveBeenCalledWith('[runtime] ticket 7: ssh bridge forwarder did not start: ssh down');
      // With no debug seam the rejection is still swallowed.
      await expect(reattachTicketSandbox(dockerTicket(fakeSshProcess(), { startSshBridge }), openStore(':memory:'), manifest, 7, ok)).resolves.not.toBeNull();
    });

    it('never starts a forwarder for a non-ssh or unplaced ticket', async () => {
      const startSshBridge = vi.fn(async () => 'started' as const);
      const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${SBX}\n` } });
      await reattachTicketSandbox(deps({ proc, startSshBridge }), openStore(':memory:'), manifest, 7, ok);
      await reattachTicketSandbox(deps({ proc, startSshBridge, placementOf: () => null }), openStore(':memory:'), manifest, 7, ok);
      await reattachTicketSandbox(deps({ proc, startSshBridge, placementOf: () => ({ backend: 'sbx', core: 'claude', sandboxName: SBX, reason: null }) }), openStore(':memory:'), manifest, 7, ok);
      expect(startSshBridge).not.toHaveBeenCalled();
    });
  });

  it('ticketSandboxRunner returns the ssh docker runner, with its setup window, over ssh', async () => {
    const ssh = fakeSshProcess();
    const found = ticketSandboxRunner(dockerTicket(ssh), 7);
    expect(found).toMatchObject({ sandboxName: PLACED.sandboxName, runner: { kind: 'ssh', enforcesSandbox: true, windowNeedsIdle: true } });
    // `windowOf` hands `provision` this runner: it is where the setup network window opens.
    expect(found!.runner.setupWindow).toBeTypeOf('function');
    expect(await found!.runner.probeSandbox!()).toEqual({ state: 'present' });
    // `docker volume inspect` ran on the REMOTE, on the install-id-salted volume.
    expect(ssh.calls).toHaveLength(1);
    expect(remoteScript(ssh.calls[0]!.args)).toContain(`docker volume inspect ${sshProjectPrefix('/p', FAKE_INSTALL_ID)}-7-opencode-repo`);
  });

  it('ticketGateProcess runs docker exec through ssh: the host runProcess is never called', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const ssh = fakeSshProcess({ '{{.State.Running}}': { code: 0, stdout: 'true\n' } });
    const hostGate = vi.fn(async () => ({ kind: 'completed' as const, exitCode: 0, output: 'remote' }));
    const d = dockerTicket(ssh, { sshRunner: fakeSshDockerRunnerDeps(ssh, { gateProcess: hostGate }) });
    // No exit record comes back from the fake remote: the gate is refused, never run on the host.
    expect(await ticketGateProcess(d, 7)!('npm', ['test'], '/wt')).toMatchObject({ kind: 'spawnFailed' });
    expect((hostGate.mock.calls.at(-1) as unknown[])[0]).toBe('ssh');
    expect(remoteScript((hostGate.mock.calls.at(-1) as unknown[])[1] as string[])).toContain('docker exec');
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('ticketKillContextOf reads the remote daemon, and is undefined for a direct or unconfirmed remote', async () => {
    const ssh = fakeSshProcess({
      '{{.MemTotal}}': { code: 0, stdout: `${String(8 * 2 ** 30)}\n` },
      '{{.Names}} {{.Image}}': { code: 0, stdout: 'karst-abcd1234-7-opencode karst/opencode-sandbox\n' },
    });
    const kill = ticketKillContextOf(dockerTicket(ssh), 7);
    expect(kill).toBeDefined();
    expect(await kill!()).toBe('Docker VM 8.0 GB, 1 karst/playwright container running');
    const direct: RemoteDef = { ...FAKE_DOCKER_REMOTE, mode: 'direct' };
    expect(ticketKillContextOf(dockerTicket(ssh, {
      sshRunner: fakeSshRunnerDeps(ssh, { remotes: () => ({ devbox: direct }), globalStorageDir: fakeTrustDir({ devbox: remoteTrustKey('devbox', direct) }) }),
    }), 7)).toBeUndefined();
    expect(ticketKillContextOf(dockerTicket(ssh, { sshRunner: fakeSshDockerRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }) }), 7)).toBeUndefined();
    // A host ticket keeps no kill context; a null placement is decided by the core, as before.
    expect(ticketKillContextOf(deps({ placementOf: () => ({ backend: 'host', core: 'opencode', sandboxName: null, reason: null }) }), 7)).toBeUndefined();
  });

  it('a one-shot docker gate keeps the ticket memory limits over ssh (D822)', async () => {
    const ssh = fakeSshProcess({ '{{.State.Running}}': { code: 1 } });
    const gate = vi.fn(async () => ({ kind: 'completed' as const, exitCode: 0, output: '' }));
    const d = dockerTicket(ssh, { sshRunner: fakeSshDockerRunnerDeps(ssh, { gateProcess: gate }), sandboxMemory: () => ({ gateMemory: '512m' }) });
    await ticketGateProcess(d, 7)!('npm', ['test'], '/wt');
    const script = remoteScript((gate.mock.calls.at(-1) as unknown[])[1] as string[]);
    expect(script).toContain('docker run');
    expect(script).toContain('--memory 512m');

    // The LOCAL Docker VM size must never size a REMOTE container: with no manifest override the
    // gate keeps the fixed fallback (3g), not a limit derived from this host's `docker info`.
    const sized = dockerTicket(ssh, {
      sshRunner: fakeSshDockerRunnerDeps(ssh, { gateProcess: gate }),
      memTotalBytes: () => 8 * 2 ** 30,
    });
    await ticketGateProcess(sized, 7)!('npm', ['test'], '/wt');
    const fallback = remoteScript((gate.mock.calls.at(-1) as unknown[])[1] as string[]);
    expect(fallback).toContain('--memory 3g');
    expect(fallback).not.toContain('--memory 4505m');
  });

  it('a non-docker core on the docker remote refuses, with zero ssh calls', async () => {
    const ssh = fakeSshProcess();
    const found = ticketSandboxRunner(dockerTicket(ssh, { placementOf: () => fakeSshPlacement(7, 'claude'), coreOf: () => 'claude' }), 7);
    expect(await found!.runner.probeSandbox!()).toEqual({ state: 'unknown', reason: 'claude: ssh docker mode supports only opencode, opencode2' });
    expect([ssh.calls, ssh.stdinCalls, ssh.pipes, ssh.streams]).toEqual([[], [], [], []]);
  });
});

describe('ticketKillContextOf without a recorded placement (D822)', () => {
  it('reads the local docker daemon of a docker core, and nothing for a ticket with no core', async () => {
    const proc = fakeDockerProcess({ 'docker info --format': { stdout: `${String(8 * 2 ** 30)}\n` } });
    const docker = deps({ placementOf: undefined, backends: () => ({ opencode: 'docker' }), coreOf: () => 'opencode', dockerProc: proc });
    const kill = ticketKillContextOf(docker, 7);
    expect(kill).toBeDefined();
    expect(await kill!()).toBe('Docker VM 8.0 GB, 0 karst/playwright containers running');
    // A null placement and a null core is a host ticket: no daemon is read at all.
    expect(ticketKillContextOf(deps({ placementOf: () => null, coreOf: () => null }), 7)).toBeUndefined();
    expect(ticketKillContextOf(deps({ placementOf: undefined, backends: () => ({ claude: 'sbx' }) }), 7)).toBeUndefined();
  });
});

describe('an ssh placement routes every ticket step to the ssh runner (D826)', () => {
  const PLACED = fakeSshPlacement();
  const sshTicket = (ssh: FakeSshProcess, over: Partial<TicketSandboxDeps> = {}): TicketSandboxDeps =>
    deps({ placementOf: () => PLACED, worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh), proc: fakeSbxProcess(), ...over });
  const PROBE = 'karst-ssh-probe';
  /** The ssh runner's probe exit for "no clone" (`PROBE_ABSENT_EXIT` in sshRunner.ts). */
  const ABSENT_EXIT = 44;

  it('ticketSandboxRunner and the gate use the ssh runner: the gate runs over ssh, never runProcess on the host', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    const hostGate = vi.fn(async () => ({ kind: 'completed' as const, exitCode: 0, output: 'remote' }));
    const d = sshTicket(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { gateProcess: hostGate }) });
    expect(ticketSandboxRunner(d, 7)?.runner.kind).toBe('ssh');
    await ticketGateProcess(d, 7)!('npm', ['test'], '/wt');
    expect(ssh.calls[0]!.args.at(-1)).toContain(PROBE);
    // The ssh runner's gate spawns `ssh` on the host; the command itself runs on the remote.
    expect(hostGate).toHaveBeenCalledTimes(1);
    expect((hostGate.mock.calls[0] as unknown[])[0]).toBe('ssh');
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('an unconfirmed remote: runner, gate, context and probe refuse with "not confirmed", and no ssh runs', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const ssh = fakeSshProcess();
    const d = sshTicket(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }) });
    const runner = ticketSandboxRunner(d, 7)!.runner;
    expect(await runner.probeSandbox!()).toEqual({ state: 'unknown', reason: 'ssh remote devbox not confirmed' });
    expect(await runner.sync!({ hostWorktreePath: '/wt', branch: 'k/b' })).toEqual({ ok: false, reason: 'ssh remote devbox not confirmed' });
    expect((await runner.dispose!({ hostWorktreePath: '/wt', branch: 'k/b' })).ok).toBe(false);
    const gated = await ticketGateProcess(d, 7)!('true', [], '/wt');
    expect(gated).toMatchObject({ kind: 'spawnFailed', message: expect.stringContaining('ssh remote devbox not confirmed') });
    const context = await ticketSandboxContext(d, 7);
    expect(context?.runner.kind).toBe('ssh');
    expect(await context!.runner.runGate!('true', [], '/wt')).toMatchObject({ kind: 'spawnFailed', message: expect.stringContaining('not confirmed') });
    expect([ssh.calls, ssh.stdinCalls, ssh.pipes, ssh.streams]).toEqual([[], [], [], []]);
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('a gone remote clone: the gate refuses, never a host run', async () => {
    const { runProcess } = await import('../../workflow/gates/run.js');
    vi.mocked(runProcess).mockClear();
    const ssh = fakeSshProcess({ [PROBE]: { code: ABSENT_EXIT } });
    expect(await ticketGateProcess(sshTicket(ssh), 7)!('true', [], '/wt')).toMatchObject({ kind: 'spawnFailed', message: expect.stringContaining('remote clone is gone') });
    expect(runProcess).not.toHaveBeenCalled();
  });

  it('the context runner of a present remote is the real one; an absent remote gives a refusing one', async () => {
    const hostGate = vi.fn(async () => ({ kind: 'completed' as const, exitCode: 0, output: 'remote' }));
    const up = fakeSshProcess({ [PROBE]: { code: 0 } });
    const present = await ticketSandboxContext(sshTicket(up, { sshRunner: fakeSshRunnerDeps(up, { gateProcess: hostGate }) }), 7);
    await present!.runner.runGate!('true', [], '/wt');
    expect(hostGate).toHaveBeenCalledTimes(1);
    const absent = await ticketSandboxContext(sshTicket(fakeSshProcess({ [PROBE]: { code: ABSENT_EXIT } })), 7);
    expect(await absent!.runner.runGate!('true', [], '/wt')).toMatchObject({ kind: 'spawnFailed', message: expect.stringContaining('remote clone is gone') });
  });

  it('the gate logs where it runs and why it refuses', async () => {
    const debug = vi.fn();
    const hostGate = vi.fn(async () => ({ kind: 'completed' as const, exitCode: 0, output: 'remote' }));
    const up = fakeSshProcess({ [PROBE]: { code: 0 } });
    await ticketGateProcess(sshTicket(up, { debug, sshRunner: fakeSshRunnerDeps(up, { gateProcess: hostGate }) }), 7)!('npm', ['test'], '/wt');
    expect(debug).toHaveBeenCalledWith(`[gate] ticket 7: npm runs in ssh (${PLACED.sandboxName})`);
    await ticketGateProcess(sshTicket(fakeSshProcess({ [PROBE]: { code: ABSENT_EXIT } }), { debug }), 7)!('true', [], '/wt');
    expect(debug).toHaveBeenCalledWith('[gate] gate refused: ticket 7 runs on ssh and its remote clone is gone; nothing runs on the host for it');
  });

  it('a probe that throws is unknown with its reason', async () => {
    const { sshTicketProbe } = await import('./sandboxTicketOps.js');
    const ssh = { ...fakeSshProcess(), run: async () => { throw new Error('ssh died'); } } as unknown as FakeSshProcess;
    expect((await sshTicketProbe(sshTicket(ssh), 7))?.probe).toEqual({ state: 'unknown', reason: 'ssh died' });
  });

  it('an ssh placement with no core still gets the ssh runner, never undefined', () => {
    const found = ticketSandboxRunner(sshTicket(fakeSshProcess(), { placementOf: () => ({ ...PLACED, core: null }), coreOf: () => null }), 7);
    expect(found?.runner.kind).toBe('ssh');
  });

  it('bindings without worktreeOf map the gate from the cloned worktree, else the first worktree, else refuse', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const id = createTicket(store, { key: 'K-1', title: 'k' }).id;
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    const hostGate = vi.fn(async () => ({ kind: 'completed' as const, exitCode: 0, output: 'remote' }));
    const root = mkdtempSync(join(tmpdir(), 'ssh-wt-'));
    try {
      let bridge: string | undefined;
      const bind = createTicketSandboxBindings({
        ...sshTicket(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { gateProcess: hostGate }) }), worktreeOf: undefined,
        store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => bridge,
      });
      expect(await bind.probeSandbox(id)).toEqual({ state: 'unknown', reason: `ssh: ticket ${id} has no worktree` });
      const insert = store.db.prepare('INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, ?, ?, ?)');
      insert.run(id, 'a', '/wt/a', 'feat/a');
      insert.run(id, 'b', '/wt/b', 'feat/b');
      await bind.gateProcessFor(id)!('true', [], '/wt/a');
      expect((hostGate.mock.calls.at(-1) as unknown[])[2]).toBe('/wt/a');
      bridge = root;
      await bind.gateProcessFor(id)!('true', [], '/wt/a');
      expect((hostGate.mock.calls.at(-1) as unknown[])[2]).toBe('/wt/a');
      mkdirSync(join(root, 'events', String(id)), { recursive: true });
      writeFileSync(join(root, 'events', String(id), 'cloned-worktree.json'), JSON.stringify({ path: '/wt/b' }));
      await bind.gateProcessFor(id)!('true', [], '/wt/b');
      expect((hostGate.mock.calls.at(-1) as unknown[])[2]).toBe('/wt/b');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a present remote gives the real context; never undefined for an ssh ticket', async () => {
    const present = fakeSshProcess({ [PROBE]: { code: 0 } });
    expect(await ticketSandboxContext(sshTicket(present), 7)).toMatchObject({ sandboxName: PLACED.sandboxName, runner: { kind: 'ssh' } });
    const down = fakeSshProcess({ [PROBE]: { code: 255, transport: true } });
    expect(await ticketSandboxContext(sshTicket(down), 7)).toBeDefined();
  });

  it('bindings: hasSandbox, guardResume and probeSandbox read the remote; only absent is false', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const bind = (ssh: FakeSshProcess) => createTicketSandboxBindings({ ...sshTicket(ssh), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    const down = bind(fakeSshProcess({ [PROBE]: { code: 255, transport: true } }));
    expect(await down.hasSandbox(7)).toBe(true);
    expect((await down.probeSandbox(7)).state).toBe('unknown');
    await expect(down.guardResume({ resume: 'sess-1', tracking: { ticketId: 7 } })).rejects.toThrow();
    const absent = bind(fakeSshProcess({ [PROBE]: { code: ABSENT_EXIT } }));
    expect(await absent.hasSandbox(7)).toBe(false);
    expect(await absent.probeSandbox(7)).toEqual({ state: 'absent' });
    await expect(absent.guardResume({ resume: 'sess-1', tracking: { ticketId: 7 } })).resolves.toBeUndefined();
    const present = bind(fakeSshProcess({ [PROBE]: { code: 0 } }));
    expect(await present.hasSandbox(7)).toBe(true);
  });

  it('a launch that falls to the host with an unreachable remote gets the choice, never a host run; the host-ticket result is unchanged', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const { launchWithoutSilentHostFallback, guardLaunchResume } = await import('./sandboxLaunchOps.js');
    const store = openStore(':memory:');
    const down = createTicketSandboxBindings({ ...sshTicket(fakeSshProcess({ [PROBE]: { code: 255, transport: true } })), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    const fallback = (hasSandbox: () => Promise<boolean>) => ({
      ticketLabel: 'K-7', wantsSandbox: true, hasSandbox, choose: vi.fn(async () => undefined as string | undefined), chooseModal: vi.fn(async () => undefined as string | undefined),
      confirmHost: vi.fn(async () => true), removeSandbox: vi.fn(async () => true), launch: vi.fn(async () => ({ sandboxed: false })),
    });
    const ssh = fallback(() => down.hasSandbox(7));
    expect(await launchWithoutSilentHostFallback(ssh)).toEqual({ kind: 'cancelled' });
    expect(ssh.choose).toHaveBeenCalledTimes(1);
    expect(ssh.launch).toHaveBeenCalledTimes(1);
    const warn = vi.fn();
    await expect(guardLaunchResume({ ticketId: 7, ticketLabel: 'K-7', resumeId: 'sess-1', runner: 'host', hasSandbox: () => down.hasSandbox(7), warn })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    const hostTicket = createTicketSandboxBindings({ ...deps({ placementOf: () => ({ backend: 'host', core: 'claude', sandboxName: null, reason: null }), proc: fakeSbxProcess() }), store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined });
    const host = fallback(() => hostTicket.hasSandbox(7));
    expect(await launchWithoutSilentHostFallback(host)).toMatchObject({ kind: 'launched', freshSession: false });
    expect(host.choose).not.toHaveBeenCalled();
  });
});

describe('ticketSshRemote', () => {
  const backends = { claude: 'sbx', codex: 'ssh:devbox', opencode: 'ssh:gpu' } as const;
  const ssh = (core: string | null, sandboxName: string | null): TicketPlacement => ({ backend: 'ssh', core, sandboxName, reason: null });

  it('takes the recorded remote of an ssh placement over the core', async () => {
    const { ticketSshRemote } = await import('./sandboxTicketOps.js');
    expect(ticketSshRemote(ssh('codex', 'other/karst-x-7-codex'), backends, 'opencode')).toBe('other');
  });

  it('takes the remote of the placement core, then of the ticket core, for an ssh placement without a name', async () => {
    const { ticketSshRemote } = await import('./sandboxTicketOps.js');
    expect(ticketSshRemote(ssh('opencode', null), backends, 'codex')).toBe('gpu');
    expect(ticketSshRemote(ssh(null, null), backends, 'codex')).toBe('devbox');
    expect(ticketSshRemote(ssh(null, null), backends, null)).toBeUndefined();
  });

  it('gives no remote for a non-ssh placement, even when its core selects ssh', async () => {
    const { ticketSshRemote } = await import('./sandboxTicketOps.js');
    expect(ticketSshRemote({ backend: 'sbx', core: 'codex', sandboxName: 'sb', reason: null }, backends, 'codex')).toBeUndefined();
    expect(ticketSshRemote({ backend: 'host', core: 'codex', sandboxName: null, reason: null }, backends, 'codex')).toBeUndefined();
  });

  it('takes the remote of the ticket core without a placement', async () => {
    const { ticketSshRemote } = await import('./sandboxTicketOps.js');
    expect(ticketSshRemote(null, backends, 'codex')).toBe('devbox');
    expect(ticketSshRemote(null, backends, 'claude')).toBeUndefined();
    expect(ticketSshRemote(null, backends, null)).toBeUndefined();
    expect(ticketSshRemote(null, undefined, 'codex')).toBeUndefined();
  });
});

describe('the default inventory counts the failures of the ticket runner (arch:AC-39, D827)', () => {
  const ERR = 'ssh devbox: ssh remote devbox not confirmed';
  const setup = async (over: { placement?: TicketPlacement | null; backends?: Record<string, string>; sbxCode?: number; noPlacementOf?: boolean; core?: string | null }) => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    const base = deps({
      backends: () => (over.backends ?? { claude: 'sbx' }) as never,
      ...(over.core === undefined ? {} : { coreOf: () => over.core ?? null }),
      proc: fakeSbxProcess({ 'sbx ls': { code: over.sbxCode ?? 0, stderr: over.sbxCode === undefined ? '' : 'sbx daemon down' } }),
      dockerProc: fakeDockerProcess(),
      sshRunner: fakeSshRunnerDeps(fakeSshProcess(), { globalStorageDir: fakeTrustDir({}) }),
    });
    const input = over.noPlacementOf === true ? base : { ...base, placementOf: () => over.placement ?? null };
    return createTicketSandboxBindings({ ...input, store, manifest: () => undefined, onError: vi.fn(), bridgeRoot: () => undefined }).deps;
  };

  it('throws on a failure of the remote of the recorded ssh placement, even when no core selects ssh', async () => {
    const d = await setup({ placement: fakeSshPlacement(7) });
    await expect(d.inventory!(7)).rejects.toThrow(ERR);
  });

  it('ignores a remote failure when the ticket has no ssh placement and no core selects ssh', async () => {
    await expect((await setup({ placement: null })).inventory!(7)).resolves.toEqual([]);
    await expect((await setup({ noPlacementOf: true })).inventory!(7)).resolves.toEqual([]);
  });

  it('ignores a failure of another remote than the placement remote', async () => {
    const other = { ...fakeSshPlacement(7), sandboxName: 'other/karst-x-7-claude' };
    await expect((await setup({ placement: other })).inventory!(7)).resolves.toEqual([]);
  });

  it('ignores the failure of a remote that another core selects (T801: only the own runner counts)', async () => {
    const backends = { claude: 'sbx', codex: 'ssh:devbox' };
    const sbx: TicketPlacement = { backend: 'sbx', core: 'claude', sandboxName: null, reason: null };
    await expect((await setup({ placement: sbx, backends })).inventory!(7)).resolves.toEqual([]);
    await expect((await setup({ placement: null, backends, core: 'claude' })).inventory!(7)).resolves.toEqual([]);
    await expect((await setup({ placement: null, backends, core: null })).inventory!(7)).resolves.toEqual([]);
  });

  it('throws on a failure of the remote that the ticket core selects when there is no placement', async () => {
    const d = await setup({ placement: null, backends: { claude: 'sbx', codex: 'ssh:devbox' }, core: 'codex' });
    await expect(d.inventory!(7)).rejects.toThrow(ERR);
  });

  it('throws on a failure of any one selected runner kind', async () => {
    const d = await setup({ placement: null, backends: { claude: 'sbx', codex: 'docker' }, sbxCode: 1 });
    await expect(d.inventory!(7)).rejects.toThrow(/^sbx ls/);
  });
});

describe('resolveTicketSandbox with two listed sandboxes of one ticket', () => {
  const two = [
    { name: 'sb-claude', ticketId: 7, core: 'claude', runner: 'sbx', state: 'running' },
    { name: 'sb-codex', ticketId: 7, core: 'codex', runner: 'sbx', state: 'running' },
  ] as never[];

  it('reports the choice through debug with the [sandbox] prefix', async () => {
    const debug = vi.fn();
    const r = await resolveTicketSandbox(deps({ inventory: async () => two, debug }), 7);
    expect(r.listed).toMatchObject({ name: 'sb-claude' });
    expect(debug).toHaveBeenCalledWith('[sandbox] ticket 7 has 2 sandboxes (sb-claude, sb-codex); using sb-claude');
  });

  it('does not throw without a debug callback', async () => {
    const r = await resolveTicketSandbox(deps({ inventory: async () => two }), 7);
    expect(r.listed).toMatchObject({ name: 'sb-claude' });
  });
});

describe('ssh reattach re-opens the tunnels, only in the controlling window (D823)', () => {
  const OPT_IN: RemoteDef = { ...FAKE_REMOTE_DIRECT(), allowHostServices: true };
  const manifest = { repositories: { db: { repoPath: '/r/db', service: { start: 'x', ports: [{ name: 'pg', default: 5432 }] } } } } as unknown as Manifest;
  const PLACED = fakeSshPlacement();
  const NAME = PLACED.sandboxName!.split('/')[1]!;
  const PROBE = 'karst-ssh-probe';

  function FAKE_REMOTE_DIRECT(): RemoteDef {
    return { host: 'vm.example.com', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' };
  }

  function sshDeps(ssh: FakeSshProcess, tunnels: ReturnType<typeof fakeTunnels>, over: Partial<TicketSandboxDeps> = {}): TicketSandboxDeps {
    return deps({
      placementOf: () => PLACED, worktreeOf: () => '/wt', proc: fakeSbxProcess(),
      sshRunner: fakeSshRunnerDeps(ssh, {
        remotes: () => ({ devbox: OPT_IN }),
        globalStorageDir: fakeTrustDir({ devbox: remoteTrustKey('devbox', OPT_IN) }),
        tunnels: tunnels.registry,
      }),
      ...over,
    });
  }

  async function seeded() {
    const store = openStore(':memory:');
    store.db.prepare("INSERT INTO baseline_refs (ticket_id, repo) VALUES (7, 'db')").run();
    const before = fakeTunnels();
    const ctx = (await ticketSandboxContext(sshDeps(fakeSshProcess({ [PROBE]: { code: 0 } }), before), 7))!;
    await startSandboxService({
      store, runner: { ...ctx.runner, runGate: () => Promise.resolve({ kind: 'completed', exitCode: 0, output: '' }) },
      sandboxName: PLACED.sandboxName!, ticketId: 7, service: 'api', command: 'node', args: [], env: {}, worktree: '/wt', serviceCwd: '/wt',
      port: 4100, healthUrlFor: () => 'u', logPath: '/l', reallocate: () => Promise.resolve(1), waitHealthy: () => Promise.resolve(),
    });
    return store;
  }

  it('after a reload the controlling window re-opens the -R baseline and the -L service tunnels', async () => {
    const store = await seeded();
    // A reload: a new window registry with no live tunnel.
    const after = fakeTunnels();
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    await expect(reattachTicketSandbox(sshDeps(ssh, after, { controls: () => true }), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toEqual({ republished: ['api'], dropped: [] });
    expect(after.registry.list().map((h) => h.key).sort()).toEqual(['devbox:R:5432', `${NAME}:L:4100`]);
  });

  it('a window that does not control the ticket does nothing: zero ssh calls, no tunnel', async () => {
    const store = await seeded();
    const after = fakeTunnels();
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    const debug = vi.fn();
    await expect(reattachTicketSandbox(sshDeps(ssh, after, { controls: () => false, debug }), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toBeNull();
    expect([ssh.calls, ssh.stdinCalls, ssh.pipes, ssh.streams]).toEqual([[], [], [], []]);
    expect(after.spawned).toHaveLength(0);
    expect(debug).toHaveBeenCalledWith('[runtime] ticket 7: ssh reattach skipped: this window does not control the ticket');
  });

  it('a window without a controls seam reattaches an ssh ticket', async () => {
    const store = await seeded();
    const after = fakeTunnels();
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    await expect(reattachTicketSandbox(sshDeps(ssh, after), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toEqual({ republished: ['api'], dropped: [] });
  });

  it('a window that does not control the ticket skips it without a debug seam', async () => {
    const store = await seeded();
    const after = fakeTunnels();
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    await expect(reattachTicketSandbox(sshDeps(ssh, after, { controls: () => false }), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toBeNull();
    expect(after.spawned).toHaveLength(0);
  });

  it('a ticket with no recorded placement does not read controls', async () => {
    const store = openStore(':memory:');
    const controls = vi.fn(() => false);
    await expect(reattachTicketSandbox(deps({ proc: fakeSbxProcess(), placementOf: () => null, controls }), store, manifest, 7, () => Promise.resolve(true)))
      .resolves.toBeNull();
    expect(controls).not.toHaveBeenCalled();
  });

  it('controls is read only for an ssh placement: an sbx ticket reattaches whatever it says', async () => {
    const store = openStore(':memory:');
    const controls = vi.fn(() => false);
    await expect(reattachTicketSandbox(deps({ proc: fakeSbxProcess(), controls }), store, manifest, 7, () => Promise.resolve(true))).resolves.toBeNull();
    expect(controls).not.toHaveBeenCalled();
  });

  it('bindings.stopTicket stops the ssh services and closes this ticket -L tunnels; the -R key stays for the sandbox; another ticket keeps its own', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = await seeded();
    const t = fakeTunnels();
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    const ctx = (await ticketSandboxContext(sshDeps(ssh, t), 7))!;
    await ctx.runner.publishPort!({ hostPort: 4100, sandboxPort: 4100 });
    await ctx.runner.allowHostPorts!([5432]);
    await t.registry.openL(`${NAME.replace('-7-', '-8-')}:L:4200`, { remote: OPT_IN, controlDir: '/tmp/karst-ssh-test/', hostPort: 4200, remotePort: 4200 });
    const b = createTicketSandboxBindings({ ...sshDeps(ssh, t), store, manifest: () => manifest, onError: vi.fn(), bridgeRoot: () => undefined });
    await b.stopTicket(store, 7);
    // A re-spin stops the services and starts them again with no new allowHostPorts: only dispose releases -R.
    expect(t.registry.list().map((h) => h.key).sort()).toEqual([`${NAME.replace('-7-', '-8-')}:L:4200`, 'devbox:R:5432'].sort());
    expect(store.db.prepare('SELECT status FROM servers').get()).toEqual({ status: 'stopped' });
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('# karst-ssh-svc-stop'))).toBe(true);
  });
});

describe('a ticket-only backend override (T1417)', () => {
  it('ticketSandboxRunner uses the override when no placement is recorded', () => {
    const sbx = deps({ backends: () => ({}), coreOf: () => 'claude', ticketOverride: () => 'sbx' });
    expect(ticketSandboxRunner(sbx, 7)).toMatchObject({ sandboxName: SBX, runner: { kind: 'sbx' } });
    expect(ticketSandboxRunner(deps({ backends: () => ({}), coreOf: () => 'claude' }), 7)).toBeUndefined();
    expect(ticketSandboxRunner(deps({ backends: () => ({}), coreOf: () => 'claude', ticketOverride: () => 'host' }), 7)).toBeUndefined();
  });

  it('ticketSandboxRunner builds the ssh runner from a ticket-only ssh override, never the host', () => {
    const d = deps({ backends: () => ({}), coreOf: () => 'claude', ticketOverride: () => 'ssh:devbox', sshRunner: fakeSshRunnerDeps(fakeSshProcess()) });
    const expected = fakeSshPlacement(7, 'claude');
    expect(ticketSandboxRunner(d, 7)).toMatchObject({ runner: { kind: 'ssh' }, sandboxName: expected.sandboxName });
    // With no ssh deps it refuses with the reason: it never falls back to a host gate.
    expect(ticketSandboxRunner(deps({ backends: () => ({}), coreOf: () => 'claude', ticketOverride: () => 'ssh:devbox' }), 7)).toMatchObject({
      runner: { kind: 'ssh' }, sandboxName: '',
    });
  });

  it('ticketKillContextOf reads a ticket-only docker override, and the remote daemon for a ticket-only ssh docker override', () => {
    expect(ticketKillContextOf(deps({ backends: () => ({}), coreOf: () => 'opencode', ticketOverride: () => 'docker', dockerProc: fakeDockerProcess() }), 7)).toBeTypeOf('function');
    expect(ticketKillContextOf(deps({ backends: () => ({}), coreOf: () => 'claude', ticketOverride: () => 'sbx' }), 7)).toBeUndefined();
    const ssh = fakeSshDockerRunnerDeps(fakeSshProcess({ '# karst-ssh-docker-user': { stdout: '1000\n1000\n' } }));
    expect(ticketKillContextOf(deps({ backends: () => ({}), coreOf: () => 'opencode', ticketOverride: () => 'ssh:devbox', sshRunner: ssh }), 7)).toBeTypeOf('function');
  });

  it('a ticket-only sandbox is reattached: the project has no agentBackends map', async () => {
    vi.useFakeTimers();
    try {
      const { scheduleSandboxReattach } = await import('./sandboxTicketOps.js');
      const store = openStore(':memory:');
      createTicket(store, { key: 'T-7', title: 't' });
      updateTicketFields(store, 1, { agentBackend: 'sbx' });
      const manifest = { repositories: {} } as unknown as Manifest;
      const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX\n${sbxName({ projectRoot: '/p', ticketId: 1, core: 'claude' })}\n` } });
      const onError = vi.fn();
      expect(scheduleSandboxReattach(deps({ proc, coreOf: () => 'claude' }), store, manifest, 1, () => Promise.resolve(true), onError, 100)).toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(proc.calls[0]!.args).toEqual(['ls', '--json']);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('the default inventory counts a ticket-only selection', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-7', title: 't' });
    updateTicketFields(store, 1, { agentBackend: 'sbx' });
    const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'spawn sbx ENOENT' } });
    const docker = Object.assign(fakeSbxProcess({ 'docker ps': { stdout: '' } }), { pipe: vi.fn() });
    const b = createTicketSandboxBindings({
      ...deps({ backends: () => ({}), coreOf: () => 'claude', proc, dockerProc: docker }),
      store, manifest: () => ({ repositories: {} }) as unknown as Manifest, onError: vi.fn(), bridgeRoot: () => undefined,
    });
    await expect(b.deps.inventory!(1)).rejects.toThrow(/^sbx ls/);
  });

  it('the default inventory counts the remote of a ticket-only ssh override', async () => {
    const { createTicketSandboxBindings } = await import('./sandboxTicketOps.js');
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-7', title: 't' });
    updateTicketFields(store, 1, { agentBackend: 'ssh:devbox' });
    const ssh = fakeSshProcess({ 'karst-ssh-inventory': { code: 1, stderr: 'boom' } });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'NAME\n' } });
    const docker = Object.assign(fakeSbxProcess({ 'docker ps': { stdout: '' } }), { pipe: vi.fn() });
    const b = createTicketSandboxBindings({
      ...deps({ backends: () => ({}), coreOf: () => 'claude', proc, dockerProc: docker, sshRunner: fakeSshRunnerDeps(ssh) }),
      store, manifest: () => ({ repositories: {} }) as unknown as Manifest, onError: vi.fn(), bridgeRoot: () => undefined,
    });
    await expect(b.deps.inventory!(1)).rejects.toThrow(/ssh devbox: listing failed/);
  });
});

describe('a ticket-only ssh override: refusals, listing match and scoping (T1417)', () => {
  const sshOver = (over: Partial<TicketSandboxDeps> = {}): TicketSandboxDeps =>
    deps({ backends: () => ({}), coreOf: () => 'claude', ticketOverride: () => 'ssh:devbox', ...over });
  const refusal = async (d: TicketSandboxDeps, id = 7, core?: string | null): Promise<unknown> =>
    ticketSandboxRunner(d, id, core)!.runner.runGate!('true', [], '/wt');

  it('each reason a ticket-only ssh runner cannot be built refuses with its own message', async () => {
    const ssh = fakeSshRunnerDeps(fakeSshProcess());
    expect(await refusal(sshOver())).toMatchObject({ kind: 'spawnFailed', message: SSH_DEPS_MISSING });
    expect(await refusal(sshOver({ sshRunner: ssh, coreOf: () => 'agy' }))).toMatchObject({ kind: 'spawnFailed', message: 'agy: ssh backend unsupported' });
    expect(await refusal(sshOver({ sshRunner: ssh }), 7, '')).toMatchObject({ kind: 'spawnFailed', message: 'no core: ssh backend unsupported' });
    expect(await refusal(sshOver({ sshRunner: { ...ssh, installId: () => undefined } }))).toMatchObject({ kind: 'spawnFailed', message: 'ssh: the karst install id is not available' });
    // A ticket id that cannot name a workspace refuses too, never throws.
    expect(await refusal(sshOver({ sshRunner: ssh }), 0)).toMatchObject({ kind: 'spawnFailed', message: 'ssh: the karst install id is not available' });
  });

  it('the listing proves a ticket-only ssh workspace through its own remote and name', async () => {
    const name = fakeSshPlacement(7).sandboxName!.slice('devbox/'.length);
    const listed = { runner: 'ssh' as const, name, ticketId: 7, core: 'claude', state: 'running' as const, remote: 'devbox' };
    const d = sshOver({ sshRunner: fakeSshRunnerDeps(fakeSshProcess()), inventory: async () => [listed] });
    expect((await resolveTicketSandbox(d, 7)).listed).toEqual(listed);
    // No core to derive the workspace name from: the ssh item is never picked.
    expect((await resolveTicketSandbox({ ...d, coreOf: () => null }, 7)).listed).toBeUndefined();
    // A non-ssh override names no remote.
    expect((await resolveTicketSandbox({ ...d, ticketOverride: () => 'sbx' }, 7)).listed).toBeUndefined();
  });

  it('a reattach reads only its own project, and an unknown ticket reads every open override', async () => {
    vi.useFakeTimers();
    try {
      const { scheduleSandboxReattach } = await import('./sandboxTicketOps.js');
      const store = openStore(':memory:');
      createTicket(store, { key: 'T-1', title: 'one', projectId: 1 });
      createTicket(store, { key: 'T-2', title: 'two', projectId: 2 });
      updateTicketFields(store, 2, { agentBackend: 'sbx' });
      const manifest = { repositories: {} } as unknown as Manifest;
      const run = (id: number): boolean => scheduleSandboxReattach(deps({ proc: fakeSbxProcess() }), store, manifest, id, () => Promise.resolve(true), vi.fn(), 100);
      expect(run(1)).toBe(false);
      expect(run(2)).toBe(true);
      expect(run(99)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ticketRemoteStopOf (D830, an adopted session)', () => {
  it('is undefined without a recorded ssh placement', () => {
    expect(ticketRemoteStopOf(deps(), 7)).toBeUndefined();
    expect(ticketRemoteStopOf(deps({ placementOf: () => null }), 7)).toBeUndefined();
    expect(ticketRemoteStopOf(deps({ placementOf: () => ({ backend: 'host', core: 'claude', sandboxName: null, reason: null }) }), 7)).toBeUndefined();
    expect(ticketRemoteStopOf(deps({ placementOf: () => ({ backend: 'sbx', core: 'claude', sandboxName: SBX, reason: null }) }), 7)).toBeUndefined();
  });

  it('a recorded ssh placement stops the remote tmux session; without the ssh deps it never runs', async () => {
    const ssh = fakeSshProcess();
    const stop = ticketRemoteStopOf(deps({ placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh) }), 7);
    expect(stop).toBeDefined();
    expect(await stop!()).toBe('stopped');
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('karst-ssh-remote-stop'))).toBe(true);

    const blocked = ticketRemoteStopOf(deps({ placementOf: () => fakeSshPlacement(7) }), 7);
    expect(await blocked!()).toBe('untrusted');
  });

  it('a trusted mode: docker placement has no close stop', () => {
    const ssh = fakeSshProcess();
    expect(ticketRemoteStopOf(deps({ placementOf: () => fakeSshPlacement(7, 'opencode'), worktreeOf: () => '/wt', sshRunner: fakeSshDockerRunnerDeps(ssh) }), 7)).toBeUndefined();
    expect(ssh.calls).toEqual([]);
  });
});
