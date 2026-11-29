import type { TicketFormState } from './state.js';
import type { ContextBrief, TicketSearchResult } from '../../integrations/ticketing.js';
import { isHttpUrl } from '../shared/url.js';
import { isKnownProvider } from '../../agent/registry.js';
import { parseTicketBackend, type TicketBackend } from '../../agent/backendChoices.js';
import { MAX_PASTE_BYTES } from '../../attachments/ingest.js';
import type { ActionResultMessage } from '../../model/actionResult.js';
import type { AnalysisPass } from '../../workflow/classify/runAnalysis.js';

/**
 * Ticket-form webview ↔ host message protocol (§ ticket form). The webview is a
 * trust boundary: `parseTicketFormMessage` validates every discriminant AND its
 * companion fields before anything reaches a host action (which may touch the
 * filesystem or spawn the agent). Mirrors dashboard/messages.ts.
 */

/** The form's live title/description, sent with an action that may mint a draft row. */
export interface FormDraft {
  readonly title: string;
  readonly description: string;
}

function parseDraft(v: unknown): FormDraft | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const d = v as Record<string, unknown>;
  return typeof d.title === 'string' && typeof d.description === 'string'
    ? { title: d.title, description: d.description }
    : undefined;
}

export interface TicketDraftFields {
  key: string;
  title: string;
  description: string;
  repos: string[];
  approach: string | null;
  agent: string | null;
  model: string | null;
  /** Per-ticket effort/variant override; null = inherit the manifest default. */
  effort?: string | null;
  /** Per-ticket agent-core override; null = inherit the manifest default. */
  agentProvider?: string | null;
  /** Per-ticket agent-preset name; null = inherit the manifest default preset. */
  agentPreset?: string | null;
  /**
   * Conventional-commit type for `{type}`. Named `ticketType`, not `type`,
   * because these fields are spread into messages whose own discriminant is
   * `type`. Null = inherit the manifest default.
   */
  ticketType: string | null;
  /**
   * Create-mode backend override (arch:AC-32/AC-35): any backend the session core
   * can use (`TicketBackend`), or '' for inherit. Absent = untouched.
   */
  agentBackend?: TicketBackend | '';
  /**
   * Analysis outputs. Present ONLY when the user edited the field since the last
   * analysis; absent = leave the stored value alone ('' clears it).
   */
  intent?: string;
  codePointers?: string;
  /**
   * Create-mode checkbox: when the ticket is persisted (submit or save), also
   * mint a task in the ticketing provider's list and bind it as `sourceRef`.
   * Absent/false = local ticket only. Only meaningful when the provider can
   * create (`clickup`); the host re-checks at the trust boundary.
   */
  createInProvider: boolean;
  /**
   * True when the Key field content is the title-derived preview, not text the
   * user typed or pasted (§ manual ticket creation). The webview computes this
   * as `!refTouched`. When true, the host re-resolves the key through
   * `generateTicketKey` at persist time so a same-titled manual ticket gets a
   * unique (suffixed) key instead of the previewed duplicate. Absent/false =
   * the key is user-owned and kept verbatim.
   */
  keyAutoDerived?: boolean;
  /**
   * Per-repository base-branch overrides, keyed by manifest repository name
   * (§ per-repo base branch). Absent/blank for a repo = follow the manifest
   * default. Only meaningful for a repo that is scoped (`repos`), but nothing
   * here enforces that — the host resolves it via `resolvePlannedBaseRef`.
   */
  baseRefs?: Record<string, string>;
}

/**
 * What `submit` carries beyond the persisted draft: the launch-only pull
 * switch. It is NOT a draft field — nothing about it is stored on the ticket —
 * because it decides only what THIS launch branches from. `save` launches
 * nothing, so it carries no switch.
 */
export interface SubmitFields extends TicketDraftFields {
  /**
   * Refresh each scoped repository's baseline branch from the remote before its
   * worktree is cut. Absent = ON: the default is to start from fresh code, and
   * only an explicit opt-out skips it (see `parseDraftFields`' caller).
   */
  pullBase?: boolean;
}

