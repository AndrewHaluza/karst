import { inventorySshDeps, listProjectSandboxes, type ProjectSandbox, type SandboxInventory } from '../../agent/sandboxInventory.js';
import { plural, reasonText } from '../../model/notifyText.js';
import { SBX_CORES } from '../../agent/sbx/sbxRunner.js';
import { NODE_SBX_PROCESS } from '../../agent/sbx/sbxProcess.js';
import { isDockerCore } from '../../agent/docker/dockerImage.js';
import { NODE_DOCKER_PROCESS } from '../../agent/docker/dockerProcess.js';
import { disposeFailures, disposeResult, disposeStep, type DisposeResult } from '../../agent/disposeResult.js';
import type { SandboxProbe, SessionRunner, SandboxTicketRef } from '../../agent/sessionRunner.js';
import type { SbxGrantReleaser } from './sbxLaunchOauth.js';
import { ensureSandboxSynced, probeOf, sandboxRunnerFor, type SandboxSyncDeps, type SandboxSyncTarget } from './sandboxSyncOps.js';
import { sshPlacementTarget } from './sshPlacementOps.js';
import { sshRunnerFor } from './sshRunnerFor.js';
import type { RemoteDef } from '../../manifest/types.js';
import { isRemoteTrusted, readRemoteTrust } from '../../agent/ssh/remoteTrust.js';
import { sshControlDir } from '../../agent/ssh/sshControlDir.js';
import { NODE_SSH_PROCESS, sshArgv } from '../../agent/ssh/sshProcess.js';
import { sshQuote } from '../../agent/ssh/sshQuote.js';
import { addSshStray } from '../../agent/ssh/sshStrays.js';

/** A modal choice; `undefined` = dismissed (treated as the safe default). */
export type Choose = (message: string, choices: readonly string[]) => Promise<string | undefined>;

export const OPEN_SYNC_DIFF = 'Open sync diff';
export const RETRY_NOW = 'Retry now';
export const REMOVE_ANYWAY = 'Remove anyway';
export const CANCEL = 'Cancel';
export const REMOVE_ORPHANS = 'Remove orphan sandboxes';

export interface SandboxLifecycleDeps extends SandboxSyncDeps {
  readonly choose: Choose;
  /** Window ownership (arch:GLOBAL): only the owner stops/removes/adopts a ticket's sandbox. */
  readonly owns: (ticketId: number) => boolean;
  /** `undefined` until the hook endpoint is bound; no bridge dir to remove then. */
  readonly bridges?: { dispose(ticketId: number): Promise<void>; retryPending?(ticketId: number): Promise<void> };
  readonly openSyncDiff: (target: SandboxSyncTarget) => Promise<void>;
  /** Revoke the proxy key and remove the policy rule of an sbx sandbox that is removed by name (@arch:AC-51). */
  readonly releaseGrant?: SbxGrantReleaser;
  readonly debug?: (message: string) => void;
}

export type BackendKind = 'host' | 'sbx' | 'docker' | 'ssh';

/**
 * Which sandbox kind a core WOULD use when a sandbox backend is configured.
 * It never says where a ticket runs: only the recorded placement does (arch:AC-32).
 */
export function sandboxKindOfCore(core: string | null): BackendKind {
  const c = core ?? '';
  if ((SBX_CORES as readonly string[]).includes(c)) return 'sbx';
  return isDockerCore(c) ? 'docker' : 'host';
}

/**
 * Did the listing of this runner fail? Only the ticket's OWN runner counts (T801): `sbx `, `docker `,
 * or `ssh <remote>:` for one remote (any `ssh ` error when no remote is given). Host has no listing.
 */
export function listingFailedFor(errors: readonly string[], kind: BackendKind, remote?: string): boolean {
  if (kind === 'host') return false;
  const prefix = kind === 'ssh' ? (remote === undefined ? 'ssh ' : `ssh ${remote}:`) : `${kind} `;
  return errors.some((e) => e.startsWith(prefix));
}

/** This project's sandboxes through the same process seams the runners use, ssh remotes included (D824). */
export function inventoryOf(deps: Pick<SandboxSyncDeps, 'projectRoot' | 'proc' | 'dockerProc' | 'sshRunner'>): Promise<SandboxInventory> {
  return listProjectSandboxes({
    projectRoot: deps.projectRoot, sbx: deps.proc ?? NODE_SBX_PROCESS, docker: deps.dockerProc ?? NODE_DOCKER_PROCESS,
    ...inventorySshDeps(deps.sshRunner),
  });
}

/**
 * The one removal path: dispose, then re-list the inventory. A sandbox still
 * listed after a clean dispose is a failed removal (a daemon that swallowed the
 * rm). Callers keep the bridge dir and clone record on `ok: false`.
 */
