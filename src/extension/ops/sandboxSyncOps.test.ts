import { configureAccounts, configureRecordedAccountLookup, resetAccounts } from '../../agent/accounts/registry.js';
import { resolveBackend } from '../../agent/backendResolver.js';
import { readClonedWorktree } from '../../agent/clonedWorktree.js';
import { hostHeadFileFor, readHostHead, recordHostHead } from '../../agent/hostHead.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sbxName } from '../../agent/sbx/sbxName.js';
import { sbxCloneDir } from '../../agent/sbx/sbxClone.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDockerProcess } from '../../agent/docker/fakeDockerProcess.js';
import { fakeSbxProcess } from '../../agent/sbx/fakeSbxProcess.js';
import { HOST_SESSION_RUNNER } from '../../agent/sessionRunner.js';
import { fakeSshProcess, type FakeSshProcess } from '../../agent/ssh/fakeSshProcess.js';
import type { TicketPlacement } from '../../store/placement.js';
import { fakeSshDockerRunnerDeps, fakeSshPlacement, fakeSshRunnerDeps, fakeTrustDir } from './fakeSshRunnerDeps.js';
import { resolveLaunchBackend, backendSessionOptions, disposeSandboxOp, sandboxRunnerFor, ensureSandboxInSync, ensureSandboxSynced, stashSandboxAndUpdate, syncSandboxOp, placementOfResolved, type SandboxSyncDeps } from './sandboxSyncOps.js';

function recorder() {
  const infos: string[] = [];
  const errors: string[] = [];
  return {
    infos,
    errors,
    notify: { info: (m: string) => infos.push(m), warn: vi.fn(), error: (m: string) => { errors.push(m); return Promise.resolve(); } },
  };
}

describe('backendSessionOptions ssh remote trust (T1387)', () => {
  const base = { backends: { claude: 'ssh:devbox' as const }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), worktreeCount: 1 };

  it('an untrusted remote resolves to the host with the not-confirmed reason', async () => {
    const out = await resolveLaunchBackend({ ...base, remoteTrust: () => false });
    expect(out.sandboxed).toBe(false);
    expect(out.placement).toEqual({ backend: 'host', core: 'claude', sandboxName: null, reason: "ssh: remote 'devbox' not confirmed" });
  });

  it('a confirmed remote resolves to the ssh placement (no longer "not available")', async () => {
    const resolve = vi.fn(async () => ({
      runner: { kind: 'ssh', enforcesSandbox: false, placeInteractive: () => ({}) } as never,
      line: 'ssh (devbox/karst-abcd1234-7-claude)',
    }));
    const out = await resolveLaunchBackend({ ...base, remoteTrust: () => true, resolve });
    expect(out.placement).toEqual({ backend: 'ssh', core: 'claude', sandboxName: 'devbox/karst-abcd1234-7-claude', reason: null });
    // Off the host: the host-path channels stay off, but autonomy (enforcesSandbox) is separate.
    expect(out.sandboxed).toBe(true);
  });

  it('forwards the trust read to the resolver as remoteTrusted', async () => {
    const resolve = vi.fn(async () => ({ runner: HOST_SESSION_RUNNER, line: 'host (x)' }));
    const remoteTrust = () => false;
    await backendSessionOptions({ ...base, remoteTrust, resolve }).resolveRunner!();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ remoteTrusted: remoteTrust }));
  });

  it('without a trust read, the forwarded remoteTrusted fails closed to false', async () => {
    const resolve = vi.fn(async (_input: { remoteTrusted: (name: string) => boolean }) => ({ runner: HOST_SESSION_RUNNER, line: 'host (x)' }));
    await backendSessionOptions({ ...base, resolve: resolve as never }).resolveRunner!();
    expect(resolve.mock.calls[0]![0].remoteTrusted('devbox')).toBe(false);
  });
});

