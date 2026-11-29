import { existsSync } from 'node:fs';
import { sessionReaderEnv } from '../../agent/accounts/registry.js';
import type { Store } from '../../store/db.js';
import type { AgentProvider } from '../../manifest/types.js';
import type { HookChannelRecorder } from '../../diagnostics/hookChannel.js';
import { CONTAINER_REPO } from '../../agent/docker/dockerRunArgs.js';
import {
  agyWatchTick,
  findConversationForWorktree,
  openAgyConversationDb,
  readAgyConversationIdle,
  resolveAgyAppDataDir,
  type AgyConversationSnapshot,
  type AgyWatchState,
} from '../../agent/agyConversationWatch.js';
import { agyUsageTick, type AgyConversationUsage, type AgyUsageState } from '../../agent/agyUsageWatch.js';
import { dispatchHook, type HookPayload } from '../../hooks/dispatch.js';
import { listWorktreesByTicket } from '../../store/dashboard.js';
import { getSessionLaunchId, getTicket } from '../../store/tickets.js';

/** How often the Agy conversation watch re-sweeps live terminals. */
export const AGY_WATCH_INTERVAL_MS = 10_000;

/** The slice of `TerminalIdentity` the sweep needs to route an event. */
export interface AgyTerminalNamed {
  readonly ticketId: number;
  readonly launchId?: string;
  readonly identity?: { readonly provider?: string };
}

export interface AgyWatchLoopDeps {
  readonly store: Store;
  /** The terminals currently open in the window. */
  readonly listTerminals: () => Iterable<unknown>;
  /** Optional directory where the container mirrors agy app data for sandboxed tickets. */
  readonly sandboxAppDataDir?: (ticketId: number) => string | undefined;
  /** Resolve a terminal to its ticket identity, or `undefined` if unnamed. */
  readonly identifyTerminal: (terminal: unknown) => AgyTerminalNamed | undefined;
  /**
   * The workspace a terminal was launched in, when recoverable. A GRAPH node or
   * planner session runs in its own workspace, not the ticket worktree, and
   * writes its conversation with that cwd — so the conversation lookup needs it.
   */
  readonly terminalWorkspacePath?: (terminal: unknown) => string | undefined;
  /** Per-ticket memory of the lifecycle watch (conversation db, pending state). */
  readonly agyWatchStates: Map<number, AgyWatchState>;
  /** Per-ticket memory of the usage watch (last emitted event id). */
  readonly agyUsageStates: Map<number, AgyUsageState>;
  /**
   * A provider-error step (`step_type = 17`) was observed in the ticket's
   * conversation. `key` is `<conversationId>:<idx>` — stable for one error step,
   * so the binding can offer once. Called on EVERY sweep the step exists; the
   * once-per-error rule is the binding's.
   */
  readonly onProviderError: (
    ticketId: number,
    conversationId: string,
    text: string,
    key: string,
  ) => void;
  readonly notifyHook: (ticketId: number, payload: HookPayload) => void;
  readonly shouldApplyHookState: (ticketId: number, payload: HookPayload) => boolean | 'foreign-project';
  readonly sessionProviderFor: (ticketId: number) => AgentProvider | null;
  readonly hookChannelRecorder: HookChannelRecorder;
  readonly debug: (message: string) => void;
  readonly logError: (message: string, err: unknown) => void;
}

export interface AgyWatchLoop {
  /** Run one sweep now. Re-entrancy-safe: a call while one is in flight is a no-op. */
  run(): void;
}

/**
 * The seed for a RE-ATTACH, or null when this first observation is a new launch.
 *
 * A window reload rebuilds `agyWatchStates` from empty, so the first sweep after
 * it cannot tell the conversation karst already confirmed from a fresh one: it
 * posts `SessionStart` (which sets `agent_state = 'running'`) and baselines
 * `idle` on it, so no running→idle edge ever comes and autopilot is blocked by a
 * stale `running`. A first observation whose launch id AND conversation id both
 * equal the ticket's stored `session_launch_id`/`session_id` is that re-attach:
 * the seed keeps the stored state, so `agyWatchTick` (unchanged) reads the real
 * running→idle edge and sends no `SessionStart`. A `--conversation` resume
 * reuses the conversation id but always carries a NEW launch id, so it stays on
 * today's path and its `SessionStart` still confirms the launch intent (D382).
 * A legacy row with no stored launch id also keeps today's path.
 */
