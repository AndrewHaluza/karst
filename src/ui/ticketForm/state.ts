import type { TicketFormPrefill } from './panel.js';
import { deriveBriefSource, type BriefSource } from '../../model/briefSource.js';
import type { Store } from '../../store/db.js';
import { getTicket, type Ticket } from '../../store/tickets.js';
import { getProposalForTicket } from '../../store/planningProposals.js';
import { formatId, formatTicketRef } from '../../model/entityId.js';
import { listAttachments } from '../../store/attachments.js';
import { attachmentPath } from '../../attachments/paths.js';
import type { AttachmentKind } from '../../attachments/kinds.js';
import type { Manifest, ApproachDef, TicketProvider, AgentProvider, AgentBackend, RemoteDef } from '../../manifest/types.js';
import { BACKEND_CORES, allowedBackends, parseTicketBackend, type TicketBackend } from '../../agent/backendChoices.js';
import { ticketBackendUsable } from '../../agent/effectiveBackend.js';
import { getPlacement } from '../../store/placement.js';
import { unclassifiedRepos, scoreRepos } from '../../workflow/classify/gate.js';
import type { PoolAgent } from '../../agents/pool.js';
import { modelsForProvider, type ModelOption } from '../../agent/models.js';
import { IMPLEMENTED_PROVIDERS, resolveProvider } from '../../agent/registry.js';
import { effectiveAgentPresetName, resolvePresetDefaults } from '../../agent/agentPresets.js';
import { describeGraphRoles, graphRoleView, type GraphRoleLine } from '../../approaches/graph/graphRoleView.js';
import { NO_TICKET_FIELDS } from '../../approaches/graph/profileResolver.js';
import { TICKET_TYPES } from '../../store/ticketTypes.js';
import { resolveTicketType } from '../../workflow/conventionContext.js';
import { buildStepper, type StepperCell } from '../../model/stepper.js';
import { providerTicketUrl } from '../../integrations/ticketUrl.js';
import { isRunnable } from '../../manifest/runnable.js';
import { resolveBaselineBranch } from '../../manifest/baselineBranch.js';
import {
  bundledModelCatalog,
  type ModelCatalog,
} from '../../agent/modelCatalog.js';
import { withBuiltInApproaches } from '../../approaches/withBuiltInApproaches.js';
import { buildBlockerLabel, list as listRelationViews, listRelations, listPendingWritebacks } from '../../store/ticketRelations.js';
import { subtaskParentBranch, type PlannedBaseTicket } from '../../workflow/baseRef.js';
import { ticketRefView, type TicketRefView } from '../shared/ticketRefView.js';
import type { TicketWithStages } from '../../store/tickets.js';
import { listActiveCarries } from '../../store/usageLimitParks.js';
import { carryTarget, formatCarryTime } from '../../workflow/carriedPick.js';

export const RELATION_LABEL: Record<string, string> = {
  'blocked-by': 'Waits on',
  'blocks': 'Unblocks',
  'parent': 'Parent',
  'child': 'Child',
  'related-to': 'Related',
  'parent-of': 'Parent of',
  'child-of': 'Child of',
  'duplicate-of': 'Duplicate of',
  'duplicated-by': 'Duplicated by',
};

export interface TicketFormRelation {
  id: number;
  kind: string;
  kindLabel?: string;
  ticketId: number | null;
  label: string;
  writebackError: string | null;
  /** Structured view the webview renders with safe DOM nodes (no HTML strings). */
  refView?: TicketRefView;
}

/**
 * Serializable state for the ticket form (§ ticket form). One surface serves
 * both create (no ticket yet) and edit (existing ticket) modes; the webview
 * renders from this and posts patches back. Everything is a plain value so it
 * crosses the postMessage boundary and survives a webview reload.
 */

/** One repo row: a repository, its signals, its classifier score, and selection. */
export interface RepoRow {
  /** Repository name. Field kept as `service` for the webview wire protocol. */
  service: string;
  signals: string[];
  score: number;
  /**
   * False when the repository declares no service. The picker still offers it —
   * this only drives the "worktree only, nothing starts" hint, so the user is
   * told rather than surprised.
   */
  runnable: boolean;
  /**
   * True when the repository's service runs a Docker image rather than a command
   * in the worktree. The picker labels it, because what `spin` will do to the
   * machine differs — a container is pulled, published on a port, and removed on
   * teardown — and a row that looked identical to a command service would hide
   * that.
   */
  docker: boolean;
  selected: boolean;
}

