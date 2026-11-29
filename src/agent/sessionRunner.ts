import { runProcess, type GateProcessRunner } from '../workflow/gates/run.js';
import type { DisposeResult } from './disposeResult.js';
import type { BridgePaths } from './bridge/bridgeDir.js';
import {
  spawnHeadlessCli,
  type HeadlessSpawnOptions,
  type HeadlessSpawnResult,
} from './headlessSpawn.js';

/**
 * The execution-location seam (Docker plan Increment 1). Adapters build the
 * provider command; a runner decides WHERE it runs. Today there is one runner,
 * the host, which reproduces the pre-seam behaviour exactly. A later sandbox
 * runner (Docker clone mode) slots in here without SessionManager or the
 * adapters learning about it.
 *
 * `hostWorktreePath` is the ticket worktree on the host; the placed `cwd` is
 * the path the command sees. They are equal on the host and MAY differ in a
 * sandbox (the ST2 spike found a directly-mounted linked worktree breaks git;
 * clone mode does not) — callers must use the placed `cwd`, never assume it.
 */
export interface InteractiveLaunchSpec {
  readonly ticketId: number;
  readonly hostWorktreePath: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  /**
   * Host path of the per-ticket evidence-bridge dir (arch:AC-34). Sandbox
   * runners mount it read-write as the ONLY extra mount; the host runner
   * ignores it.
   */
  readonly bridgeDir?: string;
  /**
   * Recovery of an SSH session (arch:AC-37): the ssh runner ATTACHES to the
   * live remote tmux session instead of killing and recreating it, so the
   * running agent keeps its arguments and no new SessionStart is produced. The
   * host/sbx/docker runners ignore it.
   */
  readonly reattach?: true;
}

/** What the terminal host is asked to create. */
export interface PlacedInteractiveLaunch {
  readonly cwd: string;
  readonly shellPath: string;
  readonly shellArgs: string[];
  readonly env: Record<string, string>;
  /** The env holds a secret: the terminal must not be kept in VS Code storage (no revive after a reload). */
  readonly transient?: boolean;
}

export type RunHeadless = (
  command: string,
  args: string[],
  cwd: string,
  opts?: HeadlessSpawnOptions,
) => Promise<HeadlessSpawnResult>;

/** Host-side handle of a ticket's sandbox: where its edits land, and on which branch. */
export interface SandboxTicketRef {
  readonly hostWorktreePath: string;
  readonly branch: string;
  /** The ticket's base branch; a docker first clone ships it as `refs/karst/base/<baseRef>` (D360 drift check). */
  readonly baseRef?: string;
}

/** `stashMessage`: park the clone's uncommitted work with `git stash push -u -m <it>` before refreshing (never discarded). */
export interface RefreshOptions {
  readonly stashMessage?: string;
  /** A conflict is open: bundle `origin/<baseRef>` too, so the clone gets `refs/karst/base/<baseRef>` to merge (arch:AC-39). */
  readonly baseRef?: string;
}

/**
 * Does a ticket's sandbox exist? `unknown` is a CLI that cannot answer (not on the
 * extension host PATH, daemon down, signed out): never read it as `absent`, or a
 * sandboxed ticket's commits are skipped silently (arch:AC-39).
 */
export type SandboxProbe =
  | { readonly state: 'present' }
  | { readonly state: 'absent' }
  | { readonly state: 'unknown'; readonly reason: string };

export type SyncResult =
  | { readonly ok: true; readonly summary: string }
  | { readonly ok: false; readonly reason: string };

/** The sandbox's commits not yet on the host branch, as a unified diff (never merged). */
export type DiffResult =
  | { readonly ok: true; readonly diff: string; readonly ref: string }
  | { readonly ok: false; readonly reason: string };

/** One published service port: host side always `127.0.0.1:<hostPort>`. */
export interface PortMapping {
  readonly hostPort: number;
  readonly sandboxPort: number;
}

/**
 * One `listPorts` row. A host tunnel (ssh) adds its `state`, and its `reason`
 * while one is known; a runner without tunnels omits both (the row is live).
 */
export interface PortListing extends PortMapping {
  readonly state?: 'up' | 'reconnecting' | 'down';
  readonly reason?: string;
}

export type PublishResult =
  | {
      readonly ok: true;
      /**
       * The port ON THE REMOTE the relay forwards to (`publishRelay`'s host
       * port, `@arch:AC-32`). A local runner leaves it out: its host port IS
       * the sandbox port.
       */
      readonly remotePort?: number;
    }
  /** `portTaken`: the host port is busy, so a reallocation may succeed. */
  | { readonly ok: false; readonly reason: string; readonly portTaken: boolean };

/**
 * An interactive shell inside a RUNNING sandbox (not an agent launch: it never touches the session or the sbx launch queue).
 * `ok: false` carries the reason the dashboard shows (`Sandbox is stopped`, `No sandbox yet`).
 */
export type ShellCommandResult =
  | { readonly ok: true; readonly cmd: string; readonly args: string[]; readonly cwd?: string }
  | { readonly ok: false; readonly reason: string };