export async function removeVerified(
  deps: SandboxLifecycleDeps,
  dispose: () => Promise<DisposeResult>,
  stillListed: (s: ProjectSandbox) => boolean,
  /** The remote whose listing verifies the removal: when that listing fails, an absent box proves nothing. */
  sshRemote?: string,
): Promise<DisposeResult> {
  const result = await dispose();
  if (!result.ok) return result;
  const inv = await inventoryOf(deps);
  if (sshRemote !== undefined && listingFailedFor(inv.errors, 'ssh', sshRemote)) {
    return disposeResult([...result.steps, { step: 'inventory', status: 'failed', stderr: `removal not verified: the listing of ssh remote ${sshRemote} failed` }]);
  }
  if (!inv.sandboxes.some(stillListed)) return result;
  return disposeResult([...result.steps, { step: 'inventory', status: 'failed', stderr: 'still listed after removal' }]);
}

/** The ssh removal path: no listing shows ssh sandboxes, so the runner's own probe verifies the removal (D826). */
async function removeSshVerified(runner: SessionRunner, ref: SandboxTicketRef): Promise<DisposeResult> {
  const result = await runner.dispose!(ref);
  if (!result.ok) return result;
  const probe = await probeOf(runner);
  if (probe.state === 'absent') return result;
  const stderr = probe.state === 'unknown' ? `removal not verified: ${probe.reason}` : 'still present after removal';
  return disposeResult([...result.steps, { step: 'probe', status: 'failed', stderr }]);
}

function removeRunner(deps: SandboxLifecycleDeps, runner: SessionRunner, ref: SandboxTicketRef, stillListed: (s: ProjectSandbox) => boolean): Promise<DisposeResult> {
  return removeVerified(deps, () => runner.dispose!(ref), stillListed);
}

/** Ask before losing sandbox commits; default (dismiss) = cancel. */
async function confirmUnsynced(deps: SandboxLifecycleDeps, target: SandboxSyncTarget, reason: string): Promise<boolean> {
  const choice = await deps.choose(
    `The sandbox of ${target.ticketLabel} has commits that did not sync (${reason}). Removing the sandbox loses them.`,
    [OPEN_SYNC_DIFF, REMOVE_ANYWAY, CANCEL],
  );
  if (choice === REMOVE_ANYWAY) return true;
  if (choice === OPEN_SYNC_DIFF) await deps.openSyncDiff(target);
  return false;
}

/**
 * Remove every sandbox of a ticket (any core, any backend) after syncing each
 * (archive, provider switch, hard delete). No sandbox is a no-op; an unsynced
 * one is removed only on the user's explicit choice. `false` = the caller must
 * not go on (blocked or failed).
 */
export async function removeSandboxGuarded(
  deps: SandboxLifecycleDeps,
  target: SandboxSyncTarget,
  /** `skipSync`: the commits already reached the host another way (carry), so the pre-remove sync would only fail as diverged. */
  opts: { readonly skipSync?: boolean } = {},
): Promise<boolean> {
  const inv = await inventoryOf(deps);
  // A forgotten remote workspace is never removed here: only its Delete action does that (D830).
  const boxes = inv.sandboxes.filter((s) => s.ticketId === target.ticketId && s.stray !== true);
  const placement = deps.placementOf(target.ticketId);
  /** Indexes of the boxes no listing showed (the recorded ssh placement's box). */
  const unlisted = new Set<number>();
  // No listing shows an ssh sandbox: the recorded placement names it, and its runner's probe decides (D826).
  // A FORGOTTEN workspace (open stray record) is never removed by the normal guarded path (D830 Delete owns it).
  if (placement?.backend === 'ssh') {
    const sshTarget = sshPlacementTarget(placement);
    const forgotten = sshTarget !== undefined && inv.sandboxes.some(
      (s) => s.stray === true && s.runner === 'ssh' && s.remote === sshTarget.remote && s.name === sshTarget.sandboxName,
    );
    // A listed box is already in `boxes`: a second (unlisted) copy would probe and remove it twice.
    const listed = sshTarget !== undefined && boxes.some(
      (s) => s.runner === 'ssh' && s.remote === sshTarget.remote && s.name === sshTarget.sandboxName,
    );
    if (!forgotten && !listed) {
      // Stryker disable next-line StringLiteral,LogicalOperator: equivalent, the placement's ssh runner removes it and reads none of these fields
      unlisted.add(boxes.push({
        // Stryker disable next-line StringLiteral: equivalent, a box with no remote fails as "names no remote" and its name is never read
        runner: 'ssh', name: sshTarget?.sandboxName ?? placement.sandboxName ?? '', ticketId: target.ticketId,
        // Stryker disable next-line StringLiteral: equivalent, the removal never reads the state of a pushed box
        core: placement.core ?? target.core ?? '', state: 'stopped', ...(sshTarget === undefined ? {} : { remote: sshTarget.remote }),
      }) - 1);
    }
  }
  // A failed listing proves nothing gone: fall back to the recorded placement, else the ticket's current core. Callers skip a recorded-host ticket first (arch:AC-32).
  const kind = placement?.backend ?? sandboxKindOfCore(target.core);
  // An ssh placement pushed its box above (unless it is a forgotten stray), so `kind` is never ssh here.
  // Only the ticket's OWN runner's failure counts (T801): an ssh remote that is down or unconfirmed proves nothing about an sbx/docker box.
  if (boxes.length === 0 && kind !== 'ssh' && listingFailedFor(inv.errors, kind)) {
    // `listingFailedFor` is false for 'host', so the host check only narrows the type.
    // Stryker disable next-line ConditionalExpression,StringLiteral: equivalent, the host check never decides; the removal reads only the runner and core of a fallback box
    if (kind !== 'host') boxes.push({ runner: kind, name: '', ticketId: target.ticketId, core: target.core!, state: 'stopped' });
  }
  if (boxes.length === 0) return true;
  if (!deps.owns(target.ticketId)) {
    deps.notify.warn(`The sandbox of ${target.ticketLabel} stays. Another window owns the ticket.`);
    return false;
  }
  for (const [i, box] of boxes.entries()) {
    if (!(await removeOneGuarded(deps, { ...target, core: box.core }, box, opts, !unlisted.has(i)))) return false;
  }
  try {
    await deps.bridges?.dispose(target.ticketId);
  } catch (err) {
    await deps.notify.error(`The sandbox of ${target.ticketLabel} was not removed: ${reasonText(err)}`);
    return false;
  }
  deps.notify.info(`Removed the sandbox of ${target.ticketLabel}.`);
  return true;
}

