import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openStore, type Store } from '../../store/db.js';
import { archiveTicket, createTicket, getTicket, setSessionId } from '../../store/tickets.js';
import { upsertProject } from '../../store/projects.js';
import { fakeSbxProcess } from '../../agent/sbx/fakeSbxProcess.js';
import { sbxName } from '../../agent/sbx/sbxName.js';
import { OPEN_SYNC_DIFF, REMOVE_ANYWAY, REMOVE_ORPHANS } from './sandboxLifecycleOps.js';
import { makeSandboxWiring, type SandboxWiringInput } from './sandboxWiring.js';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setStage } from '../../store/stages.js';
import { stageBlock } from '../../store/stageBlocks.js';
import { getPlacement, recordPlacement, GRAPH_RUN_PLACEMENT } from '../../store/placement.js';
import { createGraphRun } from '../../store/graph/graphRuns.js';
import type { SessionRunner } from '../../agent/sessionRunner.js';
import { fakeSshProcess, type FakeSshProcess } from '../../agent/ssh/fakeSshProcess.js';
import { fakeSshPlacement, fakeSshRunnerDeps, fakeTrustDir, FAKE_INSTALL_ID, FAKE_REMOTE } from './fakeSshRunnerDeps.js';
import { SSH_STRAYS_FILE, readSshStrays } from '../../agent/ssh/sshStrays.js';
import { sshProjectPrefix } from '../../agent/ssh/sshNames.js';
import { sshControlPath } from '../../agent/ssh/sshProcess.js';
import { REMOVE_FOREIGN } from './sandboxForeignOps.js';
import { forgetRemoteWorkspaceOp, FORGET_UNREACHABLE_MS } from './sandboxLifecycleOps.js';
import { returningStraysOp } from './sshStrayReturnOps.js';
import { confirmRemoteTrust } from './sshTrustOps.js';
import { dropPendingStop } from '../../agent/ssh/sshPending.js';
import { stopSshBridgeForwarder } from '../../agent/ssh/sshBridge.js';
import { NODE_SSH_PROCESS } from '../../agent/ssh/sshProcess.js';
import { NODE_SBX_PROCESS } from '../../agent/sbx/sbxProcess.js';

// D830 seams: call-through spies, so a test can read the deps the wiring hands over.
vi.mock('./sandboxLifecycleOps.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./sandboxLifecycleOps.js')>();
  return { ...orig, forgetRemoteWorkspaceOp: vi.fn(orig.forgetRemoteWorkspaceOp) };
});
vi.mock('./sshStrayReturnOps.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./sshStrayReturnOps.js')>();
  return { ...orig, returningStraysOp: vi.fn(orig.returningStraysOp) };
});
vi.mock('./sshTrustOps.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('./sshTrustOps.js')>();
  return { ...orig, confirmRemoteTrust: vi.fn(orig.confirmRemoteTrust) };
});
vi.mock('../../agent/ssh/sshPending.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../agent/ssh/sshPending.js')>();
  return { ...orig, dropPendingStop: vi.fn(orig.dropPendingStop) };
});
vi.mock('../../agent/ssh/sshBridge.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../agent/ssh/sshBridge.js')>();
  return { ...orig, stopSshBridgeForwarder: vi.fn(orig.stopSshBridgeForwarder) };
});

let store: Store;
let id: number;
beforeEach(() => {
  store = openStore(':memory:');
  id = createTicket(store, { key: 'K-1', title: 't' }).id;
  setSessionId(store, id, 's1', 'claude');
});

function wiring(over: Partial<SandboxWiringInput> = {}) {
  const notify = { info: vi.fn(), warn: vi.fn(), error: vi.fn(async () => {}) };
  const choose = vi.fn(async () => undefined);
  const w = makeSandboxWiring({
    store, notify, choose, projectRoot: () => '/p/karst.yml', backendOn: () => false, projectId: () => undefined,
    owned: new Set([id]), bridges: () => undefined, sessionOpen: () => false, openSyncDiff: vi.fn(async () => {}), showDiff: vi.fn(async () => {}), info: vi.fn(), logError: vi.fn(),
    // Unit tests never touch the host sbx or Docker daemon: inventory paths fall back
    // to NODE_SBX_PROCESS / NODE_DOCKER_PROCESS otherwise, and this suite runs where none exists.
    proc: fakeSbxProcess(),
    dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
    ...over,
  });
  return { w, notify, choose };
}

describe('makeSandboxWiring with no sandbox backend', () => {
  it('every lifecycle hook is a no-op that never blocks', async () => {
    const { w, notify, choose } = wiring();
    await expect(w.beforeArchive(id)).resolves.toBe(true);
    await expect(w.onProviderSwitch(id, 'opencode')).resolves.toBe(true);
    w.onDone(id);
    await w.reconcile();
    expect(getTicket(store, id).sessionId).toBe('s1');
    expect(choose).not.toHaveBeenCalled();
    expect(notify.warn).not.toHaveBeenCalled();
  });
  it('orphan cleanup says no backend', async () => {
    const { w, notify } = wiring({ backendOn: () => true });
    await w.cleanupOrphans();
    expect(notify.info).toHaveBeenCalledWith('This project has no sandbox backend. Set one in the Settings page.');
  });
  it('a missing project root disables the hooks even with a backend', async () => {
    const { w } = wiring({ backendOn: () => true, projectRoot: () => undefined, projectId: () => 1 });
    await expect(w.beforeArchive(id)).resolves.toBe(true);
    await w.reconcile();
    expect(getTicket(store, id).sessionId).toBe('s1');
  });
});

describe('makeSandboxWiring manual commands', () => {
  it('sync/dispose name the ticket and report a missing worktree', async () => {
    const { w, notify } = wiring();
    await w.sync(id);
    await w.dispose(id);
    expect(notify.error.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      'The sandbox of T1 · K-1 "t" did not sync. The ticket has no worktree branch.',
      'The sandbox of T1 · K-1 "t" was not removed. The hook endpoint is still starting. Try again.',
    ]);
  });
});

describe('makeSandboxWiring with a backend (host core → no sandbox work)', () => {
  it('provider switch drops the session id; archive of a host-core ticket passes', async () => {
    setSessionId(store, id, 's1', null);
    const { w } = wiring({ backendOn: () => true });
    await expect(w.beforeArchive(id)).resolves.toBe(true);
    await expect(w.onProviderSwitch(id, 'opencode2')).resolves.toBe(true);
    expect(getTicket(store, id).sessionId).toBeNull();
  });
});

