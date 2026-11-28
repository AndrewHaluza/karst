import type { RemoteDef, RemoteMode } from '../manifest/types.js';
import { DEFAULT_ACCOUNT } from './accounts/types.js';
import { backendForCore, parseSshBackend, type AgentBackends, type CoreBackend as AgentBackend } from './backendChoices.js';
import { DOCKER_CORES, SBX_CORES, SSH_CORES, SSH_DOCKER_CORES } from './sandboxCores.js';

/** Result of a backend's preflight, reduced to what the UI needs. */
export type BackendStatus = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * The remote facts the UI may show under an ok status. Every field is optional,
 * so a failed preflight (which made no ssh call, or none it could interpret)
 * carries `{}` and the type stays honest.
 */
export interface SshProbeFacts {
  readonly os?: string;
  readonly git?: string;
  readonly node?: string;
  readonly tmux?: boolean;
  readonly freeMb?: number | null;
  readonly docker?: string;
  readonly coreBin?: string;
  readonly coreVersion?: string;
}

/**
 * Readiness of one declared ssh remote (`arch:AC-67`), the probe's entry. Only
 * a TRUSTED remote reaches the preflight (D553), so an unconfirmed one is
 * `{ ok: false, reason: 'ssh remote <name> not confirmed', facts: {} }` and
 * `warnings` keeps the non-blocking facts (for example no tmux) under `ok`.
 */
export type SshBackendStatus =
  | { readonly ok: true; readonly facts: SshProbeFacts; readonly warnings?: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly facts: Readonly<Record<string, never>> };

export interface EffectiveBackend {
  readonly core: string;
  readonly backend: AgentBackend;
  /** Why the core is on host; absent when it runs in its sandbox or on a trusted remote. */
  readonly reason?: string;
  /**
   * The remote behind an `ssh:<name>` backend: `direct` runs the core prompted,
   * `docker` runs it sandboxed (`arch:AC-67`).
   */
  readonly ssh?: { readonly remote: string; readonly mode: RemoteMode };
}

export interface EffectiveBackendInput {
  readonly backends: AgentBackends | undefined;
  readonly cores: readonly string[];
  readonly sbx: BackendStatus;
  readonly docker: BackendStatus;
  /** The manifest's `remotes`: an `ssh:<name>` backend names one of these. */
  readonly remotes?: Readonly<Record<string, RemoteDef>>;
  /** One ssh probe entry per declared remote, keyed by remote name. */
  readonly ssh?: Readonly<Record<string, BackendStatus>>;
  /** The launch account: a non-default account has its own host login, which a remote does not have (`arch:AC-55`). */
  readonly account?: string;
  /** Worktrees this ticket spans: a multi-repo ticket never gets a sandbox or a remote (`arch:AC-31`). */
  readonly worktreeCount?: number;
}

const HOST_SETTING_REASON = 'agentBackends: host';
const MULTI_REPO_REASON = 'multi-repo ticket: no sandbox in v1';

/**
 * Pure mirror of `resolveBackend`'s decision per core (arch:AC-31/AC-32): a core
 * the chosen backend cannot run, or a failed preflight, resolves to host with the
 * reason. Never picks a sandbox or a remote the preflight did not clear.
 */
export function deriveEffectiveBackends(input: EffectiveBackendInput): readonly EffectiveBackend[] {
  return input.cores.map((core) => resolveCore(backendForCore(input.backends, core), core, input));
}

function resolveCore(setting: AgentBackend, core: string, input: EffectiveBackendInput): EffectiveBackend {
  const onHost = (reason: string): EffectiveBackend => ({ core, backend: 'host', reason });
  if (setting === 'host') return onHost(HOST_SETTING_REASON);
  const remoteName = parseSshBackend(setting);
  if (remoteName !== undefined) return resolveSshCore(remoteName, core, input);
  const supported = setting === 'sbx' ? (SBX_CORES as readonly string[]).includes(core) : (DOCKER_CORES as readonly string[]).includes(core);
  if (!supported) return onHost(`${setting} backend unsupported`);
  const status = setting === 'sbx' ? input.sbx : input.docker;
  return status.ok ? { core, backend: setting } : onHost(status.reason);
}

/**
 * Mirror of the ssh half of `resolveBackend`/`resolveSsh`, in the resolver's
 * order: the multi-repo rule, the account block, the remote lookup, the core
 * the mode accepts, then the trust-first probe result.
 */
function resolveSshCore(remoteName: string, core: string, input: EffectiveBackendInput): EffectiveBackend {
  const onHost = (reason: string): EffectiveBackend => ({ core, backend: 'host', reason });
  // backendSessionOptions: a multi-repo ticket starts as a normal host session (v1).
  if ((input.worktreeCount ?? 1) > 1) return onHost(MULTI_REPO_REASON);
  // @arch:AC-55: an ssh remote has only its own login, so a stored account cannot run there.
  if (input.account !== undefined && input.account !== DEFAULT_ACCOUNT) {
    return onHost(`${core} account '${input.account}' has its own login, so the ssh remote cannot use it`);
  }
  const remote = input.remotes?.[remoteName];
  if (remote === undefined) return onHost(`ssh: remote '${remoteName}' is not in remotes`);
  // D822: the remote docker image ships opencode v1 and v2 only; a direct remote has the four ssh cores.
  const supported = remote.mode === 'docker'
    ? (SSH_DOCKER_CORES as readonly string[]).includes(core)
    : (SSH_CORES as readonly string[]).includes(core);
  if (!supported) {
    return onHost(remote.mode === 'docker' ? `${core}: ssh docker mode supports only opencode, opencode2` : `${core}: ssh backend unsupported`);
  }
  const status = input.ssh?.[remoteName];
  if (status === undefined) return onHost(`ssh remote ${remoteName} not checked`);
  if (!status.ok) return onHost(status.reason);
  return { core, backend: `ssh:${remoteName}`, ssh: { remote: remoteName, mode: remote.mode } };
}

/**
 * `claude: sbx · opencode: docker · agy: host (sbx backend unsupported)`. A
 * direct remote reads `prompted` and a docker remote reads `sandboxed`, because
 * that is what the launch does there (`arch:AC-67`).
 */
export function formatEffectiveBackends(rows: readonly EffectiveBackend[]): string {
  return rows
    .map((r) => {
      if (r.ssh !== undefined) return `${r.core}: ${r.ssh.mode === 'docker' ? 'sandboxed' : 'prompted'}`;
      return r.backend !== 'host' || r.reason === undefined || r.reason === HOST_SETTING_REASON ? `${r.core}: ${r.backend}` : `${r.core}: host (${r.reason})`;
    })
    .join(' · ');
}

/**
 * The backend setting one ticket launches with, given the session core's own
 * entry (`backendForCore`). The per-ticket override can only opt OUT to host; it
 * never selects a backend the project did not (arch:AC-32).
 */
export function ticketBackendSetting(
  project: AgentBackend | undefined,
  ticketOverride: 'host' | null | undefined,
): AgentBackend | undefined {
  return ticketOverride === 'host' ? 'host' : project;
}