/** The deps for a listed sbx or docker box: no placement, so its own runner removes it (D826). */
function listedBoxDeps(deps: SandboxLifecycleDeps): SandboxLifecycleDeps {
  // Stryker disable next-line ArrowFunction: equivalent, sandboxRunnerFor reads only `placement?.backend`
  return { ...deps, placementOf: () => null };
}

/**
 * The deps that act on a listed box (D826): an ssh box keeps the placement; an
 * sbx or docker box (a box left from before an ssh placement) gets its own runner.
 */
export function depsForListedBox(deps: SandboxLifecycleDeps, box: Pick<ProjectSandbox, 'runner'>): SandboxLifecycleDeps {
  return box.runner === 'ssh' ? deps : listedBoxDeps(deps);
}

/**
 * The ssh runner of a LISTED remote box (`runner: 'ssh'`), built from its
 * `remote` and name through the D826 factory: the trust check and every other
 * refusal apply here too. A box with no `remote` (a malformed placement) goes
 * through the placement, so it still refuses with a reason.
 *
 * A listed box is removed by name, so a ticket whose worktree record is already
 * gone must still be removable: the project root stands in for the never-read
 * gate cwd (this runner only disposes, probes or syncs the ref it is handed).
 */
function listedSshRunner(deps: SandboxLifecycleDeps, box: Pick<ProjectSandbox, 'remote' | 'name' | 'core' | 'ticketId'>): SessionRunner | undefined {
  const remote = box.remote;
  if (remote === undefined) return undefined;
  return sshRunnerFor(deps.sshRunner, { backend: 'ssh', core: box.core, sandboxName: `${remote}/${box.name}`, reason: null }, {
    ticketId: box.ticketId, projectRoot: deps.projectRoot, hostWorktreePath: deps.worktreeOf?.(box.ticketId) ?? deps.projectRoot,
  });
}

/** A listed ssh box's guarded removal, verified by a fresh listing of the SAME remote (D826). */
function removeListedSshBox(deps: SandboxLifecycleDeps, box: Pick<ProjectSandbox, 'remote' | 'name' | 'core' | 'ticketId'>): Promise<DisposeResult> {
  const runner = listedSshRunner(deps, box);
  // Stryker disable next-line ObjectLiteral,LogicalOperator,StringLiteral: equivalent, the ssh dispose reads neither the host worktree nor the branch
  const ref: SandboxTicketRef = { hostWorktreePath: deps.worktreeOf?.(box.ticketId) ?? '', branch: '' };
  if (runner === undefined) {
    return Promise.resolve(disposeResult([{ step: 'ssh', status: 'failed', stderr: `ssh: the listed box ${box.name} names no remote` }]));
  }
  return removeVerified(deps, () => runner.dispose!(ref), (s) => s.runner === 'ssh' && s.remote === box.remote && s.name === box.name, box.remote);
}