describe('backendSessionOptions multi-repo guard (F4/F13 v1)', () => {
  it.each([['claude', 'sbx'], ['opencode2', 'docker']] as const)('a multi-repo %s ticket resolves to the host without touching a sandbox', async (core, kind) => {
    const resolve = vi.fn();
    const warn = vi.fn();
    const opts = backendSessionOptions({ backends: { [core]: kind }, core, projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), warn, resolve, worktreeCount: 2 });
    const out = await opts.resolveRunner!();
    expect(out.runner.kind).toBe('host');
    expect(out.line).toContain('multi-repo');
    expect(resolve).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(opts.bridgeFor).toBeUndefined();
  });
  it('logs the host decision through onBackend and defaults a missing count to single-repo', async () => {
    const info = vi.fn();
    const multi = backendSessionOptions({ backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info, worktreeCount: 2 });
    multi.onBackend!('host (multi-repo ticket: no sandbox in v1)');
    expect(info).toHaveBeenCalledWith('[session] ticket K-7 backend: host (multi-repo ticket: no sandbox in v1)');
    const resolve = vi.fn(async () => ({ runner: { kind: 'sbx' }, line: 'sbx (x)' }) as never);
    await backendSessionOptions({ backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve }).resolveRunner!();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('a host-backend core with several repos is untouched by the guard (it is host already)', async () => {
    const resolve = vi.fn(async () => ({ runner: { kind: 'host' }, line: 'host (agentBackends.claude: host)' }) as never);
    const out = await backendSessionOptions({ backends: { claude: 'host' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve, worktreeCount: 3 }).resolveRunner!();
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(out.line).toBe('host (agentBackends.claude: host)');
  });

  it('a single-repo ticket still resolves normally', async () => {
    const resolve = vi.fn(async () => ({ runner: { kind: 'sbx' }, line: 'sbx (x)' }) as never);
    await backendSessionOptions({ backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve, worktreeCount: 1 }).resolveRunner!();
    expect(resolve).toHaveBeenCalled();
  });
});

describe('backendSessionOptions', () => {
  it('adds nothing when agentBackends is absent', () => {
    expect(backendSessionOptions({ backends: undefined, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn() })).toEqual({});
  });

  it('resolves per launch and logs the backend line', async () => {
    const resolved = { runner: HOST_SESSION_RUNNER, line: 'host (sbx not signed in)' };
    const resolve = vi.fn().mockResolvedValue(resolved);
    const info = vi.fn();
    const extendBackendStep = vi.fn();
    const opts = backendSessionOptions({ backends: { claude: 'sbx', codex: 'sbx' }, core: 'codex', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info, resolve, extendBackendStep });
    await expect(opts.resolveRunner!()).resolves.toBe(resolved);
    expect(resolve).toHaveBeenCalledWith({ backends: { claude: 'sbx', codex: 'sbx' }, core: 'codex', projectRoot: '/p', ticketId: 7, remoteTrusted: expect.any(Function), extendBackendStep });
    opts.onBackend!(resolved.line);
    expect(info).toHaveBeenCalledWith('[session] ticket K-7 backend: host (sbx not signed in)');
  });
});

describe('backendSessionOptions per-ticket opt-out and visible fallback (arch:AC-32)', () => {
  const base = { core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn() };
  const sbxOk = { runner: { ...HOST_SESSION_RUNNER, kind: 'sbx' as const }, line: 'sbx (n)' };
  const onHost = (reason: string) => ({ runner: HOST_SESSION_RUNNER, line: `host (${reason})` });

  it('a ticket host opt-out resolves with backend host, even for a sandbox project', async () => {
    const resolve = vi.fn().mockResolvedValue(onHost('agentBackends.claude: host'));
    const opts = backendSessionOptions({ ...base, backends: { claude: 'sbx', codex: 'sbx' }, ticketOverride: 'host', resolve, warn: vi.fn() });
    await opts.resolveRunner!();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ backends: { claude: 'host', codex: 'sbx' } }));
  });

  it('a null override follows the project', async () => {
    const resolve = vi.fn().mockResolvedValue(sbxOk);
    await backendSessionOptions({ ...base, core: 'opencode', backends: { opencode: 'docker', opencode2: 'docker' }, ticketOverride: null, resolve, warn: vi.fn() }).resolveRunner!();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ backends: { opencode: 'docker', opencode2: 'docker' } }));
  });

  it('warns "running prompted on host: <reason>" when a chosen sandbox backend is unavailable', async () => {
    const warn = vi.fn();
    const resolve = vi.fn().mockResolvedValue(onHost('sbx not signed in (run `sbx login`)'));
    await backendSessionOptions({ ...base, backends: { claude: 'sbx', codex: 'sbx' }, resolve, warn }).resolveRunner!();
    expect(warn).toHaveBeenCalledWith('K-7 runs prompted on the host: sbx not signed in (run `sbx login`)');
  });

  it('says nothing when the sandbox started, when the project is host, or after an explicit opt-out', async () => {
    const warn = vi.fn();
    await backendSessionOptions({ ...base, backends: { claude: 'sbx', codex: 'sbx' }, resolve: vi.fn().mockResolvedValue(sbxOk), warn }).resolveRunner!();
    await backendSessionOptions({ ...base, backends: {}, resolve: vi.fn().mockResolvedValue(onHost('agentBackends.claude: host')), warn }).resolveRunner!();
    await backendSessionOptions({ ...base, backends: { claude: 'sbx', codex: 'sbx' }, ticketOverride: 'host', resolve: vi.fn().mockResolvedValue(onHost('agentBackends.claude: host')), warn }).resolveRunner!();
    expect(warn).not.toHaveBeenCalled();
  });

  it('sets both backendCoreKey and core in backends for resolveRunner when antigravity has host opt-out', async () => {
    const resolve = vi.fn().mockResolvedValue(onHost('agentBackends.agy: host'));
    const opts = backendSessionOptions({
      ...base,
      core: 'antigravity',
      backends: { agy: 'docker' },
      ticketOverride: 'host',
      resolve,
      warn: vi.fn(),
    });
    await opts.resolveRunner!();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      backends: expect.objectContaining({ agy: 'host', antigravity: 'host' }),
    }));
  });

  it('adds nothing when there is no project map and no ticket override', () => {
    expect(backendSessionOptions({ ...base, backends: undefined })).toEqual({});
    expect(backendSessionOptions({ ...base, backends: undefined, ticketOverride: null })).toEqual({});
  });

  it('a ticket-only override reaches the resolver through a one-entry map (T1417)', async () => {
    const resolve = vi.fn().mockResolvedValue(onHost('agentBackends.claude: host'));
    const opts = backendSessionOptions({
      ...base,
      backends: undefined,
      ticketOverride: 'ssh:devbox',
      remotes: { devbox: { host: 'vm', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' } },
      resolve,
      warn: vi.fn(),
    });
    await opts.resolveRunner!();
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({
      backends: { claude: 'ssh:devbox' },
      remotes: { devbox: { host: 'vm', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' } },
    }));
  });

  it('an override the core cannot use runs prompted on the host with the full reason (T1417)', async () => {
    const warn = vi.fn();
    const resolve = vi.fn();
    const opts = backendSessionOptions({ ...base, backends: undefined, ticketOverride: 'ssh:gone', remotes: {}, resolve, warn });
    const out = await opts.resolveRunner!();
    const reason = "ticket backend ssh:gone not usable for claude: ssh: remote 'gone' is not in remotes";
    expect(out).toEqual({ runner: HOST_SESSION_RUNNER, line: `host (${reason})` });
    expect(warn).toHaveBeenCalledWith(`K-7 runs prompted on the host: ${reason}`);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('an unusable override logs its backend line and needs no warn callback (T1417)', async () => {
    const info = vi.fn();
    const opts = backendSessionOptions({ ...base, info, backends: undefined, ticketOverride: 'ssh:gone', remotes: {}, resolve: vi.fn() });
    opts.onBackend!('host (x)');
    expect(info).toHaveBeenCalledWith('[session] ticket K-7 backend: host (x)');
    await expect(opts.resolveRunner!()).resolves.toMatchObject({ runner: HOST_SESSION_RUNNER });
  });

  it('a multi-repo ticket stays host with any override (T1417)', async () => {
    const resolve = vi.fn();
    const out = await backendSessionOptions({ ...base, backends: undefined, ticketOverride: 'sbx', resolve, worktreeCount: 2 }).resolveRunner!();
    expect(out.runner.kind).toBe('host');
    expect(out.line).toContain('multi-repo');
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('backendSessionOptions bridgeFor', () => {
  it('passes bridgeFor through only with a backend and forwards bridgeDir to resolve', async () => {
    const bridgeFor = vi.fn().mockResolvedValue({ dir: '/g/bridge/7' });
    const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'host (done)' });
    const base = { core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), bridgeFor, resolve };
    const opts = backendSessionOptions({ ...base, backends: { claude: 'sbx', codex: 'sbx' } });
    expect(opts.bridgeFor).toBe(bridgeFor);
    await opts.resolveRunner!();
    expect(bridgeFor).toHaveBeenCalledWith(7);
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ bridgeDir: '/g/bridge/7' }));
    expect(backendSessionOptions({ ...base, backends: undefined })).toEqual({});
  });
});

const LISTED = { 'sbx ls': { stdout: `NAME\n${sbxName({ projectRoot: '/p', ticketId: 7, core: 'claude' })}` } };

describe('probeOf', () => {
  it('falls back to hasSandbox when the runner has no tri-state probe', async () => {
    const { probeOf } = await import('./sandboxSyncOps.js');
    await expect(probeOf({ hasSandbox: async () => true } as never)).resolves.toEqual({ state: 'present' });
    await expect(probeOf({ hasSandbox: async () => false } as never)).resolves.toEqual({ state: 'absent' });
    await expect(probeOf({} as never)).resolves.toEqual({ state: 'absent' });
  });
});

describe('syncSandboxOp', () => {
  const target = { ticketId: 7, ticketLabel: 'K-7', core: 'claude', worktree: { path: '/wt/a', branch: 'feat/x' } };

  it('fast-forwards and reports success', async () => {
    const r = recorder();
    const proc = fakeSbxProcess(LISTED);
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, target)).resolves.toBe(true);
    expect(r.infos).toEqual([expect.stringMatching(/^K-7: fast-forwarded feat\/x to the sbx sandbox's commits\.$/)]);
    expect(r.errors).toEqual([]);
  });

  it('reports a refused sync', async () => {
    const r = recorder();
    const proc = fakeSbxProcess({ ...LISTED, 'git -C /wt/a merge-base': { code: 1 } });
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, target)).resolves.toBe(false);
    expect(r.errors).toEqual([expect.stringMatching(/^The sandbox of K-7 did not sync: refused: .*never forced/)]);
    expect(r.infos).toEqual([]);
  });

  it('refuses a ticket without a worktree or an sbx core, running nothing', async () => {
    const r = recorder();
    const proc = fakeSbxProcess();
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, { ...target, worktree: undefined })).resolves.toBe(false);
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, { ...target, worktree: { path: '/wt/a', branch: null } })).resolves.toBe(false);
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, { ...target, core: 'gemini' })).resolves.toBe(false);
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, { ...target, core: null })).resolves.toBe(false);
    expect(r.errors).toEqual([
      'The sandbox of K-7 did not sync. The ticket has no worktree branch.',
      'The sandbox of K-7 did not sync. The ticket has no worktree branch.',
      'K-7 has no sandbox (core gemini).',
      'K-7 has no sandbox (core unknown).',
    ]);
    expect(proc.calls).toEqual([]);
  });

  it('an sbx CLI that cannot run blocks the manual sync with the reason, syncing nothing', async () => {
    const r = recorder();
    const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'spawn sbx ENOENT' } });
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc }, target)).resolves.toBe(false);
    expect(r.errors).toEqual([expect.stringContaining('sbx CLI not runnable from the extension host')]);
    expect(proc.calls.some((c) => c.args.includes('karst-bundle'))).toBe(false);
  });

  describe('with an open conflict', () => {
    const wrapped = (refresh: { code: number; stdout?: string } | undefined) => {
      const inner = fakeSbxProcess(LISTED);
      return {
        calls: inner.calls,
        run: async (c: string, args: readonly string[], o?: Parameters<typeof inner.run>[2]) => {
          const r = await inner.run(c, args, o);
          if (refresh && args.includes('karst-refresh')) return { code: refresh.code, stdout: refresh.stdout ?? '', stderr: '' };
          if (c === 'git' && args.includes('bundle') && r.code === 0) writeFileSync(args[args.indexOf('-q') + 1]!, 'b');
          return r;
        },
      };
    };
    const deps = (proc: ReturnType<typeof wrapped>, conflictBaseRef: (id: number) => string | null) => {
      const r = recorder();
      return { r, d: { notify: r.notify, projectRoot: '/p', placementOf: () => null, proc, conflictBaseRef, evidenceDirOf: () => mkdtempSync(join(tmpdir(), 'karst-sync-')) } };
    };
    it('also ships the fresh base into the clone', async () => {
      const proc = wrapped(undefined);
      const { d } = deps(proc, () => 'develop');
      await expect(syncSandboxOp(d, target)).resolves.toBe(true);
      expect(proc.calls.filter((c) => c.args.includes('karst-refresh'))).toHaveLength(1);
      expect(proc.calls.some((c) => c.args.includes('bundle') && c.args.join(' ').includes('develop'))).toBe(true);
    });
    it('no conflict, no refresh', async () => {
      const proc = wrapped(undefined);
      const { d } = deps(proc, () => null);
      await expect(syncSandboxOp(d, target)).resolves.toBe(true);
      expect(proc.calls.some((c) => c.args.includes('karst-refresh'))).toBe(false);
    });
    it('a refresh failure is a sync error', async () => {
      const proc = wrapped({ code: 4 });
      const { r, d } = deps(proc, () => 'develop');
      await expect(syncSandboxOp(d, target)).resolves.toBe(false);
      expect(r.errors).toEqual([expect.stringContaining('did not sync')]);
    });
  });

  it('a listed-absent sandbox has nothing to sync manually', async () => {
    const r = recorder();
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ 'sbx ls': { stdout: 'NAME' } }) }, target)).resolves.toBe(false);
    expect(r.errors).toEqual(['K-7 has no sandbox to sync.']);
  });

  it.each(['opencode', 'opencode2'])('syncs a %s ticket from its docker clone', async (core) => {
    const r = recorder();
    const dockerProc = fakeDockerProcess();
    const temp = { make: () => Promise.resolve('/tmp/k1'), remove: () => Promise.resolve() };
    await expect(syncSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, dockerProc, temp, platform: 'darwin' }, { ...target, core })).resolves.toBe(true);
    expect(r.infos).toEqual(["K-7: fast-forwarded feat/x to the docker sandbox's commits."]);
    const bundle = dockerProc.calls.find((c) => c.args.includes('karst-bundle'))!;
    expect(bundle.command).toBe('docker');
    expect(bundle.args.some((a) => new RegExp(`^type=volume,source=karst-[0-9a-f]{8}-7-${core}-repo,target=/work,readonly$`).test(a))).toBe(true);
    expect(bundle.args.join(' ')).not.toContain('--user');
  });

  it('runs the docker sync helpers as the host uid on linux', async () => {
    const dockerProc = fakeDockerProcess();
    const temp = { make: () => Promise.resolve('/tmp/k1'), remove: () => Promise.resolve() };
    await syncSandboxOp({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, dockerProc, temp, platform: 'linux' }, { ...target, core: 'opencode' });
    expect(dockerProc.calls.find((c) => c.args.includes('karst-bundle'))!.args).toContain('--user');
  });
});

