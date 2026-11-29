import type {
  RestoredRecoveryResult,
  RestoredSessionDisposition,
} from './session.js';
import { randomUUID } from 'node:crypto';

/** The liveness check needed while reopening a restored terminal. */
export interface SessionLiveness {
  isOpen(ticketId: number): boolean;
}

/** The observed result of attempting to reopen a restored agent session. */
export type RestoredSessionOpenResult =
  | { kind: 'opened' }
  /** A terminal VS Code revived took the ticket over while this attempt ran. */
  | { kind: 'adopted' }
  | { kind: 'not-open' }
  | { kind: 'closed' }
  | { kind: 'timed-out' }
  | { kind: 'interrupted'; cleanupError?: unknown }
  | { kind: 'rejected'; error: unknown };

type ReadinessResult = Extract<
  RestoredSessionOpenResult,
  { kind: 'opened' | 'adopted' | 'closed' | 'timed-out' | 'interrupted' }
>;

interface PendingReadiness {
  launchId: string;
  result?: ReadinessResult;
  timer: ReturnType<typeof setTimeout>;
  promise: Promise<ReadinessResult>;
  resolve(result: ReadinessResult): void;
}

interface ReadinessWait {
  promise: Promise<ReadinessResult>;
  result(): ReadinessResult | undefined;
  cancel(): void;
}

/** Serializes durable state snapshots and exposes an awaitable flush boundary. */
export class SerializedStateWriter<T> {
  private queued: Promise<void> = Promise.resolve();

  constructor(
    private readonly write: (value: T) => PromiseLike<void>,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  enqueue(value: T): Promise<void> {
    this.queued = this.queued
      .then(() => this.write(value))
      .catch((error) => {
        this.onError(error);
      });
    return this.queued;
  }

  flush(): Promise<void> {
    return this.queued;
  }
}

/**
 * Bridges the synchronous terminal-launch path to the authoritative lifecycle
 * hook. A terminal object only proves that VS Code accepted creation; it does
 * not prove the agent process reached SessionStart or can accept input.
 */
export class SessionRecoveryLifecycle {
  private readonly pending = new Map<number, PendingReadiness>();
  private readonly activeLaunches = new Map<number, string>();
  private readonly retiredLaunches = new Set<string>();
  /** Launch ids this lifecycle issued or adopted; a hook id must be one of them. */
  private readonly knownLaunches = new Set<string>();
  /** Legacy adoption has no generation with which to distinguish safe hooks. */
  private readonly blockAll = new Set<number>();

  constructor(
    private readonly timeoutMs = 15_000,
    private readonly maxRetiredLaunches = 256,
  ) {}