async function removeOneGuarded(
  deps: SandboxLifecycleDeps,
  target: SandboxSyncTarget,
  box: ProjectSandbox,
  opts: { readonly skipSync?: boolean },
  /** A listing showed this box (false: only the recorded placement names it). */
  listed: boolean,
): Promise<boolean> {
  const branch = target.worktree?.branch;
  const ref = { hostWorktreePath: target.worktree?.path ?? '', branch: branch ?? '' };
  try {
    if (box.invalidCore) {
      await removeInvalidCoreSandbox(deps, box);
      return true;
    }
    // A listed ssh box is removed by the runner of its OWN remote (D826); a malformed placement falls back to its refusal.
    const runner = box.runner === 'ssh' && box.remote !== undefined
      ? listedSshRunner(deps, box)
      : sandboxRunnerFor(depsForListedBox(deps, box), target.core, target.ticketId);
    if (!runner) return true;
    // `listedSsh`: the listing saw the workspace dir, so it is removed even when the probe finds no clone in it.
    const listedSsh = box.runner === 'ssh' && box.remote !== undefined && listed;
    let noClone = false;
    if (box.runner === 'ssh') {
      const probe = await probeOf(runner);
      // An unlisted (placement-only) box with no clone has nothing to remove.
      if (probe.state === 'absent' && !listedSsh) return true;
      // A listed dir with no clone (a half-made workspace) has no commits to sync.
      noClone = probe.state === 'absent';
    }
    const synced = opts.skipSync || noClone ? { ok: true as const } : branch ? await runner.sync!(ref) : { ok: false as const, reason: 'no worktree branch to sync into' };
    if (!synced.ok && !(await confirmUnsynced(deps, target, synced.reason))) {
      deps.notify.warn(`The sandbox of ${target.ticketLabel} stays. You did not confirm the removal.`);
      return false;
    }
    const removal = listedSsh
      // The probe reads `repo/.git`, so it cannot verify the removal of a dir without one: a fresh listing of the same remote does.
      ? await removeVerified(deps, () => runner.dispose!(ref), (s) => s.runner === 'ssh' && s.remote === box.remote && s.name === box.name, box.remote)
      : box.runner === 'ssh'
        ? await removeSshVerified(runner, ref)
        : await removeRunner(deps, runner, ref, (s) => s.ticketId === target.ticketId && s.core === target.core);
    if (!removal.ok) {
      // Keep the bridge dir and clone record: the Remove affordance retries against them.
      await deps.notify.error(`The sandbox of ${target.ticketLabel} was not removed (${disposeFailures(removal)}). The sandbox and its evidence folder stay. Remove the sandbox again to retry.`);
      return false;
    }
    return true;
  } catch (err) {
    await deps.notify.error(`The sandbox of ${target.ticketLabel} was not removed: ${reasonText(err)}`);
    return false;
  }
}

/**
 * Ticket done or session idle: sync, then stop (never remove) the owner's
 * sandbox (arch:AC-37). A failed sync only warns: stopping keeps the clone,
 * so no commit is lost. A good sync also retries a transiently failed marker.
 */
export async function stopSandboxOp(deps: SandboxLifecycleDeps, target: SandboxSyncTarget): Promise<boolean> {
  if (!deps.owns(target.ticketId)) return false;
  const runner = sandboxRunnerFor(deps, target.core, target.ticketId);
  if (!runner?.stop) return false;
  const synced = await ensureSandboxSynced(deps, target);
  if (synced.ok) void deps.bridges?.retryPending?.(target.ticketId);
  else deps.notify.warn(`The sandbox of ${target.ticketLabel} did not sync before it stopped: ${synced.reason}`);
  try {
    await runner.stop();
    return true;
  } catch (err) {
    deps.notify.warn(`The sandbox of ${target.ticketLabel} did not stop: ${reasonText(err)}`);
    return false;
  }
}

/**
 * Ticket done (arch:AC-37): merged → the work is on the remote, so remove the
 * sandbox (guarded, verified, no pre-sync); unmerged → sync + stop only.
 */
export async function onDoneOp(deps: SandboxLifecycleDeps, target: SandboxSyncTarget, merged: boolean): Promise<boolean> {
  if (!merged) return stopSandboxOp(deps, target);
  return removeSandboxGuarded(deps, target, { skipSync: true });
}

/**
 * Backfill: sandboxes of done+merged tickets that survived (stopped at done
 * before this rule, or a failed removal). Removed by name, so a sandbox whose
 * bridge dir / clone record is already gone is still cleaned up.
 */
export async function removeDoneMergedSandboxes(
  deps: SandboxLifecycleDeps,
  doneMerged: ReadonlySet<number>,
  targetOf: (ticketId: number, core: string) => SandboxSyncTarget,
  debug: (m: string) => void = () => {},
): Promise<number> {
  const inv = await inventoryOf(deps);
  let removed = 0;
  for (const box of inv.sandboxes) {
    if (box.invalidCore === true || box.stray === true || !doneMerged.has(box.ticketId) || !deps.owns(box.ticketId)) continue;
    const target = targetOf(box.ticketId, box.core);
    if (target.worktree === undefined) debug(`karst: ${target.ticketLabel} has no clone record; removing sandbox ${box.name} by name, skipping the git remote step`);
    if (await removeSandboxGuarded(deps, target, { skipSync: true })) removed += 1;
  }
  return removed;
}

/**
 * The ticket's core changed. The old core's sandbox is synced and removed
 * (guarded) and the stored provider session id
 * dropped, so a foreign id never reaches a different core.
 */
export async function switchProviderOp(
  deps: SandboxLifecycleDeps & { readonly clearSession: (ticketId: number) => void },
  target: SandboxSyncTarget,
  newCore: string,
): Promise<boolean> {
  if (target.core === newCore) return true;
  // The sandbox name carries the core, so ANY core change orphans the old one (sbx claude → codex too).
  if (!(await removeSandboxGuarded(deps, target))) return false;
  deps.clearSession(target.ticketId);
  return true;
}

export interface ReconcileTicket {
  readonly id: number;
  readonly sessionId: string | null;
  readonly sessionProvider: string | null;
  /** The recorded placement backend; `null`/absent = none recorded, so the core's sandbox kind is the fallback. */
  readonly placementBackend?: BackendKind | null;
  /** The `remotes.<name>` of a recorded ssh placement; absent/`null` = unknown, so a missing box proves nothing (D824). */
  readonly placementRemote?: string | null;
}