export type TicketFormMessage =
  | { type: 'fetch-source'; ref: string }
  // Search-as-you-type over the provider's list (the Key field's dropdown).
  // `status` is the active filter (provider-native name) or null for every
  // status. `query` may be blank — the provider resolves that to "no match".
  | { type: 'search-tickets'; query: string; status: string | null }
  // Load the provider's status names for the search filter (first dropdown
  // open). Distinct from search so the filter can load once and stay.
  | { type: 'search-statuses' }
  | { type: 'suggest-signals'; service: string }
  | { type: 'save-signals'; service: string; signals: string[] }
  | { type: 'set-repos'; repos: string[] }
  // Per-repo base-branch override (§ per-repo base branch). `baseRef` may be
  // blank (or whitespace-only) — that clears the override and falls back to
  // the manifest default; it is never a dead end because the field is free
  // text, not a closed vocabulary.
  | { type: 'set-base-ref'; repo: string; baseRef: string }
  | { type: 'set-approach'; id: string }
  | { type: 'set-agent'; id: string }
  // id may be '' — the "Inherit (settings)" choice, which clears the model.
  | { type: 'set-model'; id: string }
  // id may be '' — the "Inherit (settings)" choice, which clears the effort.
  | { type: 'set-effort'; id: string }
  // id may be '' — the "Inherit (settings)" choice, which clears the provider.
  | { type: 'set-provider'; id: string }
  // id may be '' — the "Inherit (settings)" choice, which clears the preset.
  | { type: 'set-preset'; id: string }
  // id may be '' — "Inherit (settings)", which clears the ticket's type.
  | { type: 'set-type'; id: string }
  | { type: 'set-backend'; id: TicketBackend | '' }
  | { type: 'analyze'; prompt: string; draft?: FormDraft }
  // D159: resolve an op (classify/suggest/…) usage-limit park from its error
  // notification — the same three actions the dashboard offers for a stage
  // block. `parkId` identifies the open `usage_limit_parks` row.
  | { type: 'usage-limit-park-pick'; parkId: number }
  | { type: 'usage-limit-park-retry'; parkId: number }
  | { type: 'usage-limit-park-dismiss'; parkId: number }
  // T1313 (@arch:AC-65): "Stop using pick" — end the carried pick on this park row.
  | { type: 'usage-limit-carry-stop'; parkId: number }
  // Open the native file picker. Carries nothing — the host owns the dialog, so
  // a crafted message can neither choose a path nor pre-fill one.
  | { type: 'attach-pick'; draft?: FormDraft }
  // Bytes pasted from the clipboard, base64-encoded (postMessage is JSON, so a
  // Buffer cannot cross it). Capped at both ends; see the parse guard.
  | { type: 'attach-bytes'; name: string; base64: string; draft?: FormDraft }
  | { type: 'detach-attachment'; id: number }
  // Drop one staged draft file from the review form; carries the stored name the state listed.
  | { type: 'unstage-attachment'; storedName: string }
  | { type: 'open-attachment'; id: number }
  // Copy one attachment of the LAST fetched brief into the ticket's attachments.
  // Carries an index, never a URL: the host resolves it against the brief it
  // fetched, so a crafted message cannot make it download an arbitrary host.
  | { type: 'attach-brief-attachment'; index: number; draft?: FormDraft }
  | { type: 'open-ticket-link'; url: string }
  // The approach picker's "Manage approaches…" row: opens the Settings panel.
  | { type: 'open-settings' }
  // Edit-mode button: create the provider task for a ticket with no source_ref
  // yet and bind it (the create-mode checkbox rides `submit`/`save` instead).
  | { type: 'create-provider-ticket' }
  | { type: 'retry-relation-writeback'; relationId: number }
  | { type: 'open-dependency'; ticketId: number }
  | ({ type: 'submit' } & TicketDraftFields & { pullBase: boolean })
  // Persists the ticket like `submit`, but never calls startTicket — no
  // worktrees, no agent launch. The "save without a run" path.
  | ({ type: 'save' } & TicketDraftFields)
  | { type: 'request-state' }
  // Cancel: discard the form and close the panel. The webview cannot dispose
  // its own panel — the host owns it — so this is the one message whose whole
  // job is to trigger the host's `ctx.close()`. `dirty` says the page holds
  // edits the user would lose (SET-54, Q13): the HOST then asks, and only a
  // confirmed "Discard" closes (@ui:UI-R33 — the confirmation stays host-side,
  // so a crafted page cannot skip the question and silently close).
  | { type: 'close-form'; dirty?: boolean };

