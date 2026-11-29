import type { MarkerStage } from '../../agent/markerStage.js';
import { NOT_IN_SANDBOX, renderSandboxMarkerInstruction, scrubHostCli } from '../../agent/sandboxInstructions.js';
import { assertNoSandboxResumeOnHost, SandboxResumeOnHostError } from '../../agent/sandboxResumeGuard.js';
import { renderDoneMarkerInstruction, renderGateOnlyInstruction } from '../../agent/workflowCommand.js';
import { join } from 'node:path';
import type { Store } from '../../store/db.js';
import { listAttachments } from '../../store/attachments.js';
import type { BridgePaths } from '../../agent/bridge/bridgeDir.js';
import { isMirrorName, mirrorFile, MIRROR_KEEP_LOGS, pruneMirror, pruneOldLogs } from '../../agent/bridge/mirror.js';
import type { LaunchBackend } from './sandboxSyncOps.js';
import { RUN_ON_HOST_ACTION } from './sandboxLaunchFailureOps.js';

/**
 * The sandbox-specific pieces of an interactive launch (arch:AC-34), kept out of
 * `extension.ts` (ops ratchet): the instruction that matches the runner, the
 * last-line scrub, and the host-resume guard.
 */

export interface LaunchMarkerInput {
  readonly backend: LaunchBackend;
  readonly stage: MarkerStage | null;
  readonly core: string;
  /** The host `stage <s> pass` command prefix (extension.ts composes it from the session's CLI tokens). */
  readonly stagePrefix: (stage: MarkerStage) => string;
  readonly ticketKey: string;
  readonly hasMcp: boolean;
}

/**
 * The done-marker instruction for this launch. A sandbox has no karst MCP server and no host CLI: it
 * finishes through the bridge's emit-marker (gate-only text when the stage has no marker or no bridge
 * is attached). A host launch keeps today's `stage <s> pass` command.
 */
export function launchMarkerInstruction(input: LaunchMarkerInput): string {
  if (input.backend.sandboxed) {
    return input.stage === null || input.backend.runDir === undefined
      ? renderGateOnlyInstruction()
      : renderSandboxMarkerInstruction({ runDir: input.backend.runDir, core: input.core, stage: input.stage });
  }
  return input.stage === null
    ? renderGateOnlyInstruction()
    : renderDoneMarkerInstruction(input.stagePrefix(input.stage), input.ticketKey, input.hasMcp ? input.stage : undefined);
}

/** Scrubs host-only commands from sandboxed seed text (identity for a host launch); logs when it fired. */
export function sandboxScrubber(sandboxed: boolean, log: (message: string) => void): (text: string | undefined) => string | undefined {
  return (text) => {
    if (!sandboxed || text === undefined) return text;
    const out = scrubHostCli(text);
    if (out.scrubbed > 0) log(`scrubbed ${out.scrubbed} host-only command(s) from the sandboxed seed`);
    return out.text;
  };
}

export const TOO_LARGE_NOTE = '(too large for the sandbox, not copied)';