export interface ReconcileResult {
  readonly running: readonly number[];
  readonly stopped: readonly number[];
  /** Owned sandboxed tickets whose sandbox is gone: their session id was dropped. */
  readonly missing: readonly number[];
  readonly orphans: readonly ProjectSandbox[];
}

/**
 * Activation recovery (arch:AC-32). Running sandboxes are adopted on the next
 * open (preflight lists them, so the runner reattaches by name, never creates a
 * duplicate); stopped ones stay stopped; a missing one gets a fresh provider
 * session. A runner whose listing failed proves nothing missing. Another
 * window's tickets are left alone; sandboxes with no live ticket are orphans.
 */
export function reconcileSandboxes(
  inv: SandboxInventory,
  live: readonly ReconcileTicket[],
  owns: (ticketId: number) => boolean,
  clearSession: (ticketId: number) => void,
): ReconcileResult {
  const liveIds = new Set(live.map((t) => t.id));
  const listed = (kind: BackendKind, remote?: string): boolean => !listingFailedFor(inv.errors, kind, remote);
  const running: number[] = [], stopped: number[] = [], missing: number[] = [];
  for (const t of live) {
    if (!owns(t.id)) continue;
    const box = inv.sandboxes.find((s) => s.ticketId === t.id && s.stray !== true && s.core === t.sessionProvider);
    if (box) (box.state === 'running' ? running : stopped).push(t.id);
    else {
      // Recorded placement decides (arch:AC-32); a core only tells which sandbox kind it would use.
      const kind = t.placementBackend ?? sandboxKindOfCore(t.sessionProvider);
      // An ssh listing is per remote: only the ticket's OWN remote can prove its workspace missing. A failed
      // or unconfirmed remote is unknown and keeps the session (D824: never treat unreachable as absent).
      const remote = t.placementRemote;
      if (kind === 'ssh') {
        if (remote != null && t.sessionId !== null && listed('ssh', remote)) {
          clearSession(t.id);
          missing.push(t.id);
        }
        continue;
      }
      if (kind !== 'host' && t.sessionId !== null && listed(kind)) {
        clearSession(t.id);
        missing.push(t.id);
      }
    }
  }
  return { running, stopped, missing, orphans: inv.sandboxes.filter((s) => s.stray !== true && (s.invalidCore === true || !liveIds.has(s.ticketId))) };
}

export interface IdleTicket {
  readonly id: number;
  readonly updatedAtMs: number;
  /** A terminal/session is open: never stopped under it. */
  readonly sessionOpen: boolean;
}

/**
 * Running sandboxes to stop for idleness: owned by this window, live ticket,
 * no open session, ticket untouched longer than the threshold. Stop, never remove.
 * A gate in flight for the ticket defers the stop: it would kill the gate's
 * process group (T1008), which reads as a gate failure no commit can fix.
 */
export function idleSandboxes(
  inv: SandboxInventory,
  tickets: readonly IdleTicket[],
  owns: (ticketId: number) => boolean,
  nowMs: number,
  thresholdMs: number,
  gateRunning?: (ticketId: number) => boolean,
): ProjectSandbox[] {
  const idle = new Set(tickets.filter((t) => !t.sessionOpen && nowMs - t.updatedAtMs > thresholdMs).map((t) => t.id));
  return inv.sandboxes.filter((s) => s.stray !== true && s.state === 'running' && idle.has(s.ticketId) && owns(s.ticketId) && gateRunning?.(s.ticketId) !== true);
}

/** A sandbox named for a core no runner hosts has no runner to dispose it: remove the named object directly. */
async function removeInvalidCoreSandbox(deps: SandboxLifecycleDeps, o: ProjectSandbox): Promise<void> {
  // An ssh box is removed on its remote by its own guarded dispose, never by `docker rm` or `sbx rm` (D824).
  if (o.runner === 'ssh') {
    const removal = await removeListedSshBox(deps, o);
    if (!removal.ok) throw new Error(disposeFailures(removal));
    return;
  }
  if (o.runner === 'sbx') await deps.releaseGrant?.(o.name);
  const removal = await removeVerified(deps, async () => {
    if (o.runner === 'sbx') return disposeResult([disposeStep('sbx rm', await (deps.proc ?? NODE_SBX_PROCESS).run('sbx', ['rm', '--force', o.name]))]);
    const docker = deps.dockerProc ?? NODE_DOCKER_PROCESS;
    // The agent container is `--rm`: an orphan found by its volumes has no container, so the volumes are what keep it listed.
    const container = await docker.run('docker', ['rm', '--force', o.name]);
    const volumes = await docker.run('docker', ['volume', 'rm', '--force', `${o.name}-repo`, `${o.name}-data`]);
    return disposeResult([disposeStep('docker rm', container), disposeStep('docker volume rm', volumes)]);
  }, (s) => s.name === o.name);
  if (!removal.ok) throw new Error(disposeFailures(removal));
}