/**
 * The busy vocabulary is a CLOSED union (UI-R16), not `string`: the host used to
 * post `what:'suggest'` against a webview `setBusy` switch that had no `'suggest'`
 * case, so the Suggest button's pending state was silently swallowed and never
 * rendered. Every member here has a matching case in the webview's `setBusy`;
 * `webview.test.ts` pins the two together so they cannot drift apart again.
 */
export type TicketFormBusyKind = 'fetch' | 'suggest' | 'submit' | 'analyze' | 'save' | 'provider-ticket';

/** Host → webview messages: state pushes + async results. */
export type TicketFormHostMessage =
  | { type: 'state'; state: TicketFormState }
  | { type: 'brief'; brief: ContextBrief }
  // The dropdown's search outcome, echoing the request so the page can drop a
  // stale reply (an earlier keystroke resolving after a newer one).
  | { type: 'ticket-search-results'; query: string; status: string | null; results: TicketSearchResult[] }
  // The provider's status names, for the search filter. Shown once loaded.
  | { type: 'ticket-search-statuses'; statuses: string[] }
  // A search or status-list failure, for the dropdown's own surface (the page
  // bucket `error` is for fetch/attach/host failures, not per-keystroke noise).
  | { type: 'ticket-search-error'; message: string }
  | { type: 'signals-suggested'; service: string; signals: string[] }
  | {
      type: 'analysis';
      prompt: string;
      approachId: string;
      repos: string[];
      reason: string;
      ticketType: string;
      intent: string | null;
      codePointers: string | null;
      warnings: AnalysisPass[];
    }
  // A provider task was created and bound to the ticket. `ref`/`url` let the
  // page say what happened without waiting for the next state push.
  | { type: 'provider-ticket-created'; ref: string; url: string | null }
  // The provider-task control's own failure surface: a clear inline error that
  // leaves the control retryable (the Karst ticket itself was already
  // persisted — a provider failure must never lose it).
  | { type: 'provider-ticket-error'; message: string }
  // SET-52: a FETCH failure belongs next to the Key field the user typed in,
  // not in the page-level bucket above the title. Its own discriminant, so the
  // page can place it where the action was taken instead of guessing from the
  // text of a generic error.
  | { type: 'fetch-error'; message: string }
  // D159: an error that is a usage-limit op park also carries the open park's
  // id, so the page can offer Pick agent/model… / Retry same / Dismiss.
  | { type: 'error'; message: string; usageLimitParkId?: number }
  // D159: a park was claimed/resolved — the page drops its action buttons.
  | { type: 'usage-limit-park-resolved' }
  /** The Save or Submit text reached the store; the webview drops it from its unsaved draft, whatever happens next. */
  | { type: 'draft-saved' }
  // D159: the agent/model picker was cancelled, so nothing was claimed — the
  // page must re-arm the buttons it disabled on click.
  | { type: 'usage-limit-park-cancelled' }
  | { type: 'busy'; what: TicketFormBusyKind; on: boolean }
  | ActionResultMessage;

/**
 * The host-side side-effects a ticket form can trigger.
 *
 * Every method's return type is widened from `() => void` to
 * `() => void | Promise<void>` (§ `docs/ui/DESIGN-SYSTEM.md` §5.3, UI-R13) — a
 * TYPE WIDENING, so every existing implementation still satisfies it. The single
 * dispatch seam in `panel.ts` reports the terminal outcome as `action-result`
 * ONLY for a request that carried a `requestId`; the several actions here that
 * already self-report via `busy`/`error` posts (fetch, suggest, analyze, submit,
 * save) keep doing exactly that — their messages carry no `requestId`, so
 * `reportAction` acks and says nothing further.
 */