describe('makeSandboxWiring with a backend and fake processes', () => {
  const ROOT = '/p/karst.yml';
  function live() {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'A-1', title: 'a', projectId }).id;
    const b = createTicket(store, { key: 'A-2', title: 'b', projectId }).id;
    const gone = createTicket(store, { key: 'A-3', title: 'c', projectId }).id;
    archiveTicket(store, gone);
    for (const t of [a, b]) setSessionId(store, t, `s${t}`, 'claude');
    const ls = `SANDBOX AGENT STATUS\n${sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' })} claude running\n${sbxName({ projectRoot: ROOT, ticketId: gone, core: 'claude' })} claude stopped\n`;
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: ls } });
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    return { projectId, a, b, gone, proc, dockerProc };
  }

  it('removeDoneMerged removes the sandbox of a done+merged ticket and leaves an unmerged done one', async () => {
    const { projectId, a, b, proc, dockerProc } = live();
    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id IN (?, ?)").run(a, b);
    store.db.prepare('INSERT INTO prs (ticket_id, repo, number, merged_at) VALUES (?, ?, ?, ?)').run(a, 'r', 1, '2026-01-01');
    store.db.prepare('INSERT INTO prs (ticket_id, repo, number) VALUES (?, ?, ?)').run(b, 'r', 2);
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc });
    await w.removeDoneMerged();
    const rms = proc.calls.filter((c) => c.args[0] === 'rm').map((c) => c.args.join(' '));
    expect(rms).toEqual([expect.stringContaining(sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' }))]);
  });

  it('shell: with no terminal binding it says so and opens nothing', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const { w, notify } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc });
    await w.shell(a);
    expect(notify.error).toHaveBeenCalledWith('The sandbox shell did not open. No terminal is available.');
  });

  it('shell: a running sandbox opens a terminal named after the ticket key', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const openTerminal = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc, openTerminal });
    await w.shell(a);
    expect(openTerminal).toHaveBeenCalledTimes(1);
    expect(openTerminal.mock.calls[0]![0]).toMatchObject({ name: 'Karst sandbox · A-1', cmd: expect.any(String) });
  });

  it('shellAvailability: "checking" first, then the probe answer, and onShellChange re-pushes once', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const onShellChange = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc, onShellChange });
    expect(w.shellAvailability(a)).toEqual({ available: false, why: 'Checking sandbox' });
    await vi.waitFor(() => expect(onShellChange).toHaveBeenCalledWith(a));
    expect(w.shellAvailability(a).available).toBe(true);
    expect(onShellChange).toHaveBeenCalledTimes(1);
  });

  it('stop and remove mark the cached shell availability stale, so the next read probes again', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const onShellChange = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc, onShellChange });
    w.shellAvailability(a);
    await vi.waitFor(() => expect(onShellChange).toHaveBeenCalledTimes(1));
    const lsCalls = () => proc.calls.filter((c) => c.args[0] === 'ls').length;
    const before = lsCalls();
    w.shellAvailability(a);
    expect(lsCalls()).toBe(before);
    await w.stop(a);
    w.shellAvailability(a);
    await vi.waitFor(() => expect(lsCalls()).toBeGreaterThan(before));
    const afterStop = lsCalls();
    await w.remove(a);
    w.shellAvailability(a);
    await vi.waitFor(() => expect(lsCalls()).toBeGreaterThan(afterStop));
  });

  it('palette command target (F5): an argument passes through untouched', async () => {
    const { w } = wiring();
    await expect(w.commandTarget(42, 'sync')).resolves.toBe(42);
  });

  it('palette command target: no argument → a picker of this project\'s sandboxed live tickets', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const pickTicket = vi.fn(async (picks: readonly { ticketId: number }[]) => picks[0]!.ticketId);
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc, pickTicket });
    await expect(w.commandTarget(undefined, 'sync')).resolves.toBe(a);
    expect(pickTicket).toHaveBeenCalledTimes(1);
    expect(pickTicket.mock.calls[0]![0]).toEqual([{ label: 'A-1', description: expect.stringContaining('sbx claude (running)'), ticketId: a }]);
  });

  it('palette command target: nothing sandboxed → an info message, never silent', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const pickTicket = vi.fn();
    const { w, notify } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc: fakeSbxProcess(), dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), pickTicket });
    await expect(w.commandTarget(undefined, 'sync')).resolves.toBeUndefined();
    expect(pickTicket).not.toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalledWith('No ticket in this project has a sandbox to sync.');
  });

  it('palette command target: one pick per ticket (two sandboxes of one ticket list once) and invalid-core objects are skipped', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'A-1', title: 'a', projectId }).id;
    const claude = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const codex = sbxName({ projectRoot: ROOT, ticketId: a, core: 'codex' });
    const bad = claude.replace(/claude$/, 'null');
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${claude} claude running\n${codex} codex stopped\n${bad} null running\n` } });
    const pickTicket = vi.fn(async (_picks: readonly { ticketId: number }[], _placeHolder: string): Promise<number | undefined> => undefined);
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), pickTicket });
    await expect(w.commandTarget(undefined, 'remove')).resolves.toBeUndefined();
    expect(pickTicket).toHaveBeenCalledWith([expect.objectContaining({ ticketId: a })], 'Ticket whose sandbox to remove');
    expect(pickTicket.mock.calls[0]![0]).toHaveLength(1);
  });

  it('palette command target: a ticket whose only sandbox has an invalid core is not offered', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'A-1', title: 'a', projectId }).id;
    const bad = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' }).replace(/claude$/, 'null');
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${bad} null running\n` } });
    const pickTicket = vi.fn(async () => a);
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), pickTicket });
    await expect(w.commandTarget(undefined, 'remove')).resolves.toBeUndefined();
    expect(pickTicket).not.toHaveBeenCalled();
  });

  it('a lookup that fails logs and falls back to the session provider instead of throwing', async () => {
    setSessionId(store, id, 's1', 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(id);
    const logError = vi.fn();
    const failing = { run: () => { throw new Error('spawn exploded'); } } as never;
    const { w } = wiring({ projectRoot: () => ROOT, proc: failing, dockerProc: Object.assign(failing, { pipe: vi.fn() }), logError });
    await w.diff(id);
    expect(logError).toHaveBeenCalledWith(`karst: sandbox lookup failed for ticket ${id}`, expect.any(Error));
  });

  it('two sandboxes for one ticket: the lookup logs which one it chose', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'A-1', title: 'a', projectId }).id;
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(a);
    const claude = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const codex = sbxName({ projectRoot: ROOT, ticketId: a, core: 'codex' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${claude} claude running\n${codex} codex running\n` } });
    const info = vi.fn();
    const { w } = wiring({ projectRoot: () => ROOT, proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), info });
    await w.diff(a);
    expect(info).toHaveBeenCalledWith(expect.stringContaining(`karst: ticket ${a} has 2 sandboxes`));
  });

  it('palette command target: no project root → says no backend is configured', async () => {
    const { w, notify } = wiring({ projectRoot: () => undefined });
    await expect(w.commandTarget(undefined, 'remove')).resolves.toBeUndefined();
    expect(notify.info).toHaveBeenCalledWith('This project has no sandbox backend. Set one in the Settings page.');
  });

  it('reconcile drops only the missing owned sandbox session; logs the orphan', async () => {
    const { projectId, a, b, gone, proc, dockerProc } = live();
    const info = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a, b]), proc, dockerProc, info });
    await w.reconcile();
    expect(getTicket(store, a).sessionId).toBe(`s${a}`);
    expect(getTicket(store, b).sessionId).toBeNull();
    expect(info.mock.calls.map((c: unknown[]) => c[0]).join('\n')).toContain(`belongs to ticket ${gone}, which is not live`);
  });

  it('reconcile with an ssh runner still drops the missing sbx session (a non-ssh placement asks no remote)', async () => {
    const { projectId, a, b, proc, dockerProc } = live();
    const logError = vi.fn();
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a, b]), proc, dockerProc, logError,
      sshRunner: fakeSshRunnerDeps(fakeSshProcess({})),
    });
    await w.reconcile();
    expect(getTicket(store, a).sessionId).toBe(`s${a}`);
    expect(getTicket(store, b).sessionId).toBeNull();
    expect(logError).not.toHaveBeenCalled();
  });

  it('orphan cleanup removes only the archived ticket sandbox after confirm', async () => {
    const { projectId, gone, proc, dockerProc } = live();
    const { w, choose } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, proc, dockerProc });
    choose.mockResolvedValue(REMOVE_ORPHANS as never);
    await w.cleanupOrphans();
    const rms = proc.calls.filter((c) => c.args[0] === 'rm').map((c) => c.args.at(-1));
    expect(rms).toEqual([sbxName({ projectRoot: ROOT, ticketId: gone, core: 'claude' })]);
  });

  it('orphan cleanup and a dashboard remove revoke the proxy key of the removed sbx sandbox (@arch:AC-51)', async () => {
    const { projectId, gone, a, proc, dockerProc } = live();
    const release = vi.fn(async () => ({ port: 8787 }));
    const sbxOauth = () => ({ grants: { issue: vi.fn(), release }, releaseGrant: vi.fn(async () => {}) });
    const { w, choose } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a, gone]), proc, dockerProc, sbxOauth });
    choose.mockResolvedValue(REMOVE_ORPHANS as never);
    await w.cleanupOrphans();
    expect(release).toHaveBeenCalledWith(sbxName({ projectRoot: ROOT, ticketId: gone, core: 'claude' }));
    expect(proc.calls.some((c) => c.args.join(' ').startsWith('policy rm'))).toBe(true);
  });

  it('a sandbox rebuild revokes the proxy key of the sandbox it removes (@arch:AC-60)', async () => {
    const { projectId, a, proc, dockerProc } = live();
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(a);
    const release = vi.fn(async () => ({ port: 8787 }));
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]), proc, dockerProc, sbxOauth: () => ({ grants: { issue: vi.fn(), release }, releaseGrant: vi.fn(async () => {}) }) });
    await w.rebuild(a);
    expect(proc.calls.some((c) => c.args[0] === 'rm' && c.args[1] === '--force')).toBe(true);
    expect(release).toHaveBeenCalledWith(sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' }));
  });

  it('the stray sweep of a closed ticket releases the proxy grant of its clone dir (@arch:AC-51)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-wiring-strays-'));
    const root = join(dir, 'karst.yml');
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const closed = createTicket(store, { key: 'A-9', title: 'z', projectId }).id;
    archiveTicket(store, closed);
    const name = sbxName({ projectRoot: root, ticketId: closed, core: 'claude' });
    mkdirSync(join(dir, '.karst', 'sbx-clones', name), { recursive: true });
    const releaseGrant = vi.fn(async () => {});
    const info = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => root, projectId: () => projectId, owned: new Set([closed]), info, sbxOauth: () => ({ grants: { issue: vi.fn(), release: vi.fn() }, releaseGrant }) });
    await w.reconcile();
    expect(releaseGrant).toHaveBeenCalledWith(name);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('removed 1 stray sandbox resource'));
  });

  /** One project root, one clone dir per ticket, so a sweep sees exactly the dirs seeded here. */
  function strayRoot(): { readonly root: string; readonly projectId: number; readonly cloneDir: (ticketId: number) => string } {
    const dir = mkdtempSync(join(tmpdir(), 'karst-wiring-grants-'));
    const root = join(dir, 'karst.yml');
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const cloneDir = (ticketId: number): string => {
      const path = join(dir, '.karst', 'sbx-clones', sbxName({ projectRoot: root, ticketId, core: 'claude' }));
      mkdirSync(path, { recursive: true });
      return path;
    };
    return { root, projectId, cloneDir };
  }

  it('the stray sweep works without a grant binding, and still uses the injected docker daemon', async () => {
    const { root, projectId, cloneDir } = strayRoot();
    const closed = createTicket(store, { key: 'A-8', title: 'y', projectId }).id;
    archiveTicket(store, closed);
    const closedDocker = createTicket(store, { key: 'A-4', title: 'u', projectId }).id;
    archiveTicket(store, closedDocker);
    cloneDir(closed);
    // A docker network no sandbox accounts for (the inventory lists no networks), so the sweep must remove it.
    const netName = `${sbxName({ projectRoot: root, ticketId: closedDocker, core: 'opencode' })}-net`;
    const info = vi.fn();
    const dockerProc = Object.assign(fakeSbxProcess({ 'docker network ls': { stdout: `${netName}\n` } }), { pipe: vi.fn() });
    // No `sbxOauth`: the grant providers are still handed to the ops, and read nothing.
    const { w } = wiring({ backendOn: () => true, projectRoot: () => root, projectId: () => projectId, owned: new Set([closed, closedDocker]), info, dockerProc });
    await w.reconcile();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('removed 2 stray sandbox resource'));
    // The removal ran on THIS window's daemon, never the real one.
    expect(dockerProc.calls.some((c) => c.args[0] === 'network' && c.args[1] === 'rm' && c.args[2] === netName)).toBe(true);
  });

  it('a binding that returns no grants is still a no-op, never a throw', async () => {
    const { root, projectId, cloneDir } = strayRoot();
    const closed = createTicket(store, { key: 'A-7', title: 'x', projectId }).id;
    archiveTicket(store, closed);
    cloneDir(closed);
    const info = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => root, projectId: () => projectId, owned: new Set([closed]), info, sbxOauth: () => undefined });
    await w.reconcile();
    expect(info).toHaveBeenCalledWith(expect.stringContaining('removed 1 stray sandbox resource'));
  });

  it('the sweep never removes a resource of an OPEN ticket', async () => {
    const { root, projectId, cloneDir } = strayRoot();
    const open = createTicket(store, { key: 'A-6', title: 'w', projectId }).id;
    const path = cloneDir(open);
    const info = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => root, projectId: () => projectId, owned: new Set([open]), info });
    await w.reconcile();
    // The dir is still there: `liveTicketIds` must carry this ticket's id.
    expect(existsSync(path)).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.stringContaining('left alone'));
  });

  it('hasSandbox builds the runner through the provider, with or without a grant binding', async () => {
    const { root, projectId, a } = (() => {
      const { root, projectId, cloneDir } = strayRoot();
      void cloneDir;
      return { root, projectId, a: createTicket(store, { key: 'A-5', title: 'v', projectId }).id };
    })();
    setSessionId(store, a, `s${a}`, 'claude');
    for (const sbxOauth of [undefined, () => undefined]) {
      const { w } = wiring({ backendOn: () => true, projectRoot: () => root, projectId: () => projectId, owned: new Set([a]), ...(sbxOauth ? { sbxOauth } : {}) });
      // No `sbx ls` entry: absent. A throw inside the grant provider would read as "has sandbox".
      await expect(w.hasSandbox(a)).resolves.toBe(false);
    }
  });

  it('archive of a running sandbox syncs, disposes and removes its bridge; done stops it', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const bridges = { dispose: vi.fn(async () => {}) };
    // No worktree in this store → sync cannot run → the user's "Remove anyway" is required.
    const { w, choose } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]), proc, dockerProc, bridges: () => bridges });
    choose.mockResolvedValue(REMOVE_ANYWAY as never);
    w.onDone(a);
    await vi.waitFor(() => expect(proc.calls.some((c) => c.args.join(' ') === `stop ${sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' })}`)).toBe(true));
    await expect(w.beforeArchive(a)).resolves.toBe(true);
    expect(bridges.dispose).toHaveBeenCalledWith(a);
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(true);
  });

  it('provider switch to a docker core removes the sbx sandbox and drops the session', async () => {
    const { projectId, a, proc, dockerProc } = live();
    const { w, choose } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]), proc, dockerProc });
    choose.mockResolvedValue(REMOVE_ANYWAY as never);
    await expect(w.onProviderSwitch(a, 'opencode')).resolves.toBe(true);
    expect(getTicket(store, a).sessionId).toBeNull();
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(true);
  });

  it('manual sync with a project root uses it for the sandbox name', async () => {
    const { a } = live();
    const { w, notify } = wiring({ projectRoot: () => undefined });
    await w.sync(a);
    expect(notify.error).toHaveBeenCalledWith('The sandbox of T2 · A-1 "a" did not sync. The ticket has no worktree branch.');
  });
});

describe('makeSandboxWiring idle sweep', () => {
  const ROOT = '/p/karst.yml';
  function setup(sessionOpen: boolean, ageMin: number) {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'I-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    store.db.prepare(`UPDATE tickets SET updated_at = datetime('now', '-${ageMin} minutes') WHERE id = ?`).run(a);
    const n = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${n} claude running\n` } });
    const info = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), sessionOpen: () => sessionOpen, info });
    const stops = () => proc.calls.filter((c) => c.args[0] === 'stop').map((c) => c.args[1]);
    return { w, n, stops, info };
  }
  it('an idle sbx box left from before an ssh placement is stopped by sbx, never by the ssh runner (D826)', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'I-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    recordPlacement(store, a, fakeSshPlacement(a), 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(a);
    store.db.prepare(`UPDATE tickets SET updated_at = datetime('now', '-121 minutes') WHERE id = ?`).run(a);
    const n = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${n} claude running\n` } });
    const ssh = fakeSshProcess();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc, sessionOpen: () => false, sshRunner: fakeSshRunnerDeps(ssh) });
    await expect(w.idleSweep()).resolves.toBe(1);
    expect(proc.calls.filter((c) => c.args[0] === 'stop').map((c) => c.args[1])).toEqual([n]);
    // The inventory lists the remote's tmux status, but the box is stopped by sbx: no ssh stop/dispose.
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('karst-ssh-stop'))).toBe(false);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('tmux kill-session'))).toBe(false);
  });
  it('stops a sandbox idle past 120 min with no open session, and logs it', async () => {
    const { w, n, stops, info } = setup(false, 121);
    await expect(w.idleSweep()).resolves.toBe(1);
    expect(stops()).toEqual([n]);
    expect(info).toHaveBeenCalledWith(`karst: stopped 1 idle sandbox(es): ${n}`);
  });
  it('keeps a recent or session-attached sandbox', async () => {
    const recent = setup(false, 60);
    await expect(recent.w.idleSweep()).resolves.toBe(0);
    expect(recent.stops()).toEqual([]);
    expect(recent.info).not.toHaveBeenCalled();
  });
  it('keeps a sandbox whose session is open', async () => {
    const open = setup(true, 500);
    await expect(open.w.idleSweep()).resolves.toBe(0);
  });
  it('no backend → no sweep', async () => {
    const { w } = wiring();
    await expect(w.idleSweep()).resolves.toBe(0);
  });
  it('timer runs the sweep every 10 min and logs a failure', async () => {
    let tick: (() => void) | undefined;
    const dispose = vi.fn();
    const logError = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectId: () => 1, logError,
      proc: { run: vi.fn(async () => { throw new Error('down'); }) },
      setInterval: (fn, ms) => { expect(ms).toBe(600_000); tick = fn; return { dispose }; } });
    const handle = w.startIdleSweep();
    tick!();
    await vi.waitFor(() => expect(logError).toHaveBeenCalledWith('karst: sandbox idle sweep failed', expect.any(Error)));
    handle.dispose();
    expect(dispose).toHaveBeenCalled();
  });
});