describe('backendSessionOptions worktree', () => {
  it('passes the worktree branch and debug to the resolver only when present', async () => {
    const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'x' });
    const debug = vi.fn();
    const opts = backendSessionOptions({ backends: { opencode: 'docker', opencode2: 'docker' }, core: 'opencode', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), worktree: { path: '/wt', branch: 'b' }, debug, resolve });
    await opts.resolveRunner!();
    expect(resolve).toHaveBeenCalledWith({ backends: { opencode: 'docker', opencode2: 'docker' }, core: 'opencode', projectRoot: '/p', ticketId: 7, worktree: { hostWorktreePath: '/wt', branch: 'b' }, log: debug, docker: { debug }, remoteTrusted: expect.any(Function) });
    const bare = backendSessionOptions({ backends: { opencode: 'docker', opencode2: 'docker' }, core: 'opencode', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), worktree: { path: '/wt', branch: null }, resolve });
    await bare.resolveRunner!();
    expect(resolve).toHaveBeenLastCalledWith({ backends: { opencode: 'docker', opencode2: 'docker' }, core: 'opencode', projectRoot: '/p', ticketId: 7, remoteTrusted: expect.any(Function) });
  });
});

describe('disposeSandboxOp', () => {
  const target = { ticketId: 7, ticketLabel: 'K-7', core: 'claude', worktree: { path: '/wt/a', branch: 'feat/x' } };

  it('removes the sandbox, THEN the ticket bridge, and reports it', async () => {
    const r = recorder();
    const order: string[] = [];
    const proc = fakeSbxProcess();
    const run = proc.run;
    const traced = { ...proc, run: (c: string, a: readonly string[], o?: never) => { order.push(`${c} ${a[0]}`); return run(c, a, o); } };
    const bridges = { dispose: vi.fn(async (id: number) => { order.push(`bridge ${id}`); }) };
    await expect(disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc: traced, bridges }, target)).resolves.toBe(true);
    expect(order.at(-1)).toBe('bridge 7');
    expect(order).toContain('sbx rm');
    expect(proc.calls.some((c) => c.args.join(' ').includes('-C /wt/a remote remove'))).toBe(true);
    expect(r.infos).toEqual(['Removed the sandbox of K-7.']);
    expect(r.errors).toEqual([]);
  });

  it('keeps the bridge dir when the sandbox removal fails, and reports it', async () => {
    const r = recorder();
    const proc = { run: () => Promise.reject(new Error('sbx gone')) };
    const bridges = { dispose: vi.fn(async () => {}) };
    await expect(disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc, bridges }, target)).resolves.toBe(false);
    expect(bridges.dispose).not.toHaveBeenCalled();
    expect(r.errors).toEqual(['The sandbox of K-7 was not removed: sbx gone']);
    const r2 = recorder();
    await disposeSandboxOp({ notify: r2.notify, projectRoot: '/p', placementOf: () => null, proc: { run: () => Promise.reject('x') }, bridges }, target);
    expect(r2.errors).toEqual(['The sandbox of K-7 was not removed: x']);
  });

  it('a bridge removal failure is reported after the sandbox is gone', async () => {
    const r = recorder();
    const bridges = { dispose: vi.fn(async () => { throw new Error('EBUSY'); }) };
    await expect(disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess(), bridges }, target)).resolves.toBe(false);
    expect(r.errors).toEqual(['Removed the sandbox of K-7. The evidence folder stays: EBUSY']);
  });

  it('reports when the bridge registry is not ready, touching nothing', async () => {
    const r = recorder();
    const proc = fakeSbxProcess();
    await expect(disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc, bridges: undefined }, target)).resolves.toBe(false);
    expect(proc.calls).toEqual([]);
    expect(r.errors).toEqual(['The sandbox of K-7 was not removed. The hook endpoint is still starting. Try again.']);
  });

  it('refuses a ticket without a worktree or a sandbox core, touching nothing', async () => {
    const r = recorder();
    const bridges = { dispose: vi.fn(async () => {}) };
    await expect(disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess(), bridges }, { ...target, worktree: undefined })).resolves.toBe(false);
    await expect(disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess(), bridges }, { ...target, core: 'gemini' })).resolves.toBe(false);
    expect(bridges.dispose).not.toHaveBeenCalled();
    await disposeSandboxOp({ notify: r.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess(), bridges }, { ...target, core: null });
    expect(r.errors).toEqual(['K-7 has no worktree branch.', 'K-7 has no sandbox (core gemini).', 'K-7 has no sandbox (core unknown).']);
  });
});

describe('backendSessionOptions: baseline host ports (arch:AC-32)', () => {
  it('hands the docker resolver the baseline ports, alone or with debug', async () => {
    const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'x' });
    const base = { backends: { opencode: 'docker', opencode2: 'docker' } as const, core: 'opencode', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve };
    await backendSessionOptions({ ...base, hostPorts: [5432] }).resolveRunner!();
    expect(resolve.mock.calls[0]![0].docker).toEqual({ hostPorts: [5432] });
    const debug = vi.fn();
    await backendSessionOptions({ ...base, hostPorts: [5432], debug }).resolveRunner!();
    expect(resolve.mock.calls[1]![0].docker).toEqual({ hostPorts: [5432], debug });
    await backendSessionOptions({ ...base, debug }).resolveRunner!();
    expect(resolve.mock.calls[2]![0].docker).toEqual({ debug });
    await backendSessionOptions(base).resolveRunner!();
    expect(resolve.mock.calls[3]![0]).not.toHaveProperty('docker');
  });

  it('forwards the baseline ports of an ssh docker backend to the resolver (D822)', async () => {
    const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'x' });
    const remotes = { devbox: { host: 'vm.example.com', user: 'karst', mode: 'docker' as const, remoteDir: '/srv/karst' } };
    const base = {
      backends: { opencode: 'ssh:devbox', opencode2: 'ssh:devbox' } as const, core: 'opencode', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve,
      remotes, remoteTrust: () => true,
    };
    await backendSessionOptions({ ...base, hostPorts: [5432] }).resolveRunner!();
    const call = resolve.mock.calls[0]![0] as Record<string, unknown>;
    expect(call.docker).toEqual({ hostPorts: [5432] });
    // The remote definition rides along; `resolveSsh` refuses non-empty host ports in docker mode (D823).
    expect(call.remotes).toEqual(remotes);
    expect((call.remoteTrusted as (name: string) => boolean)('devbox')).toBe(true);
  });
});

