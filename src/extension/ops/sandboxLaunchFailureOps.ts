import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatLaunchFailure, isSandboxStopped } from '../../agent/launchCapture.js';
import { backendForCore, type AgentBackends, type TicketBackend } from '../../agent/backendChoices.js';
import { effectiveTicketBackend } from '../../agent/effectiveBackend.js';
import type { RemoteDef } from '../../manifest/types.js';
import type { Notify } from './notify.js';
import { DOCKER_MEMORY_HELP_TEXT } from './sandboxSetupOp.js';

/** What decides whether a launch can die inside a sandbox and needs the failure options. */
export interface SandboxLaunchFailureGate {
  readonly backends: AgentBackends | undefined;
  readonly remotes: Readonly<Record<string, RemoteDef>> | undefined;
  readonly core: string;
  readonly override: TicketBackend | null | undefined;
}

/**
 * Whether `sandboxLaunchFailureOptions` applies to this launch (T1417): the effective backend (a
 * usable ticket override, else the project entry of the core) is not `host`. An unusable override
 * resolves to a prompted host run, so it gets NO capture, removal or `not-started` mark; a
 * ticket-only sandbox gets all of them.
 */
export function sandboxLaunchFailureApplies(input: SandboxLaunchFailureGate): boolean {
  return effectiveTicketBackend(input.core, backendForCore(input.backends, input.core), input.override, input.remotes).backend !== 'host';
}

export interface SandboxLaunchFailureInput {
  readonly ticketId: number;
  readonly ticketLabel: string;
  readonly core: string;
  /** The ssh remote name this launch targets (D826): names it in a transport-failure notice. */
  readonly sshRemote?: string;
  /** globalStorage `artifacts/<ticket>`; the capture files and the reason file live here. */
  readonly captureDir: string;
  readonly warn: (line: string) => void;
  readonly notify: Notify;
  /** Marks the ticket needs-you (`agent_state='not-started'`, the dashboard's "session did not start"). */
  readonly markNotStarted: (ticketId: number) => void;
  /** Removes the half-built sandbox a failed create leaves behind (guarded; keeps it when it holds unsynced commits). */
  readonly removeSandbox?: () => Promise<unknown>;
  /** True when Karst stopped the container itself after an accepted stage marker; the exit is then ignored. */
  readonly hostEnded?: (ticketId: number) => boolean;
  /** Docker VM memory / sibling-container context, used to diagnose a kill. */
  readonly killContext?: () => Promise<string | undefined>;
  /** sbx: the out-of-memory notice for an exit-137 session (killed process + limit); null when unavailable. */
  readonly oomReport?: (ticketId: number) => Promise<string | null>;
  /** Switches only this ticket to the host and relaunches it; offered as a button on the failure notice. */
  readonly runOnHost?: (ticketId: number) => Promise<void> | void;
  /** Ends the ticket's running implementation run as interrupted ('sandbox stopped'). */
  readonly interruptRun?: (ticketId: number, detail: string) => void;
  /** Relaunches the ticket on its configured sandbox backend. */
  readonly retrySandbox?: (ticketId: number) => Promise<void> | void;
  /**
   * Clears the ticket's stored session id. When wired, a launch that died on a
   * `--resume` of a conversation the (recreated) sandbox never had is not a launch
   * failure: the id is dropped and the ticket relaunches once as a fresh session.
   */
  readonly dropStaleResume?: (ticketId: number) => void;
  /**
   * An Autopilot round launched this session (arch:AC-31): the host is never offered, and a death after launch is
   * reported to `onRoundDied` so the round is not counted as sent and not retried.
   */
  readonly failClosed?: boolean;
  readonly onRoundDied?: (ticketId: number, detail: string) => void;
}

/** The CLI's reply to `--resume <id>` when the sandbox's $HOME holds no such conversation. */
export const STALE_RESUME_PATTERN = /No conversation found with session ID/i;

export const RUN_ON_HOST_ACTION = 'Run on host';
export const RETRY_SANDBOX_ACTION = 'Retry sandbox';
export const RELAUNCH_ACTION = 'Relaunch agent';
export const SANDBOX_STOPPED_DETAIL = 'sandbox stopped';

export const LAUNCH_FAILURE_FILE = 'sandbox-launch-failure.txt';

/**
 * `openSession` options that keep a sandboxed launch's stderr and, when the
 * launch dies at once, log it, record it on the ticket and tell the user.
 * The CLI text is shown as text only, never parsed (arch:AC-32).
 */
