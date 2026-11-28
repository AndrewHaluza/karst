import {
  allowedBackends,
  backendForCore,
  parseSshBackend,
  sshAllowed,
  type AgentBackends,
  type CoreBackend as AgentBackend,
  type TicketBackend,
} from './backendChoices.js';
import { DOCKER_CORES, SBX_CORES, SSH_DOCKER_CORES } from './sandboxCores.js';
import type { RemoteDef } from '../manifest/types.js';

/** Result of a backend's preflight, reduced to what the UI needs. */
export type BackendStatus = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface EffectiveBackend {
  readonly core: string;
  readonly backend: AgentBackend;
  /** Why the core is on host; absent when it runs in its sandbox. */
  readonly reason?: string;
}

export interface EffectiveBackendInput {
  readonly backends: AgentBackends | undefined;
  readonly cores: readonly string[];
  readonly sbx: BackendStatus;
  readonly docker: BackendStatus;
}

const HOST_SETTING_REASON = 'agentBackends: host';

/**
 * Pure mirror of `resolveBackend`'s decision per core (arch:AC-31/AC-32): a core
 * the chosen backend cannot run, or a failed preflight, resolves to host with the
 * reason. Never picks a sandbox the preflight did not clear.
 */
export function deriveEffectiveBackends(input: EffectiveBackendInput): readonly EffectiveBackend[] {
  return input.cores.map((core) => resolveCore(backendForCore(input.backends, core), core, input));
}

function resolveCore(setting: AgentBackend, core: string, input: EffectiveBackendInput): EffectiveBackend {
  const onHost = (reason: string): EffectiveBackend => ({ core, backend: 'host', reason });
  if (setting === 'host') return onHost(HOST_SETTING_REASON);
  const supported = setting === 'sbx' ? (SBX_CORES as readonly string[]).includes(core) : (DOCKER_CORES as readonly string[]).includes(core);
  if (!supported) return onHost(`${setting} backend unsupported`);
  const status = setting === 'sbx' ? input.sbx : input.docker;
  return status.ok ? { core, backend: setting } : onHost(status.reason);
}

/** `claude: sbx · opencode: docker · agy: host (sbx backend unsupported)`. */
export function formatEffectiveBackends(rows: readonly EffectiveBackend[]): string {
  return rows
    .map((r) => (r.backend !== 'host' || r.reason === undefined || r.reason === HOST_SETTING_REASON ? `${r.core}: ${r.backend}` : `${r.core}: host (${r.reason})`))
    .join(' · ');
}

/**
 * The backend one ticket launches with (T1417, arch:AC-32/AC-35): the ticket's
 * own override when it has one, else the project entry of the session core, else
 * host. The override may select ANY backend the core can use (`TicketBackend`),
 * so it also turns the sandbox feature ON for that ticket; whether the pair is
 * usable is a separate question (`ticketBackendUsable`).
 */
export function ticketBackendSetting(
  project: AgentBackend | undefined,
  ticketOverride: TicketBackend | null | undefined,
): AgentBackend | undefined {
  return ticketOverride ?? project;
}

/** Whether one ticket's stored backend can be used by the session core. */
export type TicketBackendUsability = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Whether `core` can actually run on `value` (T1417): `host` always; `sbx`/`docker`
 * only when `allowedBackends` lists it for the core; `ssh:<name>` only for an SSH
 * core (`sshAllowed`, never `agy`, arch:AC-26) naming a `remotes.<name>` that is
 * declared, and — for `mode: docker` — only the cores the remote image ships
 * (`SSH_DOCKER_CORES`, arch:AC-68). A value that is not declared in `karst.yml` is
 * REFUSED, never read as host: the launch fails closed with this reason
 * (arch:AC-31) instead of silently ignoring an override.
 */
export function ticketBackendUsable(
  core: string,
  value: TicketBackend,
  remotes: Readonly<Record<string, RemoteDef>> | undefined,
): TicketBackendUsability {
  if (value === 'host') return { ok: true };
  if (value === 'sbx' || value === 'docker') {
    return allowedBackends(core).includes(value) ? { ok: true } : { ok: false, reason: `${value} backend unsupported` };
  }
  const name = parseSshBackend(value);
  if (name === undefined) return { ok: false, reason: 'ssh: no remote named' };
  if (!sshAllowed(core)) return { ok: false, reason: 'ssh backend unsupported' };
  const remote = remotes?.[name];
  if (remote === undefined) return { ok: false, reason: `ssh: remote '${name}' is not in remotes` };
  if (remote.mode === 'docker' && !(SSH_DOCKER_CORES as readonly string[]).includes(core)) {
    return { ok: false, reason: `${core}: ssh docker mode supports only ${SSH_DOCKER_CORES.join(', ')}` };
  }
  return { ok: true };
}

/** The one full refusal text a launch and the ticket form both show (arch:AC-31). */
export function ticketBackendUnusableReason(core: string, value: TicketBackend, why: string): string {
  return `ticket backend ${value} not usable for ${core}: ${why}`;
}

/** The backend ONE launch or host step actually uses, and why it did not use the ticket override. */
export interface EffectiveTicketBackend {
  readonly backend: AgentBackend;
  /** The full refusal text when the override is unusable; the launch then runs prompted on the host (arch:AC-31). */
  readonly problem: string | null;
}

/**
 * The backend ONE launch or host step actually uses (T1417): the ticket override
 * when the session core can use it, else the project entry of the core, else
 * `host`. An override the core cannot use (the core changed later, or the remote
 * left `karst.yml`) fails closed to `host` with the full reason — an `ssh:` value
 * is never silently ignored (arch:AC-31).
 */
export function effectiveTicketBackend(
  core: string,
  project: AgentBackend | undefined,
  override: TicketBackend | null | undefined,
  remotes: Readonly<Record<string, RemoteDef>> | undefined,
): EffectiveTicketBackend {
  const problem = override === null || override === undefined ? null : ticketBackendProblem(core, override, remotes);
  if (problem !== null) return { backend: 'host', problem };
  return { backend: ticketBackendSetting(project, override) ?? 'host', problem: null };
}

/**
 * `null` when the ticket backend is usable, else the full refusal text. Callers
 * that only need "usable or the reason to show" use this one function, so the
 * wording can never drift between the launch and the form.
 */
export function ticketBackendProblem(
  core: string,
  value: TicketBackend,
  remotes: Readonly<Record<string, RemoteDef>> | undefined,
): string | null {
  const usable = ticketBackendUsable(core, value, remotes);
  return usable.ok ? null : ticketBackendUnusableReason(core, value, usable.reason);
}
