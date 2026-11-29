import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSshProcess, type FakeSshAnswer } from '../../agent/ssh/fakeSshProcess.js';
import { REMOTE_TRUST_FILE, remoteTrustKey } from '../../agent/ssh/remoteTrust.js';
import { sshProjectPrefix } from '../../agent/ssh/sshNames.js';
import { sshArgv } from '../../agent/ssh/sshProcess.js';
import { sshQuote } from '../../agent/ssh/sshQuote.js';
import { SSH_STRAYS_FILE, readSshStrays } from '../../agent/ssh/sshStrays.js';
import type { RemoteDef } from '../../manifest/types.js';
import type { TicketPlacement } from '../../store/placement.js';
import type { SessionRunner } from '../../agent/sessionRunner.js';
import { fakeSshPlacement, fakeSshRunnerDeps, fakeTrustDir, FAKE_INSTALL_ID, FAKE_REMOTE } from './fakeSshRunnerDeps.js';
import { fakeSbxProcess } from '../../agent/sbx/fakeSbxProcess.js';
import { sbxName } from '../../agent/sbx/sbxName.js';
import { listProjectSandboxes, type ProjectSandbox, type SandboxInventory } from '../../agent/sandboxInventory.js';
/**
 * A scripted inventory (one per listing call, the last one repeats). `undefined` keeps the real
 * listing, so only the tests that set it skip the process fakes.
 */
const scriptedInventory = vi.hoisted(() => ({ next: undefined as undefined | (() => SandboxInventory) }));
vi.mock('../../agent/sandboxInventory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../agent/sandboxInventory.js')>();
  return {
    ...actual,
    listProjectSandboxes: (...a: Parameters<typeof actual.listProjectSandboxes>) =>
      scriptedInventory.next === undefined ? actual.listProjectSandboxes(...a) : Promise.resolve(scriptedInventory.next()),
  };
});

import {
  sandboxKindOfCore, cleanupOrphansOp, depsForListedBox, listingFailedFor, onDoneOp, removeDoneMergedSandboxes, idleSandboxes, reconcileSandboxes, removeSandboxGuarded, stopSandboxOp, switchProviderOp,
  forgetRemoteWorkspaceOp, newForgetProbeMemory, confirmRemoteChoice, FORGET_REMOTE, SYNC_FIRST, FORGET_UNREACHABLE_MS,
  CANCEL, OPEN_SYNC_DIFF, REMOVE_ANYWAY, REMOVE_ORPHANS, type ReconcileTicket, type SandboxLifecycleDeps,
} from './sandboxLifecycleOps.js';

const ROOT = '/p/karst.yml';
const name = (id: number, core = 'claude'): string => sbxName({ projectRoot: ROOT, ticketId: id, core });
const box = (id: number, core = 'claude', state: 'running' | 'stopped' = 'running'): ProjectSandbox =>
  ({ runner: core.startsWith('opencode') ? 'docker' : 'sbx', name: name(id, core), ticketId: id, core, state });
const target = { ticketId: 7, ticketLabel: 'T-7', core: 'claude', worktree: { path: '/wt', branch: 'feat/x' } };

type Answers = Record<string, { code?: number; stdout?: string; stderr?: string; transport?: true }>;

/** `sbx ls` / `docker ps` answers that list exactly these sandboxes. */
function listing(boxes: readonly ProjectSandbox[]): Answers {
  const sbx = boxes.filter((b) => b.runner === 'sbx').map((b) => `${b.name} ${b.core} ${b.state}`);
  const docker = boxes.filter((b) => b.runner === 'docker').map((b) => `${b.name}\t${b.state === 'running' ? 'running' : 'exited'}`);
  return { 'sbx ls': { stdout: ['SANDBOX AGENT STATUS', ...sbx, ''].join('\n') }, 'docker ps': { stdout: docker.join('\n') } };
}

function deps(over: Partial<SandboxLifecycleDeps> & { inv?: readonly ProjectSandbox[]; answers?: Answers } = {}) {
  const { inv, answers, ...rest } = over;
  const all = { ...listing(inv ?? [box(7), box(8)]), ...answers };
  // A successful `rm` drops the name from later listings, so the post-removal re-list sees a real removal.
  const gone = new Set<string>();
  const stateful = (inner: ReturnType<typeof fakeSbxProcess>): ReturnType<typeof fakeSbxProcess> => ({
    calls: inner.calls,
    probes: inner.probes,
    run: async (command, args, opts) => {
      const out = await inner.run(command, args, opts);
      if ((out.code === 0 || /no such/i.test(out.stderr)) && args[0] === 'rm') for (const n of args.filter((x) => !x.startsWith('-'))) if (n !== 'rm') gone.add(n);
      const listed = (command === 'sbx' && args[0] === 'ls') || (command === 'docker' && args[0] === 'ps');
      return listed ? { ...out, stdout: out.stdout.split('\n').filter((l) => ![...gone].some((n) => l.includes(n))).join('\n') } : out;
    },
  });
  const proc = stateful(fakeSbxProcess(all));
  const dockerProc = Object.assign(stateful(fakeSbxProcess(all)), { pipe: vi.fn() });
  const notify = { info: vi.fn(), warn: vi.fn(), error: vi.fn(async () => {}) };
  const d = {
    notify, projectRoot: ROOT, proc, dockerProc, placementOf: () => null,
    choose: vi.fn(async (): Promise<string | undefined> => undefined),
    owns: (): boolean => true,
    bridges: { dispose: vi.fn(async () => {}) },
    openSyncDiff: vi.fn(async () => {}),
    ...rest,
  };
  const lines = (): string[] => [...proc.calls, ...dockerProc.calls].map((c) => [c.command, ...c.args].join(' '));
  const acted = (): string[] => lines().filter((l) => !l.startsWith('sbx ls') && !l.startsWith('docker ps') && !l.startsWith('docker volume ls'));
  return { d, proc, notify, lines, acted };
}

describe('sandboxKindOfCore', () => {
  it('maps cores to runners', () => {
    expect(sandboxKindOfCore('claude')).toBe('sbx');
    expect(sandboxKindOfCore('codex')).toBe('sbx');
    expect(sandboxKindOfCore('opencode2')).toBe('docker');
    expect(sandboxKindOfCore('antigravity')).toBe('docker');
    expect(sandboxKindOfCore('agy')).toBe('docker');
    expect(sandboxKindOfCore('none')).toBe('host');
    expect(sandboxKindOfCore(null)).toBe('host');
  });
});

describe('removeSandboxGuarded', () => {
  it('a failing sbx rm keeps the bridge dir and reports the failing step', async () => {
    const { d, notify } = deps({ answers: { 'sbx rm': { code: 1, stderr: 'daemon busy\n' } } });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(false);
    expect(d.bridges.dispose).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('sbx rm: daemon busy'));
  });

  it("'no such sandbox' on rm counts as already gone", async () => {
    const { d } = deps({ answers: { 'sbx rm': { code: 1, stderr: 'Error: no such sandbox\n' } } });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(true);
    expect(d.bridges.dispose).toHaveBeenCalledWith(7);
  });

  it('a sandbox still listed after a clean rm is a failed removal; the bridge dir stays', async () => {
    const { d, notify } = deps({ proc: undefined });
    // rm exits 0 but the listing never changes: swap in a non-stateful process.
    const flat = fakeSbxProcess(listing([box(7), box(8)]), { keepListing: true });
    const stuck = { ...d, proc: flat, dockerProc: Object.assign(fakeSbxProcess(listing([box(7), box(8)]), { keepListing: true }), { pipe: vi.fn() }) };
    await expect(removeSandboxGuarded(stuck, target)).resolves.toBe(false);
    expect(stuck.bridges.dispose).not.toHaveBeenCalled();
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('still listed'));
  });

  it('sync ok → disposes exactly this sandbox, bystander untouched', async () => {
    const { d, lines } = deps();
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7)}`);
    expect(lines().some((l) => l.includes(name(8)))).toBe(false);
    expect(d.bridges.dispose).toHaveBeenCalledWith(7);
    expect(d.choose).not.toHaveBeenCalled();
  });

  it('unsynced + dismissed → blocked, nothing removed', async () => {
    const { d, acted } = deps({ answers: { 'git -C /wt merge-base': { code: 1 } } });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(false);
    expect(d.choose).toHaveBeenCalledWith(expect.stringContaining('T-7'), [OPEN_SYNC_DIFF, REMOVE_ANYWAY, CANCEL]);
    expect(acted().some((l) => l.includes(' rm '))).toBe(false);
  });

  it('unsynced + remove anyway → removed', async () => {
    const { d, lines } = deps({ answers: { 'git -C /wt merge-base': { code: 1 } }, choose: vi.fn(async () => REMOVE_ANYWAY) });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7)}`);
  });

  it('unsynced + open diff → diff opened, blocked', async () => {
    const openSyncDiff = vi.fn(async () => {});
    const { d } = deps({ answers: { 'git -C /wt merge-base': { code: 1 } }, choose: vi.fn(async () => OPEN_SYNC_DIFF), openSyncDiff });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(false);
    expect(openSyncDiff).toHaveBeenCalledWith(target);
  });

  it('no sandbox listed → no-op', async () => {
    const { d, acted } = deps({ inv: [box(8)] });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(true);
    expect(acted()).toEqual([]);
  });

  it('host core → no-op; non-owner window → refused', async () => {
    const { d, proc } = deps({ inv: [box(8)] });
    await expect(removeSandboxGuarded(d, { ...target, core: 'agy' })).resolves.toBe(true);
    expect(proc.calls.filter((c) => c.args[0] === 'rm')).toEqual([]);
    proc.calls.length = 0;
    const other = deps({ owns: () => false });
    await expect(removeSandboxGuarded(other.d, target)).resolves.toBe(false);
    expect([...proc.calls, ...other.proc.calls].filter((c) => c.args[0] !== 'ls' && c.args[0] !== 'ps')).toEqual([]);
  });

  it('dispose failure is reported, not thrown', async () => {
    const { d, notify } = deps({ bridges: { dispose: vi.fn(async () => { throw new Error('busy'); }) } });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(false);
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('busy'));
  });
});

describe('stopSandboxOp', () => {
  it('owner stops its own sandbox only', async () => {
    const { d, lines } = deps();
    await expect(stopSandboxOp(d, target)).resolves.toBe(true);
    expect(lines().at(-1)).toBe(`sbx stop ${name(7)}`);
  });
  it('syncs before it stops, and a good sync retries the ticket\'s pending marker (arch:AC-37)', async () => {
    const retry = vi.fn(async () => {});
    const { d, lines } = deps({ bridges: { dispose: async () => {}, retryPending: retry } });
    await stopSandboxOp(d, target);
    const all = lines();
    expect(all.findIndex((l) => l.includes('merge'))).toBeGreaterThanOrEqual(0);
    expect(all.findIndex((l) => l.includes('merge'))).toBeLessThan(all.indexOf(`sbx stop ${name(7)}`));
    expect(retry).toHaveBeenCalledWith(7);
  });
  it('a failed sync warns but still stops the sandbox', async () => {
    const { d, lines, notify } = deps({ answers: { 'git -C /wt merge-base': { code: 1 } } });
    await expect(stopSandboxOp(d, target)).resolves.toBe(true);
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('did not sync before it stopped'));
    expect(lines().at(-1)).toBe(`sbx stop ${name(7)}`);
  });
  it('non-owner and host core do nothing', async () => {
    const { d, proc } = deps({ owns: () => false });
    await expect(stopSandboxOp(d, target)).resolves.toBe(false);
    const host = deps();
    await expect(stopSandboxOp(host.d, { ...target, core: 'none' })).resolves.toBe(false);
    expect([...proc.calls, ...host.proc.calls]).toEqual([]);
  });
});

describe('switchProviderOp', () => {
  it('kind change → sync + dispose old, session dropped', async () => {
    const clearSession = vi.fn();
    const { d, lines } = deps();
    await expect(switchProviderOp({ ...d, clearSession }, target, 'opencode')).resolves.toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7)}`);
    expect(clearSession).toHaveBeenCalledWith(7);
  });
  it('same backend kind (claude → codex) still removes the old core sandbox', async () => {
    const clearSession = vi.fn();
    const { d, lines } = deps();
    await expect(switchProviderOp({ ...d, clearSession }, target, 'codex')).resolves.toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7)}`);
    expect(clearSession).toHaveBeenCalledWith(7);
  });
  it('blocked remove keeps the session id', async () => {
    const clearSession = vi.fn();
    const { d } = deps({ answers: { 'git -C /wt merge-base': { code: 1 } } });
    await expect(switchProviderOp({ ...d, clearSession }, target, 'opencode')).resolves.toBe(false);
    expect(clearSession).not.toHaveBeenCalled();
  });
  it('unchanged core → nothing', async () => {
    const clearSession = vi.fn();
    const { d } = deps();
    await expect(switchProviderOp({ ...d, clearSession }, target, 'claude')).resolves.toBe(true);
    expect(clearSession).not.toHaveBeenCalled();
  });
});

