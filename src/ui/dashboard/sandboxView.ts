import type { AgentBackend, RemoteDef, RemoteMode } from '../../manifest/types.js';
import { isSshBackend, parseSshBackend, type TicketBackend } from '../../agent/backendChoices.js';
import { ticketBackendProblem } from '../../agent/effectiveBackend.js';
import { DOCKER_CORES, SBX_CORES, SSH_CORES, SSH_DOCKER_CORES } from '../../agent/sandboxCores.js';
import type { TicketPlacement } from '../../store/placement.js';

/** The dashboard's Sandbox card (arch:AC-32): where this ticket's session runs and what it may do about it. */
export interface DashboardSandboxView {
  /** `ssh` is a recorded placement kind; `AgentBackend` also covers `ssh:<name>` config values. */
  readonly backend: AgentBackend | 'ssh';
  readonly core: string;
  /** `clone` for a sandbox or a remote (never a direct worktree mount), `worktree` on host. */
  readonly workspace: 'clone' | 'worktree';
  readonly network: string;
  /** Sync / diff / stop / remove apply: a sandbox or a remote may exist for this ticket. */
  readonly actions: boolean;
  /** The host branch was rewritten under the sandbox: "Carry sandbox commits onto host branch" applies. */
  readonly carry: boolean;
  /** Why the ticket is on host although the project selects a sandbox backend. */
  readonly note?: string;
  /** Host runs only: the core's built-in OS sandbox is active (AC-31) or tool use is prompted. */
  readonly hostProtection?: 'core-native' | 'prompted';
  /** The remote behind an ssh view: its name and mode (D825, `arch:AC-67`). Absent on every other backend. */
  readonly ssh?: { readonly remote: string; readonly mode?: RemoteMode };
  /**
   * "Forget remote workspace" (D830): present only when the recorded placement is
   * `ssh` and its runner is unusable (remote removed or not confirmed, or the
   * host injected the two-unreachable-probe answer). `reason` names why.
   */
  readonly forget?: { readonly reason: string };
  /** "Open shell in sandbox": enabled only when `available`; `why` is the visible hint of the disabled item. */
  readonly shell: { readonly available: boolean; readonly why: string | null };
}

export interface SandboxViewInput {
  readonly project?: AgentBackend | 'ssh' | undefined;
  readonly ticketOverride: TicketBackend | null | undefined;
  readonly core: string;
  /** The last refused sync was a host rewrite (rebase/amend). */
  readonly rewritten?: boolean;
  /** The manifest's `agentSandbox` opt-in (AC-31). */
  readonly agentSandbox?: boolean;
  /** The recorded placement (D245/T772). When present, backend and core come from it. */
  readonly placement?: TicketPlacement | null;
  /** The declared `remotes`: an ssh value names one, its `mode` picks the network profile (D825), and a per-ticket `ssh:<remote>` override is usable only for a declared remote (T1417). */
  readonly remotes?: Readonly<Record<string, RemoteDef>> | undefined;
  /** The host's cached shell probe; absent = no sandbox to open a shell in. */
  readonly shell?: { readonly available: boolean; readonly why: string | null } | undefined;
  /** Whether the user confirmed this exact remote (D553); absent = treated as confirmed (no forget affordance). */
  readonly remoteTrusted?: ((name: string, def: RemoteDef) => boolean) | undefined;
  /** A host-computed forget decision (the two-unreachable-probe case); it wins over the static rule. */
  readonly forget?: { readonly available: boolean; readonly reason?: string } | undefined;
}

/** Cores whose adapter declares `surfaces.sandboxInteractive` (claude seatbelt/bubblewrap, codex workspace-write). */
const NATIVE_SANDBOX_CORES: readonly string[] = ['claude', 'codex'];

/** The `shell` of a view with no sandbox (or no probe yet). */
const NO_SHELL = { available: false, why: 'No sandbox yet' } as const;

const NETWORK: Readonly<Record<AgentBackend, string>> = {
  host: 'none (host)',
  sbx: 'sbx network policy (allowlist)',
  docker: 'allowlist proxy on an internal network',
};

/** What the remote isolates (`arch:AC-67`): a direct remote prompts on the machine, a docker remote holds the proxy profile. */
const SSH_NETWORK: Readonly<Record<RemoteMode, string>> = {
  direct: 'none enforced',
  docker: NETWORK.docker,
};

/** The remote name of a recorded ssh placement: `sandboxName` is `<remote>/<name>` (D824). */
function placementRemote(placement: TicketPlacement): string | undefined {
  const name = placement.sandboxName;
  if (name === null) return undefined;
  const slash = name.indexOf('/');
  return slash > 0 ? name.slice(0, slash) : undefined;
}

/**
 * The ONE static part of the "Forget remote workspace" rule (D830): a recorded
 * ssh placement whose remote is no longer declared or is not confirmed. The
 * third case (two unreachable probes 30 s apart) needs a probe, so the host
 * injects `forget` for it.
 */