function agyReattachSeed(
  deps: AgyWatchLoopDeps,
  named: AgyTerminalNamed,
  snapshot: AgyConversationSnapshot,
): AgyWatchState | null {
  if (named.launchId === undefined) return null;
  if (getSessionLaunchId(deps.store, named.ticketId) !== named.launchId) return null;
  const ticket = getTicket(deps.store, named.ticketId);
  if (snapshot.conversationId !== ticket.sessionId) return null;
  const idle = ticket.agentState === 'running' ? false : true;
  deps.debug(
    `[agy] ticket ${named.ticketId}: re-attach of launch ${named.launchId}, seeded idle=${idle} from agent_state=${ticket.agentState ?? 'none'}`,
  );
  return { dbPath: snapshot.dbPath, started: true, awaiting: false, idle };
}

/**
 * Antigravity conversation watch: agy 1.1.11 executes no hooks in the CLI
 * (its hooks.json loads but never runs — see docs/guides/adding-agent-core.md
 * § Antigravity), so its lifecycle signals are READ, not pushed — from the
 * CLI's own conversation DB. A permission ask is a `steps` row with
 * status = 9, observed while the approval dialog is on screen; answering
 * resolves it to status = 3. The sweep locates the conversation by the
 * worktree path stored in the DB's workspace blob, diffs the pending
 * approval state per ticket, and posts the normalized events (SessionStart /
 * permission.asked / UserPromptSubmit / idle) through the SAME dispatchHook
 * seam and closures as the hook endpoint, so session-id capture
 * (--conversation resume), launch-intent confirmation, the generation barrier,
 * the amber glyph, the Now line and the dashboard refresh are shared. The
 * idle/turn-end edge comes from the summary DB's run status and normalizes to
 * `Stop` (the same turn-end signal claude/opencode emit); session end → idle
 * remains the terminal-close sweep's job, not this one's.
 *
 * Conversation-DB token usage: agy 1.1.12 persists per-call usage in this
 * same DB (steps.metadata field-9 submessage — see agyUsageWatch.ts), so the
 * lifecycle watch doubles as the usage channel. The cumulative sample rides
 * the same UsageUpdate seam and closures as the codex/opencode bridges —
 * attribution (impl segment vs fix), the generation barrier, and the store's
 * cumulative-delta ledger are shared. A re-sweep of an unchanged DB emits
 * nothing; the store dedupes on event id anyway.
 *
 * Provider errors: the same DB records a provider failure as a `steps` row with
 * `step_type = 17`, whose `step_payload` carries the provider's own text. While
 * the DB is open the sweep reads the NEWEST such row and reports it through
 * `onProviderError` (every sweep it exists); the binding's once-key decides the
 * single offer. That is how an interactive agy session — including graph
 * planner/node sessions, whose workspace differs from the ticket worktree —
 * gets the same usage-limit park as claude and opencode (@arch:AC-42).
 */
