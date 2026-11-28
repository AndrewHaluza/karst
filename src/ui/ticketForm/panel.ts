import type { Store } from '../../store/db.js';
import type { RestoredPanel } from '../shared/restoredPanel.js';
import { deleteTicket, getTicket, ticketLabel, updateTicketFields } from '../../store/tickets.js';
import { listAttachments } from '../../store/attachments.js';
import type { Manifest } from '../../manifest/types.js';
import type { PoolAgent } from '../../agents/pool.js';
import type { LogError } from '../../logging/logger.js';
import { applyPrefill, buildTicketFormState, stagedAttachmentRows, type DesignConstraintsView, type TicketFormState } from './state.js';
import { join } from 'node:path';
import { draftAttachmentDir } from '../../planning/draftAttachments.js';
import { reapAttachments } from '../../attachments/reap.js';
import { appendConstraintsToBrief } from '../../planning/constraintBrief.js';
import {
  parseTicketFormMessage,
  routeTicketFormAction,
  type TicketFormActions,
  type TicketFormHostMessage,
} from './messages.js';
import {
  bundledModelCatalog,
  type ModelCatalog,
} from '../../agent/modelCatalog.js';
import { readRequestId, reportAction } from '../../model/actionResult.js';
import { compactTicketLabel } from '../../model/followUp.js';
import { tabTitle } from '../../model/tabTitle.js';

/**
 * The subset of a `vscode.WebviewPanel` the ticket-form manager touches. Modeled
 * as an interface so the manager stays host-agnostic and unit-testable without a
 * `vscode` module; the activation adapter supplies a real panel.
 */
export interface TicketFormPanel {
  reveal(): void;
  postMessage(message: TicketFormHostMessage): void;
  onDidReceiveMessage(handler: (message: unknown) => void | Promise<void>): void;
  /**
   * The panel gained or lost activation (real: `onDidChangeViewState`, reading
   * `e.webviewPanel.active`). `active` is true only when the user is actually
   * on this panel.
   */
  onDidChangeViewState(handler: (active: boolean) => void): void;
  /** Whether the user is on this panel now (real: `panel.active`). A restored tab can already be active. Absent → false. */
  isActive?(): boolean;
  onDidDispose(handler: () => void): void;
  /** Close the tab. Fires `onDidDispose`, which unregisters the panel here. */
  dispose(): void;
  /** Update the tab icon (real: `panel.iconPath = Uri.file(path)`). */
  setIcon(path: string): void;
  /** Update the tab title (real: `panel.title = title`). A restored tab keeps its old title until this runs. */
  setTitle?(title: string): void;
  /**
   * Convert an absolute filesystem path into a URI this webview may load.
   *
   * Required because only a real `vscode.Webview` can mint one (`asWebviewUri`),
   * while `state.ts` — which produces the paths — is host-agnostic and imports no
   * `vscode`. Same shape as `setIcon(path)`: the manager hands over a path, the
   * adapter knows what to do with it. Test fakes return the path unchanged.
   */
  toWebviewUri(path: string): string;
}

/** Factory the manager uses to mint panels (real: `createWebviewPanel`). */
export interface TicketFormPanelHost {
  createPanel(title: string): TicketFormPanel;
}

/**
 * Context handed to the actions factory: lets an action post results to its
 * webview, re-push fresh state, and know which ticket (edit) or none (create)
 * it is bound to.
 */
