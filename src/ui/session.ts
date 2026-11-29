import { launchHasMcp } from '../agent/karstCommandText.js';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentAdapter, HookChannel } from '../agent/adapter.js';
import { accountForLaunch, activeAccountLabel } from '../agent/accounts/registry.js';
import { cleanupOwnedPaths } from '../agent/materializedCleanup.js';
import { formatSandboxMode, launchSandbox } from '../agent/sandbox.js';
import { mcpServersConfig, type McpConnection, type McpServerEntry } from '../agent/mcpConfig.js';
import type { ProcessAssignmentSnapshot } from '../agent/processAssignment.js';
import {
  KARST_DB_ENV,
  sessionCliEnv,
} from '../agent/cliEnv.js';
import { measureSeed, type SeedTelemetry } from '../agent/seed.js';
import type { SessionInstructions } from '../agent/instructions.js';
import { submitDelayFor } from '../agent/registry.js';
import { NudgeQueue, type NudgeHooks } from './nudgeQueue.js';
import { formatId } from '../model/entityId.js';
import type { DeliveryChannel } from '../workflow/messageDelivery.js';
import { HOST_SESSION_RUNNER, type RemoteStopResult, type SessionRunner } from '../agent/sessionRunner.js';
import { captureFilesFor, readLaunchFailure, wrapWithStderrCapture } from '../agent/launchCapture.js';
import { ensureBridgeDir, sandboxHookChannel, type BridgePaths } from '../agent/bridge/bridgeDir.js';
import { sshCloseStopsAgent } from '../agent/ssh/sshCloseStop.js';

/**
 * Why a session terminal closed (D830). `vscode.TerminalExitReason` names four
 * of these; `replace` and `recovery` are karst's OWN disposals:
 *
 * - `user` / `extension`: an INTENDED close, so a remote agent is stopped.
 * - `process` (any exit code, including 0 from a tmux detach), `shutdown`,
 *   `replace`, `recovery`, `unknown`, or no `exitStatus` at all: keep the
 *   remote agent. D555 reattach depends on the tmux session outliving a
 *   dropped connection and a window reload.
 */
export type SessionCloseReason = 'user' | 'extension' | 'shutdown' | 'process' | 'unknown' | 'replace' | 'recovery';

/** What the terminal adapter reports on close: the exit code when known, and why. */
export interface SessionCloseInfo {
  /** The child process's exit code (real: `Terminal.exitStatus?.code`). */
  code?: number;
  /** Absent when VS Code reported no `exitStatus` (a revived terminal). */
  reason?: SessionCloseReason;
}

/**
 * Map `vscode.TerminalExitReason` to the string this module passes around. A
 * plain number table keeps `vscode` out of this vscode-free module: Unknown=0,
 * Shutdown=1, Process=2, User=3, Extension=4.
 */
export function sessionCloseReasonOf(reason: number | undefined): SessionCloseReason {
  switch (reason) {
    case 1: return 'shutdown';
    case 2: return 'process';
    case 3: return 'user';
    case 4: return 'extension';
    default: return 'unknown';
  }
}

/**
 * The subset of a `vscode.Terminal` the manager touches. Modeling it as an
 * interface keeps `SessionManager` host-agnostic and unit-testable without a
 * `vscode` module; the activation adapter supplies a real terminal.
 */
export interface SessionTerminal {
  /**
   * Reveal the terminal. `preserveFocus` leaves the keyboard where it is (real:
   * `Terminal.show(preserveFocus)`) — what the dashboard binding needs, since it
   * reveals this terminal beside a panel the user just clicked.
   */
  show(preserveFocus?: boolean): void;
  /**
   * Type into the running shell (real: `Terminal.sendText(text, addNewLine)`).
   * `addNewLine` defaults to true — the historical behaviour. A typed nudge
   * passes `false` so the text is not submitted with the paste, then sends a
   * separate `\r`; see `NudgeQueue`.
   */
  sendText(text: string, addNewLine?: boolean): void;
  dispose(): void;
  /**
   * `info.code` is the child process's exit code when known (real:
   * `Terminal.exitStatus?.code`) — undefined for a disposal karst itself
   * initiated. Lets a resume launch that dies before starting be told apart
   * from an ordinary close. `info.reason` says why karst sees the close (D830):
   * only `user`/`extension` stop a remote agent.
   */
  onDidClose(handler: (info: SessionCloseInfo) => void): void;
}

/** Environment key that binds a restored terminal to its ticket. */
export const KARST_TICKET_ENV = 'KARST_TICKET_ID';
/** Environment key that preserves the terminal's provider-neutral generation. */
export const KARST_LAUNCH_ENV = 'KARST_LAUNCH_ID';
export { KARST_DB_ENV };
/** Env key naming the core so a `karst guide` pull is attributed per core. */
export const KARST_PROVIDER_ENV = 'KARST_PROVIDER';

/**
 * The ticket a terminal was launched for, read back out of its environment.
 * `SessionManager`'s map is ticket→terminal and does not survive a reload, and
 * both consumers — session recovery and the dashboard binding — reach every
 * terminal in the window, karst's or not. Anything but a positive integer id
 * resolves to undefined rather than a coerced number.
 *
 * This is EXACT but not durable: VS Code does not restore a reconnected
 * terminal's env, so it reads undefined for every karst terminal after a window
 * reload. `terminalIdentity.ts` holds the durable half (the pid recorded at
 * launch) and `identifyTerminal` is the lookup that combines them — this
 * function is its first, preferred step, never the whole answer.
 */
export function ticketIdFromTerminalEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
): number | undefined {
  const raw = env?.[KARST_TICKET_ENV];
  return typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : undefined;
}

/** A host-discovered terminal previously created for a Karst ticket. */
export interface RestoredSession {
  ticketId: number;
  /** Opaque hook generation captured when this terminal was launched. */
  launchId?: string;
  /** Provider/model snapshot recovered from the terminal's durable pid record. */
  identity?: SessionIdentity;
  /** The terminal's launch registered the karst MCP server (durable pid record). */
  mcp?: boolean;
  /**
   * The terminal's process has already exited (real: `Terminal.exitStatus`).
   * A dead tab still sits in the terminal list, so adopting one would hand the
   * ticket a session that cannot answer — it must launch instead.
   */
  exited?: boolean;
  terminal: SessionTerminal;
}

/** What became of a terminal the host reported after the activation scan. */
export type LateSessionAdoption =
  | { kind: 'adopted'; disposition: Exclude<RestoredSessionDisposition, 'ignore'> }
  | { kind: 'duplicate' }
  | { kind: 'known' }
  | { kind: 'ignored' };