  begin(ticketId: number): ReadinessWait {
    this.cancel(ticketId);
    const launchId = randomUUID();
    this.activeLaunches.set(ticketId, launchId);
    this.rememberKnown(launchId);
    this.blockAll.delete(ticketId);

    let resolve!: (result: ReadinessResult) => void;
    const promise = new Promise<ReadinessResult>((done) => {
      resolve = done;
    });
    const pending: PendingReadiness = {
      launchId,
      promise,
      resolve,
      timer: setTimeout(() => {
        if (pending.result) return;
        pending.result = { kind: 'timed-out' };
        pending.resolve(pending.result);
      }, this.timeoutMs),
    };
    this.pending.set(ticketId, pending);

    return {
      promise,
      result: () => pending.result,
      cancel: () => {
        if (this.pending.get(ticketId) !== pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(ticketId);
      },
    };
  }

  /** The generation a new terminal for this ticket must put in its hook URL. */
  currentLaunchId(ticketId: number): string | undefined {
    return this.activeLaunches.get(ticketId);
  }

  /**
   * Restore the generation baked into an adopted terminal's hook URL. Legacy
   * terminals have no persisted identity, so their hooks remain quarantined:
   * accepting an unknown generation could let a disposed duplicate take over.
   */
  adoptLaunch(ticketId: number, launchId: string | undefined): void {
    // An adoption can land in the middle of a replacement attempt for the same
    // ticket. That attempt must be told, not merely dropped: its waiter would
    // otherwise hang until the timeout and then dispose the adopted terminal
    // as a failed launch.
    this.supersede(ticketId);
    const previous = this.activeLaunches.get(ticketId);
    if (previous !== undefined && previous !== launchId) {
      this.rememberRetired(previous);
    }

    if (launchId === undefined || launchId.length === 0) {
      this.activeLaunches.delete(ticketId);
      this.blockAll.add(ticketId);
      return;
    }

    this.activeLaunches.set(ticketId, launchId);
    this.rememberKnown(launchId);
    this.blockAll.delete(ticketId);
  }

  /** Allocate a generation for an ordinary (non-recovery) session launch. */
  startLaunch(ticketId: number): string {
    const pending = this.pending.get(ticketId);
    if (pending) return pending.launchId;
    const launchId = randomUUID();
    this.activeLaunches.set(ticketId, launchId);
    this.rememberKnown(launchId);
    this.blockAll.delete(ticketId);
    return launchId;
  }

  sessionStarted(ticketId: number, launchId: string | undefined): void {
    const pending = this.pending.get(ticketId);
    if (
      !pending ||
      pending.result ||
      launchId === undefined ||
      launchId !== pending.launchId ||
      !this.isCurrentHook(ticketId, launchId)
    ) {
      return;
    }
    clearTimeout(pending.timer);
    pending.result = { kind: 'opened' };
    pending.resolve(pending.result);
  }

  sessionClosed(ticketId: number, launchId: string | undefined): void {
    if (launchId !== undefined) {
      this.rememberRetired(launchId);
      if (this.activeLaunches.get(ticketId) === launchId) {
        this.activeLaunches.delete(ticketId);
      }
    }
    const pending = this.pending.get(ticketId);
    if (!pending || launchId !== pending.launchId) return;
    clearTimeout(pending.timer);
    // A close wins even when SessionStart raced just ahead of it but the command
    // has not completed yet. The replacement is not usable in that ordering.
    const firstResult = pending.result === undefined;
    pending.result = { kind: 'closed' };
    if (firstResult) pending.resolve(pending.result);
  }

  /** Quarantine hooks from a failed replacement until its terminal closes. */
  retire(ticketId: number): void {
    const launchId = this.activeLaunches.get(ticketId);
    if (launchId !== undefined) {
      this.rememberRetired(launchId);
      this.activeLaunches.delete(ticketId);
    }
  }

  isCurrentHook(ticketId: number, launchId: string | undefined): boolean {
    // An unidentified hook is never current: the launch id is the secret.
    if (launchId === undefined) return false;
    if (this.blockAll.has(ticketId)) return false;
    if (this.retiredLaunches.has(launchId)) return false;
    const activeLaunch = this.activeLaunches.get(ticketId);
    if (activeLaunch !== undefined) return launchId === activeLaunch;
    // No active launch: admit only an id recovery knows (adopted or issued).
    return this.knownLaunches.has(launchId);
  }

  /** Resolve every readiness waiter before extension teardown closes the store. */
  shutdown(): void {
    for (const [ticketId, pending] of this.pending) {
      clearTimeout(pending.timer);
      if (!pending.result || pending.result.kind === 'opened') {
        const unresolved = pending.result === undefined;
        pending.result = { kind: 'interrupted' };
        if (unresolved) pending.resolve(pending.result);
      }
    }
    for (const [ticketId, launchId] of this.activeLaunches) {
      this.rememberRetired(launchId);
    }
    this.activeLaunches.clear();
  }

  private rememberKnown(launchId: string): void {
    this.knownLaunches.delete(launchId);
    this.knownLaunches.add(launchId);
    while (this.knownLaunches.size > this.maxRetiredLaunches) {
      const oldest = this.knownLaunches.values().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.knownLaunches.delete(oldest);
    }
  }

  private rememberRetired(launchId: string): void {
    this.retiredLaunches.delete(launchId);
    this.retiredLaunches.add(launchId);
    while (this.retiredLaunches.size > this.maxRetiredLaunches) {
      const oldest = this.retiredLaunches.values().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      this.retiredLaunches.delete(oldest);
    }
  }

  private cancel(ticketId: number): void {
    const pending = this.pending.get(ticketId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(ticketId);
  }

  /** Settle a pending attempt that an adopted terminal has just replaced. */
  private supersede(ticketId: number): void {
    const pending = this.pending.get(ticketId);
    this.cancel(ticketId);
    if (!pending || pending.result) return;
    pending.result = { kind: 'adopted' };
    pending.resolve(pending.result);
  }
}

/**
 * Launch a replacement and wait for its SessionStart hook. Command completion
 * and a terminal map entry are necessary but insufficient readiness signals.
 *
 * `readyOnOpen` (D555): for a direct ssh recovery whose live tmux session was
 * probed before `open`, the attach IS the readiness — no new SessionStart is
 * produced, so the caller returns `opened` once the terminal is open. A
 * `closed`/`interrupted`/`adopted` observation still wins, and a fresh launch
 * (false) waits for SessionStart as before.
 */
export async function resumeRestoredSession(
  sessions: SessionLiveness,
  lifecycle: SessionRecoveryLifecycle,
  ticketId: number,
  open: (ticketId: number) => PromiseLike<unknown>,
  readyOnOpen = false,
): Promise<RestoredSessionOpenResult> {
  const readiness = lifecycle.begin(ticketId);
  try {
    try {
      await open(ticketId);
    } catch (error) {
      const observed = readiness.result();
      if (observed?.kind === 'interrupted') return observed;
      return { kind: 'rejected', error };
    }

    const observed = readiness.result();
    if (
      observed?.kind === 'closed' ||
      observed?.kind === 'interrupted' ||
      // The ticket already has a live terminal — the revived one this attempt
      // was racing. Nothing about the launch matters after that.
      observed?.kind === 'adopted'
    ) {
      return observed;
    }
    if (!sessions.isOpen(ticketId)) return { kind: 'not-open' };
    if (observed) return observed;
    if (readyOnOpen) return { kind: 'opened' };
    return await readiness.promise;
  } finally {
    readiness.cancel();
  }
}

export interface RecoverySessions extends SessionLiveness {
  /**
   * Dispose the failed generation. `{ reason: 'recovery' }` marks karst's own
   * disposal (D830): a remote agent is KEPT, because a transport failure may
   * have caused the failed attach while the tmux session still lives.
   */
  disposeSession(ticketId: number, opts?: { readonly reason?: 'replace' | 'recovery' }): void;
}

/**
 * Complete one replacement attempt, quarantining and disposing any terminal
 * that failed readiness so late hooks cannot revive its DB liveness.
 */
export async function recoverSession(
  sessions: RecoverySessions,
  lifecycle: SessionRecoveryLifecycle,
  ticketId: number,
  open: (ticketId: number) => PromiseLike<unknown>,
  readyOnOpen = false,
): Promise<RestoredSessionOpenResult> {
  const outcome = await resumeRestoredSession(
    sessions,
    lifecycle,
    ticketId,
    open,
    readyOnOpen,
  );
  if (
    outcome.kind !== 'opened' &&
    outcome.kind !== 'adopted' &&
    sessions.isOpen(ticketId)
  ) {
    lifecycle.retire(ticketId);
    try {
      // D830: a FAILED attach never proves the remote session is dead (a dropped
      // transport leaves tmux running), so recovery keeps it: no kill, no
      // pendingStop. The user's Stop, a close of the ticket, or Forget ends it.
      sessions.disposeSession(ticketId, { reason: 'recovery' });
    } catch (error) {
      if (outcome.kind === 'interrupted') {
        return { ...outcome, cleanupError: error };
      }
      // Retirement is best-effort cleanup after a recovery failure. Preserve
      // that failure as a result so the caller still applies its idle,
      // ownership-removal, persistence, logging, and UI-refresh fallback.
      return { kind: 'rejected', error };
    }
  }
  return outcome;
}

export interface RecoveryCandidate {
  id: number;
  agentState: string | null;
  canResume: boolean;
  hasWorktree: boolean;
}

export interface BackgroundRecoveryResult extends RestoredRecoveryResult {
  /** Persisted ownership that no longer has active DB liveness in this window. */
  discard: number[];
}

export type RecoveryOutcomeDisposition =
  | 'ready'
  | 'retry-next-activation'
  | 'abandon';

/** Decide whether recovery completion may clear durable ownership and liveness. */
export function recoveryOutcomeDisposition(
  outcome: RestoredSessionOpenResult,
): RecoveryOutcomeDisposition {
  if (outcome.kind === 'opened' || outcome.kind === 'adopted') return 'ready';
  if (outcome.kind === 'interrupted') return 'retry-next-activation';
  return 'abandon';
}

export type SessionOwnershipAction = 'add' | 'remove' | 'keep';

/**
 * Keep the per-window recovery registry aligned with hooks handled by this
 * window. In particular, Stop removes ownership before another window can make
 * the shared DB row running and accidentally revive this window's stale claim.
 */
export function sessionOwnershipAction(
  hookEventName: string | undefined,
  hasLiveTerminal: boolean,
): SessionOwnershipAction {
  if (hookEventName === 'Stop' || hookEventName === 'SessionEnd') {
    return 'remove';
  }
  if (
    hasLiveTerminal &&
    (hookEventName === 'SessionStart' ||
      hookEventName === 'UserPromptSubmit' ||
      hookEventName === 'PostToolUse')
  ) {
    return 'add';
  }
  return 'keep';
}

/** Classify a visible tagged terminal after current-project ownership is known. */
export function classifyRestoredSession(
  ticket: Pick<RecoveryCandidate, 'canResume' | 'hasWorktree'> | undefined,
): RestoredSessionDisposition {
  if (!ticket) return 'ignore';
  return ticket.canResume && ticket.hasWorktree ? 'resume' : 'idle';
}

/**
 * Recover hidden terminals from this window's persisted ownership list. VS Code
 * does not restore `hideFromUser` terminals, so DB liveness is the only durable
 * signal after the extension host is recreated.
 */
export function planBackgroundSessionRecovery(
  tickets: readonly RecoveryCandidate[],
  ownedTicketIds: readonly number[],
): BackgroundRecoveryResult {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket]));
  const result: BackgroundRecoveryResult = {
    resume: [],
    idle: [],
    discard: [],
  };