/** An orphan in a confirm or a warning: an ssh box also names its remote, because one name can exist on two remotes. */
function orphanLabel(o: ProjectSandbox): string {
  return o.remote === undefined ? o.name : `${o.name} on ${o.remote}`;
}

/** `karst.sandbox.cleanupOrphans`: remove this project's orphan sandboxes, only on confirmation. */
export async function cleanupOrphansOp(deps: SandboxLifecycleDeps, liveTicketIds: ReadonlySet<number>): Promise<number> {
  const inv = await inventoryOf(deps);
  const orphans = inv.sandboxes.filter((s) => s.stray !== true && (s.invalidCore === true || !liveTicketIds.has(s.ticketId)));
  if (orphans.length === 0) {
    deps.notify.info('This project has no orphan sandboxes.');
    return 0;
  }
  const choice = await deps.choose(
    `Remove ${plural(orphans.length, 'orphan sandbox', 'orphan sandboxes')} of this project? ${orphans.map(orphanLabel).join(', ')}`,
    [REMOVE_ORPHANS, CANCEL],
  );
  if (choice !== REMOVE_ORPHANS) return 0;
  let removed = 0;
  for (const o of orphans) {
    try {
      if (o.runner === 'ssh') {
        // A listed ssh orphan goes to the ssh runner of its own remote, never to `docker rm` or `sbx rm` (D824).
        const removal = await removeListedSshBox(deps, o);
        if (!removal.ok) throw new Error(disposeFailures(removal));
      } else if (o.invalidCore) await removeInvalidCoreSandbox(deps, o);
      else {
        // A listed orphan is removed by its own runner, never by the placement's (D826).
        // Stryker disable next-line StringLiteral: equivalent, a removal reads no branch
        const removal = await removeRunner(deps, sandboxRunnerFor(listedBoxDeps(deps), o.core, o.ticketId)!, { hostWorktreePath: deps.worktreeOf?.(o.ticketId) ?? '', branch: '' }, (s) => s.name === o.name);
        if (!removal.ok) throw new Error(disposeFailures(removal));
        if (!deps.worktreeOf?.(o.ticketId)) deps.debug?.(`sandbox orphan ${o.name}: no recorded worktree, skipped the host remote step`);
      }
      await deps.bridges?.dispose(o.ticketId);
      removed += 1;
    } catch (err) {
      deps.notify.warn(`The orphan sandbox ${orphanLabel(o)} was not removed: ${reasonText(err)}`);
    }
  }
  deps.notify.info(`Removed ${plural(removed, 'orphan sandbox', 'orphan sandboxes')}.`);
  return removed;
}

/** `Forget remote workspace` (D830, edit 5): the ONE manual exit of an unusable remote placement. */
export const FORGET_REMOTE = 'Forget remote workspace';
/** Offered only when the remote is declared, confirmed and answers (a failed sync cancels the forget). */
export const SYNC_FIRST = 'Sync first';
/** How far apart the two failed probes must be before `Forget remote workspace` is offered (D830). */
export const FORGET_UNREACHABLE_MS = 30_000;

/** The D553 confirm action of an unconfirmed but still declared remote. */
export function confirmRemoteChoice(name: string): string {
  return `Confirm remote '${name}'`;
}

/**
 * The in-memory probe history of the forget rule: the first unreachable probe
 * per ticket, and the tickets whose remote failed two probes at least
 * `FORGET_UNREACHABLE_MS` apart (`qualified`). Held by the window wiring, never
 * persisted: a reload starts the two-probe count again, which only means the
 * user waits one more 30 s window.
 */
export interface ForgetProbeMemory {
  readonly unreachableAt: Map<number, number>;
  readonly qualified: Set<number>;
}

export function newForgetProbeMemory(): ForgetProbeMemory {
  return { unreachableAt: new Map(), qualified: new Set() };
}

/**
 * The ONE probe rule of "Forget remote workspace" (D830 step 5), shared by the
 * palette op and the dashboard reader. `unknown` (unreachable) qualifies the
 * ticket once an unreachable probe comes at least `FORGET_UNREACHABLE_MS` after
 * the FIRST unreachable probe of the run. A later unreachable probe never moves
 * that anchor, so a fast retry still qualifies. `present` before that restarts
 * the run; `absent` changes nothing. Returns whether the ticket is qualified.
 */
export function recordForgetProbe(memory: ForgetProbeMemory, ticketId: number, state: SandboxProbe['state'], now: number): boolean {
  if (state === 'unknown') {
    const first = memory.unreachableAt.get(ticketId);
    if (first === undefined) memory.unreachableAt.set(ticketId, now);
    else if (now - first >= FORGET_UNREACHABLE_MS) memory.qualified.add(ticketId);
  } else if (state === 'present' && !memory.qualified.has(ticketId)) {
    memory.unreachableAt.delete(ticketId);
  }
  return memory.qualified.has(ticketId);
}

/**
 * The host seams that only the forget path needs. Kept apart from
 * `SandboxLifecycleDeps` so a stop/remove/sync caller names none of them.
 */