export interface TicketFormActionsCtx {
  post(message: TicketFormHostMessage): void;
  pushState(): void;
  /**
   * The bound ticket id, or undefined in create mode until a draft is persisted.
   * A getter (not a fixed value) so `bindTicket` can flip a create panel into
   * edit mode mid-life without re-opening it.
   */
  readonly ticketId?: number;
  readonly mode: 'create' | 'edit';
  /**
   * Host-side picker-touch flag: true once the user has interacted with the
   * approach picker in this form session, never cleared (design, Selection
   * and Enablement). Gates the analyzer's auto-apply — after a touch, later
   * analysis is recommendation-only. The analyzer's own persistence never
   * sets it.
   */
  readonly pickerTouched?: boolean;
  /**
   * The prefill's agent-authored summary, when this panel was opened to review
   * a planning proposal. The analyzer reads it as the brief before the panel has
   * bound a draft (a pure create page has no ticket yet); once bound, the same
   * text is persisted as the draft's `brief` and read from the store instead.
   */
  readonly prefillSummary?: string;
  /**
   * Title/description to seed a draft row minted on a prefilled review page
   * (undefined on a plain create panel, which keeps the placeholder).
   */
  readonly prefillSeed?: { title: string; description: string };
  /**
   * Persist-on-fetch hook: bind this (create) panel to a freshly-created draft
   * ticket. After this, `ticketId`/`mode` report edit mode and the next
   * `pushState` seeds from the draft. No-op semantics if already bound.
   *
   * Binding is NOT the user's save: a fetch/attach mints a draft and binds it
   * long before the user presses Save, so this must never be treated as
   * acceptance. Use `commitPrefill` for that.
   */
  bindTicket(id: number, opts?: { existing?: boolean }): void;
  /**
   * The user's explicit Save/Submit persisted this panel's ticket — the moment
   * a prefilled page's owner (a planning proposal) learns about it. Fires the
   * prefill's `onCreated` ONCE; a no-op for a panel with no prefill or one whose
   * ticket was never bound. Distinct from `bindTicket` so an earlier fetch or
   * attachment can bind a draft without silently accepting the proposal.
   * Rethrows a failed `onCreated`; the prefill then stays uncommitted so a later
   * commit retries it, and the caller must not start the ticket.
   */
  commitPrefill(): void;
  /** Host-held draft files the review form stages; Save (or the first manual ticket write) attaches them. */
  readonly stagedAttachments?: readonly StagedAttachment[];
  /** The draft the staged files belong to; their host directory is named by it. */
  readonly stagedDraftId?: number | undefined;
  /** Drop one staged file from the form (after it was attached, or when the user removes it). */
  unstage?(storedName: string): void;
  /**
   * Close this panel — the ticket-form surface is done with the ticket (submit
   * started it, and the dashboard takes over). Idempotent, and everything after
   * it (`post`/`pushState`) becomes a no-op so a late async action can't talk to
   * a disposed webview.
   */
  close(): void;
}

/** Builds the host-side actions for one panel, bound to its ctx. */
export type TicketFormActionsFactory = (ctx: TicketFormActionsCtx) => TicketFormActions;

/**
 * One ticket-form panel per key (§ ticket form). Edit mode keys by ticket id so
 * re-opening reveals rather than duplicates; create mode takes a fresh negative
 * sentinel key per open, since every create request means a new blank page.
 * State is pushed to the webview via postMessage; incoming messages route to
 * injected host actions.
 */
/** Initial values for a create page (a planning proposal under review). */
/** A host-held evidence file a planning draft carries; Review stages it and Save attaches it to the ticket. */
export interface StagedAttachment {
  /** The original file name; the ticket attachment keeps it. */
  name: string;
  /** The content-addressed file name inside the draft's host directory. */
  storedName: string;
  kind: string;
  byteSize: number;
  binding?: boolean;
}

export interface TicketFormPrefill {
  title: string;
  description: string;
  /**
   * The agent-authored proposal summary. Seeded into `brief` so the form's
   * Context brief drawer shows it during the review — the summary becomes the
   * ticket's brief, so the user must be able to see it before saving.
   */
  summary: string;
  repos: string[];
  /** The planning draft under review (`planning_proposals.id`); the page header shows it as `D<n>`. */
  draftId?: number;
  /** Design rules / prior work the draft cites; shown read-only and appended to the brief on bind. */
  constraints?: string[];
  /** `@arch:KEY` → doc file name, for the review chips. */
  constraintDocs?: Record<string, string>;
  /** Host check warnings on the draft; shown above the constraints, never copied into the brief. */
  warnings?: string[];
  /** Evidence files the draft carries, binding first; staged in the form until Save ingests them. */
  attachments?: readonly StagedAttachment[];
  /**
   * Sub-task parent ticket id when known at create time (e.g. from an approved
   * proposal prefill), so create mode resolves effective subtask defaults.
   */
  subtaskParentId?: number | null;
  /** Optional base branch overrides to prefill. */
  baseRefs?: Record<string, string>;
  /** Called once, when the user's save first creates the ticket. */
  onCreated(ticketId: number): void;
}

/** The review page's constraints block; undefined when the draft cites nothing and has no warnings. */
function designConstraintsView(p: TicketFormPrefill): DesignConstraintsView | undefined {
  const constraints = p.constraints ?? [];
  const warnings = p.warnings ?? [];
  if (constraints.length === 0 && warnings.length === 0) return undefined;
  const entries = constraints.map((text) => {
    const doc = p.constraintDocs?.[text];
    return doc ? { text, doc } : { text };
  });
  return { entries, warnings };
}

