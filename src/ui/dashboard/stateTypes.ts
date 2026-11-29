import type { AutopilotSlice } from './stateAutofix.js';
import type { BriefSource } from '../../model/briefSource.js';
import type { DeliverFacts } from '../../model/inside/deliver.js';
import type { ServerView, WorktreeView } from '../../store/dashboard.js';
import type { SharedServerView } from '../../store/sharedServers.js';
import type { AgentBackends } from '../../agent/backendChoices.js';
import type { AgentProvider, Manifest, PresetCapability, Severity as StallSeverity } from '../../manifest/types.js';
import type { DashboardSandboxView } from './sandboxView.js';
import type { BaselineReviewRow } from './baselineRows.js';
import type { StoredArtifactsView } from './storedArtifacts.js';
import type { StepperCell } from '../../model/stepper.js';
import type { ShipSlot } from '../../model/shipSlot.js';
import type { ShipPreview } from '../../workflow/shipPreview.js';
import type { AgentDefaults } from '../../agent/agentPresets.js';
import type { StageRail } from '../../model/stageRail.js';
import type { MergeCheckPanelRow } from '../../model/mergeCheckPanel.js';
import type { PrPanelRow } from '../../model/prPanelView.js';
import type { ModelCatalog } from '../../agent/modelCatalog.js';
import type { AgentSessionView } from '../../agent/sessionSwitch.js';
import type { InsideStageKey, InsideStageView } from '../../model/inside/types.js';
import type { GraphBlockRecovery } from '../../model/inside/graph.js';
import type { ArtifactSummary } from '../../model/artifacts.js';
import type { TicketEnvOverrides } from '../../store/ticketEnvOverrides.js';
import type { ResetStageState } from '../../workflow/resetStage.js';
import type { SendBackState } from '../../workflow/sendBack.js';
import type { RetryGateState } from '../../workflow/retryGate.js';
import type { FixParkView } from '../../workflow/fixParkExit.js';
import type { PrFeedbackFixState } from '../../workflow/prFeedbackFix.js';
import type { PathContext } from '../worktreePath.js';
import type { TicketRefView } from '../shared/ticketRefView.js';
import type { PriorityLevel } from '../../model/priority.js';
import type { PlanningStatus } from '../../store/planningSessions.js';

export type DashboardBlocker = TicketRefView;
import type { Glyph } from '../../model/glyph.js';
import type { StallOption } from '../../model/stallSuggestion.js';
import type { SubtaskAutostartPhase, SubtaskProgress } from '../../model/subtask.js';

export type { PathContext } from '../worktreePath.js';
export type { StepperCell } from '../../model/stepper.js';
export type { StageRail } from '../../model/stageRail.js';
export type { PrPanelRow } from '../../model/prPanelView.js';
export type { MergeCheckPanelRow } from '../../model/mergeCheckPanel.js';

/**
 * One capability's EFFECTIVE agent identity (§7.6): ticket override → active
 * preset slot → manifest default, resolved host-side and carried as plain data
 * so it survives the `postMessage` structured clone into the webview.
 * `null` means Inherit — no preset slot covers the capability and it has no
 * dashboard-level identity of its own.
 */
/** One review run's blocking findings in the stall banner, worst first. */
export interface StallRoundView {
  attempt: number;
  runAt: string;
  findings: { severity: StallSeverity; file: string | null; line: number | null; title: string }[];
}

/** The review-stall banner's data (@arch:REVIEW-STALL). Absent while the ticket is not stalled. */
export interface StallView {
  parkAt: string;
  status: 'generating' | 'ready' | 'failed';
  rounds: StallRoundView[];
  /** Null when the diff could not be read. */
  diff: { fileCount: number; stat: string } | null;
  /** The ticket's text now: what "Show what changes" compares against. */
  current: { description: string; acceptanceCheck: string };
  cause?: string;
  /** Agent options, plus the host Accept option on a docs-only diff. Empty unless ready. */
  options: StallOption[];
  error?: string;
  usageLimit?: boolean;
}

