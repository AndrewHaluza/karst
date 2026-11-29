import { isRemoteTrusted, readRemoteTrust } from '../../agent/ssh/remoteTrust.js';
import type { TicketPlacement } from '../../store/placement.js';
import { FORGET_UNREACHABLE_MS, recordForgetProbe, type ForgetProbeMemory } from './sandboxLifecycleOps.js';
import { probeOf } from './sandboxSyncOps.js';
import { sshPlacementTarget } from './sshPlacementOps.js';
import { sshRunnerFor, type SshRunnerDeps } from './sshRunnerFor.js';

/**
 * The dashboard's sync reader of the probe part of "Forget remote workspace"
 * (D830 step 5 and step 6). The static part (a removed or unconfirmed remote)
 * is `forgetReasonOf` in `sandboxView.ts`; this reader adds the third case: a
 * declared, confirmed remote that did not answer in two probes at least
 * `FORGET_UNREACHABLE_MS` apart.
 *
 * It shares the probe history and the rule (`recordForgetProbe`) with the
 * palette op, so the two never disagree. It probes in the background, at most
 * once per `FORGET_UNREACHABLE_MS` per ticket, and only a recorded ssh placement
 * on a declared, confirmed remote: any other ticket gets no ssh call (D553).
 */
export interface ForgetAvailabilityDeps {
  readonly memory: ForgetProbeMemory;
  readonly sshRunner: SshRunnerDeps | undefined;
  readonly placementOf: (ticketId: number) => TicketPlacement | null;
  readonly projectRoot: () => string | undefined;
  readonly worktreeOf: (ticketId: number) => string | undefined;
  /** Called when a probe changed whether the ticket qualifies, so the dashboard re-pushes its state. */
  readonly onChange: (ticketId: number) => void;
  readonly debug?: (message: string) => void;
  readonly now?: () => number;
}

/** Present only when the ticket qualifies: `{ available: false }` would hide the static rule (`sandboxView.ts`). */
export type ForgetAvailability = { readonly available: true; readonly reason: string } | undefined;

export interface ForgetAvailabilityReader {
  read(ticketId: number): ForgetAvailability;
}

export function createForgetAvailability(deps: ForgetAvailabilityDeps): ForgetAvailabilityReader {
  const now = deps.now ?? Date.now;
  const probedAt = new Map<number, number>();
  const inFlight = new Set<number>();

  /** The remote of a probe-eligible ticket, else undefined (no ssh call). */
  const eligibleRemote = (placement: TicketPlacement | null): string | undefined => {
    const target = sshPlacementTarget(placement);
    const ssh = deps.sshRunner;
    if (target === undefined || ssh === undefined) return undefined;
    const def = ssh.remotes()?.[target.remote];
    if (def === undefined) return undefined;
    return isRemoteTrusted(readRemoteTrust(ssh.globalStorageDir, ssh.debug), target.remote, def) ? target.remote : undefined;
  };

  const probe = (ticketId: number, placement: TicketPlacement): void => {
    const worktree = deps.worktreeOf(ticketId);
    const projectRoot = deps.projectRoot() ?? worktree;
    // No root: the runner would refuse locally, and that `unknown` is not an unreachable remote.
    if (projectRoot === undefined) return;
    inFlight.add(ticketId);
    probedAt.set(ticketId, now());
    const before = deps.memory.qualified.has(ticketId);
    const runner = sshRunnerFor(deps.sshRunner, placement, { ticketId, projectRoot, hostWorktreePath: worktree ?? projectRoot });
    void probeOf(runner)
      .then((result) => {
        if (recordForgetProbe(deps.memory, ticketId, result.state, now()) !== before) deps.onChange(ticketId);
      })
      .catch((err: unknown) => deps.debug?.(`forget probe of ticket ${String(ticketId)} failed: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => inFlight.delete(ticketId));
  };

  return {
    read: (ticketId: number): ForgetAvailability => {
      const placement = deps.placementOf(ticketId);
      const remote = eligibleRemote(placement);
      // Stryker disable next-line ConditionalExpression: equivalent, a null placement has no remote; the check narrows the type.
      if (remote === undefined || placement === null) return undefined;
      const last = probedAt.get(ticketId);
      if (!inFlight.has(ticketId) && (last === undefined || now() - last >= FORGET_UNREACHABLE_MS)) probe(ticketId, placement);
      if (!deps.memory.qualified.has(ticketId)) return undefined;
      return { available: true, reason: `ssh remote '${remote}' did not answer in two probes at least 30 s apart` };
    },
  };
}