export interface ForgetRemoteOps {
  /** The manifest's `remotes`, read now (a removed remote is `unknown`, never a host fallback: D826). */
  readonly remotes: () => Readonly<Record<string, RemoteDef>> | undefined;
  /** The dir of `ssh-trust.json` and `ssh-strays.json` (globalStorage), or undefined when unreadable. */
  readonly trustDir: () => string | undefined;
  /** A driver round is running: a placement may not change under it. */
  readonly roundRunning?: (ticketId: number) => boolean;
  /** `clearPlacement(store, ticketId)` (D830 step 5c). */
  readonly clearPlacement: (ticketId: number) => void;
  /** Clear the ticket's session ids for its own core (a new launch mints a fresh one). */
  readonly clearSession: (ticketId: number) => void;
  /** D556: stop the evidence forwarder of the ticket. */
  readonly stopBridgeForwarder?: (ticketId: number) => void | Promise<void>;
  /** D823: close the ticket's `-L`/`-R` tunnels for the forgotten workspace. */
  readonly closeTunnels?: (remote: string, sandboxName: string, ticketId: number) => void | Promise<void>;
  /** Drop a `pendingStop` record of the forgotten workspace (there is nothing left to stop). */
  readonly dropPendingStop?: (ticketId: number, sandboxName: string) => void | Promise<void>;
  /** D553: the confirm action offered for an unconfirmed remote (no ssh runs here). */
  readonly confirmRemote?: (name: string, def: RemoteDef) => void | Promise<void>;
  /** The backend the next launch will use, for the step 5e notice. */
  readonly effectiveBackend: (ticketId: number) => string;
  readonly probeMemory: ForgetProbeMemory;
  readonly now?: () => number;
}

export interface ForgetRemoteDeps extends SandboxLifecycleDeps {
  readonly forget: ForgetRemoteOps;
}

/** `n` commits, or `unknown` when the remote could not be asked (no ssh for an unconfirmed one). */
function commitCount(n: number | undefined): string {
  return n === undefined ? 'unknown' : plural(n, 'commit', 'commits');
}

/**
 * The commit count not on the host, from the remote clone (D830 step 5b). One
 * ssh call, made ONLY when the remote is declared and confirmed; any failure is
 * `unknown`, never a guessed 0.
 */
async function remoteUnsyncedCount(deps: ForgetRemoteDeps, def: RemoteDef, name: string): Promise<number | undefined> {
  // The window's runner deps carry no `ssh`: fall back to the real process, as `sshRunnerFor` does.
  // Stryker disable next-line OptionalChaining: equivalent, a remote is reached only through a defined sshRunner (a missing one probes blocked, never present)
  const ssh = deps.sshRunner?.ssh ?? NODE_SSH_PROCESS;
  // Stryker disable next-line OptionalChaining: equivalent, sshRunner is defined here (its ssh was read above)
  const controlDir = deps.sshRunner?.controlDir ?? sshControlDir();
  const repo = `${def.remoteDir.replace(/\/+$/, '')}/${name}/repo`;
  const script = `# karst-forget-count\ngit -C ${sshQuote(repo)} rev-list --count HEAD --not ${sshQuote('--glob=refs/karst/base/*')} 2>/dev/null`;
  try {
    const out = await ssh.run(sshArgv(def, controlDir, script), { maxStdoutBytes: 1024, signal: AbortSignal.timeout(20_000) });
    if (out.transport === true || out.code !== 0) return undefined;
    // `Number` ignores leading and trailing whitespace, so the newline of the count needs no trim.
    const n = Number(out.stdout);
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  }
  // Stryker disable next-line BlockStatement: equivalent, an empty catch also returns undefined
  catch {
    return undefined;
  }
}

/**
 * `Forget remote workspace` (D830, edit 5): the ONE manual exit for a ticket
 * whose remote placement is unusable. It is never automatic, because moving a
 * sandboxed ticket to the host without the user's action is exactly what
 * `arch:AC-31`/`arch:AC-36` forbid.
 *
 * Allowed only when the recorded backend is `ssh`, no driver round runs, and the
 * runner is NOT usable:
 * - the remote is no longer in `karst.yml` (`unknown`, D826), or
 * - `isRemoteTrusted` is false (no record, or a changed field: D553), or
 * - `probeSandbox` was unreachable twice, at least `FORGET_UNREACHABLE_MS` apart.
 *
 * The remote files are never deleted here: a stray record is written (D824) and
 * only its own `Delete` removes the workspace, once the remote answers.
 * Returns whether the workspace was forgotten.
 */