/** Tickets whose restored terminals should resume or remain recoverable idle. */
export interface RestoredRecoveryResult {
  resume: number[];
  idle: number[];
}

/** The current window's recovery decision for a restored terminal. */
export type RestoredSessionDisposition = 'resume' | 'idle' | 'ignore';

/** Host command context that must survive a failed-resume retry. */
export interface OpenSessionOptions {
  /** An Autopilot round launch (arch:AC-31): a sandbox backend that is unavailable is refused, never run on the host. */
  failClosed?: boolean;
  /** Per-ticket evidence bridge for a sandboxed launch (arch:AC-34). Host-internal. */
  bridge?: { readonly paths: BridgePaths };
  /** Attaches the ticket's bridge; called only when the resolved runner enforces a sandbox. */
  bridgeFor?: (ticketId: number) => Promise<BridgePaths>;
  reveal?: boolean;
  recovery?: boolean;
  /**
   * Host-only fresh-launch signal. Agent switches set this false so a rapid
   * A→B→A cannot resume A's retired conversation before B reports SessionStart.
   */
  allowResume?: boolean;
  /** Host-only: this launch already passed the host-memory gate (a relaunch after an account-block choice), so it does not queue again. */
  memoryAdmitted?: boolean;
  /** Host-only proof that this launch already passed async provider readiness. */
  providerReady?: boolean;
  /**
   * Replaces the seed the host would compose for this launch. Set only by a
   * caller that already knows the ONE thing the session is for — the merge
   * brief behind "Resolve conflicts" — where a generic ticket seed would open
   * a session that has to rediscover the conflict for itself. Host-internal:
   * no webview message can reach it.
   */
  seedPrompt?: string;
  /**
   * The repo the seed's brief is about, carried into the conflict kickoff as the
   * command's second argument (`<invocation> <key> <repo>`, arch:AC-20). Host-only
   * alongside `seedPrompt`: the resolve-conflict handlers own both.
   */
  seedRepo?: string;
  /**
   * The resolved effort/variant for this launch (per-ticket or manifest
   * default), threaded as the provider's effort flag. Host-internal: no webview
   * message can reach it.
   */
  effort?: string;
  /** The agent account this launch runs under; omitted = the recorded account of a resume, else the active one (@arch:AC-55). */
  account?: string;
  /**
   * The session's own quota line, shown as the terminal description instead of
   * the host account label (D826, `@arch:AC-29`). Set only for a direct ssh
   * placement, where the host quota probe cannot describe the remote login.
   * Host-internal: no webview message can reach it.
   */
  quotaLine?: string;
  /**
   * Host-only configured process assignment (the Fix path, Task 3): when
   * present, the launch resolves provider/adapter/model from this snapshot
   * rather than the ticket/manifest precedence. It also rides the
   * prepared-launch info so the fix launch intent is recorded with the
   * CONFIGURED identity. Host-internal: never accepted from a webview message.
   */
  assignment?: ProcessAssignmentSnapshot;
  /**
   * v57 prompt-metrics: the registry file path this session's agent should be
   * able to attribute a `karst guide` pull to. Threaded onto the terminal env as
   * `KARST_DB`. Host-internal — never accepted from a webview message.
   */
  dbPath?: string | null;
  /**
   * Absolute path of the karst CLI entry, exported as `KARST_CLI` (with
   * `KARST_MANIFEST` / `KARST_TICKET`) so agent commands reference env vars
   * instead of machine paths. Requires `dbPath` (without it nothing CLI-related
   * is exported). Host-internal.
   */
  cliEntry?: string;
  /** Manifest path, exported as `KARST_MANIFEST` (only alongside `KARST_CLI`). */
  manifestPath?: string;
  /** Ticket key (e.g. `NDL-7`), exported as `KARST_TICKET`. */
  ticketKey?: string;
  /**
   * The karst instruction layer for this launch (`agent/instructions.ts`):
   * written to the session dir and delivered through the adapter's declared
   * channel, and measured onto the prepared-launch telemetry. Its path is
   * exported as `KARST_INSTRUCTIONS`. Host-internal; absent → no instruction
   * layer (ticket-session behaviour is unchanged).
   */
  instructions?: SessionInstructions;
  /** Injected debug sink (no global logger in this vscode-free module). */
  debug?: (message: string) => void;
  /** The manifest's `agentSandbox` opt-in (AC-31). Absent → prompted. Host-internal. */
  sandbox?: boolean;
  /**
   * Karst-owned skill-pack servers (§ skill packs), merged into the launch-time
   * MCP config AFTER the karst entry. Only set when the pack is active for this
   * launch; a pack never replaces `karst` (`mcpServersConfig` refuses it).
   * Host-internal: no webview message can reach it.
   */
  mcpExtraServers?: Readonly<Record<string, McpServerEntry>>;
  /** Receives the launch's effective sandbox mode line (`sandboxed …` / `prompted (<reason>)`). */
  onSandboxMode?: (line: string) => void;
  /**
   * Picks this launch's runner (`arch:AC-32`, the backend resolver). Absent →
   * the manager's own runner, synchronously (host behaviour unchanged).
   */
  resolveRunner?: () => Promise<{ runner: SessionRunner; line: string }>;
  /** Receives the launch's effective backend line (`sbx (<name>)` / `host (<reason>)`). */
  onBackend?: (line: string) => void;
  /**
   * Per-ticket dir (globalStorage `artifacts/<ticket>`) where a sandbox launch's
   * stderr is teed (`arch:AC-32`). Absent → the launch is not wrapped.
   */
  launchCaptureDir?: string;
  /** Fired when a sandboxed launch exits non-zero within the fast-fail window. */
  onSandboxLaunchFailed?: (info: { runner: string; exitCode: number; tail: string }) => void;
}

/**
 * Run a failed-resume replacement on the next event-loop turn. A microtask is
 * too early: background recovery crosses two awaited promises before it retires
 * the failed generation, so the replacement must wait until that chain drains.
 */
export function deferSessionRetry(retry: () => void): void {
  setTimeout(retry, 0);
}

export interface CreateTerminalOpts {
  name: string;
  /** Dimmed text beside the name (real: `vscode.TerminalOptions.description`). */
  description?: string;
  cwd: string;
  shellPath: string;
  shellArgs: string[];
  /** Environment variables passed to the terminal process. */
  env: Record<string, string>;
  /** Host-only identity persisted beside the terminal pid, never put in env. */
  identity?: SessionIdentity;
  /** The session registered the karst MCP server; persisted beside the pid. */
  mcp?: boolean;
  /** Keep automated continuations out of the visible terminal UI. */
  hideFromUser?: boolean;
  /** The env holds a secret: VS Code must not persist the terminal or its env. */
  transient?: boolean;
  /** File path to a tinted icon SVG (real: mapped to `vscode.Uri.file`). */
  iconPath?: string;
  /** Terminal-color ThemeColor key (real: `new vscode.ThemeColor(color)`). */
  color?: string;
}