describe('ensureSandboxSynced (arch:AC-32 choke point)', () => {
  const target = { ticketId: 7, ticketLabel: 'K-7', core: 'claude', worktree: { path: '/wt/a', branch: 'feat/x' } };

  it('fast-forwards a sandboxed ticket', async () => {
    const proc = fakeSbxProcess(LISTED);
    await expect(ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target)).resolves.toEqual({ ok: true });
    expect(proc.calls.length).toBeGreaterThan(0);
  });

  it('a host ticket (no sandbox core) runs nothing', async () => {
    const proc = fakeSbxProcess(LISTED);
    await expect(ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, { ...target, core: 'none' })).resolves.toEqual({ ok: true });
    await expect(ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, { ...target, core: null })).resolves.toEqual({ ok: true });
    expect(proc.calls).toEqual([]);
  });

  it('a non-fast-forward is reported as diverged, never forced', async () => {
    const proc = fakeSbxProcess({ ...LISTED, 'git -C /wt/a merge-base': { code: 1 } });
    const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target);
    expect(r).toMatchObject({ ok: false, diverged: true, reason: expect.stringContaining('not a fast-forward') });
  });

  describe('host head record and rewrite classification (arch:AC-51)', () => {
    const OLD = 'a'.repeat(40); const CLONE = 'b'.repeat(40); const HOST = 'c'.repeat(40);
    const bridge = () => join(mkdtempSync(join(tmpdir(), 'karst-hh-')), 'events', '7');
    const answers = (refused: boolean) => ({
      'git -C /wt/a rev-parse HEAD': { stdout: `${HOST}\n` },
      'git -C /wt/a rev-parse --verify --quiet HEAD': { stdout: `${HOST}\n` },
      'git -C /wt/a rev-parse --verify --quiet refs/karst/sandbox/feat/x^{commit}': { stdout: `${CLONE}\n` },
      [`git -C /wt/a merge-base --is-ancestor HEAD ${CLONE}`]: { code: refused ? 1 : 0 },
      [`git -C /wt/a merge-base --is-ancestor ${CLONE} HEAD`]: { code: refused ? 1 : 0 }, // refused = diverged: neither is an ancestor
      [`git -C /wt/a merge-base --is-ancestor ${OLD} ${CLONE}`]: { code: 0 },
      [`git -C /wt/a merge-base --is-ancestor ${OLD} ${HOST}`]: { code: 1 },
    });

    it('records the host head after a good sync, and not after a refused one', async () => {
      const dir = bridge();
      const ok = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ ...LISTED, ...answers(false) }), evidenceDirOf: () => dir }, target);
      expect(ok).toEqual({ ok: true });
      expect(await readHostHead(hostHeadFileFor(dir), '/wt/a')).toBe(HOST);
      const other = bridge();
      await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ ...LISTED, ...answers(true) }), evidenceDirOf: () => other }, target);
      expect(await readHostHead(hostHeadFileFor(other), '/wt/a')).toBeUndefined();
    });

    it('classifies a refusal as rewritten when the recorded head is in the clone but not the host, and says so', async () => {
      const dir = bridge();
      await recordHostHead(hostHeadFileFor(dir), '/wt/a', OLD);
      const flags: boolean[] = [];
      const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ ...LISTED, ...answers(true) }), evidenceDirOf: () => dir, onRewritten: (_id, v) => flags.push(v) }, target);
      expect(r).toMatchObject({ ok: false, diverged: true, rewritten: true });
      expect(flags).toEqual([true]);
    });

    it('with no record and no reflog it stays plain divergence', async () => {
      const flags: boolean[] = [];
      const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ ...LISTED, ...answers(true) }), evidenceDirOf: () => bridge(), onRewritten: (_id, v) => flags.push(v) }, target);
      expect(r).toMatchObject({ ok: false, diverged: true });
      expect(r).not.toHaveProperty('rewritten');
      expect(flags).toEqual([false]);
    });

    it('the manual sync says how to carry a rewritten branch, and a later good sync clears the flag', async () => {
      const dir = bridge();
      await recordHostHead(hostHeadFileFor(dir), '/wt/a', OLD);
      const rec = recorder(); const flags: boolean[] = [];
      await syncSandboxOp({ notify: rec.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ ...LISTED, ...answers(true) }), evidenceDirOf: () => dir, onRewritten: (_id, v) => flags.push(v) }, target);
      expect(rec.errors[0]).toContain('Carry sandbox commits onto host branch');
      await syncSandboxOp({ notify: rec.notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess({ ...LISTED, ...answers(false) }), evidenceDirOf: () => dir, onRewritten: (_id, v) => flags.push(v) }, target);
      expect(flags).toEqual([true, false]);
    });
  });

  it('a sandbox without a worktree branch is a plain failure', async () => {
    const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess(LISTED) }, { ...target, worktree: undefined });
    expect(r).toMatchObject({ ok: false, diverged: false });
  });

  it('a throwing runner is a transient failure, not an exception', async () => {
    const proc = fakeSbxProcess(LISTED);
    const boom = { ...proc, run: (...a: Parameters<typeof proc.run>) => { if (a[1][0] === 'ls') return proc.run(...a); throw new Error('daemon gone'); } } as unknown as typeof proc;
    const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: boom }, target);
    expect(r).toMatchObject({ ok: false, diverged: false });
  });

  it('sandboxed ticket + sbx exit 127 (ENOENT) is blocked with the reason, never ok (AC-39)', async () => {
    const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'spawn sbx ENOENT' } });
    const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target);
    expect(r).toEqual({ ok: false, diverged: false, unknown: true, reason: expect.stringMatching(/^sbx CLI not runnable from the extension host: `sbx` was not found on the PATH \(spawn sbx ENOENT\)/) });
    expect(proc.calls.some((c) => c.args.includes('karst-bundle'))).toBe(false);
  });

  it('a signed-out or failing sbx ls (other non-zero exit) is unknown too', async () => {
    const proc = fakeSbxProcess({ 'sbx ls': { code: 1, stderr: 'not signed in' } });
    const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target);
    expect(r).toMatchObject({ ok: false, unknown: true, reason: expect.stringContaining('not signed in') });
  });

  it('a probe that throws is unknown, not absent', async () => {
    const boom = { run: () => Promise.reject(new Error('EPERM')) } as never;
    const r = await ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: boom }, target);
    expect(r).toMatchObject({ ok: false, unknown: true, reason: expect.stringContaining('EPERM') });
  });

  it('docker core: no such volume is a host ticket; a missing CLI or down daemon is blocked', async () => {
    const dt = { ...target, core: 'opencode2' };
    const run = (answer: Record<string, { code: number; stderr: string }>) => ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, dockerProc: fakeDockerProcess(answer) }, dt);
    await expect(run({ 'docker volume inspect': { code: 1, stderr: 'Error: No such volume: karst-x' } })).resolves.toEqual({ ok: true });
    await expect(run({ 'docker volume inspect': { code: 127, stderr: 'spawn docker ENOENT' } })).resolves.toMatchObject({ ok: false, unknown: true, reason: expect.stringContaining('docker CLI not runnable') });
    await expect(run({ 'docker volume inspect': { code: 1, stderr: 'Cannot connect to the Docker daemon' } })).resolves.toMatchObject({ ok: false, unknown: true });
  });

  it('a sandbox that `ls` does not list is a host ticket even when ls succeeds (D244)', async () => {
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'NAME\nother-sandbox' } });
    await expect(ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target)).resolves.toEqual({ ok: true });
    expect(proc.calls.some((c) => c.args.includes('karst-bundle'))).toBe(false);
  });

  it('serialises concurrent syncs of one ticket', async () => {
    let active = 0; let peak = 0;
    const proc = fakeSbxProcess(LISTED);
    const slow = { ...proc, run: async (...a: Parameters<typeof proc.run>) => { active += 1; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 3)); active -= 1; return proc.run(...a); } } as typeof proc;
    const deps = { notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: slow };
    await Promise.all([ensureSandboxSynced(deps, target), ensureSandboxSynced(deps, target)]);
    expect(peak).toBe(1);
  });
  it('a host ticket (sbx listed it absent) runs no sync and spawns no sbx bundle (D244)', async () => {
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'NAME' } });
    await expect(ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target)).resolves.toEqual({ ok: true });
    expect(proc.calls.some((c) => c.args.includes('karst-bundle'))).toBe(false);
  });

  it('on-disk evidence is no tiebreak: a recorded head with an absent listing is a host ticket', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'karst-hh-')), 'events', '7');
    await recordHostHead(hostHeadFileFor(dir), '/wt/a', 'c'.repeat(40));
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'NAME' } });
    await expect(ensureSandboxSynced({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc, evidenceDirOf: () => dir }, target)).resolves.toEqual({ ok: true });
  });
});

