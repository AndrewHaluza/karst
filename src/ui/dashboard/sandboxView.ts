import type { AgentBackend, RemoteDef } from '../../manifest/types.js';
import { isSshBackend, sshAllowed, type TicketBackend } from '../../agent/backendChoices.js';
import { ticketBackendUsable } from '../../agent/effectiveBackend.js';
import { DOCKER_CORES, SBX_CORES } from '../../agent/sandboxCores.js';
import type { TicketPlacement } from '../../store/placement.js';

/** The dashboard's Sandbox card (arch:AC-32): where this ticket's session runs and what it may do about it. */
export interface DashboardSandboxView {
  /** `ssh` is a recorded placement kind; `AgentBackend` also covers `ssh:<name>` config values. */
  readonly backend: AgentBackend | 'ssh';
  readonly core: string;
  /** `clone` for a sandbox (never a direct worktree mount), `worktree` on host. */
  readonly workspace: 'clone' | 'worktree';
  readonly network: string;
  /** Sync / diff / stop / remove apply: a sandbox may exist for this ticket. */
  readonly actions: boolean;
  /** The host branch was rewritten under the sandbox: "Carry sandbox commits onto host branch" applies. */
  readonly carry: boolean;
  /** Why the ticket is on host although the project selects a sandbox backend. */
  readonly note?: string;
  /** Host runs only: the core's built-in OS sandbox is active (AC-31) or tool use is prompted. */
  readonly hostProtection?: 'core-native' | 'prompted';
  /** "Open shell in sandbox": enabled only when `available`; `why` is the visible hint of the disabled item. */
  readonly shell: { readonly available: boolean; readonly why: string | null };
}

export interface SandboxViewInput {
  readonly project?: AgentBackend | 'ssh' | undefined;
  readonly ticketOverride: TicketBackend | null | undefined;
  /** The manifest's `remotes`: a per-ticket `ssh:<remote>` override is usable only for a declared remote (T1417). */
  readonly remotes?: Readonly<Record<string, RemoteDef>>;
  readonly core: string;
  /** The last refused sync was a host rewrite (rebase/amend). */
  readonly rewritten?: boolean;
  /** The manifest's `agentSandbox` opt-in (AC-31). */
  readonly agentSandbox?: boolean;
  /** The recorded placement (D245/T772). When present, backend and core come from it. */
  readonly placement?: TicketPlacement | null;
  /** The host's cached shell probe; absent = no sandbox to open a shell in. */
  readonly shell?: { readonly available: boolean; readonly why: string | null } | undefined;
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

  if (placement) {
    if (placement.backend === 'host') {
      if (input.ticketOverride === 'host') return onHost(true, 'ticket opted out of the sandbox backend');
      return onHost(false);
    }
    return {
      backend: placement.backend,
      core,
      workspace: 'clone',
      network: placement.backend === 'ssh' ? 'ssh remote (commit only)' : NETWORK[placement.backend],
      actions: true,
      carry: input.rewritten === true,
      shell,
    };
  }

  // A usable ticket override substitutes the project entry (T1417): the select can pick any backend
  // the core can use. An unusable override (a removed remote, a core that cannot ssh) keeps the
  // project decision, matching the launch's fail-closed host run.
  const override = input.ticketOverride;
  const project = override === null || override === undefined || override === 'host' || !ticketBackendUsable(input.core, override, input.remotes).ok
    ? input.project
    : override;
  if (project === undefined || project === 'host') return onHost(false);
  // An opted-out ticket may still hold a sandbox from before, so its actions stay.
  if (input.ticketOverride === 'host') return onHost(true, 'ticket opted out of the sandbox backend');
  // A bare `ssh` kind names no remote (only a recorded placement carries one); a config
  // `ssh:<remote>` is a real placement since D555.
  if (project === 'ssh') return onHost(false, 'ssh backend names no remote');
  if (isSshBackend(project)) {
    if (!sshAllowed(core)) return onHost(false, `${core === '' ? 'no core' : core}: ssh backend unsupported`);
    return { backend: 'ssh', core, workspace: 'clone', network: 'ssh remote (commit only)', actions: true, carry: input.rewritten === true, shell };
  }
  const cores: readonly string[] = project === 'sbx' ? SBX_CORES : DOCKER_CORES;
  if (!cores.includes(core)) return onHost(false, `${core}: ${project} backend unsupported`);
  return { backend: project, core, workspace: 'clone', network: NETWORK[project], actions: true, carry: input.rewritten === true, shell };
}