/** Factory the manager uses to mint terminals (real: `createTerminal`). */
export interface TerminalHost {
  createTerminal(opts: CreateTerminalOpts): SessionTerminal;
  restoredSessions?(): RestoredSession[];
}

/** Test double surface — extends the terminal with recorded state. */
export interface FakeTerminal extends SessionTerminal {
  name: string;
  description?: string;
  cwd: string;
  shellPath: string;
  shellArgs: string[];
  env: Record<string, string>;
  hideFromUser?: boolean;
  iconPath?: string;
  color?: string;
  shown: number;
  /** The `preserveFocus` argument of every `show`, in order. */
  shownPreserveFocus: Array<boolean | undefined>;
  sent: string[];
  /** The `addNewLine` argument of every `sendText`, in order (default true). */
  sentNewLine: Array<boolean | undefined>;
  disposed: boolean;
  disposeHandler?: (info: SessionCloseInfo) => void;
}

/** Resolve the provider-neutral lifecycle channel for a session. */
export type HookChannelFor = (ticketId: number) => HookChannel;
export type CleanupOwnedPaths = (
  worktreePath: string,
  ownedPaths: readonly string[],
) => void;

/**
 * The agent identity a session was launched with — the session manager's
 * RECORDED active provider/model/agent snapshot, captured at `openSession` and
 * read back by the fix-recovery path so the Fix process run carries the
 * identity that is actually running (not the one a manifest edit resolves
 * today). `agentName` (v33, Task 3) is the configured inside agent name when
 * the launch was a configured Fix assignment.
 */
export interface SessionIdentity {
  provider: string;
  model: string | null;
  agentName?: string | null;
}

/**
 * A launch karst just decided to actually perform: a launch id was allocated
 * and a terminal is about to be created. The host persists this as a pending
 * `session_launch_intents` row, so the eventual SessionStart can be confirmed
 * against the exact prepared launch — even after a window reload, when no
 * in-memory state survives.
 */
export interface LaunchPreparedInfo {
  ticketId: number;
  /** The hook generation the terminal's hook URL will carry. */
  launchId: string;
  /** True when the adapter command resumes a captured provider session. */
  resume: boolean;
  /** The non-default agent account the command runs under; absent = the default account (@arch:AC-55). */
  account?: string;
  /** True for an agent-switch launch (`allowResume: false` + providerReady). */
  switchLaunch: boolean;
  /**
   * The host-only assignment this launch was prepared with (the configured Fix
   * identity), when one was set — so the host can record the launch intent
   * with the CONFIGURED snapshot, never re-resolve it later.
   */
  assignment?: ProcessAssignmentSnapshot;
  /**
   * v57 prompt-metrics: the composed seed's measured length + whether the guide
   * pointer rode it, so the host records them onto the launch's process run. A
   * resume/switch seed carries no pointer — the asymmetry is the denominator this
   * metric needs, so it is measured, never assumed.
   */
  seedTelemetry?: SeedTelemetry;
}
export type OnLaunchPrepared = (info: LaunchPreparedInfo) => void;
/** A terminal creation failed synchronously for the named launch. */
export type OnLaunchFailed = (launchId: string) => void;

export function continueSessionInBackground(
  sessions: Pick<SessionManager, 'nudge'>,
  open: (ticketId: number, options: { reveal: false }) => void,
  ticketId: number,
  prompt: string,
): boolean {
  if (sessions.nudge(ticketId, prompt)) return true;
  open(ticketId, { reveal: false });
  return false;
}

/**
 * Collapse a prompt to a single line. A terminal line ends at the newline: the
 * agent's REPL reads each one as a separate submit, so a multi-line prompt would
 * arrive as a handful of half-finished messages. Whitespace is the only thing
 * lost — every word still reaches the agent.
 */
function toSingleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * A live terminal plus the hook generation it was launched with — the identity
 * that tells this window's own terminal apart from one VS Code revived for the
 * same ticket in a previous window.
 */
interface TrackedSession {
  terminal: SessionTerminal;
  launchId?: string;
  /** The recorded active provider/model snapshot of this session's launch. */
  identity?: SessionIdentity;
  /**
   * The session registered the karst MCP server at launch. Persisted beside
   * the terminal pid, so a revived/adopted session restores it; absent means
   * "no MCP" and pointers fall back to the `"$KARST_*"` CLI line.
   */
  mcp?: boolean;
  /**
   * The launching adapter's measured typed-submit delay. Absent for a revived
   * or adopted handle this window did not launch — `nudge` then resolves it
   * from the handle's provider.
   */
  submitDelayMs?: number;
}

/**
 * One interactive terminal per ticket (§5.2, §5.6). `openSession` launches
 * `claude` scoped to the ticket's worktree via the agent adapter, threading the
 * hook-settings path so the HTTP channel fires; re-opening focuses the existing
 * terminal instead of spawning a duplicate. A closed terminal is dropped so a
 * later open recreates it.
 */
export class SessionManager {
  private readonly terminals = new Map<number, TrackedSession>();
  private readonly cleanupByTerminal = new WeakMap<SessionTerminal, () => void>();
  /**
   * Extra close observers per LIVE terminal INSTANCE (D830). A terminal holds
   * at most one `cleanupOwned` (the materialized paths), so a second concern —
   * stopping a remote agent — must not replace it: the list runs after the
   * cleanup, each hook in its own try/catch.
   */
  private readonly closeHooksByTerminal = new WeakMap<SessionTerminal, Array<(info: SessionCloseInfo) => void>>();
  /**
   * Handles of terminals karst disposed that may still appear in VS Code's
   * `window.terminals` list during the async cleanup gap, keyed by ticket id
   * to the exact disposed handle. Prevents `adoptRevivedSession` from
   * re-adopting a terminal karst just disposed (race: agent core switch
   * disposes the old terminal, then `openSession` picks it back up before VS
   * Code removes it from the list). Keyed to the handle so only that
   * terminal's own close releases it — a newer session closing first must not
   * clear the guard while the disposed tab is still listed.
   */
  private readonly recentlyDisposed = new Map<number, SessionTerminal>();
  /**
   * One typed-nudge FIFO per LIVE terminal INSTANCE — not per ticket. A ticket
   * can be relaunched (an agent switch, a recovery retry) and the replacement
   * must start with an empty queue; keying by instance gives that for free,
   * and the close handler drops the entry so a queued line never fires into a
   * terminal that is gone.
   */
  private readonly nudgeQueues = new Map<SessionTerminal, NudgeQueue>();