export function createAgyWatchLoop(deps: AgyWatchLoopDeps): AgyWatchLoop {
  let running = false;

  /**
   * Dispatch any UsageUpdate observation for the ticket's current usage
   * snapshot. `logEachEvent`/`passDebugToDispatch` mirror the two call sites
   * of the original inline code, which logged and threaded `logger.debug`
   * through slightly differently depending on whether a lifecycle event had
   * already fired this tick.
   */
  const dispatchUsage = (
    named: AgyTerminalNamed,
    worktree: { readonly path: string },
    snapshot: AgyConversationSnapshot | null,
    agyUsage: AgyConversationUsage | null,
    opts: { readonly logEachEvent: boolean; readonly passDebugToDispatch: boolean },
  ): void => {
    const usageState = deps.agyUsageStates.get(named.ticketId) ?? { eventId: null };
    const usageEvents = agyUsageTick(usageState, agyUsage);
    deps.agyUsageStates.set(named.ticketId, usageState);
    for (const event of usageEvents) {
      if (opts.logEachEvent) {
        deps.debug(`[agy] ticket ${named.ticketId}: dispatching UsageUpdate event_id=${event.usage.event_id}`);
      }
      const usagePayload: HookPayload = {
        hook_event_name: 'UsageUpdate',
        cwd: worktree.path,
        session_id: snapshot?.conversationId ?? '',
        usage: event.usage,
        ...(named.launchId ? { launchId: named.launchId } : {}),
      };
      try {
        dispatchHook(
          deps.store,
          usagePayload,
          deps.notifyHook,
          deps.shouldApplyHookState,
          deps.sessionProviderFor,
          deps.hookChannelRecorder,
          ...(opts.passDebugToDispatch ? [deps.debug] : []),
        );
      } catch (error) {
        deps.logError(`karst: agy usage dispatch failed for ticket ${named.ticketId}`, error);
      }
    }
  };

  const run = (): void => {
    if (running) return;
    running = true;
    try {
      const terminals = [...deps.listTerminals()];
      deps.debug(`[agy] sweep tick: ${terminals.length} terminals`);
      for (const terminal of terminals) {
        const named = deps.identifyTerminal(terminal);
        if (named?.identity?.provider !== 'antigravity') continue;
        const worktree = listWorktreesByTicket(deps.store, named.ticketId)[0];
        if (!worktree) {
          deps.debug(`[agy] ticket ${named.ticketId}: no worktree found`);
          continue;
        }
        let snapshot: AgyConversationSnapshot | null = null;
        let agyUsage: AgyConversationUsage | null = null;
        let providerError: { conversationId: string; idx: number; text: string } | null = null;
        const custom = deps.sandboxAppDataDir?.(named.ticketId);
        const ticketAppDataDir = custom && existsSync(custom) ? custom : resolveAgyAppDataDir(sessionReaderEnv('antigravity', getTicket(deps.store, named.ticketId).sessionId));
        try {
          // The terminal's own workspace comes first: a GRAPH node/planner
          // session writes its conversation with that cwd, not the ticket
          // worktree's. A normal session adds the same worktree it already has.
          const terminalWorkspace = deps.terminalWorkspacePath?.(terminal);
          const candidates = [
            ...(terminalWorkspace ? [terminalWorkspace] : []),
            worktree.path,
            CONTAINER_REPO,
          ];
          const found = findConversationForWorktree(ticketAppDataDir, candidates);
          if (found) {
            const db = openAgyConversationDb(found.dbPath);
            try {
              let pending = false;
              try {
                pending = db.pendingApprovalCount() > 0;
              } catch {
                // transient SQLITE_BUSY: leave pending as false
              }
              let runningStepCount: number | null = null;
              try {
                runningStepCount = db.runningStepCount();
              } catch {
                // transient SQLITE_BUSY or foreign schema: leave as null (unknown)
              }
              // Provider error steps (`step_type = 17`): the usage-limit signal
              // an interactive session parks on. Read while the DB is open; a
              // locked/foreign row reads as "no signal".
              let errorStep: { idx: number; text: string } | null = null;
              try {
                errorStep = db.providerErrorStep();
              } catch {
                // transient SQLITE_BUSY or foreign schema: leave as null
              }
              if (errorStep) {
                providerError = { conversationId: found.conversationId, ...errorStep };
              }
              snapshot = {
                dbPath: found.dbPath,
                conversationId: found.conversationId,
                pendingApproval: pending,
                runningStepCount,
                // The per-conversation DB cannot say whether a turn is in
                // flight; the CLI's summary DB carries the run status. `null`
                // (no row / unreadable) stays UNKNOWN — the typed route defers
                // only on an explicit running status, never holds forever.
                idle: readAgyConversationIdle(ticketAppDataDir, found.conversationId),
              };
              // Read usage while the DB is open — the lifecycle watch
              // doubles as the usage channel for antigravity sessions.
              try {
                agyUsage = db.usage();
              } catch {
                // transient SQLITE_BUSY: leave usage as null
              }
            } finally {
              db.close();
            }
          }
        } catch (error) {
          deps.logError(`karst: agy conversation read failed for ticket ${named.ticketId}`, error);
          continue;
        }
        deps.debug(
          `[agy] ticket ${named.ticketId}: conversation=${snapshot?.conversationId ?? 'none'}, usage=${agyUsage ? `${agyUsage.input}/${agyUsage.output}/${agyUsage.cacheRead}` : 'null'}, launchId=${named.launchId ?? 'none'}, idle=${snapshot ? snapshot.idle : 'none'}`,
        );
        if (providerError !== null) {
          try {
            deps.onProviderError(
              named.ticketId,
              providerError.conversationId,
              providerError.text,
              `${providerError.conversationId}:${providerError.idx}`,
            );
          } catch (error) {
            deps.logError(`karst: agy provider-error report failed for ticket ${named.ticketId}`, error);
          }
        }
        const existing = deps.agyWatchStates.get(named.ticketId);
        const seed =
          existing === undefined && snapshot !== null
            ? agyReattachSeed(deps, named, snapshot)
            : null;
        // The seed is stored BEFORE the tick: the loop stores the state only when
        // events came out, so a re-attach that emits nothing (a stored idle or
        // waiting state) would otherwise lose the seed and re-run the re-attach
        // branch — and keep the typed-pointer gate held — on every sweep.
        if (seed !== null) deps.agyWatchStates.set(named.ticketId, seed);
        const state =
          seed ??
          existing ?? {
            dbPath: null,
            started: false,
            awaiting: false,
            idle: null,
          };
        const events = agyWatchTick(state, snapshot);
        if (events.length === 0) {
          // Lifecycle produced no events, but still dispatch any usage
          // observation (the usage read is outside the lifecycle continue).
          dispatchUsage(named, worktree, snapshot, agyUsage, {
            logEachEvent: true,
            passDebugToDispatch: false,
          });
          continue;
        }
        deps.agyWatchStates.set(named.ticketId, state);
        // The session id for non-SessionStart events is the CURRENT
        // conversation's id — the same one SessionStart carried.
        const conversationId = snapshot?.conversationId;
        for (const event of events) {
          const base = {
            cwd: worktree.path,
            session_id: event.kind === 'SessionStart' ? event.sessionId : (conversationId ?? undefined),
            ...(named.launchId ? { launchId: named.launchId } : {}),
          };
          const payload: HookPayload =
            event.kind === 'SessionStart'
              ? { hook_event_name: 'SessionStart', ...base }
              : event.kind === 'permission.asked'
                ? { hook_event_name: 'permission.asked', ...base }
                : event.kind === 'idle'
                  ? { hook_event_name: 'Stop', ...base }
                  : { hook_event_name: 'UserPromptSubmit', ...base };
          try {
            dispatchHook(
              deps.store,
              payload,
              deps.notifyHook,
              deps.shouldApplyHookState,
              deps.sessionProviderFor,
              deps.hookChannelRecorder,
              deps.debug,
            );
          } catch (error) {
            deps.logError(`karst: agy watch dispatch failed for ticket ${named.ticketId}`, error);
          }
        }
        // Conversation-DB token usage: agy 1.1.12 persists per-call usage in
        // this same DB (steps.metadata field-9 submessage — see
        // agyUsageWatch.ts), so the lifecycle watch doubles as the usage
        // channel. The cumulative sample rides the same UsageUpdate seam and
        // closures as the codex/opencode bridges — attribution (impl segment
        // vs fix), the generation barrier, and the store's cumulative-delta
        // ledger are shared. A re-sweep of an unchanged DB emits nothing; the
        // store dedupes on event id anyway.
        dispatchUsage(named, worktree, snapshot, agyUsage, {
          logEachEvent: false,
          passDebugToDispatch: true,
        });
      }
    } catch (error) {
      deps.logError('karst: agy conversation watch failed', error);
    } finally {
      running = false;
    }
  };

  return { run };
}