export type StepOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export type { GateProcessRunner };

export type SetupWindow =
  | {
      readonly ok: true;
      readonly close: () => Promise<void>;
      /**
       * False when the window is a no-op that controls nothing: a `mode: direct`
       * ssh remote has no egress control (D823). Absent: the runner enforces it.
       */
      readonly enforced?: boolean;
      /** docker: the distinct hosts the window proxy refused so far (its `DENY` log); best-effort. Read BEFORE `close`, which recreates the proxy. */
      readonly deniedHosts?: () => Promise<string[]>;
    }
  | { readonly ok: false; readonly reason: string };

/**
 * The result of an intended-close stop of a REMOTE agent (D830):
 * - `stopped`: the tmux session is gone (or already was: "can't find session").
 * - `failed`: the stop could not be proven; it is recorded and replayed before
 *   the next launch or reattach.
 * - `untrusted`: the remote is not confirmed (D553); zero ssh ran and the
 *   record is kept.
 */
export type RemoteStopResult = 'stopped' | 'failed' | 'untrusted';

export interface SessionRunner {
  readonly kind: 'host' | 'sbx' | 'docker' | 'ssh';
  /**
   * True only when the runner itself enforces a sandbox boundary. Autonomous
   * permissions may only be granted when this is true (arch:AC-31, fail closed).
   */
  readonly enforcesSandbox: boolean;
  /** The core runs here without permission prompts (arch:AC-31); diagnostics only. */
  readonly autonomous?: boolean;
  placeInteractive(spec: InteractiveLaunchSpec): PlacedInteractiveLaunch;
  /** Ticket-bound headless calls are host-only (arch:AC-33): a sandbox runner has none, only the host runner does. */
  runHeadless?: RunHeadless;
  /** Sandbox runners only: where the AGENT sees the bridge dir (host runner: undefined). */
  bridgeRunDir?(paths: BridgePaths): string;
  /**
   * sbx claude only: before the terminal opens, make the sandbox write its transcripts into the bridge dir
   * (a link at `~/.claude/projects/<cwd>`), creating the sandbox first when none exists (arch:AC-34).
   * A failure never blocks the launch: the caller logs it and the session runs uncounted.
   */
  linkTranscripts?(input: { readonly bridgeDir: string; readonly hostWorktreePath: string }): Promise<StepOutcome>;
  /** Sandbox runners only: bring the sandbox's commits into the host worktree (fast-forward or refuse). */
  sync?(ticket: SandboxTicketRef): Promise<SyncResult>;
  /** Sandbox runners only: host → sandbox (F8): fast-forward the clone to the host branch; dirty clone or divergence is refused, never overwritten. */
  refresh?(ticket: SandboxTicketRef, opts?: RefreshOptions): Promise<SyncResult>;
  /** Sandbox runners only: fetch the clone's branch into the host worktree's private `refs/karst/sandbox/<branch>` (never FETCH_HEAD); merges nothing (carry classification). */
  fetchClone?(ticket: SandboxTicketRef): Promise<StepOutcome>;
  /** Sandbox runners only: `git diff <host branch>...<sandbox branch>` after fetching; changes nothing on the host branch. */
  diff?(ticket: SandboxTicketRef): Promise<DiffResult>;
  /** Sandbox runners only: the argv of a login shell in the running sandbox; it inherits the sandbox's network policy (arch:AC-53). */
  shellCommand?(ticket: SandboxTicketRef): Promise<ShellCommandResult>;
  /** Sandbox runners only: stop the sandbox, keeping it for the next open (arch:AC-32 lifecycle). */
  stop?(): Promise<void>;
  /**
   * `mode: direct` ssh only (D830): stop the REMOTE agent on an INTENDED
   * terminal close. Trust first (zero ssh for an unconfirmed remote); a failure
   * is recorded and replayed before the next launch or reattach. A docker-mode
   * remote omits it: there is no tmux session to kill.
   */
  stopRemoteSession?(): Promise<RemoteStopResult>;
  /** Sandbox runners only: remove the sandbox and everything it left on the host. */
  dispose?(ticket: SandboxTicketRef): Promise<DisposeResult>;
  /**
   * Sandbox runners only: does this ticket's sandbox exist? A session that
   * failed closed to the host has none, so its gates and services stay on the host.
   */
  hasSandbox?(): Promise<boolean>;
  /** sbx only: the out-of-memory notice for an exit-137 session (best-effort `dmesg` in the sandbox, bounded in time). */
  oomReport?(): Promise<string>;
  /** sbx only: a write probe in the sandbox; a read-only filesystem is `ok: false` with the recovery steps (never a host fallback). */
  ensureWritable?(ticket?: SandboxTicketRef): Promise<StepOutcome>;
  /**
   * sbx claude under a stored-token account: issue this launch's proxy key and, when the sandbox exists, allow
   * the proxy port and approve the key. Run it before `placeInteractive`, which fails without it (@arch:AC-51).
   */
  prepareLaunch?(): Promise<StepOutcome>;
  /**
   * ssh only: runs immediately BEFORE `placeInteractive` and writes the state
   * that placed launch reads (the remote env file, the bridge and gate dirs).
   * It throws on failure, so the launch fails closed with no host fallback.
   * `prepareLaunch` cannot be used: it takes no spec and runs before the spec
   * (and therefore the launch's env) exists.
   */
  prepareInteractive?(spec: InteractiveLaunchSpec): Promise<void>;
  /** sbx only: a new sandbox still needs its guest setup, which only `linkTranscripts` runs (it needs a bridge). */
  guestSetupPending?(): boolean;
  /** sbx only: a launch that fails after `prepareLaunch` gives its proxy key back at once (revoke, policy rule), so no key outlives the failed launch. */
  abortLaunch?(): Promise<void>;
  /** sbx only: poll until the clone's ticket branch resolves (a fresh clone is briefly `.invalid`); `ok: false` when it never does. */
  ensureCloneReady?(branch: string): Promise<StepOutcome>;
  /** sbx only: remove the sandbox for a rebuild from the host branch, but only when the host branch and sync ref hold all its commits. */
  rebuild?(ticket: SandboxTicketRef): Promise<DisposeResult>;
  /** Sandbox runners only: the tri-state behind `hasSandbox` (a CLI that cannot run is `unknown`, not `absent`). */
  probeSandbox?(): Promise<SandboxProbe>;
  /**
   * Sandbox runners only: can a long-lived service run there NOW? docker:
   * while the interactive container runs, else a detached hardened service
   * container is started on the clone volume (a gate's one-shot container
   * exits with its command); sbx: whenever the sandbox exists (exec starts it).
   */
  canHostServices?(): Promise<boolean>;
  /** docker: remove the detached service container once the ticket's services are stopped. */
  stopServices?(): Promise<void>;
  /** Sandbox runners only: publish ONE declared port on `127.0.0.1` (arch:AC-32). */
  publishPort?(mapping: PortMapping): Promise<PublishResult>;
  unpublishPort?(mapping: PortMapping): Promise<void>;
  /**
   * A remote (`mode: docker` and `mode: direct`): write the service's env to a
   * 0600 file on that host and return its path, so the service never reads
   * values from an SSH argv. The same runner removes it on stop.
   */
  writeServiceEnv?(key: string, env: Readonly<Record<string, string>>): Promise<string>;
  /** Remove the file `writeServiceEnv` wrote (docker: `<ws>/env/svc-<key>.env`; direct: `<ws>/svc/…`); a no-op when it is gone. */
  removeServiceEnv?(key: string): Promise<void>;
  /**
   * `mode: direct` only: the remote dir that holds this ticket's service pid and
   * log files (`<ws>/svc`, 0700). Absent: the service scripts keep `/tmp` byte
   * for byte (`START_SCRIPT`/`STOP_SCRIPT`).
   */
  readonly serviceStateDir?: string;
  /**
   * `mode: direct` only: which of `ports` are ALREADY LISTENING on the remote
   * (one `ss -ltn`, `nc -z` fallback). A busy port is a VALUE, not a rejection.
   * It rejects ONLY when the probe itself could not run (an ssh transport
   * failure); the caller refuses the spin with that reason. A remote service
   * binds the port its env names, so a host-only reallocation cannot fix a
   * remote clash: the spin refuses instead of re-picking (D823).
   */
  probeRemotePorts?(ports: readonly number[]): Promise<number[]>;
  /** Sandbox runners only: the live mappings; null when the sandbox cannot answer (not running). */
  listPorts?(): Promise<readonly PortListing[] | null>;
  /** Sandbox runners only: let the sandbox reach exactly these host ports (baseline services). */
  allowHostPorts?(ports: readonly number[]): Promise<StepOutcome>;
  /**
   * Sandbox runners only: open the network for exactly these hosts (port 443) for the setup step; `close`
   * undoes exactly what open added, so baseline allows stay. docker recreates its proxy (`windowNeedsIdle`).
   */
  setupWindow?(hosts: readonly string[]): Promise<SetupWindow>;
  /** docker: a window recreates the proxy and cuts live connections, so only an idle agent may open one. */
  readonly windowNeedsIdle?: boolean;
  /**
   * Where a gate runs. The host runner's is `runProcess` itself (zero behaviour
   * change); a sandbox runner execs into the sandbox, against the live edits.
   */
  runGate?: GateProcessRunner;
}

export type HostSessionRunner = SessionRunner & { readonly runHeadless: RunHeadless };

export function createHostSessionRunner(
  spawnHeadless: RunHeadless = (command, args, cwd, opts) =>
    spawnHeadlessCli(command, args, cwd, opts),
  runGate: GateProcessRunner = runProcess,
): HostSessionRunner {
  return {
    kind: 'host',
    enforcesSandbox: false,
    placeInteractive: (spec) => ({
      cwd: spec.hostWorktreePath,
      shellPath: spec.command,
      shellArgs: [...spec.args],
      env: { ...spec.env },
    }),
    runHeadless: spawnHeadless,
    runGate,
  };
}

export const HOST_SESSION_RUNNER: HostSessionRunner = createHostSessionRunner();