export async function forgetRemoteWorkspaceOp(deps: ForgetRemoteDeps, target: SandboxSyncTarget): Promise<boolean> {
  if (!deps.owns(target.ticketId)) {
    deps.notify.warn(`The remote workspace of ${target.ticketLabel} stays. Another window owns the ticket.`);
    return false;
  }
  if (deps.forget.roundRunning?.(target.ticketId) === true) {
    deps.notify.warn(`${target.ticketLabel} stays: a round is running. Forget the remote workspace after it settles.`);
    return false;
  }
  const placement = deps.placementOf(target.ticketId);
  if (placement?.backend !== 'ssh') {
    deps.notify.warn(`${target.ticketLabel} has no remote workspace to forget.`);
    return false;
  }
  const sshTarget = sshPlacementTarget(placement);
  if (sshTarget === undefined) {
    deps.notify.warn(`The remote workspace of ${target.ticketLabel} stays: the placement names no remote.`);
    return false;
  }
  const remote = sshTarget.remote;
  const name = sshTarget.sandboxName;
  const def = deps.forget.remotes()?.[remote];
  const trustDir = deps.forget.trustDir();
  const trusted = def !== undefined && trustDir !== undefined
    && isRemoteTrusted(readRemoteTrust(trustDir, deps.debug), remote, def);

  /**
   * The remote answered in this call after it qualified as unreachable (a
   * declared, confirmed remote only). A declared, confirmed remote that answers
   * WITHOUT that history has a usable runner, so the forget is refused.
   */
  let reached = false;
  const memory = deps.forget.probeMemory;
  if (trusted) {
    const runner = sshRunnerFor(deps.sshRunner, placement, {
      ticketId: target.ticketId, projectRoot: deps.projectRoot,
      hostWorktreePath: deps.worktreeOf?.(target.ticketId) ?? deps.projectRoot,
    });
    const probe = await probeOf(runner);
    const qualified = recordForgetProbe(memory, target.ticketId, probe.state, (deps.forget.now ?? Date.now)());
    if (probe.state === 'present') {
      if (!qualified) {
        deps.notify.warn(`The remote workspace of ${target.ticketLabel} stays: ssh remote ${remote} answers, so the workspace is usable. Karst offers "Forget remote workspace" only for a remote that is removed, not confirmed, or unreachable in two probes at least 30 s apart.`);
        return false;
      }
      reached = true;
    } else if (probe.state === 'absent') {
      deps.notify.warn(`${target.ticketLabel} has no remote workspace on '${remote}' to forget.`);
      return false;
    } else {
      // `unknown` is the unreachable case: it needs TWO failed probes 30 s apart.
      if (!qualified) {
        deps.notify.warn(`ssh remote ${remote} did not answer. Karst offers "Forget remote workspace" after a failed probe at least 30 s after the first one, so a short drop is not mistaken for a dead remote.`);
        return false;
      }
    }
  }

  const path = def === undefined ? name : `${def.remoteDir.replace(/\/+$/, '')}/${name}`;
  // `reached` is set only for a trusted remote, and a trusted remote is a declared one, so `def` is defined.
  const count = reached ? await remoteUnsyncedCount(deps, def!, name) : undefined;
  const where = def === undefined ? `remote '${remote}' (no longer in karst.yml)` : `remote '${remote}' (${def.user}@${def.host}:${String(def.port ?? 22)})`;
  const detail = [
    `Forget the remote workspace of ${target.ticketLabel} on ${where}?`,
    path,
    `${commitCount(count)} not on the host.`,
    'The remote work is lost; karst records the folder as a stray and deletes nothing until the remote answers.',
  ].join('\n');
  // D553: for an unconfirmed remote karst runs NO ssh, so its only other action is the confirm.
  const confirm = def === undefined || trusted ? undefined : confirmRemoteChoice(remote);
  const choices = reached ? [SYNC_FIRST, FORGET_REMOTE, CANCEL] : [confirm, FORGET_REMOTE, CANCEL].filter((c): c is string => c !== undefined);
  let choice = await deps.choose(detail, choices);
  if (choice === SYNC_FIRST) {
    const synced = await ensureSandboxSynced(deps, target);
    if (!synced.ok) {
      deps.notify.warn(`The remote workspace of ${target.ticketLabel} was not forgotten: the sync failed (${synced.reason}).`);
      return false;
    }
    choice = await deps.choose(detail, [FORGET_REMOTE, CANCEL]);
  }
  if (choice === confirm) {
    if (def !== undefined) await deps.forget.confirmRemote?.(remote, def);
    return false;
  }
  if (choice !== FORGET_REMOTE) return false;

  try {
    deps.forget.clearPlacement(target.ticketId);
    deps.forget.clearSession(target.ticketId);
    await deps.bridges?.dispose(target.ticketId);
    await deps.forget.stopBridgeForwarder?.(target.ticketId);
    await deps.forget.closeTunnels?.(remote, name, target.ticketId);
    await deps.forget.dropPendingStop?.(target.ticketId, name);
  } catch (err) {
    deps.notify.error(`The remote workspace of ${target.ticketLabel} was not forgotten: ${reasonText(err)}`);
    return false;
  }
  if (trustDir !== undefined) {
    await addSshStray(trustDir, {
      remote,
      ...(def === undefined ? {} : { userHost: `${def.user}@${def.host}:${String(def.port ?? 22)}` }),
      path,
      ticketId: target.ticketId,
      forgottenAt: new Date((deps.forget.now ?? Date.now)()).toISOString(),
    }, deps.debug);
  }
  memory.unreachableAt.delete(target.ticketId);
  memory.qualified.delete(target.ticketId);
  deps.notify.info(`Forgot the remote workspace of ${target.ticketLabel}. It now runs on ${deps.forget.effectiveBackend(target.ticketId)} on the next launch.`);
  return true;
}