export interface CapabilityIdentity {
  provider: AgentProvider;
  model: string | null;
  effort: string | null;
}

/**
 * The planning session a ticket was filed from, as the header's `P<n>` link and its card render it
 * (T1400, `@ui:UI-R31`). Every fact is host-built: the webview formats nothing and re-derives nothing.
 */
export interface DashboardOriginSession {
  readonly id: number;
  /** `P<n>` — the same ref the planning sidebar paints. */
  readonly ref: string;
  readonly title: string;
  readonly status: PlanningStatus;
  readonly core: string;
  readonly model: string | null;
  /** This session's drafts by outcome (every status, the accepted one includes this ticket's). */
  readonly drafts: { readonly accepted: number; readonly pending: number; readonly discarded: number };
  /** Stored SQLite/ISO timestamp; the card formats it with the dashboard's date helper. */
  readonly createdAt: string;
}

/**
 * Where the ticket came from: the draft it was filed from (`D<n>`) and that draft's planning session.
 * Null for a hand-made ticket, and for a session that no longer exists (`planning_proposals` cascades
 * with its session, so a deleted session cannot leave a half-filled view behind).
 */
export interface DashboardOriginView {
  readonly draftRef: string;
  readonly session: DashboardOriginSession;
}

/**
 * The ticket's priority, both halves the shared `PriorityChip` needs (T1396): the level the chip
 * renders as `URG` / `HIGH` / `LOW` (null for a provider label that names no level, such as `P2`),
 * the word to show when there is no level (`text`), where the value came from, and the planner's
 * one-line reason while the planner wrote it. Built host-side so the webview never re-derives it.
 */
export interface DashboardPriorityView {
  readonly level: PriorityLevel | null;
  readonly text: string;
  readonly source: 'you' | 'provider' | 'planner' | null;
  readonly reason?: string;
}

export interface DashboardAgentContext {
  defaultModel?: string | null;
  /** Manifest default effort/variant, for the switch popover's inherit row. */
  defaultEffort?: string | null;
  modelCatalog?: ModelCatalog;
  /** The manifest's `agentBackends`; the Sandbox card shows only for a ticket whose session core uses a sandbox. */
  agentBackends?: AgentBackends;
  /** The manifest's `remotes`: an `ssh:<name>` backend names one, and its `mode` picks the strip's network profile (D825). */
  remotes?: Manifest['remotes'];
  /** The manifest's `agentSandbox` opt-in; picks the host strip's core-native vs prompted badge. */
  agentSandbox?: boolean;
  /** True while the ticket's last refused sandbox sync was a host rewrite (offers "Carry sandbox commits"). */
  sandboxRewritten?: (ticketId: number) => boolean;
  /** Whether "Open shell in sandbox" applies now (cached host-side probe; the state builder is sync). */
  sandboxShell?: (ticketId: number) => { available: boolean; why: string | null };
  /** Whether the user confirmed this exact remote (D553), read at state build time (the card's forget rule). */
  remoteTrust?: (name: string, def: NonNullable<Manifest['remotes']>[string]) => boolean;
  /**
   * The host-computed "Forget remote workspace" answer (D830): the card is built
   * synchronously, so the third rule (two unreachable probes 30 s apart) is the
   * host's. Undefined = the card's static rule decides.
   */
  forgetRemote?: (ticketId: number) => { available: boolean; reason?: string } | undefined;
  /** What the open PRs still lack, measured on the PR refresh ("Deliver to PR"); undefined = nothing. */
  undelivered?: (ticketId: number) => { hostAhead: number; sandboxAhead: number; byRepo?: Readonly<Record<string, number>> } | undefined;
  /**
   * Per-capability resolved agent identity computed from manifest and ticket preset/provider.
   * Plain data (no functions) suitable for serialization via postMessage.
   */
  capabilityIdentity?: Record<PresetCapability, CapabilityIdentity | null>;
  /**
   * Cores the host knows cannot run now, with the reason the picker shows as the
   * sub-label (e.g. "not installed"). Plain data; a core absent here is offered.
   */
  unavailableCores?: Partial<Record<AgentProvider, string>>;
  /** Live token reading of running headless calls (in memory, never a ledger row; @arch:AC-14). */
  liveRunUsage?: (runIds: readonly number[]) => { total: number; cacheRead: number } | null;
}