/**
 * One repo's base-branch picker row (§ per-repo base branch). Emitted for
 * EVERY manifest repository, not only selected ones: the webview owns
 * selection state locally (client-side `draft.repos`, same as `RepoRow`), so
 * it needs the row's default/candidates ready whenever the user selects it,
 * without a second host round trip for anything but the git listing itself.
 */
export interface RepoBaseRow {
  repo: string;
  /** Persisted override, or '' when the ticket has none (follows the effective default). */
  value: string;
  /** The effective default branch for this repo (parent branch for sub-tasks, manifest baseline for regular). */
  default: string;
  /** Optional label describing the default choice, e.g. 'parent branch: <branch> (default)'. */
  defaultLabel?: string;
  /** Where the effective base comes from: 'override' when value is set, else 'parent' (for sub-tasks) or 'manifest'. */
  source?: 'override' | 'parent' | 'manifest';
  /**
   * Local heads + `origin/*`, loaded lazily (empty until the row has been
   * selected at least once in this panel's life — see actions.ts `setRepos`).
   * Never a closed vocabulary: the input stays free text.
   */
  candidates: string[];
}

/**
 * An approach definition plus whether a matching package is already installed
 * on disk (§ Task E1). The install picker (Phase E) uses `installed` to decide
 * whether to offer "open" vs. "install".
 */
export type ApproachRow = ApproachDef & { installed: boolean };

/**
 * One attachment as the prompt strip renders it.
 *
 * `src` leaves this module as an absolute FILESYSTEM path, not a webview URI —
 * only a real `vscode.Webview` can mint one of those, and this module is
 * host-agnostic. The panel manager maps it at postMessage time via
 * `TicketFormPanel.toWebviewUri`. `id` is what the detach/open messages carry;
 * the stored name never crosses to the webview, because nothing there needs it.
 */
export interface AttachmentView {
  id: number;
  kind: AttachmentKind;
  /** The user's filename — often the only clue what a screenshot shows. */
  name: string;
  byteSize: number;
  src: string;
  /** A host-held draft file shown before the ticket exists; Save attaches it. */
  staged?: boolean;
  /** The file name inside the draft's host directory; what `unstage-attachment` carries. */
  storedName?: string;
}

export interface DesignConstraintsView {
  entries: { text: string; doc?: string }[];
  warnings: string[];
}

export type { BriefSource };

/** One declared `remotes.<name>` target as the backend picker needs it (T1417). */
export interface RemoteChoice {
  name: string;
  mode: 'direct' | 'docker';
}

/** The lock text while the ticket has a sandbox or a remote workspace (T1417). */
export const BACKEND_SANDBOX_LOCK = 'Remove the sandbox first (dashboard → Remove)';

/** The lock text while a session is open (the pre-existing lock). */
export const BACKEND_SESSION_LOCK = 'Changes apply on the next start.';

/** The backend values each core may use, built from the one usability rule (T1417). */
function allowedBackendsByCore(
  remotes: Readonly<Record<string, RemoteDef>> | undefined,
): Record<string, TicketBackend[]> {
  const declared = Object.entries(remotes ?? {});
  const out: Record<string, TicketBackend[]> = {};
  // Both spellings: the webview sees session-provider names (`antigravity`), the
  // manifest uses `agy`.
  for (const core of [...BACKEND_CORES, 'antigravity']) {
    const values = new Set<TicketBackend>(allowedBackends(core));
    for (const [name] of declared) {
      const value: TicketBackend = `ssh:${name}`;
      if (ticketBackendUsable(core, value, remotes).ok) values.add(value);
    }
    out[core] = [...values];
  }
  return out;
}

/** `remotes` as an ordered list (the manifest's own order). */
function remoteChoices(remotes: Readonly<Record<string, RemoteDef>> | undefined): RemoteChoice[] {
  return Object.entries(remotes ?? {}).map(([name, def]) => ({ name, mode: def.mode }));
}

/** Where a stored brief came from (the rule lives in `model/briefSource.ts`, shared with the dashboard drawer). */
function briefSourceOf(
  store: Store,
  ticket: Pick<Ticket, 'id' | 'sourceFetchedAt'>,
  provider: TicketProvider,
): BriefSource {
  const draft = getProposalForTicket(store, ticket.id);
  return deriveBriefSource(ticket, provider, draft?.status === 'accepted' ? draft.id : null);
}