function forgetReasonOf(
  placement: TicketPlacement,
  remotes: Readonly<Record<string, RemoteDef>> | undefined,
  trusted: ((name: string, def: RemoteDef) => boolean) | undefined,
): { readonly reason: string } | undefined {
  const remote = placementRemote(placement);
  if (remote === undefined) return { reason: 'ssh: the placement names no remote' };
  const def = remotes?.[remote];
  if (def === undefined) return { reason: `ssh: remote '${remote}' is not in remotes` };
  if (trusted !== undefined && !trusted(remote, def)) return { reason: `ssh remote '${remote}' is not confirmed` };
  return undefined;
}

/**
 * The configured placement, not a live probe (the preflight is async and runs at
 * session start, which shows its own fallback message). Always present: a host
 * run still reports where it runs and whether the core's own OS sandbox guards it.
 */
export function buildSandboxView(input: SandboxViewInput): DashboardSandboxView {
  const placement = input.placement;
  const core = placement?.core ?? input.core;
  const hostProtection = input.agentSandbox === true && NATIVE_SANDBOX_CORES.includes(core) ? 'core-native' : 'prompted';
  const shell = input.shell ?? NO_SHELL;
  const onHost = (actions: boolean, note?: string): DashboardSandboxView => ({
    backend: 'host', core, workspace: 'worktree', network: NETWORK.host, actions, carry: false, hostProtection,
    // A host run without sandbox actions has no sandbox to open a shell in, whatever a stale probe says.
    shell: actions ? shell : NO_SHELL,
    ...(note === undefined ? {} : { note }),
  });
  const onRemote = (remote: string, mode: RemoteMode): DashboardSandboxView => ({
    backend: 'ssh', core, workspace: 'clone', network: SSH_NETWORK[mode], actions: true, carry: input.rewritten === true,
    ssh: { remote, mode }, shell,
  });

  if (placement) {
    if (placement.backend === 'host') {
      if (input.ticketOverride === 'host') return onHost(true, 'ticket opted out of the sandbox backend');
      return onHost(false);
    }
    if (placement.backend === 'ssh') {
      const remote = placementRemote(placement);
      const def = remote === undefined ? undefined : input.remotes?.[remote];
      const forget = input.forget !== undefined
        ? (input.forget.available ? { reason: input.forget.reason ?? 'the ssh remote of this ticket is not usable' } : undefined)
        : forgetReasonOf(placement, input.remotes, input.remoteTrusted);
      const withForget = <T extends DashboardSandboxView>(view: T): T => (forget === undefined ? view : { ...view, forget });
      if (remote === undefined || def === undefined) {
        // A placement keeps its ssh kind even when the remote is gone: the runner refuses, it never runs on host (D826).
        return withForget({
          backend: 'ssh', core, workspace: 'clone', network: 'unknown', actions: true, carry: input.rewritten === true, shell,
          ...(remote === undefined ? {} : { ssh: { remote } }),
          note: remote === undefined ? 'ssh: the placement names no remote' : `ssh: remote '${remote}' is not in remotes`,
        });
      }
      return withForget(onRemote(remote, def.mode));
    }
    return {
      backend: placement.backend,
      core,
      workspace: 'clone',
      network: NETWORK[placement.backend],
      actions: true,
      carry: input.rewritten === true,
      shell,
    };
  }

  // A usable ticket override substitutes the project entry (T1417): the select can pick any backend
  // the core can use. An unusable override (a removed remote, a core that cannot ssh) shows the
  // launch's fail-closed prompted host run with its refusal text (`effectiveTicketBackend`, arch:AC-31).
  const override = input.ticketOverride;
  if (override !== null && override !== undefined && override !== 'host') {
    const problem = ticketBackendProblem(input.core, override, input.remotes);
    if (problem !== null) return onHost(false, problem);
  }
  const project = override === null || override === undefined || override === 'host' ? input.project : override;
  if (project === undefined || project === 'host') return onHost(false);
  // An opted-out ticket may still hold a sandbox from before, so its actions stay.
  if (input.ticketOverride === 'host') return onHost(true, 'ticket opted out of the sandbox backend');
  if (project === 'ssh') return onHost(false, 'ssh: no remote name');
  // A config `ssh:<name>` shows the remote it will run on (D825): the mode picks the network profile,
  // and an unsupported core or a missing remote falls back to host with the reason.
  if (isSshBackend(project)) {
    const remoteName = parseSshBackend(project) as string;
    const def = input.remotes?.[remoteName];
    if (def === undefined) return onHost(false, `ssh: remote '${remoteName}' is not in remotes`);
    const supported = def.mode === 'docker' ? SSH_DOCKER_CORES : SSH_CORES;
    if (!(supported as readonly string[]).includes(core)) {
      return onHost(false, def.mode === 'docker' ? `${core}: ssh docker mode supports only opencode, opencode2` : `${core}: ssh backend unsupported`);
    }
    return onRemote(remoteName, def.mode);
  }
  const cores: readonly string[] = project === 'sbx' ? SBX_CORES : DOCKER_CORES;
  if (!cores.includes(core)) return onHost(false, `${core}: ${project} backend unsupported`);
  return { backend: project, core, workspace: 'clone', network: NETWORK[project], actions: true, carry: input.rewritten === true, shell };
}