export interface SandboxTextInput {
  /** The launch runs OFF the host (a sandbox or an ssh remote, `LaunchBackend.sandboxed`). */
  readonly sandboxed: boolean;
  readonly ticketId: number;
  readonly storageDir: string;
  /** Absent (or no `bridge`): nothing is reachable, so host paths are never emitted. */
  readonly runDir?: string | undefined;
  readonly bridge?: BridgePaths | undefined;
  readonly attachments: readonly { readonly storedName: string; readonly originalName: string }[];
  readonly log: (message: string) => void;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SPILL_POINTER = /run `karst context [^`]*` for the full state/g;

/**
 * Sandboxed text transform (arch:AC-34): mirrors the ticket's attachments into the bridge dir
 * once (add new, prune removed) and returns a `rewrite` that maps host attachment paths, host
 * gate-log paths (copied on demand, last N kept) and the spill pointer to the sandbox-visible
 * copies. Runs BEFORE `scrubHostCli`. A host launch gets the identity; the host never reads a copy back.
 */
export function sandboxTextTransform(input: SandboxTextInput): (text: string) => string {
  if (!input.sandboxed) return (text) => text;
  const { runDir, bridge } = input;
  const reachable = runDir !== undefined && bridge !== undefined;
  const attDir = join(input.storageDir, 'attachments', String(input.ticketId));
  const logDir = join(input.storageDir, 'artifacts', String(input.ticketId));
  const attState = new Map<string, boolean>(); // storedName -> copied
  if (reachable) {
    for (const a of input.attachments) {
      if (!isMirrorName(a.storedName)) continue;
      const out = mirrorFile(bridge, 'attachments', a.storedName, join(attDir, a.storedName));
      attState.set(a.storedName, out === 'copied');
      if (out !== 'copied') input.log(`attachment ${a.storedName} not mirrored into the sandbox (${out})`);
    }
    pruneMirror(bridge, 'attachments', new Set(attState.keys()));
  } else if (input.attachments.length > 0) input.log('WARN no bridge dir: attachment paths are not available in the sandbox');
  const attRef = (name: string): string => {
    if (!reachable) return NOT_IN_SANDBOX;
    const path = `${runDir}/attachments/${name}`;
    return attState.get(name) === false ? `${path} ${TOO_LARGE_NOTE}` : path;
  };
  const spilled = (field: string): string | undefined =>
    input.attachments.find((a) => a.originalName === `spilled-${field}.txt`)?.storedName;
  const attPath = new RegExp(`${escapeRe(attDir)}/([A-Za-z0-9_][A-Za-z0-9._-]*)`, 'g');
  const logPath = new RegExp(`${escapeRe(logDir)}/([A-Za-z0-9_][A-Za-z0-9._-]*)`, 'g');
  return (text) => {
    let out = text.replace(/(\[spilled to attachment shelf — (description|context brief)[^\]]*?)run `karst context [^`]*` for the full state/g,
      (_m, head: string, label: string) => {
        const name = spilled(label === 'description' ? 'description' : 'brief');
        return name !== undefined && reachable ? `${head}read ${attRef(name)} for the full text` : `${head}${NOT_IN_SANDBOX}`;
      });
    out = out.replace(SPILL_POINTER, NOT_IN_SANDBOX);
    out = out.replace(attPath, (_m, name: string) => attRef(name));
    const referenced = new Set<string>();
    out = out.replace(logPath, (_m, name: string) => {
      if (!reachable) { input.log('WARN no bridge dir: gate log path is not available in the sandbox'); return NOT_IN_SANDBOX; }
      const res = mirrorFile(bridge, 'logs', name, join(logDir, name));
      if (res === 'refused') { input.log(`WARN gate log ${name} not mirrored into the sandbox`); return NOT_IN_SANDBOX; }
      referenced.add(name);
      return res === 'copied' ? `${runDir}/logs/${name}` : `${runDir}/logs/${name} ${TOO_LARGE_NOTE}`;
    });
    if (reachable && referenced.size > 0) pruneOldLogs(bridge, MIRROR_KEEP_LOGS, referenced);
    return out;
  };
}

export interface SeedScrubInput {
  readonly sandboxed: boolean;
  readonly store: Store;
  readonly ticketId: number;
  readonly storageDir: string;
  readonly backend: LaunchBackend;
  readonly log: (message: string) => void;
}

/** Seed text pass: host paths rewritten to the mirrored copies FIRST, then host commands scrubbed (rule 4 would eat the spill pointer). */
export function sandboxSeedScrubber(input: SeedScrubInput): (text: string | undefined) => string | undefined {
  const rewrite = sandboxTextTransform({
    sandboxed: input.sandboxed, ticketId: input.ticketId, storageDir: input.storageDir, runDir: input.backend.runDir, bridge: input.backend.bridge,
    attachments: input.sandboxed ? listAttachments(input.store, input.ticketId) : [], log: input.log,
  });
  const scrub = sandboxScrubber(input.sandboxed, input.log);
  return (text) => (text === undefined ? text : scrub(rewrite(text)));
}

export interface ResumeGuardLaunch {
  readonly ticketId: number;
  readonly ticketLabel: string;
  readonly resumeId: string | undefined;
  /**
   * The kind of runner that would resume the id: a session id captured in a
   * sandbox or on an ssh remote exists only there, so only a HOST resume is
   * refused (`@arch:AC-39` (8)). Never derive this from `sandboxed`: a direct
   * ssh launch is off the host but not a sandbox.
   */
  readonly runner: 'host' | 'sbx' | 'docker' | 'ssh';
  readonly hasSandbox: () => Promise<boolean>;
  readonly warn: (message: string) => void;
}