describe('reconcileSandboxes', () => {
  const live = [
    { id: 7, sessionId: 's7', sessionProvider: 'claude' },
    { id: 8, sessionId: 's8', sessionProvider: 'codex' },
    { id: 9, sessionId: 's9', sessionProvider: 'opencode' },
    { id: 10, sessionId: 's10', sessionProvider: 'claude' },
    { id: 11, sessionId: 's11', sessionProvider: 'agy' },
  ];
  it('adopts running, leaves stopped, refreshes missing, reports orphans', () => {
    const clear = vi.fn();
    const inv = { sandboxes: [box(7), box(8, 'codex', 'stopped'), box(42)], errors: [] };
    const r = reconcileSandboxes(inv, live, (id) => id !== 10, clear);
    expect(r).toEqual({ running: [7], stopped: [8], missing: [9, 11], orphans: [box(42)] });
    expect(clear.mock.calls).toEqual([[9], [11]]);
  });
  it('adopts a `● running` sbx table row as running (T801: sbx prints a status glyph)', async () => {
    const inv = await listProjectSandboxes({
      projectRoot: ROOT,
      sbx: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name(7)} claude ● running\n` } }),
      docker: fakeSbxProcess(),
    });
    expect(inv.errors).toEqual([]);
    const r = reconcileSandboxes(inv, [{ id: 7, sessionId: 's7', sessionProvider: 'claude' }], () => true, vi.fn());
    expect(r).toEqual({ running: [7], stopped: [], missing: [], orphans: [] });
  });
  it('adopts a running sbx sandbox from the JSON listing (T801)', async () => {
    const inv = await listProjectSandboxes({
      projectRoot: ROOT,
      sbx: fakeSbxProcess({ 'sbx ls --json': { stdout: JSON.stringify([{ name: name(7), status: 'running' }]) } }),
      docker: fakeSbxProcess(),
    });
    const r = reconcileSandboxes(inv, [{ id: 7, sessionId: 's7', sessionProvider: 'claude' }], () => true, vi.fn());
    expect(r).toEqual({ running: [7], stopped: [], missing: [], orphans: [] });
  });
  it('a failed listing proves nothing missing', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: ['docker ps failed: down'] }, live, () => true, clear);
    expect(r.missing).toEqual([7, 8, 10]);
    expect(clear).not.toHaveBeenCalledWith(9);
  });
  it('a recorded host placement keeps its session even when the core maps to a sandbox kind (arch:AC-32)', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: [] }, [{ id: 7, sessionId: 's7', sessionProvider: 'claude', placementBackend: 'host' }], () => true, clear);
    expect(clear).not.toHaveBeenCalled();
    expect(r.missing).toEqual([]);
  });
  it('a recorded sbx or docker placement with no sandbox drops the session', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: [] }, [
      { id: 7, sessionId: 's7', sessionProvider: 'claude', placementBackend: 'sbx' },
      { id: 8, sessionId: 's8', sessionProvider: 'claude', placementBackend: 'docker' },
    ], () => true, clear);
    expect(r.missing).toEqual([7, 8]);
  });
  it('a recorded docker placement is not cleared when only the sbx listing failed', () => {
    const clear = vi.fn();
    reconcileSandboxes({ sandboxes: [], errors: ['docker ps failed: down'] }, [{ id: 8, sessionId: 's8', sessionProvider: 'claude', placementBackend: 'docker' }], () => true, clear);
    expect(clear).not.toHaveBeenCalled();
  });
  it('a null placement falls back to the kind of the core', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: [] }, [{ id: 7, sessionId: 's7', sessionProvider: 'claude', placementBackend: null }], () => true, clear);
    expect(r.missing).toEqual([7]);
  });
  it('a recorded ssh placement with no sandbox keeps its session (no ssh inventory yet, T1387)', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: [] }, [{ id: 7, sessionId: 's7', sessionProvider: 'claude', placementBackend: 'ssh' }], () => true, clear);
    expect(clear).not.toHaveBeenCalled();
    expect(r.missing).toEqual([]);
  });
  it('no session id → nothing to drop', () => {
    const clear = vi.fn();
    reconcileSandboxes({ sandboxes: [], errors: [] }, [{ id: 7, sessionId: null, sessionProvider: 'claude' }], () => true, clear);
    expect(clear).not.toHaveBeenCalled();
  });
});

describe('cleanupOrphansOp', () => {
  it('removes orphans only after confirmation', async () => {
    const { d, lines } = deps({ choose: vi.fn(async () => REMOVE_ORPHANS) });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(1);
    expect(lines()).toContain(`sbx rm --force ${name(8)}`);
    expect(lines().some((l) => l.includes(name(7)))).toBe(false);
  });
  it('runs the remote step in the recorded worktree and disposes the bridge dir', async () => {
    const { d, lines } = deps({ choose: vi.fn(async () => REMOVE_ORPHANS), worktreeOf: (id) => `/wt/${id}` });
    await cleanupOrphansOp(d, new Set([7]));
    expect(lines().some((l) => l.endsWith(`-C /wt/8 remote remove sandbox-${name(8)}`))).toBe(true);
    expect(d.bridges!.dispose).toHaveBeenCalledWith(8);
  });
  it('no recorded worktree: skips the remote step with a debug line, never git in the project parent', async () => {
    const debug = vi.fn();
    const { d, lines } = deps({ choose: vi.fn(async () => REMOVE_ORPHANS), debug });
    await cleanupOrphansOp(d, new Set([7]));
    expect(lines().some((l) => l.includes('remote remove'))).toBe(false);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining(name(8)));
  });
  it('a failed removal keeps the bridge dir', async () => {
    const { d } = deps({ choose: vi.fn(async () => REMOVE_ORPHANS), answers: { [`sbx rm --force ${name(8)}`]: { code: 1, stderr: 'daemon down' } } });
    await cleanupOrphansOp(d, new Set([7]));
    expect(d.bridges!.dispose).not.toHaveBeenCalled();
  });
  it('cancel removes nothing; none → info', async () => {
    const { d, acted } = deps();
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
    expect(acted()).toEqual([]);
    const none = deps();
    await expect(cleanupOrphansOp(none.d, new Set([7, 8]))).resolves.toBe(0);
    expect(none.notify.info).toHaveBeenCalledWith('This project has no orphan sandboxes.');
  });
});

describe('invalid-core sandboxes are orphans even for a live ticket (F6)', () => {
  const bad = (runner: 'sbx' | 'docker', core: string): ProjectSandbox => ({ runner, name: name(7).replace(/claude$/, core), ticketId: 7, core, state: 'running', invalidCore: true });

  it('reconcile reports them as orphans, not as the ticket\'s running sandbox', () => {
    const r = reconcileSandboxes({ sandboxes: [bad('docker', 'null')], errors: [] }, [{ id: 7, sessionId: null, sessionProvider: null }], () => true, vi.fn());
    expect(r.orphans).toHaveLength(1);
    expect(r.running).toEqual([]);
  });

  it('cleanup removes the docker one by exact name through the docker process and the sbx one through sbx, after confirmation', async () => {
    const dockerBad = bad('docker', 'null');
    const sbxBad = bad('sbx', 'agy');
    const { d, lines, proc, notify } = deps({ inv: [box(7), dockerBad, sbxBad], choose: vi.fn(async () => REMOVE_ORPHANS) });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(2);
    expect(lines()).toContain(`docker rm --force ${dockerBad.name}`);
    expect(lines()).toContain(`sbx rm --force ${sbxBad.name}`);
    expect(lines().some((l) => l.includes(`rm --force ${name(7)}`))).toBe(false);
    expect(proc.calls.some((c) => c.command === 'docker')).toBe(false);
    expect(notify.info).toHaveBeenCalledWith('Removed 2 orphan sandboxes.');
  });

  it('cleanup releases the proxy grant of an sbx orphan before it removes it, and of no docker orphan', async () => {
    const sbxBad = bad('sbx', 'agy');
    const dockerBad = bad('docker', 'null');
    const released: string[] = [];
    const { d } = deps({ inv: [sbxBad, dockerBad], choose: vi.fn(async () => REMOVE_ORPHANS) });
    await cleanupOrphansOp({ ...d, releaseGrant: async (n: string) => { released.push(n); } }, new Set([7]));
    expect(released).toEqual([sbxBad.name]);
  });

  it('cleanup also removes the -repo and -data volumes of a docker orphan (a volume-only orphan has no container to remove)', async () => {
    const dockerBad = bad('docker', 'null');
    const { d, lines } = deps({ inv: [dockerBad], choose: vi.fn(async () => REMOVE_ORPHANS) });
    await cleanupOrphansOp(d, new Set([7]));
    expect(lines()).toContain(`docker volume rm --force ${dockerBad.name}-repo ${dockerBad.name}-data`);
  });

  it('a failing remove is reported with its stderr (or exit code) and not counted', async () => {
    const dockerBad = bad('docker', 'null');
    const failing = deps({ inv: [dockerBad], choose: vi.fn(async () => REMOVE_ORPHANS), answers: { 'docker rm': { code: 1, stderr: 'in use\n' } } });
    await expect(cleanupOrphansOp(failing.d, new Set())).resolves.toBe(0);
    expect(failing.notify.warn).toHaveBeenCalledWith(`The orphan sandbox ${dockerBad.name} was not removed: docker rm: in use`);
    const silent = deps({ inv: [dockerBad], choose: vi.fn(async () => REMOVE_ORPHANS), answers: { 'docker rm': { code: 3 } } });
    await cleanupOrphansOp(silent.d, new Set());
    expect(silent.notify.warn).toHaveBeenCalledWith(`The orphan sandbox ${dockerBad.name} was not removed: docker rm: exited 3`);
  });

  it('a proper-core sandbox of a live ticket is not an orphan', async () => {
    const { d, acted } = deps({ inv: [box(7)], choose: vi.fn(async () => REMOVE_ORPHANS) });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
    expect(acted()).toEqual([]);
  });
});

describe('lifecycle edge cases', () => {
  it('non-owner is told why', async () => {
    const { d, notify } = deps({ owns: () => false });
    await removeSandboxGuarded(d, target);
    expect(notify.warn).toHaveBeenCalledWith('The sandbox of T-7 stays. Another window owns the ticket.');
  });

  it('a failed listing does not prove absence: sync is still attempted', async () => {
    const { d, lines } = deps({ inv: [], answers: { 'sbx ls': { code: 1, stderr: 'down' } } });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(true);
    expect(lines().some((l) => l.endsWith('-C /wt merge --ff-only ' + 'f'.repeat(40)))).toBe(true);
  });

  it('removes the ticket\'s sandbox of ANOTHER core and backend too, not only the current core', async () => {
    const { d, lines } = deps({ inv: [box(7, 'opencode'), box(7, 'codex'), box(8)] });
    await expect(removeSandboxGuarded(d, target)).resolves.toBe(true);
    expect(lines().some((l) => l.startsWith('docker rm') && l.includes(name(7, 'opencode')))).toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7, 'codex')}`);
    expect(lines().some((l) => l.includes(name(8)) && l.includes('rm'))).toBe(false);
  });

  it('a host-core ticket still gets a leftover sandbox of its old core removed', async () => {
    const { d, lines } = deps({ inv: [box(7)] });
    await expect(removeSandboxGuarded(d, { ...target, core: 'agy', worktree: undefined }, { skipSync: true })).resolves.toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7)}`);
  });

  it('no worktree branch → asks, remove anyway disposes against the project dir', async () => {
    const choose = vi.fn(async (_m: string, _c: readonly string[]): Promise<string | undefined> => REMOVE_ANYWAY);
    const { d, lines, notify } = deps({ choose });
    await expect(removeSandboxGuarded(d, { ...target, worktree: undefined })).resolves.toBe(true);
    expect(choose.mock.calls[0]![0]).toBe(
      'The sandbox of T-7 has commits that did not sync (no worktree branch to sync into). Removing the sandbox loses them.');
    expect(lines().some((l) => l.includes('remote remove'))).toBe(false);
    expect(lines().some((l) => l.includes('fetch'))).toBe(false);
    expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
  });

  it('kept sandbox is reported; works before the bridge registry exists', async () => {
    const kept = deps({ answers: { 'git -C /wt merge-base': { code: 1 } } });
    await removeSandboxGuarded(kept.d, target);
    expect(kept.notify.warn).toHaveBeenCalledWith('The sandbox of T-7 stays. You did not confirm the removal.');
    const bare = deps();
    const { bridges: _b, ...noBridges } = bare.d;
    await expect(removeSandboxGuarded(noBridges, target)).resolves.toBe(true);
  });

  it('dispose error text names ticket and cause', async () => {
    const { d, notify } = deps({ bridges: { dispose: vi.fn(async () => { throw new Error('busy'); }) } });
    await removeSandboxGuarded(d, target);
    expect(notify.error).toHaveBeenCalledWith('The sandbox of T-7 was not removed: busy');
  });

  it('stop failure warns; host core stop is silent', async () => {
    const { d, notify } = deps();
    const failing = { ...d, proc: { run: vi.fn(async () => { throw new Error('gone'); }) } };
    await expect(stopSandboxOp(failing, target)).resolves.toBe(false);
    expect(notify.warn).toHaveBeenCalledWith('The sandbox of T-7 did not stop: gone');
    const host = deps();
    await stopSandboxOp(host.d, { ...target, core: 'agy' });
    expect(host.notify.warn).not.toHaveBeenCalled();
  });

  it('reconcile: an sbx listing error does not shield docker tickets', () => {
    const clear = vi.fn();
    const live = [{ id: 7, sessionId: 's', sessionProvider: 'claude' }, { id: 9, sessionId: 's', sessionProvider: 'opencode' }];
    const r = reconcileSandboxes({ sandboxes: [], errors: ['sbx ls failed: x'] }, live, () => true, clear);
    expect(r.missing).toEqual([9]);
  });

  it('reconcile: a sandbox of another core is not this ticket\'s', () => {
    const r = reconcileSandboxes({ sandboxes: [box(7, 'codex')], errors: [] },
      [{ id: 7, sessionId: 's', sessionProvider: 'claude' }], () => true, vi.fn());
    expect(r).toEqual({ running: [], stopped: [], missing: [7], orphans: [] });
  });

  it('cleanup: confirm text lists names, dispose errors warn, count reported', async () => {
    const choose = vi.fn(async () => REMOVE_ORPHANS);
    const { d, notify } = deps({ choose, inv: [box(8), box(9, 'opencode')] });
    const failingDocker = Object.assign(fakeSbxProcess(listing([box(8), box(9, 'opencode')])), { pipe: vi.fn() });
    const run = failingDocker.run;
    failingDocker.run = (c, a, o) => (a[0] === 'rm' ? Promise.reject(new Error('locked')) : run(c, a, o));
    await expect(cleanupOrphansOp({ ...d, dockerProc: failingDocker }, new Set())).resolves.toBe(1);
    expect(choose).toHaveBeenCalledWith(`Remove 2 orphan sandboxes of this project? ${name(8)}, ${name(9, 'opencode')}`, [REMOVE_ORPHANS, CANCEL]);
    expect(notify.warn).toHaveBeenCalledWith(`The orphan sandbox ${name(9, 'opencode')} was not removed: locked`);
    expect(notify.info).toHaveBeenCalledWith('Removed 1 orphan sandbox.');
  });
});

describe('idleSandboxes', () => {
  const H = 60 * 60_000;
  const inv = { sandboxes: [box(1), box(2), box(3), box(4, 'claude', 'stopped'), box(5)], errors: [] };
  const tickets = [
    { id: 1, updatedAtMs: 0, sessionOpen: false },            // idle → stop
    { id: 2, updatedAtMs: 0, sessionOpen: true },             // session open → keep
    { id: 3, updatedAtMs: 3 * H - 1, sessionOpen: false },    // recent → keep
    { id: 4, updatedAtMs: 0, sessionOpen: false },            // already stopped
    { id: 5, updatedAtMs: 0, sessionOpen: false },            // other window
  ];
  it('picks only running, owned, session-less tickets idle past the threshold', () => {
    expect(idleSandboxes(inv, tickets, (id) => id !== 5, 3 * H, 2 * H).map((b) => b.ticketId)).toEqual([1]);
  });
  it('exactly at the threshold is not idle; unknown ticket is never idle', () => {
    expect(idleSandboxes(inv, [{ id: 1, updatedAtMs: H, sessionOpen: false }], () => true, 3 * H, 2 * H)).toEqual([]);
    expect(idleSandboxes({ sandboxes: [box(9)], errors: [] }, tickets, () => true, 3 * H, 2 * H)).toEqual([]);
  });
  it('defers the stop while a gate of the ticket runs (T1008)', () => {
    expect(idleSandboxes(inv, tickets, (id) => id !== 5, 3 * H, 2 * H, (id) => id === 1)).toEqual([]);
  });
});

describe('onDoneOp (arch:AC-37)', () => {
  it('merged → removes the sandbox without a pre-sync and drops the bridge dir', async () => {
    const { d, acted } = deps();
    await expect(onDoneOp(d, target, true)).resolves.toBe(true);
    expect(acted().some((l) => l.startsWith('sbx rm'))).toBe(true);
    expect(acted().some((l) => l.includes('bundle'))).toBe(false);
    expect(d.bridges.dispose).toHaveBeenCalledWith(7);
  });
  it('unmerged → stop only, never rm', async () => {
    const { d, acted } = deps();
    await onDoneOp(d, target, false);
    expect(acted().some((l) => l.startsWith('sbx stop'))).toBe(true);
    expect(acted().some((l) => l.startsWith('sbx rm'))).toBe(false);
    expect(d.bridges.dispose).not.toHaveBeenCalled();
  });
});

describe('removeDoneMergedSandboxes', () => {
  const targetOf = (id: number, core: string) => ({ ticketId: id, ticketLabel: `T-${id}`, core, worktree: undefined });
  it('removes by name a done+merged ticket sandbox that has no clone record; others stay', async () => {
    const { d, acted } = deps();
    const debug = vi.fn();
    await expect(removeDoneMergedSandboxes(d, new Set([7]), targetOf, debug)).resolves.toBe(1);
    expect(acted().filter((l) => l.startsWith('sbx rm'))).toEqual([expect.stringContaining(name(7))]);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('no clone record'));
  });
  it("leaves another window's ticket alone", async () => {
    const { d, acted } = deps({ owns: () => false });
    await expect(removeDoneMergedSandboxes(d, new Set([7]), targetOf)).resolves.toBe(0);
    expect(acted().some((l) => l.startsWith('sbx rm'))).toBe(false);
  });
});

describe('listingFailedFor (D826)', () => {
  const errors = ['ssh devbox: connection refused', 'docker ps failed: down'];
  it('an ssh ticket counts only the error of its own remote', () => {
    expect(listingFailedFor(errors, 'ssh', 'devbox')).toBe(true);
    expect(listingFailedFor(errors, 'ssh', 'other')).toBe(false);
    expect(listingFailedFor(['ssh devboxx: x'], 'ssh', 'devbox')).toBe(false);
    expect(listingFailedFor(errors, 'ssh')).toBe(true);
  });
  it('sbx and docker keep their prefixes; host has no listing', () => {
    expect(listingFailedFor(errors, 'docker')).toBe(true);
    expect(listingFailedFor(errors, 'sbx')).toBe(false);
    expect(listingFailedFor(['sbx ls failed'], 'sbx')).toBe(true);
    expect(listingFailedFor(errors, 'host')).toBe(false);
  });
});

describe('reconcileSandboxes with an ssh placement (D826)', () => {
  const sshTicket = { id: 7, sessionId: 's7', sessionProvider: 'claude', placementBackend: 'ssh' as const };
  it('an ssh ticket on remote A with an `ssh A:` error is neither missing nor cleared', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: ['ssh A: unreachable'] }, [sshTicket], () => true, clear);
    expect(r.missing).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
  });
  it('an `ssh B:` error does not matter, and no ssh listing ever proves the ticket missing', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: ['ssh B: unreachable'] }, [sshTicket], () => true, clear);
    expect(r.missing).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
  });
  it('an sbx or docker ticket keeps the prefixes of today', () => {
    const sbx = { id: 8, sessionId: 's8', sessionProvider: 'claude', placementBackend: 'sbx' as const };
    const clear = vi.fn();
    expect(reconcileSandboxes({ sandboxes: [], errors: ['ssh A: x'] }, [sbx], () => true, clear).missing).toEqual([8]);
    expect(reconcileSandboxes({ sandboxes: [], errors: ['sbx ls failed'] }, [sbx], () => true, vi.fn()).missing).toEqual([]);
  });
  it('a clean listing of the ticket\'s own remote proves an absent ssh workspace missing (D824)', () => {
    const clear = vi.fn();
    const t = { ...sshTicket, placementRemote: 'devbox' };
    const r = reconcileSandboxes({ sandboxes: [], errors: ['ssh other: down'] }, [t], () => true, clear);
    expect(r.missing).toEqual([7]);
    expect(clear).toHaveBeenCalledWith(7);
  });
  it('a failed or untrusted remote is unknown: its workspace is not missing and the session stays (D824)', () => {
    const clear = vi.fn();
    const t = { ...sshTicket, placementRemote: 'devbox' };
    const r = reconcileSandboxes({ sandboxes: [], errors: ['ssh devbox: ssh remote devbox not confirmed'] }, [t], () => true, clear);
    expect(r.missing).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
  });
  it('an ssh ticket with no session has nothing to drop: it is not missing', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: [] }, [{ ...sshTicket, sessionId: null, placementRemote: 'devbox' }], () => true, clear);
    expect(r.missing).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
  });
  it('an ssh placement with no parsable remote is unknown, never absent', () => {
    const clear = vi.fn();
    const r = reconcileSandboxes({ sandboxes: [], errors: [] }, [{ ...sshTicket, placementRemote: null }], () => true, clear);
    expect(r.missing).toEqual([]);
    expect(clear).not.toHaveBeenCalled();
  });
  it('a listed running ssh workspace is adopted on the next open', () => {
    const sshBox: ProjectSandbox = { runner: 'ssh', name: 'karst-x-7-claude', remote: 'devbox', ticketId: 7, core: 'claude', state: 'running' };
    const r = reconcileSandboxes({ sandboxes: [sshBox], errors: [] }, [{ ...sshTicket, placementRemote: 'devbox' }], () => true, vi.fn());
    expect(r).toEqual({ running: [7], stopped: [], missing: [], orphans: [] });
  });
});

describe('removeSandboxGuarded with an ssh placement (D826)', () => {
  const target = { ticketId: 7, ticketLabel: 'K-7', core: 'claude', worktree: { path: '/wt', branch: 'k/b' } };
  const sshDeps = (ssh: ReturnType<typeof fakeSshProcess>) => deps({ inv: [], placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh), projectRoot: '/p' });
  it('a remote clone that is already gone is a no-op: no dispose', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 44 } });
    const { d } = sshDeps(ssh);
    await expect(removeSandboxGuarded(d, target, { skipSync: true })).resolves.toBe(true);
    // The inventory now lists the declared remote too (D824); the probe itself runs once and no dispose is needed.
    expect(ssh.calls.filter((c) => (c.args.at(-1) ?? '').includes('karst-ssh-probe'))).toHaveLength(1);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('karst-ssh-dispose'))).toBe(false);
  });
  it('the probe verifies the removal: a clone still present after dispose fails, and the bridge dir stays', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 } });
    const { d, notify } = sshDeps(ssh);
    await expect(removeSandboxGuarded(d, target, { skipSync: true })).resolves.toBe(false);
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('still present after removal'));
    expect(d.bridges.dispose).not.toHaveBeenCalled();
  });
});

describe('listingFailedFor edge prefixes (D826)', () => {
  it('host has no listing even when an error starts with "host "', () => {
    expect(listingFailedFor(['host down'], 'host')).toBe(false);
  });
  it('an ssh ticket with no remote counts only `ssh ` errors', () => {
    expect(listingFailedFor(['docker ps failed: down'], 'ssh')).toBe(false);
  });
});

describe('removeSandboxGuarded verifies an ssh removal with the probe (D826)', () => {
  const sshTarget = { ticketId: 7, ticketLabel: 'K-7', core: 'claude', worktree: { path: '/wt', branch: 'k/b' } };
  /** An ssh fake whose probe answers `before` until the dispose step ran, then `after`. */
  function probeAcrossDispose(before: FakeSshAnswer, after: FakeSshAnswer, disposeCode = 0) {
    const answers: Record<string, FakeSshAnswer> = { 'karst-ssh-probe': before, 'karst-ssh-dispose': { code: disposeCode } };
    const ssh = fakeSshProcess(answers);
    const run = ssh.run;
    const wrapped = Object.assign(ssh, {
      run: async (...a: Parameters<typeof run>) => {
        const out = await run(...a);
        if ((a[0].at(-1) ?? '').includes('karst-ssh-dispose')) answers['karst-ssh-probe'] = after;
        return out;
      },
    });
    const probes = (): number => ssh.calls.filter((c) => (c.args.at(-1) ?? '').includes('karst-ssh-probe')).length;
    return { ssh: wrapped, probes };
  }
  const sshDeps = (ssh: ReturnType<typeof fakeSshProcess>) => deps({ inv: [], placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh), projectRoot: '/p' });

  it('a probe that says absent after the dispose is a removal: the bridge dir goes', async () => {
    const { ssh, probes } = probeAcrossDispose({ code: 0 }, { code: 44 });
    const { d, notify } = sshDeps(ssh);
    await expect(removeSandboxGuarded(d, sshTarget, { skipSync: true })).resolves.toBe(true);
    expect(probes()).toBe(2);
    expect(d.bridges.dispose).toHaveBeenCalledWith(7);
    expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of K-7.');
  });

  it('a probe that cannot read the remote after the dispose is not a verified removal', async () => {
    const { ssh } = probeAcrossDispose({ code: 0 }, { code: 3, stderr: 'boom' });
    const { d, notify } = sshDeps(ssh);
    await expect(removeSandboxGuarded(d, sshTarget, { skipSync: true })).resolves.toBe(false);
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('(probe: removal not verified: '));
    expect(d.bridges.dispose).not.toHaveBeenCalled();
  });

  it('a still-present clone names the probe step', async () => {
    const { ssh } = probeAcrossDispose({ code: 0 }, { code: 0 });
    const { d, notify } = sshDeps(ssh);
    await expect(removeSandboxGuarded(d, sshTarget, { skipSync: true })).resolves.toBe(false);
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('(probe: still present after removal)'));
  });

  it('a failed dispose is reported as it is, with no second probe', async () => {
    const { ssh, probes } = probeAcrossDispose({ code: 0 }, { code: 44 }, 1);
    const { d, notify } = sshDeps(ssh);
    await expect(removeSandboxGuarded(d, sshTarget, { skipSync: true })).resolves.toBe(false);
    expect(probes()).toBe(1);
    expect(notify.error).toHaveBeenCalledWith(expect.not.stringContaining('probe:'));
  });

  it('a listed sbx box of an ssh ticket is removed by sbx, not by the ssh runner', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 44 } });
    const { d, lines } = deps({ inv: [box(7)], placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh) });
    await expect(removeSandboxGuarded(d, sshTarget, { skipSync: true })).resolves.toBe(true);
    expect(lines()).toContain(`sbx rm --force ${name(7)}`);
  });
});

describe('removeSandboxGuarded with a failed listing and no box', () => {
  it('a host-kind ticket removes nothing and reports nothing', async () => {
    const { d, notify, acted } = deps({ inv: [], answers: { 'sbx ls': { code: 1, stderr: 'down' } } });
    await expect(removeSandboxGuarded(d, { ...target, core: 'none' })).resolves.toBe(true);
    expect(acted()).toEqual([]);
    expect(notify.info).not.toHaveBeenCalled();
  });
  it('a listed box is removed once, even when another listing failed', async () => {
    const { d, lines } = deps({ inv: [box(7)], answers: { 'docker ps': { code: 1, stderr: 'down' } } });
    await expect(removeSandboxGuarded(d, target, { skipSync: true })).resolves.toBe(true);
    expect(lines().filter((l) => l.startsWith('sbx rm'))).toEqual([`sbx rm --force ${name(7)}`]);
  });
});

describe('removeSandboxGuarded and cleanupOrphansOp pick the runner of a listed box (D826)', () => {
  it('a fallback box with no runner for its core is nothing to remove', async () => {
    const placementOf = () => ({ backend: 'docker' as const, core: null, sandboxName: null, reason: null });
    const { d, notify, acted } = deps({ inv: [], placementOf, answers: { 'docker ps': { code: 1, stderr: 'down' } } });
    await expect(removeSandboxGuarded(d, { ...target, core: 'none' }, { skipSync: true })).resolves.toBe(true);
    expect(acted()).toEqual([]);
    expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
  });
  it('a listed docker box is removed with docker rm, not first checked with the probe', async () => {
    const { d, lines } = deps({ inv: [box(7, 'opencode2')], answers: { 'docker volume inspect': { code: 1, stderr: 'Error: No such volume' } } });
    await expect(removeSandboxGuarded(d, { ...target, core: 'opencode2' }, { skipSync: true })).resolves.toBe(true);
    expect(lines().some((l) => l.startsWith('docker rm --force'))).toBe(true);
    expect(lines().some((l) => l.startsWith('docker volume inspect'))).toBe(false);
  });
  it('an orphan that is still listed after its rm is reported, not counted', async () => {
    const proc = fakeSbxProcess(listing([box(7), box(8)]), { keepListing: true });
    const { d, notify } = deps({ choose: vi.fn(async () => REMOVE_ORPHANS), proc });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('still listed after removal'));
  });
});

describe('depsForListedBox (D826)', () => {
  it('an ssh box keeps the placement; an sbx or docker box reads no placement', () => {
    const placement = { backend: 'ssh' as const, core: 'claude', sandboxName: 'devbox/x', reason: null };
    const base = { placementOf: () => placement } as unknown as Parameters<typeof depsForListedBox>[0];
    expect(depsForListedBox(base, { runner: 'ssh' })).toBe(base);
    expect(depsForListedBox(base, { runner: 'sbx' }).placementOf?.(7)).toBeNull();
    expect(depsForListedBox(base, { runner: 'docker' }).placementOf?.(7)).toBeNull();
  });
});

describe('forgotten remote strays (D824, edit 2)', () => {
  const INSTALL = '0123456789abcdef0123456789abcdef';
  const PREFIX = sshProjectPrefix('/p', INSTALL);
  const REMOTE: RemoteDef = { host: 'vm.example.com', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' };
  const strayName = `${PREFIX}-99-claude`;

  function strayDeps(placement: TicketPlacement | null = null): { d: SandboxLifecycleDeps; ssh: ReturnType<typeof fakeSshProcess> } {
    const dir = mkdtempSync(join(tmpdir(), 'karst-strays-'));
    writeFileSync(join(dir, REMOTE_TRUST_FILE), JSON.stringify({ devbox: remoteTrustKey('devbox', REMOTE) }));
    writeFileSync(join(dir, SSH_STRAYS_FILE), JSON.stringify([
      { remote: 'devbox', path: `${REMOTE.remoteDir}/${strayName}`, ticketId: 99, forgottenAt: '2026-01-02T03:04:05.000Z' },
    ]));
    const ssh = fakeSshProcess({ [REMOTE.remoteDir]: { stdout: `__KARST_DIRS__\n${strayName}\n__KARST_TMUX__\n${strayName}\n` } });
    const { d } = deps({
      inv: [], placementOf: () => placement, projectRoot: '/p',
      sshRunner: fakeSshRunnerDeps(ssh, { remotes: () => ({ devbox: REMOTE }), installId: () => INSTALL, globalStorageDir: dir }),
    });
    return { d, ssh };
  }
  const disposed = (ssh: ReturnType<typeof fakeSshProcess>): boolean =>
    ssh.calls.some((c) => {
      const last = c.args.at(-1) ?? '';
      return last.includes('karst-ssh-dispose') || last.includes('rm -rf');
    });

  it('the orphan sweep neither reports nor disposes a stray', async () => {
    const { d, ssh } = strayDeps();
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
    expect(d.notify.info).toHaveBeenCalledWith('This project has no orphan sandboxes.');
    expect(disposed(ssh)).toBe(false);
  });

  it('the idle sweep never stops a stray', () => {
    const stray: ProjectSandbox = { runner: 'ssh', name: strayName, remote: 'devbox', ticketId: 99, core: 'claude', state: 'running', stray: true };
    expect(idleSandboxes({ sandboxes: [stray], errors: [] }, [{ id: 99, updatedAtMs: 0, sessionOpen: false }], () => true, 10_000_000, 1)).toEqual([]);
  });

  it('the done+merged backfill makes no removal for a stray', async () => {
    const { d, ssh } = strayDeps();
    const targetOf = (id: number, core: string) => ({ ticketId: id, ticketLabel: `T-${id}`, core, worktree: undefined });
    await expect(removeDoneMergedSandboxes(d, new Set([99]), targetOf)).resolves.toBe(0);
    expect(disposed(ssh)).toBe(false);
  });

  it('the guarded removal (archive, provider switch) never removes a forgotten workspace', async () => {
    const { d, ssh } = strayDeps(fakeSshPlacement(99));
    const t = { ticketId: 99, ticketLabel: 'T-99', core: 'claude', worktree: { path: '/wt', branch: 'feat/x' } };
    await expect(removeSandboxGuarded(d, t, { skipSync: true })).resolves.toBe(true);
    expect(disposed(ssh)).toBe(false);
    expect(d.bridges?.dispose).not.toHaveBeenCalled();
  });
});

describe('ssh lifecycle: done, idle, archive, orphans and provider switch (D824, edits 3 and 5)', () => {
  const INSTALL = FAKE_INSTALL_ID;
  const PREFIX = sshProjectPrefix('/p', INSTALL);
  const DIR = '/srv/karst';
  const sshName = (ticketId: number): string => `${PREFIX}-${ticketId}-claude`;
  const dirListing = (name: string | undefined, tmux = false): FakeSshAnswer => ({
    stdout: `__KARST_DIRS__\n${name ?? ''}\n__KARST_TMUX__\n${tmux && name !== undefined ? name : ''}\n`,
  });
  const sha = 'a'.repeat(40);
  const headKey = 'git -C /wt rev-parse --verify --quiet refs/karst/sandbox/feat/x^{commit}';

  /**
   * An ssh fake whose directed workspace listing loses `name` and whose probe
   * flips to `probeAfter` the moment the dispose step ran, so a removal is
   * verified by a REAL re-list / probe (never by an optimistic answer).
   */
  function sshDisposable(name: string, probeAfter = 44, probeBefore = 0): ReturnType<typeof fakeSshProcess> {
    const answers: Record<string, FakeSshAnswer> = {
      'karst-ssh-probe': { code: probeBefore },
      'karst-ssh-stop': { code: 0 },
      'karst-ssh-dispose': { code: 0 },
      [DIR]: dirListing(name, true),
    };
    const ssh = fakeSshProcess(answers);
    const run = ssh.run;
    return Object.assign(ssh, {
      run: async (...a: Parameters<typeof run>) => {
        const out = await run(...a);
        if ((a[0].at(-1) ?? '').includes('karst-ssh-dispose')) {
          answers[DIR] = dirListing(undefined);
          answers['karst-ssh-probe'] = { code: probeAfter };
        }
        return out;
      },
    });
  }
  const remoteCmds = (ssh: ReturnType<typeof fakeSshProcess>): string[] => ssh.calls.map((c) => c.args.at(-1) ?? '');
  const disposed = (ssh: ReturnType<typeof fakeSshProcess>): boolean =>
    remoteCmds(ssh).some((s) => s.includes('karst-ssh-dispose') && s.includes('rm -rf'));
  const dockerCalls = (d: SandboxLifecycleDeps): { args: readonly string[] }[] =>
    (d.dockerProc as unknown as { calls: { args: readonly string[] }[] }).calls;
  const sshTarget = { ticketId: 7, ticketLabel: 'T-7', core: 'claude', worktree: { path: '/wt', branch: 'feat/x' } };

  it('done+merged disposes the ssh workspace (no pre-sync), and the bridge dir goes with it', async () => {
    const ssh = sshDisposable(sshName(7));
    const { d, proc } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh),
    });
    await expect(onDoneOp(d, sshTarget, true)).resolves.toBe(true);
    expect(disposed(ssh)).toBe(true);
    expect(remoteCmds(ssh).some((s) => s.includes('karst-ssh-thin-bundle'))).toBe(false);
    expect([...proc.calls, ...dockerCalls(d)].some((c) => c.args[0] === 'rm' || (c.args[0] === 'volume' && c.args[1] === 'rm'))).toBe(false);
    expect(d.bridges.dispose).toHaveBeenCalledWith(7);
  });

  it('done unmerged syncs the ssh workspace then stops it, and never disposes it', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 }, 'karst-ssh-thin-bundle': { stdout: 'bundle' }, 'karst-ssh-stop': { code: 0 } });
    const { d, proc } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt',
      sshRunner: fakeSshRunnerDeps(ssh, { host: fakeSbxProcess() }),
    });
    await onDoneOp(d, sshTarget, false);
    const cmds = remoteCmds(ssh);
    const bundleAt = cmds.findIndex((s) => s.includes('karst-ssh-thin-bundle'));
    const stopAt = cmds.findIndex((s) => s.includes('karst-ssh-stop'));
    expect(bundleAt).toBeGreaterThanOrEqual(0);
    expect(stopAt).toBeGreaterThan(bundleAt);
    expect(disposed(ssh)).toBe(false);
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(false);
  });

  it('archive (guarded removal) with a refused sync asks before losing commits, then cancels', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 } });
    const { d, notify } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt',
      // The sandbox head is unreadable: the sync refuses instead of fast-forwarding.
      sshRunner: fakeSshRunnerDeps(ssh, { host: fakeSbxProcess({ [headKey]: { code: 1 } }) }),
    });
    await expect(removeSandboxGuarded(d, sshTarget)).resolves.toBe(false);
    expect(d.choose).toHaveBeenCalledWith(expect.stringContaining('did not sync'), [OPEN_SYNC_DIFF, REMOVE_ANYWAY, CANCEL]);
    expect(disposed(ssh)).toBe(false);
    expect(notify.warn).toHaveBeenCalledWith('The sandbox of T-7 stays. You did not confirm the removal.');
  });

  it('provider switch removes the old ssh workspace with the same guard, then drops the session', async () => {
    const ssh = sshDisposable(sshName(7));
    const host = fakeSbxProcess({
      [headKey]: { stdout: `${sha}\n` },
      [`git -C /wt merge-base --is-ancestor HEAD ${sha}`]: { code: 0 },
      [`git -C /wt merge --ff-only ${sha}`]: { code: 0 },
    });
    const clearSession = vi.fn();
    const { d } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt',
      sshRunner: fakeSshRunnerDeps(ssh, { host }),
    });
    await expect(switchProviderOp({ ...d, clearSession }, sshTarget, 'codex')).resolves.toBe(true);
    expect(disposed(ssh)).toBe(true);
    expect(clearSession).toHaveBeenCalledWith(7);
  });

  it('a blocked ssh removal cancels the provider switch and keeps the session id', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 } });
    const clearSession = vi.fn();
    const { d } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt',
      sshRunner: fakeSshRunnerDeps(ssh, { host: fakeSbxProcess({ [headKey]: { code: 1 } }) }),
    });
    await expect(switchProviderOp({ ...d, clearSession }, sshTarget, 'codex')).resolves.toBe(false);
    expect(clearSession).not.toHaveBeenCalled();
    expect(disposed(ssh)).toBe(false);
  });

  it('an ssh orphan goes to the ssh runner of its own remote and its guarded delete; docker and sbx see no call', async () => {
    const orphan = sshName(9);
    const ssh = sshDisposable(orphan);
    const { d, proc, notify } = deps({
      inv: [box(7)], projectRoot: '/p', sshRunner: fakeSshRunnerDeps(ssh), choose: vi.fn(async () => REMOVE_ORPHANS),
    });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(1);
    // The confirm names the remote, so two ssh orphans of one name on two remotes differ.
    expect(d.choose).toHaveBeenCalledWith(`Remove 1 orphan sandbox of this project? ${orphan} on devbox`, [REMOVE_ORPHANS, CANCEL]);
    expect(disposed(ssh)).toBe(true);
    expect(remoteCmds(ssh).some((s) => s.includes(orphan))).toBe(true);
    expect(proc.calls.filter((c) => c.args[0] === 'rm')).toEqual([]);
    expect(dockerCalls(d).filter((c) => c.args[0] === 'rm' || (c.args[0] === 'volume' && c.args[1] === 'rm'))).toEqual([]);
    expect(d.bridges.dispose).toHaveBeenCalledWith(9);
    expect(notify.info).toHaveBeenCalledWith('Removed 1 orphan sandbox.');
  });

  it('an ssh orphan whose remote removal fails stays listed and warns with the reason', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 }, [DIR]: dirListing(sshName(9)), 'karst-ssh-dispose': { code: 1, stderr: 'permission denied\n' } });
    const { d, notify } = deps({
      inv: [box(7)], projectRoot: '/p', sshRunner: fakeSshRunnerDeps(ssh), choose: vi.fn(async () => REMOVE_ORPHANS),
    });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
    expect(notify.warn).toHaveBeenCalledWith(expect.stringMatching(/^The orphan sandbox \S+-9-claude on devbox was not removed: .*permission denied/su));
    expect(d.bridges.dispose).not.toHaveBeenCalled();
  });

  it('a listed ssh dir without a clone (probe absent) is disposed and verified by a fresh listing, probed once', async () => {
    const ssh = sshDisposable(sshName(7), 44, 44);
    const { d, notify } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh),
    });
    await expect(removeSandboxGuarded(d, sshTarget)).resolves.toBe(true);
    expect(disposed(ssh)).toBe(true);
    // No clone: nothing to sync, so no bundle and no question.
    expect(remoteCmds(ssh).some((s) => s.includes('karst-ssh-thin-bundle'))).toBe(false);
    expect(d.choose).not.toHaveBeenCalled();
    // The placement box is the listed box: it is probed once, not twice.
    expect(remoteCmds(ssh).filter((s) => s.includes('karst-ssh-probe'))).toHaveLength(1);
    expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
  });

  it('a listed ssh dir without a clone that the dispose leaves listed is reported, never "Removed"', async () => {
    const ssh = fakeSshProcess({
      'karst-ssh-probe': { code: 44 }, 'karst-ssh-dispose': { code: 0 }, [DIR]: dirListing(sshName(7)),
    });
    const { d, notify } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh),
    });
    await expect(removeSandboxGuarded(d, sshTarget)).resolves.toBe(false);
    expect(disposed(ssh)).toBe(true);
    expect(notify.info).not.toHaveBeenCalledWith('Removed the sandbox of T-7.');
  });

  it('a listed ssh dir without a clone whose re-list fails after the dispose is not verified, never "Removed"', async () => {
    const answers: Record<string, FakeSshAnswer> = {
      'karst-ssh-probe': { code: 44 }, 'karst-ssh-dispose': { code: 0 }, [DIR]: dirListing(sshName(7)),
    };
    const ssh = fakeSshProcess(answers);
    const run = ssh.run;
    const flaky = Object.assign(ssh, {
      run: async (...a: Parameters<typeof run>) => {
        const out = await run(...a);
        // The dispose works, but the remote then drops: the verifying re-list fails.
        if ((a[0].at(-1) ?? '').includes('karst-ssh-dispose')) answers[DIR] = { code: 255, stderr: 'Connection closed\n', transport: true };
        return out;
      },
    });
    const { d, notify } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(flaky),
    });
    await expect(removeSandboxGuarded(d, sshTarget)).resolves.toBe(false);
    expect(disposed(ssh)).toBe(true);
    expect(notify.info).not.toHaveBeenCalledWith('Removed the sandbox of T-7.');
  });

  it('done+merged removal disposes a listed ssh dir without a clone and counts it', async () => {
    const ssh = sshDisposable(sshName(7), 44, 44);
    const { d } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh),
    });
    const targetOf = (id: number, core: string) => ({ ticketId: id, ticketLabel: `T-${id}`, core, worktree: undefined });
    await expect(removeDoneMergedSandboxes(d, new Set([7]), targetOf)).resolves.toBe(1);
    expect(disposed(ssh)).toBe(true);
  });

  it('an unlisted placement box whose probe is absent has nothing to remove', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 44 }, [DIR]: dirListing(undefined) });
    const { d } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh),
    });
    await expect(removeSandboxGuarded(d, sshTarget)).resolves.toBe(true);
    expect(disposed(ssh)).toBe(false);
  });

  it('a provider switch with no placement and only an ssh listing error removes no sbx box, even with "Remove anyway"', async () => {
    // The unconfirmed remote's listing error is not the sbx runner's failure (T801), so no sbx fallback box exists.
    const ssh = fakeSshProcess({ [DIR]: dirListing(sshName(7)) });
    const clearSession = vi.fn();
    const { d, lines, notify } = deps({
      inv: [], projectRoot: '/p', sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }),
      choose: vi.fn(async () => REMOVE_ANYWAY),
    });
    await expect(switchProviderOp({ ...d, clearSession }, sshTarget, 'codex')).resolves.toBe(true);
    expect(lines().filter((l) => / rm /.test(` ${l} `))).toEqual([]);
    expect(ssh.calls).toEqual([]);
    expect(notify.info).not.toHaveBeenCalledWith('Removed the sandbox of T-7.');
  });

  it('a provider switch on an ssh placement with an unconfirmed remote and "Remove anyway" is blocked and keeps the session', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 }, [DIR]: dirListing(sshName(7)) });
    const clearSession = vi.fn();
    const { d, notify } = deps({
      inv: [], projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt',
      sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }),
      choose: vi.fn(async () => REMOVE_ANYWAY),
    });
    await expect(switchProviderOp({ ...d, clearSession }, sshTarget, 'codex')).resolves.toBe(false);
    expect(clearSession).not.toHaveBeenCalled();
    expect(ssh.calls).toEqual([]);
    expect(notify.info).not.toHaveBeenCalledWith('Removed the sandbox of T-7.');
    expect([...notify.warn.mock.calls, ...notify.error.mock.calls].flat().join('\n')).toContain('not confirmed');
  });

  it('an untrusted remote is never reached, so its workspace is not even listed as an orphan', async () => {
    const ssh = fakeSshProcess({ [DIR]: dirListing(sshName(9)) });
    const { d } = deps({
      inv: [box(7)], projectRoot: '/p', sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }),
      choose: vi.fn(async () => REMOVE_ORPHANS),
    });
    await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
    expect(ssh.calls).toEqual([]);
    expect(d.choose).not.toHaveBeenCalled();
    expect(d.notify.info).toHaveBeenCalledWith('This project has no orphan sandboxes.');
  });
});

describe('scripted inventories: ssh boxes, strays and listing errors reach every branch', () => {
  afterEach(() => { scriptedInventory.next = undefined; });
  /** Each listing call takes the next inventory; the last one repeats. */
  const script = (...invs: SandboxInventory[]): void => {
    let i = 0;
    scriptedInventory.next = () => invs[Math.min(i++, invs.length - 1)]!;
  };
  const inv = (sandboxes: readonly ProjectSandbox[], errors: readonly string[] = []): SandboxInventory => ({ sandboxes, errors });
  const PREFIX = sshProjectPrefix('/p', FAKE_INSTALL_ID);
  const N7 = `${PREFIX}-7-claude`;
  const sshBox = (over: Partial<ProjectSandbox> = {}): ProjectSandbox =>
    ({ runner: 'ssh', name: N7, ticketId: 7, core: 'claude', state: 'stopped', remote: 'devbox', ...over });
  const t7 = { ticketId: 7, ticketLabel: 'T-7', core: 'claude', worktree: { path: '/wt', branch: 'feat/x' } };
  const KEEP = 'The sandbox and its evidence folder stay. Remove the sandbox again to retry.';
  /** An ssh fake: the probe answers `before` until a dispose ran, then `after`. */
  function sshFake(before = 0, after = 44, disposeCode = 0) {
    const answers: Record<string, FakeSshAnswer> = { 'karst-ssh-probe': { code: before }, 'karst-ssh-dispose': { code: disposeCode } };
    const ssh = fakeSshProcess(answers);
    const run = ssh.run;
    const wrapped = Object.assign(ssh, {
      run: async (...a: Parameters<typeof run>) => {
        const out = await run(...a);
        if ((a[0].at(-1) ?? '').includes('karst-ssh-dispose')) answers['karst-ssh-probe'] = { code: after };
        return out;
      },
    });
    const count = (marker: string): number => ssh.calls.filter((c) => (c.args.at(-1) ?? '').includes(marker)).length;
    return { ssh: wrapped, probes: () => count('karst-ssh-probe'), disposes: () => count('karst-ssh-dispose') };
  }
  const sshDeps = (ssh: ReturnType<typeof fakeSshProcess>, over: Partial<SandboxLifecycleDeps> = {}) => deps({
    projectRoot: '/p', placementOf: () => fakeSshPlacement(7), worktreeOf: () => '/wt', sshRunner: fakeSshRunnerDeps(ssh), ...over,
  });

  describe('removeVerified', () => {
    it('an error of an ssh remote does not fail the verification of an sbx removal', async () => {
      script(inv([box(7)], ['ssh devbox: down']), inv([], ['ssh devbox: down']));
      const { d, notify, acted } = deps();
      await expect(removeSandboxGuarded(d, target, { skipSync: true })).resolves.toBe(true);
      expect(acted()).toEqual([
        `sbx stop ${name(7)}`,
        `sbx rm --force ${name(7)}`,
        `git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.allow=never -c protocol.file.allow=always -C /wt remote remove sandbox-${name(7)}`,
      ]);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('a failed re-list of the same remote names the remote in the kept-sandbox error', async () => {
      script(inv([sshBox()]), inv([], ['ssh devbox: Connection closed']));
      const { ssh, disposes } = sshFake(44);
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7)).resolves.toBe(false);
      expect(disposes()).toBe(1);
      expect(notify.error).toHaveBeenCalledWith(`The sandbox of T-7 was not removed (inventory: removal not verified: the listing of ssh remote devbox failed). ${KEEP}`);
      expect(d.bridges.dispose).not.toHaveBeenCalled();
    });
  });

  describe('the recorded ssh placement box', () => {
    it.each([
      ['a non-stray box with the same remote and name (another ticket)', sshBox({ ticketId: 8 })],
      ['a stray sbx box with the same remote and name', sshBox({ runner: 'sbx', stray: true })],
      ['a stray ssh box on another remote', sshBox({ remote: 'other', stray: true })],
      ['a stray ssh box with another name', sshBox({ name: `${PREFIX}-7-codex`, stray: true })],
    ])('is still removed next to %s: only an exact stray is forgotten', async (_label, decoy) => {
      script(inv([decoy]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('is still removed next to a listed sbx box of the ticket that names the same remote and name', async () => {
      script(inv([sshBox({ runner: 'sbx', name: name(7) }), sshBox({ runner: 'sbx' })]), inv([]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it.each([
      ['on another remote', sshBox({ remote: 'other' })],
      ['with another name', sshBox({ name: `${PREFIX}-7-codex` })],
    ])('is probed on its own next to a listed ssh box of the ticket %s', async (_label, other) => {
      script(inv([other]), inv([]));
      const { ssh, probes } = sshFake();
      const sshRunner = fakeSshRunnerDeps(ssh, {
        remotes: () => ({ devbox: FAKE_REMOTE, other: FAKE_REMOTE }),
        globalStorageDir: fakeTrustDir({ devbox: remoteTrustKey('devbox', FAKE_REMOTE), other: remoteTrustKey('other', FAKE_REMOTE) }),
      });
      const { d } = sshDeps(ssh, { sshRunner });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      // The listed box and the placement box: one probe each.
      expect(probes()).toBe(2);
    });

    it('a placement with no <remote>/<name> is refused, never a crash, next to a stray and a listed ssh box', async () => {
      script(inv([sshBox({ ticketId: 99, stray: true }), sshBox()]), inv([]));
      const { ssh } = sshFake();
      const placement: TicketPlacement = { backend: 'ssh', core: 'claude', sandboxName: 'noslash', reason: null };
      const { d, notify } = sshDeps(ssh, { placementOf: () => placement });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(false);
      expect(notify.error).toHaveBeenCalledWith(`The sandbox of T-7 was not removed (ssh: ssh placement of ticket 7 names no <remote>/<name>). ${KEEP}`);
    });

    it('a placement with no sandbox name is refused, never a crash', async () => {
      script(inv([]));
      const { ssh } = sshFake();
      const placement: TicketPlacement = { backend: 'ssh', core: 'claude', sandboxName: null, reason: null };
      const { d, notify } = sshDeps(ssh, { placementOf: () => placement });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(false);
      expect(notify.error).toHaveBeenCalledWith(`The sandbox of T-7 was not removed (ssh: ssh placement of ticket 7 names no <remote>/<name>). ${KEEP}`);
    });

    it('keeps its remote, so its own runner removes it even with no worktree record', async () => {
      script(inv([]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = deps({ projectRoot: '/p', placementOf: () => fakeSshPlacement(7), sshRunner: fakeSshRunnerDeps(ssh) });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('takes the ticket core when the placement records none', async () => {
      script(inv([]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = sshDeps(ssh, { placementOf: () => ({ ...fakeSshPlacement(7), core: null }) });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('with no core at all is refused with "no core"', async () => {
      script(inv([]));
      const { ssh } = sshFake();
      const { d, notify } = sshDeps(ssh, { placementOf: () => ({ ...fakeSshPlacement(7), core: null }) });
      await expect(removeSandboxGuarded(d, { ...t7, core: null }, { skipSync: true })).resolves.toBe(false);
      expect(notify.error).toHaveBeenCalledWith(`The sandbox of T-7 was not removed (ssh: no core: ssh backend unsupported). ${KEEP}`);
    });

    it('an unlisted placement box whose probe is absent is not disposed', async () => {
      script(inv([]));
      const { ssh, disposes } = sshFake(44);
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7)).resolves.toBe(true);
      expect(disposes()).toBe(0);
    });
  });

  describe('the fallback box of a failed listing', () => {
    it('a forgotten ssh workspace with an ssh listing error gets no fallback box', async () => {
      script(inv([sshBox({ stray: true })], ['ssh other: down']));
      const { ssh } = sshFake();
      const { d, notify, acted } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(ssh.calls).toEqual([]);
      expect(acted()).toEqual([]);
      expect(notify.info).not.toHaveBeenCalled();
      expect(d.bridges.dispose).not.toHaveBeenCalled();
    });

    it('a listed docker box with a failed sbx listing gets no sbx fallback box', async () => {
      script(inv([box(7, 'opencode')], ['sbx ls failed: down']), inv([], ['sbx ls failed: down']));
      const { d, acted } = deps();
      await expect(removeSandboxGuarded(d, target, { skipSync: true })).resolves.toBe(true);
      expect(acted().filter((l) => l.startsWith('sbx '))).toEqual([]);
      expect(acted().filter((l) => l.startsWith('docker rm ')).length).toBeGreaterThan(0);
    });

    it('no box and a clean listing is a no-op', async () => {
      script(inv([]));
      const { d, acted, notify } = deps();
      await expect(removeSandboxGuarded(d, target, { skipSync: true })).resolves.toBe(true);
      expect(acted()).toEqual([]);
      expect(notify.info).not.toHaveBeenCalled();
    });
  });

  describe('a listed ssh box', () => {
    it('with no placement is removed by the runner of its own remote, never by sbx', async () => {
      script(inv([sshBox()]), inv([]));
      const { ssh, disposes } = sshFake();
      const { d, notify, acted } = sshDeps(ssh, { placementOf: () => null });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(acted()).toEqual([]);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('still listed after the dispose is a failed removal', async () => {
      script(inv([sshBox()]), inv([sshBox()]));
      const { ssh } = sshFake();
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(false);
      expect(notify.error).toHaveBeenCalledWith(`The sandbox of T-7 was not removed (inventory: still listed after removal). ${KEEP}`);
    });

    it.each([
      ['an sbx box with the same remote and name', sshBox({ runner: 'sbx' })],
      ['an ssh box on another remote', sshBox({ remote: 'other' })],
      ['an ssh box with another name', sshBox({ name: `${PREFIX}-7-codex` })],
    ])('is verified gone when the re-list shows only %s', async (_label, other) => {
      script(inv([sshBox()]), inv([other]));
      const { ssh } = sshFake();
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('with no remote is probed by the placement runner, not verified by the listing', async () => {
      const noRemote: ProjectSandbox = { runner: 'ssh', name: N7, ticketId: 7, core: 'claude', state: 'stopped' };
      script(inv([noRemote]), inv([noRemote]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = sshDeps(ssh);
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('with an invalid core is removed on its remote, never by docker or sbx', async () => {
      script(inv([sshBox({ invalidCore: true })]), inv([]));
      const { ssh, disposes } = sshFake();
      const { d, notify, acted } = sshDeps(ssh, { placementOf: () => null });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      expect(disposes()).toBe(1);
      expect(acted()).toEqual([]);
      expect(notify.info).toHaveBeenCalledWith('Removed the sandbox of T-7.');
    });

    it('with an invalid core that stays listed is reported with the step', async () => {
      script(inv([sshBox({ invalidCore: true })]), inv([sshBox({ invalidCore: true })]));
      const { ssh } = sshFake();
      const { d, notify } = sshDeps(ssh, { placementOf: () => null });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(false);
      expect(notify.error).toHaveBeenCalledWith('The sandbox of T-7 was not removed: inventory: still listed after removal');
    });
  });

  describe('an sbx box that names a remote', () => {
    it('is removed by sbx and verified by the sbx listing', async () => {
      script(inv([sshBox({ runner: 'sbx', name: name(7) })]), inv([]));
      const { ssh, disposes } = sshFake();
      const { d, acted } = sshDeps(ssh, { placementOf: () => null });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(true);
      const p7 = sbxName({ projectRoot: '/p', ticketId: 7, core: 'claude' });
      expect(acted()).toEqual([
        `sbx stop ${p7}`,
        `sbx rm --force ${p7}`,
        `git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.allow=never -c protocol.file.allow=always -C /wt remote remove sandbox-${p7}`,
      ]);
      expect(disposes()).toBe(0);
    });

    it('still listed by sbx after the rm is a failed removal', async () => {
      const sbxBox = sshBox({ runner: 'sbx', name: name(7) });
      script(inv([sbxBox]), inv([sbxBox]));
      const { ssh } = sshFake();
      const { d, notify } = sshDeps(ssh, { placementOf: () => null });
      await expect(removeSandboxGuarded(d, t7, { skipSync: true })).resolves.toBe(false);
      expect(notify.error).toHaveBeenCalledWith(`The sandbox of T-7 was not removed (inventory: still listed after removal). ${KEEP}`);
    });
  });

  describe('cleanupOrphansOp with an ssh orphan', () => {
    const N9 = `${PREFIX}-9-claude`;
    const orphan = sshBox({ ticketId: 9, name: N9 });
    const orphanDeps = (ssh: ReturnType<typeof fakeSshProcess>) =>
      deps({ projectRoot: '/p', sshRunner: fakeSshRunnerDeps(ssh), choose: vi.fn(async () => REMOVE_ORPHANS) });

    it('with no remote is refused by name, with no ssh call', async () => {
      const noRemote: ProjectSandbox = { runner: 'ssh', name: 'orph', ticketId: 9, core: 'claude', state: 'stopped' };
      script(inv([noRemote]));
      const { ssh } = sshFake();
      const { d, notify } = orphanDeps(ssh);
      await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
      expect(notify.warn).toHaveBeenCalledWith('The orphan sandbox orph was not removed: ssh: ssh: the listed box orph names no remote');
      expect(ssh.calls).toEqual([]);
    });

    it('still listed after the dispose is reported and not counted', async () => {
      script(inv([orphan]), inv([orphan]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = orphanDeps(ssh);
      await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(0);
      expect(disposes()).toBe(1);
      expect(notify.warn).toHaveBeenCalledWith(`The orphan sandbox ${N9} on devbox was not removed: inventory: still listed after removal`);
    });

    it.each([
      ['an sbx box with the same remote and name', { ...orphan, runner: 'sbx' as const }],
      ['an ssh box on another remote', { ...orphan, remote: 'other' }],
      ['an ssh box with another name', { ...orphan, name: `${PREFIX}-9-codex` }],
    ])('is verified gone when the re-list shows only %s', async (_label, other) => {
      script(inv([orphan]), inv([other]));
      const { ssh, disposes } = sshFake();
      const { d, notify } = orphanDeps(ssh);
      await expect(cleanupOrphansOp(d, new Set([7]))).resolves.toBe(1);
      expect(disposes()).toBe(1);
      expect(notify.info).toHaveBeenCalledWith('Removed 1 orphan sandbox.');
    });
  });

  describe('removeDoneMergedSandboxes', () => {
    const targetOf = (id: number, core: string) => ({ ticketId: id, ticketLabel: `T-${id}`, core, worktree: undefined });
    it.each([
      ['an invalid-core box', { ...box(7), invalidCore: true as const }],
      ['a stray box', sshBox({ stray: true })],
    ])('skips %s of a done+merged ticket', async (_label, skipped) => {
      script(inv([skipped]));
      const { d, acted } = deps();
      await expect(removeDoneMergedSandboxes(d, new Set([7]), targetOf)).resolves.toBe(0);
      expect(acted()).toEqual([]);
    });
  });

  describe('reconcileSandboxes', () => {
    const t: ReconcileTicket = { id: 7, sessionId: 's', sessionProvider: 'claude', placementBackend: 'ssh', placementRemote: 'devbox' };
    it('a stray of a live ticket is neither its sandbox nor an orphan; a stray of a dead ticket is no orphan', () => {
      const clear = vi.fn();
      const strays = [sshBox({ stray: true, state: 'running' }), sshBox({ ticketId: 99, stray: true })];
      expect(reconcileSandboxes(inv(strays), [t], () => true, clear)).toEqual({ running: [], stopped: [], missing: [7], orphans: [] });
      expect(clear).toHaveBeenCalledWith(7);
    });

    it('an ssh placement with no known remote keeps its session even with a clean listing', () => {
      const clear = vi.fn();
      expect(reconcileSandboxes(inv([]), [{ ...t, placementRemote: null }], () => true, clear)).toEqual({ running: [], stopped: [], missing: [], orphans: [] });
      expect(clear).not.toHaveBeenCalled();
    });
  });
});

describe('forgetRemoteWorkspaceOp (D830 part B)', () => {
  const forgetTarget = { ticketId: 7, ticketLabel: 'T-7', core: 'claude', worktree: { path: '/wt', branch: 'feat/x' } };
  interface ForgetOver {
    readonly answers?: Answers;
    readonly trustDir?: string;
    readonly remotes?: () => Readonly<Record<string, RemoteDef>> | undefined;
    readonly placementOf?: () => TicketPlacement | null;
    readonly roundRunning?: (ticketId: number) => boolean;
    readonly choice?: string;
    readonly now?: () => number;
    readonly probeMemory?: ReturnType<typeof newForgetProbeMemory>;
    readonly launchRunner?: SessionRunner;
    readonly owns?: boolean;
    /** The declared `devbox` (default `FAKE_REMOTE`), in both the forget seam and the ssh runner; the default trust dir confirms it. */
    readonly remote?: RemoteDef;
    /** Replaces the trust dir seam (it can say "unreadable"). */
    readonly trustDirFn?: () => string | undefined;
    /** One answer per modal, in order; wins over `choice`. */
    readonly choices?: readonly (string | undefined)[];
    readonly omit?: readonly ForgetOmit[];
    readonly clearPlacement?: (ticketId: number) => void;
  }
  type ForgetOmit = 'bridges' | 'stopBridgeForwarder' | 'closeTunnels' | 'dropPendingStop' | 'confirmRemote' | 'worktreeOf';
  function forgetHarness(over: ForgetOver = {}) {
    const remote = over.remote ?? FAKE_REMOTE;
    const trustDir = over.trustDir ?? fakeTrustDir({ devbox: remoteTrustKey('devbox', remote) });
    const ssh = fakeSshProcess({ '# karst-ssh-probe': { code: 0 }, '# karst-forget-count': { stdout: '2\n' }, ...over.answers });
    const notify = { info: vi.fn(), warn: vi.fn(), error: vi.fn(async () => {}) };
    let modal = 0;
    const choose = vi.fn(async (): Promise<string | undefined> => (over.choices === undefined ? over.choice : over.choices[modal++]));
    const keep = (k: ForgetOmit): boolean => !(over.omit ?? []).includes(k);
    const bridges = { dispose: vi.fn(async () => {}) };
    const clearPlacement = vi.fn(over.clearPlacement ?? (() => {}));
    const clearSession = vi.fn();
    const stopBridgeForwarder = vi.fn(async () => {});
    const closeTunnels = vi.fn(async () => {});
    const dropPendingStop = vi.fn(async () => {});
    const confirmRemote = vi.fn(async () => {});
    const probeMemory = over.probeMemory ?? newForgetProbeMemory();
    const d = {
      notify, projectRoot: '/p', choose, owns: () => over.owns ?? true, openSyncDiff: async () => {},
      ...(keep('bridges') ? { bridges } : {}),
      placementOf: over.placementOf ?? ((): TicketPlacement => fakeSshPlacement(7)),
      sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: trustDir, remotes: () => ({ devbox: remote }) }),
      ...(keep('worktreeOf') ? { worktreeOf: () => '/wt' } : {}),
      ...(over.launchRunner === undefined ? {} : { launchRunner: over.launchRunner }),
      forget: {
        remotes: over.remotes ?? (() => ({ devbox: remote })), trustDir: over.trustDirFn ?? (() => trustDir),
        ...(over.roundRunning === undefined ? {} : { roundRunning: over.roundRunning }),
        clearPlacement, clearSession,
        ...(keep('stopBridgeForwarder') ? { stopBridgeForwarder } : {}),
        ...(keep('closeTunnels') ? { closeTunnels } : {}),
        ...(keep('dropPendingStop') ? { dropPendingStop } : {}),
        ...(keep('confirmRemote') ? { confirmRemote } : {}),
        effectiveBackend: () => 'host', probeMemory, now: over.now ?? (() => 1000),
      },
    };
    return { d, ssh, notify, choose, bridges, clearPlacement, clearSession, stopBridgeForwarder, closeTunnels, dropPendingStop, confirmRemote, trustDir };
  }

  it('refuses a non-ssh placement', async () => {
    const { d, choose, notify } = forgetHarness({ placementOf: () => ({ backend: 'host', core: 'claude', sandboxName: null, reason: null }) });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).not.toHaveBeenCalled();
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('no remote workspace'));
  });

  it('refuses while a driver round runs', async () => {
    const { d, choose, notify } = forgetHarness({ roundRunning: () => true });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).not.toHaveBeenCalled();
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('a round is running'));
  });

  it('a removed remote is allowed with NO ssh call; confirm clears the placement and writes one stray', async () => {
    const { d, ssh, choose, clearPlacement, clearSession, stopBridgeForwarder, closeTunnels, dropPendingStop, bridges, notify, trustDir } = forgetHarness({ remotes: () => ({}), choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    expect(ssh.calls).toEqual([]);
    expect(choose).toHaveBeenCalledWith(expect.stringContaining("remote 'devbox' (no longer in karst.yml)"), [FORGET_REMOTE, CANCEL]);
    expect(clearPlacement).toHaveBeenCalledWith(7);
    expect(clearSession).toHaveBeenCalledWith(7);
    expect(bridges.dispose).toHaveBeenCalledWith(7);
    expect(stopBridgeForwarder).toHaveBeenCalledWith(7);
    expect(closeTunnels).toHaveBeenCalledWith('devbox', fakeSshPlacement(7).sandboxName!.split('/')[1], 7);
    expect(dropPendingStop).toHaveBeenCalledWith(7, fakeSshPlacement(7).sandboxName!.split('/')[1]);
    expect(readSshStrays(trustDir)).toEqual([{
      remote: 'devbox', path: fakeSshPlacement(7).sandboxName!.split('/')[1], ticketId: 7, forgottenAt: '1970-01-01T00:00:01.000Z',
    }]);
    expect(notify.info).toHaveBeenCalledWith(expect.stringContaining('Forgot the remote workspace of T-7'));
    expect(notify.info).toHaveBeenCalledWith(expect.stringContaining('runs on host on the next launch'));
  });

  it('an unconfirmed remote offers the D553 confirm and NO Sync first, with zero ssh calls', async () => {
    const trustDir = fakeTrustDir({ devbox: 'changed' });
    const { d, ssh, choose, confirmRemote } = forgetHarness({ trustDir, choice: confirmRemoteChoice('devbox') });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(ssh.calls).toEqual([]);
    expect(choose).toHaveBeenCalledWith(expect.any(String), [confirmRemoteChoice('devbox'), FORGET_REMOTE, CANCEL]);
    expect(confirmRemote).toHaveBeenCalledWith('devbox', FAKE_REMOTE);
  });

  /** Two unreachable probes 30 s apart: the remote qualifies as not usable. */
  async function qualify(probeMemory: ReturnType<typeof newForgetProbeMemory>, remote: RemoteDef = FAKE_REMOTE): Promise<void> {
    const answers: Answers = { '# karst-ssh-probe': { code: 255, transport: true } };
    await forgetRemoteWorkspaceOp(forgetHarness({ answers, probeMemory, remote, now: () => 1_000 }).d, forgetTarget);
    await forgetRemoteWorkspaceOp(forgetHarness({ answers, probeMemory, remote, now: () => 1_000 + FORGET_UNREACHABLE_MS, choice: undefined }).d, forgetTarget);
  }

  it('refuses a declared, confirmed remote that answers (the runner is usable), with no count call', async () => {
    const { d, ssh, choose, notify, clearPlacement } = forgetHarness({ choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).not.toHaveBeenCalled();
    expect(clearPlacement).not.toHaveBeenCalled();
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('answers'));
    expect(JSON.stringify(ssh.calls)).not.toContain('karst-forget-count');
    expect(JSON.stringify(ssh.calls)).toContain('karst-ssh-probe');
  });

  it('one commit not on the host reads in the singular', async () => {
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory);
    const { d, choose } = forgetHarness({ probeMemory, now: () => 2_000 + FORGET_UNREACHABLE_MS, choice: undefined, answers: { '# karst-forget-count': { stdout: '1\n' } } });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).toHaveBeenCalledWith(expect.stringContaining('\n1 commit not on the host.'), [SYNC_FIRST, FORGET_REMOTE, CANCEL]);
  });

  it('a qualified remote that answers again offers Sync first and the commit count', async () => {
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory);
    const { d, choose } = forgetHarness({ probeMemory, now: () => 2_000 + FORGET_UNREACHABLE_MS, choice: undefined });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).toHaveBeenCalledWith(expect.stringContaining('2 commits not on the host'), [SYNC_FIRST, FORGET_REMOTE, CANCEL]);
  });

  it('one unreachable probe is not enough; two 30 s apart allow the forget', async () => {
    const probeMemory = newForgetProbeMemory();
    const answers: Answers = { '# karst-ssh-probe': { code: 255, transport: true } };
    const first = forgetHarness({ answers, probeMemory, now: () => 1_000, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(first.d, forgetTarget)).resolves.toBe(false);
    expect(first.choose).not.toHaveBeenCalled();
    expect(first.notify.warn).toHaveBeenCalledWith(expect.stringContaining('30 s'));

    const second = forgetHarness({ answers, probeMemory, now: () => 1_000 + FORGET_UNREACHABLE_MS, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(second.d, forgetTarget)).resolves.toBe(true);
    expect(second.choose).toHaveBeenCalledWith(expect.stringContaining('unknown not on the host'), [FORGET_REMOTE, CANCEL]);
  });

  it('a failed Sync first cancels the forget', async () => {
    const launchRunner = {
      kind: 'sbx', enforcesSandbox: true, autonomous: true,
      probeSandbox: async () => ({ state: 'present' as const }),
      sync: async () => ({ ok: false as const, reason: 'not a fast-forward of the host branch' }),
    } as unknown as SessionRunner;
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory);
    const { d, choose, notify, clearPlacement } = forgetHarness({ probeMemory, choice: SYNC_FIRST, launchRunner });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).toHaveBeenCalledTimes(1);
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('the sync failed'));
    expect(clearPlacement).not.toHaveBeenCalled();
  });

  it('a dismissed modal changes nothing', async () => {
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory);
    const { d, choose, clearPlacement, trustDir } = forgetHarness({ probeMemory, choice: undefined });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).toHaveBeenCalled();
    expect(clearPlacement).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toEqual([]);
  });

  it('refuses to forget when the remote answers but has no workspace to forget', async () => {
    const { d, choose, notify } = forgetHarness({ answers: { '# karst-ssh-probe': { code: 44 } } });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).not.toHaveBeenCalled();
    expect(notify.warn).toHaveBeenCalledWith(expect.stringContaining('no remote workspace'));
  });

  const BOX = fakeSshPlacement(7).sandboxName!.split('/')[1]!;
  const LOST = 'The remote work is lost; karst records the folder as a stray and deletes nothing until the remote answers.';
  const ANSWERS_WARN = 'The remote workspace of T-7 stays: ssh remote devbox answers, so the workspace is usable. Karst offers "Forget remote workspace" only for a remote that is removed, not confirmed, or unreachable in two probes at least 30 s apart.';
  const UNREACHABLE: Answers = { '# karst-ssh-probe': { code: 255, transport: true } };
  const detailOf = (where: string, path: string, count: string): string =>
    [`Forget the remote workspace of T-7 on ${where}?`, path, `${count} not on the host.`, LOST].join('\n');

  it('names the D553 confirm action of a remote exactly', () => {
    expect(confirmRemoteChoice('devbox')).toBe("Confirm remote 'devbox'");
  });

  it('refuses a ticket that another window owns, before any other check', async () => {
    const { d, ssh, choose, notify } = forgetHarness({ owns: false, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(notify.warn).toHaveBeenCalledWith('The remote workspace of T-7 stays. Another window owns the ticket.');
    expect(choose).not.toHaveBeenCalled();
    expect(ssh.calls).toEqual([]);
  });

  it('refuses a ticket with no placement, with the exact notice', async () => {
    const { d, choose, notify } = forgetHarness({ placementOf: () => null, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(notify.warn).toHaveBeenCalledWith('T-7 has no remote workspace to forget.');
    expect(choose).not.toHaveBeenCalled();
  });

  it('refuses an ssh placement that names no remote', async () => {
    const { d, choose, notify, clearPlacement } = forgetHarness({ placementOf: () => ({ backend: 'ssh', core: 'claude', sandboxName: null, reason: null }), choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(notify.warn).toHaveBeenCalledWith('The remote workspace of T-7 stays: the placement names no remote.');
    expect(choose).not.toHaveBeenCalled();
    expect(clearPlacement).not.toHaveBeenCalled();
  });

  it('a manifest with no remotes at all is a removed remote, with no ssh call', async () => {
    const { d, ssh, choose } = forgetHarness({ remotes: () => undefined, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    expect(ssh.calls).toEqual([]);
    expect(choose).toHaveBeenCalledWith(detailOf("remote 'devbox' (no longer in karst.yml)", BOX, 'unknown'), [FORGET_REMOTE, CANCEL]);
  });

  it('an unreadable trust dir is an unconfirmed remote: no ssh call, and the forget writes no stray', async () => {
    const { d, ssh, choose, clearPlacement, notify } = forgetHarness({ trustDirFn: () => undefined, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    expect(ssh.calls).toEqual([]);
    expect(choose).toHaveBeenCalledWith(expect.any(String), [confirmRemoteChoice('devbox'), FORGET_REMOTE, CANCEL]);
    expect(clearPlacement).toHaveBeenCalledWith(7);
    expect(notify.info).toHaveBeenCalledWith('Forgot the remote workspace of T-7. It now runs on host on the next launch.');
  });

  it('a confirmed remote that answers is refused with the exact notice, also with no recorded worktree', async () => {
    const { d, choose, notify } = forgetHarness({ omit: ['worktreeOf'], choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(notify.warn).toHaveBeenCalledWith(ANSWERS_WARN);
    expect(choose).not.toHaveBeenCalled();
  });

  it('a fast retry never moves the anchor: probes at 1 s, 20 s and 31.5 s qualify at the third', async () => {
    const probeMemory = newForgetProbeMemory();
    for (const at of [1_000, 20_000]) {
      await expect(forgetRemoteWorkspaceOp(forgetHarness({ answers: UNREACHABLE, probeMemory, now: () => at, choice: FORGET_REMOTE }).d, forgetTarget)).resolves.toBe(false);
    }
    expect(probeMemory.unreachableAt.get(7)).toBe(1_000);
    const third = forgetHarness({ answers: UNREACHABLE, probeMemory, now: () => 31_500, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(third.d, forgetTarget)).resolves.toBe(true);
    expect(probeMemory.qualified.has(7)).toBe(false);
  });

  it('an answering probe clears an earlier unreachable probe, so the 30 s window starts again', async () => {
    const probeMemory = newForgetProbeMemory();
    await forgetRemoteWorkspaceOp(forgetHarness({ answers: UNREACHABLE, probeMemory, now: () => 1_000 }).d, forgetTarget);
    expect(probeMemory.unreachableAt.get(7)).toBe(1_000);
    await expect(forgetRemoteWorkspaceOp(forgetHarness({ probeMemory, choice: FORGET_REMOTE }).d, forgetTarget)).resolves.toBe(false);
    expect(probeMemory.unreachableAt.has(7)).toBe(false);
    const later = forgetHarness({ answers: UNREACHABLE, probeMemory, now: () => 1_000 + FORGET_UNREACHABLE_MS, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(later.d, forgetTarget)).resolves.toBe(false);
    expect(later.notify.warn).toHaveBeenCalledWith('ssh remote devbox did not answer. Karst offers "Forget remote workspace" after a failed probe at least 30 s after the first one, so a short drop is not mistaken for a dead remote.');
    expect(probeMemory.qualified.has(7)).toBe(false);
  });

  it.each([
    ['exactly 30 s apart qualifies', 1_000, 1_000 + FORGET_UNREACHABLE_MS, true],
    ['1 ms less than 30 s does not', 1_000, 1_000 + FORGET_UNREACHABLE_MS - 1, false],
    ['1 ms apart does not', 1_000, 1_001, false],
    ['two late probes close together do not (the gap, not the sum)', 20_000, 20_001, false],
  ])('two unreachable probes %s', async (_label, first, second, qualifies) => {
    const probeMemory = newForgetProbeMemory();
    const one = forgetHarness({ answers: UNREACHABLE, probeMemory, now: () => first, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(one.d, forgetTarget)).resolves.toBe(false);
    expect(one.choose).not.toHaveBeenCalled();
    expect(probeMemory.qualified.has(7)).toBe(false);
    const two = forgetHarness({ answers: UNREACHABLE, probeMemory, now: () => second, choice: CANCEL });
    await expect(forgetRemoteWorkspaceOp(two.d, forgetTarget)).resolves.toBe(false);
    expect(probeMemory.qualified.has(7)).toBe(qualifies);
    expect(two.choose).toHaveBeenCalledTimes(qualifies ? 1 : 0);
  });

  it('an unconfirmed remote shows the exact modal (trimmed dir, set port) and records its stray with the user and host', async () => {
    const remote: RemoteDef = { ...FAKE_REMOTE, remoteDir: '/srv//karst//', port: 2222 };
    const { d, ssh, choose, trustDir } = forgetHarness({ remote, trustDir: fakeTrustDir({}), choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    expect(ssh.calls).toEqual([]);
    expect(choose).toHaveBeenCalledWith(
      detailOf("remote 'devbox' (karst@vm.example.com:2222)", `/srv//karst/${BOX}`, 'unknown'),
      [confirmRemoteChoice('devbox'), FORGET_REMOTE, CANCEL],
    );
    expect(readSshStrays(trustDir)).toEqual([{
      remote: 'devbox', userHost: 'karst@vm.example.com:2222', path: `/srv//karst/${BOX}`, ticketId: 7, forgottenAt: '1970-01-01T00:00:01.000Z',
    }]);
  });

  it('a reached remote counts its commits with one exact ssh call (control dir, trimmed repo path, bounded output)', async () => {
    const remote: RemoteDef = { ...FAKE_REMOTE, remoteDir: '/srv//karst//' };
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory, remote);
    const { d, ssh, choose } = forgetHarness({ remote, probeMemory, choice: CANCEL });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(choose).toHaveBeenCalledWith(
      detailOf("remote 'devbox' (karst@vm.example.com:22)", `/srv//karst/${BOX}`, '2 commits'),
      [SYNC_FIRST, FORGET_REMOTE, CANCEL],
    );
    const counts = ssh.calls.filter((c) => (c.args.at(-1) ?? '').includes('# karst-forget-count'));
    expect(counts).toHaveLength(1);
    const script = `# karst-forget-count\ngit -C ${sshQuote(`/srv//karst/${BOX}/repo`)} rev-list --count HEAD --not '--glob=refs/karst/base/*' 2>/dev/null`;
    expect(counts[0]!.args).toEqual(sshArgv(remote, '/tmp/karst-ssh-test/', script));
    expect(counts[0]!.opts).toEqual({ maxStdoutBytes: 1024, signal: expect.any(AbortSignal) });
  });

  it.each([
    ['a transport failure', { code: 0, transport: true as const, stdout: '3' }, 'unknown'],
    ['a non-zero exit', { code: 1, stdout: '3' }, 'unknown'],
    ['a fraction', { stdout: '1.5' }, 'unknown'],
    ['a negative number', { stdout: '-1' }, 'unknown'],
    ['no number', { stdout: 'abc' }, 'unknown'],
    ['zero', { stdout: '0\n' }, '0 commits'],
    ['a padded count', { stdout: ' 3 \n' }, '3 commits'],
  ])('the commit count of %s', async (_label, answer, count) => {
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory);
    const { d, choose } = forgetHarness({ probeMemory, answers: { '# karst-forget-count': answer }, choice: CANCEL });
    await forgetRemoteWorkspaceOp(d, forgetTarget);
    expect(choose).toHaveBeenCalledWith(detailOf("remote 'devbox' (karst@vm.example.com:22)", `/srv/karst/${BOX}`, count), [SYNC_FIRST, FORGET_REMOTE, CANCEL]);
  });

  it('a successful Sync first asks again with only Forget and Cancel, then forgets', async () => {
    const launchRunner = {
      kind: 'sbx', enforcesSandbox: true, autonomous: true,
      probeSandbox: async () => ({ state: 'present' as const }),
      sync: async () => ({ ok: true as const }),
    } as unknown as SessionRunner;
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory);
    const { d, choose, clearPlacement } = forgetHarness({ probeMemory, launchRunner, choices: [SYNC_FIRST, FORGET_REMOTE] });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    const detail = detailOf("remote 'devbox' (karst@vm.example.com:22)", `/srv/karst/${BOX}`, '2 commits');
    expect(choose).toHaveBeenCalledTimes(2);
    expect(choose).toHaveBeenNthCalledWith(2, detail, [FORGET_REMOTE, CANCEL]);
    expect(clearPlacement).toHaveBeenCalledWith(7);
  });

  it('a dismissed modal of a removed remote never runs the confirm', async () => {
    const { d, confirmRemote, clearPlacement } = forgetHarness({ remotes: () => ({}), choice: undefined });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(confirmRemote).not.toHaveBeenCalled();
    expect(clearPlacement).not.toHaveBeenCalled();
  });

  it('the confirm of an unconfirmed remote with no confirm seam does nothing and does not throw', async () => {
    const { d, clearPlacement } = forgetHarness({ trustDir: fakeTrustDir({}), omit: ['confirmRemote'], choice: confirmRemoteChoice('devbox') });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(clearPlacement).not.toHaveBeenCalled();
  });

  it('Cancel forgets nothing', async () => {
    const { d, clearPlacement, clearSession, trustDir } = forgetHarness({ remotes: () => ({}), choice: CANCEL });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(clearPlacement).not.toHaveBeenCalled();
    expect(clearSession).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toEqual([]);
  });

  it('forgets with none of the optional window seams', async () => {
    const { d, clearPlacement } = forgetHarness({ remotes: () => ({}), omit: ['bridges', 'stopBridgeForwarder', 'closeTunnels', 'dropPendingStop'], choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    expect(clearPlacement).toHaveBeenCalledWith(7);
  });

  it('a failed clear reports the exact error and writes no stray', async () => {
    const { d, notify, clearSession, trustDir } = forgetHarness({ remotes: () => ({}), choice: FORGET_REMOTE, clearPlacement: () => { throw new Error('boom'); } });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(false);
    expect(notify.error).toHaveBeenCalledWith('The remote workspace of T-7 was not forgotten: boom');
    expect(clearSession).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toEqual([]);
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('a forget clears the probe history of the ticket', async () => {
    const probeMemory = newForgetProbeMemory();
    await qualify(probeMemory, FAKE_REMOTE);
    const answers = UNREACHABLE;
    const { d } = forgetHarness({ answers, probeMemory, now: () => 1_000 + 2 * FORGET_UNREACHABLE_MS, choice: FORGET_REMOTE });
    await expect(forgetRemoteWorkspaceOp(d, forgetTarget)).resolves.toBe(true);
    expect(probeMemory.unreachableAt.has(7)).toBe(false);
    expect(probeMemory.qualified.has(7)).toBe(false);
  });
});