/**
 * A worktree row for the scope card, plus what its base-branch control needs
 * (§ per-repo base branch — live change): the manifest's resolved default (so
 * the row can mark an override, same "changed" affordance the ticket-form
 * picker uses) and the candidate branches for its combobox — the SAME shape
 * Task 8's `RepoBaseRow.candidates` carries, so the two surfaces read as one
 * idea. Candidates are loaded lazily host-side and empty until warmed; the
 * input stays free text either way.
 */
export interface DashboardWorktreeView extends WorktreeView {
  /** The manifest's resolved default branch for this repo (never the override). */
  baseDefault: string;
  /** Local heads + `origin/*`, loaded lazily. Never a closed vocabulary. */
  baseCandidates: string[];
  /** The manifest repository name for this repo's path (host-resolved). */
  serviceName: string | undefined;
}

/** One direct sub-task, as the parent dashboard's "Sub-tasks" section renders it. */
export interface DashboardSubtaskRow {
  /** Ticket id — the row's identity and what an "open" would target. */
  id: number;
  /** Host-built `T584`. */
  idLabel: string;
  /** The sub-task key (`<parentKey>-s<n>`), always present for a created row. */
  key: string;
  title: string | null;
  /** The stored current stage key, or null before the sub-task is scoped. */
  stage: string | null;
  /** Status glyph for the row's dot — the same `model/glyph` the sidebar paints with. */
  glyph: Glyph;
  /** `stg-<stage>` colour class (model/stagePalette); falls back to `stg-unknown`. */
  stageClass: string;
  /** True when this sub-task holds the parent before it leaves impl/fix. */
  blocking: boolean;
  /** True once the sub-task reaches the terminal `done` stage. */
  done: boolean;
  /**
   * Autostart phase at `scope` (plan §A): `queued` waiting for the sweep,
   * `starting` once claimed, else null. Host-derived (UI-R31): the webview
   * only renders it, never re-derives it.
   */
  autostart: SubtaskAutostartPhase | null;
  /** The child's current-stage block (a banner-rendering kind), else null. `since` is the block's start. */
  fault: { kind: string; title: string; reason: string; since: string } | null;
  /** The child's current PR (first repo) with how many more repos have one; null without a PR. */
  pr: { number: number; state: 'open' | 'merged' | 'closed'; more: number } | null;
  /** The child's resolved agent identity, only while it has a session or is in an agent stage. */
  agent: { core: string; coreLabel: string; model: string | null; modelShort: string | null } | null;
  /** ISO start of the child's current stage; null before one. */
  stageSince: string | null;
  /** 1-based place in the parent's autostart queue (sweep order); null when not queued. */
  queuePos: number | null;
}

/** What a live run is, as the reload drain names it (@arch:DRAIN-01). */
export type DrainRunKind = 'stage' | 'gate' | 'ship' | 'deliver' | 'agent';

/**
 * The host's reload drain as the dashboard shows it. `live` is the runs the drain waits for (one entry per
 * run, the same list the progress notification counts); `held` is the ticket ids a start was refused for.
 */
export interface DashboardDrain {
  draining: boolean;
  live: { ticketKey: string; kind: DrainRunKind }[];
  held: number[];
}