describe('makeSandboxWiring ownership after the session closed (review fix)', () => {
  const ROOT = '/p/karst.yml';
  function setup(agentState: string, projectOf: 'same' | 'other' = 'same') {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'O-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    store.db.prepare("UPDATE tickets SET agent_state = ?, updated_at = datetime('now', '-500 minutes') WHERE id = ?").run(agentState, a);
    const n = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${n} claude running\n` } });
    const r = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => (projectOf === 'same' ? projectId : projectId + 1),
      owned: new Set(), proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }) });
    r.choose.mockResolvedValue(REMOVE_ANYWAY as never);
    return { ...r, a, proc };
  }
  it('closed terminal (not owned, idle): archive removes and idle sweep stops', async () => {
    const { w, a, proc } = setup('idle');
    await expect(w.idleSweep()).resolves.toBe(1);
    await expect(w.beforeArchive(a)).resolves.toBe(true);
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(true);
  });
  it('a session running in another window is left alone', async () => {
    const { w, a, proc, notify } = setup('running');
    await expect(w.idleSweep()).resolves.toBe(0);
    await expect(w.beforeArchive(a)).resolves.toBe(false);
    expect(notify.warn).toHaveBeenCalledWith('The sandbox of T2 · O-1 "a" stays. Another window owns the ticket.');
    expect(proc.calls.some((c) => c.args[0] === 'rm' || c.args[0] === 'stop')).toBe(false);
  });
  it('another project\'s ticket is never controlled', async () => {
    const { w, a } = setup('idle', 'other');
    await expect(w.beforeArchive(a)).resolves.toBe(false);
  });
});

describe('makeSandboxWiring bridge lifetime after a session closes (T801)', () => {
  const ROOT = '/p/karst.yml';
  function setup(state: 'running' | 'stopped', pending = false, agentState = 'idle', sessionOpen = false) {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'B-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    store.db.prepare('UPDATE tickets SET agent_state = ? WHERE id = ?').run(agentState, a);
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude ● ${state}\n` } });
    const detach = vi.fn(async () => {});
    const bridges = {
      dispose: vi.fn(async () => {}),
      detach,
      markerStatus: vi.fn(() => (pending
        ? { stage: 'impl' as const, reason: 'sync failed', attempt: 1, maxRetries: 8, nextAt: 0 }
        : undefined)),
    };
    const r = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set(),
      proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), bridges: () => bridges, sessionOpen: () => sessionOpen,
    });
    return { ...r, a, detach };
  }

  it('a running sbx sandbox keeps its poller when the terminal closes', async () => {
    const { w, a, detach } = setup('running');
    await w.onSessionClosed(a);
    expect(detach).not.toHaveBeenCalled();
  });
  it('a stopped sandbox detaches the poller', async () => {
    const { w, a, detach } = setup('stopped');
    await w.onSessionClosed(a);
    expect(detach).toHaveBeenCalledWith(a);
  });
  it('a queued retrying marker keeps the poller even while the sandbox reads stopped', async () => {
    const { w, a, detach } = setup('stopped', true);
    await w.onSessionClosed(a);
    expect(detach).not.toHaveBeenCalled();
  });
  it('a host ticket detaches without listing any sandbox', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'H-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'antigravity');
    recordPlacement(store, a, { backend: 'host', core: 'antigravity', sandboxName: null, reason: null }, 'antigravity');
    const detach = vi.fn(async () => {});
    const proc = fakeSbxProcess();
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc, dockerProc,
      bridges: () => ({ dispose: vi.fn(async () => {}), detach, markerStatus: vi.fn(() => undefined) }),
    });
    await w.onSessionClosed(a);
    expect(detach).toHaveBeenCalledWith(a);
    expect(proc.calls).toEqual([]);
    expect(dockerProc.calls).toEqual([]);
  });
  it('no backend detaches a host session; no bridge binding is a no-op', async () => {
    const detach = vi.fn(async () => {});
    const bridges = { dispose: vi.fn(async () => {}), detach };
    const off = wiring({ bridges: () => bridges });
    await off.w.onSessionClosed(id);
    expect(detach).toHaveBeenCalledWith(id);
    const none = wiring();
    await expect(none.w.onSessionClosed(id)).resolves.toBeUndefined();
  });
  it('an unreadable listing keeps the poller: unknown is never absent', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'U-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    const detach = vi.fn(async () => {});
    const logError = vi.fn();
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc: { run: vi.fn(async () => { throw new Error('down'); }) },
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), logError,
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(a);
    expect(detach).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith(`karst: bridge session-close check failed for ticket ${a}`, expect.any(Error));
  });
  it('a failed sbx listing (not a throw) also keeps the poller', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'F-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    const detach = vi.fn(async () => {});
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc: fakeSbxProcess({ 'sbx ls': { code: 1, stderr: 'daemon down' } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(a);
    expect(detach).not.toHaveBeenCalled();
  });
  it('boot attachment includes a running sandbox this window controls, not another window\'s session', async () => {
    const idle = setup('running');
    expect(await idle.w.liveSandboxTicketIds()).toEqual(new Set([idle.a]));
    const elsewhere = setup('running', false, 'running');
    expect(await elsewhere.w.liveSandboxTicketIds()).toEqual(new Set());
    const stopped = setup('stopped');
    expect(await stopped.w.liveSandboxTicketIds()).toEqual(new Set());
  });
  it('a running sandbox of one ticket keeps its poller even when another ticket\'s sandbox is stopped', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'M-1', title: 'a', projectId }).id;
    const b = createTicket(store, { key: 'M-2', title: 'b', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    setSessionId(store, b, 's', 'codex');
    const running = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const stopped = sbxName({ projectRoot: ROOT, ticketId: b, core: 'codex' });
    const detach = vi.fn(async () => {});
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set(),
      proc: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${running} claude ● running\n${stopped} codex ● stopped\n` } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(a);
    await w.onSessionClosed(b);
    expect(detach).toHaveBeenCalledExactlyOnceWith(b);
  });
  it('boot attachment is empty when the project id is unknown, even with a running sandbox', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'N-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => undefined, owned: new Set([a]),
      proc: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude ● running\n` } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
    });
    expect(await w.liveSandboxTicketIds()).toEqual(new Set());
  });
  it('boot attachment attaches a docker sandbox even when the sbx listing fails (no sbx CLI)', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'D-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'opencode');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'opencode' });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set(),
      proc: fakeSbxProcess({ 'sbx ls': { code: 1, stderr: 'daemon down' } }),
      dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { stdout: `${name}\trunning\n` } }), { pipe: vi.fn() }),
    });
    expect(await w.liveSandboxTicketIds()).toEqual(new Set([a]));
  });
  it('boot attachment attaches a running sbx sandbox when the docker listing fails (no docker CLI)', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'D-2', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set(),
      proc: fakeSbxProcess({ 'sbx ls --json': { stdout: JSON.stringify([{ name, status: 'running' }]) } }),
      dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { code: 127, stderr: 'docker: not found' } }), { pipe: vi.fn() }),
    });
    expect(await w.liveSandboxTicketIds()).toEqual(new Set([a]));
  });
  it('an orphan sandbox of a deleted ticket never suppresses a live ticket\'s boot attachment', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'O-2', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    const live = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const orphan = sbxName({ projectRoot: ROOT, ticketId: 999, core: 'codex' });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set(),
      proc: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${live} claude ● running\n${orphan} codex ● running\n` } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
    });
    expect(await w.liveSandboxTicketIds()).toEqual(new Set([a]));
  });
  it('a running sandbox of an owned session is attached even when its ticket is in another project', async () => {
    const here = upsertProject(store, { slug: 'here' }).id;
    const elsewhere = upsertProject(store, { slug: 'elsewhere' }).id;
    const a = createTicket(store, { key: 'E-1', title: 'a', projectId: elsewhere }).id;
    setSessionId(store, a, 's', 'claude');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => here, owned: new Set([a]),
      proc: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude ● running\n` } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
    });
    expect(await w.liveSandboxTicketIds()).toEqual(new Set([a]));
  });
  it('a failed docker listing does not keep a stopped sbx sandbox attached at session close', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'X-1', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'claude');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' });
    const detach = vi.fn(async () => {});
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude ● stopped\n` } }),
      dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { code: 127, stderr: 'not found' } }), { pipe: vi.fn() }),
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(a);
    expect(detach).toHaveBeenCalledWith(a);
  });
  it('a docker sandbox keeps its poller even when the sbx listing fails at session close', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'X-2', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'opencode2');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'opencode2' });
    const detach = vi.fn(async () => {});
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc: fakeSbxProcess({ 'sbx ls': { code: 1, stderr: 'not signed in' } }),
      dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { stdout: `${name}\trunning\n` } }), { pipe: vi.fn() }),
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(a);
    expect(detach).not.toHaveBeenCalled();
  });
  it('a stopped docker sandbox detaches, even when the sbx listing fails', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'X-3', title: 'a', projectId }).id;
    setSessionId(store, a, 's', 'opencode2');
    const name = sbxName({ projectRoot: ROOT, ticketId: a, core: 'opencode2' });
    const detach = vi.fn(async () => {});
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      proc: fakeSbxProcess({ 'sbx ls': { code: 1, stderr: 'not signed in' } }),
      dockerProc: Object.assign(fakeSbxProcess({ 'docker ps': { stdout: `${name}\texited\n` } }), { pipe: vi.fn() }),
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(a);
    expect(detach).toHaveBeenCalledWith(a);
  });
  it('a ticket that no longer exists cannot be proven to have a sandbox: detach', async () => {
    const detach = vi.fn(async () => {});
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => 1, owned: new Set([999]),
      proc: fakeSbxProcess(), dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
      bridges: () => ({ dispose: vi.fn(async () => {}), detach }),
    });
    await w.onSessionClosed(999);
    expect(detach).toHaveBeenCalledWith(999);
  });
  it('boot attachment skips a failed listing, an invalid-core object, and a project with no backend', async () => {
    const failedProc = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => 1, owned: new Set(),
      proc: fakeSbxProcess({ 'sbx ls': { code: 1, stderr: 'down' } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
    });
    expect(await failedProc.w.liveSandboxTicketIds()).toEqual(new Set());
    const logError = vi.fn();
    const off = wiring({ projectId: () => 1, logError });
    expect(await off.w.liveSandboxTicketIds()).toEqual(new Set());
    expect(logError).not.toHaveBeenCalled();
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'I-1', title: 'a', projectId }).id;
    const bad = sbxName({ projectRoot: ROOT, ticketId: a, core: 'claude' }).replace(/claude$/, 'null');
    const invalid = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set(),
      proc: fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${bad} null ● running\n` } }),
      dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }),
    });
    expect(await invalid.w.liveSandboxTicketIds()).toEqual(new Set());
  });
});