describe('resolveLaunchBackend (instructions follow the runner, F1)', () => {
  const base = { backends: { opencode2: 'docker' as const }, core: 'opencode2', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn() };
  const paths = { dir: '/g/events/7', runDir: '/karst-bridge/7' } as never;

  it('a sandbox runner reports the container-visible run dir and is handed over, not resolved twice', async () => {
    const runner = { kind: 'docker', enforcesSandbox: true, bridgeRunDir: (p: { runDir: string }) => p.runDir } as never;
    const resolve = vi.fn(async () => ({ runner, line: 'docker (x)' }));
    const out = await resolveLaunchBackend({ ...base, resolve, bridgeFor: async () => paths });
    expect(out).toMatchObject({ sandboxed: true, runDir: '/karst-bridge/7' });
    await out.options.resolveRunner!();
    await out.options.resolveRunner!();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  describe('sbx proxy launch (@arch:AC-51)', () => {
    const oauth = { grants: { issue: vi.fn(), release: vi.fn() }, tokenAccounts: new Set(['work']) };
    const mk = (prepareLaunch?: unknown) => ({ kind: 'sbx', enforcesSandbox: true, ...(prepareLaunch ? { prepareLaunch } : {}), bridgeRunDir: (p: { dir: string }) => p.dir }) as never;
    it('reads the token accounts at each resolve and hands them to the backend resolver', async () => {
      const resolve = vi.fn(async () => ({ runner: mk(), line: 'sbx' }));
      const oauthNow = vi.fn(async () => oauth);
      await resolveLaunchBackend({ ...base, resolve, oauth: oauthNow, bridgeFor: async () => paths });
      expect(oauthNow).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ oauth }));
    });
    it('prepares the launch, which issues the key, before the launch is handed back', async () => {
      const prepare = vi.fn(async () => ({ ok: true as const }));
      const out = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(prepare), line: 'sbx' }), bridgeFor: async () => paths });
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(out.sandboxed).toBe(true);
    });
    it('stops the launch with the reason when the prepare fails', async () => {
      const prepare = vi.fn(async () => ({ ok: false as const, reason: 'proxy is down' }));
      await expect(resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(prepare), line: 'sbx' }), bridgeFor: async () => paths })).rejects.toThrow('K-7: proxy is down');
    });
    it('stops the launch with a reason when a new sandbox needs a guest setup but no bridge gives a link step', async () => {
      const runner = { ...(mk(async () => ({ ok: true as const })) as object), linkTranscripts: async () => ({ ok: true as const }), guestSetupPending: () => true } as never;
      await expect(resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'sbx' }) })).rejects.toThrow(/K-7: .*bridge/);
    });
    it('a failed guest setup stops the launch with its own reason, not the transcript warning', async () => {
      const info = vi.fn();
      const runner = { ...(mk(async () => ({ ok: true as const })) as object), linkTranscripts: async () => ({ ok: false as const, reason: 'sbx policy allow failed: denied' }), guestSetupPending: () => true } as never;
      const out = await resolveLaunchBackend({ ...base, info, worktree: { path: '/wt/b', branch: 'k/b' }, resolve: async () => ({ runner, line: 'sbx' }), bridgeFor: async () => paths });
      await expect(out.linkTranscripts!()).rejects.toThrow(/K-7: .*sbx policy allow failed: denied/);
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining('token usage'));
    });
    it('hands back the abort of the launch, which gives the key back', async () => {
      const abortLaunch = vi.fn(async () => undefined);
      const runner = { ...(mk(async () => ({ ok: true as const })) as object), abortLaunch } as never;
      const out = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'sbx' }), bridgeFor: async () => paths });
      await out.abortLaunch!();
      expect(abortLaunch).toHaveBeenCalledTimes(1);
      expect((await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(), line: 'sbx' }), bridgeFor: async () => paths })).abortLaunch).toBeUndefined();
    });
    it('keeps the launch error when the give-back of the key fails too', async () => {
      const abortLaunch = vi.fn(async () => { throw new Error('revoke failed'); });
      const runner = { ...(mk(async () => ({ ok: false as const, reason: 'proxy is down' })) as object), abortLaunch } as never;
      await expect(resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'sbx' }), bridgeFor: async () => paths })).rejects.toThrow('proxy is down');
      expect(abortLaunch).toHaveBeenCalledTimes(1);
    });
    it('launches a runner with no sandbox probe, no run dir and no bridge, and records no clone without a bridge', async () => {
      const runner = { kind: 'sbx', enforcesSandbox: true } as never;
      const syncExisting = vi.fn(async () => ({ ok: true as const }));
      const out = await resolveLaunchBackend({ ...base, worktree: { path: '/wt/b', branch: 'k/b' }, syncExisting, resolve: async () => ({ runner, line: 'sbx' }) });
      expect(out.sandboxed).toBe(true);
      expect(syncExisting).not.toHaveBeenCalled();
      expect(out.runDir).toBeUndefined();
      expect(out.bridge).toBeUndefined();
      const withBridge = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'sbx' }), bridgeFor: async () => paths });
      expect(withBridge.runDir).toBeUndefined();
      expect(withBridge.bridge).toEqual(paths);
    });
    it('does not prepare a host runner', async () => {
      const prepare = vi.fn();
      const host = { kind: 'host', enforcesSandbox: false, prepareLaunch: prepare } as never;
      await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: host, line: 'host (x)' }) });
      expect(prepare).not.toHaveBeenCalled();
    });
  });

  it('hands back the transcript link step without running it; a failed link only logs and the launch proceeds', async () => {
    const worktree = { path: '/wt/b', branch: 'k/b' };
    const link = vi.fn(async () => ({ ok: true as const }));
    const mk = (linkTranscripts: unknown) => ({ kind: 'sbx', enforcesSandbox: true, linkTranscripts, bridgeRunDir: (p: { dir: string }) => p.dir }) as never;
    const first = await resolveLaunchBackend({ ...base, worktree, resolve: async () => ({ runner: mk(link), line: 'sbx' }), bridgeFor: async () => paths });
    // The resolve step (inside the 180 s limit) never creates or links.
    expect(link).not.toHaveBeenCalled();
    await first.linkTranscripts!();
    expect(link).toHaveBeenCalledWith({ bridgeDir: '/g/events/7', hostWorktreePath: '/wt/b' });
    const info = vi.fn();
    const failing = vi.fn(async () => ({ ok: false as const, reason: 'busy' }));
    const out = await resolveLaunchBackend({ ...base, info, worktree, resolve: async () => ({ runner: mk(failing), line: 'sbx' }), bridgeFor: async () => paths });
    expect(out.sandboxed).toBe(true);
    expect(info).not.toHaveBeenCalled();
    await out.linkTranscripts!();
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/warning: K-7: sandbox transcripts are not linked.*busy/));
    const throwing = vi.fn(async () => { throw new Error('spawn'); });
    const info2 = vi.fn();
    const thrown = await resolveLaunchBackend({ ...base, info: info2, worktree, resolve: async () => ({ runner: mk(throwing), line: 'sbx' }), bridgeFor: async () => paths });
    await expect(thrown.linkTranscripts!()).resolves.toBeUndefined();
    expect(info2).toHaveBeenCalledWith(expect.stringContaining('not linked, token usage will not be counted: spawn'));
    const info3 = vi.fn();
    await (await resolveLaunchBackend({ ...base, info: info3, worktree, resolve: async () => ({ runner: mk(link), line: 'sbx' }), bridgeFor: async () => paths })).linkTranscripts!();
    expect(info3).not.toHaveBeenCalledWith(expect.stringContaining('not linked'));
    const nonError = vi.fn(async () => { throw 'plain'; });
    const info4 = vi.fn();
    await (await resolveLaunchBackend({ ...base, info: info4, worktree, resolve: async () => ({ runner: mk(nonError), line: 'sbx' }), bridgeFor: async () => paths })).linkTranscripts!();
    expect(info4).toHaveBeenCalledWith(expect.stringContaining('will not be counted: plain'));
    const idle = vi.fn(async () => ({ ok: true as const }));
    // No worktree, or no bridge: there is nothing to link, so no step is handed back.
    expect((await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(idle), line: 'sbx' }), bridgeFor: async () => paths })).linkTranscripts).toBeUndefined();
    expect((await resolveLaunchBackend({ ...base, worktree, resolve: async () => ({ runner: mk(idle), line: 'sbx' }) })).linkTranscripts).toBeUndefined();
    expect((await resolveLaunchBackend({ ...base, worktree, resolve: async () => ({ runner: { kind: 'sbx', enforcesSandbox: true, bridgeRunDir: (p: { dir: string }) => p.dir } as never, line: 'sbx' }), bridgeFor: async () => paths })).linkTranscripts).toBeUndefined();
    expect(idle).not.toHaveBeenCalled();
  });

  it('records the cloned worktree in the bridge dir; a missing dir only logs (F13)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'karst-launch-'));
    try {
      const runner = { kind: 'docker', enforcesSandbox: true, bridgeRunDir: (p: { runDir: string }) => p.runDir } as never;
      const worktree = { path: '/wt/b', branch: 'k/b' };
      await resolveLaunchBackend({ ...base, worktree, resolve: async () => ({ runner, line: 'docker' }), bridgeFor: async () => ({ dir, runDir: '/r' }) as never });
      expect(readClonedWorktree(dir, [{ path: '/wt/a' }, { path: '/wt/b' }])).toEqual({ path: '/wt/b' });
      const debug = vi.fn();
      await resolveLaunchBackend({ ...base, worktree, debug, resolve: async () => ({ runner, line: 'docker' }), bridgeFor: async () => ({ dir: join(dir, 'missing'), runDir: '/r' }) as never });
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('cloned-worktree record failed'));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('blocks a reattach whose clone never resolves the ticket branch, naming the rebuild action', async () => {
    const worktree = { path: '/wt/b', branch: 'k/b' };
    const mk = (ready: { ok: boolean; reason?: string }) => ({
      kind: 'sbx', enforcesSandbox: true, hasSandbox: async () => true, ensureWritable: async () => ({ ok: true }),
      ensureCloneReady: vi.fn(async () => ready), bridgeRunDir: (p: { runDir: string }) => p.runDir,
    }) as never;
    const ok = mk({ ok: true });
    await resolveLaunchBackend({ ...base, worktree, resolve: async () => ({ runner: ok, line: 'sbx' }) });
    expect((ok as { ensureCloneReady: ReturnType<typeof vi.fn> }).ensureCloneReady).toHaveBeenCalledWith('k/b');
    const empty = mk({ ok: false, reason: 'sandbox clone is empty: run Karst: Rebuild Sandbox' });
    await expect(resolveLaunchBackend({ ...base, worktree, resolve: async () => ({ runner: empty, line: 'sbx' }) })).rejects.toThrow(/K-7: sandbox clone is empty.*Rebuild Sandbox/);
  });

  it('gives the proxy key back when the launch stops after prepareLaunch', async () => {
    const abortLaunch = vi.fn(async () => undefined);
    const runner = { kind: 'sbx', enforcesSandbox: true, hasSandbox: async () => true, prepareLaunch: async () => ({ ok: true as const }), abortLaunch } as never;
    const syncExisting = async () => ({ ok: false as const, reason: 'diverged', diverged: true });
    await expect(resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'sbx' }), syncExisting })).rejects.toThrow(/diverged/);
    expect(abortLaunch).toHaveBeenCalledTimes(1);
  });

  it('syncs an EXISTING sandbox before the session starts; a blocker stops the launch (F8)', async () => {
    const mk = (has: boolean) => ({ kind: 'docker', enforcesSandbox: true, hasSandbox: async () => has, bridgeRunDir: (p: { runDir: string }) => p.runDir }) as never;
    const syncExisting = vi.fn(async () => ({ ok: true as const }));
    await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(true), line: 'docker' }), syncExisting });
    expect(syncExisting).toHaveBeenCalledTimes(1);
    await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(false), line: 'docker' }), syncExisting });
    expect(syncExisting).toHaveBeenCalledTimes(1);
    const blocked = vi.fn(async () => ({ ok: false as const, reason: 'uncommitted work', diverged: false }));
    await expect(resolveLaunchBackend({ ...base, resolve: async () => ({ runner: mk(true), line: 'docker' }), syncExisting: blocked })).rejects.toThrow(/K-7: the sandbox is not in sync.*uncommitted work/);
  });

  it('reports the placement it resolved: sbx / docker with the runner name, host fallback with its reason', async () => {
    const sbx = { kind: 'sbx', enforcesSandbox: true, bridgeRunDir: (p: { runDir: string }) => p.runDir } as never;
    const docker = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: { kind: 'docker', enforcesSandbox: true } as never, line: 'docker (karst-ab-7-opencode2)' }) });
    expect(docker.placement).toEqual({ backend: 'docker', core: 'opencode2', sandboxName: 'karst-ab-7-opencode2', reason: null });
    const viaSbx = await resolveLaunchBackend({ ...base, backends: { opencode2: 'host' }, core: 'claude', resolve: async () => ({ runner: sbx, line: 'sbx (karst-ab-7-claude)' }) });
    expect(viaSbx.placement).toEqual({ backend: 'sbx', core: 'claude', sandboxName: 'karst-ab-7-claude', reason: null });
    const fell = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: { kind: 'host', enforcesSandbox: false } as never, line: 'host (docker: not signed in)' }) });
    expect(fell.placement).toEqual({ backend: 'host', core: 'opencode2', sandboxName: null, reason: 'docker: not signed in' });
  });

  it('with no backends configured the launch is recorded as host with no reason', async () => {
    const out = await resolveLaunchBackend({ ...base, backends: undefined });
    expect(out.placement).toEqual({ backend: 'host', core: 'opencode2', sandboxName: null, reason: null });
  });

  it('a host launch never syncs', async () => {
    const syncExisting = vi.fn(async () => ({ ok: true as const }));
    await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: { kind: 'host', enforcesSandbox: false } as never, line: 'host' }), syncExisting });
    expect(syncExisting).not.toHaveBeenCalled();
  });

  it('a fail-closed fallback is a host launch: host instructions', async () => {
    const resolve = vi.fn(async () => ({ runner: { kind: 'host', enforcesSandbox: false } as never, line: 'host (docker down)' }));
    await expect(resolveLaunchBackend({ ...base, resolve, bridgeFor: async () => paths })).resolves.toMatchObject({ sandboxed: false });
  });

  it('a sandbox without a bridge is sandboxed with no run dir (no marker to promise)', async () => {
    const runner = { kind: 'docker', enforcesSandbox: true, bridgeRunDir: (p: { runDir: string }) => p.runDir } as never;
    const out = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'docker' }) });
    expect(out.sandboxed).toBe(true);
    expect(out.runDir).toBeUndefined();
  });

  it('tells the caller which core serves the ticket (or null on a host launch)', async () => {
    const runner = { kind: 'docker', enforcesSandbox: true, bridgeRunDir: (p: { runDir: string }) => p.runDir } as never;
    const remember = vi.fn();
    await resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'docker' }), bridgeFor: async () => paths }, remember);
    expect(remember).toHaveBeenLastCalledWith('opencode2');
    await resolveLaunchBackend({ ...base, resolve: async () => ({ runner: { kind: 'host', enforcesSandbox: false } as never, line: 'host (x)' }) }, remember);
    expect(remember).toHaveBeenLastCalledWith(null);
  });

  it('the bridge is attached once per launch and its run dir is the runner\'s view of it', async () => {
    const runner = { kind: 'docker', enforcesSandbox: true, bridgeRunDir: () => '/karst-bridge/7' } as never;
    const bridgeFor = vi.fn(async () => paths);
    const out = await resolveLaunchBackend({ ...base, resolve: async () => ({ runner, line: 'docker' }), bridgeFor });
    expect(bridgeFor).toHaveBeenCalledWith(7);
    expect(out.runDir).toBe('/karst-bridge/7');
    expect(out.options.bridgeFor).toBe(bridgeFor);
  });

  it('no backends configured: a plain host launch with no resolver', async () => {
    await expect(resolveLaunchBackend({ ...base, backends: undefined })).resolves.toEqual({ options: {}, sandboxed: false, placement: { backend: 'host', core: 'opencode2', sandboxName: null, reason: null } });
  });
});