/** What the store says about a planning proposal: only `accepted` means the user saved its ticket. */
export interface ProposalOutcome {
  status: 'pending' | 'accepted' | 'discarded';
  ticketId: number | null;
}

/** The identity a ticket-form webview saves under `karstPanel`: a create form, or an edit form of one ticket. */
export type RestoredTicketFormIdentity =
  | { mode: 'create'; prefilled: boolean; draftId?: number; mintedTicketId?: number; unstagedFiles?: string[] }
  | { mode: 'edit'; ticketId: number };

const positiveInt = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);

/** The stored name of a draft file: a 16-hex content key and an extension. */
const STORED_NAME = /^[0-9a-f]{16}\.[a-z0-9]{1,16}$/;

/** The stored names in a saved `unstagedFiles` list; any other entry is dropped. */
const storedNames = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const names = v.filter((n): n is string => typeof n === 'string' && STORED_NAME.test(n));
  return names.length > 0 ? names : undefined;
};

/** Read the `karstPanel` identity of a restored ticket-form state; undefined when it is invalid. */
export function restoredTicketFormIdentity(state: unknown): RestoredTicketFormIdentity | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const identity = (state as { karstPanel?: unknown }).karstPanel;
  if (typeof identity !== 'object' || identity === null) return undefined;
  const { mode, ticketId } = identity as { mode?: unknown; ticketId?: unknown };
  if (mode === 'create') {
    const { prefilled, draftId, mintedTicketId, unstagedFiles } = identity as {
      prefilled?: unknown; draftId?: unknown; mintedTicketId?: unknown; unstagedFiles?: unknown;
    };
    const draft = positiveInt(draftId);
    const minted = positiveInt(mintedTicketId);
    const unstaged = storedNames(unstagedFiles);
    return {
      mode,
      prefilled: prefilled === true,
      ...(draft !== undefined ? { draftId: draft } : {}),
      ...(minted !== undefined ? { mintedTicketId: minted } : {}),
      ...(unstaged !== undefined ? { unstagedFiles: unstaged } : {}),
    };
  }
  if (mode === 'edit' && typeof ticketId === 'number' && Number.isInteger(ticketId) && ticketId > 0) {
    return { mode, ticketId };
  }
  return undefined;
}

export class TicketFormManager {
  private readonly panels = new Map<number, TicketFormPanel>();
  /** Live ticket binding for every edit or draft-bound create panel. */
  private readonly ticketByPanel = new Map<TicketFormPanel, number>();
  private readonly modelRefreshers = new Set<() => void>();
  /** Next unbound-create sentinel; decrements so create panels never collide. */
  private nextCreateKey = -1;
  /** Draft ids of the proposal review forms that are open. */
  private readonly openDrafts = new Set<number>();