export interface TicketFormState {
  mode: 'create' | 'edit';
  /** True while the page reviews a planning-proposal prefill that still has to report back. */
  prefilled?: boolean;
  /** Stored names of the draft files the user removed from a prefilled form; the webview saves them for a restore. */
  unstagedFiles?: string[];
  ticketId?: number;
  /**
   * Host-built id label for the page header: `T583 · KEY` for a ticket, `D88`
   * for a create page reviewing a planning draft. Absent on a blank create page.
   */
  refLabel?: string;
  /** Host-built `Sub-task of T12` when the ticket is (or will be) a sub-task; absent otherwise. */
  subtaskOf?: string;
  key: string;
  title: string;
  description: string;
  /** Board ref the ticket was (or will be) fetched from. */
  sourceRef: string;
  /**
   * Placeholder for the Key field, built by the host from `provider` (the host
   * supplies the fact, UI-R31): ClickUp ids look like `869e889uh`, every other
   * board like `PROJ-142`.
   */
  keyPlaceholder: string;
  /** Synthesized context brief, or null before a fetch. */
  brief: string | null;
  /** Where `brief` came from; drives the brief header label. */
  briefSource: BriefSource;
  /** ISO time of the last fetch (`tickets.source_fetched_at`), or null before one. */
  briefFetchedAt: string | null;
  /** Stored analysis intent (black-box test charter), or null before an analysis. */
  intent: string | null;
  /** Stored opt-in code pointers (unverified implementer hints), or null. */
  codePointers: string | null;
  /**
   * Read-only block of a planning draft under review: the design rules / prior
   * work it cites (an `@arch:` entry carries its doc file name) and the host's
   * check warnings. Absent for any other form.
   */
  designConstraints?: DesignConstraintsView;
  /**
   * Configured ticketing provider. Drives the "Fetches from …" indicator and
   * whether a fetch is even possible (`manual` has no board to fetch from).
   */
  provider: TicketProvider;
  /**
   * Whether the Key field acts as a search combobox over the provider's list:
   * the manifest toggle (default ON) AND a provider that can search (`clickup`
   * with a configured `listId` — there is no list to search without one). The
   * webview renders the plain key input otherwise.
   */
  ticketSearchEnabled: boolean;
  /**
   * Whether the provider can CREATE a task (`clickup`): drives the "Also create
   * in ClickUp" checkbox (create mode) and the "Create in ClickUp" button
   * (edit mode on a ticket with no `sourceRef` yet). Not gated on `listId` —
   * an unconfigured list must surface its clear inline error, not hide the
   * control that would say so.
   */
  canCreateProviderTicket: boolean;
  /** External board URL for the ticket, or null (manual/unfetched → no link). */
  ticketUrl: string | null;
  /** Services still lacking signal words — the classify gate targets these. */
  unclassified: string[];
  repos: RepoRow[];
  /** Per-repo base-branch picker rows (§ per-repo base branch), one per manifest repository. */
  repoBases: RepoBaseRow[];
  approaches: ApproachRow[];
  selectedApproach: string | null;
  /**
   * Host-side: true once the user has interacted with the approach picker in
   * this form session. Never cleared within the session. Gates the analyzer:
   * it may set the selection only when `!pickerTouched && approach === null`;
   * after a touch, later analysis is recommendation-only (design, Selection
   * and Enablement).
   */
  pickerTouched: boolean;
  /** Selectable single-subagent pool (§ single-subagent picker). */
  agents: PoolAgent[];
  /** Persisted (edit mode) or not-yet-chosen (create mode) agent name. */
  selectedAgent: string | null;
  /** The curated launch models offered in the picker. */
  models: ModelOption[];
  /**
   * Every provider's models, not just the current one's. The webview re-filters
   * the Model select LOCALLY when the agent core changes — in create mode the
   * host's set-provider is a no-op (no ticket to persist), so no state push
   * follows the pick and the flattened `models` list alone would leave the
   * previous core's models on screen. Same whole-catalog shape the settings
   * page carries for its General-tab picker.
   */
  modelCatalog: ModelCatalog;
  /**
   * The models most recently used per provider, newest first, capped at 5 —
   * the shared agent picker's "Last used" group (model/agentPicker.ts `recent`).
   * Read from the append-only `token_usage` ledger by the host, so the group
   * appears identically in the ticket form, Settings and the dashboard switch.
   */
  recentModels: Record<string, string[]>;
  /** Per-ticket model id; null = inherit the manifest default. */
  selectedModel: string | null;
  /** Manifest default model, for the "Inherit (settings: …)" label; null = none. */
  defaultModel: string | null;
  /** Per-ticket effort/variant override; null = inherit the manifest default. */
  selectedEffort: string | null;
  /** Manifest default effort, for the "Inherit (settings: …)" label; null = none. */
  defaultEffort: string | null;
  /** Implemented agent-core providers offered in the picker. */
  agentProviders: AgentProvider[];
  /** Per-ticket agent-core override; null = inherit the manifest default. */
  selectedAgentProvider: AgentProvider | null;
  /** Manifest's resolved default provider, for the "Inherit (settings: …)" label. */
  defaultAgentProvider: AgentProvider;
  /** Agent preset names defined in the manifest, sorted; offered by the preset select. */
  agentPresetNames: string[];
  /** The preset a ticket with no pick uses (active preset, else the deprecated default), for the Inherit label; null = none. */
  defaultAgentPreset: string | null;
  /** Per-ticket preset override; null = inherit `manifest.defaultAgentPreset`. */
  selectedAgentPreset: string | null;
  /** The manifest `agentBackends` map (empty when absent). The webview picks the entry of the session core (`backendForCore`) and shows the picker when any entry is a sandbox or any remote is declared. */
  agentBackends: Record<string, AgentBackend>;
  /** Every declared `remotes.<name>` target, in manifest order (T1417). */
  remotes: RemoteChoice[];
  /** The backend values the effective core may use: `host`, `sbx`/`docker`, each usable `ssh:<remote>` (T1417). */
  allowedBackends: Record<string, TicketBackend[]>;
  /**
   * Why the backend select is locked, or null when it is editable: the ticket
   * has a sandbox/remote workspace (`Remove the sandbox first …`), or a session
   * is open (`Changes apply on the next start.`).
   */
  backendLocked: string | null;
  /** Core each manifest preset resolves to for the implementation capability, by preset name. */
  presetCores: Record<string, AgentProvider>;
  /**
   * For each approach that declares a graph: the expert/worker/fast identities a
   * launch resolves, by preset name. The '' key is the Inherit row (the active
   * preset applies). Built by the shared graph role view, so the form shows
   * what a graph launch runs (AC-04). It previews the preset rungs only; a core
   * or model typed on the ticket is not folded in.
   */
  graphRoles: Record<string, Record<string, readonly GraphRoleLine[]>>;
  /** Per-ticket backend override (`TicketBackend`), or null = follow the project entry (T1417). */
  selectedBackend: TicketBackend | null;
  /** Conventional-commit types offered by the type picker. */
  ticketTypes: string[];
  /** Per-ticket type; null = inherit `conventions.defaultType`. */
  selectedType: string | null;
  /** The type a null selection resolves to, for the "Inherit (…)" label. */
  defaultType: string;
  /**
   * True when an interactive session terminal is already open for this ticket.
   * The model (and effort) picker locks while a session runs — the launch flag
   * is baked at spawn and can't switch mid-session. Always false in create mode.
   */
  sessionOpen: boolean;
  /**
   * Read-only workflow progress for the edit page (ordered by STAGE_KEYS). Empty
   * in create mode — there is no ticket yet, so no workflow to show.
   */
  stepper: StepperCell[];
  /** Prompt attachments, oldest first. Empty in create mode (no ticket yet). */
  attachments: AttachmentView[];
  relations?: TicketFormRelation[];
  failedWritebacks?: number[];
  /**
   * T1313 (@arch:AC-65): the ticket's active carried usage-limit picks, newest
   * first, each with a host-built label. The form offers "Stop using pick".
   */
  activeCarries?: ActiveCarryView[];
}

