import type { SbxOauthGrants } from '../../agent/sbx/sbxOauthGuest.js';
import type { SbxGrantReleaser } from './sbxLaunchOauth.js';
import { findRemoteStrays, findStrays, removeStrays, describeRemoteStrays } from './sandboxStrays.js';
import { NODE_DOCKER_PROCESS } from '../../agent/docker/dockerProcess.js';
import { NODE_SSH_PROCESS } from '../../agent/ssh/sshProcess.js';
import { stopSshBridgeForwarder } from '../../agent/ssh/sshBridge.js';
import { readSshStrays, dropSshStray } from '../../agent/ssh/sshStrays.js';
import { cleanupForeignRemoteOp, type ForeignPickItem } from './sandboxForeignOps.js';
import { createSandboxSessionEnder } from './sandboxSessionEnd.js';
import { readClonedWorktree } from '../../agent/clonedWorktree.js';
import type { Store } from '../../store/db.js';
import { parseDbTimeMs } from '../../doctor/applyFixes.js';
import { STUCK_IDLE_MINUTES } from '../../doctor/stuckCheck.js';
import { stageBlock } from '../../store/stageBlocks.js';
import { resumeBlockedStage } from '../../workflow/stageResume.js';
import { getTicket, listTickets, setSessionId } from '../../store/tickets.js';
import type { AgentProvider, AgentBackend } from '../../manifest/types.js';
import { effectiveTicketBackend } from '../../agent/effectiveBackend.js';
import { clearPlacement, backfillGraphPlacement, backfillPlacement, getPlacement, recordPlacement, recordPlacementIfAbsent, GRAPH_RUN_PLACEMENT, type TicketPlacement } from '../../store/placement.js';
import { listWorktreesByTicket } from '../../store/dashboard.js';
import { doneMergedTicketIds, isDoneMerged } from '../../store/doneMerged.js';
import { listMergeChecksByTicket } from '../../store/mergeChecks.js';
import type { SbxProcess } from '../../agent/sbx/sbxProcess.js';
import { NODE_SBX_PROCESS } from '../../agent/sbx/sbxProcess.js';
import type { DockerProcess } from '../../agent/docker/dockerProcess.js';
import type { Notify } from './notify.js';
import { ticketToastLabel } from '../ticketToastLabel.js';
import { rebuildSandboxOp, disposeSandboxOp, ensureSandboxInSync, ensureSandboxSynced, probeOf, sandboxRunnerFor, stashSandboxAndUpdate, syncSandboxOp, type SandboxSyncTarget } from './sandboxSyncOps.js';
import type { SessionRunner } from '../../agent/sessionRunner.js';
import type { SshRunnerDeps } from './sshRunnerFor.js';
import type { SandboxInventory } from '../../agent/sandboxInventory.js';
import { pickTicketSandbox } from '../../agent/sandboxLookup.js';
import type { QueuedMarker } from '../../agent/bridge/markerFlow.js';
import { diffSandboxOp } from './sandboxDiffOp.js';
import { createForgetAvailability } from './forgetAvailability.js';
import { createShellAvailabilityCache, openSandboxShellOp, sandboxShellAvailability, type ShellTerminalSpec } from './sandboxShellOp.js';
import { carrySandboxOp } from './sandboxCarryOp.js';
import { recreateSandboxNoSync, sandboxHasUnsynced } from './sandboxRebaseOps.js';
import { runSandboxReconcile } from './bootSweeps.js';
import { sshPlacementTarget } from './sshPlacementOps.js';
import { sshBridgeWorkspace } from './sshBridgeOps.js';
import { repairHostSessions } from './hostSessionRepair.js';
import { confirmRemoteTrust } from './sshTrustOps.js';
import { returningStraysOp } from './sshStrayReturnOps.js';
import { dropPendingStop } from '../../agent/ssh/sshPending.js';
import { remoteConfirmDetail, remoteConfirmMessage } from '../../agent/ssh/remoteTrust.js';
import {
  sandboxKindOfCore, cleanupOrphansOp, depsForListedBox, listingFailedFor, idleSandboxes, inventoryOf, onDoneOp, removeDoneMergedSandboxes, removeSandboxGuarded, stopSandboxOp, switchProviderOp, forgetRemoteWorkspaceOp, newForgetProbeMemory, type BackendKind, type Choose, type SandboxLifecycleDeps,
} from './sandboxLifecycleOps.js';

