import type { BackendWant } from '../../agent/backendChoices.js';
import type { Manifest, OutputDef } from '../../manifest/types.js';
import type { BackendStatuses, SettingsState } from './state.js';
import type { SettingsProcessAssignmentView } from './processAssignmentViews.js';
import type { TicketList } from '../../integrations/ticketing.js';
import type { ModelCatalog } from '../../agent/modelCatalog.js';
import { normalizeSection, type SettingsSection } from './sections.js';
import type { ActionResultMessage } from '../../model/actionResult.js';
import { DEFAULT_ACCOUNT, isAccountCore, type AccountCore } from '../../agent/accounts/types.js';
import type { AccountsHostMessage, AccountsWebviewMessage, AccountSpecInput } from './accountsMessages.js';

/**
 * One partial write to the manifest's `quota:` block (Q4-SAVE).
 *
 * The Accounts tab saves its quota controls on change rather than through Save
 * Agents, so the patch names only what the user touched: an absent key is left
 * alone, `null` deletes it. The host validates the merged block with
 * `validateQuota` before writing.
 */
export interface QuotaPatch {
  readonly warnThresholdPct?: number | null;
  readonly claudeGlobalStatusline?: boolean;
  readonly claudeOauthUsageApi?: boolean;
}

/** Webview → host messages. The webview is untrusted; parse before use. */
export type SettingsWebviewMessage =
  /**
   * `section` scopes the write to one tab: the host overlays that tab's fields
   * onto the manifest on disk and leaves every other section alone. Absent means
   * "write the whole draft" — kept for callers that legitimately own all of it.
   */
  | { type: 'save'; manifest: Manifest; section?: SettingsSection }
  | { type: 'validate'; manifest: Manifest }
  /**
   * Recompute the inside-process-assignment row views (handoff §7) from the
   * DRAFT and reply with `process-assignment-views`. The draft is
   * webview-local, so the four validation states must be computed host-side
   * on demand — exactly the existing `validate`/`validation` round trip.
   */
  | { type: 'validate-process-assignments'; manifest: Manifest }
  | { type: 'install-approach'; id: string }
  | { type: 'uninstall-approach'; id: string }
  /**
   * The user's decision on an approach's pending output suggestions: the
   * accepted (possibly edited) entries. Anything not listed is rejected. Either
   * way the pending list is cleared; only `accepted` reaches karst.yml.
   */
  | { type: 'resolve-pending-outputs'; id: string; accepted: OutputDef[] }
  | { type: 'set-token' }
  | { type: 'clear-token' }
  /** Re-probe sbx/docker readiness; the host answers with `backend-status`. */
  | { type: 'check-backends'; want: BackendWant }
  /**
   * Ask (host-side, modal) and store the trust record for one declared ssh
   * remote (D553). An unconfirmed remote runs no ssh, so its status row offers
   * this confirm instead. The host re-probes on an accept and answers with
   * `backend-status`.
   */
  | { type: 'confirm-remote'; name: string }
  | { type: 'set-approach-enabled'; id: string; enabled: boolean }
  | { type: 'set-agent-enabled'; name: string; enabled: boolean }
  | { type: 'save-agent-file'; name: string; body: string }
  | { type: 'create-agent'; name: string }
  | { type: 'delete-agent'; name: string }
  | { type: 'request-state' }
  | { type: 'get-approach-command-body'; approachId: string; command: string }
  | { type: 'fetch-ticket-statuses'; listId: string; teamId?: string }
  | { type: 'fetch-ticket-lists'; teamId: string }
  | { type: 'browse-repo-path'; name: string }
  | { type: 'open-manifest' }
  /**
   * Save quota controls at once (Q4-SAVE): the Accounts tab's threshold and its
   * two opt-ins apply without going through Save Agents.
   */
  | { type: 'set-quota'; patch: QuotaPatch }
  /** Open the Token & usage panel on its Quota tab (US-30-QC). */
  | { type: 'open-quota' }
  /**
   * Reveal the effective prompt for a graph prompt identity (`karst-graph-planner`
   * / `karst-graph-node`). The identity is a closed set — the host resolves it
   * against the stable override registry and refuses anything else.
   */
  | { type: 'open-graph-prompt'; identity: string }
  /** Machine-local Accounts tab (D505): applies at once, never part of the manifest Save. */
  | AccountsWebviewMessage;