/** Fully serializable dashboard state pushed to the webview via postMessage. */
export interface DashboardState {
  ticketId: number;
  /** Host-built `T583` — the id badge the header paints (docs/arch/ids.md). */
  idLabel: string;
  key: string | null;
  title: string | null;
  /**
   * The planning session this ticket was filed from: its draft ref and the session's facts, built
   * host-side (T1400). Null for a hand-made ticket or a session that no longer exists. The header
   * renders it as the `P<n>` link + card; the ticket details drawer keeps the `from D… (P…)` line.
   */
  origin: DashboardOriginView | null;
  /**
   * The parent ticket's key + title, when this ticket is a follow-up; null
   * otherwise. Relationship metadata for the roomy dashboard's secondary line
   * — never part of the title (model/followUp.ts).
   */
  parent: { key: string; ref: string; title: string | null } | null;
  /**
   * The parent ticket's key + title, when this ticket is a SUB-TASK; null
   * otherwise. Orthogonal to `parent` above: `parent` is the follow-up relation
   * ("continues after"), this is the composition relation ("is part of"),
   * carried on `tickets.subtask_parent_id` (design NDL-70 §3). Relationship
   * metadata, never part of the title; the dashboard words it as
   * `Sub-task of <key>` beside the follow-up line.
   */
  subtaskParent: { key: string; ref: string; title: string | null } | null;
  /**
   * The ticket's direct, non-archived sub-tasks, oldest first — the "Sub-tasks"
   * section. Empty renders NO section (absence, never an empty card), unless
   * the ticket can still gain one (`canAddSubtask`), in which case the section
   * still offers the action.
   */
  subtasks: DashboardSubtaskRow[];
  /** Open or unresolved blocked-by targets, shown as dependency chips. */
  blockers: DashboardBlocker[];
  /** What this ticket unblocks: tickets and pending drafts that wait on it (host-derived reverse edges). */
  unblocks: DashboardBlocker[];
  /**
   * `n/m done` over `subtasks`, by their stored `stage_current` (design §8).
   * `0/0` when there are none — rendered as absence, not "0".
   */
  subtaskProgress: SubtaskProgress;
  /**
   * Whether "Add sub-task" is offered — host-derived from the same rule the
   * writer enforces (`model/subtask.ts` `canAddSubtask`): absent only while the
   * ticket ships or is done. The webview never re-derives it.
   */
  canAddSubtask: boolean;
  /**
   * Whether "Detach from parent" is offered — host-derived from the same rule
   * the detach writer enforces (`model/subtask.ts` `canDetachSubtask`): only a
   * non-blocking, not-done sub-task with no open sub-tasks of its own and no
   * live agent. The webview never re-derives it.
   */
  canDetachSubtask: boolean;
  /**
   * Whether "Close" / "Reopen" are offered — host-derived
   * (`model/closeRules.ts`); the webview never re-derives them.
   */
  canClose: boolean;
  canReopen: boolean;
  /** Whether "Archive" is offered: the ticket is not archived yet. */
  canArchive: boolean;
  stageCurrent: string | null;
  agentState: string | null;
  paused: boolean;
  pausedAt: string | null;
  /** Resolved running-session identity and whether an in-place switch is safe. */
  agentSession: AgentSessionView;
  stepper: StepperCell[];
  /**
   * The stepper cell the ticket currently sits on — the one the "Now" line
   * and the blocked banner (§ blocked state visible) both
   * describe. `currentStage.blocked` is set only while a gate stage (uat,
   * review) sits parked (`parkGateStage`/`clearStageBlock`,
   * `store/stageBlocks.ts`) — the webview reads it directly to show the
   * banner and pass its `stageKey` back on the Resume click. Null when the
   * ticket sits at no stage at all.
   */
  currentStage: StepperCell | null;
  /** The review-stall banner's evidence, suggestion and options; null unless parked as review-stalled with a suggestion row. */
  stall: StallView | null;
  /**
   * The header's ship workflow-action slot (model/shipSlot.ts) — the Now line's
   * ship branch, lifted to the header. The states are mutually exclusive.
   */
  ship: ShipSlot;
  /**
   * The advisory ship preview (D142), present ONLY while `ship.kind` is
   * `confirm`/`retry`. Overlaid from the async loader (like `storedArtifacts`),
   * because it reads git: it names per repo what ship's sweep commit will carry,
   * what `ship.exclude` keeps out, what the deny scan refuses, and the commit
   * subject / PR title ship would render. A read failure is per repo; the
   * preview never blocks Confirm ship. Its facts are already the leading "will"
   * rows of the ship Commit, Push and Pull request processes by the time the
   * snapshot is built; the state keeps them only for the header's Refresh
   * control and its `as of` time.
   */
  shipPreview?: ShipPreview;
  /**
   * The agent-switch choices the header popover renders: every implemented core
   * (canonical label) and each core's model choices, keyed by provider id. The
   * webview cannot import TS, so the catalog arrives here, host-resolved.
   * `modelsByCore` is the FULL model catalog (models + their advertised
   * efforts) the shared agent identity picker renders from; `models` keeps the
   * flattened legacy shape. `recentByCore` is the models most recently used per
   * provider (newest first, ≤5) for the picker's "Last used" group. `effort`
   * is the resolved current effort/variant, and the `*InheritLabel`s name the
   * switch popover's inherit rows.
   */
  agentSwitch: {
    cores: { id: AgentProvider; label: string; disabledReason?: string }[];
    models: Record<string, { model: string | null; label: string }[]>;
    modelsByCore: ModelCatalog;
    recentByCore: Record<string, string[]>;
    effort: string | null;
    modelInheritLabel: string;
    effortInheritLabel: string;
    /**
     * The manifest's default agent core — the core `modelInheritLabel` and
     * `effortInheritLabel` describe. The picker offers those inherit rows only
     * while the picked core IS this one (a Claude default is not inheritable
     * under opencode). Null when the host declares no default core.
     */
    inheritCore: AgentProvider | null;
  };
  /**
   * Per-capability effective agent identity resolved at the host. The webview
   * renders these plain objects directly. Populated by buildDashboardState from
   * the manifest, ticket preset/provider, and per-capability defaults.
   */
  capabilityIdentity: Record<PresetCapability, CapabilityIdentity | null>;
  /** Where this ticket's session runs (sandbox backend or host); null only before the card is built. */
  sandbox: DashboardSandboxView | null;
  servers: ServerView[];
  /**
   * The shared (baseline) services this ticket consumes, read-only — one copy
   * per repository, cut from the base branch (`store/sharedServers.ts`).
   * `servers` keeps its OWN meaning: the rows this ticket runs in its worktrees,
   * the only rows the header ops and row lifecycle actions act on.
   */
  sharedServers: SharedServerView[];
  /** False when nothing in scope declares a service — nothing can ever start. */
  hasRunnableRepos: boolean;
  /**
   * The ticket's env overrides and the services they may be set for.
   *
   * `services` is the ticket's own runnable repositories, in scope order — the
   * editor offers exactly the services this ticket can start, so a scope can
   * never be typed for a repository the ticket does not have. `values` is what
   * is saved today, keyed by that name or by `*` (every service). These are
   * merged into a service's spawn env at the next spin; nothing here ever
   * touches a repository's own `.env` on disk.
   */
  envOverrides: { services: string[]; values: TicketEnvOverrides };
  worktrees: DashboardWorktreeView[];
  /**
   * The pull requests, already worded: from-to branches, opened/merged stamps,
   * comments, and whether merging is offered (`model/prPanelView.ts`). Rendered
   * host-side like every other piece of dashboard copy — the webview is
   * standalone HTML and cannot import the formatter, so a webview-side format
   * would be untested and would drift from the ship strip's.
   */
  prs: PrPanelRow[];
  /**
   * Current mergeability per repo — the same verdicts the ship strip renders,
   * lifted to the top level because the PR panel is where a conflict is acted on
   * and a standalone webview cannot read the store. Fully worded here
   * (`model/mergeCheckPanel.ts`) so the panel cannot phrase a verdict of its own.
   * A repo with no row was never checked; absence renders as nothing, never as
   * clean.
   */
  mergeChecks: MergeCheckPanelRow[];
  /** Configured ticketing provider ('clickup' | 'manual'); null when unknown. */
  provider: string | null;
  /** The board ref the ticket was fetched from, or null. */
  sourceRef: string | null;
  /** External board URL for the ticket, or null (manual/unfetched → no link). */
  ticketUrl: string | null;
  /** The ticket's priority as the header and the details drawer show it; null when the ticket has none. */
  priority: DashboardPriorityView | null;
  /**
   * The user's authored instruction (the `description` column) — the prompt a
   * manual ticket was created from. Previewed in the ticket-data drawer when
   * the ticket has no fetched brief (a manual ticket bound via "Create in
   * ClickUp" gets a provider ref but never a brief).
   */
  description: string | null;
  /** Synthesized context brief, shown in the header's ticket-data preview drawer; or null. */
  brief: string | null;
  /** Where the brief came from (the ticket form's rule, `model/briefSource.ts`); drives the drawer's source label. */
  briefSource: BriefSource;
  /**
   * The stage graph as it is drawn: one segmented track the ticket travels
   * through, each segment carrying its own status, whether the ticket is there,
   * whether it is blocked on the user, and — on the gate that was retried — the
   * fix loop's meter. `stepper` above stays the flat canonical projection.
   */
  rail: StageRail;
  /**
   * The six-stage inside presentation (the inside redesign): one process-led
   * view per INSIDE stage, built by the pure reducers. `fix` is not a stage
   * here — it is projected onto the stage it returns to (`presentedStage`) —
   * so this map has EXACTLY six keys and never a peer `fix` entry.
   */
  insideViews: Record<InsideStageKey, InsideStageView>;
  /**
   * The host-derived recovery verdict for a BLOCKED graph run (T1359, D793):
   * which control actually works on the block (`primary`), the run's accepted
   * replan count, and the active revision's `budgets.maxReplans` (`null` when
   * no readable revision exists, so no budget can be proven spent).
   *
   * Absent for every other snapshot — a running run, a non-graph block, or no
   * graph projection at all — so existing snapshots stay byte-for-byte
   * unchanged. It is carried here so the blocked banner can render the ONE
   * action that will not refuse: the recovery-category table lives in
   * `approaches/**`, which the standalone webview cannot import, and the
   * webview must never re-derive it from the reason string. The Inside graph
   * header row only MIRRORS this state; the banner owns the primary action.
   */
  graphBlock?: GraphBlockRecovery;
  /** Auto-fix override, default, banner and log for the ship panel (T1004). */
  autopilot: AutopilotSlice;
  /** The host's waiting reload: the live runs it waits for and the held tickets (@arch:DRAIN-01). */
  drain: DashboardDrain;
  /**
   * The inside stage presented as CURRENT. When the runtime ticket sits at
   * `fix`, this is the stage the fix is causally attached to (the source stage
   * of the active recovery round) — the six-stage model has no Fix stage to
   * present.
   */
  presentedStage: InsideStageKey;
  /**
   * The approach driving impl, the workflow phases it DECLARES, and the phases
   * the agent actually REPORTED by running a marker command.
   *
   * Declared is not observed — impl exposes no deterministic sub-signal (the
   * no-inference guarantee), so `phases` describes what the agent was asked to
   * do. `reported` is the one thing that may fill a phase pip: a phase mark is a
   * fact with a timestamp, the same class of evidence as the impl done marker,
   * and its absence stays evidence of nothing. Read through the SAME derivation
   * the Inside strip lists (`reportedPhases`) — two answers to "which phase is
   * the agent in" is the same class of bug as two answers to needs-you.
   */
  approach: { id: string; phases: string[]; reported: string[] } | null;
  /**
   * The ticket's semantic artifacts (model/artifacts.ts), in semantic-priority
   * order — the shelf's previews are `slice(0, 3)` of this array. Empty while
   * the ticket has no durable output; the webview renders NO section then
   * (spec §4.1: absence, never an empty state). The detail body rides each
   * summary, so the webview renders detail locally and never round-trips an
   * `artifact.get`.
   */
  artifacts: ArtifactSummary[];
  /**
   * The changed baselines awaiting the user, with their images (host-overlaid by
   * the panel — detection is async git). The blocked banner renders and decides
   * on them (@arch:BASELINE-REVIEW); absent or empty = nothing to review.
   */
  baselineReview?: BaselineReviewRow[];
  /**
   * What the T2 artifact store holds for this ticket (host-overlaid: async git).
   * Absent until the first load answers; the Artifacts view renders it.
   */
  storedArtifacts?: StoredArtifactsView;
  /**
   * The "Send back to Implement" recovery action's availability for the
   * CURRENT stage, host-derived (`workflow/sendBack.ts`) in the same snapshot
   * as the merge gate so the header and the action never disagree. The webview
   * renders the current stage header's ⋯ menu ONLY when this is available,
   * keyed to the stage whose header hosts it — scope/impl/fix/done, an
   * in-flight run, or a landed ship offer no menu at all.
   */
  sendBack: SendBackState;
  /**
   * The "Retry gate" recovery action's availability for the CURRENT stage,
   * host-derived (`workflow/retryGate.ts`) in the same snapshot as sendBack.
   * The webview renders the retry option in the stage menu when available.
   */
  rerunGate: RetryGateState;
  /**
   * The parked fix round the banner offers "Retry gate" and "Accept and continue" for,
   * host-derived (`workflow/fixParkExit.ts`); null when no round is parked.
   */
  fixPark: FixParkView | null;
  /** "Reset stage" availability (T831), host-derived (`workflow/resetStage.ts`) in the same snapshot. */
  resetStage: ResetStageState;
  /**
   * The "Address pull request feedback" recovery action's availability for the
   * ship stage, host-derived (`workflow/prFeedbackFix.ts`) in the same snapshot
   * as sendBack. The webview renders the menu option when available, so the
   * host's verdict and the control never disagree.
   */
  prFeedbackFix: PrFeedbackFixState;
  /**
   * Ship-stage "Send CI failure to agent" / "Rebase on base" availability
   * (`workflow/ciFailure.ts`, `workflow/rebaseState.ts`). Host-derived; the
   * webview only shows the button, the host re-derives before acting.
   */
  /** Ship only: the block is `base-moved-failed` and the newest base-moved run failed (`workflow/baseMovedFailure.ts`). */
  gateFailure?: { available: boolean };
  ciFailure: { available: boolean; /** Repos whose stored rollup is failing (empty when unavailable). */ repos: string[] };
  /** `stage`: the stage whose header offers it (ship, or a pre-ship stage). */
  rebase: { available: boolean; stage?: string };
  /**
   * Ship-stage "Deliver to PR": commits not on the open PR (host worktree plus
   * sandbox) and how many of them are still in the sandbox. Host-measured on the
   * PR refresh; `available` is false when both are 0.
   */
  deliver: {
    available: boolean;
    notOnPr: number;
    inSandbox: number;
    /** The auto-deliver of a resolved merge (T1018): progress, kept failures, takeover. Host-read; the webview only words it. */
    auto?: DeliverFacts;
  };
  /**
   * How many review items are open on this ticket's pull requests — live,
   * unresolved, not withdrawn. Carried on the snapshot (the same read the menu
   * gate uses) so the panel and the host cannot disagree about how "open" is
   * defined; the `awaiting-merge` blocker line itself stays `mergeGate.ts`'s.
   */
  openPrFeedback: number;
}