export interface SandboxWiringInput {
  readonly store: Store;
  readonly notify: Notify;
  readonly choose: Choose;
  /** `undefined` = no sandbox backend configured: every hook is a no-op. */
  readonly projectRoot: () => string | undefined;
  readonly backendOn: () => boolean;
  readonly projectId: () => number | undefined;
  readonly owned: ReadonlySet<number>;
  readonly bridges: () => {
    dispose(ticketId: number): Promise<void>;
    detach?(ticketId: number): Promise<void>;
    retryPending?(ticketId: number): Promise<void>;
    markerStatus?(ticketId: number): QueuedMarker | undefined;
  } | undefined;
  readonly openSyncDiff: (ticketId: number) => Promise<void>;
  /** Opens a unified diff in a read-only editor. */
  readonly showDiff: (title: string, diff: string) => Promise<void>;
  readonly debug?: (m: string) => void;
  /** The sbx proxy grants (@arch:AC-51): every removal path revokes the key of the sandbox it removes. */
  readonly sbxOauth?: () => { readonly grants: SbxOauthGrants; readonly releaseGrant: SbxGrantReleaser } | undefined;
  /** The sbx memory ceiling a new sandbox gets (`resolveSbxMemory`); names the limit in an OOM report. */
  readonly sbxMemory?: () => string | undefined;
  readonly info: (m: string) => void;
  readonly logError: (m: string, err: unknown) => void;
  /** A ticket's terminal/session is open (never stopped under it). */
  readonly sessionOpen: (ticketId: number) => boolean;
  /** Quick pick over this project's sandboxed tickets (Command Palette); `undefined` = dismissed. */
  readonly pickTicket?: (picks: readonly { label: string; description: string; ticketId: number }[], placeHolder: string) => Promise<number | undefined>;
  /** Multi-select quick pick for the foreign remote workspaces; `undefined` = dismissed, nothing preselected. */
  readonly pickForeign?: (items: readonly ForeignPickItem[], placeHolder: string) => Promise<readonly string[] | undefined>;
  /** Every listing the boot reconcile reads (after a reload the in-memory ticket→core cache is empty). */
  readonly onInventory?: (inventory: SandboxInventory) => void;
  /** Test seams; default to the real async spawns and clock. */
  readonly now?: () => number;
  readonly setInterval?: (fn: () => void, ms: number) => { dispose(): void };
  readonly proc?: SbxProcess;
  readonly dockerProc?: DockerProcess;
  /** The host-side bridge dir of a ticket (sbx hands the host's bundle through its `xfer/`, F8). */
  readonly bridgeDirOf?: (ticketId: number) => string | undefined;
  /** The ticket's current launch generation (ends an accepted sandbox session, arch:AC-37). */
  readonly launchIdFor?: (ticketId: number) => string | undefined;
  /** Whether a ticket's approach runs a graph: the startup backfill records the host placement its graph run leaves (T1286). */
  readonly runsGraph?: (approachId: string | null) => boolean;
  /** True while the stage driver runs a gate for the ticket; the session ender never stops the sandbox then. */
  readonly gateRunning?: (ticketId: number) => boolean;
  /** Reopen a ticket's sandbox session (after "Carry sandbox commits" recreated the clone). */
  readonly reopen?: (ticketId: number) => Promise<void>;
  /** Creates and shows an integrated terminal (the VS Code binding for "Open shell in sandbox"). */
  readonly openTerminal?: (spec: ShellTerminalSpec) => void;
  /** A shell probe changed a ticket's availability: re-push its dashboard state. */
  readonly onShellChange?: (ticketId: number) => void;
  /** Drives the ticket on after a successful Stash & update cleared its parked `sandbox-sync` block. */
  readonly redrive?: (ticketId: number) => void;
  /** What the ssh runner of a recorded `ssh` placement needs (D826); absent = such a ticket's steps refuse. */
  readonly sshRunner?: SshRunnerDeps;
  /** True while the stage driver runs a round for the ticket: Forget refuses under it (D830). */
  readonly driverRunning?: (ticketId: number) => boolean;
  /** The backend the next launch of the ticket will use, for the Forget notice (D830 step 5e). */
  readonly effectiveBackendOf?: (ticketId: number) => string;
  /** The project's configured backend for a core (`backendForCore(agentBackends, core)`), for that notice. */
  readonly projectBackendOf?: (core: string | null) => AgentBackend | undefined;
}

/** arch:AC-32 lifecycle bindings for `extension.ts`: only with a sandbox backend, only this window's tickets. */
/** How often the idle sweep looks; the threshold itself is STUCK_IDLE_MINUTES. */
export const IDLE_SWEEP_INTERVAL_MS = 10 * 60_000;