  for (const ticketId of ownedTicketIds) {
    const ticket = byId.get(ticketId);
    if (
      !ticket ||
      (ticket.agentState !== 'running' && ticket.agentState !== 'waiting')
    ) {
      result.discard.push(ticketId);
      continue;
    }
    if (ticket.canResume && ticket.hasWorktree) result.resume.push(ticket.id);
    else result.idle.push(ticket.id);
  }
  return result;
}

/** Merge visible-terminal and hidden-ownership recovery without double launches. */
export function planSessionRecovery(
  tickets: readonly RecoveryCandidate[],
  ownedTicketIds: readonly number[],
  restored: RestoredRecoveryResult,
): BackgroundRecoveryResult {
  const background = planBackgroundSessionRecovery(tickets, ownedTicketIds);
  const adopted = new Set([...restored.resume, ...restored.idle]);
  return {
    resume: background.resume.filter((id) => !adopted.has(id)),
    idle: background.idle.filter((id) => !adopted.has(id)),
    discard: background.discard.filter((id) => !adopted.has(id)),
  };
}

/**
 * A late SessionEnd from the disposed terminal must not overwrite the running
 * state established by its replacement. Once the managed replacement closes,
 * the ordinary SessionEnd state is safe to apply again.
 */
export function shouldApplySessionHookState(
  sessions: SessionLiveness,
  lifecycle: Pick<SessionRecoveryLifecycle, 'isCurrentHook' | 'currentLaunchId'>,
  ticketId: number,
  payload: { hook_event_name?: string; launchId?: string },
  opts?: { adopt?: (ticketId: number) => void; onRefused?: (ticketId: number, launchId: string | undefined, activeLaunchId: string | undefined) => void },
): boolean {
  const current = opts?.adopt === undefined
    ? lifecycle.isCurrentHook(ticketId, payload.launchId)
    : isCurrentHookAfterAdopt(lifecycle, opts.adopt, ticketId, payload.launchId);
  if (!current) {
    opts?.onRefused?.(ticketId, payload.launchId, lifecycle.currentLaunchId(ticketId));
    return false;
  }
  return payload.hook_event_name !== 'SessionEnd' || !sessions.isOpen(ticketId);
}

/**
 * Hook generation check that first adopts a revived terminal (arch:AC-37). After a reload the
 * restored terminal is adopted lazily, so a turn-end hook can arrive before anything adopted it
 * and would be refused. With no active launch, give `adopt` one chance (it may adopt the
 * restored session and its launch id), then check again. A hook of any other launch stays refused.
 */
export function isCurrentHookAfterAdopt(
  lifecycle: Pick<SessionRecoveryLifecycle, 'isCurrentHook' | 'currentLaunchId'>,
  adopt: (ticketId: number) => void,
  ticketId: number,
  launchId: string | undefined,
): boolean {
  if (lifecycle.isCurrentHook(ticketId, launchId)) return true;
  if (launchId === undefined || lifecycle.currentLaunchId(ticketId) !== undefined) return false;
  adopt(ticketId);
  return lifecycle.isCurrentHook(ticketId, launchId);
}