  /**
   * `manifest` is a getter, not a fixed value, so each open (and each state push
   * after a signal write) reads a fresh manifest — the classify-gate reflects
   * signals just saved to disk.
   */
  constructor(
    private readonly store: Store,
    private readonly manifest: () => Manifest,
    private readonly host: TicketFormPanelHost,
    private readonly actionsFactory: TicketFormActionsFactory,
    /**
     * Returns the ids of approach packages currently installed on disk.
     * Injected so this manager stays host-agnostic (no fs/vscode import) —
     * the real host binds this to `listInstalled(approachesDir).map(id)`.
     * Defaults to "nothing installed" for callers that don't care.
     */
    private readonly listInstalledIds: () => string[] = () => [],
    /**
     * Returns the selectable single-subagent pool (§ single-subagent picker).
     * Injected so this manager stays host-agnostic — the real host binds this
     * to `buildAgentPool({...})`. Defaults to "no agents" for callers that
     * don't care.
     */
    private readonly listAgents: () => PoolAgent[] = () => [],
    /**
     * Whether an interactive session terminal is open for a ticket. Injected so
     * this manager stays host-agnostic — the real host binds it to
     * `SessionManager.isOpen`. Drives the model/effort picker lock (§ B1).
     * Defaults to "never open" for callers that don't care.
     */
    private readonly isSessionOpen: (ticketId: number) => boolean = () => false,
    /** Report a caught pump error to the Karst output channel. */
    private readonly logError: LogError = (m, e) => console.error(m, e),
    /**
     * Resolve a ticket → the file path of its status-tinted tab icon. Called on
     * open and on every state push, so an edit tab tracks the live glyph. An
     * unbound create panel has no ticket yet → no icon.
     */
    private readonly iconFor?: (ticketId: number) => string | undefined,
    /** Current launch-model catalog, refreshed independently of the manifest. */
    private readonly modelCatalog: () => ModelCatalog = bundledModelCatalog,
    /** Global storage root used to construct attachment paths for state pushes. */
    private readonly storageDir?: string,
    /**
     * Reports raw panel activation — including LOSING it — for the ticket the
     * panel is bound to, so the host can track which ticket's view is the
     * window's ACTIVE view (sidebar highlight). A create-mode panel reports
     * nothing until `bindTicket` gives it a ticket. Absent → no report.
     */
    private readonly onViewActivated?: (ticketId: number, active: boolean) => void,
    /**
     * The models most recently used per provider (newest first, ≤5) for the
     * shared picker's "Last used" group. Injected like `modelCatalog` — the
     * host computes it from the append-only token-usage ledger
     * (`store/tokenUsage.ts` `listRecentlyUsedModels`).
     */
    private readonly recentModels: () => Record<string, string[]> = () => ({}),
    /**
     * Base-branch candidates already fetched, keyed by `repoPath` (§ per-repo
     * base branch). A live getter over the SAME cache `buildTicketFormActions`
     * warms lazily (its `setRepos` populates it and calls `pushState`), so a
     * row's candidates appear on the very next state push after selection —
     * never fetched up front for every manifest repository.
     */
    private readonly branchCandidates: () => Record<string, string[]> = () => ({}),
    /** Called after an uncommitted minted draft row is discarded on close (sidebar refresh). */
    private readonly onDiscarded?: () => void,
    /** Debug sink for the silent close of a restored form that cannot be adopted. */
    private readonly debug: (message: string) => void = () => {},
    /**
     * Whether a sandbox still exists for a ticket (T1417), which locks the
     * backend select. Async and host-side; a rejected probe fails closed.
     */
    private readonly probeSandbox: (ticketId: number) => Promise<boolean> = async () => false,
  ) {}

  /**
   * Open a create-mode ticket form. Always a new page: an already-open
   * create panel carries a half-filled (or draft-bound) flow, so revealing it
   * would silently swallow the request for a blank one.
   */
  openCreate(prefill?: TicketFormPrefill): void {
    this.open(this.nextCreateKey--, 'create', undefined, prefill);
  }

  /** Open (or reveal) the edit-mode page for an existing ticket. */
  openEdit(ticketId: number): void {
    this.open(ticketId, 'edit', ticketId);
  }

  /**
   * Re-attach a form tab VS Code restored after a window reload. An edit form goes
   * back under its ticket id; a create form takes a fresh sentinel key. A missing or
   * archived ticket, a form already open for the key, or an invalid saved state
   * closes the tab silently. The unsaved draft stays in the webview's own state, so
   * the host does not read it. Returns whether the tab was adopted.
   */
  adopt(
    restored: RestoredPanel<TicketFormPanel>,
    state: unknown,
    exists: (ticketId: number) => boolean,
    proposalPrefill?: (draftId: number) => TicketFormPrefill | undefined,
    proposalOutcome?: (draftId: number) => ProposalOutcome | undefined,
  ): boolean {
    const identity = restoredTicketFormIdentity(state);
    if (!identity) {
      this.debug('[restore] karst.ticketForm: invalid saved state, tab closed');
      restored.dispose();
      return false;
    }
    if (identity.mode === 'create') {
      if (identity.prefilled) return this.adoptProposalForm(restored, identity, exists, proposalPrefill, proposalOutcome);
      this.open(this.nextCreateKey--, 'create', undefined, undefined, restored);
      return true;
    }
    if (this.panels.has(identity.ticketId)) {
      this.debug(`[restore] karst.ticketForm: form for ticket ${identity.ticketId} already open, tab closed`);
      restored.dispose();
      return false;
    }
    if (!exists(identity.ticketId)) {
      this.debug(`[restore] karst.ticketForm: ticket ${identity.ticketId} missing or archived, tab closed`);
      restored.dispose();
      return false;
    }
    this.open(identity.ticketId, 'edit', identity.ticketId, undefined, restored);
    return true;
  }