describe('makeSandboxWiring dashboard actions (no backend gate)', () => {
  const ROOT = '/p/karst.yml';
  function withSandbox() {
    const name = sbxName({ projectRoot: ROOT, ticketId: id, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude running\n` } });
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    return { name, proc, dockerProc };
  }

  it('stop stops the owned ticket sandbox even when the project backend is off', async () => {
    const { name, proc, dockerProc } = withSandbox();
    const { w, notify } = wiring({ projectRoot: () => ROOT, proc, dockerProc });
    await w.stop(id);
    expect(proc.calls.some((c) => c.args.join(' ') === `stop ${name}`)).toBe(true);
    expect(notify.info).toHaveBeenCalledWith('Stopped the sandbox of T1 · K-1 "t".');
  });

  it('stop leaves another window\'s ticket alone and says nothing', async () => {
    const { proc, dockerProc } = withSandbox();
    const other = createTicket(store, { key: 'K-2', title: 'o', projectId: upsertProject(store, { slug: 'q' }).id }).id;
    setSessionId(store, other, 's2', 'claude');
    const { w, notify } = wiring({ projectRoot: () => ROOT, proc, dockerProc, owned: new Set([id]), projectId: () => 999 });
    await w.stop(other);
    expect(proc.calls.some((c) => c.args[0] === 'stop')).toBe(false);
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('remove is guarded: unsynced commits need the explicit choice, dismissing keeps the sandbox', async () => {
    const { proc, dockerProc } = withSandbox();
    const { w, choose } = wiring({ projectRoot: () => ROOT, proc, dockerProc });
    await w.remove(id); // no worktree here -> cannot sync -> asks; the default dismissal cancels
    expect(choose).toHaveBeenCalledTimes(1);
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(false);
    choose.mockResolvedValue(REMOVE_ANYWAY as never);
    await w.remove(id);
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(true);
  });

  it('remove: "Open sync diff" opens this ticket\'s diff, and a confirmed removal also drops the bridge dir', async () => {
    const { proc, dockerProc } = withSandbox();
    const openSyncDiff = vi.fn(async () => {});
    const bridges = { dispose: vi.fn(async () => {}) };
    const { w, choose } = wiring({ projectRoot: () => ROOT, proc, dockerProc, openSyncDiff, bridges: () => bridges });
    choose.mockResolvedValueOnce(OPEN_SYNC_DIFF as never);
    await w.remove(id);
    expect(openSyncDiff).toHaveBeenCalledWith(id);
    expect(proc.calls.some((c) => c.args[0] === 'rm')).toBe(false);
    choose.mockResolvedValueOnce(REMOVE_ANYWAY as never);
    await w.remove(id);
    expect(bridges.dispose).toHaveBeenCalledWith(id);
  });

  it('remove for a docker core goes through the injected docker process, not the real one', async () => {
    setSessionId(store, id, 's1', 'opencode');
    const proc = fakeSbxProcess();
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const { w } = wiring({ projectRoot: () => ROOT, proc, dockerProc });
    await w.remove(id);
    expect(dockerProc.calls.length).toBeGreaterThan(0);
  });

  it('diff hands the sandbox diff to the editor binding', async () => {
    const wt = createTicket(store, { key: 'K-9', title: 'w' }).id;
    setSessionId(store, wt, 's9', 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(wt);
    const proc = fakeSbxProcess({ 'git -C /wt/r diff': { stdout: 'diff --git a/f b/f\n+x\n' } });
    const showDiff = vi.fn(async () => {});
    const { w } = wiring({ projectRoot: () => ROOT, proc, showDiff });
    await w.diff(wt);
    expect(showDiff).toHaveBeenCalledWith(expect.stringContaining('K-9'), 'diff --git a/f b/f\n+x\n');
  });

  it('diff reports a missing worktree', async () => {
    const { w, notify } = wiring({ projectRoot: () => ROOT });
    await w.diff(id);
    expect(notify.error).toHaveBeenCalledWith('The sandbox diff of T1 · K-1 "t" did not open. The ticket has no worktree branch.');
  });
});

describe('makeSandboxWiring finds the sandbox by listing, not sessionProvider (F4)', () => {
  const ROOT = '/p/karst.yml';
  it('a null session provider still reaches the ticket sandbox found in the listing', async () => {
    const t = createTicket(store, { key: 'K-5', title: 'n' }).id; // no setSessionId: provider null (T700)
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/n', 'feat/n')").run(t);
    const container = sbxName({ projectRoot: ROOT, ticketId: t, core: 'opencode2' });
    const proc = fakeSbxProcess();
    const dockerProc = Object.assign(fakeSbxProcess({ 'docker ps': { stdout: `${container}\trunning\n` } }), { pipe: vi.fn() });
    const { w, notify } = wiring({ projectRoot: () => ROOT, proc, dockerProc });
    await w.diff(t);
    expect(notify.error).not.toHaveBeenCalledWith(expect.stringContaining('core unknown'));
    expect(dockerProc.calls.some((c) => c.args.includes('run') || c.args.includes('bundle'))).toBe(true);
  });
});

describe('makeSandboxWiring.ensureInSync (F12 choke point)', () => {
  it('is a no-op without a sandbox backend', async () => {
    const proc = fakeSbxProcess();
    const { w } = wiring({ proc });
    await expect(w.ensureInSync(id)).resolves.toEqual({ ok: true });
    expect(proc.calls).toEqual([]);
  });
  it('with a backend, a ticket without a listed sandbox is left alone', async () => {
    const proc = fakeSbxProcess();
    const { w } = wiring({ proc, backendOn: () => true });
    await expect(w.ensureInSync(id)).resolves.toEqual({ ok: true });
    expect(proc.calls.some((c) => c.args.includes('exec'))).toBe(false);
  });
});

describe('makeSandboxWiring.ensureSynced', () => {
  it('is a no-op without a sandbox backend: no CLI is spawned', async () => {
    const proc = fakeSbxProcess();
    const { w } = wiring({ proc });
    await expect(w.ensureSynced(id)).resolves.toEqual({ ok: true });
    expect(proc.calls).toEqual([]);
  });
  it('with a backend it does probe the CLI', async () => {
    const proc = fakeSbxProcess();
    const { w } = wiring({ proc, backendOn: () => true });
    await w.ensureSynced(id);
    expect(proc.calls.length).toBeGreaterThan(0);
  });
});

describe('makeSandboxWiring assertInSync / syncParentOf', () => {
  it('assertInSync resolves when there is nothing to sync', async () => {
    const { w } = wiring();
    await expect(w.assertInSync(id)).resolves.toBeUndefined();
  });
  it('syncParentOf ignores a ticket without a parent', async () => {
    const { w } = wiring();
    await expect(w.syncParentOf(id)).resolves.toBeUndefined();
  });
  it('syncParentOf syncs the parent of a sub-task', async () => {
    const proc = fakeSbxProcess();
    const { w } = wiring({ proc, backendOn: () => true });
    const child = createTicket(store, { key: 'K-2', title: 'c', subtaskParentId: id }).id;
    await expect(w.syncParentOf(child)).resolves.toBeUndefined();
    expect(proc.calls.length).toBeGreaterThan(0);
  });
});

describe('makeSandboxWiring blockers', () => {
  const blocked = () => {
    const ls = `NAME\n${sbxName({ projectRoot: '/p/karst.yml', ticketId: id, core: 'claude' })} running\n`;
    return fakeSbxProcess({ 'sbx ls': { stdout: ls } });
  };
  it('assertInSync throws the blocker reason', async () => {
    const { w } = wiring({ proc: blocked(), backendOn: () => true });
    await expect(w.assertInSync(id)).rejects.toThrow('sandbox not in sync: no worktree branch to sync into');
  });
  it('syncParentOf throws when the parent sandbox is blocked', async () => {
    const { w } = wiring({ proc: blocked(), backendOn: () => true });
    const child = createTicket(store, { key: 'K-3', title: 'c', subtaskParentId: id }).id;
    await expect(w.syncParentOf(child)).rejects.toThrow('parent ticket sandbox not in sync: no worktree branch to sync into');
  });
});

describe('makeSandboxWiring stash and update', () => {
  it('a successful update clears a parked sandbox-sync block on the current stage and drives the ticket', async () => {
    const root = '/p/karst.yml';
    const name = sbxName({ projectRoot: root, ticketId: id, core: 'claude' });
    recordPlacement(store, id, { backend: 'sbx', core: 'claude', sandboxName: name, reason: null }, 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(id);
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(id);
    setStage(store, id, 'uat', { blockedKind: 'sandbox-sync', blockedReason: 'dirty', blockedAt: '2026-10-24 18:20:00' });
    const inner = fakeSbxProcess({ 'sbx ls': { stdout: `NAME\n${name} running` } });
    const proc = {
      calls: inner.calls,
      run: async (c: string, args: readonly string[], o?: Parameters<typeof inner.run>[2]) => {
        const r = await inner.run(c, args, o);
        if (c === 'git' && args.includes('bundle') && r.code === 0) writeFileSync(args[args.indexOf('-q') + 1]!, 'b');
        return r;
      },
    };
    const redrive = vi.fn();
    const { w } = wiring({ proc, redrive, bridgeDirOf: () => mkdtempSync(join(tmpdir(), 'karst-stash-')), projectRoot: () => root, backendOn: () => true });
    await w.stashUpdate(id);
    expect(stageBlock(store, id, 'uat')).toBeNull();
    expect(redrive).toHaveBeenCalledWith(id);
  });
  it('a refused update does not resume the ticket', async () => {
    const redrive = vi.fn();
    const { w } = wiring({ redrive, backendOn: () => true, projectId: () => 1 });
    await w.stashUpdate(id);
    expect(redrive).not.toHaveBeenCalled();
  });
});

describe('makeSandboxWiring carry (T714)', () => {
  it('a ticket is not offered the carry until a refused sync was classified as a rewrite', () => {
    const { w } = wiring({ backendOn: () => true, projectId: () => 1 });
    expect(w.isRewritten(id)).toBe(false);
  });
  it('carry without a reopen binding reports an error and touches nothing', async () => {
    const { w, notify } = wiring({ backendOn: () => true, projectId: () => 1 });
    await w.carry(id);
    expect(notify.error).toHaveBeenCalledWith(expect.stringContaining('Reopening is not available'));
  });
});

describe('makeSandboxWiring reads the recorded placement, not the core (D245)', () => {
  const ROOT = '/p/karst.yml';
  it('a recorded-host ticket with an sbx-capable core never spawns sbx or docker, on any sync path', async () => {
    recordPlacement(store, id, { backend: 'host', core: 'claude', sandboxName: null, reason: null }, 'claude');
    const proc = fakeSbxProcess();
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const { w } = wiring({ proc, dockerProc, projectRoot: () => ROOT, backendOn: () => true });
    await expect(w.ensureInSync(id)).resolves.toEqual({ ok: true });
    await expect(w.ensureSynced(id)).resolves.toEqual({ ok: true });
    await w.stashUpdate(id);
    expect(proc.calls).toEqual([]);
    expect(dockerProc.calls).toEqual([]);
  });
  it('a recorded sandbox placement names the core even when the session provider is null after a reload', async () => {
    const t = createTicket(store, { key: 'K-9', title: 'n' }).id;
    recordPlacement(store, t, { backend: 'sbx', core: 'claude', sandboxName: sbxName({ projectRoot: ROOT, ticketId: t, core: 'claude' }), reason: null }, null);
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'SANDBOX AGENT STATUS\n' } });
    const { w } = wiring({ proc, projectRoot: () => ROOT, backendOn: () => true });
    await w.ensureInSync(t);
    // the recorded core is probed directly: no inventory listing needed to guess it
    expect(proc.calls.some((c) => c.args.includes('ls'))).toBe(true);
  });
  it('a recorded sandbox whose CLI cannot answer blocks instead of passing', async () => {
    const t = createTicket(store, { key: 'K-10', title: 'n' }).id;
    recordPlacement(store, t, { backend: 'sbx', core: 'claude', sandboxName: 'n', reason: null }, 'claude');
    const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'sbx: not found' } });
    const { w } = wiring({ proc, projectRoot: () => ROOT, backendOn: () => true });
    const r = await w.ensureInSync(t);
    expect(r.ok).toBe(false);
  });
});

describe('makeSandboxWiring routes every caller of an ssh ticket to the ssh runner (D826)', () => {
  const PROBE = 'karst-ssh-probe';
  const listing = (l: string): boolean => l.startsWith('sbx ls') || l.startsWith('docker ps') || l.startsWith('docker volume ls');
  const setup = (ssh: FakeSshProcess, over: Partial<SandboxWiringInput> = {}) => {
    recordPlacement(store, id, fakeSshPlacement(id), 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(id);
    const proc = fakeSbxProcess();
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const sbxActs = (): string[] => [...proc.calls, ...dockerProc.calls].map((c) => [c.command, ...c.args].join(' ')).filter((l) => !listing(l));
    const { w, notify, choose } = wiring({
      proc, dockerProc, projectRoot: () => '/p', backendOn: () => true, sshRunner: fakeSshRunnerDeps(ssh),
      openTerminal: vi.fn(), reopen: vi.fn(async () => {}), bridges: () => ({ dispose: vi.fn(async () => {}) }), ...over,
    });
    return { w, notify, choose, sbxActs };
  };
  type Wiring = ReturnType<typeof setup>['w'];
  const callers: readonly (readonly [string, (w: Wiring) => Promise<unknown>])[] = [
    ['sync', (w) => w.sync(id)],
    ['ensureInSync', (w) => w.ensureInSync(id)],
    ['ensureSynced', (w) => w.ensureSynced(id)],
    ['dispose', (w) => w.dispose(id)],
    ['rebuild', (w) => w.rebuild(id)],
    ['diff', (w) => w.diff(id)],
    ['shell', (w) => w.shell(id)],
    ['hasUnsynced (rebase)', (w) => w.hasUnsynced(id)],
    ['carry', (w) => w.carry(id)],
    ['cloneRef', (w) => w.cloneRef(id, '/wt/r')],
    ['hasSandbox', (w) => w.hasSandbox(id)],
    ['oomReport', (w) => w.oomReport(id)],
    ['stop (lifecycle)', (w) => w.stop(id)],
    ['remove (lifecycle)', (w) => w.remove(id)],
  ];

  it.each(callers)('%s reaches the remote over ssh, and never runs sbx or docker', async (_name, call) => {
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    const { w, sbxActs } = setup(ssh);
    await call(w).catch(() => undefined);
    expect(ssh.calls.length + ssh.stdinCalls.length + ssh.pipes.length + ssh.streams.length).toBeGreaterThan(0);
    expect(sbxActs()).toEqual([]);
  });

  it.each(callers)('%s on an unconfirmed remote runs no ssh and no sbx or docker', async (_name, call) => {
    const ssh = fakeSshProcess({ [PROBE]: { code: 0 } });
    const { w, sbxActs } = setup(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }) });
    await call(w).catch(() => undefined);
    expect([ssh.calls, ssh.stdinCalls, ssh.pipes, ssh.streams]).toEqual([[], [], [], []]);
    expect(sbxActs()).toEqual([]);
  });

  it('an unconfirmed remote: the sync refuses with the reason, hasSandbox stays true (no silent host fallback)', async () => {
    const ssh = fakeSshProcess();
    const { w } = setup(ssh, { sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }) });
    expect(await w.ensureInSync(id)).toMatchObject({ ok: false, reason: expect.stringContaining('ssh remote devbox not confirmed') });
    expect(await w.hasSandbox(id)).toBe(true);
    expect(await w.oomReport(id)).toBe('ssh remote devbox not confirmed');
  });

  it('hasSandbox: a transport failure is true, only an absent clone is false', async () => {
    const down = setup(fakeSshProcess({ [PROBE]: { code: 255, transport: true } }));
    expect(await down.w.hasSandbox(id)).toBe(true);
    store.db.prepare('DELETE FROM worktrees WHERE ticket_id = ?').run(id);
    const absent = setup(fakeSshProcess({ [PROBE]: { code: 44 } }));
    expect(await absent.w.hasSandbox(id)).toBe(false);
  });

  it('a session close keeps the bridge poller of an ssh ticket (its tmux session outlives the terminal)', async () => {
    const detach = vi.fn(async () => {});
    const { w } = setup(fakeSshProcess(), { bridges: () => ({ dispose: vi.fn(async () => {}), detach }) });
    await w.onSessionClosed(id);
    expect(detach).not.toHaveBeenCalled();
  });

  it('the launch runner wins: a first launch syncs through it, with no listing and no core-derived sbx runner', async () => {
    const t = createTicket(store, { key: 'K-90', title: 'n' }).id;
    setSessionId(store, t, null, 'claude');
    const proc = fakeSbxProcess();
    const { w } = wiring({ proc, projectRoot: () => '/p', backendOn: () => true, owned: new Set([t]) });
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(t);
    const sync = vi.fn(async () => ({ ok: true as const, summary: 'synced' }));
    const launch = { kind: 'ssh', enforcesSandbox: false, probeSandbox: async () => ({ state: 'present' as const }), sync, refresh: async () => ({ ok: true as const, summary: 'r' }) } as unknown as SessionRunner;
    expect(await w.ensureInSync(t, true, true, launch)).toEqual({ ok: true });
    expect(sync).toHaveBeenCalledTimes(1);
    expect(proc.calls).toEqual([]);
  });
});

describe('makeSandboxWiring lifecycle on a recorded-host ticket (D245)', () => {
  const ROOT = '/p/karst.yml';
  it('archive, done, stop and remove spawn no CLI and pass', async () => {
    recordPlacement(store, id, { backend: 'host', core: 'claude', sandboxName: null, reason: null }, 'claude');
    const proc = fakeSbxProcess();
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const projectId = upsertProject(store, { slug: 'p' }).id;
    store.db.prepare('UPDATE tickets SET project_id = ? WHERE id = ?').run(projectId, id);
    const { w } = wiring({ proc, dockerProc, projectRoot: () => ROOT, backendOn: () => true, projectId: () => projectId });
    await expect(w.beforeArchive(id)).resolves.toBe(true);
    w.onDone(id);
    await w.stop(id);
    await w.remove(id);
    await new Promise((r) => setTimeout(r, 0));
    expect(proc.calls).toEqual([]);
    expect(dockerProc.calls).toEqual([]);
  });
  it('a verified removal of a recorded sandbox records host (sandbox removed)', async () => {
    const t = createTicket(store, { key: 'K-11', title: 'n' }).id;
    recordPlacement(store, t, { backend: 'sbx', core: 'claude', sandboxName: 'n', reason: null }, 'claude');
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'SANDBOX AGENT STATUS\n' } });
    const { w } = wiring({ proc, dockerProc: Object.assign(fakeSbxProcess(), { pipe: vi.fn() }), projectRoot: () => ROOT, backendOn: () => true, projectId: () => undefined, owned: new Set([t]) });
    await w.remove(t);
    expect(getPlacement(store, t)).toMatchObject({ backend: 'host', reason: 'sandbox removed' });
  });
});

describe('makeSandboxWiring.recordLaunchPlacement (D245)', () => {
  const sbxP = { backend: 'sbx', core: 'claude', sandboxName: 'n', reason: null } as const;
  it('the owning window records placement with the session provider, in one write', () => {
    const t = createTicket(store, { key: 'K-20', title: 'n' }).id;
    const { w } = wiring({ proc: fakeSbxProcess(), projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => undefined, owned: new Set([t]) });
    expect(w.recordLaunchPlacement(t, sbxP, 'claude')).toBe(true);
    expect(getPlacement(store, t)).toEqual(sbxP);
    expect(getTicket(store, t).sessionProvider).toBe('claude');
  });
  it('a window that does not control the ticket writes nothing (two-window ownership, AC-37)', () => {
    const t = createTicket(store, { key: 'K-21', title: 'n' }).id;
    store.db.prepare("UPDATE tickets SET agent_state = 'running' WHERE id = ?").run(t);
    const { w } = wiring({ proc: fakeSbxProcess(), projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => undefined, owned: new Set<number>() });
    expect(w.recordLaunchPlacement(t, sbxP, 'claude')).toBe(false);
    expect(getPlacement(store, t)).toBeNull();
  });
  it('a recorded placement survives a reload: a fresh wiring reads it with no session provider', () => {
    const t = createTicket(store, { key: 'K-22', title: 'n' }).id;
    recordPlacement(store, t, sbxP, null);
    const { w } = wiring({ proc: fakeSbxProcess(), projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => undefined });
    expect(getPlacement(store, t)).toEqual(sbxP);
    expect(w).toBeDefined();
  });
  it('a new ssh placement for the same <remote>/<name> drops its open stray record (D830)', async () => {
    const t = createTicket(store, { key: 'K-23', title: 'n' }).id;
    const trustDir = fakeTrustDir();
    const placement = fakeSshPlacement(t);
    writeFileSync(join(trustDir, SSH_STRAYS_FILE), JSON.stringify([{
      remote: 'devbox', path: `${FAKE_REMOTE.remoteDir}/${placement.sandboxName!.split('/')[1]}`, ticketId: t, forgottenAt: '2026-01-02T03:04:05.000Z',
    }]));
    const ssh = fakeSshProcess();
    const { w } = wiring({
      proc: fakeSbxProcess(), projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => undefined,
      owned: new Set([t]), sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: trustDir }),
    });
    expect(w.recordLaunchPlacement(t, placement, 'claude')).toBe(true);
    await vi.waitFor(() => expect(readSshStrays(trustDir)).toEqual([]));
  });
  /** An open stray record for ticket `t`'s fake ssh workspace, and the record list. */
  const strayDir = (t: number) => {
    const trustDir = fakeTrustDir();
    const records = [{ remote: 'devbox', path: `${FAKE_REMOTE.remoteDir}/${fakeSshPlacement(t).sandboxName!.split('/')[1]}`, ticketId: t, forgottenAt: '2026-01-02T03:04:05.000Z' }];
    writeFileSync(join(trustDir, SSH_STRAYS_FILE), JSON.stringify(records));
    return { trustDir, records };
  };
  const recordWith = (t: number, placement: Parameters<ReturnType<typeof makeSandboxWiring>['recordLaunchPlacement']>[1], sshRunner?: SandboxWiringInput['sshRunner']) => {
    const { w } = wiring({
      proc: fakeSbxProcess(), projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => undefined,
      owned: new Set([t]), ...(sshRunner === undefined ? {} : { sshRunner }),
    });
    return w.recordLaunchPlacement(t, placement, 'claude');
  };
  it('a non-ssh placement with an ssh runner records and reads no stray record (D830)', () => {
    const t = createTicket(store, { key: 'K-24', title: 'n' }).id;
    const { trustDir, records } = strayDir(t);
    expect(recordWith(t, sbxP, fakeSshRunnerDeps(fakeSshProcess(), { globalStorageDir: trustDir }))).toBe(true);
    expect(getPlacement(store, t)).toEqual(sbxP);
    expect(readSshStrays(trustDir)).toEqual(records);
  });
  it('an ssh placement with no ssh runner records and drops nothing (D830)', () => {
    const t = createTicket(store, { key: 'K-25', title: 'n' }).id;
    expect(recordWith(t, fakeSshPlacement(t))).toBe(true);
    expect(getPlacement(store, t)).toEqual(fakeSshPlacement(t));
  });
  it('an ssh placement whose remote is not declared keeps the stray record (D830)', async () => {
    const t = createTicket(store, { key: 'K-26', title: 'n' }).id;
    for (const remotes of [() => undefined, () => ({ other: FAKE_REMOTE })]) {
      const { trustDir, records } = strayDir(t);
      expect(recordWith(t, fakeSshPlacement(t), fakeSshRunnerDeps(fakeSshProcess(), { globalStorageDir: trustDir, remotes }))).toBe(true);
      await new Promise((r) => setTimeout(r, 5));
      expect(readSshStrays(trustDir)).toEqual(records);
    }
  });
});

describe('makeSandboxWiring.recordGraphStartPlacement (T1286)', () => {
  it('records the host placement when a graph run starts on a ticket with none, keeping session_provider', () => {
    const t = createTicket(store, { key: 'K-23', title: 'n' }).id;
    setSessionId(store, t, 's9', 'claude');
    const { w } = wiring({ owned: new Set([t]) });
    expect(w.recordGraphStartPlacement(t)).toBe(true);
    expect(getPlacement(store, t)).toEqual(GRAPH_RUN_PLACEMENT);
    expect(getTicket(store, t).sessionProvider).toBe('claude');
  });
  it('keeps a recorded sandbox placement (a fix session after the graph keeps its own)', () => {
    const t = createTicket(store, { key: 'K-24', title: 'n' }).id;
    const sbx = { backend: 'sbx', core: 'claude', sandboxName: 'n', reason: null } as const;
    recordPlacement(store, t, sbx, 'claude');
    const { w } = wiring({ owned: new Set([t]) });
    expect(w.recordGraphStartPlacement(t)).toBe(false);
    expect(getPlacement(store, t)).toEqual(sbx);
  });
  it('a window that does not control the ticket writes nothing (arch:AC-37)', () => {
    const t = createTicket(store, { key: 'K-25', title: 'n' }).id;
    store.db.prepare("UPDATE tickets SET agent_state = 'running' WHERE id = ?").run(t);
    const { w } = wiring({ owned: new Set<number>() });
    expect(w.recordGraphStartPlacement(t)).toBe(false);
    expect(getPlacement(store, t)).toBeNull();
  });
});

describe('makeSandboxWiring.backfillGraphPlacements (T1286)', () => {
  const runsGraph = (approachId: string | null): boolean => approachId === 'graph';
  it('records host for a graph ticket with a graph run, without a sandbox backend', async () => {
    const projectId = upsertProject(store, { slug: 'gbf' }).id;
    const t = createTicket(store, { key: 'K-31', title: 'n', projectId }).id;
    store.db.prepare("UPDATE tickets SET approach = 'graph' WHERE id = ?").run(t);
    createGraphRun(store.db, { ticketId: t, stageAttempt: 0, approachId: 'graph', now: '2026-11-21T00:00:00.000Z' });
    const info = vi.fn();
    const { w } = wiring({ projectId: () => projectId, runsGraph, info });
    await w.backfillGraphPlacements();
    expect(getPlacement(store, t)).toEqual(GRAPH_RUN_PLACEMENT);
    expect(info).toHaveBeenCalledWith('karst: recorded the graph-run placement for 1 ticket(s)');
  });
  it('writes nothing without a project scope or without the graph predicate', async () => {
    const projectId = upsertProject(store, { slug: 'gbf3' }).id;
    const t = createTicket(store, { key: 'K-34', title: 'n', projectId }).id;
    store.db.prepare("UPDATE tickets SET approach = 'graph' WHERE id = ?").run(t);
    createGraphRun(store.db, { ticketId: t, stageAttempt: 0, approachId: 'graph', now: '2026-11-21T00:00:00.000Z' });
    const logError = vi.fn();
    await wiring({ projectId: () => undefined, runsGraph, logError }).w.backfillGraphPlacements();
    expect(getPlacement(store, t)).toBeNull();
    await wiring({ projectId: () => projectId, logError }).w.backfillGraphPlacements();
    expect(getPlacement(store, t)).toBeNull();
    expect(logError).not.toHaveBeenCalled();
  });
  it('reports a failed backfill and never throws', async () => {
    const projectId = upsertProject(store, { slug: 'gbf4' }).id;
    const t = createTicket(store, { key: 'K-35', title: 'n', projectId }).id;
    store.db.prepare("UPDATE tickets SET approach = 'graph' WHERE id = ?").run(t);
    createGraphRun(store.db, { ticketId: t, stageAttempt: 0, approachId: 'graph', now: '2026-11-21T00:00:00.000Z' });
    const logError = vi.fn();
    const { w } = wiring({ projectId: () => projectId, logError, runsGraph: () => { throw new Error('boom'); } });
    await expect(w.backfillGraphPlacements()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith('karst: graph placement backfill failed', expect.any(Error));
    expect(getPlacement(store, t)).toBeNull();
  });
  it('leaves a direct ticket and a graph ticket without a run unrecorded', async () => {
    const projectId = upsertProject(store, { slug: 'gbf2' }).id;
    const direct = createTicket(store, { key: 'K-32', title: 'n', projectId }).id;
    const noRun = createTicket(store, { key: 'K-33', title: 'n', projectId }).id;
    store.db.prepare("UPDATE tickets SET approach = 'graph' WHERE id = ?").run(noRun);
    const info = vi.fn();
    const { w } = wiring({ projectId: () => projectId, runsGraph, info });
    await w.backfillGraphPlacements();
    expect(getPlacement(store, direct)).toBeNull();
    expect(getPlacement(store, noRun)).toBeNull();
    expect(info).not.toHaveBeenCalled();
  });
});

describe('makeSandboxWiring.backfillPlacements (D245)', () => {
  it('records listed sandboxes and host for the rest, once; a failed listing records nothing', async () => {
    const projectId = upsertProject(store, { slug: 'bf' }).id;
    const t = createTicket(store, { key: 'K-30', title: 'n', projectId }).id;
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const proc = fakeSbxProcess({ 'sbx ls': { code: 127, stderr: 'not found' } });
    const { w } = wiring({ proc, dockerProc, projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => projectId });
    await w.backfillPlacements();
    expect(getPlacement(store, t)).toBeNull();
    const ok = wiring({ proc: fakeSbxProcess({ 'sbx ls': { stdout: 'SANDBOX AGENT STATUS\n' } }), dockerProc, projectRoot: () => '/p/karst.yml', backendOn: () => true, projectId: () => projectId });
    await ok.w.backfillPlacements();
    expect(getPlacement(store, t)).toMatchObject({ backend: 'host' });
  });
});

describe('makeSandboxWiring placement transitions and backfill edges (D245)', () => {
  const ROOT = '/p/karst.yml';
  const mkDone = (merged: boolean) => {
    const t = createTicket(store, { key: merged ? 'K-40' : 'K-41', title: 'n' }).id;
    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id = ?").run(t);
    store.db.prepare('INSERT INTO prs (ticket_id, repo, number, status, merged_at) VALUES (?, ?, ?, ?, ?)').run(t, 'r', 1, merged ? 'merged' : 'open', merged ? '2026-01-01T00:00:00Z' : null);
    recordPlacement(store, t, { backend: 'sbx', core: 'claude', sandboxName: 'n', reason: null }, 'claude');
    return t;
  };
  it('done+merged: the verified removal records host, keeping core and session provider', async () => {
    const t = mkDone(true);
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'SANDBOX AGENT STATUS\n' } });
    const { w } = wiring({ proc, backendOn: () => true, projectRoot: () => ROOT, owned: new Set([t]) });
    w.onDone(t);
    await vi.waitFor(() => expect(getPlacement(store, t)).toEqual({ backend: 'host', core: 'claude', sandboxName: null, reason: 'sandbox removed' }));
    expect(getTicket(store, t).sessionProvider).toBe('claude');
  });
  it('done but not merged: the sandbox is only stopped, placement stays', async () => {
    const t = mkDone(false);
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: 'SANDBOX AGENT STATUS\n' } });
    const { w } = wiring({ proc, backendOn: () => true, projectRoot: () => ROOT, owned: new Set([t]) });
    w.onDone(t);
    await new Promise((r) => setTimeout(r, 20));
    expect(getPlacement(store, t)?.backend).toBe('sbx');
  });
  it('backfill: a listed sandbox is recorded with its name and logs the count; no project or no backend writes nothing', async () => {
    const projectId = upsertProject(store, { slug: 'bf2' }).id;
    const t = createTicket(store, { key: 'K-42', title: 'n', projectId }).id;
    const name = sbxName({ projectRoot: ROOT, ticketId: t, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude running\n` } });
    const dockerProc = Object.assign(fakeSbxProcess(), { pipe: vi.fn() });
    const info = vi.fn();
    await wiring({ proc, dockerProc, backendOn: () => true, projectRoot: () => ROOT, projectId: () => undefined, info }).w.backfillPlacements();
    await wiring({ proc, dockerProc, backendOn: () => false, projectRoot: () => ROOT, projectId: () => projectId, info }).w.backfillPlacements();
    expect(getPlacement(store, t)).toBeNull();
    await wiring({ proc, dockerProc, backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, info }).w.backfillPlacements();
    expect(getPlacement(store, t)).toMatchObject({ backend: 'sbx', core: 'claude', sandboxName: name });
    expect(info).toHaveBeenCalledWith(expect.stringMatching(/recorded placement for [1-9]\d* ticket/));
  });
});