/** A host launch never resumes a sandbox session id: it starts fresh (and says so). */
export async function guardLaunchResume(input: ResumeGuardLaunch): Promise<string | undefined> {
  if (input.resumeId === undefined) return undefined;
  try {
    assertNoSandboxResumeOnHost({
      ticketId: input.ticketId, resume: input.resumeId, runner: input.runner, hasSandbox: await input.hasSandbox(),
    });
    return input.resumeId;
  } catch (err) {
    if (!(err instanceof SandboxResumeOnHostError)) throw err;
    input.warn(`${input.ticketLabel} has a sandbox, but this launch runs on the host. A fresh host session starts instead of the sandbox session.`);
    return undefined;
  }
}

import { backendForCore } from '../../agent/backendChoices.js';
import { effectiveTicketBackend } from '../../agent/effectiveBackend.js';
import type { AgentBackends, TicketBackend } from '../../agent/backendChoices.js';
import type { RemoteDef } from '../../manifest/types.js';
export const HOST_FALLBACK_RETRY = 'Retry';
export const HOST_FALLBACK_HOST = 'Sync and remove sandbox, then run on host with a fresh session';

/** The choices of an account block on a sandbox backend; Cancel is the dismissal. 'Add a token' shows only for an account that can hold an sbx token (D651). */
export const ACCOUNT_BLOCK_DEFAULT = 'Start fresh under default for this ticket';
export const ACCOUNT_BLOCK_HOST = RUN_ON_HOST_ACTION;
export const ACCOUNT_BLOCK_TOKEN = 'Add a token';
const ACCOUNT_BLOCK_CHOICES: readonly string[] = [ACCOUNT_BLOCK_DEFAULT, ACCOUNT_BLOCK_HOST];

const HOST_REMOVE_CONFIRM = (label: string): string =>
  `The agent's sandbox commits for ${label} will be synced to the host branch and the sandbox removed; the agent then runs on the host WITHOUT the sandbox boundary, in a fresh session. Continue?`;

export interface HostFallbackInput<T extends { readonly sandboxed: boolean; readonly blocked?: { readonly kind: 'account'; readonly reason: string } }> {
  readonly ticketLabel: string;
  readonly launch: () => Promise<T>;
  /** The project/ticket asked for a sandbox backend. */
  readonly wantsSandbox: boolean;
  readonly hasSandbox: () => Promise<boolean>;
  readonly choose: (message: string, options: readonly string[]) => Promise<string | undefined>;
  /** The same choice as a MODAL: the account-block choice must stop the launch until answered. */
  readonly chooseModal: (message: string, options: readonly string[]) => Promise<string | undefined>;
  /** Modal naming the risk; true only on an explicit yes. */
  readonly confirmHost: (message: string) => Promise<boolean>;
  /** Sync (ff-only) then remove the sandbox; false when kept. */
  readonly removeSandbox: () => Promise<boolean>;
  /** An Autopilot round (arch:AC-31): never offer the host, never list sandboxes; a host backend is refused. */
  readonly failClosed?: boolean;
  /** A recovery relaunch: no modal, an account block is refused with its reason like an Autopilot round. */
  readonly refuseOnBlock?: boolean;
  /** The blocked account when it can hold an sbx token (a folder or managed claude account); absent hides 'Add a token'. */
  readonly tokenAccount?: () => string | undefined;
  /** The ticket's agent is live in this window: a new launch only reveals it, so no backend is resolved (a new sbx key would revoke the key the live agent runs on). */
  readonly reuseLive?: () => boolean;
}

export type HostFallbackResult<T> =
  | { readonly kind: 'launched'; readonly backend: T; readonly freshSession: boolean }
  | { readonly kind: 'cancelled' }
  /** The ticket's session is live: nothing was resolved and nothing ran. */
  | { readonly kind: 'reused' }
  /** The user chose a NEW session under the explicit `default` account: the caller relaunches with it; nothing ran. */
  | { readonly kind: 'restart-default' }
  /** The user chose 'Add a token': the caller opens Settings on that account's row; nothing ran. */
  | { readonly kind: 'add-token'; readonly account: string }
  /** `failClosed` and the backend came up on the host: no choice was offered, nothing was removed. */
  | { readonly kind: 'refused'; readonly reason: string };

export const FAIL_CLOSED_REASON = 'the sandbox backend is unavailable and auto-fix never runs on the host';