export function sandboxLaunchFailureOptions(input: SandboxLaunchFailureInput): {
  launchCaptureDir: string;
  onSandboxLaunchFailed: (info: { runner: string; exitCode: number; tail: string }) => void;
} {
  mkdirSync(input.captureDir, { recursive: true });
  const report = (message: string): void => {
    const { runOnHost, notify } = input;
    if (input.failClosed || !runOnHost || !notify.errorActions) {
      notify.warn(message);
      return;
    }
    void notify
      .errorActions(message, [RUN_ON_HOST_ACTION, RETRY_SANDBOX_ACTION])
      .then(async (choice) => {
        if (choice === RUN_ON_HOST_ACTION) await runOnHost(input.ticketId);
        else if (choice === RETRY_SANDBOX_ACTION) await input.retrySandbox?.(input.ticketId);
      })
      .catch((e: unknown) => input.warn(`[session] ticket ${input.ticketLabel} launch recovery action failed: ${String(e)}`));
  };
  // The session died because its sandbox was stopped: not a launch failure, no host hint (T906).
  const reportStopped = (info: { runner: string; exitCode: number }): void => {
    input.warn(`[session] ticket ${input.ticketLabel} ${info.runner} sandbox was stopped (exit ${info.exitCode}); run interrupted`);
    try {
      input.interruptRun?.(input.ticketId, SANDBOX_STOPPED_DETAIL);
    } catch (e) {
      input.warn(`[session] ticket ${input.ticketLabel} could not interrupt the run: ${String(e)}`);
    }
    input.markNotStarted(input.ticketId);
    const message = `The ${info.runner} sandbox of ${input.ticketLabel} was stopped, so the agent is gone. ${RELAUNCH_ACTION} to resume.`;
    if (!input.notify.errorActions) {
      input.notify.warn(message);
      return;
    }
    void input.notify
      .errorActions(message, [RELAUNCH_ACTION])
      .then(async (choice) => {
        if (choice === RELAUNCH_ACTION) await input.retrySandbox?.(input.ticketId);
      })
      .catch((e: unknown) => input.warn(`[session] ticket ${input.ticketLabel} relaunch action failed: ${String(e)}`));
  };
  return {
    launchCaptureDir: input.captureDir,
    onSandboxLaunchFailed: (info) => {
      // Karst itself stopped the container after an accepted stage marker: not a failure.
      if (input.hostEnded?.(input.ticketId)) return;
      if (input.dropStaleResume && input.retrySandbox && STALE_RESUME_PATTERN.test(info.tail)) {
        // T896: the conversation lived in a deleted sandbox's $HOME; a retry with the same id can never succeed.
        input.warn(`[session] ticket ${input.ticketLabel} resume id not found in the sandbox: dropping the stored session id and relaunching as a fresh session`);
        input.dropStaleResume(input.ticketId);
        void Promise.resolve(input.retrySandbox(input.ticketId)).catch((e: unknown) => input.warn(`[session] ticket ${input.ticketLabel} fresh relaunch failed: ${String(e)}`));
        return;
      }
      roundDied(info);
      if (isSandboxStopped(info.tail)) {
        reportStopped(info);
        return;
      }
      // Exit 137 on sbx is the guest OOM killer (no swap); an ssh remote has no
      // swap either, so its kernel kill is the same verdict. Never a generic
      // launch failure (arch:AC-49).
      if (info.exitCode === 137 && (info.runner === 'sbx' || info.runner === 'ssh') && input.oomReport) {
        void input.oomReport(input.ticketId).catch(() => null).then((oom) => {
          if (input.hostEnded?.(input.ticketId)) return; // the lookup is slow: the session may have been ended by karst meanwhile
          if (oom === null) return reportLaunchFailure(info);
          input.warn(`[session] ticket ${input.ticketLabel} ${oom}`);
          try {
            input.interruptRun?.(input.ticketId, oom);
          } catch (e) {
            input.warn(`[session] ticket ${input.ticketLabel} could not close the run after the OOM: ${String(e)}`);
          }
          input.markNotStarted(input.ticketId);
          report(`${input.ticketLabel}: ${oom}`);
        }).catch((e: unknown) => input.warn(`[session] ticket ${input.ticketLabel} OOM report failed: ${String(e)}`));
        return;
      }
      reportLaunchFailure(info);
    },
  };
  /** Tells the Autopilot round that its session died; a failing hook never hides the notice. */
  function roundDied(info: { runner: string; exitCode: number; tail: string }): void {
    if (!input.onRoundDied) return;
    const last = info.tail.split('\n').map((l) => l.trim()).filter((l) => l !== '').pop();
    const detail = `${info.runner} sandbox launch failed (exit ${info.exitCode})${last ? `: ${last}` : ''}`;
    try {
      input.onRoundDied(input.ticketId, detail);
    } catch (e) {
      input.warn(`[session] ticket ${input.ticketLabel} the Autopilot round hook failed: ${String(e)}`);
    }
  }
  function reportLaunchFailure(info: { runner: string; exitCode: number; tail: string }): void {
    {
      const line = formatLaunchFailure(input.ticketLabel, info.runner, info);
      input.warn(line);
      try {
        writeFileSync(join(input.captureDir, LAUNCH_FAILURE_FILE), `${line}\n`);
      } catch (e) {
        input.warn(`[session] ticket ${input.ticketLabel} could not store the launch failure: ${String(e)}`);
      }
      input.markNotStarted(input.ticketId);
      void input.removeSandbox?.().catch((e: unknown) => input.warn(`[session] ticket ${input.ticketLabel} could not remove the half-built sandbox: ${String(e)}`));
      // A 255 before SessionStart is the ssh TRANSPORT failing, not the agent:
      // name the remote and keep the same retry / host-backend hint.
      if (info.runner === 'ssh' && info.exitCode === 255) {
        report(
          `The agent of ${input.ticketLabel} did not start: ssh transport failed (${input.sshRemote ?? 'the remote'}, exit ${info.exitCode}). ` +
            `Retry, or set agentBackends.${input.core}=host.`,
        );
        return;
      }
      const base =
        `The ${info.runner} sandbox of ${input.ticketLabel} failed to launch (exit ${info.exitCode}). ` +
        `Retry, or set agentBackends.${input.core}=host. Details are in the Karst log.`;
      // The Docker memory diagnosis only fits a Docker SIGKILL/OOM (exit 137); never other codes or runners.
      if (info.exitCode !== 137 || info.runner !== 'docker') {
        report(base);
        return;
      }
      const help = (ctx: string | undefined): string => ` ${DOCKER_MEMORY_HELP_TEXT}${ctx ? ` (${ctx})` : ''}`;
      if (!input.killContext) report(base + help(undefined));
      else void input.killContext().catch(() => undefined).then((ctx) => report(base + help(ctx)));
    }
  }
}