  /**
   * Re-attach a planning-proposal review form. The saved identity can be older than the
   * user's Save/Submit, so it never decides whether the form was committed: the proposal
   * row does (`accepted` is written by `onCreated` when the user saves). A committed form
   * restores as the edit form of its ticket, which restore never deletes. A pending
   * proposal rebuilds the prefill, so the form keeps its proposal link. Every path that
   * opens a form checks first that no form is open for the same row or the same draft.
   */
  private adoptProposalForm(
    restored: RestoredPanel<TicketFormPanel>,
    identity: Extract<RestoredTicketFormIdentity, { mode: 'create' }>,
    exists: (ticketId: number) => boolean,
    proposalPrefill?: (draftId: number) => TicketFormPrefill | undefined,
    proposalOutcome?: (draftId: number) => ProposalOutcome | undefined,
  ): boolean {
    const draftId = identity.draftId;
    const outcome = draftId !== undefined ? proposalOutcome?.(draftId) : undefined;
    const close = (why: string): false => {
      this.debug(`[restore] karst.ticketForm: ${why}, tab closed`);
      restored.dispose();
      return false;
    };
    if (outcome?.status === 'accepted') {
      if (outcome.ticketId === null) return close('accepted proposal has no ticket');
      return this.adopt(restored, { karstPanel: { mode: 'edit', ticketId: outcome.ticketId } }, exists);
    }
    const mintedId = identity.mintedTicketId !== undefined && exists(identity.mintedTicketId) ? identity.mintedTicketId : undefined;
    // Without a proposal verdict the row cannot be proven uncommitted, so it is kept as an edit form.
    if (outcome === undefined && mintedId !== undefined) {
      return this.adopt(restored, { karstPanel: { mode: 'edit', ticketId: mintedId } }, exists);
    }
    const prefill = outcome?.status === 'pending' && draftId !== undefined ? proposalPrefill?.(draftId) : undefined;
    if (!prefill) {
      // Restore never deletes a row: another form may have saved it since the reload. The row
      // stays as the edit form of its ticket, and the user decides what to do with it.
      if (mintedId !== undefined) return this.adopt(restored, { karstPanel: { mode: 'edit', ticketId: mintedId } }, exists);
      return close('proposal of the review form is gone');
    }
    if ((mintedId !== undefined && this.panels.has(mintedId)) || (draftId !== undefined && this.openDrafts.has(draftId))) {
      return close('form for this proposal already open');
    }
    this.open(this.nextCreateKey--, 'create', undefined, prefill, restored, mintedId, identity.unstagedFiles);
    return true;
  }