describe('ensureSandboxInSync (F8/F12: both directions)', () => {
  const target = { ticketId: 7, ticketLabel: 'K-7', core: 'claude', worktree: { path: '/wt/a', branch: 'feat/x' } };
  const LS = { 'sbx ls': { stdout: `NAME\n${sbxName({ projectRoot: '/p', ticketId: 7, core: 'claude' })} running` } };
  const withBridge = (proc: ReturnType<typeof fakeSbxProcess>) => ({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc, evidenceDirOf: () => '/nonexistent-bridge' });

  it('a host ticket runs nothing', async () => {
    const proc = fakeSbxProcess();
    await expect(ensureSandboxInSync(withBridge(proc), { ...target, core: null })).resolves.toEqual({ ok: true });
    expect(proc.calls).toEqual([]);
  });

  it('sandboxed ticket + sbx exit 127 is a blocker, not ok (regression)', async () => {
    const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'spawn sbx ENOENT' } });
    const r = await ensureSandboxInSync(withBridge(proc), target);
    expect(r).toMatchObject({ ok: false, unknown: true });
    expect(proc.calls.map((c) => c.args[0])).toEqual(['ls']);
  });

  it('a host ticket in a sandbox-configured project (no listed sandbox) runs no sync', async () => {
    const proc = fakeSbxProcess();
    await expect(ensureSandboxInSync(withBridge(proc), target)).resolves.toEqual({ ok: true });
    expect(proc.calls.map((c) => c.args[0])).toEqual(['ls']);
  });

  it('syncs sandbox → host first and refuses to refresh over a divergence', async () => {
    const proc = fakeSbxProcess({ ...LS, 'git -C /wt/a merge-base': { code: 1 } });
    const r = await ensureSandboxInSync(withBridge(proc), target);
    expect(r).toMatchObject({ ok: false, diverged: true });
    expect(proc.calls.some((c) => c.args.includes('karst-refresh'))).toBe(false);
  });

  it('a refresh failure (no usable bridge dir) is a blocker after a good sync', async () => {
    const r = await ensureSandboxInSync({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess(LS) }, target);
    expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('bridge') });
  });

  describe('refresh outcomes', () => {
    const bundled = (a: Parameters<typeof fakeSbxProcess>[0] = {}, refresh?: { code: number; stdout?: string }) => {
      const inner = fakeSbxProcess({ ...LS, ...a });
      return {
        calls: inner.calls,
        run: async (c: string, args: readonly string[], o?: Parameters<typeof inner.run>[2]) => {
          const r = await inner.run(c, args, o);
          if (refresh && args.includes('karst-refresh')) return { code: refresh.code, stdout: refresh.stdout ?? '', stderr: '' };
          if (c === 'git' && args.includes('bundle') && r.code === 0) writeFileSync(args[args.indexOf('-q') + 1]!, 'b');
          return r;
        },
      };
    };
    const dep = (proc: ReturnType<typeof bundled>) => ({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc, evidenceDirOf: () => mkdtempSync(join(tmpdir(), 'karst-sync-')) });
    it('a good sync + refresh is ok', async () => {
      await expect(ensureSandboxInSync(dep(bundled()), target)).resolves.toEqual({ ok: true });
    });
    it('a diverged refresh is a diverged blocker; a dirty one is not marked diverged', async () => {
      expect(await ensureSandboxInSync(dep(bundled({}, { code: 4 })), target)).toMatchObject({ ok: false, diverged: true });
      expect(await ensureSandboxInSync(dep(bundled({}, { code: 3, stdout: ' M a' })), target)).toMatchObject({ ok: false, diverged: false, reason: expect.stringContaining('uncommitted work') });
    });
    const FAKE_SHA = 'f'.repeat(40); // fakeSbxProcess's default sandbox head
    const BEHIND = { [`git -C /wt/a merge-base --is-ancestor HEAD ${FAKE_SHA}`]: { code: 1 }, [`git -C /wt/a merge-base --is-ancestor ${FAKE_SHA} HEAD`]: { code: 0 } };
    it('a clone BEHIND the host is not a divergence: no merge, one refresh, ok (D216)', async () => {
      const proc = bundled(BEHIND, { code: 0 });
      await expect(ensureSandboxInSync(dep(proc), target)).resolves.toEqual({ ok: true });
      expect(proc.calls.filter((c) => c.args.includes('karst-refresh'))).toHaveLength(1);
      expect(proc.calls.some((c) => c.args.includes('merge'))).toBe(false);
    });
    it('behind + uncommitted work: refused with the named reason, nothing stashed, not diverged', async () => {
      const proc = bundled(BEHIND, { code: 3, stdout: 'karst-host-ahead 2\n M a\n' });
      const r = await ensureSandboxInSync(dep(proc), target);
      expect(r).toMatchObject({ ok: false, diverged: false, reason: expect.stringContaining('sandbox has uncommitted work and the host is ahead by 2 commit(s)') });
      expect(proc.calls.some((c) => c.args.some((a) => a.includes('stash push')))).toBe(false);
    });
    it('allowDirtyClone: uncommitted work with the host not ahead lets a session open; the host ahead still blocks', async () => {
      const notAhead = { code: 3, stdout: 'karst-host-ahead 0\n M a\n' };
      expect(await ensureSandboxInSync(dep(bundled({}, notAhead)), target)).toMatchObject({ ok: false });
      await expect(ensureSandboxInSync(dep(bundled({}, notAhead)), target, { allowDirtyClone: true })).resolves.toEqual({ ok: true });
      const ahead = bundled(BEHIND, { code: 3, stdout: 'karst-host-ahead 2\n M a\n' });
      expect(await ensureSandboxInSync(dep(ahead), target, { allowDirtyClone: true })).toMatchObject({ ok: false });
    });
    it('Stash and update: stashes in the sandbox, refreshes, returns the stash name', async () => {
      const proc = bundled(BEHIND, { code: 0 });
      const out = await stashSandboxAndUpdate(dep(proc), target, new Date('2026-10-21T10:00:00.000Z'));
      expect(out).toEqual({ ok: true, stash: 'karst: K-7 before host update 2026-10-21T10:00:00.000Z' });
      const call = proc.calls.find((c) => c.args.includes('karst-refresh'))!;
      expect(call.args.join(' ')).toContain('git stash push -u -m "$3"');
      expect(call.args.at(-1)).toBe('karst: K-7 before host update 2026-10-21T10:00:00.000Z');
    });
    it('Stash and update: a failed stash is reported, a host ticket has nothing to update', async () => {
      const failed = await stashSandboxAndUpdate(dep(bundled(BEHIND, { code: 5 })), target);
      expect(failed).toMatchObject({ ok: false, reason: expect.stringContaining('stash failed') });
      const none = await stashSandboxAndUpdate({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc: fakeSbxProcess() }, target);
      expect(none).toMatchObject({ ok: false, reason: expect.stringContaining('no sandbox') });
    });
    it('Stash and update: an sbx CLI that cannot run is named, not "no sandbox"', async () => {
      const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'spawn sbx ENOENT' } });
      const r = await stashSandboxAndUpdate({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, proc }, target);
      expect(r).toMatchObject({ ok: false, reason: expect.stringContaining('sbx CLI not runnable') });
    });
    it('refresh:false stops after the sync', async () => {
      const proc = bundled();
      await expect(ensureSandboxInSync(dep(proc), target, { refresh: false })).resolves.toEqual({ ok: true });
      expect(proc.calls.some((c) => c.args.includes('karst-refresh'))).toBe(false);
    });
    it('runs concurrent calls for one ticket one after the other', async () => {
      const proc = bundled();
      const [a, b] = await Promise.all([ensureSandboxInSync(dep(proc), target), ensureSandboxInSync(dep(proc), target)]);
      expect([a.ok, b.ok]).toEqual([true, true]);
      const kinds = proc.calls.map((c) => (c.args.includes('karst-refresh') ? 'refresh' : c.args[0]));
      expect(kinds.filter((k) => k === 'refresh')).toHaveLength(2);
    });
  });
});