export interface ActiveCarryView {
  parkId: number;
  label: string;
}

/** The ticket's active carries as the form shows them (host-built text, UI-R31). */
export function activeCarryViews(store: Store, ticketId: number, now: Date): ActiveCarryView[] {
  return listActiveCarries(store, ticketId, now).map((park) => ({
    parkId: park.id,
    label: `Stop using pick: ${carryTarget(park)} until ${formatCarryTime(park.carryUntil ?? '', now)} (parked on ${park.provider})`,
  }));
}

/**
 * Baseline default: the manifest-recommended approach (`recommended:true`),
 * falling back to the first configured, or null when none are configured. This
 * is the global default the radio starts on. The per-ticket AI suggestion
 * (`suggestApproach`, Phase D2) surfaces as a badge and can move the radio on an
 * explicit user click, but it does NOT override this global default silently.
 */
function defaultApproach(approaches: ApproachDef[]): string | null {
  if (approaches.length === 0) return null;
  const recommended = approaches.find((a) => a.recommended);
  return (recommended ?? approaches[0]!).id;
}

/**
 * Which approaches the ticket form offers to pick:
 * - A **built-in** approach (no `source`, e.g. `direct`, `single-subagent`)
 *   needs no install — always offered, marked `installed: true`.
 * - A **sourced** approach (git/npm) is offered only when its package is
 *   installed (id in `listInstalledIds()`); install lives in Settings.
 * A **disabled** approach (`enabled === false`) is never offered — the user
 * hid it from the create/edit flow without deleting it (Settings toggle).
 * Dropping sourced-but-uninstalled and disabled entries keeps the picker to
 * things that will actually launch, while never hiding the always-available
 * enabled built-ins.
 */