  private open(
    key: number,
    mode: 'create' | 'edit',
    ticketId?: number,
    prefill?: TicketFormPrefill,
    restored?: RestoredPanel<TicketFormPanel>,
    mintedTicketId?: number,
    unstagedFiles: readonly string[] = [],
  ): void {
    const existing = this.panels.get(key);
    if (existing) {
      existing.reveal();
      // Focus-taking, like the create path below: `onDidChangeViewState` fires
      // on changes, so the reveal that focused the panel must be reported here.
      if (ticketId !== undefined) this.onViewActivated?.(ticketId, true);
      return;
    }

    // Edit-mode tab title reads as the human ticket label (`key — title`), not
    // the internal SQL id — prefixed with the one-char follow-up marker when
    // the ticket is a follow-up (model/followUp.ts). `ticketId` is always
    // defined in edit mode.
    let title = 'New ticket';
    if (mode === 'edit') {
      const ticket = getTicket(this.store, ticketId!);
      title = tabTitle(compactTicketLabel(ticket, ticketLabel(ticket, this.manifest().ticketLabelTemplate)));
    }
    const panel = restored ? restored.wrap() : this.host.createPanel(title);
    // A restored tab still carries the title it had when the window closed.
    if (restored) panel.setTitle?.(title);
    this.panels.set(key, panel);
    if (prefill?.draftId !== undefined) this.openDrafts.add(prefill.draftId);
    if (ticketId !== undefined) this.ticketByPanel.set(panel, ticketId);

    // Mutable so persist-on-fetch can bind a create panel to its new draft
    // ticket without re-opening. `pushState`/`ctx` read this live.
    let boundId = ticketId;
    // Host-side picker-touch flag (design, Selection and Enablement): set when
    // the webview posts a user `set-approach`, never cleared for the life of
    // the panel, threaded into every state push and read by the analyzer via
    // ctx. The analyzer's own persistence path never touches this flag.
    let pickerTouched = false;
    // Flipped when the user's Save/Submit commits a prefilled page, so the
    // prefill's `onCreated` fires exactly once — and only on that explicit
    // action, never on a fetch/attach that merely bound a draft.
    let prefillCommitted = false;
    // Draft files the review form lists before the ticket exists. Save ingests them, then each leaves.
    // A form that opens on an existing ticket (a restored review) stages nothing: the stored ticket is the truth.
    // A restored form skips the files its minted ticket holds (same content key) and the files the
    // user removed before the reload. The host copies stay until the draft is accepted or discarded.
    let unstaged: readonly string[] = unstagedFiles;
    const held = new Set(mintedTicketId === undefined ? [] : listAttachments(this.store, mintedTicketId).map((r) => r.storedName));
    const kept = (f: StagedAttachment): boolean => !held.has(f.storedName) && !unstaged.includes(f.storedName);
    let staged: StagedAttachment[] = ticketId === undefined ? (prefill?.attachments ?? []).filter(kept) : [];
    // The row THIS prefilled panel minted (bind from unbound). Deleted on
    // dispose unless the user's Save/Submit committed it; a pre-existing row
    // (edit panel) is never recorded here.
    let mintedId: number | undefined;
    // Flipped by dispose (user-closed OR ctx.close). Gates every post so an
    // in-flight action resolving after the tab is gone is silently dropped.
    let disposed = false;
    // The panel's live activation, tracked so `bindTicket` can report a bound
    // create panel that is ALREADY the active view (creation fires no
    // `onDidChangeViewState`, so the flag is the only memory of it).
    let panelActive = false;
    // Mutable alongside `boundId`: a bound create panel is re-keyed to its
    // ticket id, and the dispose handler must drop the key it ended up under.
    let panelKey = key;
    // The async sandbox probe's latest answer. `undefined` = not known yet, which
    // the state builder treats as "has a sandbox" (fail closed, D826).
    let sandboxPresent: boolean | undefined;

    const pushState = (): void => {
      if (disposed) return;
      const built: TicketFormState = buildTicketFormState(
        this.store,
        this.manifest(),
        this.listInstalledIds,
        this.listAgents,
        boundId,
        this.isSessionOpen,
        this.modelCatalog(),
        this.storageDir,
        pickerTouched,
        this.recentModels(),
        this.branchCandidates(),
        prefill?.subtaskParentId,
        () => sandboxPresent,
      );
      // A prefilled create page shows the prefill only until it has a ticket;
      // from then on the stored ticket is the truth.
      // A bound form still lists the files that Save did not attach yet, after the real rows.
      const overlaid =
        prefill && boundId === undefined
          ? applyPrefill(built, { ...prefill, attachments: staged })
          : staged.length > 0
            ? { ...built, attachments: [...built.attachments, ...stagedAttachmentRows(staged)] }
            : built;
      const dc = prefill ? designConstraintsView(prefill) : undefined;
      // The webview saves this flag with its identity so a reload can tell a proposal review form apart.
      // The removed staged files ride along too, so a restored form does not stage them again.
      const flagged = prefill && !prefillCommitted
        ? { ...overlaid, prefilled: true, ...(unstaged.length > 0 ? { unstagedFiles: [...unstaged] } : {}) }
        : overlaid;
      const state = dc ? { ...flagged, designConstraints: dc } : flagged;
      // The state builder emits filesystem paths; only the panel can turn one
      // into a URI the webview is allowed to load. Mapped here, at the last
      // moment before the message leaves, so everything upstream stays
      // host-agnostic.
      const withWebviewUris: TicketFormState = {
        ...state,
        attachments: state.attachments.map((a) => ({
          ...a,
          src: a.staged === true && a.storedName !== undefined && this.storageDir !== undefined && prefill?.draftId !== undefined
            ? panel.toWebviewUri(join(draftAttachmentDir(this.storageDir, prefill.draftId), a.storedName))
            : panel.toWebviewUri(a.src),
        })),
      };
      panel.postMessage({ type: 'state', state: withWebviewUris });
      // Re-point the tab icon at the bound ticket's live glyph. A create panel
      // stays iconless until `bindTicket` gives it an id.
      const icon = boundId === undefined ? undefined : this.iconFor?.(boundId);
      if (icon) panel.setIcon(icon);
    };
    /**
     * Resolve the sandbox lock once for the current binding. The state builder
     * treats a missing answer as locked; when the probe proves `absent` the
     * next push unlocks the select. A rejected probe keeps the lock (fail closed).
     */
    const refreshSandboxLock = (): void => {
      if (boundId === undefined || disposed) return;
      const id = boundId;
      void this.probeSandbox(id)
        .then((present) => {
          if (disposed || boundId !== id || sandboxPresent === present) return;
          sandboxPresent = present;
          pushState();
        })
        .catch(() => {
          if (disposed || boundId !== id || sandboxPresent === true) return;
          sandboxPresent = true;
          pushState();
        });
    };
    const ctx: TicketFormActionsCtx = {
      post: (message) => {
        if (!disposed) panel.postMessage(message);
      },
      pushState,
      get ticketId() {
        return boundId;
      },
      get mode() {
        return boundId === undefined ? 'create' : 'edit';
      },
      /**
       * Host-side picker-touch flag, owned by this panel for its whole life
       * (design, Selection and Enablement). Set when the webview posts a user
       * `set-approach` — the ONLY way a user touches the picker — and never
       * cleared, so the analyzer's auto-pick is gated for the session.
       */
      get pickerTouched() {
        return pickerTouched;
      },
      get prefillSummary() {
        return prefill?.summary;
      },
      get prefillSeed() {
        return prefill ? { title: prefill.title, description: prefill.description } : undefined;
      },
      bindTicket: (id: number, opts?: { existing?: boolean }) => {
        // The row a restored form takes back is not this panel's own: restore never deletes it.
        // A row that already existed (`existing`) is never this panel's to delete either.
        if (prefill && boundId === undefined && id !== mintedTicketId && !opts?.existing) mintedId = id;
        boundId = id;
        this.ticketByPanel.set(panel, id);
        // A prefilled review page owns the proposal summary as the draft's
        // brief. Persist it on bind so `pushState` — which re-seeds from the
        // store once bound — and `analyze` (which reads the stored brief) keep
        // seeing it; the ephemeral `applyPrefill` overlay only shows while
        // unbound. Never clobber a brief the ticket already has (e.g. a
        // provider fetch).
        const seed = prefill ? appendConstraintsToBrief(prefill.summary, prefill.constraints ?? []) : '';
        if (prefill && seed.trim()) {
          const bound = getTicket(this.store, id);
          if (!bound.brief || !bound.brief.trim()) {
            updateTicketFields(this.store, id, { brief: seed });
          }
        }
        // Once bound, this panel IS the ticket's edit panel — re-key it so
        // `openEdit(id)` reveals it rather than opening a second one. If an
        // edit panel for that ticket already exists, leave the keys alone.
        if (panelKey !== id && !this.panels.has(id)) {
          this.panels.delete(panelKey);
          this.panels.set(id, panel);
          panelKey = id;
        }
        // A create panel bound mid-life is the ticket's ACTIVE view if it was
        // created focus-taking and the user never moved away — creation fires
        // no view-state event, so the tracked flag is the only way to know.
        if (panelActive) this.onViewActivated?.(id, true);
        // The backend lock now depends on this ticket's sandbox.
        refreshSandboxLock();
      },
      get stagedAttachments() {
        return staged;
      },
      get stagedDraftId() {
        return prefill?.draftId;
      },
      unstage: (storedName: string) => {
        staged = staged.filter((a) => a.storedName !== storedName);
        // The host copy stays: a Review closed without Save must not lose the draft's evidence.
        // The webview saves this list, so a restored form does not stage the file again.
        if (!unstaged.includes(storedName)) unstaged = [...unstaged, storedName];
      },
      commitPrefill: () => {
        // The user's own Save/Submit persisted this prefilled page — the ONLY
        // moment the prefill's owner learns the ticket (fires once). A fetch or
        // attachment that merely bound a draft does NOT reach here.
        if (!prefill || prefillCommitted || boundId === undefined) return;
        // A throwing owner leaves the prefill uncommitted: the link did not happen.
        prefill.onCreated(boundId);
        prefillCommitted = true;
        // Push now so the webview rewrites its saved identity as a committed ticket, not a proposal draft.
        pushState();
      },
      close: () => {
        if (disposed) return;
        panel.dispose();
      },
    };
    this.modelRefreshers.add(pushState);
    const actions = this.actionsFactory(ctx);

    panel.onDidReceiveMessage((raw) => {
      // Read the correlation id off the RAW message, before it is narrowed —
      // `parseTicketFormMessage` deliberately drops fields it does not model,
      // and that dropping is the trust boundary (see readRequestId's own doc).
      const requestId = readRequestId(raw);
      // An unparsed message posts NOTHING (UI-R13): no action ran, so there is
      // no terminal outcome to report.
      if (!parseTicketFormMessage(raw)) return;
      // A USER touched the approach picker. The analyzer's own persist path
      // calls `setApproach` host-side and never passes through this pump, so
      // this is the ONLY source of the touch flag — and once set, no later
      // analysis may auto-apply (design, Selection and Enablement).
      if ((raw as { type?: string }).type === 'set-approach') pickerTouched = true;
      void reportAction(requestId, (message) => ctx.post(message), () => {
        // The message pump must never die on one bad message — log it either
        // way, then rethrow so reportAction reports the real failure as
        // `ok:false` rather than a silent ack. Several actions here (fetch,
        // suggest, analyze, submit, save) already self-report their own
        // outcome via `busy`/`error` posts and carry no `requestId`, so this
        // legacy fallback only fires for a request that opted OUT of the new
        // `action-result` contract — preserving the pre-existing behaviour of
        // an unconditional `{type:'error'}` post for those.
        try {
          const result = routeTicketFormAction(raw, actions);
          if (result && typeof (result as PromiseLike<void>).then === 'function') {
            return (result as Promise<void>).catch((err: unknown) => {
              this.logError('karst: ticket-form action failed', err);
              if (requestId === undefined) {
                ctx.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
              }
              throw err;
            });
          }
          return result;
        } catch (err) {
          this.logError('karst: ticket-form action failed', err);
          if (requestId === undefined) {
            ctx.post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
          }
          throw err;
        }
      });
    });
    // Live `boundId` is read at report time: a create panel flipped into edit
    // mode via `bindTicket` becomes its ticket's edit view mid-life, and a
    // still-unbound create panel has no ticket to highlight.
    panel.onDidChangeViewState((active) => {
      panelActive = active;
      if (boundId !== undefined) this.onViewActivated?.(boundId, active);
    });
    panel.onDidDispose(() => {
      disposed = true;
      if (prefill && !prefillCommitted && mintedId !== undefined) this.discardMintedRow(mintedId);
      this.panels.delete(panelKey);
      if (prefill?.draftId !== undefined) this.openDrafts.delete(prefill.draftId);
      this.ticketByPanel.delete(panel);
      this.modelRefreshers.delete(pushState);
      // The ACTIVE view can be closed while focused; the dispose is the only
      // signal that the focus is gone, so report it exactly like a deactivation.
      if (boundId !== undefined) this.onViewActivated?.(boundId, false);
    });

    // A restored proposal form takes back the draft row it minted before the reload.
    if (mintedTicketId !== undefined) ctx.bindTicket(mintedTicketId);
    pushState();
    refreshSandboxLock();
    // Creation focuses the panel, and `onDidChangeViewState` fires on changes,
    // not on the initial activation — report it so the sidebar highlights it
    // (a create panel reports nothing until it has a ticket).
    // An adopted (restored) tab may be in the background: VS Code reports its
    // focus through onDidChangeViewState, so it claims nothing here.
    panelActive = restored === undefined ? true : panel.isActive?.() === true;
    if (panelActive && boundId !== undefined) this.onViewActivated?.(boundId, true);
  }