describe('backendSessionOptions resume account (@arch:AC-55)', () => {
  it('hands the RECORDED account of the resumed session to the resolver, none for a new launch', async () => {
    configureRecordedAccountLookup((_core, id) => (id === 'sess-1' ? 'x' : undefined));
    try {
      const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'host (x)' });
      const make = (resumeSessionId?: string) => backendSessionOptions({
        backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7',
        info: vi.fn(), warn: vi.fn(), resolve, ...(resumeSessionId ? { resumeSessionId } : {}),
      });
      await make('sess-1').resolveRunner!();
      expect(resolve.mock.calls[0]![0]).toMatchObject({ account: 'x' });
      await make().resolveRunner!();
      expect(resolve.mock.calls[1]![0]).not.toHaveProperty('account');
    } finally {
      configureRecordedAccountLookup(undefined);
    }
  });
});

describe('a resume under a token account runs in sbx (@arch:AC-51)', () => {
  const grants = { issue: vi.fn(), release: vi.fn() };
  const make = (tokenAccounts: string[]) => backendSessionOptions({
    backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p/karst.yml', ticketId: 7, ticketLabel: 'K-7',
    info: vi.fn(), warn: vi.fn(), resumeSessionId: 'sess-1', oauth: async () => ({ grants, tokenAccounts: new Set(tokenAccounts) }),
    resolve: (input) => resolveBackend({ ...input, proc: fakeSbxProcess(), preflight: async () => ({ ok: true, existing: [sbxName({ projectRoot: '/p/karst.yml', ticketId: 7, core: 'claude' })] }), worktree: { hostWorktreePath: '/p/wt', branch: 'karst/t7' } }),
  });
  beforeEach(() => configureAccounts({ claude: { active: 'default', list: { work: { kind: 'subscription', source: 'folder', dir: '/h/work' } } } }));
  afterEach(() => resetAccounts());

  it('uses the recorded account: with a token it is not blocked and the runner prepares a key', async () => {
    configureRecordedAccountLookup((_core, id) => (id === 'sess-1' ? 'work' : undefined));
    try {
      const resolved = await make(['work']).resolveRunner!();
      expect(resolved.blocked).toBeUndefined();
      expect(resolved.runner.prepareLaunch).toBeDefined();
    } finally { configureRecordedAccountLookup(undefined); }
  });

  it('without a token the recorded account is blocked', async () => {
    configureRecordedAccountLookup((_core, id) => (id === 'sess-1' ? 'work' : undefined));
    try {
      const resolved = await make([]).resolveRunner!();
      expect(resolved.blocked).toMatchObject({ kind: 'account' });
    } finally { configureRecordedAccountLookup(undefined); }
  });
});

describe('backendSessionOptions explicit account (@arch:AC-55)', () => {
  const make = (extra: Record<string, unknown>) => {
    const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'host (x)' });
    const warn = vi.fn();
    const opts = backendSessionOptions({
      backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7',
      info: vi.fn(), warn, resolve, ...extra,
    });
    return { resolve, warn, opts };
  };
  it('hands the explicit account to the resolver, over the resumed one', async () => {
    const { resolve, opts } = make({ account: 'default' });
    await opts.resolveRunner!();
    expect(resolve.mock.calls[0]![0]).toMatchObject({ account: 'default' });
  });
  it('does not warn about a host run when the account block is typed (the launch asks instead)', async () => {
    const { resolve, warn, opts } = make({});
    resolve.mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'host (r)', blocked: { kind: 'account', reason: 'r' } });
    await opts.resolveRunner!();
    expect(warn).not.toHaveBeenCalled();
  });
  it('resolveLaunchBackend carries the typed block to the launch', async () => {
    const blocked = { kind: 'account' as const, reason: 'r' };
    const resolve = vi.fn().mockResolvedValue({ runner: HOST_SESSION_RUNNER, line: 'host (r)', blocked });
    const out = await resolveLaunchBackend({
      backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), warn: vi.fn(), resolve,
    });
    expect(out.blocked).toEqual(blocked);
  });
});

describe('sandboxRunnerFor releases the proxy grant at dispose (@arch:AC-51)', () => {
  it('an sbx runner built here revokes the key of its sandbox before it removes it', async () => {
    const release = vi.fn(async () => ({ port: 8787 }));
    const proc = fakeSbxProcess();
    const runner = sandboxRunnerFor({ notify: recorder().notify, projectRoot: '/p/karst.yml', placementOf: () => null, proc, oauthGrants: () => ({ issue: vi.fn(), release }) }, 'claude', 7)!;
    await runner.dispose!({ hostWorktreePath: '', branch: 'b' });
    expect(release).toHaveBeenCalledWith(sbxName({ projectRoot: '/p/karst.yml', ticketId: 7, core: 'claude' }));
    expect(proc.calls.some((c) => c.args.join(' ').startsWith('policy rm'))).toBe(true);
  });

  it('reads the grants lazily, only for an sbx runner: no credential value rides the deps bag', () => {
    const oauthGrants = vi.fn(() => ({ issue: vi.fn(), release: vi.fn(async () => ({ port: 1 })) }));
    const deps = { notify: recorder().notify, projectRoot: '/p/karst.yml', placementOf: () => null, oauthGrants };
    // A docker core never needs the grants, so the provider is not even read.
    expect(sandboxRunnerFor(deps, 'opencode2', 7)?.kind).toBe('docker');
    expect(oauthGrants).not.toHaveBeenCalled();
    sandboxRunnerFor(deps, 'claude', 7);
    expect(oauthGrants).toHaveBeenCalledTimes(1);
  });

  it('passes the sbx memory ceiling to the runner it builds', () => {
    const deps = { notify: recorder().notify, projectRoot: '/p/karst.yml', placementOf: () => null, proc: fakeSbxProcess(), sbxMemory: () => '4g' };
    const placed = sandboxRunnerFor(deps, 'claude', 7)!.placeInteractive!({ ticketId: 7, hostWorktreePath: '/wt', command: 'claude', args: [], env: {} });
    // A new sandbox's `sbx run` carries the ceiling: without it a busy host never caps the guest.
    expect((placed.shellArgs ?? []).slice(0, 5)).toEqual(['run', '--clone', '--memory', '4g', '--name']);
  });
});

describe('resolveLaunchBackend ssh launch (D555 mutation)', () => {
  const NAME = 'devbox/karst-abcd1234-7-claude';
  const base = { backends: { claude: 'ssh:devbox' as const }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn() };
  const sshRunner = (over: Record<string, unknown> = {}) => ({ kind: 'ssh', enforcesSandbox: false, ...over }) as never;

  it('forwards remotes and installId to the resolver, and omits an absent installId', async () => {
    const remotes = { devbox: { host: 'vm', user: 'u', mode: 'direct' as const, remoteDir: '/srv' } };
    const resolve = vi.fn(async (_input: Record<string, unknown>) => ({ runner: HOST_SESSION_RUNNER, line: 'host (x)' }));
    await backendSessionOptions({ ...base, remotes, installId: 'inst-1', resolve: resolve as never }).resolveRunner!();
    expect(resolve.mock.calls[0]![0]).toMatchObject({ remotes, installId: 'inst-1' });
    await backendSessionOptions({ ...base, resolve: resolve as never }).resolveRunner!();
    expect(resolve.mock.calls[1]![0]).not.toHaveProperty('installId');
    expect(resolve.mock.calls[1]![0]).not.toHaveProperty('remotes');
  });

  it('hands the resolved runner over, and sends no warning when the step has none', async () => {
    const resolved = { runner: sshRunner(), line: `ssh (${NAME})` };
    const warn = vi.fn();
    const out = await resolveLaunchBackend({ ...base, warn, resolve: async () => resolved });
    expect(await out.options.resolveRunner!()).toBe(resolved);
    expect(warn).not.toHaveBeenCalled();
  });

  it('shows each step warning, and a launch without a warn callback does not throw', async () => {
    const resolved = { runner: sshRunner(), line: `ssh (${NAME})`, warnings: ['no tmux'] };
    const warn = vi.fn();
    await resolveLaunchBackend({ ...base, warn, resolve: async () => resolved });
    expect(warn).toHaveBeenCalledWith('no tmux');
    await expect(resolveLaunchBackend({ ...base, resolve: async () => resolved })).resolves.toMatchObject({ sandboxed: true });
  });

  it('syncs an existing remote clone through syncExisting with the resolved runner, like sbx and docker (D826)', async () => {
    const runner = sshRunner({ hasSandbox: async () => true });
    const syncExisting = vi.fn(async () => ({ ok: true as const }));
    await resolveLaunchBackend({ ...base, worktree: { path: '/wt', branch: 'k/b', baseRef: 'develop' }, syncExisting, resolve: async () => ({ runner, line: `ssh (${NAME})` }) });
    expect(syncExisting).toHaveBeenCalledWith(runner);
  });

  it('a remote with no clone yet skips the sync: the first placement clones it', async () => {
    const syncExisting = vi.fn(async () => ({ ok: true as const }));
    await expect(resolveLaunchBackend({ ...base, worktree: { path: '/wt', branch: 'k/b' }, syncExisting, resolve: async () => ({ runner: sshRunner({ hasSandbox: async () => false }), line: `ssh (${NAME})` }) }))
      .resolves.toMatchObject({ sandboxed: true });
    expect(syncExisting).not.toHaveBeenCalled();
  });

  it('a refused sync stops the launch with its reason', async () => {
    const syncExisting = vi.fn(async () => ({ ok: false as const, reason: 'diverged', diverged: true }));
    await expect(resolveLaunchBackend({ ...base, worktree: { path: '/wt', branch: 'k/b' }, syncExisting, resolve: async () => ({ runner: sshRunner({ hasSandbox: async () => true }), line: `ssh (${NAME})` }) }))
      .rejects.toThrow('K-7: the sandbox is not in sync with the host branch: diverged');
  });

  it('placementOfResolved reads the name only when the whole line is `<kind> (<name>)`', () => {
    const runner = { kind: 'sbx', enforcesSandbox: true } as never;
    expect(placementOfResolved({ runner, line: 'sbx (n) extra' }, 'claude').sandboxName).toBeNull();
    expect(placementOfResolved({ runner, line: 'the sbx (n)' }, 'claude').sandboxName).toBeNull();
  });
});