export function makeSandboxWiring(w: SandboxWiringInput) {
  /** Tickets whose last refused sync was a host rewrite (rebase/amend): the only ones offered "Carry sandbox commits". */
  const rewrittenTickets = new Set<number>();
  const onRewritten = (id: number, rewritten: boolean): void => { if (rewritten) rewrittenTickets.add(id); else rewrittenTickets.delete(id); };
  /** The two-unreachable-probe history of the Forget rule (D830): in memory, per window. */
  const forgetProbeMemory = newForgetProbeMemory();
  /** A recorded conflict's base branch: the refresh bundle carries it while the conflict is open (arch:AC-39). */
  const conflictBaseRef = (ticketId: number): string | null => {
    const worktrees = listWorktreesByTicket(w.store, ticketId);
    for (const c of listMergeChecksByTicket(w.store, ticketId)) {
      if (c.state === 'conflicted') return c.baseRef ?? worktrees.find((wt) => wt.repo === c.repo)?.baseRef ?? null;
    }
    return null;
  };
  // The recorded placement picks the runner of every host step (D826): one reader for every deps object.
  const placementOf = (ticketId: number): TicketPlacement | null => getPlacement(w.store, ticketId);
  // Stryker disable next-line BlockStatement,OptionalChaining: equivalent, the catch gives undefined and an empty catch or a throw on a missing worktree gives undefined too
  const worktreeOf = (id: number): string | undefined => { try { return target(id).worktree?.path; } catch { return undefined; } };
  /** What `sandboxRunnerFor` reads to route a ticket: its placement, its worktree and the ssh deps. */
  const placementTrack = { placementOf, worktreeOf, ...(w.sshRunner ? { sshRunner: w.sshRunner } : {}) };
  const syncTrack = {
    onRewritten,
    conflictBaseRef,
    ...placementTrack,
    ...(w.bridgeDirOf ? { evidenceDirOf: w.bridgeDirOf } : {}),
  };
  const target = (ticketId: number): SandboxSyncTarget => {
    const t = getTicket(w.store, ticketId);
    const worktrees = listWorktreesByTicket(w.store, ticketId);
    // The recorded placement is the source of truth: host = no sandbox core at all, so nothing is ever spawned (arch:AC-32).
    const placement = getPlacement(w.store, ticketId);
    const core = placement ? (placement.backend === 'host' ? null : placement.core) : (t.sessionProvider ?? null);
    return { ticketId, ticketLabel: ticketToastLabel(w.store, ticketId), ticketKey: t.key ?? String(ticketId), core, worktree: readClonedWorktree(w.bridgeDirOf?.(ticketId), worktrees) ?? worktrees[0] };
  };
  /**
   * The grant wiring, as PROVIDERS: the grant values are read at the point of
   * use, never stored on the deps bag. A bag that also carries `projectRoot`
   * must not contain a credential-shaped value, or a scanner reads the naming
   * hash (a stable 8-hex id) as password hashing.
   */
  const grantWiring = (): Pick<SandboxLifecycleDeps, 'oauthGrants' | 'releaseGrant'> => ({
    oauthGrants: () => w.sbxOauth?.()?.grants,
    releaseGrant: async (sandbox: string): Promise<void> => { await w.sbxOauth?.()?.releaseGrant(sandbox); },
  });
  const deps = (): SandboxLifecycleDeps | undefined => {
    const projectRoot = w.projectRoot();
    if (!w.backendOn() || projectRoot === undefined) return undefined;
    const bridges = w.bridges();
    return {
      notify: w.notify, projectRoot, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}), choose: w.choose, owns: controls, ...(bridges ? { bridges } : {}),
      openSyncDiff: (t) => w.openSyncDiff(t.ticketId),
      debug: w.debug,
      ...placementTrack,
      ...(w.sbxMemory ? { sbxMemory: w.sbxMemory } : {}),
      ...grantWiring(),
    };
  };
  /** Dashboard Stop / Remove: explicit user actions, independent of the configured backend (ownership and the unsynced-commit guard still apply). */
  const manualDeps = async (ticketId: number): Promise<{ d: SandboxLifecycleDeps; t: SandboxSyncTarget }> => {
    const { t, projectRoot } = await manual(ticketId);
    const bridges = w.bridges();
    return {
      t,
      d: {
        notify: w.notify, projectRoot, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}), choose: w.choose, owns: controls,
        ...(bridges ? { bridges } : {}), openSyncDiff: (target) => w.openSyncDiff(target.ticketId),
        ...placementTrack,
        ...(w.sbxMemory ? { sbxMemory: w.sbxMemory } : {}),
        ...grantWiring(),
      },
    };
  };
  /**
   * This window controls a ticket's sandbox when it holds the session, or when
   * the ticket is in this window's project and NO window runs a session for it
   * (closed terminal, idle, done, archive). A ticket running here-not / elsewhere
   * (agent_state running, no session in this window) belongs to another window.
   */
  const controls = (id: number): boolean => {
    if (w.owned.has(id)) return true;
    const t = getTicket(w.store, id);
    if (t.projectId === null || t.projectId !== w.projectId()) return false;
    return w.sessionOpen(id) || t.agentState !== 'running';
  };
  /** Recorded host: there is no sandbox to stop, sync or remove, so lifecycle hooks never list a runner for it (arch:AC-32). */
  const recordedHost = (id: number): boolean => getPlacement(w.store, id)?.backend === 'host';
  /** A verified removal ends the recorded sandbox: the ticket now runs on host until a launch records otherwise. */
  const markRemoved = (id: number): void => {
    void stopSshBridgeForwarder(id);
    const p = getPlacement(w.store, id);
    if (p && p.backend !== 'host') recordPlacement(w.store, id, { backend: 'host', core: p.core, sandboxName: null, reason: 'sandbox removed' }, getTicket(w.store, id).sessionProvider ?? null);
  };
  const removeGuarded = async (d: SandboxLifecycleDeps, t: SandboxSyncTarget, opts?: { readonly skipSync?: boolean }): Promise<boolean> => {
    const ok = await removeSandboxGuarded(d, t, opts);
    if (ok) markRemoved(t.ticketId);
    return ok;
  };
  /** Does an open `ssh-strays.json` record forget this ticket's recorded ssh workspace (D830)? Reads no remote. */
  const forgottenWorkspace = (ticketId: number): boolean => {
    const ssh = w.sshRunner;
    const target = sshPlacementTarget(getPlacement(w.store, ticketId));
    if (ssh === undefined || target === undefined) return false;
    const def = ssh.remotes()?.[target.remote];
    if (def === undefined) return false;
    return readSshStrays(ssh.globalStorageDir, w.info)
      .some((s) => s.remote === target.remote
        && (s.path === sshBridgeWorkspace(def, target.sandboxName) || s.path === target.sandboxName));
  };
  const clearSession = (id: number): void => setSessionId(w.store, id, null, null);
  const liveTickets = () => {
    const projectId = w.projectId();
    // A done+merged ticket is not live: a sandbox it still has is an orphan to clean up (arch:AC-37).
    const merged = doneMergedTicketIds(w.store);
    return projectId === undefined ? [] : listTickets(w.store, { projectId }).filter((t) => t.archivedAt === null && !merged.has(t.id));
  };
  /** Live tickets for the reconcile: each carries its recorded placement, the only source of host-vs-sandbox (arch:AC-32). */
  const reconcileTickets = () => liveTickets().map((t) => {
    const placement = getPlacement(w.store, t.id);
    const ssh = sshPlacementTarget(placement);
    return {
      id: t.id, sessionId: t.sessionId, sessionProvider: t.sessionProvider, placementBackend: placement?.backend ?? null,
      // A per-remote ssh listing: only the ticket's own remote can prove its workspace gone (D824). A remote that
      // karst.yml no longer declares (or no ssh runner) was never listed: unknown (null), so the session stays.
      placementRemote: ssh !== undefined && w.sshRunner?.remotes()?.[ssh.remote] !== undefined ? ssh.remote : null,
    };
  });
  /** The target with its core read from the runners' listing (sessionProvider is only a hint: null after a reload). */
  const resolved = async (ticketId: number, projectRoot: string): Promise<SandboxSyncTarget> => {
    const t = target(ticketId);
    // Recorded: no listing guess. The runner's tri-state probe later confirms the sandbox exists (arch:AC-39).
    if (getPlacement(w.store, ticketId)) return t;
    try {
      const inv = await inventoryOf({ projectRoot, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}), ...(w.sshRunner ? { sshRunner: w.sshRunner } : {}) });
      const found = pickTicketSandbox(inv.sandboxes, ticketId, t.core, (m) => w.info(`karst: ${m}`));
      return found ? { ...t, core: found.core } : t;
    } catch (err) {
      w.logError(`karst: sandbox lookup failed for ticket ${ticketId}`, err);
      return t;
    }
  };
  /** `launched`: a launch resolved the runner (D826), so no listing picks the core. */
  const manual = async (ticketId: number, launched?: boolean) => {
    const t0 = target(ticketId);
    const projectRoot = w.projectRoot() ?? t0.worktree?.path ?? '';
    return { t: launched === true ? t0 : await resolved(ticketId, projectRoot), projectRoot };
  };
  /** The dashboard's sync reader of "Open shell in sandbox" availability (a background probe, refreshed on a short TTL). */
  const shellCache = createShellAvailabilityCache({
    probe: async (ticketId) => {
      const { t, projectRoot } = await manual(ticketId);
      return sandboxShellAvailability({ notify: w.notify, projectRoot, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}), ...syncTrack }, t);
    },
    onChange: (ticketId) => w.onShellChange?.(ticketId),
  });
  /** The dashboard's sync reader of the two-unreachable-probe Forget case (D830 step 6): shares `forgetProbeMemory` with the palette op. */
  const forgetReader = createForgetAvailability({
    memory: forgetProbeMemory, sshRunner: w.sshRunner, placementOf, projectRoot: w.projectRoot, worktreeOf,
    onChange: (ticketId) => w.onShellChange?.(ticketId), ...(w.debug ? { debug: w.debug } : {}), ...(w.now ? { now: w.now } : {}),
  });
  /**
   * A palette command has no ticket argument: choose one of THIS project's tickets that has a
   * sandbox (from the runners' listing). Never returns silently: no backend / no sandbox is said.
   */
  const commandTarget = async (arg: number | undefined, verb: string): Promise<number | undefined> => {
    if (arg !== undefined) return arg;
    const projectRoot = w.projectRoot();
    if (projectRoot === undefined) {
      w.notify.info('This project has no sandbox backend. Set one in the Settings page.');
      return undefined;
    }
    const inv = await inventoryOf({ projectRoot, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}), ...(w.sshRunner ? { sshRunner: w.sshRunner } : {}) });
    const live = new Map(liveTickets().map((t) => [t.id, t]));
    const seen = new Set<number>();
    const picks = inv.sandboxes.flatMap((box) => {
      const t = live.get(box.ticketId);
      // A forgotten remote workspace is never a target: only its Delete on the ticket removes it (D830).
      if (box.stray === true) return [];
      if (box.invalidCore === true || t === undefined || seen.has(box.ticketId)) return [];
      seen.add(box.ticketId);
      return [{ label: t.key ?? String(t.id), description: `${box.runner}${box.remote === undefined ? '' : ` ${box.remote}`} ${box.core} (${box.state}) \u00b7 ${t.title}`, ticketId: t.id }];
    });
    if (picks.length === 0) {
      w.notify.info(`No ticket in this project has a sandbox to ${verb}.`);
      return undefined;
    }
    return w.pickTicket?.(picks, `Ticket whose sandbox to ${verb}`);
  };
  /**
   * Both directions (F8/F12): before gates, and before a session resumes in an existing sandbox. Dirty clone or divergence = refused.
   * `launchRunner` = the runner a launch resolved (D826): it wins over the placement, and no listing picks the core.
   */
  const ensureInSync = async (ticketId: number, refresh?: boolean, allowDirtyClone?: boolean, launchRunner?: SessionRunner) => {
    if (!w.backendOn()) return { ok: true as const };
    const { t, projectRoot } = await manual(ticketId, launchRunner !== undefined);
    return ensureSandboxInSync({
      notify: w.notify, projectRoot, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}),
      ...syncTrack, ...(launchRunner ? { launchRunner } : {}),
    }, t, { refresh, allowDirtyClone });
  };
  const stopTicket = async (ticketId: number): Promise<void> => {
    await stopSshBridgeForwarder(ticketId);
    const { d, t } = await manualDeps(ticketId);
    if (await stopSandboxOp(d, t)) w.notify.info(`Stopped the sandbox of ${t.ticketLabel}.`);
  };
  /**
   * Only the ticket's OWN runner listing counts. The other runner's failure
   * (sbx not installed, no docker daemon) proves nothing about this ticket's
   * sandbox: in a real host both CLIs are listed on every sweep, and one broken
   * runner must not hide the sandbox the other one reports (T801).
   */
  const listingFailed = (inv: SandboxInventory, kind: BackendKind, remote?: string): boolean => listingFailedFor(inv.errors, kind, remote);

  /**
   * A closed terminal does not mean a closed sandbox: sbx keeps it running, and
   * an agent that got a `retrying` done-marker still has work the host owes it.
   * Keep the bridge poller attached while the sandbox is live (or a queued
   * marker is still waiting), so the next marker is read and answered instead of
   * sitting in events.ndjson until a reload (T801).
   */
  const onSessionClosed = async (ticketId: number): Promise<void> => {
    const bridges = w.bridges();
    if (!bridges?.detach) return;
    if (bridges.markerStatus?.(ticketId) !== undefined) return;
    const d = deps();
    // No backend here: a host session ends with its terminal, so detach.
    if (!d || recordedHost(ticketId)) { await bridges.detach(ticketId); return; }
    // The placement first (D826): an ssh tmux session outlives its terminal, and no listing shows ssh sandboxes. Keep the poller.
    if (placementOf(ticketId)?.backend === 'ssh') return;
    let core: string | null = null;
    try {
      core = target(ticketId).core;
    } catch {
      core = null;
    }
    // The recorded placement is not host here (null or a sandbox), so the core only picks the runner to ask (arch:AC-32).
    const kind = placementOf(ticketId)?.backend ?? sandboxKindOfCore(core);
    if (kind === 'host') { await bridges.detach(ticketId); return; }
    let inv: SandboxInventory;
    try {
      inv = await inventoryOf(d);
    } catch (err) {
      // Cannot prove the sandbox is gone: a failed listing must never detach a live agent.
      w.logError(`karst: bridge session-close check failed for ticket ${ticketId}`, err);
      return;
    }
    // A failed listing of THIS ticket's runner proves neither presence nor absence (arch:AC-39): keep the poller.
    if (listingFailed(inv, kind)) return;
    if (inv.sandboxes.some((s) => s.ticketId === ticketId && s.state === 'running')) return;
    await bridges.detach(ticketId);
  };
  /** Running sandboxes this window controls: their bridge must survive a reload even without a live terminal (T801). */
  const liveSandboxTicketIds = async (): Promise<ReadonlySet<number>> => {
    const d = deps();
    if (!d) return new Set();
    try {
      const inv = await inventoryOf(d);
      // Only live tickets can carry a poller: an orphan sandbox of a deleted
      // ticket must not throw (getTicket does) and abort the whole sweep.
      const live = new Set(liveTickets().map((t) => t.id));
      const merged = doneMergedTicketIds(w.store);
      // A session this window owns may belong to another project's ticket; it is still live unless archived, merged or deleted.
      const ownedLive = (id: number): boolean => {
        if (w.projectId() === undefined || !w.owned.has(id) || merged.has(id)) return false;
        try { return getTicket(w.store, id).archivedAt === null; } catch { return false; }
      };
      return new Set(inv.sandboxes
        .filter((s) => s.state === 'running' && s.invalidCore !== true && (live.has(s.ticketId) || ownedLive(s.ticketId)) && controls(s.ticketId))
        .map((s) => s.ticketId));
    } catch (err) {
      w.logError('karst: sandbox listing for the bridge sweep failed', err);
      return new Set();
    }
  };
  const wiring = {
    /** A terminal closed: stop the poller only when no live sandbox still needs it (T801). */
    onSessionClosed,
    /** Boot sweep: attach the bridge of a running sandbox even when no terminal ownership was persisted. */
    liveSandboxTicketIds,
    /** An accepted done marker + `session.idle` ends the sandbox session (arch:AC-37). */
    sessionEnder: createSandboxSessionEnder({
      launchIdFor: w.launchIdFor ?? (() => undefined),
      boundSessionId: (id) => getTicket(w.store, id).sessionId ?? undefined,
      stop: (id) => stopTicket(id),
      ...(w.gateRunning ? { gateRunning: w.gateRunning } : {}),
      log: w.info,
    }),
    /** Palette entry for `karst.sandbox.sync` / `.dispose`: the given ticket, else a picker (F5). */
    commandTarget,
    /** `karst.sandbox.sync` / `.dispose`: explicit user actions, independent of the configured backend. */
    sync: async (ticketId: number): Promise<void> => {
      const { t, projectRoot } = await manual(ticketId);
      await syncSandboxOp({ notify: w.notify, projectRoot, ...syncTrack, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}) }, t);
    },
    /** `karst.sandbox.rebuild`: remove an empty-clone sandbox (guarded: only when no commit would be lost). */
    rebuild: async (ticketId: number): Promise<void> => {
      const { t, projectRoot } = await manual(ticketId);
      // The runner of a rebuild revokes the proxy key of the sandbox it removes (@arch:AC-60).
      // Spread the providers, never destructure them: a read named `oauthGrants` is what a
      // credential scanner treats as a secret value, and this bag also carries `projectRoot`.
      await rebuildSandboxOp({
        notify: w.notify, projectRoot, ...syncTrack, ...grantWiring(),
        ...(w.proc ? { proc: w.proc } : {}),
        // Stryker disable next-line ObjectLiteral: equivalent, no docker runner has `rebuild` (the op refuses before it is read)
        ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}),
      }, t);
    },
    /** The choke point before any host step that reads a sandboxed ticket's worktree, incl. the done marker (arch:AC-32). */
    ensureSynced: async (ticketId: number) => {
      // Like ensureInSync: a project with no sandbox backend has nothing to sync, so never spawn a CLI for it.
      if (!w.backendOn()) return { ok: true as const };
      const { t, projectRoot } = await manual(ticketId);
      return ensureSandboxSynced({ notify: w.notify, projectRoot, ...syncTrack, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}) }, t);
    },
    ensureInSync,
    /** F12: throws instead of returning a blocker (the ship saga's choke point). */
    assertInSync: async (ticketId: number, refresh = true): Promise<void> => {
      const r = await ensureInSync(ticketId, refresh);
      if (!r.ok) throw new Error(`sandbox not in sync: ${r.reason}`);
    },
    /** F17: the parent's sandbox commits reach the host before a sub-task forks from them; throws on a blocker. */
    syncParentOf: async (ticketId: number): Promise<void> => {
      const parentId = getTicket(w.store, ticketId).subtaskParentId;
      const r = parentId === null ? { ok: true as const } : await ensureInSync(parentId, false);
      if (!r.ok) throw new Error(`parent ticket sandbox not in sync: ${r.reason}`);
    },
    /** Dashboard "Stash sandbox changes and update": the user-clicked recovery for a sandbox with uncommitted work behind the host. */
    stashUpdate: async (ticketId: number): Promise<void> => {
      const { t, projectRoot } = await manual(ticketId);
      const r = await stashSandboxAndUpdate({ notify: w.notify, projectRoot, ...syncTrack, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}) }, t);
      if (!r.ok) await w.notify.error(`The sandbox of ${t.ticketLabel} was not updated: ${r.reason}`);
      else {
        for (const k of ['uat', 'review'] as const) if (stageBlock(w.store, ticketId, k)?.kind === 'sandbox-sync') resumeBlockedStage(w.store, ticketId, ticketId, k);
        w.redrive?.(ticketId);
      }
    },
    /** Dashboard "Open sync diff": what a sync would bring in, nothing merged. */
    diff: async (ticketId: number): Promise<void> => {
      const { t, projectRoot } = await manual(ticketId);
      await diffSandboxOp({ notify: w.notify, projectRoot, showDiff: w.showDiff, ...placementTrack, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}) }, t);
    },
    /** Dashboard "Carry sandbox commits onto host branch": shown only while the last refused sync was a host rewrite. */
    isRewritten: (ticketId: number): boolean => rewrittenTickets.has(ticketId),
    /** Dashboard state: whether "Open shell in sandbox" applies now (cached; a stale value refreshes in the background). */
    shellAvailability: (ticketId: number) => shellCache.read(ticketId),
    forgetAvailability: (ticketId: number) => forgetReader.read(ticketId),
    /** Dashboard "Open shell in sandbox": a terminal with a shell inside the RUNNING sandbox; the agent session is untouched. */
    shell: async (ticketId: number): Promise<void> => {
      const openTerminal = w.openTerminal;
      if (!openTerminal) { await w.notify.error('The sandbox shell did not open. No terminal is available.'); return; }
      const { t, projectRoot } = await manual(ticketId);
      await openSandboxShellOp({ notify: w.notify, projectRoot, openTerminal, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}), ...syncTrack }, t);
    },
    carry: async (ticketId: number): Promise<void> => {
      const { d, t } = await manualDeps(ticketId);
      if (!w.reopen) { await w.notify.error('The sandbox commits were not carried. Reopening is not available.'); return; }
      const done = await carrySandboxOp({ ...d, ...syncTrack, reopen: w.reopen }, t);
      if (done) rewrittenTickets.delete(ticketId);
    },
    /** "Rebase on base": does the sandbox hold commits the host branch lacks? Unreadable counts as yes. */
    hasUnsynced: async (ticketId: number): Promise<boolean> => {
      if (recordedHost(ticketId)) return false;
      const { d, t } = await manualDeps(ticketId);
      return sandboxHasUnsynced({ ...d, reopen: async () => {} }, t);
    },
    /**
     * "Deliver to PR" counts: fetch the sandbox clone's branch into the host worktree `cwd` and name the ref
     * it landed on. Null for a host ticket, another repo's worktree, or a clone that cannot be read.
     */
    cloneRef: async (ticketId: number, cwd: string): Promise<string | null> => {
      const { d, t } = await manualDeps(ticketId);
      const branch = t.worktree?.branch;
      if (t.worktree?.path !== cwd || !branch) return null;
      const runner = sandboxRunnerFor(d, t.core, ticketId);
      if (!runner?.diff) return null;
      const result = await runner.diff({ hostWorktreePath: cwd, branch });
      return result.ok ? result.ref : null;
    },
    /** Does the ticket have a sandbox? Reads the sandbox list only: no fetch, nothing in the host worktree. Unreadable counts as yes. */
    hasSandbox: async (ticketId: number): Promise<boolean> => {
      if (recordedHost(ticketId)) return false;
      const { d, t } = await manualDeps(ticketId);
      const runner = sandboxRunnerFor(d, t.core, ticketId);
      if (runner === undefined) return false;
      try {
        // An ssh runner's hasSandbox is false on a transport failure; only `absent` proves no sandbox (D826, arch:AC-39).
        if (runner.kind === 'ssh') return (await probeOf(runner)).state !== 'absent';
        return (await runner.hasSandbox?.()) ?? true;
      } catch {
        return true;
      }
    },
    /** "Rebase on base": recreate the clone from the rebased branch (no pre-remove sync), then reopen. Throws on failure. */
    recreateNoSync: async (ticketId: number): Promise<void> => {
      if (recordedHost(ticketId)) return;
      const { d, t } = await manualDeps(ticketId);
      if (!w.reopen) throw new Error('reopening the sandbox is not available');
      await recreateSandboxNoSync({ ...d, ...syncTrack, reopen: w.reopen }, t);
    },
    /** The out-of-memory notice for an exit-137 sbx session (killed process, limit); null for a non-sbx ticket. */
    oomReport: async (ticketId: number): Promise<string | null> => {
      const { d, t } = await manualDeps(ticketId);
      return (await sandboxRunnerFor(d, t.core, ticketId)?.oomReport?.()) ?? null;
    },
    /** Dashboard Stop: stop (keep) this ticket's sandbox. */
    stop: async (ticketId: number): Promise<void> => { try { await stopTicket(ticketId); } finally { shellCache.invalidate(ticketId); } },
    /** Dashboard Remove: sync, then remove; unsynced commits need an explicit "Remove anyway". */
    remove: async (ticketId: number): Promise<void> => {
      if (recordedHost(ticketId)) return;
      await stopSshBridgeForwarder(ticketId);
      const { d, t } = await manualDeps(ticketId);
      try { await removeGuarded(d, t); } finally { shellCache.invalidate(ticketId); }
    },
    dispose: async (ticketId: number): Promise<void> => {
      const { t, projectRoot } = await manual(ticketId);
      if (forgottenWorkspace(ticketId)) {
        await w.notify.error(`The remote workspace of ${t.ticketLabel} is forgotten. Delete it from the ticket.`);
        return;
      }
      await disposeSandboxOp({ notify: w.notify, bridges: w.bridges(), projectRoot, ...placementTrack, ...(w.proc ? { proc: w.proc } : {}), ...(w.dockerProc ? { dockerProc: w.dockerProc } : {}) }, t);
    },
    /**
     * D830: "Forget remote workspace", the ONE manual exit of an unusable remote
     * placement. The allow rule and the modal live in `forgetRemoteWorkspaceOp`;
     * this binding supplies the window seams (store, bridges, tunnels, trust).
     */
    forgetRemoteWorkspace: async (ticketId: number): Promise<void> => {
      const { d, t } = await manualDeps(ticketId);
      const ssh = w.sshRunner;
      await forgetRemoteWorkspaceOp({
        ...d,
        ...syncTrack,
        forget: {
          remotes: () => ssh?.remotes(),
          trustDir: () => ssh?.globalStorageDir,
          roundRunning: (id) => w.driverRunning?.(id) === true,
          clearPlacement: (id) => clearPlacement(w.store, id),
          clearSession: (id) => setSessionId(w.store, id, null, null),
          stopBridgeForwarder: (id) => stopSshBridgeForwarder(id),
          closeTunnels: async (remote, sandboxName, id) => {
            await ssh?.tunnels?.closeSandbox(sandboxName);
            await ssh?.tunnels?.releaseTicket(remote, id);
          },
          dropPendingStop: ssh === undefined ? undefined : (id, name) => dropPendingStop(ssh.globalStorageDir, { ticketId: id, sandboxName: name }, w.debug),
          confirmRemote: ssh === undefined ? undefined : async (name, def) => {
            await confirmRemoteTrust({
              storageDir: ssh.globalStorageDir,
              confirm: async (message, detail) => (await w.choose(`${message}\n${detail}`, ['Allow'])) === 'Allow',
              warn: (m) => w.notify.warn(m),
            }, { name, def });
          },
          effectiveBackend: (id) => w.effectiveBackendOf?.(id) ?? (() => {
            const ticket = getTicket(w.store, id);
            const core = ticket.sessionProvider ?? ticket.agentProvider ?? 'claude';
            return effectiveTicketBackend(core, w.projectBackendOf?.(core), ticket.agentBackend, w.sshRunner?.remotes()).backend;
          })(),
          probeMemory: forgetProbeMemory,
        },
      }, t);
    },
    /**
     * D830 step 5d: the window-open return check. ONE notification per ticket whose
     * forgotten remote workspace is back; undeclared or unreachable remotes keep
     * their record (the doctor lists them).
     */
    returningStrays: (): Promise<number> => returningStraysOp({
      projectRoot: w.projectRoot() ?? '',
      trustDir: w.sshRunner?.globalStorageDir ?? '',
      remotes: () => w.sshRunner?.remotes(),
      installId: () => w.sshRunner?.installId(),
      ssh: w.sshRunner?.ssh ?? NODE_SSH_PROCESS,
      host: w.sshRunner?.host ?? NODE_SBX_PROCESS,
      ...(w.sshRunner?.controlDir === undefined ? {} : { controlDir: w.sshRunner.controlDir }),
      ...(w.sshRunner === undefined ? {} : { sshRunnerDeps: w.sshRunner }),
      choose: w.choose,
      notify: w.notify,
      liveWorkspaceNames: () => {
        const rows = w.store.db.prepare('SELECT placement_sandbox FROM tickets WHERE placement_backend = ?').all('ssh') as { placement_sandbox: string | null }[];
        return rows.flatMap((r) => (r.placement_sandbox === null ? [] : [r.placement_sandbox]));
      },
      hostWorktreeOf: worktreeOf,
      ...(w.debug === undefined ? {} : { debug: w.debug }),
      ...(w.now === undefined ? {} : { now: w.now }),
    }),
    /** Launch records where the ticket runs, with its core, in one write; only the controlling window writes (AC-37). */
    recordLaunchPlacement: (ticketId: number, placement: TicketPlacement, sessionProvider: AgentProvider | null): boolean => {
      if (!controls(ticketId)) return false;
      recordPlacement(w.store, ticketId, placement, sessionProvider);
      // D830: a new placement for the same <remote>/<name> adopts the workspace, so its open
      // stray record must not mark it deletable. Best effort: the record is only an affordance.
      const target = sshPlacementTarget(placement);
      const ssh = w.sshRunner;
      if (target === undefined || ssh === undefined) return true;
      const def = ssh.remotes()?.[target.remote];
      if (def !== undefined) {
        void dropSshStray(ssh.globalStorageDir, { remote: target.remote, path: sshBridgeWorkspace(def, target.sandboxName) }, w.debug);
      }
      return true;
    },
    /** A graph run starts: its node sessions run in the host worktree (D170), so record host when the ticket has none (T1286, AC-37). */
    recordGraphStartPlacement: (ticketId: number): boolean => {
      if (!controls(ticketId)) return false;
      return recordPlacementIfAbsent(w.store, ticketId, GRAPH_RUN_PLACEMENT);
    },
    beforeArchive: async (ticketId: number): Promise<boolean> => { const d = deps(); return d && !recordedHost(ticketId) ? removeGuarded(d, await resolved(ticketId, d.projectRoot)) : true; },
    /** Done: merged → remove (verified), else stop only (arch:AC-37). */
    onDone: (ticketId: number): void => { const d = deps(); if (d && !recordedHost(ticketId)) void resolved(ticketId, d.projectRoot).then(async (t) => { const merged = isDoneMerged(w.store, ticketId); const ok = await onDoneOp(d, t, merged); if (ok && merged) markRemoved(ticketId); }).catch((err: unknown) => w.logError('karst: sandbox stop on done failed', err)); },
    /** Activation backfill (D245): record placement for this project's unrecorded tickets from a CLEAN listing; a failed listing records nothing. Never throws. */
    backfillPlacements: async (): Promise<void> => {
      const d = deps();
      const projectId = w.projectId();
      if (!d || projectId === undefined) return;
      try {
        const inv = await inventoryOf(d);
        if (inv.errors.length > 0) return;
        const n = backfillPlacement(w.store, inv.sandboxes.filter((s) => s.invalidCore !== true), projectId);
        if (n > 0) w.info(`karst: recorded placement for ${n} ticket(s)`);
      } catch (err) {
        w.logError('karst: placement backfill failed', err);
      }
    },
    /** Activation backfill: record the host placement of graph tickets whose run left none (T1286). Runs without a sandbox backend. */
    backfillGraphPlacements: async (): Promise<void> => {
      const projectId = w.projectId();
      const runsGraph = w.runsGraph;
      if (projectId === undefined || runsGraph === undefined) return;
      try {
        const n = backfillGraphPlacement(w.store, runsGraph, projectId);
        if (n > 0) w.info(`karst: recorded the graph-run placement for ${n} ticket(s)`);
      } catch (err) {
        w.logError('karst: graph placement backfill failed', err);
      }
    },
    /** Activation backfill: remove sandboxes that done+merged tickets still hold. Never throws. */
    removeDoneMerged: async (): Promise<void> => {
      const d = deps();
      if (!d || w.projectId() === undefined) return;
      try {
        const n = await removeDoneMergedSandboxes(d, doneMergedTicketIds(w.store), (id, core) => ({ ...target(id), core }), w.info);
        if (n > 0) w.info(`karst: removed ${n} sandbox(es) of done+merged ticket(s)`);
      } catch (err) {
        w.logError('karst: removing sandboxes of done+merged tickets failed', err);
      }
    },
    /** Tickets whose sandbox is still listed: the bridge sweep keeps their dirs. */
    sandboxTicketIds: async (): Promise<ReadonlySet<number>> => {
      const d = deps();
      if (!d) return new Set();
      const inv = await inventoryOf(d);
      for (const e of inv.errors) w.info(`karst: sandbox listing: ${e}`);
      return new Set(inv.sandboxes.map((b) => b.ticketId));
    },
    onProviderSwitch: async (ticketId: number, newCore: string): Promise<boolean> => {
      const d = deps();
      return d && !recordedHost(ticketId) ? switchProviderOp({ ...d, clearSession: (id) => { clearSession(id); markRemoved(id); } }, await resolved(ticketId, d.projectRoot), newCore) : true;
    },
    /** This window controls the ticket (arch:GLOBAL): the fix-delivery escalation acts only for it. */
    controls,
    reconcile: async (): Promise<void> => {
      const d = deps();
      if (!d || w.projectId() === undefined) return;
      // Restore the binding an earlier reload wrongly cleared on a host ticket (T1121); never throws into activation.
      try {
        repairHostSessions({ store: w.store, live: () => liveTickets().map((t) => t.id), owns: controls, info: w.info });
      } catch (err) {
        w.logError('karst: host session repair failed', err);
      }
      await runSandboxReconcile({
        inventory: async () => {
          const inventory = await inventoryOf(d);
          w.onInventory?.(inventory);
          return inventory;
        },
        live: reconcileTickets, owns: controls, clearSession, info: w.info, logError: w.logError,
        sweepStrays: async (inv) => {
          // Providers, never values: this object also carries `projectRoot`.
          const sd = { projectRoot: d.projectRoot, docker: d.dockerProc ?? NODE_DOCKER_PROCESS, liveTicketIds: new Set(liveTickets().map((t) => t.id)), ...grantWiring() };
          const strays = await findStrays(sd, inv);
          const failed = await removeStrays(sd, strays);
          const kept = strays.filter((s) => !s.removable).map((s) => `${s.kind} ${s.name}`);
          const removed = strays.filter((s) => s.removable).length - failed.length;
          const lines = [
            ...(removed > 0 ? [`karst: removed ${removed} stray sandbox resource(s) of closed tickets`] : []),
            ...failed.map((f) => `karst: could not remove stray ${f}`),
            ...(kept.length > 0 ? [`karst: stray sandbox resource(s) of open tickets left alone: ${kept.join(', ')}`] : []),
          ];
          // The remote half (D824): half-made dirs, unused assets, dead ControlMaster sockets. Trust first, per remote.
          const ssh = d.sshRunner;
          if (ssh === undefined) return lines;
          const remotes = ssh.remotes();
          if (remotes === undefined) return lines;
          const installId = ssh.installId();
          // Stryker disable next-line ConditionalExpression: equivalent, with no install id every ssh listing fails ("install id missing"), so the sweep skips each remote
          if (installId === undefined) return lines;
          const report = await findRemoteStrays({
            projectRoot: d.projectRoot, remotes, installId, trustDir: ssh.globalStorageDir,
            ssh: ssh.ssh ?? NODE_SSH_PROCESS, inventory: inv,
            // Stryker disable next-line ConditionalExpression: equivalent, `{ controlDir: undefined }` gets the same `??` default as `{}`
            ...(ssh.controlDir === undefined ? {} : { controlDir: ssh.controlDir }),
          });
          return [...lines, ...describeRemoteStrays(report)];
        },
      });
    },
    /** Stop (never remove) running sandboxes idle past the stuck threshold (arch:AC-32). */
    idleSweep: async (): Promise<number> => {
      const d = deps();
      if (!d || w.projectId() === undefined) return 0;
      const tickets = liveTickets().map((t) => ({ id: t.id, updatedAtMs: t.updatedAt === null ? Number.NaN : parseDbTimeMs(t.updatedAt), sessionOpen: w.sessionOpen(t.id) }));
      const idle = idleSandboxes(await inventoryOf(d), tickets, d.owns, (w.now ?? Date.now)(), STUCK_IDLE_MINUTES * 60_000, w.gateRunning);
      let stopped = 0;
      // A listed box is stopped by its own runner, never by the placement's (D826).
      for (const box of idle) if (await stopSandboxOp(depsForListedBox(d, box), { ...target(box.ticketId), core: box.core })) stopped += 1;
      if (stopped > 0) w.info(`karst: stopped ${stopped} idle sandbox(es): ${idle.map((b) => b.name).join(', ')}`);
      return stopped;
    },
    cleanupOrphans: async (): Promise<void> => {
      const d = deps();
      if (!d || w.projectId() === undefined) { w.notify.info('This project has no sandbox backend. Set one in the Settings page.'); return; }
      await cleanupOrphansOp(d, new Set(liveTickets().map((t) => t.id)));
    },
    /** `karst.sandbox.cleanupForeignRemote`: another install's workspaces on a remote (D824, edit 13). */
    cleanupForeignRemote: async (): Promise<void> => {
      if (w.projectId() === undefined) return;
      const projectRoot = w.projectRoot();
      if (projectRoot === undefined) { w.notify.info('This project has no sandbox backend. Set one in the Settings page.'); return; }
      if (w.pickForeign === undefined) return;
      await cleanupForeignRemoteOp({
        projectRoot,
        remotes: w.sshRunner?.remotes ?? (() => undefined),
        installId: w.sshRunner?.installId ?? (() => undefined),
        // Stryker disable next-line StringLiteral: equivalent, with no ssh runner the op stops at "no ssh remotes" before it reads this dir
        globalStorageDir: w.sshRunner?.globalStorageDir ?? '',
        ...(w.sshRunner?.ssh === undefined ? {} : { ssh: w.sshRunner.ssh }),
        ...(w.sshRunner?.controlDir === undefined ? {} : { controlDir: w.sshRunner.controlDir }),
        pick: w.pickForeign, choose: w.choose, notify: w.notify,
        // Stryker disable next-line ConditionalExpression: equivalent, `{ debug: undefined }` and no `debug` both skip the debug call
        ...(w.debug === undefined ? {} : { debug: w.debug }),
      });
    },
    /** Periodic idle sweep; the returned disposable stops it. A failed sweep is logged, never thrown. */
    startIdleSweep: (): { dispose(): void } => {
      const tick = (): void => { void wiring.idleSweep().catch((err: unknown) => w.logError('karst: sandbox idle sweep failed', err)); };
      const every = w.setInterval ?? ((fn, ms) => { const h = setInterval(fn, ms); return { dispose: () => clearInterval(h) }; });
      return every(tick, IDLE_SWEEP_INTERVAL_MS);
    },
  };
  return wiring;
}