describe('makeSandboxWiring hands its own process seams and worktree to every host step (D826)', () => {
  const ROOT_FILE = '/p/karst.yml';
  const docker = (answers: Parameters<typeof fakeSbxProcess>[0] = {}) => Object.assign(fakeSbxProcess(answers), { pipe: vi.fn(async () => ({ code: 0, stdout: '', stderr: '' })) as never });
  const lines = (p: ReturnType<typeof fakeSbxProcess>): string[] => p.calls.map((c) => [c.command, ...c.args].join(' '));
  const placeDocker = (): void => recordPlacement(store, id, { backend: 'docker', core: 'opencode2', sandboxName: 'x', reason: null }, 'opencode2');

  it('an ssh ticket with no worktree refuses with that reason', async () => {
    recordPlacement(store, id, fakeSshPlacement(id), 'claude');
    const ssh = fakeSshProcess();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => '/p', sshRunner: fakeSshRunnerDeps(ssh) });
    expect(await w.oomReport(id)).toBe(`ssh: ticket ${id} has no worktree`);
    expect(ssh.calls).toEqual([]);
  });

  it('orphan cleanup removes the sandbox of a ticket that no longer exists', async () => {
    const orphan = sbxName({ projectRoot: ROOT_FILE, ticketId: 999, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${orphan} claude ● running\n` } });
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const { w, choose } = wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, projectId: () => projectId, proc });
    choose.mockResolvedValue(REMOVE_ORPHANS as never);
    await w.cleanupOrphans();
    expect(lines(proc)).toContain(`sbx rm --force ${orphan}`);
  });

  it('ensureInSync of a docker ticket lists and syncs through the wiring docker seam', async () => {
    placeDocker();
    const dockerProc = docker();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, dockerProc });
    await w.ensureInSync(id);
    expect(dockerProc.calls.length).toBeGreaterThan(0);
  });

  it('the palette target lists the docker sandboxes through the wiring docker seam', async () => {
    const dockerProc = docker();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, dockerProc });
    await w.commandTarget(undefined, 'sync');
    expect(lines(dockerProc).some((l) => l.startsWith('docker ps'))).toBe(true);
  });

  it('dispose removes an sbx sandbox with the wiring sbx seam and a docker one with the docker seam', async () => {
    recordPlacement(store, id, { backend: 'sbx', core: 'claude', sandboxName: 'x', reason: null }, 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(id);
    const proc = fakeSbxProcess();
    await wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, proc, bridges: () => ({ dispose: vi.fn(async () => {}) }) }).w.dispose(id);
    expect(lines(proc).some((l) => l.startsWith('sbx rm'))).toBe(true);
    placeDocker();
    const dockerProc = docker();
    await wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, dockerProc, bridges: () => ({ dispose: vi.fn(async () => {}) }) }).w.dispose(id);
    expect(lines(dockerProc).some((l) => l.startsWith('docker rm'))).toBe(true);
  });

  it('hasSandbox of a docker ticket whose daemon cannot answer is the docker runner answer (false), not the ssh rule', async () => {
    placeDocker();
    const dockerProc = docker({ 'docker volume inspect': { code: 1, stderr: 'Cannot connect to the Docker daemon' } });
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, dockerProc });
    expect(await w.hasSandbox(id)).toBe(false);
  });

  it('a ticket with no project root and no worktree names its sandbox from the empty root', async () => {
    const name = sbxName({ projectRoot: '', ticketId: id, core: 'claude' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${name} claude running\n` } });
    const { w } = wiring({ projectRoot: () => undefined, proc });
    await w.stop(id);
    expect(proc.calls.some((c) => c.args.join(' ') === `stop ${name}`)).toBe(true);
  });

  it('ensureInSync without a launch runner reads the core from the listing, not the session provider', async () => {
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(id);
    const codex = sbxName({ projectRoot: ROOT_FILE, ticketId: id, core: 'codex' });
    const proc = fakeSbxProcess({ 'sbx ls': { stdout: `SANDBOX AGENT STATUS\n${codex} codex running\n` } });
    const info = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT_FILE, proc, info });
    await w.ensureInSync(id);
    expect(lines(proc).some((l) => l.includes(codex) && !l.startsWith('sbx ls'))).toBe(true);
  });
});