/** The graph role preview for every enabled approach that declares a graph. */
/** The `graphRoles` key for a ticket preset name that is not in the manifest (the webview mirrors it). */
const DANGLING_PRESET_KEY = '\u0000dangling';

function buildGraphRoles(
  manifest: Manifest,
  presetNames: readonly string[],
): Record<string, Record<string, readonly GraphRoleLine[]>> {
  const out: Record<string, Record<string, readonly GraphRoleLine[]>> = {};
  for (const approach of manifest.approaches ?? []) {
    if (approach.graph === undefined || approach.enabled === false) continue;
    const byPreset: Record<string, readonly GraphRoleLine[]> = {};
    // A ticket preset the manifest no longer has launches on the approach profile (AC-04:
    // the name still wins over the active preset, then resolves to no slot), so it gets its own entry.
    for (const key of ['', DANGLING_PRESET_KEY, ...presetNames]) {
      const ticket = { ...NO_TICKET_FIELDS, agentPreset: key === '' ? null : key };
      byPreset[key] = describeGraphRoles(graphRoleView(manifest, approach.graph, ticket));
    }
    out[approach.id] = byPreset;
  }
  return out;
}

function toApproachRows(approaches: ApproachDef[], listInstalledIds: () => string[]): ApproachRow[] {
  const installedIds = new Set(listInstalledIds());
  return approaches
    .filter((a) => a.enabled !== false)
    .filter((a) => a.source === undefined || installedIds.has(a.id))
    .map((a) => ({ ...a, installed: true }));
}

/**
 * Build ticket-form state. With no `ticketId` → a blank create-mode draft. With a
 * `ticketId` → edit mode seeded from the ticket's persisted ticket fields.
 * Throws if the ticket id is unknown (validated at the boundary).
 *
 * `listInstalledIds` is injected (not called via fs/vscode here) so this stays
 * pure/host-agnostic — the real host binds it to `listInstalled(approachesDir)`.
 * `listAgents` is likewise injected (real host binds it to `buildAgentPool`).
 */