  /** Delete the draft row a proposal review form minted, with its attachment files; the sidebar refreshes. */
  private discardMintedRow(ticketId: number): void {
    try {
      deleteTicket(this.store, ticketId);
      // The rows are gone; remove the minted ticket's attachment files too.
      if (this.storageDir !== undefined) {
        void reapAttachments(this.storageDir, ticketId).catch((e: unknown) =>
          this.logError('karst: could not remove the discarded draft attachments', e),
        );
      }
    } catch (e) {
      this.logError('karst: could not discard the uncommitted draft row', e);
    }
    this.onDiscarded?.();
  }

  /** Push the current catalog to every ticket-form panel that is still live. */
  refreshModels(): void {
    for (const refresh of this.modelRefreshers) refresh();
  }

  /**
   * Dispose every local ticket-form panel bound to a ticket being hard-deleted.
   * Snapshot first because `dispose()` synchronously unregisters the panel.
   */
  closeTicket(ticketId: number): void {
    for (const [panel, boundId] of [...this.ticketByPanel]) {
      if (boundId === ticketId) panel.dispose();
    }
  }

  /**
   * Whether any unbound create-mode panel is currently open (for the
   * caller/tests). Create panels live under the negative sentinel keys.
   */
  isCreateOpen(): boolean {
    return [...this.panels.keys()].some((k) => k < 0);
  }
}