  constructor(
    private readonly host: TerminalHost,
    private readonly hookChannelFor: HookChannelFor,
    /**
     * Fired AFTER a session's terminal closes and its map entry is dropped, so a
     * consumer can resume gate work under `isOpen === false`. The host wires this
     * to the stage-driver sweep — a gate-parked ticket whose session just ended
     * gets driven without waiting for a SessionEnd hook to reach the endpoint.
     */
    private readonly onDidCloseSession?: (ticketId: number) => void,
    private readonly cleanup: CleanupOwnedPaths = cleanupOwnedPaths,
    /** Observes every owned handle close, including a retired recovery handle. */
    private readonly onDidCloseTerminal?: (
      ticketId: number,
      launchId: string | undefined,
    ) => void,
    /** Registers a restored handle as the authoritative live generation. */
    private readonly onDidAdoptTerminal?: (
      ticketId: number,
      launchId: string | undefined,
    ) => void,
    /**
     * Fired when a `--resume` launch's terminal dies before ever becoming
     * usable (nonzero exit right after spawn — e.g. the agent CLI rejects a
     * captured session id it can no longer find). Distinct from
     * `onDidCloseSession`: an ordinary session end also closes the terminal,
     * but with a clean exit, so a nonzero code specifically flags a resume
     * that never actually started.
     */
    private readonly onResumeFailed?: (
      ticketId: number,
      options: OpenSessionOptions,
    ) => void,
    /**
     * Fired SYNCHRONOUSLY after the hook launch id is allocated for an actual
     * new terminal and before `createTerminal` — the launch is prepared, not
     * yet proven. The focus path (a ticket already has a live terminal) and
     * the adoption path (a revived terminal took the ticket over) invoke
     * NEITHER this nor `onLaunchFailed`: no launch is being prepared, so no
     * intent may be recorded for one.
     */
    private readonly onLaunchPrepared?: OnLaunchPrepared,
    /**
     * Fired when `createTerminal` throws — a prepared launch that never became
     * a terminal. The host marks the matching intent failed; the exception is
     * rethrown so the caller still sees the launch failure.
     */
    private readonly onLaunchFailed?: OnLaunchFailed,
    /** Where a session runs (Docker plan Increment 1); the host by default. */
    private readonly runner: SessionRunner = HOST_SESSION_RUNNER,
    /**
     * WARN sink (D830): a close hook that throws is logged here and never blocks
     * the next hook. Host-internal; a test that does not inject one stays quiet.
     */
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  /**
   * Register one observer of the current terminal's close (D830). It runs after
   * the materialized-path cleanup, with the close info, under the same
   * "only the current terminal" rule; a throwing hook does not block the next.
   * Returns false when the ticket has no live terminal (nothing to observe).
   */
  addCloseHook(ticketId: number, hook: (info: SessionCloseInfo) => void): boolean {
    const tracked = this.terminals.get(ticketId);
    if (!tracked) return false;
    const hooks = this.closeHooksByTerminal.get(tracked.terminal);
    if (hooks === undefined) this.closeHooksByTerminal.set(tracked.terminal, [hook]);
    else hooks.push(hook);
    return true;
  }

  /** D830: where an ADOPTED session gets its remote stop (a reload loses the launch's runner). */
  private adoptedRemoteStop?: (ticketId: number) => (() => Promise<RemoteStopResult>) | undefined;
  private adoptedRemoteDebug?: (message: string) => void;

  /**
   * Bind the remote stop of an adopted (revived) session (D830): a reload re-adopts
   * the terminal with no launch, and an intended close must still stop the remote agent.
   */
  setAdoptedRemoteStop(
    stopFor: (ticketId: number) => (() => Promise<RemoteStopResult>) | undefined,
    debug?: (message: string) => void,
  ): void {
    this.adoptedRemoteStop = stopFor;
    this.adoptedRemoteDebug = debug;
  }

  /** D830: an INTENDED close stops the remote agent; any other close keeps it (and an unknown one says so). */
  private addRemoteStopHook(ticketId: number, stopRemote: () => Promise<RemoteStopResult>, debug?: (message: string) => void): void {
    this.addCloseHook(ticketId, (info) => {
      if (!sshCloseStopsAgent(info)) {
        if (info.reason === 'unknown') {
          this.warn(`[ssh] ticket ${ticketId} closed for an unknown reason; the remote agent keeps running`);
        }
        return;
      }
      void stopRemote().then(
        (result) => debug?.(`[ssh] ticket ${ticketId}: remote stop on close: ${result}`),
        (err: unknown) => this.warn(`[ssh] ticket ${ticketId}: remote stop on close failed: ${err instanceof Error ? err.message : String(err)}`),
      );
    });
  }

  /** The adopted session's remote stop, when its ticket has one; a failed lookup is a WARN, never a failed adoption. */
  private hookAdoptedRemoteStop(ticketId: number): void {
    let stop: (() => Promise<RemoteStopResult>) | undefined;
    try {
      stop = this.adoptedRemoteStop?.(ticketId);
    } catch (err) {
      this.warn(`[ssh] ticket ${ticketId}: no remote stop for the adopted session: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (stop !== undefined) this.addRemoteStopHook(ticketId, stop, this.adoptedRemoteDebug);
  }

  /** Run this terminal's hooks once, in order; a failure is a WARN, never a stop. */
  private runCloseHooks(terminal: SessionTerminal, info: SessionCloseInfo): void {
    const hooks = this.closeHooksByTerminal.get(terminal);
    if (hooks === undefined) return;
    // Detach first: a hook that closes another terminal (or reopens this ticket)
    // must not re-enter this list, and a second close of the same handle is a no-op.
    this.closeHooksByTerminal.delete(terminal);
    for (const hook of hooks) {
      try {
        hook(info);
      } catch (err) {
        this.warn(`[session] close hook failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private trackTerminal(
    ticketId: number,
    terminal: SessionTerminal,
    launchId?: string,
    cleanupOwned?: () => void,
    wasResume = false,
    options: OpenSessionOptions = {},
    identity?: SessionIdentity,
    mcp?: boolean,
    submitDelayMs?: number,
    launchFailure?: () => void,
  ): void {
    if (cleanupOwned) this.cleanupByTerminal.set(terminal, cleanupOwned);
    this.terminals.set(ticketId, {
      terminal,
      ...(launchId ? { launchId } : {}),
      ...(identity ? { identity } : {}),
      ...(mcp ? { mcp: true } : {}),
      ...(submitDelayMs !== undefined ? { submitDelayMs } : {}),
    });
    terminal.onDidClose((info) => {
      // The terminal is gone: drop its typed-nudge queue (and any line still
      // waiting its submit window) so nothing types into a dead handle. Keyed
      // to the handle, so a replacement session's queue is untouched.
      this.dropNudgeQueue(terminal);
      // A recovery timeout can dispose one terminal and immediately create its
      // retry before VS Code delivers the old close event. Only the handle that
      // is still current may clear the ticket or announce that its session ended.
      const wasCurrent = this.terminals.get(ticketId)?.terminal === terminal;
      if (wasCurrent) this.terminals.delete(ticketId);
      // Once VS Code delivers the close event the terminal is gone from
      // `window.terminals`, so the recently-disposed guard is no longer needed
      // — but only the guarded terminal's own close may release it. A newer
      // session's close delivering first still leaves the disposed tab listed.
      if (this.recentlyDisposed.get(ticketId) === terminal) {
        this.recentlyDisposed.delete(ticketId);
      }
      try {
        // Materialized paths are ticket-scoped and a retry may reuse them. A
        // delayed close from the retired handle must not delete assets now owned
        // by its replacement.
        if (wasCurrent) cleanupOwned?.();
      } finally {
        // After the cleanup (D830): the terminal is gone either way, so a
        // remote agent gets its intended-close stop even when cleanup throws.
        if (wasCurrent) this.runCloseHooks(terminal, info);
        if (wasCurrent) this.onDidCloseSession?.(ticketId);
        // After the close sweep, so a failure's state is not overwritten by it.
        if (wasCurrent) launchFailure?.();
        this.onDidCloseTerminal?.(ticketId, launchId);
        // Retire the failed generation completely before asking the host to
        // recover it. The callback may immediately open a fresh replacement;
        // running either close observer afterwards would then apply the old
        // launch's lifecycle to the new terminal.
        if (wasCurrent && wasResume && info.code !== undefined && info.code !== 0) {
          this.onResumeFailed?.(ticketId, options);
        }
      }
    });
  }

  /**
   * Write the session's MCP config to a scratch file under the extension's
   * global storage (`hookChannel.configDir`) and return its path, or `undefined`
   * when the core has no launch-time MCP flag or the launch has no CLI entry.
   * NEVER a repo/worktree `.mcp.json` — committing one would dirty `git status`
   * and leak a machine path into the diff, which is exactly why the config is
   * launch-time and host-owned.
   */
  private writeMcpConfig(
    adapter: AgentAdapter,
    ticketId: number,
    options: OpenSessionOptions,
    hookChannel: HookChannel | undefined,
  ): string | undefined {
    if (!launchHasMcp({ adapter, hookChannel, cliEntry: options.cliEntry, dbPath: options.dbPath })) {
      return undefined;
    }
    if (!hookChannel || !options.cliEntry || !options.dbPath) return undefined;
    const connection: McpConnection = {
      cliEntry: options.cliEntry,
      dbPath: options.dbPath,
      ...(options.manifestPath ? { manifestPath: options.manifestPath } : {}),
      ...(options.ticketKey ? { ticketKey: options.ticketKey } : {}),
    };
    const dir = join(hookChannel.configDir, 'mcp-config');
    const path = join(dir, `${options.ticketKey ?? String(ticketId)}.json`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(mcpServersConfig(connection, undefined, options.mcpExtraServers)));
    options.debug?.(`[agent] launch-time MCP config written to ${path}`);
    return path;
  }

  /**
   * Open (or focus) the interactive session for a ticket. The optional `label`
   * carries the ticket's key + title so the terminal reads `Karst: <key>` with
   * the title as its description, rather than the raw internal id. The optional
   * `initialPrompt` seeds a fresh launch only; re-opens skip building a new
   * command. `extraArgs` carries agent-specific launch additions from the
   * adapter's `materializeApproach` (e.g. `--plugin-dir`), fresh-launch only.
   * `model` is the resolved launch model id (per-ticket or manifest default),
   * threaded as `--model`; omitted → the agent CLI's own default. `effort` is
   * the resolved effort/variant, threaded as the provider's effort flag;
   * omitted → the agent CLI's own default. `resume` is
   * an agent session id to continue via `--resume`, fresh-launch only.
   */
   async openSession(
    adapter: AgentAdapter,
    ticketId: number,
    worktreePath: string,
    label?: { key?: string | null; title?: string | null },
    initialPrompt?: string,
    extraArgs?: string[],
    model?: string,
    resume?: string,
    naming?: { name: string; iconPath?: string; color?: string },
    ownedPaths: string[] = [],
    options: OpenSessionOptions = {},
    identity?: SessionIdentity,
  ): Promise<void> {
    const existing = this.terminals.get(ticketId);
    if (existing) {
      if (options.reveal !== false) existing.terminal.show();
      return;
    }
    // VS Code revives terminal tabs asynchronously, so a session tagged for this
    // ticket can surface AFTER the activation scan that was meant to adopt it.
    // Re-check the host here or a recovery launch spawns a second agent beside a
    // terminal that is still running the first one.
    const revived = this.adoptRevivedSession(ticketId);
    if (revived) {
      if (options.reveal !== false) revived.terminal.show();
      return;
    }

    // Every ticket terminal exports KARST_CLI + KARST_DB: pointers delivered
    // into it name `"$KARST_*"` refs, never host paths. No entry, no launch.
    if (!options.cliEntry || !options.dbPath) {
      throw new Error(
        `Cannot open a session for ${formatId('ticket', ticketId)}: the karst CLI entry or database path is unavailable.`,
      );
    }
    // Resolved ONCE and used for both the terminal tab and the agent's own
    // session name: a session found later in the agent's resume picker must
    // read exactly like the terminal it ran in, or it can't be matched back to
    // its ticket. Adapters whose CLI has no naming flag ignore it.
    const terminalName = naming?.name ?? `Karst: ${label?.key ?? formatId('ticket', ticketId)}`;
    // AC-32: the runner is chosen per launch. Awaited only when a resolver is
    // given, so a plain host launch stays synchronous.
    const resolved = options.resolveRunner ? await options.resolveRunner() : undefined;
    const runner = resolved?.runner ?? this.runner;
    if (resolved) options.onBackend?.(resolved.line);
    // A launch that runs OFF the host has no host-path channels (hook settings,
    // MCP config) and reaches the host only through the bridge; autonomy is a
    // separate question (`enforcesSandbox`, @arch:AC-31: a direct ssh launch is
    // prompted and keeps the core's own OS sandbox request).
    const offHost = runner.kind !== 'host';
    const enforced = runner.enforcesSandbox;
    const hookChannel = this.hookChannelFor(ticketId);
    // arch:AC-34: a sandbox reaches the host only through its bridge file, and
    // only when the runner says where the bridge dir appears inside it.
    const bridgePathsFor = offHost ? (options.bridge?.paths ?? (await options.bridgeFor?.(ticketId))) : undefined;
    const bridge = sandboxBridge(runner, bridgePathsFor, hookChannel.launchId);
    if (bridge) await ensureBridgeDir(bridge.paths);
    const mcpConfigPath = offHost ? undefined : this.writeMcpConfig(adapter, ticketId, options, hookChannel);
    // AC-31: the core's own sandbox only when it can be enforced; otherwise the
    // launch fails closed to prompted mode and the reason is reported.
    const sandbox = launchSandbox(adapter.surfaces?.sandboxInteractive, options.sandbox === true && !enforced, worktreePath);
    options.onSandboxMode?.(enforced ? `sandboxed (runner: ${runner.kind}${runner.autonomous ? ', autonomous' : ''})` : formatSandboxMode(sandbox));
    // Trust the ticket worktree before the core starts: a fresh worktree is
    // untrusted, and claude would open on its folder-trust dialog and exit
    // (T661). Done here, at the one launch site, never as a UI action. The hook
    // returns void when the config lock is free — the common case, which keeps
    // this method fully synchronous — and a Promise only when another process
    // holds it, awaited WITHOUT blocking the extension host's event loop.
    // @arch:AC-55: a resume runs under the account that started the session.
    const account = accountForLaunch(identity?.provider ?? '', resume, options.account);
    const trust = adapter.ensureWorkspaceTrusted?.(worktreePath, {
      ...(options.debug ? { debug: options.debug } : {}),
      ...(account !== undefined ? { account } : {}),
    });
    if (trust) await trust;
    const cmd = adapter.buildInteractiveCommand({
      cwd: worktreePath,
      // T1005: opencode2 isolates its TUI state per ticket, so this launch's
      // configured model cannot be overwritten by a concurrent ticket launch.
      ticketId,
      // A human watches: normal approvals stay, pattern kills and home-config
      // writes are always denied (D170).
      policy: 'attended',
      // A direct ssh launch is PROMPTED: the detail channels follow the bridge (off the host), not autonomy.
      ...(offHost ? (bridge ? { hookChannel: bridge.channel } : {}) : { hookChannel }),
      sessionName: terminalName,
      ...(initialPrompt ? { initialPrompt } : {}),
      ...(extraArgs && extraArgs.length > 0 ? { extraArgs } : {}),
      ...(model ? { model } : {}),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(account !== undefined ? { account } : {}),
      ...(resume ? { resume } : {}),
      ...(options.instructions && adapter.instructions?.interactive !== 'n/a'
        ? { instructions: options.instructions }
        : {}),
      ...(mcpConfigPath ? { mcpConfigPath } : {}),
      ...(sandbox.mode === 'sandboxed' ? { sandbox: sandbox.policy } : {}),
    });
    const cleanupPaths = [...ownedPaths, ...(cmd.ownedPaths ?? [])];

    // The launch is PREPARED: the generation exists, a terminal is about to be
    // created. Record it before createTerminal so a failure of either half is
    // attributable — but only when the channel actually carries a generation
    // (a legacy hook channel has nothing to confirm against later).
    const launchId = hookChannel.launchId;
    if (launchId !== undefined) {
      this.onLaunchPrepared?.({
        ticketId,
        launchId,
        resume: Boolean(resume),
        ...(cmd.account !== undefined ? { account: cmd.account } : {}),
        switchLaunch: options.allowResume === false && options.providerReady === true,
        ...(options.assignment ? { assignment: options.assignment } : {}),
        seedTelemetry: measureSeed(
          initialPrompt,
          undefined,
          options.instructions,
          cmd.instructionsChannel,
        ),
      });
    }

    const cliEnv = sessionCliEnv(
      {
        ...(options.cliEntry ? { cliEntry: options.cliEntry } : {}),
        ...(options.dbPath ? { dbPath: options.dbPath } : {}),
        ...(options.manifestPath ? { manifestPath: options.manifestPath } : {}),
        ...(options.ticketKey ? { ticketKey: options.ticketKey } : {}),
        ...(options.instructions ? { instructionsPath: options.instructions.path } : {}),
      },
      options.debug,
    );
    let terminal: SessionTerminal;
    let launchFailure: (() => void) | undefined;
    try {
      const spec = {
        ticketId,
        hostWorktreePath: worktreePath,
        ...(bridge ? { bridgeDir: bridge.paths.dir } : {}),
        command: cmd.command,
        args: cmd.args,
        env: {
          ...cmd.env,
          [KARST_TICKET_ENV]: String(ticketId),
          ...(launchId ? { [KARST_LAUNCH_ENV]: launchId } : {}),
          ...cliEnv,
          ...(identity?.provider ? { [KARST_PROVIDER_ENV]: identity.provider } : {}),
        },
        // Recovery of a direct ssh session ATTACHES to the live tmux session; a new ssh launch kills and recreates it (D555, arch:AC-37).
        ...(options.recovery === true && runner.kind === 'ssh' ? { reattach: true as const } : {}),
      };
      // ssh: the remote env file and the bridge/gate dirs must exist before the terminal opens (D555).
      // It throws on failure, so the launch fails closed with no host fallback. Only an ssh runner
      // has it, so a host launch stays fully synchronous (the common case).
      if (runner.prepareInteractive) await runner.prepareInteractive(spec);
      const interactive = runner.placeInteractive(spec);
      // arch:AC-32: keep a sandbox launcher's stderr so a launch that dies at
      // once leaves a reason. Host launches are never wrapped.
      const capture =
        offHost && options.launchCaptureDir && process.platform !== 'win32'
          ? captureFilesFor(options.launchCaptureDir, ticketId, bridge?.paths.eventsFile)
          : undefined;
      const placed = capture ? wrapWithStderrCapture(interactive, capture) : interactive;
      if (capture) {
        // A stale marker from an earlier launch must not read as this one's failure.
        rmSync(capture.stderr, { force: true });
        rmSync(capture.fast, { force: true });
        launchFailure = () => {
          try {
            const failure = readLaunchFailure(capture);
            if (failure) options.onSandboxLaunchFailed?.({ runner: runner.kind, ...failure });
          } catch (err) {
            options.debug?.(`[session] ticket ${ticketId} launch-failure capture unreadable: ${String(err)}`);
          }
        };
      }
      terminal = this.host.createTerminal({
        name: terminalName,
        description: options.quotaLine ?? sessionDescription(naming ? undefined : label?.title, account ?? activeAccountLabel(identity?.provider ?? '')),
        cwd: placed.cwd,
        shellPath: placed.shellPath,
        shellArgs: placed.shellArgs,
        env: placed.env,
        ...(placed.transient ? { transient: true } : {}),
        ...(identity ? { identity } : {}),
        ...(mcpConfigPath ? { mcp: true } : {}),
        ...(naming?.iconPath ? { iconPath: naming.iconPath } : {}),
        ...(naming?.color ? { color: naming.color } : {}),
      });
    } catch (err) {
      if (launchId !== undefined) this.onLaunchFailed?.(launchId);
      throw err;
    }
    let cleanupStarted = false;
    const cleanupOwned = (): void => {
      if (cleanupStarted) return;
      cleanupStarted = true;
      this.cleanup(worktreePath, cleanupPaths);
    };
    this.trackTerminal(
      ticketId,
      terminal,
      hookChannel.launchId,
      cleanupOwned,
      Boolean(resume),
      options,
      identity,
      Boolean(mcpConfigPath),
      adapter.capabilities.submitDelayMs,
      launchFailure,
    );
    // D830: an INTENDED close of an ssh session stops the remote agent. The
    // runner decides the transport (a docker-mode remote runs no tmux call) and
    // checks trust first (zero ssh for an unconfirmed remote). Fire and forget:
    // the result is logged and a failure is recorded for the next launch.
    const stopRemote = runner.stopRemoteSession?.bind(runner);
    if (stopRemote !== undefined) this.addRemoteStopHook(ticketId, stopRemote, options.debug);
    if (options.reveal !== false) terminal.show();
  }

  /**
   * Reconcile only restored terminals owned by this window's project. Ignored
   * handles are left alone: another project (or a window without a project)
   * must never dispose a terminal it cannot safely own. Recovered terminals
   * are adopted into the live map so their existing agent session remains
   * usable after an IDE reload.
   */
  reconcileRestoredSessions(
    classify: (ticketId: number) => RestoredSessionDisposition,
  ): RestoredRecoveryResult {
    const result: RestoredRecoveryResult = { resume: [], idle: [] };

    for (const session of this.host.restoredSessions?.() ?? []) {
      const outcome = this.adoptLateSession(session, classify);
      if (outcome.kind === 'adopted') {
        result[outcome.disposition].push(session.ticketId);
      }
    }

    return result;
  }

  /**
   * Reconcile ONE terminal the host reports, whenever it surfaces. The
   * activation scan cannot be the only adoption point: VS Code restores its
   * terminal tabs on its own schedule, and a tab that lands after that scan is
   * still this ticket's running agent. Second sessions for a ticket are refused
   * here rather than left to sit beside the live one.
   */
  adoptLateSession(
    session: RestoredSession,
    classify: (ticketId: number) => RestoredSessionDisposition,
  ): LateSessionAdoption {
    const { ticketId, launchId, terminal } = session;
    const tracked = this.terminals.get(ticketId);
    if (tracked) {
      // Same handle, or same generation → this is the terminal this window
      // already manages (VS Code reports every terminal it opens, karst's own
      // included, and each report re-wraps it in a fresh handle object). An
      // ABSENT generation proves nothing: two legacy terminals both lack one,
      // so identity is the only evidence left for them.
      const known =
        tracked.terminal === terminal ||
        (launchId !== undefined && tracked.launchId === launchId);
      if (known) return { kind: 'known' };
      // A different generation for a ticket already running here is a leftover
      // from a previous window: its hooks are quarantined, so it can only
      // confuse the user. Retire it explicitly — it never enters the managed
      // map, so it has no close listener to do that for it.
      this.onDidCloseTerminal?.(ticketId, launchId);
      terminal.dispose();
      return { kind: 'duplicate' };
    }
    // A tab whose process already exited answers nothing; the caller must be
    // free to launch a live session instead of adopting the corpse.
    if (session.exited) return { kind: 'ignored' };
    const disposition = classify(ticketId);
    if (disposition === 'ignore') return { kind: 'ignored' };
    this.trackTerminal(ticketId, terminal, launchId, undefined, false, {}, session.identity, session.mcp);
    this.hookAdoptedRemoteStop(ticketId);
    this.onDidAdoptTerminal?.(ticketId, launchId);
    return { kind: 'adopted', disposition };
  }

  /**
   * Adopt a live terminal the host already holds for this ticket. Used on the
   * open path, where the ticket is named explicitly: no classification is
   * needed, only proof that the tab is this ticket's and still running.
   */
  private adoptRevivedSession(ticketId: number): TrackedSession | undefined {
    // After a karst-initiated disposal (e.g. agent core switch), VS Code may
    // still list the terminal in `window.terminals` before its async cleanup
    // removes it. Skip it so we create a fresh terminal instead of adopting
    // one whose `.show()` would throw "Terminal has already been disposed".
    if (this.recentlyDisposed.has(ticketId)) return undefined;
    for (const session of this.host.restoredSessions?.() ?? []) {
      if (session.ticketId !== ticketId || session.exited) continue;
      this.trackTerminal(
        ticketId,
        session.terminal,
        session.launchId,
        undefined,
        false,
        {},
        session.identity,
        session.mcp,
      );
      this.hookAdoptedRemoteStop(ticketId);
      this.onDidAdoptTerminal?.(ticketId, session.launchId);
      return this.terminals.get(ticketId);
    }
    return undefined;
  }

  /**
   * Send a prompt to a session that is ALREADY open without revealing it. Returns
   * false when the ticket has no live terminal, so the caller can fall back to
   * `openSession` instead of silently dropping the prompt.
   *
   * Why this exists: gates run while the session is still open (the marker, not
   * the terminal, says the work is done). A failed gate therefore has to reach an
   * agent already sitting at its prompt — `openSession` would only focus that
   * terminal and never deliver the brief, leaving the ticket parked at fix with
   * nothing happening.
   *
   * A revived terminal counts as live, exactly as it does on the open path: the
   * map is this host's bookkeeping and is empty after a reload, while the agent
   * it forgot is still running. Without this adoption the fallback launched a
   * SECOND agent beside it (869ecmk6v). Adoption never reveals the terminal —
   * an automated continuation must not yank the user out of what they are doing.
   *
   * Returns true once the line is ACCEPTED — queued into the terminal's typed
   * FIFO, not necessarily typed-and-submitted yet. The boolean answers "did a
   * live terminal take it?", which is all the callers need to choose between
   * nudging and launching; the queue owns the per-core submit timing.
   */
  nudge(ticketId: number, prompt: string, hooks?: NudgeHooks): boolean {
    const tracked = this.terminals.get(ticketId) ?? this.adoptRevivedSession(ticketId);
    if (!tracked) return false;
    const delay =
      tracked.submitDelayMs ?? submitDelayFor(tracked.identity?.provider);
    let queue = this.nudgeQueues.get(tracked.terminal);
    if (!queue) {
      queue = new NudgeQueue(tracked.terminal, delay);
      this.nudgeQueues.set(tracked.terminal, queue);
    }
    // The line is QUEUED, not necessarily typed-and-submitted: the boolean
    // contract is unchanged (a live terminal accepted it), while the queue
    // guarantees each nudge types, waits its core's window, and submits on its
    // own `\r` before the next line starts.
    queue.enqueue(toSingleLine(prompt), hooks);
    return true;
  }

  /** Drop a terminal's typed-nudge queue — the terminal is closing or gone. */
  private dropNudgeQueue(terminal: SessionTerminal): void {
    const queue = this.nudgeQueues.get(terminal);
    if (queue === undefined) return;
    queue.close();
    this.nudgeQueues.delete(terminal);
  }

  /**
   * Reveal an already-open session; no-op if the ticket has none. Never creates
   * one: the dashboard binding calls this on an ordinary panel activation, and
   * launching an agent must stay an explicit act.
   *
   * Returns whether a terminal was revealed. The binding needs to know: a reveal
   * that happened raises an activation event, and one that did not raises
   * nothing to wait for.
   */
  focusSession(ticketId: number, preserveFocus?: boolean): boolean {
    const tracked = this.terminals.get(ticketId);
    if (!tracked) return false;
    tracked.terminal.show(preserveFocus);
    return true;
  }

  /**
   * Reveal the ticket's session terminal, adopting a revived one first when
   * this window's own bookkeeping forgot it (a reload empties `terminals`
   * while the agent it forgot is still running). Never launches: the inside
   * panel's "Open session" control is a reveal-or-adopt, never a resume — the
   * dispatch already proved a live implementation run exists before calling
   * this, so `false` here means the run's terminal died between that read
   * and this call, not that no session was ever open.
   *
   * Returns whether a terminal was revealed, mirroring `focusSession`.
   */
  revealSession(ticketId: number, preserveFocus?: boolean): boolean {
    const tracked = this.terminals.get(ticketId) ?? this.adoptRevivedSession(ticketId);
    if (!tracked) return false;
    tracked.terminal.show(preserveFocus);
    return true;
  }

  /** Whether a session terminal is currently open for a ticket. */
  isOpen(ticketId: number): boolean {
    return this.terminals.has(ticketId);
  }

  /**
   * Whether the ticket's agent is LIVE in this window: its terminal is open,
   * or a revived handle takes the ticket over (the map is empty after a
   * reload while the agent it forgot is still running). Adoption never reveals
   * the terminal — the caller is an automated continuation.
   */
  isLive(ticketId: number): boolean {
    return this.terminals.has(ticketId) || this.adoptRevivedSession(ticketId) !== undefined;
  }

  /**
   * The recorded active provider/model snapshot of the ticket's session, if
   * this window launched it (a revived handle from another window carries no
   * snapshot — its caller falls back to a fresh resolution).
   */
  sessionIdentity(ticketId: number): SessionIdentity | null {
    return this.terminals.get(ticketId)?.identity ?? null;
  }

  /**
   * How the ticket's live session reaches karst, for pointer text nudged into
   * it: `mcp` when it registered the MCP server at launch (persisted, so a
   * revived terminal keeps it), otherwise `cli-env` — also the answer for no
   * session or a terminal recorded by an older build.
   */
  sessionChannel(ticketId: number): DeliveryChannel {
    return this.terminals.get(ticketId)?.mcp ? 'mcp' : 'cli-env';
  }

  /**
   * Dispose the current terminal and release the one-per-ticket guard
   * immediately. VS Code may report its close later; the identity check in the
   * close handler prevents that stale event from deleting a replacement.
   *
   * `opts.reason` says WHY karst disposes (D830): `replace` (a launch follows)
   * and `recovery` (a failed restart; the remote session may still live) keep a
   * remote agent, every other disposal is the default `extension` (an intended
   * stop) and stops it.
   */
  disposeSession(ticketId: number, opts?: { readonly reason?: 'replace' | 'recovery' }): void {
    const tracked = this.terminals.get(ticketId);
    if (!tracked) return;
    // Mark the ticket before removing it from the map so that a concurrent
    // `adoptRevivedSession` call (during the async gap of an agent core
    // switch) does not re-adopt the terminal VS Code has not yet cleaned up.
    this.recentlyDisposed.set(ticketId, tracked.terminal);
    // Retire this terminal's nudge queue now: VS Code delivers the close event
    // asynchronously, and a pending line must never type into a disposed handle.
    this.dropNudgeQueue(tracked.terminal);
    const info: SessionCloseInfo = { reason: opts?.reason ?? 'extension' };
    try {
      // Release this launch's assets while it still owns the ticket slot. A
      // retry can safely reuse the same paths as soon as this method returns.
      this.cleanupByTerminal.get(tracked.terminal)?.();
    } finally {
      this.terminals.delete(ticketId);
      // Before `dispose()`: the close event it triggers is stale by then
      // (`wasCurrent` is false), so the hooks would never run from there.
      this.runCloseHooks(tracked.terminal, info);
      tracked.terminal.dispose();
    }
  }
}

function sandboxBridge(
  runner: SessionRunner,
  paths: BridgePaths | undefined,
  launchId: string | undefined,
): { readonly paths: BridgePaths; readonly channel: HookChannel } | undefined {
  const runDir = paths && runner.bridgeRunDir?.(paths);
  return paths && runDir !== undefined ? { paths, channel: sandboxHookChannel(paths, launchId, runDir) } : undefined;
}

/** The tab description: the ticket title, then the account name when it is not 'default' (D505). */
function sessionDescription(title: string | null | undefined, account: string | null | undefined): string | undefined {
  const shown = account != null && account !== 'default' ? `account: ${account}` : undefined;
  if (title && shown) return `${title} · ${shown}`;
  return title || shown;
}