export function buildTicketFormState(
  store: Store,
  manifest: Manifest,
  listInstalledIds: () => string[],
  listAgents: () => PoolAgent[],
  ticketId?: number,
  isSessionOpen: (ticketId: number) => boolean = () => false,
  modelCatalog: ModelCatalog = bundledModelCatalog(),
  /**
   * Global-storage root for attachment paths. Optional for the same reason
   * `buildTicketContext`'s is: with no root there is no absolute path to build,
   * so the strip renders nothing rather than a broken tile.
   */
  storageDir?: string,
  /**
   * Host-side picker-touch flag for this form session. Defaults false; the
   * panel owns the live value (set on any user picker interaction, never
   * cleared) and threads it through every state push.
   */
  pickerTouched = false,
  /**
   * The models most recently used per provider (newest first, ≤5) for the
   * shared picker's "Last used" group. Injected like `modelCatalog` — the host
   * computes it from the append-only token-usage ledger
   * (`store/tokenUsage.ts` `listRecentlyUsedModels`).
   */
  recentModels: Record<string, string[]> = {},
  /**
   * Base-branch candidates already fetched for a repo, keyed by `repoPath`
   * (not repo name — two manifest entries may share a path). Injected so this
   * module stays host-agnostic; the real host owns a per-panel cache, warmed
   * lazily by `actions.ts` `setRepos` the first time a row is selected — never
   * fetched for every manifest repository up front.
   */
  branchCandidates: Record<string, string[]> = {},
  /**
   * Sub-task parent ticket id when known at create time (e.g. from an approved
   * proposal prefill), so create mode resolves effective subtask defaults.
   */
  subtaskParentId?: number | null,
  /**
   * Whether a sandbox still exists for a ticket (host-side, async in reality).
   * `true` and `undefined` (unknown) both lock the backend select; only a proven
   * `false` (probe `absent`) unlocks it — fail closed, like `hasSandbox` (D826).
   */
  sandboxPresent: (ticketId: number) => boolean | undefined = () => undefined,
): TicketFormState {
  // The built-in overlay seam: the ticket form resolves packaged built-ins
  // ONLY through `withBuiltInApproaches` (design, Selection and Enablement).
  // A disabled built-in (`enabled: false` until Slice 3) is filtered out by
  // `toApproachRows` below, so it never appears in the picker or analyzer
  // candidates — presence in the manifest alone is not offerability.
  manifest = withBuiltInApproaches(manifest);
  const approaches = toApproachRows(manifest.approaches ?? [], listInstalledIds);
  const agents = listAgents();
  const unclassified = unclassifiedRepos(manifest);
  const provider: TicketProvider = manifest.ticketing?.provider ?? 'manual';
  // The Key field's example id follows the provider's own format (SET-62).
  // ClickUp ids are opaque 9-character strings; every other board is PROJ-142.
  const keyPlaceholder = provider === 'clickup' ? 'e.g. 869e889uh' : 'e.g. PROJ-142';
  const agentPresetNames = Object.keys(manifest.agentPresets ?? {}).sort();
  // Same resolution as the launch, so the form's backend label follows the core a preset would run.
  const presetCores = Object.fromEntries(
    agentPresetNames.map((name) => [name, resolvePresetDefaults(manifest, 'implementation', { ticketPreset: name }).provider]),
  ) as Record<string, AgentProvider>;
  const graphRoles = buildGraphRoles(manifest, agentPresetNames);
  // Search needs a provider that can search AND a list to search: the manifest
  // toggle defaults ON, but a clickup provider with no listId configured has
  // nothing to list. `manual` never qualifies.
  const ticketSearchEnabled =
    provider !== 'manual'
    && manifest.ticketing?.searchEnabled !== false
    && Boolean(manifest.ticketing?.listId);

  const repoEntries = Object.entries(manifest.repositories);
  /**
   * One row per repository — runnable or not. A repository with no service is
   * still fully selectable: it gets a worktree so the agent can edit it, which
   * is the whole point of scoping karst's own extension repo to a ticket.
   *
   * `scores` maps repo→classifier score (empty in create mode, before any ticket
   * text exists). Selection precedence: an explicit `selectedSet` wins; with no
   * explicit pick yet, auto-select a repository that scored a hit OR the lone
   * repository (a single-repo stack has no choice to make).
   */
  const soleRepo = repoEntries.length === 1;
  const makeRepos = (selectedSet: Set<string>, scores: Map<string, number>): RepoRow[] => {
    const hasExplicit = selectedSet.size > 0;
    return repoEntries.map(([name, def]) => {
      const score = scores.get(name) ?? 0;
      return {
        service: name,
        signals: def.signals ?? [],
        score,
        runnable: isRunnable(def),
        docker: def.service?.docker !== undefined,
        selected: hasExplicit ? selectedSet.has(name) : score > 0 || soleRepo,
      };
    });
  };

  const makeRepoBases = (
    baseRefs: Record<string, string>,
    subtaskTicket?: PlannedBaseTicket,
  ): RepoBaseRow[] =>
    repoEntries.map(([name, def]) => {
      const manifestDefault = resolveBaselineBranch(manifest, def);
      const parentBranch = subtaskTicket
        ? subtaskParentBranch(store, subtaskTicket, manifest, name)
        : null;
      const isSubtask = parentBranch !== null;
      const defaultBranch = isSubtask ? parentBranch : manifestDefault;
      const value = baseRefs[name] ?? '';
      const source: 'override' | 'parent' | 'manifest' =
        value !== '' ? 'override' : isSubtask ? 'parent' : 'manifest';
      const defaultLabel = isSubtask
        ? `parent branch: ${parentBranch} (default)`
        : undefined;

      const rawCandidates = branchCandidates[def.repoPath] ?? [];
      let candidates = [...rawCandidates];
      if (isSubtask && !candidates.includes(manifestDefault)) {
        candidates = [manifestDefault, ...candidates];
      }

      return {
        repo: name,
        value,
        default: defaultBranch,
        ...(defaultLabel ? { defaultLabel } : {}),
        source,
        candidates,
      };
    });

  if (ticketId === undefined) {
    const createDefaults = resolvePresetDefaults(manifest, 'implementation');
    const createSubtaskTicket = subtaskParentId != null ? { subtaskParentId } : undefined;
    return {
      mode: 'create',
      ...(subtaskParentId != null ? { subtaskOf: `Sub-task of ${formatId('ticket', subtaskParentId)}` } : {}),
      key: '',
      title: '',
      description: '',
      sourceRef: '',
      keyPlaceholder,
      brief: null,
      briefSource: { kind: 'manual' },
      briefFetchedAt: null,
      intent: null,
      codePointers: null,
      provider,
      ticketSearchEnabled,
      canCreateProviderTicket: provider === 'clickup',
      ticketUrl: null,
      unclassified,
      repos: makeRepos(new Set(), new Map()),
      repoBases: makeRepoBases({}, createSubtaskTicket),
      approaches,
      selectedApproach: defaultApproach(approaches),
      pickerTouched,
      agents,
      selectedAgent: null,
      models: [...modelsForProvider(createDefaults.provider, modelCatalog)],
      modelCatalog,
      recentModels,
      selectedModel: null,
      defaultModel: createDefaults.model ?? null,
      selectedEffort: null,
      defaultEffort: createDefaults.effort ?? null,
      agentProviders: [...IMPLEMENTED_PROVIDERS],
      selectedAgentProvider: null,
      defaultAgentProvider: createDefaults.provider,
      agentPresetNames,
      defaultAgentPreset: effectiveAgentPresetName(manifest) ?? null,
      graphRoles,
      selectedAgentPreset: null,
      agentBackends: { ...manifest.agentBackends },
      remotes: remoteChoices(manifest.remotes),
      allowedBackends: allowedBackendsByCore(manifest.remotes),
      backendLocked: null,
      presetCores,
      selectedBackend: null,
      ticketTypes: [...TICKET_TYPES],
      selectedType: null,
      defaultType: resolveTicketType({ type: null }, manifest.conventions),
      sessionOpen: false, // create mode has no ticket → nothing to lock
      stepper: [], // no ticket yet → no workflow to show
      attachments: [],
      relations: [],
      failedWritebacks: [],
    };
  }

  const ticket = getTicket(store, ticketId); // throws on unknown id
  const editDefaults = resolvePresetDefaults(manifest, 'implementation', {
    ticketPreset: ticket.agentPreset,
  });
  const selectedSet = new Set(ticket.selectedRepos);
  // Score against the ticket's persisted text so scored repos survive a webview
  // reload (the fetch action's in-memory scoring isn't re-run here).
  const scores = new Map(
    scoreRepos(manifest, {
      title: ticket.title ?? '',
      description: ticket.description ?? '',
      tags: [],
    }).map((r) => [r.repo, r.score]),
  );
  // The backend select locks while the ticket has a sandbox/remote workspace
  // (recorded placement not host, and the probe is not proven `absent`) and
  // while a session is open. The sandbox lock wins: the user must remove it first.
  const placement = getPlacement(store, ticketId);
  const sandboxLocked =
    placement !== null && placement.backend !== 'host' && sandboxPresent(ticketId) !== false;
  const backendLocked = sandboxLocked
    ? BACKEND_SANDBOX_LOCK
    : isSessionOpen(ticketId)
      ? BACKEND_SESSION_LOCK
      : null;
  return {
    mode: 'edit',
    ticketId,
    refLabel: formatTicketRef(ticket.id, ticket.key),
    ...(ticket.subtaskParentId !== null
      ? { subtaskOf: `Sub-task of ${formatId('ticket', ticket.subtaskParentId)}` }
      : {}),
    key: ticket.key ?? '',
    title: ticket.title ?? '',
    description: ticket.description ?? '',
    sourceRef: ticket.sourceRef ?? '',
    keyPlaceholder,
    brief: ticket.brief,
    briefSource: briefSourceOf(store, ticket, provider),
    briefFetchedAt: ticket.sourceFetchedAt,
    intent: ticket.intent,
    codePointers: ticket.codePointers,
    provider,
    ticketSearchEnabled,
    canCreateProviderTicket: provider === 'clickup',
    ticketUrl: providerTicketUrl(provider, ticket.sourceRef),
    unclassified,
    repos: makeRepos(selectedSet, scores),
    repoBases: makeRepoBases(ticket.baseRefs ?? {}, ticket),
    approaches,
    selectedApproach: ticket.approach ?? defaultApproach(approaches),
    pickerTouched,
    agents,
    selectedAgent: ticket.agent ?? null,
    models: [
      ...modelsForProvider(resolveProvider(ticket.agentProvider, editDefaults.provider), modelCatalog),
    ],
    modelCatalog,
    recentModels,
    selectedModel: ticket.model ?? null,
    defaultModel: editDefaults.model ?? null,
    selectedEffort: ticket.effort ?? null,
    defaultEffort: editDefaults.effort ?? null,
    agentProviders: [...IMPLEMENTED_PROVIDERS],
    selectedAgentProvider: ticket.agentProvider ?? null,
    defaultAgentProvider: editDefaults.provider,
    agentPresetNames,
    defaultAgentPreset: effectiveAgentPresetName(manifest) ?? null,
    graphRoles,
    selectedAgentPreset: ticket.agentPreset ?? null,
    agentBackends: { ...manifest.agentBackends },
    remotes: remoteChoices(manifest.remotes),
    allowedBackends: allowedBackendsByCore(manifest.remotes),
    backendLocked,
    presetCores,
    selectedBackend: parseTicketBackend(ticket.agentBackend),
    ticketTypes: [...TICKET_TYPES],
    selectedType: ticket.type ?? null,
    defaultType: resolveTicketType({ type: null }, manifest.conventions),
    sessionOpen: isSessionOpen(ticketId),
    stepper: buildStepper(ticket.stages),
    attachments:
      storageDir === undefined
        ? []
        : listAttachments(store, ticketId).map((a) => ({
            id: a.id,
            kind: a.kind,
            name: a.originalName,
            byteSize: a.byteSize,
            src: attachmentPath(storageDir, ticketId, a.storedName),
          })),
    relations: listRelationViews(store, ticketId).map((r) => {
      let key = '';
      let targetTicket: TicketWithStages | null = null;
      if (r.targetTicketId !== null) {
        try {
          targetTicket = getTicket(store, r.targetTicketId);
          key = targetTicket.key ?? '';
        } catch {
          key = '';
        }
      }
      const label = buildBlockerLabel(r.targetTicketId, key, r.targetRef, r.targetProposalId);
      const stored = listRelations(store, r.derived && r.targetTicketId !== null ? r.targetTicketId : ticketId).find((x) => x.id === r.id);
      const refView = targetTicket
        ? ticketRefView({ ticket: targetTicket })
        : r.targetProposalId !== null
          ? ticketRefView({ draftId: r.targetProposalId })
          : ticketRefView({ ref: label });
      const kindLabel = RELATION_LABEL[r.kind] ?? r.kind;
      return {
        id: r.id,
        kind: r.kind,
        kindLabel,
        ticketId: r.targetTicketId,
        label,
        writebackError: stored?.writebackError ?? null,
        refView,
      };
    }),
    failedWritebacks: listPendingWritebacks(store, ticketId).filter((r) => r.writebackState === 'failed').map((r) => r.id),
    activeCarries: activeCarryViews(store, ticketId, new Date()),
  };
}