describe('ssh placement vs autonomy (D555, @arch:AC-31)', () => {
  it('placementOfResolved is ssh for an ssh runner, and keeps sbx/docker/host as before', () => {
    const ssh = { runner: { kind: 'ssh', enforcesSandbox: false } as never, line: 'ssh (devbox/karst-abcd1234-7-claude)' };
    expect(placementOfResolved(ssh, 'claude')).toEqual({ backend: 'ssh', core: 'claude', sandboxName: 'devbox/karst-abcd1234-7-claude', reason: null });
    const sbx = { runner: { kind: 'sbx', enforcesSandbox: true } as never, line: 'sbx (karst-abcd1234-7-claude)' };
    expect(placementOfResolved(sbx, 'claude')).toEqual({ backend: 'sbx', core: 'claude', sandboxName: 'karst-abcd1234-7-claude', reason: null });
    const docker = { runner: { kind: 'docker', enforcesSandbox: true } as never, line: 'docker (karst-abcd1234-7-opencode)' };
    expect(placementOfResolved(docker, 'opencode')).toEqual({ backend: 'docker', core: 'opencode', sandboxName: 'karst-abcd1234-7-opencode', reason: null });
    const host = { runner: { kind: 'host', enforcesSandbox: false } as never, line: 'host (ssh: remote not confirmed)' };
    expect(placementOfResolved(host, 'claude')).toEqual({ backend: 'host', core: 'claude', sandboxName: null, reason: 'ssh: remote not confirmed' });
  });

  it('remember points the core for an ssh launch (off the host), and clears it for a host launch', async () => {
    const remember = vi.fn();
    const ssh = { runner: { kind: 'ssh', enforcesSandbox: false } as never, line: 'ssh (devbox/karst-abcd1234-7-claude)' };
    await resolveLaunchBackend({ backends: { claude: 'ssh:devbox' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve: async () => ssh }, remember);
    expect(remember).toHaveBeenLastCalledWith('claude');
    await resolveLaunchBackend({ backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve: async () => ({ runner: HOST_SESSION_RUNNER, line: 'host (x)' }) }, remember);
    expect(remember).toHaveBeenLastCalledWith(null);
  });

  it('an sbx and a docker launch keep their effective-sandbox behavior (unchanged)', async () => {
    for (const kind of ['sbx', 'docker'] as const) {
      const runner = { kind, enforcesSandbox: true } as never;
      const out = await resolveLaunchBackend({ backends: { claude: 'sbx' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), resolve: async () => ({ runner, line: `${kind} (x)` }) });
      expect(out.sandboxed).toBe(true);
      expect(out.placement.backend).toBe(kind);
    }
  });

  it('an ssh launch syncs an existing clone through syncExisting, with the resolved runner (D826)', async () => {
    const runner = { kind: 'ssh', enforcesSandbox: false, ensureWritable: async () => ({ ok: true as const }), hasSandbox: async () => true } as never;
    const syncExisting = vi.fn(async () => ({ ok: true as const }));
    const out = await resolveLaunchBackend({
      backends: { claude: 'ssh:devbox' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(),
      worktree: { path: '/wt/b', branch: 'k/b' }, syncExisting, resolve: async () => ({ runner, line: 'ssh (devbox/x)' }),
    });
    expect(syncExisting).toHaveBeenCalledWith(runner);
    expect(out.sandboxed).toBe(true);
    expect(out.placement.backend).toBe('ssh');
  });

  it('a refused ssh sync stops the launch with the blocker reason', async () => {
    const runner = { kind: 'ssh', enforcesSandbox: false, hasSandbox: async () => true, ensureWritable: async () => ({ ok: true as const }) } as never;
    await expect(resolveLaunchBackend({
      backends: { claude: 'ssh:devbox' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(),
      worktree: { path: '/wt/b', branch: 'k/b' }, resolve: async () => ({ runner, line: 'ssh (devbox/x)' }),
      syncExisting: async () => ({ ok: false as const, reason: 'the clone has uncommitted work', diverged: false }),
    })).rejects.toThrow(/K-7: the sandbox is not in sync with the host branch: the clone has uncommitted work/);
  });

  it('shows the no-tmux warning in the launch notification', async () => {
    const warn = vi.fn();
    const warning = 'ssh devbox: tmux not found; the agent stops when the connection drops (install tmux)';
    await resolveLaunchBackend({
      backends: { claude: 'ssh:devbox' }, core: 'claude', projectRoot: '/p', ticketId: 7, ticketLabel: 'K-7', info: vi.fn(), warn,
      resolve: async () => ({ runner: { kind: 'ssh', enforcesSandbox: false } as never, line: 'ssh (devbox/x)', warnings: [warning] }),
    });
    expect(warn).toHaveBeenCalledWith(warning);
  });
});

describe('sandboxRunnerFor routes an ssh placement to the ssh runner (D826)', () => {
  const sshPlacement = fakeSshPlacement();
  const syncDeps = (ssh: FakeSshProcess, over: Partial<SandboxSyncDeps> = {}): SandboxSyncDeps => ({
    notify: recorder().notify, projectRoot: '/p', placementOf: () => sshPlacement, worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh), proc: fakeSbxProcess(), ...over,
  });

  it('a claude ticket placed on ssh gets the ssh runner, never sbx: its probe runs over ssh', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 } });
    const runner = sandboxRunnerFor(syncDeps(ssh), 'claude', 7);
    expect(runner?.kind).toBe('ssh');
    expect(await runner!.probeSandbox!()).toEqual({ state: 'present' });
    expect(ssh.calls).toHaveLength(1);
  });

  it('an ssh placement on a mode: docker remote gets the ssh docker runner (D822): docker runs over ssh', async () => {
    const ssh = fakeSshProcess();
    const runner = sandboxRunnerFor(
      { ...syncDeps(ssh), placementOf: () => fakeSshPlacement(7, 'opencode'), sshRunner: fakeSshDockerRunnerDeps(ssh) },
      'opencode',
      7,
    );
    expect(runner?.kind).toBe('ssh');
    expect(runner?.enforcesSandbox).toBe(true);
    expect(runner?.windowNeedsIdle).toBe(true);
    expect(await runner!.probeSandbox!()).toEqual({ state: 'present' });
    // `docker volume inspect` ran on the REMOTE: one `sh -c 'docker …'` ssh call.
    expect(ssh.calls).toHaveLength(1);
    expect(ssh.calls[0]!.args.at(-1)).toContain("sh -c 'docker ");
    expect(ssh.calls[0]!.args.at(-1)).toContain('volume');
  });

  it('a mode: direct remote keeps the prompted direct ssh runner, unchanged', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 } });
    const runner = sandboxRunnerFor({ ...syncDeps(ssh), sshRunner: fakeSshRunnerDeps(ssh) }, 'claude', 7);
    expect(runner?.kind).toBe('ssh');
    expect(runner?.enforcesSandbox).toBe(false);
    expect(await runner!.probeSandbox!()).toEqual({ state: 'present' });
  });

  it('a removed remote and an unconfirmed remote refuse with unknown and run no ssh', async () => {
    const ssh = fakeSshProcess();
    const removed = sandboxRunnerFor(syncDeps(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { remotes: () => ({}) }) }), 'claude', 7);
    expect(await removed!.probeSandbox!()).toEqual({ state: 'unknown', reason: 'ssh remote devbox not in karst.yml' });
    const unconfirmed = sandboxRunnerFor(syncDeps(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }) }), 'claude', 7);
    expect(await unconfirmed!.probeSandbox!()).toEqual({ state: 'unknown', reason: 'ssh remote devbox not confirmed' });
    expect(await unconfirmed!.sync!({ hostWorktreePath: '/wt', branch: 'k/b' })).toEqual({ ok: false, reason: 'ssh remote devbox not confirmed' });
    expect(await unconfirmed!.runGate!('true', [], '/wt')).toMatchObject({ kind: 'spawnFailed', message: 'ssh remote devbox not confirmed' });
    expect((await unconfirmed!.dispose!({ hostWorktreePath: '/wt', branch: 'k/b' })).ok).toBe(false);
    expect([ssh.calls, ssh.stdinCalls, ssh.pipes, ssh.streams]).toEqual([[], [], [], []]);
  });

  it('an ssh placement without the ssh deps refuses, never a core-derived runner', async () => {
    const runner = sandboxRunnerFor({ notify: recorder().notify, projectRoot: '/p', placementOf: () => sshPlacement }, 'claude', 7);
    expect(runner?.kind).toBe('ssh');
    expect(await runner!.probeSandbox!()).toMatchObject({ state: 'unknown' });
  });

  it('the launch runner wins over the recorded placement (first launch: none recorded yet)', () => {
    const launch = { kind: 'ssh', enforcesSandbox: false } as never;
    expect(sandboxRunnerFor({ notify: recorder().notify, projectRoot: '/p', placementOf: () => null, launchRunner: launch }, 'claude', 7)).toBe(launch);
  });

  it('a NULL placement keeps the core-derived runner; sbx, docker and host placements are unchanged', () => {
    const d = (placement: TicketPlacement | null): SandboxSyncDeps => ({ notify: recorder().notify, projectRoot: '/p', placementOf: () => placement });
    expect(sandboxRunnerFor(d(null), 'claude', 7)?.kind).toBe('sbx');
    expect(sandboxRunnerFor(d(null), 'opencode', 7)?.kind).toBe('docker');
    expect(sandboxRunnerFor(d({ backend: 'sbx', core: 'claude', sandboxName: 'x', reason: null }), 'claude', 7)?.kind).toBe('sbx');
    expect(sandboxRunnerFor(d({ backend: 'host', core: 'claude', sandboxName: null, reason: null }), 'claude', 7)?.kind).toBe('sbx');
  });
});