/** Host → webview messages. */
export type SettingsHostMessage =
  | { type: 'state'; state: SettingsState }
  /** Show the Agents page at this hash (`#agents/accounts/claude/<account>`); sent by the host to deep-link a row. */
  | { type: 'navigate'; hash: string }
  | { type: 'models'; models: ModelCatalog; modelCompatibility: ModelCatalog; recentModels: Record<string, string[]> }
  /** Fresh host-computed views for the inside-process assignment rows. */
  | { type: 'process-assignment-views'; rows: SettingsProcessAssignmentView[] }
  | { type: 'validation'; ok: boolean; error: string | null }
  | { type: 'error'; message: string }
  /** `section` echoes back which tab was committed, so the page can say so. */
  | { type: 'saved'; section?: SettingsSection }
  | { type: 'approach-command-body'; approachId: string; command: string; body: string }
  | { type: 'ticket-statuses'; statuses: string[] }
  | { type: 'ticket-statuses-error'; message: string }
  | { type: 'ticket-lists'; lists: TicketList[] }
  | { type: 'ticket-lists-error'; message: string }
  /**
   * Whether a ticketing token is stored, on its own message. Deliberately NOT a
   * `state` push: state carries the manifest and replaces the webview's draft,
   * so reporting the token that way discarded whatever the user had entered but
   * not yet saved — which, during first-time setup, is the provider itself.
   */
  | { type: 'token-state'; configured: boolean }
  /**
   * The quota patch landed on disk. Carries the patch, not a whole state push:
   * the reducer applies it to BOTH the draft and the baseline so an unrelated
   * Agents Save never clobbers the saved quota (Q4-SAVE).
   */
  | { type: 'quota-saved'; patch: QuotaPatch }
  /** Sandbox backend readiness (arch:AC-32), on its own message: probes can take seconds (docker build). */
  | { type: 'backend-status'; status: BackendStatuses }
  | { type: 'repo-path-picked'; name: string; path: string }
  | AccountsHostMessage
  | ActionResultMessage;

/**
 * The closed destructive-action taxonomy for the Settings view (UI-R10b).
 *
 * UI-R10b asks for "an explicit action taxonomy, not a broad keyword regex", and
 * NDL-126 §9.1 makes the taxonomy load-bearing for the React port: a `<Button>`
 * overload requires `variant="danger"` whenever its `action` is in this union, so
 * `tsc` — not a review — is the check that a destructive control got danger
 * treatment. Before this union existed the taxonomy was spread across the inline
 * script's `data-remove-*` attributes and `k-btn--danger` class strings, which is
 * exactly the shape a reviewer cannot enumerate.
 *
 * The members are the controls the vanilla view ALREADY renders with the shared
 * danger variant, so adding one is a mapping, not a redesign:
 *
 * - the two irreversible host mutations — `delete-agent` and `uninstall-approach`
 *   both post to the host and destroy something on disk;
 * - `discard-approach`, the approach drawer's Delete, which drops the definition
 *   from the manifest draft (a `save`, so it carries no dedicated message type —
 *   the draft-local members below are in the same position);
 * - the draft-local removes, which discard a preset, a repository service, a
 *   service port/binding/dependency/signal, a gate override, a gate override
 *   entry or a declared ssh remote. These never cross postMessage — they edit
 *   the draft in the webview — but they are irreversible discard controls and
 *   get the same treatment.
 *
 * `messages.destructive.test.ts` pins this list against the vanilla markup in
 * BOTH directions, so neither a new danger control nor a new irreversible message
 * type can land without a taxonomy decision.
 *
 * Deliberately NOT a member: `clear-token`. It destroys a stored credential, so
 * by the R10b definition it belongs here — but the vanilla view ships it as
 * `k-btn--secondary` (`webview.html` `clearTokenBtn`), and the phase 4 parity
 * gate compares Playwright baselines against the vanilla render. Re-treating it
 * would be a visible change smuggled into a migration that is explicitly
 * additive (NDL-126 §7 rollback), so it is left alone and the taxonomy pins that
 * exclusion. Closing it is a separate behavior change with its own baseline
 * update, not a React-porting step.
 */