describe('makeSandboxWiring ssh lifecycle: palette, idle and recovery (D824)', () => {
  const ROOT = '/p';
  const nameOf = (ticketId: number): string => `${sshProjectPrefix(ROOT, FAKE_INSTALL_ID)}-${ticketId}-claude`;
  const dirs = (name: string | undefined, tmux = false): { stdout: string } => ({
    stdout: `__KARST_DIRS__\n${name ?? ''}\n__KARST_TMUX__\n${tmux && name !== undefined ? name : ''}\n`,
  });
  function liveSsh(opts: { ageMin?: number } = {}) {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const a = createTicket(store, { key: 'S-1', title: 'ssh ticket', projectId }).id;
    setSessionId(store, a, 's1', 'claude');
    recordPlacement(store, a, fakeSshPlacement(a), 'claude');
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r', 'feat/r')").run(a);
    if (opts.ageMin !== undefined) store.db.prepare(`UPDATE tickets SET updated_at = datetime('now', '-${opts.ageMin} minutes') WHERE id = ?`).run(a);
    return { projectId, a };
  }

  it('palette command target includes an ssh ticket listed on its remote', async () => {
    const { projectId, a } = liveSsh();
    const ssh = fakeSshProcess({ '/srv/karst': dirs(nameOf(a), true) });
    const pickTicket = vi.fn(async (picks: readonly { ticketId: number }[]) => picks[0]!.ticketId);
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, sshRunner: fakeSshRunnerDeps(ssh), pickTicket });
    await expect(w.commandTarget(undefined, 'dispose')).resolves.toBe(a);
    expect(pickTicket.mock.calls[0]![0]).toEqual([{ label: 'S-1', description: expect.stringContaining('ssh devbox claude (running)'), ticketId: a }]);
  });

  /** A trusted devbox whose ssh-strays.json forgets the workspace of ticket `a` (D830). */
  const forgottenDeps = (ssh: ReturnType<typeof fakeSshProcess>, a: number) => {
    const deps = fakeSshRunnerDeps(ssh);
    writeFileSync(join(deps.globalStorageDir, SSH_STRAYS_FILE), JSON.stringify([
      { remote: 'devbox', path: `${FAKE_REMOTE.remoteDir}/${nameOf(a)}`, ticketId: a, forgottenAt: '2026-01-02T03:04:05.000Z' },
    ]));
    return deps;
  };

  it('palette command target never offers a forgotten remote workspace (D830)', async () => {
    const { projectId, a } = liveSsh();
    const ssh = fakeSshProcess({ '/srv/karst': dirs(nameOf(a)) });
    const pickTicket = vi.fn(async () => a);
    const { w, notify } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, sshRunner: forgottenDeps(ssh, a), pickTicket });
    await expect(w.commandTarget(undefined, 'remove')).resolves.toBeUndefined();
    expect(pickTicket).not.toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalledWith('No ticket in this project has a sandbox to remove.');
  });

  it('palette Remove of a forgotten remote workspace refuses and runs no ssh (D830 Delete owns it)', async () => {
    const { projectId, a } = liveSsh();
    const ssh = fakeSshProcess({});
    const bridges = { dispose: vi.fn(async () => {}) };
    const { w, notify } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      sshRunner: forgottenDeps(ssh, a), bridges: () => bridges as never,
    });
    await w.dispose(a);
    expect(notify.error).toHaveBeenCalledWith(`The remote workspace of T${a} · S-1 "ssh ticket" is forgotten. Delete it from the ticket.`);
    expect(ssh.calls).toEqual([]);
    expect(bridges.dispose).not.toHaveBeenCalled();
  });

  /** Dispose through the palette and return the forgotten-workspace refusals it showed. */
  const forgottenRefusals = async (a: number, projectId: number, sshRunner: SandboxWiringInput['sshRunner']) => {
    const bridges = { dispose: vi.fn(async () => {}) };
    const { w, notify } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      ...(sshRunner === undefined ? {} : { sshRunner }), bridges: () => bridges as never,
    });
    await w.dispose(a);
    return notify.error.mock.calls.map((c: unknown[]) => String(c[0])).filter((m) => m.includes('is forgotten'));
  };

  it('palette Remove goes on when the stray records name another remote or another workspace', async () => {
    const { projectId, a } = liveSsh();
    const deps = fakeSshRunnerDeps(fakeSshProcess({}));
    writeFileSync(join(deps.globalStorageDir, SSH_STRAYS_FILE), JSON.stringify([
      { remote: 'other', path: `${FAKE_REMOTE.remoteDir}/${nameOf(a)}`, ticketId: a, forgottenAt: '2026-01-02T03:04:05.000Z' },
      { remote: 'devbox', path: `${FAKE_REMOTE.remoteDir}/${nameOf(a)}-old`, ticketId: a, forgottenAt: '2026-01-02T03:04:05.000Z' },
    ]));
    await expect(forgottenRefusals(a, projectId, deps)).resolves.toEqual([]);
  });

  it('palette Remove of an ssh placement reads no stray record with no ssh runner or no declared remotes', async () => {
    const { projectId, a } = liveSsh();
    await expect(forgottenRefusals(a, projectId, undefined)).resolves.toEqual([]);
    const undeclared = fakeSshRunnerDeps(fakeSshProcess({}), { remotes: () => undefined });
    writeFileSync(join(undeclared.globalStorageDir, SSH_STRAYS_FILE), JSON.stringify([
      { remote: 'devbox', path: `${FAKE_REMOTE.remoteDir}/${nameOf(a)}`, ticketId: a, forgottenAt: '2026-01-02T03:04:05.000Z' },
    ]));
    await expect(forgottenRefusals(a, projectId, undeclared)).resolves.toEqual([]);
  });

  it('palette Remove refuses a stray record that names the bare workspace or a remoteDir with trailing slashes (D830)', async () => {
    const { projectId, a } = liveSsh();
    const refusal = `The remote workspace of T${a} · S-1 "ssh ticket" is forgotten. Delete it from the ticket.`;
    const bare = fakeSshRunnerDeps(fakeSshProcess({}));
    writeFileSync(join(bare.globalStorageDir, SSH_STRAYS_FILE), JSON.stringify([
      { remote: 'devbox', path: nameOf(a), ticketId: a, forgottenAt: '2026-01-02T03:04:05.000Z' },
    ]));
    await expect(forgottenRefusals(a, projectId, bare)).resolves.toEqual([refusal]);
    const slashed = fakeSshRunnerDeps(fakeSshProcess({}), { remotes: () => ({ devbox: { ...FAKE_REMOTE, remoteDir: `${FAKE_REMOTE.remoteDir}//` } }) });
    writeFileSync(join(slashed.globalStorageDir, SSH_STRAYS_FILE), JSON.stringify([
      { remote: 'devbox', path: `${FAKE_REMOTE.remoteDir}/${nameOf(a)}`, ticketId: a, forgottenAt: '2026-01-02T03:04:05.000Z' },
    ]));
    await expect(forgottenRefusals(a, projectId, slashed)).resolves.toEqual([refusal]);
  });

  it('palette Remove of a ticket with no ssh placement reads no stray record', async () => {
    const { projectId } = liveSsh();
    const b = createTicket(store, { key: 'S-2', title: 'host ticket', projectId }).id;
    store.db.prepare("INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, 'r', '/wt/r2', 'feat/r2')").run(b);
    await expect(forgottenRefusals(b, projectId, fakeSshRunnerDeps(fakeSshProcess({})))).resolves.toEqual([]);
  });

  it('an idle ssh workspace is stopped by its own ssh runner; the stop waits while a gate runs (T1008)', async () => {
    const { projectId, a } = liveSsh({ ageMin: 121 });
    const gate = { on: true };
    const ssh = fakeSshProcess({
      'karst-ssh-probe': { code: 0 }, '/srv/karst': dirs(nameOf(a), true),
      'karst-ssh-thin-bundle': { code: 1 }, 'karst-ssh-stop': { code: 0 },
    });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]), sessionOpen: () => false,
      sshRunner: fakeSshRunnerDeps(ssh, { host: fakeSbxProcess() }), gateRunning: () => gate.on,
    });
    await expect(w.idleSweep()).resolves.toBe(0);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('karst-ssh-stop'))).toBe(false);
    gate.on = false;
    await expect(w.idleSweep()).resolves.toBe(1);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('karst-ssh-stop'))).toBe(true);
  });

  it('an unconfirmed ssh remote makes zero ssh calls at reconcile and keeps the session', async () => {
    const { projectId, a } = liveSsh();
    const ssh = fakeSshProcess();
    const info = vi.fn();
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      sshRunner: fakeSshRunnerDeps(ssh, { globalStorageDir: fakeTrustDir({}) }), info,
    });
    await w.reconcile();
    expect([ssh.calls, ssh.stdinCalls, ssh.pipes, ssh.streams]).toEqual([[], [], [], []]);
    expect(getTicket(store, a).sessionId).toBe('s1');
    expect(info).toHaveBeenCalledWith('karst: sandbox listing: ssh devbox: ssh remote devbox not confirmed');
  });

  it('a missing workspace on a listed remote drops the session; a failed listing changes nothing', async () => {
    const { projectId, a } = liveSsh();
    const info = vi.fn();
    const gone = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      sshRunner: fakeSshRunnerDeps(fakeSshProcess({ '/srv/karst': dirs(undefined) })), info,
    });
    await gone.w.reconcile();
    expect(getTicket(store, a).sessionId).toBeNull();
    expect(info).toHaveBeenCalledWith(`karst: sandbox(es) missing for ticket(s) ${a}: next open starts a fresh session`);

    setSessionId(store, a, 's1', 'claude');
    const down = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      sshRunner: fakeSshRunnerDeps(fakeSshProcess({ '/srv/karst': { code: 255, transport: true, stderr: 'connection refused' } })),
    });
    await down.w.reconcile();
    expect(getTicket(store, a).sessionId).toBe('s1');
  });

  it('a placement on a remote that karst.yml no longer declares keeps its session (D824: never listed, so unknown)', async () => {
    const { projectId, a } = liveSsh();
    recordPlacement(store, a, { ...fakeSshPlacement(a), sandboxName: `oldbox/${nameOf(a)}` }, 'claude');
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      sshRunner: fakeSshRunnerDeps(fakeSshProcess({ '/srv/karst': dirs(undefined) })),
    });
    await w.reconcile();
    expect(getTicket(store, a).sessionId).toBe('s1');
  });

  it('an ssh placement with no ssh runner keeps its session (no remote was listed)', async () => {
    const { projectId, a } = liveSsh();
    const logError = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]), logError });
    await w.reconcile();
    expect(getTicket(store, a).sessionId).toBe('s1');
    expect(logError).not.toHaveBeenCalled();
  });

  it('an ssh placement when karst.yml declares no remotes keeps its session and logs no error', async () => {
    const { projectId, a } = liveSsh();
    const logError = vi.fn();
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]), logError,
      sshRunner: fakeSshRunnerDeps(fakeSshProcess({}), { remotes: () => undefined }),
    });
    await w.reconcile();
    expect(getTicket(store, a).sessionId).toBe('s1');
    expect(logError).not.toHaveBeenCalled();
  });

  it('the stray sweep reports a remote half-made workspace without removing it', async () => {
    const { projectId, a } = liveSsh();
    const prefix = sshProjectPrefix(ROOT, FAKE_INSTALL_ID);
    const ssh = fakeSshProcess({
      '/srv/karst': dirs(nameOf(a), true),
      'karst-ssh-strays': { stdout: `__KARST_STRAY_DIRS__\n${prefix}-8-codex\n${nameOf(a)}\n__KARST_STRAY_ASSETS__\n` },
    });
    const info = vi.fn();
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      sshRunner: fakeSshRunnerDeps(ssh, { controlDir: mkdtempSync(join(tmpdir(), 'karst-wiring-control-')) }), info,
    });
    await w.reconcile();
    expect(info).toHaveBeenCalledWith(`karst: ssh devbox: half-made remote workspace /srv/karst/${prefix}-8-codex`);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('rm -rf'))).toBe(false);
  });

  it('cleanupForeignRemote offers a foreign dir through the wiring multi-select', async () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const foreign = 'karst-aaaaaaaa-1-claude';
    const ssh = fakeSshProcess({ 'karst-ssh-foreign-list': { stdout: `${foreign}\t1799900000\t1024\t2026-11-01T10:00:00+00:00\t0\tno\n` } });
    const pickForeign = vi.fn(async (_items: readonly { label: string }[]) => undefined);
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId,
      sshRunner: fakeSshRunnerDeps(ssh, { controlDir: mkdtempSync(join(tmpdir(), 'karst-wiring-control-')) }), pickForeign,
    });
    await w.cleanupForeignRemote();
    expect((pickForeign.mock.calls[0]![0] as readonly { label: string }[]).map((i) => i.label)).toEqual([`devbox: /srv/karst/${foreign}`]);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('foreign-remove'))).toBe(false);
  });

  it('hard delete (beforeArchive) is cancelled when the ssh workspace cannot be removed', async () => {
    const { projectId, a } = liveSsh();
    const headKey = 'git -C /wt/r rev-parse --verify --quiet refs/karst/sandbox/feat/r^{commit}';
    const ssh = fakeSshProcess({ 'karst-ssh-probe': { code: 0 } });
    const { w } = wiring({
      backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, owned: new Set([a]),
      // The head is unreadable: the pre-remove sync refuses, so the user is asked and cancels by default.
      sshRunner: fakeSshRunnerDeps(ssh, { host: fakeSbxProcess({ [headKey]: { code: 1 } }) }),
    });
    await expect(w.beforeArchive(a)).resolves.toBe(false);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes('karst-ssh-dispose'))).toBe(false);
  });
});