/** F14: a ticket with a sandbox never silently falls back to the host; the user picks Retry / host-after-removal / Cancel. */
export async function launchWithoutSilentHostFallback<T extends { readonly sandboxed: boolean; readonly blocked?: { readonly kind: 'account'; readonly reason: string } }>(input: HostFallbackInput<T>): Promise<HostFallbackResult<T>> {
  if (input.reuseLive?.()) return { kind: 'reused' };
  for (;;) {
    const backend = await input.launch();
    if (backend.sandboxed || !input.wantsSandbox) return { kind: 'launched', backend, freshSession: false };
    // An account block is never a silent host run, whether or not a sandbox exists (@arch:AC-55).
    if (backend.blocked) return accountBlockChoice(input, backend, backend.blocked.reason);
    // Checked BEFORE hasSandbox: a sandbox listing that fails must not let an auto round run on the host.
    if (input.failClosed) return { kind: 'refused', reason: FAIL_CLOSED_REASON };
    if (!(await input.hasSandbox())) return { kind: 'launched', backend, freshSession: false };
    const picked = await input.choose(
      `The sandbox backend for ${input.ticketLabel} is unavailable. The ticket has a sandbox with the work of the agent in it.`,
      [HOST_FALLBACK_RETRY, HOST_FALLBACK_HOST],
    );
    if (picked === HOST_FALLBACK_RETRY) continue;
    if (picked !== HOST_FALLBACK_HOST) return { kind: 'cancelled' };
    const ok = await input.confirmHost(HOST_REMOVE_CONFIRM(input.ticketLabel));
    if (!ok || !(await input.removeSandbox())) return { kind: 'cancelled' };
    return { kind: 'launched', backend: await input.launch(), freshSession: true };
  }
}

async function accountBlockChoice<T extends { readonly sandboxed: boolean }>(input: HostFallbackInput<T>, backend: T, reason: string): Promise<HostFallbackResult<T>> {
  if (input.failClosed || input.refuseOnBlock) return { kind: 'refused', reason: `${reason}; the launch never runs on the host unasked` };
  const tokenAccount = input.tokenAccount?.();
  const choices = tokenAccount === undefined ? ACCOUNT_BLOCK_CHOICES : [ACCOUNT_BLOCK_TOKEN, ...ACCOUNT_BLOCK_CHOICES];
  const picked = await input.chooseModal(`${input.ticketLabel} cannot start in its sandbox: ${reason}.`, choices);
  if (picked === ACCOUNT_BLOCK_TOKEN && tokenAccount !== undefined) return { kind: 'add-token', account: tokenAccount };
  if (picked === ACCOUNT_BLOCK_DEFAULT) return { kind: 'restart-default' };
  if (picked !== ACCOUNT_BLOCK_HOST) return { kind: 'cancelled' };
  // The existing host path (F14): a ticket with a sandbox syncs it to the host branch, removes it and starts a fresh host session.
  if (await input.hasSandbox()) {
    const ok = await input.confirmHost(HOST_REMOVE_CONFIRM(input.ticketLabel));
    if (!ok || !(await input.removeSandbox())) return { kind: 'cancelled' };
    return { kind: 'launched', backend: await input.launch(), freshSession: true };
  }
  const ok = await input.confirmHost(`${input.ticketLabel} will run on the host WITHOUT the sandbox boundary, under its own account. Continue?`);
  return ok ? { kind: 'launched', backend, freshSession: false } : { kind: 'cancelled' };
}

/**
 * The launch asks for a sandbox backend: a ticket-only override counts, and an override the core
 * cannot use does not (the launch fails closed to a prompted host run instead, T1417).
 */
export function wantsSandboxBackend(backends: AgentBackends | undefined, core: string, override: TicketBackend | null | undefined, remotes?: Readonly<Record<string, RemoteDef>>): boolean {
  return effectiveTicketBackend(core, backendForCore(backends, core), override, remotes).backend !== 'host';
}

/** The ticket resolves to the sbx backend (not host, not Docker, not ssh): only these launches take the host-memory gate. */
export function wantsSbxBackend(backends: AgentBackends | undefined, core: string, override: TicketBackend | null | undefined, remotes?: Readonly<Record<string, RemoteDef>>): boolean {
  return effectiveTicketBackend(core, backendForCore(backends, core), override, remotes).backend === 'sbx';
}

/** The two prompts of the host-fallback choice, over any `showWarningMessage`. */
export function hostFallbackPrompts(win: { showWarningMessage(message: string, ...items: any[]): PromiseLike<string | undefined> }) {
  return {
    choose: async (msg: string, opts: readonly string[]) => win.showWarningMessage(msg, ...opts),
    chooseModal: async (msg: string, opts: readonly string[]) => win.showWarningMessage(msg, { modal: true }, ...opts),
    confirmHost: async (msg: string) => (await win.showWarningMessage(msg, { modal: true }, ACCOUNT_BLOCK_HOST)) === ACCOUNT_BLOCK_HOST,
  };
}