export const DESTRUCTIVE_ACTIONS = [
  'delete-agent',
  'uninstall-approach',
  'discard-approach',
  'remove-preset',
  'remove-service',
  'remove-port',
  'remove-binding',
  'remove-dependency',
  'remove-signal',
  'remove-ship-exclude',
  'remove-gate',
  'remove-override',
  // A declared ssh remote (T1387/D825): a draft-local remove that also clears
  // every `agentBackends.<core> = ssh:<name>` choice, so a Save stays valid.
  'remove-remote',
] as const;

/** One member of the closed destructive taxonomy. */
export type DestructiveAction = (typeof DESTRUCTIVE_ACTIONS)[number];

/** Narrow an untrusted value to the taxonomy (a runtime guard, not the check). */
export function isDestructiveAction(value: unknown): value is DestructiveAction {
  return typeof value === 'string' && (DESTRUCTIVE_ACTIONS as readonly string[]).includes(value);
}

/**
 * Irreversible webview → host message types. Every entry MUST also appear in
 * `DESTRUCTIVE_ACTIONS`, which is what makes the taxonomy a drift detector
 * rather than a list: a new irreversible message type that skips the union is a
 * pinning-test failure, so it cannot ship with an unmarked danger control.
 *
 * Kept as its own literal union (rather than a `Extract<>` over the message
 * union) so the pinning test can assert it stays a SUBSET of both unions — i.e.
 * the two directions are checked, not one.
 */
export const DESTRUCTIVE_MESSAGE_TYPES = ['delete-agent', 'uninstall-approach'] as const;

/**
 * The host-side effects a settings panel can trigger.
 *
 * Every method's return type is widened from `() => void` to
 * `() => void | Promise<void>` (§ `docs/ui/DESIGN-SYSTEM.md` §5.3, UI-R13) — a
 * TYPE WIDENING, so every existing implementation still satisfies it. The
 * single dispatch seam in `panel.ts` awaits whatever comes back and reports the
 * real terminal outcome as `action-result`; a method that keeps returning
 * `void` keeps its exact current semantics (an immediate ack).
 */