type StagedRowSource = { name: string; kind: string; byteSize: number; storedName: string };

/** The attachment rows for draft files that are staged and not yet attached; their ids are negative. */
export function stagedAttachmentRows(staged: readonly StagedRowSource[]): AttachmentView[] {
  return staged.map((a, i) => ({
    id: -(i + 1),
    kind: a.kind as AttachmentKind,
    name: a.name,
    byteSize: a.byteSize,
    src: '',
    staged: true,
    storedName: a.storedName,
  }));
}

/** Overlay a proposal prefill on a built create-form state; picked bases stay overrides. */
export function applyPrefill(
  state: TicketFormState,
  p: Pick<TicketFormPrefill, 'title' | 'description' | 'summary' | 'repos' | 'baseRefs' | 'draftId' | 'attachments'>,
): TicketFormState {
  const want = new Set(p.repos);
  const baseRefs = p.baseRefs ?? {};
  return {
    ...state,
    ...(p.draftId !== undefined ? { refLabel: formatId('draft', p.draftId) } : {}),
    title: p.title,
    description: p.description,
    ...(p.attachments !== undefined
      ? {
          attachments: stagedAttachmentRows(p.attachments),
        }
      : {}),
    brief: p.summary || null,
    briefSource: p.draftId !== undefined ? { kind: 'draft', draftId: p.draftId } : { kind: 'manual' },
    repos: want.size ? state.repos.map((r) => ({ ...r, selected: want.has(r.service) })) : state.repos,
    repoBases: state.repoBases.map((rb) => {
      const override = baseRefs[rb.repo];
      if (override !== undefined) {
        return {
          ...rb,
          value: override,
          source: override !== '' ? 'override' : rb.source,
        };
      }
      return rb;
    }),
  };
}