export interface TicketFormActions {
  fetchSource: (ref: string) => void | Promise<void>;
  /**
   * Search the provider's list for tickets matching `query`, filtered to
   * `status` (null = every status). Replies with `ticket-search-results` or
   * `ticket-search-error`. Never throws: a failure is reported on the channel.
   */
  searchTickets: (query: string, status: string | null) => void | Promise<void>;
  /** Load the provider's status names; replies `ticket-search-statuses` or `ticket-search-error`. */
  searchStatuses: () => void | Promise<void>;
  suggestSignals: (service: string) => void | Promise<void>;
  saveSignals: (service: string, signals: string[]) => void | Promise<void>;
  setRepos: (repos: string[]) => void | Promise<void>;
  /**
   * Persist (or clear) a per-repo base-branch override. A blank `baseRef`
   * clears the override; a value equal to the manifest default is stored as
   * NOTHING (dropped), so the ticket keeps following the manifest afterwards.
   * Reports a shared-repoPath conflict (`assertSharedRepoBaseOverrides`)
   * through the form's existing `error` channel.
   */
  setBaseRef: (repo: string, baseRef: string) => void | Promise<void>;
  setApproach: (id: string) => void | Promise<void>;
  setAgent: (id: string) => void | Promise<void>;
  setModel: (id: string) => void | Promise<void>;
  setEffort: (id: string) => void | Promise<void>;
  setProvider: (id: string) => void | Promise<void>;
  /**
   * Persist (or clear) the per-ticket agent preset. A real preset governs, so
   * the action also clears the explicit core/model/effort (they win by
   * precedence); an empty id is "Inherit" and clears only the preset.
   */
  setPreset: (id: string) => void | Promise<void>;
  setType: (id: string) => void | Promise<void>;
  /** Any usable per-ticket backend, or `''` to inherit the project entry (T1417). */
  setBackend: (id: TicketBackend | '') => void | Promise<void>;
  analyze: (prompt: string, draft?: FormDraft) => void | Promise<void>;
  /** D159: pick an agent/model and re-run the parked op (the analysis). */
  usageLimitParkPick: (parkId: number) => void | Promise<void>;
  /** D159: re-run the parked op with the parked agent/model. */
  usageLimitParkRetry: (parkId: number) => void | Promise<void>;
  /** D159: resolve a parked op without re-running it. */
  usageLimitParkDismiss: (parkId: number) => void | Promise<void>;
  /** T1313: end this ticket's carried usage-limit pick now. */
  usageLimitCarryStop: (parkId: number) => void | Promise<void>;
  attachPick: (draft?: FormDraft) => Promise<void>;
  attachBytes: (name: string, base64: string, draft?: FormDraft) => Promise<void>;
  detachAttachment: (id: number) => Promise<void>;
  unstageAttachment: (storedName: string) => void;
  openAttachment: (id: number) => Promise<void>;
  attachBriefAttachment: (index: number, draft?: FormDraft) => Promise<void>;
  openTicketLink: (url: string) => void | Promise<void>;
  openSettings: () => void | Promise<void>;
  /**
   * Create the provider task for the bound ticket and bind its ref as
   * `sourceRef`. Only meaningful in edit mode on a ticket with no ref yet —
   * the create-mode checkbox rides `submit`/`save`. Never throws: replies with
   * `provider-ticket-created` or `provider-ticket-error` and stays retryable.
   */
  createProviderTicket: () => void | Promise<void>;
  openDependency: (ticketId: number) => void | Promise<void>;
  retryRelationWriteback: (relationId: number) => void | Promise<void>;
  submit: (input: SubmitFields) => void | Promise<void>;
  save: (input: TicketDraftFields) => void | Promise<void>;
  requestState: () => void | Promise<void>;
  /**
   * Cancel: discard the form and close the panel (ctx.close in panel.ts).
   * `dirty` = the page holds unsaved edits, so the host confirms the discard
   * first (SET-54, Q13, @ui:UI-R33).
   */
  closeForm: (dirty?: boolean) => void | Promise<void>;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/**
 * A positive integer row id. `typeof x === 'number'` is not enough: `1.5`, `NaN`
 * and `-1` all pass it and none is a row this store can hold.
 */
/** A content-addressed stored name: 16 hex digits and an extension. */
const STORED_NAME = /^[0-9a-f]{16}(?:\.[A-Za-z0-9]{1,16})?$/;

function isRowId(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

/**
 * Base64 expands 3 bytes to 4 characters, so a payload longer than this cannot
 * decode to something under the cap. Checking the ENCODED length means an
 * oversize paste is rejected before anything decodes it — the decode itself is
 * the allocation worth avoiding.
 */
const MAX_BASE64_CHARS = Math.ceil(MAX_PASTE_BYTES / 3) * 4;

/** Exact decoded size for a canonical-or-nearly-canonical base64 payload. */
function decodedBase64ByteLength(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Keep only string values from an untrusted `baseRefs` payload — never trust
 * the webview to have sent a well-formed record. A non-object (or absent)
 * input degrades to `{}` (no overrides), same as every other malformed-vs-
 * absent field in this parser.
 */
function parseBaseRefsMessage(v: unknown): Record<string, string> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(v as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

/** Validate the shared draft-persist fields (submit and save both carry these). */
function parseDraftFields(m: Record<string, unknown>): TicketDraftFields | null {
  const str = (k: string): boolean => typeof m[k] === 'string' && (m[k] as string).length > 0;
  // description may be empty; so may key — a blank key on a manual ticket
  // means "generate one at persist time" (see actions.ts persistDraft). The
  // field must still be PRESENT (a string), just not necessarily non-empty;
  // title must be present and non-empty. repos defaults to [] and
  // approach/agent to null when absent/malformed, so an older webview (or a
  // crafted message) degrades to "no scope" rather than being rejected.
  if (!(typeof m.key === 'string' && str('title') && typeof m.description === 'string')) {
    return null;
  }
  const repos = isStringArray(m.repos) ? m.repos : [];
  const approach = typeof m.approach === 'string' && m.approach.length > 0 ? m.approach : null;
  const agent = typeof m.agent === 'string' && m.agent.length > 0 ? m.agent : null;
  const model = typeof m.model === 'string' && m.model.length > 0 ? m.model : null;
  // Blank/invalid both degrade to null (inherit), same as an absent field — a
  // crafted or stale value must never reach the launch path.
  const effort = typeof m.effort === 'string' && m.effort.length > 0 ? m.effort : null;
  // Blank/invalid both degrade to null (inherit), same as an absent field — a
  // crafted or stale value must never reach resolveAdapter's provider lookup.
  const agentProvider =
    typeof m.agentProvider === 'string' && isKnownProvider(m.agentProvider) ? m.agentProvider : null;
  // A preset name is not a closed vocabulary here — the manifest owns the set,
  // and a dangling name degrades to "no preset" at resolution. Only the type is
  // checked; a malformed value is dropped like every other optional field.
  const agentPreset = typeof m['agentPreset'] === 'string' ? m['agentPreset'] : undefined;
  const ticketType =
    typeof m.ticketType === 'string' && m.ticketType.length > 0 ? m.ticketType : null;
  // The create-in-provider checkbox. Only an explicit `true` opts in: absent
  // or malformed reads as "local ticket only" — a stale page must never mint
  // an unrequested remote task (the host re-checks capability + binding too).
  const createInProvider = m.createInProvider === true;
  // '' is the inherit choice; anything else must be an accepted per-ticket backend.
  let agentBackend: TicketBackend | '' | undefined;
  if (m.agentBackend !== undefined) {
    if (m.agentBackend === '') agentBackend = '';
    else {
      const parsed = parseTicketBackend(m.agentBackend);
      if (parsed === null) return null;
      agentBackend = parsed;
    }
  }
  const intent = typeof m.intent === 'string' ? m.intent : undefined;
  const codePointers = typeof m.codePointers === 'string' ? m.codePointers : undefined;
  return {
    key: m.key as string,
    title: m.title as string,
    description: m.description as string,
    repos,
    approach,
    agent,
    model,
    effort,
    agentProvider,
    agentPreset,
    ticketType,
    ...(agentBackend !== undefined ? { agentBackend } : {}),
    createInProvider,
    ...(intent !== undefined ? { intent } : {}),
    ...(codePointers !== undefined ? { codePointers } : {}),
    keyAutoDerived: m.keyAutoDerived === true,
    baseRefs: parseBaseRefsMessage(m.baseRefs),
  };
}

/**
 * Narrow an untrusted webview message to an `TicketFormMessage`, validating the
 * discriminant and every companion field. Returns null for anything malformed so
 * a crafted message can't drive a host action with bad input.
 */
export function parseTicketFormMessage(raw: unknown): TicketFormMessage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const str = (k: string): boolean => typeof m[k] === 'string' && (m[k] as string).length > 0;

  switch (m.type) {
    case 'fetch-source':
      return str('ref') ? { type: 'fetch-source', ref: m.ref as string } : null;
    case 'search-tickets': {
      // query may be blank (the provider resolves it to "no match" without a
      // round trip); status must be a string or null. Query is capped so a
      // crafted page cannot send an unbounded string to a network call.
      if (typeof m.query !== 'string' || m.query.length > 200) return null;
      if (m.status !== null && typeof m.status !== 'string') return null;
      return { type: 'search-tickets', query: m.query, status: m.status };
    }
    case 'search-statuses':
      return { type: 'search-statuses' };
    case 'suggest-signals':
      return str('service') ? { type: 'suggest-signals', service: m.service as string } : null;
    case 'save-signals':
      return str('service') && isStringArray(m.signals)
        ? { type: 'save-signals', service: m.service as string, signals: m.signals }
        : null;
    case 'set-repos':
      return isStringArray(m.repos) ? { type: 'set-repos', repos: m.repos } : null;
    case 'set-base-ref': {
      // repo must be a non-empty string — a missing/blank repo can't target
      // any override. baseRef may be blank/whitespace-only: that's the "back
      // to the default" signal, coerced to '' here so the action never has to
      // re-trim an untrusted value.
      if (typeof m.repo !== 'string' || m.repo.length === 0) return null;
      const baseRef = typeof m.baseRef === 'string' ? m.baseRef.trim() : '';
      return { type: 'set-base-ref', repo: m.repo, baseRef };
    }
    case 'set-approach':
      return str('id') ? { type: 'set-approach', id: m.id as string } : null;
    case 'set-agent':
      return str('id') ? { type: 'set-agent', id: m.id as string } : null;
    case 'set-model':
      // id may be '' ("Inherit"); require the field to be a string, not non-empty.
      return typeof m.id === 'string' ? { type: 'set-model', id: m.id } : null;
    case 'set-effort':
      // id may be '' ("Inherit"); require a string — the effort vocabulary is
      // enforced against the live catalog by the store/launch path.
      return typeof m.id === 'string' ? { type: 'set-effort', id: m.id } : null;
    case 'set-provider':
      // '' means "Inherit"; otherwise the id must be a known implemented provider —
      // this is a trust boundary, an unrecognized value must never reach resolveAdapter.
      return typeof m.id === 'string' && (m.id === '' || isKnownProvider(m.id))
        ? { type: 'set-provider', id: m.id }
        : null;
    case 'set-preset':
      // id may be '' ("Inherit"); require a string, not a non-empty one. The
      // manifest owns the preset vocabulary, so no closed-set check here.
      return typeof m.id === 'string' ? { type: 'set-preset', id: m.id } : null;
    case 'set-type':
      // id may be '' ("Inherit"); require a string, not a non-empty one. The
      // vocabulary itself is enforced by the store writer, the single authority.
      return typeof m.id === 'string' ? { type: 'set-type', id: m.id } : null;
    case 'set-backend': {
      // '' is the inherit choice; any other value must be an accepted backend.
      if (m.id === '') return { type: 'set-backend', id: '' };
      const backend = parseTicketBackend(m.id);
      return backend === null ? null : { type: 'set-backend', id: backend };
    }
    case 'analyze':
      // prompt may be empty (a fetched ticket with no typed prompt yet); the
      // host has the persisted brief to reason over in that case.
      return typeof m.prompt === 'string'
        ? { type: 'analyze', prompt: m.prompt, draft: parseDraft(m.draft) }
        : null;
    case 'usage-limit-park-pick':
      return isRowId(m.parkId) ? { type: 'usage-limit-park-pick', parkId: m.parkId } : null;
    case 'usage-limit-park-retry':
      return isRowId(m.parkId) ? { type: 'usage-limit-park-retry', parkId: m.parkId } : null;
    case 'usage-limit-park-dismiss':
      return isRowId(m.parkId) ? { type: 'usage-limit-park-dismiss', parkId: m.parkId } : null;
    case 'usage-limit-carry-stop':
      return isRowId(m.parkId) ? { type: 'usage-limit-carry-stop', parkId: m.parkId } : null;
    case 'attach-pick':
      return { type: 'attach-pick', draft: parseDraft(m.draft) };
    case 'attach-bytes': {
      // The name drives the whitelist check and the stored extension; the
      // payload is capped here as well as in the webview, because a webview
      // having checked something is not a reason for the host to skip it.
      if (typeof m.name !== 'string' || m.name.length === 0) return null;
      if (typeof m.base64 !== 'string' || m.base64.length === 0) return null;
      if (m.base64.length > MAX_BASE64_CHARS) return null;
      // Encoded length alone is not exact at the boundary: because the cap is
      // 1 mod 3, cap and cap+1 have the same base64 length and differ only in
      // padding. Keep the cheap character ceiling above, then inspect padding.
      if (decodedBase64ByteLength(m.base64) > MAX_PASTE_BYTES) return null;
      return { type: 'attach-bytes', name: m.name, base64: m.base64, draft: parseDraft(m.draft) };
    }
    case 'detach-attachment':
      return isRowId(m.id) ? { type: 'detach-attachment', id: m.id } : null;
    case 'unstage-attachment':
      return typeof m.storedName === 'string' && STORED_NAME.test(m.storedName)
        ? { type: 'unstage-attachment', storedName: m.storedName }
        : null;
    case 'open-attachment':
      return isRowId(m.id) ? { type: 'open-attachment', id: m.id } : null;
    case 'attach-brief-attachment':
      return typeof m.index === 'number' && Number.isInteger(m.index) && m.index >= 0
        ? { type: 'attach-brief-attachment', index: m.index, draft: parseDraft(m.draft) }
        : null;
    case 'open-settings':
      return { type: 'open-settings' };
    case 'open-ticket-link':
      // http(s) only — this drives vscode.env.openExternal, so a non-empty-string
      // check is not enough (a crafted file://, vscode:// or command: URI would
      // pass it). Same guard as the dashboard's; shared so they can't diverge.
      return isHttpUrl(m.url) ? { type: 'open-ticket-link', url: m.url } : null;
    case 'create-provider-ticket':
      return { type: 'create-provider-ticket' };
    case 'retry-relation-writeback':
      return isRowId(m.relationId) ? { type: 'retry-relation-writeback', relationId: m.relationId } : null;
    case 'open-dependency':
      return isRowId(m.ticketId) ? { type: 'open-dependency', ticketId: m.ticketId } : null;
    case 'submit': {
      const fields = parseDraftFields(m);
      // Default ON: only an explicit `false` opts out. An absent or non-boolean
      // value is not a choice, and reading one as "skip the pull" would let a
      // stale page (or a crafted message) silently branch off old code.
      return fields ? { type: 'submit', ...fields, pullBase: m.pullBase !== false } : null;
    }
    case 'save': {
      const fields = parseDraftFields(m);
      return fields ? { type: 'save', ...fields } : null;
    }
    case 'request-state':
      return { type: 'request-state' };
    case 'close-form':
      // Only a literal `true` is a dirty close: anything else (absent, a
      // string, a crafted object) reads as "the page says nothing changed",
      // which is the safe reading — the host closes without a question, and
      // never has to trust a page's claim that it is clean.
      return m.dirty === true ? { type: 'close-form', dirty: true } : { type: 'close-form' };
    default:
      return null;
  }
}

/**
 * Route an untrusted webview message to the matching action. Validated at this
 * boundary; unknown/malformed shapes are ignored so a stray message can't crash
 * the host.
 */
export function routeTicketFormAction(
  raw: unknown,
  actions: TicketFormActions,
): void | Promise<void> {
  const msg = parseTicketFormMessage(raw);
  if (!msg) return;
  switch (msg.type) {
    case 'fetch-source':
      actions.fetchSource(msg.ref);
      return;
    case 'search-tickets':
      actions.searchTickets(msg.query, msg.status);
      return;
    case 'search-statuses':
      actions.searchStatuses();
      return;
    case 'suggest-signals':
      actions.suggestSignals(msg.service);
      return;
    case 'save-signals':
      actions.saveSignals(msg.service, msg.signals);
      return;
    case 'set-repos':
      actions.setRepos(msg.repos);
      return;
    case 'set-base-ref':
      actions.setBaseRef(msg.repo, msg.baseRef);
      return;
    case 'set-approach':
      void actions.setApproach(msg.id);
      return;
    case 'set-agent':
      actions.setAgent(msg.id);
      return;
    case 'set-model':
      actions.setModel(msg.id);
      return;
    case 'set-effort':
      actions.setEffort(msg.id);
      return;
    case 'set-provider':
      actions.setProvider(msg.id);
      return;
    case 'set-preset':
      actions.setPreset(msg.id);
      return;
    case 'set-type':
      actions.setType(msg.id);
      return;
    case 'set-backend':
      // Returned, so the panel reports an async rejection (a store write after the probe) as ok:false.
      return actions.setBackend(msg.id);
    case 'analyze':
      actions.analyze(msg.prompt, msg.draft);
      return;
    case 'usage-limit-park-pick':
      void actions.usageLimitParkPick(msg.parkId);
      return;
    case 'usage-limit-park-retry':
      void actions.usageLimitParkRetry(msg.parkId);
      return;
    case 'usage-limit-park-dismiss':
      void actions.usageLimitParkDismiss(msg.parkId);
      return;
    case 'usage-limit-carry-stop':
      void actions.usageLimitCarryStop(msg.parkId);
      return;
    case 'attach-pick':
      return actions.attachPick(msg.draft);
    case 'attach-bytes':
      return actions.attachBytes(msg.name, msg.base64, msg.draft);
    case 'detach-attachment':
      return actions.detachAttachment(msg.id);
    case 'unstage-attachment':
      actions.unstageAttachment(msg.storedName);
      return;
    case 'open-attachment':
      return actions.openAttachment(msg.id);
    case 'attach-brief-attachment':
      return actions.attachBriefAttachment(msg.index, msg.draft);
    case 'open-ticket-link':
      actions.openTicketLink(msg.url);
      return;
    case 'open-settings':
      return actions.openSettings();
    case 'create-provider-ticket':
      // Fire-and-forget: the action self-reports via busy/provider-ticket-* posts.
      void actions.createProviderTicket();
      return;
    case 'retry-relation-writeback':
      void actions.retryRelationWriteback(msg.relationId);
      return;
    case 'open-dependency':
      void actions.openDependency(msg.ticketId);
      return;
    case 'submit': {
      // Fire-and-forget: `submit` reports its own outcome to the page (busy /
      // error / close), so the pump does not wait on the launch.
      // Spread the parsed draft: a hand-written field list once dropped intent,
      // codePointers and agentBackend, so an edit was accepted and never stored.
      const { type: _type, ...draft } = msg;
      void actions.submit(draft);
      return;
    }
    case 'save': {
      // Fire-and-forget, same as submit: `save` reports its own outcome via
      // busy/error posts.
      const { type: _type, ...draft } = msg;
      void actions.save(draft);
      return;
    }
    case 'request-state':
      actions.requestState();
      return;
    case 'close-form':
      // Awaitable: a dirty close opens the host's confirm dialog. The pump
      // already tolerates either shape (`void | Promise<void>`).
      return actions.closeForm(msg.dirty === true);
  }
}