export interface SettingsActions {
  /** Persist the draft; `section` narrows the write to that tab's fields. */
  save(manifest: Manifest, section?: SettingsSection): void | Promise<void>;
  validate(manifest: Manifest): void | Promise<void>;
  /** Post host-computed process-assignment row views for the draft (handoff §7). */
  validateProcessAssignments(manifest: Manifest): void | Promise<void>;
  installApproach(id: string): void | Promise<void>;
  uninstallApproach(id: string): void | Promise<void>;
  /** Apply the user's accept/edit/reject of an approach's pending output suggestions. */
  resolvePendingOutputs(id: string, accepted: OutputDef[]): void | Promise<void>;
  /** Prompt (host-side) for and store the ClickUp token. Token never crosses the webview. */
  setToken(): void | Promise<void>;
  /** Clear the stored ClickUp token. */
  clearToken(): void | Promise<void>;
  checkBackends(want: BackendWant): void | Promise<void>;
  /** Confirm one declared ssh remote (D553) and re-probe on an accept. */
  confirmRemote(name: string): void | Promise<void>;
  /** Flip an approach's `enabled` flag in the manifest and persist. */
  setApproachEnabled(id: string, enabled: boolean): void | Promise<void>;
  /** Flip an agent's `enabled` flag (manifest `agents[name]`) and persist. */
  setAgentEnabled(name: string, enabled: boolean): void | Promise<void>;
  /** Write an agent file's full body (create or overwrite). */
  saveAgentFile(name: string, body: string): void | Promise<void>;
  /** Create a new agent file from a starter template. */
  createAgent(name: string): void | Promise<void>;
  /** Remove an agent file. */
  deleteAgent(name: string): void | Promise<void>;
  requestState(): void | Promise<void>;
  /** Read a command's markdown body (native command file or generated orchestrator). */
  getApproachCommandBody(approachId: string, command: string): void | Promise<void>;
  /**
   * Load the provider's status names for the settings draft's list. Takes the
   * ids from the DRAFT (not the saved manifest) so Refresh works before Save.
   */
  fetchTicketStatuses(listId: string, teamId?: string): void | Promise<void>;
  /** Load the workspace's lists for the settings List picker, from the draft's
   *  teamId (so Refresh works before Save). */
  fetchTicketLists(teamId: string): void | Promise<void>;
  /** Open a native folder picker for a repository's repoPath. */
  browseRepoPath(name: string): void | Promise<void>;
  /** Open this window's karst.yml in an editor (`karst.openManifest`). */
  openManifest(): void | Promise<void>;
  /** Save one quota patch at once (Q4-SAVE), without Save Agents. */
  setQuota(patch: QuotaPatch): void | Promise<void>;
  /** Open the Token & usage panel on its Quota tab (US-30-QC). */
  openQuota(): void | Promise<void>;
  /** Reveal the effective prompt file for a graph prompt identity. */
  openGraphPrompt(identity: string): void | Promise<void>;
  /** One Accounts-tab message (D505); the host replies with `accounts-*` messages. */
  accounts(message: AccountsWebviewMessage): void | Promise<void>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Narrow an untrusted webview message. Guards only the ENVELOPE — that `manifest`
 * is an object for save/validate. Full manifest validation is `validateManifest`
 * downstream, so a well-formed envelope with a bad manifest still reaches the
 * host (which reports the validation error), while junk shapes are dropped here.
 */
export function parseSettingsMessage(raw: unknown): SettingsWebviewMessage | null {
  if (!isRecord(raw)) return null;
  const str = (k: string): boolean => typeof raw[k] === 'string' && (raw[k] as string).length > 0;

  switch (raw.type) {
    case 'save': {
      if (!isRecord(raw.manifest)) return null;
      // An unrecognized section is DROPPED, never downgraded to a whole-manifest
      // save — widening the write is the failure mode this scoping exists to stop.
      const section = normalizeSection(raw.section);
      if (raw.section !== undefined && section === undefined) return null;
      return {
        type: 'save',
        manifest: raw.manifest as unknown as Manifest,
        ...(section !== undefined ? { section } : {}),
      };
    }
    case 'validate':
      return isRecord(raw.manifest) ? { type: 'validate', manifest: raw.manifest as unknown as Manifest } : null;
    case 'validate-process-assignments':
      return isRecord(raw.manifest)
        ? { type: 'validate-process-assignments', manifest: raw.manifest as unknown as Manifest }
        : null;
    case 'install-approach':
      return str('id') ? { type: 'install-approach', id: raw.id as string } : null;
    case 'uninstall-approach':
      return str('id') ? { type: 'uninstall-approach', id: raw.id as string } : null;
    case 'resolve-pending-outputs':
      return str('id') && Array.isArray(raw.accepted)
        ? { type: 'resolve-pending-outputs', id: raw.id as string, accepted: raw.accepted as OutputDef[] }
        : null;
    case 'set-token':
      return { type: 'set-token' };
    case 'clear-token':
      return { type: 'clear-token' };
    case 'check-backends':
      return typeof raw.want === 'object' && raw.want !== null
        && typeof (raw.want as BackendWant).sbx === 'boolean' && typeof (raw.want as BackendWant).docker === 'boolean'
        ? { type: 'check-backends', want: { sbx: (raw.want as BackendWant).sbx, docker: (raw.want as BackendWant).docker, ssh: (raw.want as BackendWant).ssh === true } }
        : null;
    case 'confirm-remote':
      return str('name') ? { type: 'confirm-remote', name: raw.name as string } : null;
    case 'set-approach-enabled':
      return str('id') && typeof raw.enabled === 'boolean'
        ? { type: 'set-approach-enabled', id: raw.id as string, enabled: raw.enabled }
        : null;
    case 'set-agent-enabled':
      return str('name') && typeof raw.enabled === 'boolean'
        ? { type: 'set-agent-enabled', name: raw.name as string, enabled: raw.enabled }
        : null;
    case 'save-agent-file':
      return str('name') && typeof raw.body === 'string'
        ? { type: 'save-agent-file', name: raw.name as string, body: raw.body }
        : null;
    case 'create-agent':
      return str('name') ? { type: 'create-agent', name: raw.name as string } : null;
    case 'delete-agent':
      return str('name') ? { type: 'delete-agent', name: raw.name as string } : null;
    case 'request-state':
      return { type: 'request-state' };
    case 'get-approach-command-body':
      return str('approachId') && str('command')
        ? { type: 'get-approach-command-body', approachId: raw.approachId as string, command: raw.command as string }
        : null;
    case 'fetch-ticket-statuses': {
      if (!str('listId')) return null;
      if (raw.teamId !== undefined && typeof raw.teamId !== 'string') return null;
      return {
        type: 'fetch-ticket-statuses',
        listId: raw.listId as string,
        ...(raw.teamId ? { teamId: raw.teamId as string } : {}),
      };
    }
    case 'fetch-ticket-lists':
      return str('teamId') ? { type: 'fetch-ticket-lists', teamId: raw.teamId as string } : null;
    case 'browse-repo-path':
      return str('name') ? { type: 'browse-repo-path', name: raw.name as string } : null;
    case 'open-manifest':
      return { type: 'open-manifest' };
    case 'set-quota': {
      const patch = parseQuotaPatch(raw.patch);
      return patch === null ? null : { type: 'set-quota', patch };
    }
    case 'open-quota':
      return { type: 'open-quota' };
    case 'open-graph-prompt':
      return str('identity') ? { type: 'open-graph-prompt', identity: raw.identity as string } : null;
    default:
      return parseAccountsMessage(raw);
  }
}

/**
 * Route an untrusted webview message to the matching action; ignore junk.
 *
 * Returns whatever the matched action returns (`void` or a `Promise<void>`) so
 * the single dispatch seam in `panel.ts` can await it and report one terminal
 * `action-result`. An unparsed message returns `undefined` WITHOUT calling any
 * action — `panel.ts` uses `parseSettingsMessage` itself to tell "dispatched,
 * settled synchronously" apart from "never dispatched" before it decides
 * whether to report anything at all.
 */
export function routeSettingsAction(raw: unknown, actions: SettingsActions): void | Promise<void> {
  const msg = parseSettingsMessage(raw);
  if (!msg) return;
  switch (msg.type) {
    case 'save':
      return actions.save(msg.manifest, msg.section);
    case 'validate':
      return actions.validate(msg.manifest);
    case 'validate-process-assignments':
      return actions.validateProcessAssignments(msg.manifest);
    case 'install-approach':
      return actions.installApproach(msg.id);
    case 'uninstall-approach':
      return actions.uninstallApproach(msg.id);
    case 'resolve-pending-outputs':
      return actions.resolvePendingOutputs(msg.id, msg.accepted);
    case 'set-token':
      return actions.setToken();
    case 'clear-token':
      return actions.clearToken();
    case 'check-backends':
      return actions.checkBackends(msg.want);
    case 'confirm-remote':
      return actions.confirmRemote(msg.name);
    case 'set-approach-enabled':
      return actions.setApproachEnabled(msg.id, msg.enabled);
    case 'set-agent-enabled':
      return actions.setAgentEnabled(msg.name, msg.enabled);
    case 'save-agent-file':
      return actions.saveAgentFile(msg.name, msg.body);
    case 'create-agent':
      return actions.createAgent(msg.name);
    case 'delete-agent':
      return actions.deleteAgent(msg.name);
    case 'request-state':
      return actions.requestState();
    case 'get-approach-command-body':
      return actions.getApproachCommandBody(msg.approachId, msg.command);
    case 'fetch-ticket-statuses':
      return actions.fetchTicketStatuses(msg.listId, msg.teamId);
    case 'fetch-ticket-lists':
      return actions.fetchTicketLists(msg.teamId);
    case 'browse-repo-path':
      return actions.browseRepoPath(msg.name);
    case 'open-manifest':
      return actions.openManifest();
    case 'set-quota':
      return actions.setQuota(msg.patch);
    case 'open-quota':
      return actions.openQuota();
    case 'open-graph-prompt':
      return actions.openGraphPrompt(msg.identity);
    default:
      return actions.accounts(msg);
  }
}

/** The quota keys the Accounts tab can patch (kept in step with `validateQuota`). */
const QUOTA_PATCH_KEYS = ['warnThresholdPct', 'claudeGlobalStatusline', 'claudeOauthUsageApi'] as const;

/**
 * Narrow an untrusted `set-quota` patch.
 *
 * A patch is a CLOSED shape: at least one known key, no unknown keys. The
 * threshold is `null` (delete) or a whole number 1–100 — `0`, `101`, `1.5`,
 * `"90"` and `NaN` are dropped here rather than reaching `validateQuota`, so a
 * junk message never becomes a panel-level error for a control the user cannot
 * see. The two opt-ins are booleans when present.
 */
function parseQuotaPatch(raw: unknown): QuotaPatch | null {
  if (!isRecord(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length === 0) return null;
  if (keys.some((key) => !(QUOTA_PATCH_KEYS as readonly string[]).includes(key))) return null;
  const patch: { -readonly [K in keyof QuotaPatch]: QuotaPatch[K] } = {};
  if (Object.hasOwn(raw, 'warnThresholdPct')) {
    const value = raw.warnThresholdPct;
    const valid =
      value === null ||
      (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100);
    if (!valid) return null;
    patch.warnThresholdPct = value as number | null;
  }
  for (const key of ['claudeGlobalStatusline', 'claudeOauthUsageApi'] as const) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (typeof value !== 'boolean') return null;
    patch[key] = value;
  }
  return patch;
}

const ACCOUNT_NAME_MAX = 200;

function parseSpec(raw: unknown): AccountSpecInput | null {
  if (!isRecord(raw)) return null;
  const text = (k: string): string | undefined => (typeof raw[k] === 'string' && (raw[k] as string).length > 0 && (raw[k] as string).length <= 4096 ? (raw[k] as string) : undefined);
  if (raw.source === 'managed') return { source: 'managed' };
  if (raw.source === 'folder') {
    const dir = text('dir');
    return dir ? { source: 'folder', dir } : null;
  }
  if (raw.source === 'command') {
    const command = text('command');
    if (!command) return null;
    const args = raw.args;
    if (args !== undefined && !(Array.isArray(args) && args.every((a) => typeof a === 'string'))) return null;
    const dir = text('dir');
    return { source: 'command', command, ...(dir ? { dir } : {}), ...(args ? { args: args as string[] } : {}) };
  }
  return null;
}

/** Narrow an Accounts-tab message; a wrong core, name or shape is dropped. */
function parseAccountsMessage(raw: unknown): AccountsWebviewMessage | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === 'string' && raw.name.length > 0 && raw.name.length <= ACCOUNT_NAME_MAX ? raw.name : null;
  const core: AccountCore | null = isAccountCore(raw.core) ? raw.core : null;
  switch (raw.type) {
    case 'accounts-load':
      return { type: 'accounts-load' };
    case 'accounts-pick-folder':
      return { type: 'accounts-pick-folder' };
    case 'accounts-add': {
      const spec = parseSpec(raw.spec);
      return core && name && spec ? { type: 'accounts-add', core, name, spec } : null;
    }
    case 'accounts-import-alias': {
      const alias = typeof raw.alias === 'string' && raw.alias.length > 0 && raw.alias.length <= ACCOUNT_NAME_MAX ? raw.alias : null;
      if (!core || !alias) return null;
      if (raw.text !== undefined && (typeof raw.text !== 'string' || raw.text.length > 4096)) return null;
      return { type: 'accounts-import-alias', core, alias, ...(typeof raw.text === 'string' && raw.text ? { text: raw.text } : {}) };
    }
    case 'accounts-set-active':
      return core && name ? { type: 'accounts-set-active', core, name } : null;
    case 'accounts-set-machine-default':
      return core && name ? { type: 'accounts-set-machine-default', core, name } : null;
    case 'accounts-clear-project-choice':
      return core ? { type: 'accounts-clear-project-choice', core } : null;
    case 'accounts-delete':
      return core && name && typeof raw.removeFolder === 'boolean' ? { type: 'accounts-delete', core, name, removeFolder: raw.removeFolder } : null;
    case 'accounts-seed-items':
      return core && name ? { type: 'accounts-seed-items', core, name } : null;
    case 'accounts-login':
      return core && name ? { type: 'accounts-login', core, name } : null;
    case 'accounts-set-sbx-token':
    case 'accounts-remove-sbx-token':
      // Only a named Claude account can hold a token; the host also refuses a command account.
      return core === 'claude' && name && name !== DEFAULT_ACCOUNT ? { type: raw.type, core, name } : null;
    case 'accounts-copy-seed':
      return core && name && Array.isArray(raw.items) && raw.items.every((i) => typeof i === 'string')
        ? { type: 'accounts-copy-seed', core, name, items: raw.items as string[] }
        : null;
    default:
      return null;
  }
}