describe('makeSandboxWiring ssh deps: stray sweep, foreign cleanup and the listing core', () => {
  const ROOT = '/p';
  const FOREIGN = 'karst-aaaaaaaa-1-claude';
  const FOREIGN_ROW = `${FOREIGN}\t1799900000\t1024\t2026-11-01T10:00:00+00:00\t0\tno\n`;
  const marked = (ssh: FakeSshProcess, marker: string) => ssh.calls.filter((c) => (c.args.at(-1) ?? '').includes(marker));
  const controlDir = (): string => mkdtempSync(join(tmpdir(), 'karst-wiring-control-'));
  const project = (): number => upsertProject(store, { slug: 'p' }).id;

  it('the listing that resolves an unplaced ticket core also lists the ssh remotes', async () => {
    const ssh = fakeSshProcess();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: controlDir() }) });
    await w.ensureInSync(id);
    expect(marked(ssh, '/srv/karst')).toHaveLength(1);
  });

  it.each([
    ['declares no remotes', { remotes: () => undefined }],
    ['has no install id', { installId: () => undefined }],
  ])('the stray sweep makes no remote stray call when the ssh runner %s', async (_label, over) => {
    const projectId = project();
    const ssh = fakeSshProcess();
    const logError = vi.fn();
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, logError, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: controlDir(), ...over }) });
    await expect(w.reconcile()).resolves.toBeUndefined();
    expect(marked(ssh, 'karst-ssh-strays')).toEqual([]);
    expect(logError).not.toHaveBeenCalled();
  });

  it('the stray sweep uses the control dir of the ssh runner', async () => {
    const projectId = project();
    const dir = controlDir();
    const ssh = fakeSshProcess({ 'karst-ssh-strays': { stdout: '__KARST_STRAY_DIRS__\n__KARST_STRAY_ASSETS__\n' } });
    const { w } = wiring({ backendOn: () => true, projectRoot: () => ROOT, projectId: () => projectId, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: dir }) });
    await w.reconcile();
    const strays = marked(ssh, 'karst-ssh-strays');
    expect(strays).toHaveLength(1);
    expect(strays[0]!.args).toContain(`ControlPath=${sshControlPath(dir)}`);
  });

  it('cleanupForeignRemote with no project does nothing', async () => {
    const ssh = fakeSshProcess({ 'karst-ssh-foreign-list': { stdout: FOREIGN_ROW } });
    const pickForeign = vi.fn(async () => undefined);
    const { w, notify } = wiring({ backendOn: () => true, projectRoot: () => ROOT, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: controlDir() }), pickForeign });
    await w.cleanupForeignRemote();
    expect(ssh.calls).toEqual([]);
    expect(pickForeign).not.toHaveBeenCalled();
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('cleanupForeignRemote with no project root says there is no backend', async () => {
    const projectId = project();
    const ssh = fakeSshProcess({ 'karst-ssh-foreign-list': { stdout: FOREIGN_ROW } });
    const pickForeign = vi.fn(async () => undefined);
    const { w, notify } = wiring({ projectRoot: () => undefined, projectId: () => projectId, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: controlDir() }), pickForeign });
    await w.cleanupForeignRemote();
    expect(notify.info).toHaveBeenCalledWith('This project has no sandbox backend. Set one in the Settings page.');
    expect(ssh.calls).toEqual([]);
    expect(pickForeign).not.toHaveBeenCalled();
  });

  it('cleanupForeignRemote with no picker makes no ssh call', async () => {
    const projectId = project();
    const ssh = fakeSshProcess({ 'karst-ssh-foreign-list': { stdout: FOREIGN_ROW } });
    const { w, notify } = wiring({ projectRoot: () => ROOT, projectId: () => projectId, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: controlDir() }) });
    await w.cleanupForeignRemote();
    expect(ssh.calls).toEqual([]);
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('cleanupForeignRemote with no ssh runner says the project declares no remotes', async () => {
    const projectId = project();
    const pickForeign = vi.fn(async () => undefined);
    const { w, notify } = wiring({ projectRoot: () => ROOT, projectId: () => projectId, pickForeign });
    await expect(w.cleanupForeignRemote()).resolves.toBeUndefined();
    expect(notify.info).toHaveBeenCalledWith('This project declares no ssh remotes.');
    expect(pickForeign).not.toHaveBeenCalled();
  });

  it('cleanupForeignRemote lists with the control dir of the ssh runner and logs each removal', async () => {
    const projectId = project();
    const dir = controlDir();
    const ssh = fakeSshProcess({
      'karst-ssh-foreign-list': { stdout: FOREIGN_ROW }, 'tmux kill-session': { code: 0 }, 'karst-ssh-foreign-remove': { code: 0 },
    });
    const debug = vi.fn();
    const { w } = wiring({
      projectRoot: () => ROOT, projectId: () => projectId, sshRunner: fakeSshRunnerDeps(ssh, { controlDir: dir }), debug,
      pickForeign: vi.fn(async () => [`devbox\u0000${FOREIGN}`]), choose: vi.fn(async () => REMOVE_FOREIGN),
    });
    await w.cleanupForeignRemote();
    const list = marked(ssh, 'karst-ssh-foreign-list');
    expect(list).toHaveLength(1);
    expect(list[0]!.args).toContain(`ControlPath=${sshControlPath(dir)}`);
    expect(debug).toHaveBeenCalledWith(`[ssh devbox] removed foreign workspace /srv/karst/${FOREIGN}`);
  });
});

describe('makeSandboxWiring.forgetRemoteWorkspace binds the window seams (D830)', () => {
  const forgetOp = vi.mocked(forgetRemoteWorkspaceOp);
  /** Run Forget with a stubbed op and return the deps and target the wiring handed to it. */
  async function forgetDeps(over: Partial<SandboxWiringInput> = {}) {
    const { w, notify, choose } = wiring(over);
    forgetOp.mockResolvedValueOnce(true);
    await w.forgetRemoteWorkspace(id);
    const [deps, t] = forgetOp.mock.calls.at(-1)!;
    return { w, deps, t, notify, choose };
  }

  it('hands the lifecycle deps, the sync track and the target of the ticket', async () => {
    const { deps, t, notify, choose } = await forgetDeps();
    expect(deps).toMatchObject({ notify, choose, projectRoot: '/p/karst.yml' });
    expect(typeof deps.onRewritten).toBe('function');
    expect(typeof deps.conflictBaseRef).toBe('function');
    expect(t.ticketId).toBe(id);
  });

  it('with an ssh runner: remotes and trust dir come from it; without one they are undefined', async () => {
    const sshRunner = fakeSshRunnerDeps(fakeSshProcess());
    const withSsh = (await forgetDeps({ sshRunner })).deps.forget;
    expect(withSsh.remotes()).toEqual({ devbox: FAKE_REMOTE });
    expect(withSsh.trustDir()).toBe(sshRunner.globalStorageDir);
    const none = (await forgetDeps()).deps.forget;
    expect(none.remotes()).toBeUndefined();
    expect(none.trustDir()).toBeUndefined();
    expect(none.dropPendingStop).toBeUndefined();
    expect(none.confirmRemote).toBeUndefined();
    await expect(none.closeTunnels!('devbox', 'n', id)).resolves.toBeUndefined();
  });

  it('roundRunning is true only when the driver says true', async () => {
    expect((await forgetDeps({ driverRunning: (t) => t === id })).deps.forget.roundRunning!(id)).toBe(true);
    expect((await forgetDeps({ driverRunning: () => false })).deps.forget.roundRunning!(id)).toBe(false);
    expect((await forgetDeps()).deps.forget.roundRunning!(id)).toBe(false);
  });

  it('clearPlacement and clearSession write the store; stopBridgeForwarder stops the ticket forwarder', async () => {
    recordPlacement(store, id, fakeSshPlacement(id), 'claude');
    const { forget } = (await forgetDeps()).deps;
    forget.clearPlacement(id);
    expect(getPlacement(store, id)).toBeNull();
    forget.clearSession(id);
    expect(getTicket(store, id).sessionId).toBeNull();
    const stop = vi.mocked(stopSshBridgeForwarder);
    stop.mockClear();
    await forget.stopBridgeForwarder!(id);
    expect(stop).toHaveBeenCalledWith(id);
  });

  it('closeTunnels closes the sandbox tunnels, then releases the ticket on its remote', async () => {
    const calls: string[] = [];
    const tunnels = {
      closeSandbox: vi.fn(async (name: string) => { calls.push(`close ${name}`); }),
      releaseTicket: vi.fn(async (remote: string, t: number) => { calls.push(`release ${remote} ${String(t)}`); }),
    };
    const { forget } = (await forgetDeps({ sshRunner: fakeSshRunnerDeps(fakeSshProcess(), { tunnels: tunnels as never }) })).deps;
    await forget.closeTunnels!('devbox', 'box-1', id);
    expect(calls).toEqual(['close box-1', `release devbox ${String(id)}`]);
    const { tunnels: _unused, ...noTunnels } = fakeSshRunnerDeps(fakeSshProcess());
    const bare = (await forgetDeps({ sshRunner: noTunnels })).deps.forget;
    await expect(bare.closeTunnels!('devbox', 'box-1', id)).resolves.toBeUndefined();
  });

  it('dropPendingStop forwards the trust dir, the entry and the debug sink', async () => {
    const debug = vi.fn();
    const sshRunner = fakeSshRunnerDeps(fakeSshProcess());
    const drop = vi.mocked(dropPendingStop);
    drop.mockResolvedValueOnce(undefined);
    await (await forgetDeps({ sshRunner, debug })).deps.forget.dropPendingStop!(id, 'box-1');
    expect(drop.mock.calls.at(-1)).toEqual([sshRunner.globalStorageDir, { ticketId: id, sandboxName: 'box-1' }, debug]);
  });

  it('confirmRemote asks with message and detail, allows only on "Allow", and warns through notify', async () => {
    const sshRunner = fakeSshRunnerDeps(fakeSshProcess());
    const choose = vi.fn(async () => 'Allow' as string | undefined);
    const confirm = vi.mocked(confirmRemoteTrust);
    confirm.mockResolvedValueOnce(true);
    const { deps, notify } = await forgetDeps({ sshRunner, choose });
    await deps.forget.confirmRemote!('devbox', FAKE_REMOTE);
    const [cdeps, remote] = confirm.mock.calls.at(-1)!;
    expect(remote).toEqual({ name: 'devbox', def: FAKE_REMOTE });
    expect(cdeps.storageDir).toBe(sshRunner.globalStorageDir);
    await expect(cdeps.confirm('Trust devbox?', 'host vm')).resolves.toBe(true);
    expect(choose).toHaveBeenLastCalledWith('Trust devbox?\nhost vm', ['Allow']);
    choose.mockResolvedValueOnce(undefined);
    await expect(cdeps.confirm('m', 'd')).resolves.toBe(false);
    cdeps.warn!('bad trust file');
    expect(notify.warn).toHaveBeenCalledWith('bad trust file');
  });

  it('effectiveBackend prefers the injected reader', async () => {
    const { forget } = (await forgetDeps({ effectiveBackendOf: () => 'ssh:devbox', projectBackendOf: () => 'sbx' })).deps;
    expect(forget.effectiveBackend(id)).toBe('ssh:devbox');
  });

  it('effectiveBackend falls back to the project backend of the session core, then the agent core, then claude', async () => {
    const projectBackendOf = vi.fn(() => 'sbx' as const);
    const { forget } = (await forgetDeps({ projectBackendOf, sshRunner: fakeSshRunnerDeps(fakeSshProcess()) })).deps;
    store.db.prepare("UPDATE tickets SET session_provider = 'codex', agent_provider = 'opencode' WHERE id = ?").run(id);
    expect(forget.effectiveBackend(id)).toBe('sbx');
    expect(projectBackendOf).toHaveBeenLastCalledWith('codex');
    store.db.prepare('UPDATE tickets SET session_provider = NULL WHERE id = ?').run(id);
    forget.effectiveBackend(id);
    expect(projectBackendOf).toHaveBeenLastCalledWith('opencode');
    store.db.prepare('UPDATE tickets SET agent_provider = NULL WHERE id = ?').run(id);
    forget.effectiveBackend(id);
    expect(projectBackendOf).toHaveBeenLastCalledWith('claude');
  });

  it('effectiveBackend is host with no project reader and no ssh runner', async () => {
    expect((await forgetDeps()).deps.forget.effectiveBackend(id)).toBe('host');
  });

  it('keeps one probe memory per window across Forget calls', async () => {
    const { w } = await forgetDeps();
    const first = forgetOp.mock.calls.at(-1)![0].forget.probeMemory;
    forgetOp.mockResolvedValueOnce(true);
    await w.forgetRemoteWorkspace(id);
    expect(first).toBeDefined();
    expect(forgetOp.mock.calls.at(-1)![0].forget.probeMemory).toBe(first);
  });
});

describe('makeSandboxWiring.returningStrays binds the window seams (D830 step 5d)', () => {
  const returnOp = vi.mocked(returningStraysOp);
  async function strayDeps(over: Partial<SandboxWiringInput> = {}) {
    const { w, notify, choose } = wiring(over);
    returnOp.mockResolvedValueOnce(3);
    await expect(w.returningStrays()).resolves.toBe(3);
    return { deps: returnOp.mock.calls.at(-1)![0], notify, choose };
  }

  it('with an ssh runner, debug and clock: every field comes from them', async () => {
    const ssh = fakeSshProcess();
    const host = fakeSbxProcess();
    const sshRunner = fakeSshRunnerDeps(ssh, { host, controlDir: '/tmp/ctl/' });
    const debug = vi.fn();
    const now = (): number => 42;
    const { deps, notify, choose } = await strayDeps({ sshRunner, debug, now });
    expect(deps).toMatchObject({
      projectRoot: '/p/karst.yml', trustDir: sshRunner.globalStorageDir, controlDir: '/tmp/ctl/',
      sshRunnerDeps: sshRunner, choose, notify, debug, now,
    });
    expect(deps.ssh).toBe(ssh);
    expect(deps.host).toBe(host);
    expect(deps.remotes()).toEqual({ devbox: FAKE_REMOTE });
    expect(deps.installId()).toBe(FAKE_INSTALL_ID);
  });

  it('with no ssh runner and no project root: empty dirs, node processes, and no optional fields', async () => {
    const { deps } = await strayDeps({ projectRoot: () => undefined });
    expect(deps.projectRoot).toBe('');
    expect(deps.trustDir).toBe('');
    expect(deps.remotes()).toBeUndefined();
    expect(deps.installId()).toBeUndefined();
    expect(deps.ssh).toBe(NODE_SSH_PROCESS);
    expect(deps.host).toBe(NODE_SBX_PROCESS);
    expect(Object.keys(deps).filter((k) => ['controlDir', 'sshRunnerDeps', 'debug', 'now'].includes(k))).toEqual([]);
  });

  it('an ssh runner with no control dir passes no controlDir', async () => {
    const { controlDir: _unused, ...sshRunner } = fakeSshRunnerDeps(fakeSshProcess());
    const { deps } = await strayDeps({ sshRunner });
    expect('controlDir' in deps).toBe(false);
    expect(deps.sshRunnerDeps).toBe(sshRunner);
  });

  it('liveWorkspaceNames lists the recorded ssh workspaces only', async () => {
    const b = createTicket(store, { key: 'K-2', title: 'b' }).id;
    const c = createTicket(store, { key: 'K-3', title: 'c' }).id;
    const set = store.db.prepare('UPDATE tickets SET placement_backend = ?, placement_sandbox = ? WHERE id = ?');
    set.run('ssh', 'devbox/box-a', id);
    set.run('ssh', null, b);
    set.run('sbx', 'box-c', c);
    const { deps } = await strayDeps();
    expect(deps.liveWorkspaceNames()).toEqual(['devbox/box-a']);
  });
});

describe('makeSandboxWiring forgetAvailability (D830 step 6, the dashboard Forget)', () => {
  const DOWN = { '# karst-ssh-probe': { code: 255, transport: true } } as const;
  const REASON = "ssh remote 'devbox' did not answer in two probes at least 30 s apart";

  const setup = (over: Partial<SandboxWiringInput> = {}) => {
    recordPlacement(store, id, fakeSshPlacement(id), 'claude');
    const ssh = fakeSshProcess(DOWN);
    let clock = 1_000;
    const { w } = wiring({ backendOn: () => true, projectRoot: () => '/p', sshRunner: fakeSshRunnerDeps(ssh), now: () => clock, ...over });
    return { w, ssh, tick: (ms: number) => { clock += ms; } };
  };

  it('offers Forget after two failed background probes 30 s apart, and re-pushes the dashboard', async () => {
    const onShellChange = vi.fn();
    const { w, ssh, tick } = setup({ onShellChange });
    expect(w.forgetAvailability(id)).toBeUndefined();
    await vi.waitFor(() => expect(ssh.calls).toHaveLength(1));
    tick(FORGET_UNREACHABLE_MS);
    w.forgetAvailability(id);
    await vi.waitFor(() => expect(onShellChange).toHaveBeenCalledWith(id));
    expect(w.forgetAvailability(id)).toEqual({ available: true, reason: REASON });
  });

  it('a throw of the dashboard re-push goes to debug', async () => {
    const debug = vi.fn();
    const { w, ssh, tick } = setup({ onShellChange: () => { throw new Error('push failed'); }, debug });
    w.forgetAvailability(id);
    await vi.waitFor(() => expect(ssh.calls).toHaveLength(1));
    tick(FORGET_UNREACHABLE_MS);
    w.forgetAvailability(id);
    await vi.waitFor(() => expect(debug).toHaveBeenCalledWith(`forget probe of ticket ${String(id)} failed: push failed`));
  });

  it('with no re-push seam, a qualified ticket is still offered and nothing fails', async () => {
    const debug = vi.fn();
    const { w, ssh, tick } = setup({ debug });
    w.forgetAvailability(id);
    await vi.waitFor(() => expect(ssh.calls).toHaveLength(1));
    tick(FORGET_UNREACHABLE_MS);
    w.forgetAvailability(id);
    await vi.waitFor(() => expect(w.forgetAvailability(id)).toEqual({ available: true, reason: REASON }));
    expect(debug.mock.calls.filter(([m]) => String(m).startsWith('forget probe'))).toEqual([]);
  });
});
