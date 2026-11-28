import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Store } from './db.js';
import { STAGE_KEYS, type StageKey } from '../model/types.js';
import { rowToStage, setStage, type Stage } from './stages.js';
import { renderTicketLabel } from './ticketLabelTemplate.js';
import type { AgentProvider } from '../manifest/types.js';
// `provider.js`, not `registry.js`: the re-export still works, but importing the
// registry pulls the launch adapters (and `node:child_process`) into every
// consumer of this module — the edge `diagnostics/nonInterference.test.ts` bans.
import { isKnownProvider } from '../agent/provider.js';
import { parseTicketBackend, type TicketBackend } from '../agent/backendChoices.js';
import { isTicketType, TICKET_TYPES, type TicketType } from './ticketTypes.js';
import { slugifyTitleKey } from './titleKey.js';
import { nowIso } from '../model/time.js';
import { readHostRerunning } from './hostRerunRound.js';
import { isShipAwaitingMerge, readDeliverRunning, readShipCi, reportShipCiFailure, type ShipCi } from './shipCi.js';
import { deleteGraphRunData, graphRunIdsForTicket } from './graph/graphRuns.js';
import { formatId } from '../model/entityId.js';
import { asPriorityLevel, PRIORITY_LEVELS, type PriorityLevel } from '../model/priority.js';

export interface Ticket {
  id: number;
  key: string | null;
  title: string | null;
  source: string | null;
  stageCurrent: string | null;
  agentState: string | null;
  sessionId: string | null;
  /** v2 ticket-form fields (§ ticket form). */
  description: string | null;
  brief: string | null;
  /** Canonical black-box test charter from ticket analysis (v78); null = none yet. */
  intent: string | null;
  /** Opt-in unverified implementer hints from ticket analysis (v78); null = none. */
  codePointers: string | null;
  sourceRef: string | null;
  /**
   * The provider's INTERNAL task id when `sourceRef` is a custom id (v71), so a
   * dependency ref — reported by internal id — resolves to this ticket. `null`
   * when `sourceRef` is already the internal form or the ticket is unbound.
   */
  sourceRefInternal: string | null;
  sourceFetchedAt: string | null;
  approach: string | null;
  /** Chosen single-subagent id (§ single-subagent selection); nullable. */
  agent: string | null;
  /** Parsed from the `selected_repos` JSON column; `[]` when unset/invalid. */
  selectedRepos: string[];
  /** Parsed from the `base_refs` JSON column; `{}` when unset/invalid. */
  baseRefs: Record<string, string>;
  /** Parsed from the `base_shas` JSON column (v80); `{}` when unset/invalid. */
  baseShas: Record<string, string>;
  /** Soft-delete timestamp; `null` = active. Archived tickets hide by default. */
  archivedAt: string | null;
  /** Last mutation timestamp; bumped by every writer here. Surfaced so a ticket
   * picker can label a row by recency — listing order stays `created_at DESC`,
   * and the diagnostic report never reads it (it would be a bare wall clock). */
  updatedAt: string | null;
  /** Per-ticket launch model id (§ model selection); `null` = inherit the manifest default. */
  model: string | null;
  /**
   * Per-ticket effort/variant override (§ Execution policy resolution);
   * `null` = inherit the manifest default effort. Resolved against the live
   * catalog at launch like `model` is.
   */
  effort: string | null;
  /** Per-ticket agent-core override (§ agent core selection); `null` = inherit `manifest.agentProvider`. */
  agentProvider: AgentProvider | null;
  /** Per-ticket agent-preset override; `null` = inherit `manifest.defaultAgentPreset`. */
  agentPreset: string | null;
  /**
   * Per-ticket backend override (v85, T1417): any backend the session core can
   * use (`host`, `sbx`, `docker`, `ssh:<remote>`); `null` follows the project's
   * `agentBackends` entry for the session core. Stored WITHOUT a core check — an
   * override the (possibly later-changed) core cannot use fails closed to a
   * prompted host launch (`ticketBackendUsable`, arch:AC-31).
   */
  agentBackend?: TicketBackend | null;
  /**
   * Agent core that minted `sessionId` (§5.3). A session id is private to the
   * CLI that created it, so this is what makes a resume provably safe; `null`
   * (legacy row, or a capture with no resolver) means "unknown — never resume".
   */
  sessionProvider: AgentProvider | null;
  /**
   * Conventional-commit type feeding the `{type}` token of the branch/commit/PR
   * templates; `null` = inherit `conventions.defaultType` (else `feat`).
   */
  type: TicketType | null;
  /**
   * Owning project (§ projects / multi-window); `null` for a ticket created
   * before v6, until the first window to bind adopts it.
   */
  projectId: number | null;
  /**
   * The completed ticket this one continues work from (§ continue work on a
   * ticket); `null` for an ordinary ticket. Set once, at creation.
   */
  parentTicketId: number | null;
  /**
   * The OPEN ticket this one is PART OF (a sub-task, design §3); `null` for an
   * ordinary top-level ticket. Deliberately distinct from `parentTicketId`,
   * which keeps meaning "follow-up of" — the two relations are orthogonal.
   * Set once, at creation; v1 has no re-parenting.
   */
  subtaskParentId: number | null;
  /**
   * Whether this sub-task blocks its parent from leaving `impl`/`fix` until it
   * is done (`blocks_parent = 1`). `false` for an ordinary ticket or a
   * non-blocking sub-task.
   */
  blocksParent: boolean;
  /**
   * Queued to auto-start implementation (`autostart_pending = 1`, v64). Set in
   * the creating INSERT; cleared only by the autostart op's atomic claim.
   */
  autostartPending: boolean;
  /**
   * Claimed by an autostart sweep and being started (`autostart_pending = 2`).
   * `store/autostart.ts` owns the state machine.
   */
  autostartStarting: boolean;
  /** When the autostart claim was taken; `null` unless starting. */
  autostartClaimedAt: string | null;
  /**
   * Provider-native priority label (e.g. 'urgent', 'high', 'normal'), populated
   * from the ticketing provider when the ticket is fetched; `null` when the
   * provider did not expose one (a manual ticket, or an unfetched one).
   */
  priority: string | null;
  /** The priority the user set in karst (v113); a provider fetch never writes it; `null` = none. */
  priorityOverride: string | null;
  /** Task execution pause timestamp; `null` = active, non-null = execution paused. */
  pausedAt: string | null;
  /** The newest hook event accepted for the ticket (v119, ISO); `null` = none seen. Optional so older fixtures stay valid. */
  lastHookAt?: string | null;
  /** State of servers-stop-on-done handling (v87); null = not evaluated / pre-v87 ticket. */
  serversOnDone: ServersOnDoneState | null;
}

export type ServersOnDoneState = 'asked' | 'stopped' | 'kept' | 'auto' | 'off';

export function isServersOnDoneState(val: unknown): val is ServersOnDoneState {
  return val === 'asked' || val === 'stopped' || val === 'kept' || val === 'auto' || val === 'off';
}

export interface TicketWithStages extends Ticket {
  stages: Stage[];
  /**
   * Derived at read time, never stored (@arch:BLOCKED): `'running'` while the
   * mandatory CI of a shipped, awaiting-merge ticket still runs. Absent = null.
   */
  shipCi?: ShipCi;
  /**
   * Derived at read time, never stored: the host re-runs the gates of the ticket's active fix round
   * now. The agent waits by instruction, so the ticket reads in progress, not "Needs you".
   */
  hostRerunning?: boolean;
  /**
   * Derived at read time, never stored: the current deliver run of a ship/awaiting-merge ticket
   * runs now. Absent for any other ticket. Ship's own work yields the needs-you reading.
   */
  deliverRunning?: boolean;
}

interface TicketRow {
  id: number;
  key: string | null;
  title: string | null;
  source: string | null;
  stage_current: string | null;
  agent_state: string | null;
  session_id: string | null;
  description: string | null;
  brief: string | null;
  intent: string | null;
  code_pointers: string | null;
  source_ref: string | null;
  source_ref_internal: string | null;
  source_fetched_at: string | null;
  approach: string | null;
  agent: string | null;
  selected_repos: string | null;
  base_refs: string | null;
  base_shas?: string | null;
  archived_at: string | null;
  updated_at: string | null;
  model: string | null;
  agent_provider: string | null;
  agent_preset: string | null;
  agent_backend?: string | null;
  session_provider: string | null;
  type: string | null;
  effort: string | null;
  project_id: number | null;
  parent_ticket_id: number | null;
  subtask_parent_id: number | null;
  blocks_parent: number | null;
  autostart_pending: number;
  autostart_claimed_at?: string | null;
  priority: string | null;
  priority_override?: string | null;
  paused_at: string | null;
  last_hook_at?: string | null;
  servers_on_done?: string | null;
}

/**
 * Human label for a ticket in UI chrome (dashboard tab, spin picker title):
 * `"<key> — <title>"`, falling back to `#<id>` when key is unset and
 * `(untitled)` when title is unset. Single source of the convention the sidebar
 * (items.ts) also follows, so labels can't drift across surfaces.
 */
export function ticketLabel(ticket: Ticket, template?: string): string {
  return renderTicketLabel(ticket, template);
}

/** Parse the `selected_repos` JSON column into a string[], tolerating bad data. */
function parseSelectedRepos(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

/** Parse the `base_refs` JSON column into a record, tolerating bad data. */
function parseBaseRefs(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' && value.trim() !== '') out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function rowToTicket(r: TicketRow): Ticket {
  return {
    id: r.id,
    key: r.key,
    title: r.title,
    source: r.source,
    stageCurrent: r.stage_current,
    agentState: r.agent_state,
    sessionId: r.session_id,
    description: r.description,
    brief: r.brief,
    intent: r.intent ?? null,
    codePointers: r.code_pointers ?? null,
    sourceRef: r.source_ref,
    sourceRefInternal: r.source_ref_internal,
    sourceFetchedAt: r.source_fetched_at,
    approach: r.approach,
    agent: r.agent,
    selectedRepos: parseSelectedRepos(r.selected_repos),
    baseRefs: parseBaseRefs(r.base_refs),
    baseShas: parseBaseRefs(r.base_shas ?? null),
    archivedAt: r.archived_at,
    updatedAt: r.updated_at,
    model: r.model,
    effort: r.effort,
    agentProvider: isKnownProvider(r.agent_provider) ? r.agent_provider : null,
    agentPreset: r.agent_preset,
    agentBackend: parseTicketBackend(r.agent_backend),
    sessionProvider: isKnownProvider(r.session_provider) ? r.session_provider : null,
    // Narrow on read too: the column is plain TEXT, and a value that predates a
    // vocabulary change must degrade to "inherit the default", never render.
    type: isTicketType(r.type) ? r.type : null,
    projectId: r.project_id,
    parentTicketId: r.parent_ticket_id,
    subtaskParentId: r.subtask_parent_id ?? null,
    blocksParent: r.blocks_parent === 1,
    autostartPending: r.autostart_pending === 1,
    autostartStarting: r.autostart_pending === 2,
    autostartClaimedAt: r.autostart_claimed_at ?? null,
    priority: r.priority,
    priorityOverride: r.priority_override ?? null,
    pausedAt: r.paused_at ?? null,
    lastHookAt: r.last_hook_at ?? null,
    serversOnDone: isServersOnDoneState(r.servers_on_done) ? r.servers_on_done : null,
  };
}

/**
 * Create a ticket and seed one row per MVP stage as `pending` (no `fetch`, C1).
 * Runs in a transaction so a ticket never exists without its stage rows.
 * Seeds `stage_current='scope'` and `agent_state='none'` (manual create path).
 */
export function createTicket(
  store: Store,
  input: {
    key: string;
    title: string;
    source?: string;
    description?: string;
    /** Owning project; omitted only by legacy/test callers that predate scoping. */
    projectId?: number;
    /** Links a follow-up ticket to the completed parent it continues work from. */
    parentTicketId?: number;
    /** Links a sub-task to the open parent it is PART OF (design §3). */
    subtaskParentId?: number;
    /** Whether the sub-task blocks its parent from leaving `impl`/`fix`. */
    blocksParent?: boolean;
    /** Queue the ticket for auto-start (v64); written in the same INSERT. */
    autostartPending?: boolean;
  },
): Ticket {
  const create = store.db.transaction((): Ticket => {
    const info = store.db
      .prepare(
        `INSERT INTO tickets (key, title, source, description, project_id, parent_ticket_id, subtask_parent_id, blocks_parent, autostart_pending, stage_current, agent_state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'scope', 'none')`,
      )
      .run(
        input.key,
        input.title,
        input.source ?? 'manual',
        input.description ?? null,
        input.projectId ?? null,
        input.parentTicketId ?? null,
        input.subtaskParentId ?? null,
        input.blocksParent ? 1 : null,
        input.autostartPending ? 1 : 0,
      );
    const id = Number(info.lastInsertRowid);

    const seed = store.db.prepare(
      'INSERT INTO stages (ticket_id, stage_key, status, attempt) VALUES (?, ?, ?, 0)',
    );
    for (const key of STAGE_KEYS) seed.run(id, key, 'pending');

    return getBareTicket(store, id);
  });
  return create();
}

function getBareTicket(store: Store, id: number): Ticket {
  const row = store.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as
    | TicketRow
    | undefined;
  if (!row) throw new Error(`ticket ${id} not found`);
  return rowToTicket(row);
}

/**
 * Restricts a query to one project (§ projects / multi-window). Omit
 * `projectId` for the unscoped, every-project view (an "All projects" facet, or
 * a caller that legitimately owns the whole DB, like crash recovery).
 */
export interface ProjectScope {
  projectId?: number;
}

/**
 * SQL fragment + bind params for a project scope. A ticket with no project
 * (pre-v6, not yet adopted) is deliberately excluded from every scoped query:
 * showing it in one window would be showing it in all of them, which is the
 * cross-project leak scoping exists to prevent.
 */
function scopeClause(scope: ProjectScope): { sql: string; params: number[] } {
  return scope.projectId === undefined
    ? { sql: '', params: [] }
    : { sql: 'project_id = ?', params: [scope.projectId] };
}

/** Join non-empty WHERE conditions into a clause (or '' when there are none). */
function whereClause(...conditions: string[]): string {
  const kept = conditions.filter((c) => c.length > 0);
  return kept.length ? `WHERE ${kept.join(' AND ')}` : '';
}

/**
 * Find a ticket by its numeric id, or `undefined` when none matches — the
 * total counterpart of `getTicket`, which throws. Scope by project the same way
 * `getTicketByKey` does, so an id from another project's board resolves to
 * nothing rather than to a stranger's ticket.
 */
export function findTicketById(
  store: Store,
  id: number,
  scope: ProjectScope = {},
): Ticket | undefined {
  const { sql, params } = scopeClause(scope);
  const row = store.db
    .prepare(`SELECT * FROM tickets ${whereClause('id = ?', sql)} LIMIT 1`)
    .get(id, ...params) as TicketRow | undefined;
  return row ? rowToTicket(row) : undefined;
}

/**
 * Find a ticket by its key, or `undefined` when none matches. Scope by project
 * whenever the caller has one: two projects may legitimately carry the same key
 * (both tracking `PROJ-1`), and an unscoped lookup would return whichever was
 * created first.
 *
 * When a key is nonetheless held by more than one row (a reused/re-created key,
 * or a legacy unadopted row plus a scoped one), the NON-ARCHIVED row wins — an
 * archived row is the stale namesake, and returning it silently hid the live
 * ticket from `karst context`. `getTicketsByKey` is the window into the full
 * collision; callers that must refuse true ambiguity (two live namesakes) build
 * on it rather than on this single-row convenience.
 */
export function getTicketByKey(
  store: Store,
  key: string,
  scope: ProjectScope = {},
): Ticket | undefined {
  return getTicketsByKey(store, key, scope)[0];
}

/**
 * Every ticket whose key matches, ordered active-first and then by id ascending.
 *
 * The order is the resolution policy in one place: a live ticket outranks an
 * archived namesake, and among equals the oldest row (lowest id) is the stable
 * tiebreak, so resolution never depends on SQLite's unspecified row order.
 */
export function getTicketsByKey(
  store: Store,
  key: string,
  scope: ProjectScope = {},
): Ticket[] {
  const { sql, params } = scopeClause(scope);
  const rows = store.db
    .prepare(
      `SELECT * FROM tickets ${whereClause('key = ?', sql)} ORDER BY (archived_at IS NOT NULL) ASC, id ASC`,
    )
    .all(key, ...params) as TicketRow[];
  return rows.map(rowToTicket);
}

/**
 * Auto-generated key for a manually created ticket left blank by the user
 * (§ manual ticket creation — key is optional).
 *
 * With a `seedTitle` the key is DERIVED from the title (`Fix login redirect` →
 * `FIX-LOGIN-REDIRECT`), suffixed `-2`, `-3`… when that name is already taken in
 * scope: the title is the only identity a manual ticket actually carries, and a
 * readable key is what shows on the board. Without one — or when the title has
 * nothing key-able in it — it falls back to `MANUAL-XXXXXXXX`, shaped like a
 * hand-typed key so downstream consumers can't tell it apart from one the user
 * supplied. Collisions are astronomically unlikely at 4 bytes of entropy, but a
 * retry-on-collision loop makes the uniqueness guarantee actual rather than
 * probabilistic, scoped the same way `getTicketByKey` is.
 */
export function generateTicketKey(
  store: Store,
  scope: ProjectScope = {},
  seedTitle?: string,
): string {
  const base = slugifyTitleKey(seedTitle ?? '');
  if (base) {
    for (let n = 1; n <= 50; n++) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (!getTicketByKey(store, candidate, scope)) return candidate;
    }
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = `MANUAL-${randomBytes(4).toString('hex').toUpperCase()}`;
    if (!getTicketByKey(store, candidate, scope)) return candidate;
  }
  throw new Error('failed to generate a unique ticket key');
}

/** Load a ticket with all its stage rows. Throws if the id is unknown. */
export function getTicket(store: Store, id: number): TicketWithStages {
  const ticket = getBareTicket(store, id);
  const stages = loadStages(store, id);
  return withHostRerunning(store, withShipCi(store, { ...ticket, stages }));
}

function loadStages(store: Store, id: number): Stage[] {
  const stageRows = store.db
    .prepare('SELECT * FROM stages WHERE ticket_id = ?')
    .all(id);
  return stageRows.map((r) => rowToStage(r as Parameters<typeof rowToStage>[0]));
}

/**
 * Set a ticket's `agent_state` — the ONLY liveness signal, driven by hooks
 * (§5.4). Never touches stage state (the no-inference guarantee). Single-writer
 * discipline: all agent_state mutation goes through here.
 */
export function setAgentState(
  store: Store,
  ticketId: number,
  agentState: 'running' | 'waiting' | 'idle' | 'none' | 'not-started',
): void {
  store.db
    .prepare('UPDATE tickets SET agent_state = ? WHERE id = ?')
    .run(agentState, ticketId);
}

/**
 * Move a ticket's `stage_current` pointer — the ONLY writer of that column.
 * Single-writer discipline (NDL-37): every caller that used to reach for a raw
 * `UPDATE tickets SET stage_current` goes through here instead, so a future
 * change to what moving a ticket means (validation, event emission, invariant
 * checks) cannot be silently bypassed by a call site that skipped this
 * function. Deliberately does not touch `stages` rows — pair this with
 * `setStage` calls the same way the raw writers it replaces did.
 *
 * One agent_state side effect: leaving the interactive stages clears the
 * launch-delivery guard's `not-started` flag. That flag (v68) accuses a ticket
 * whose prepared launch never started; once the ticket advances past `impl`/`fix`
 * the accusation is stale — a marker advanced the stage, so the work happened —
 * and leaving it would keep a shipped ticket in "Needs you" forever. Narrow to
 * `not-started`: `running`/`waiting`/`idle` are hook liveness, not the stage
 * pointer's to reset.
 */
export function setStageCurrent(store: Store, ticketId: number, stage: StageKey): void {
  store.db
    .prepare('UPDATE tickets SET stage_current = ? WHERE id = ?')
    .run(stage, ticketId);
  // A fix process run belongs to the fix stage: once the ticket is anywhere else, no fix row may stay `running`.
  // The `stage fix pass` marker passes its run first (same transaction), so only an unfinished run is ended here.
  if (stage !== 'fix') {
    store.db
      .prepare(
        `UPDATE process_runs SET status = 'interrupted', ended_at = ?
          WHERE ticket_id = ? AND stage_key = 'fix' AND status = 'running'`,
      )
      .run(new Date().toISOString(), ticketId);
  }
  if (
    stage !== 'impl' &&
    stage !== 'fix' &&
    getTicket(store, ticketId).agentState === 'not-started'
  ) {
    setAgentState(store, ticketId, 'none');
  }
}

/**
 * Queue (true) or unqueue (false) a ticket for auto-start — the single writer
 * of `autostart_pending` after creation, apart from the atomic claim.
 */
export function setAutostartPending(store: Store, ticketId: number, pending: boolean): void {
  store.db
    .prepare("UPDATE tickets SET autostart_pending = ?, updated_at = datetime('now') WHERE id = ?")
    .run(pending ? 1 : 0, ticketId);
}

/**
 * Set (or, with `null`, clear) a ticket's `session_id` — the agent session to
 * `--resume` (§5.3) — together with the agent core that minted it. Captured
 * from the SessionStart hook; cleared when a resume launch dies before starting
 * (the captured id no longer resolves — e.g. the agent's session store was
 * pruned or the worktree was recreated) so the next launch falls back to a
 * fresh, seeded session instead of repeating the same crash.
 *
 * The two columns are written by one statement because they are one fact: an id
 * without its provider is unusable (never resumed), and a provider without its
 * id means nothing. Single-writer discipline: all session_id AND session_provider
 * mutation goes through here.
 */
export function setSessionId(
  store: Store,
  ticketId: number,
  sessionId: string | null,
  sessionProvider: AgentProvider | null,
  sessionLaunchId: string | null = null,
): void {
  store.db
    .prepare('UPDATE tickets SET session_id = ?, session_provider = ?, session_launch_id = ? WHERE id = ?')
    .run(sessionId, sessionProvider, sessionLaunchId, ticketId);
}

/** The launch generation that bound the ticket's `session_id`; undefined when unknown (legacy row or none bound). */
export function getSessionLaunchId(store: Store, ticketId: number): string | undefined {
  const row = store.db.prepare('SELECT session_launch_id FROM tickets WHERE id = ?').get(ticketId) as
    | { session_launch_id: string | null }
    | undefined;
  return row?.session_launch_id ?? undefined;
}

/**
 * Update a ticket's core identity fields (key/title) — the Edit-mode MVP writer.
 * `updated_at` bumps so downstream reconcilers see the change. Single-writer
 * discipline: core mutation goes through here.
 */
export function updateTicketCore(
  store: Store,
  ticketId: number,
  patch: { key?: string; title?: string },
): void {
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (patch.key !== undefined) {
    sets.push('key = ?');
    vals.push(patch.key);
  }
  if (patch.title !== undefined) {
    sets.push('title = ?');
    vals.push(patch.title);
  }
  if (sets.length === 0) return; // empty patch: no-op
  sets.push("updated_at = datetime('now')");
  store.db.prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`).run(...vals, ticketId);
}

/** The subset of ticket-form fields a patch can set (all optional). */
export interface TicketFieldsPatch {
  description?: string;
  brief?: string;
  /** '' clears to NULL. */
  intent?: string;
  /** '' clears to NULL. */
  codePointers?: string;
  /**
   * Ticket origin (diagnostics metadata). Set at create time by `createTicket`;
   * also patchable so a ticket minted by the form and then accepted from a
   * planning proposal can record `planning` (the proposal accept is the only
   * place that knows the origin).
   */
  source?: string;
  sourceRef?: string;
  /**
   * The provider's internal task id (v71), set alongside a custom-id
   * `sourceRef` so a dependency ref reported by internal id resolves. Empty
   * string clears it back to NULL.
   */
  sourceRefInternal?: string;
  sourceFetchedAt?: string;
  approach?: string;
  agent?: string;
  selectedRepos?: string[];
  /** Per-repo base branch chosen before the ticket is spun; keyed by repo path/name. */
  baseRefs?: Record<string, string>;
  /** Per-repo base commit shas (v80); keyed by repo path/name. */
  baseShas?: Record<string, string>;
  /** Per-ticket launch model id; empty string clears it back to inherit. */
  model?: string;
  /** Per-ticket effort/variant override; empty string clears it back to inherit. */
  effort?: string;
  /** Per-ticket agent-core override; empty string clears it back to inherit. */
  agentProvider?: string;
  /** Per-ticket agent-preset name; empty string clears it back to inherit. */
  agentPreset?: string;
  /**
   * Any backend {@link TicketBackend} this ticket may select (`host`, `sbx`,
   * `docker`, `ssh:<remote>`); empty string clears it back to the project's
   * entry. Anything else throws: the value reaches the launch resolver.
   */
  agentBackend?: TicketBackend | '';
  /**
   * Conventional-commit type; empty string clears it back to inherit. Validated
   * against `TICKET_TYPES` here — the value reaches branch names and PR titles,
   * and the analyzer that suggests it is an untrusted (model) source.
   */
  type?: string;
  /**
   * Provider-native priority label (e.g. 'urgent'); empty string clears it back
   * to NULL. Populated by the ticket form's fetch, never authored by the user.
   */
  priority?: string;
  /**
   * The user's priority (v113 `priority_override`); `null` clears it. Host-owned: the
   * fetch never passes it. A value outside the four levels throws.
   */
  priorityOverride?: PriorityLevel | null;
}

/**
 * Update a ticket's form fields (§ ticket form) — the persistence for the
 * ticket form's fetch/brief/repo/approach state. Only the supplied fields
 * are written; `selectedRepos` is stored as a JSON array. Single-writer.
 */
export function updateTicketFields(
  store: Store,
  ticketId: number,
  patch: TicketFieldsPatch,
): void {
  const columns: Record<string, unknown> = {};
  if (patch.description !== undefined) columns.description = patch.description;
  if (patch.brief !== undefined) columns.brief = patch.brief;
  if (patch.intent !== undefined) columns.intent = patch.intent === '' ? null : patch.intent;
  if (patch.codePointers !== undefined) columns.code_pointers = patch.codePointers === '' ? null : patch.codePointers;
  if (patch.source !== undefined) columns.source = patch.source;
  if (patch.sourceRef !== undefined) columns.source_ref = patch.sourceRef;
  if (patch.sourceRefInternal !== undefined) {
    columns.source_ref_internal = patch.sourceRefInternal === '' ? null : patch.sourceRefInternal;
  }
  if (patch.sourceFetchedAt !== undefined) columns.source_fetched_at = patch.sourceFetchedAt;
  if (patch.approach !== undefined) columns.approach = patch.approach;
  if (patch.agent !== undefined) columns.agent = patch.agent;
  if (patch.selectedRepos !== undefined) {
    columns.selected_repos = JSON.stringify(patch.selectedRepos);
  }
  if (patch.baseRefs !== undefined) {
    columns.base_refs = JSON.stringify(patch.baseRefs);
  }
  if (patch.baseShas !== undefined) {
    columns.base_shas = JSON.stringify(patch.baseShas);
  }
  // An explicit empty string clears the per-ticket model back to "inherit" (NULL).
  if (patch.model !== undefined) columns.model = patch.model === '' ? null : patch.model;
  // Same "inherit" convention for the per-ticket effort/variant override.
  if (patch.effort !== undefined) columns.effort = patch.effort === '' ? null : patch.effort;
  // Same "inherit" convention for the per-ticket agent-core override. A switch
  // deliberately does NOT touch session_id here: the session carries its own
  // `session_provider` tag, so a now-foreign session is simply not resumed
  // (resumeDecision.ts). That also covers the switch this function never sees —
  // a change to the manifest-level default, which re-points every inheriting
  // ticket at a different core without any ticket row being written.
  if (patch.agentProvider !== undefined) {
    columns.agent_provider = patch.agentProvider === '' ? null : patch.agentProvider;
  }
  if (patch.agentBackend !== undefined) {
    // `parseTicketBackend` is the ONE validator (the row read and the ticket form
    // use it too), so no text reaches the column that cannot be read back.
    if (patch.agentBackend !== '' && parseTicketBackend(patch.agentBackend) === null) {
      throw new Error(
        `agentBackend override must be host, sbx, docker, ssh:<remote> or empty, got '${String(patch.agentBackend)}'`,
      );
    }
    columns.agent_backend = patch.agentBackend === '' ? null : patch.agentBackend;
  }
  if (patch.agentPreset !== undefined) {
    columns.agent_preset = patch.agentPreset === '' ? null : patch.agentPreset;
  }
  if (patch.type !== undefined) {
    if (patch.type !== '' && !isTicketType(patch.type)) {
      throw new Error(
        `unknown ticket type "${patch.type}" (expected one of: ${TICKET_TYPES.join(', ')})`,
      );
    }
    columns.type = patch.type === '' ? null : patch.type;
  }
  if (patch.priority !== undefined) {
    columns.priority = patch.priority === '' ? null : patch.priority;
  }
  if (patch.priorityOverride !== undefined) {
    if (patch.priorityOverride !== null && asPriorityLevel(patch.priorityOverride) === undefined) {
      throw new Error(`priorityOverride must be one of ${PRIORITY_LEVELS.join(', ')}`);
    }
    columns.priority_override = patch.priorityOverride;
  }

  const entries = Object.entries(columns);
  if (entries.length === 0) return; // empty patch: no-op
  const sets = entries.map(([col]) => `${col} = ?`);
  sets.push("updated_at = datetime('now')");
  store.db
    .prepare(`UPDATE tickets SET ${sets.join(', ')} WHERE id = ?`)
    .run(...entries.map(([, v]) => v), ticketId);
}

/**
 * A ticket that is the parent of one or more open (non-archived) sub-tasks
 * cannot be archived or hard-deleted (design §3, "Delete and archive"). The
 * sub-tasks are named so the caller can tell the user which ones to finish or
 * archive first. An archived sub-task does NOT gate its parent.
 */
export class TicketHasOpenSubtasksError extends Error {
  /** Keys of the open sub-tasks that blocked the operation, in id order. */
  readonly subtaskKeys: string[];
  constructor(ticketId: number, subtaskKeys: string[]) {
    super(
      `ticket ${formatId('ticket', ticketId)} has open sub-tasks (${subtaskKeys.join(', ')}) — archive or delete them first`,
    );
    this.name = 'TicketHasOpenSubtasksError';
    this.subtaskKeys = subtaskKeys;
  }
}

/**
 * The open (non-archived) direct sub-tasks of `ticketId`, oldest first. Keys
 * fall back to `#<id>` at the call site so a message always names something
 * actionable.
 */
export function listOpenSubtasks(
  store: Store,
  ticketId: number,
): { id: number; key: string | null }[] {
  return store.db
    .prepare(
      'SELECT id, key FROM tickets WHERE subtask_parent_id = ? AND archived_at IS NULL ORDER BY id',
    )
    .all(ticketId) as { id: number; key: string | null }[];
}

/**
 * One direct sub-task, as the parent's `## Sub-tasks` context section reads it
 * (design NDL-70 §7): identity plus the two facts a parent needs — where the
 * delegated work stands and whether it holds the parent.
 */
export interface SubtaskListing {
  id: number;
  key: string | null;
  title: string | null;
  stageCurrent: string | null;
  blocksParent: boolean;
  /** When this sub-task was paused, or null if active. */
  pausedAt: string | null;
  /** Queued to auto-start (`autostart_pending = 1`, v64). */
  autostartPending: boolean;
  /** Claimed and being started (`autostart_pending = 2`). */
  autostartStarting: boolean;
}

/**
 * The non-archived direct sub-tasks of `ticketId`, oldest first. Unlike
 * `listOpenSubtasks` this also carries title/stage/blocking so the parent's
 * context can list the delegated work without a row read per child. Archived
 * sub-tasks are omitted: abandoning one is the sanctioned way to unblock a
 * parent, so it is no longer work the parent is waiting on.
 */
export function listSubtasks(store: Store, ticketId: number): SubtaskListing[] {
  const rows = store.db
    .prepare(
      'SELECT id, key, title, stage_current, blocks_parent, paused_at, autostart_pending FROM tickets WHERE subtask_parent_id = ? AND archived_at IS NULL ORDER BY id',
    )
    .all(ticketId) as {
    id: number;
    key: string | null;
    title: string | null;
    stage_current: string | null;
    blocks_parent: number | null;
    paused_at: string | null;
    autostart_pending: number | null;
  }[];
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    title: r.title,
    stageCurrent: r.stage_current,
    blocksParent: r.blocks_parent === 1,
    pausedAt: r.paused_at ?? null,
    autostartPending: r.autostart_pending === 1,
    autostartStarting: r.autostart_pending === 2,
  }));
}

/** Throw when `ticketId` is the parent of any non-archived sub-task. */
export function assertNoOpenSubtasks(store: Store, ticketId: number): void {
  const open = listOpenSubtasks(store, ticketId);
  if (open.length > 0) {
    throw new TicketHasOpenSubtasksError(
      ticketId,
      open.map((t) => t.key ?? formatId('ticket', t.id)),
    );
  }
}

/**
 * Clear a sub-task's parent link — the detach write (design NDL-70 §5). Guarded
 * by the parent it was expected to still have (`subtask_parent_id = ?`), so a
 * concurrent re-parent/clear cannot be clobbered; returns whether a row matched.
 *
 * `blocks_parent` is zeroed in the SAME statement: the leave-impl gate only
 * exists for a sub-task, so a detached top-level ticket must not carry the flag.
 * A single statement keeps the two facts from ever disagreeing. The autostart
 * queue flag is cleared the same way: a detached ticket is no longer a sub-task
 * the parent's sweep may start.
 */
export function detachSubtaskParent(
  store: Store,
  ticketId: number,
  expectedParentId: number,
): boolean {
  const info = store.db
    .prepare(
      'UPDATE tickets SET subtask_parent_id = NULL, blocks_parent = 0, autostart_pending = 0, autostart_claimed_at = NULL WHERE id = ? AND subtask_parent_id = ?',
    )
    .run(ticketId, expectedParentId);
  return info.changes > 0;
}

/**
 * Clear `approach` from every ticket bound to `approachId`, returning how many
 * rows were cleared.
 *
 * This is the ticket half of an approach uninstall (869eckp0x). Removing the
 * package directory leaves `tickets.approach` pointing at something that no
 * longer exists, and the launcher reports that dangling reference on every
 * session open ("produced no method prompt or loadable artifacts") — forever,
 * because the ticket-form picker DROPS sourced-but-uninstalled approaches, so
 * the stale value is not even offered as an option the user could change. The
 * reference belongs to the approach, not to the ticket, so the uninstall that
 * removed the approach is what clears it.
 *
 * Scoped by project like every other ticket query: the DB is shared by every
 * IDE window, and an uninstall in this workspace must never rewrite another
 * project's tickets. Archived tickets ARE included — a dangling reference is
 * just as dangling after an unarchive.
 */
export function clearApproachFromTickets(
  store: Store,
  approachId: string,
  scope: ProjectScope = {},
): number {
  const { sql, params } = scopeClause(scope);
  const where = whereClause('approach = ?', sql);
  const info = store.db
    .prepare(`UPDATE tickets SET approach = NULL, updated_at = datetime('now') ${where}`)
    .run(approachId, ...params);
  return Number(info.changes);
}

/**
 * Archive a ticket (soft-delete): stamp `archived_at` now. Idempotent-ish — an
 * already-archived ticket gets a fresh timestamp. Single-writer discipline.
 *
 * Refused when the ticket is the parent of any non-archived sub-task (design
 * §3): a parent whose work is still carved out cannot itself disappear. An
 * archived sub-task does not gate its parent, so abandoning a sub-task is a
 * legitimate way to unblock the parent.
 */
export function archiveTicket(store: Store, ticketId: number): void {
  assertNoOpenSubtasks(store, ticketId);
  store.db
    // Unqueued in the same write: archived work must never auto-start.
    .prepare("UPDATE tickets SET archived_at = datetime('now'), autostart_pending = 0, autostart_claimed_at = NULL, memory_wait = 0, memory_wait_at = NULL, memory_claimed_at = NULL, memory_wait_note = NULL, memory_wait_owner = NULL, updated_at = datetime('now') WHERE id = ?")
    .run(ticketId);
}

/**
 * Unarchive a ticket: clear `archived_at` and reset `created_at` so it sorts to top.
 *
 * A ticket unarchived while still at `done` also gets its done stage's
 * `ended_at` re-stamped to now: that timestamp IS the auto-archive clock
 * (store/doneArchive.ts), so without the reset the next sweep tick would
 * re-archive the ticket the user just brought back — "unarchived" would last
 * a minute instead of a full delay (869eck7my).
 */
export function unarchiveTicket(store: Store, ticketId: number): void {
  store.db
    .prepare("UPDATE tickets SET archived_at = NULL, created_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(ticketId);
  const ticket = getBareTicket(store, ticketId);
  if (ticket.stageCurrent === 'done') {
    setStage(store, ticketId, 'done', { endedAt: nowIso() });
  }
}

/**
 * Pause task execution: stamp `paused_at` now so driver, auto-heal, graph runs,
 * and automated session launches skip this ticket. Single-writer discipline.
 */
export function pauseTicket(store: Store, ticketId: number): void {
  store.db
    .prepare("UPDATE tickets SET paused_at = datetime('now'), updated_at = datetime('now') WHERE id = ?")
    .run(ticketId);
  // A pause is a person's call to look first: a resume must not re-ship on its own (T1095, @arch:AP-06).
  store.db.prepare('UPDATE autopilot_tickets SET ci_round_at = NULL WHERE ticket_id = ?').run(ticketId);
}

/**
 * Resume task execution (unpause): clear `paused_at`. Single-writer discipline.
 */
export function unpauseTicket(store: Store, ticketId: number): void {
  store.db
    .prepare("UPDATE tickets SET paused_at = NULL, updated_at = datetime('now') WHERE id = ?")
    .run(ticketId);
}

/**
 * Record the servers-stop-on-done state ('asked' | 'stopped' | 'kept' | 'auto' | 'off').
 * Idempotency barrier so the done paths cannot double-prompt or double-stop.
 */
export function setTicketServersOnDone(
  store: Store,
  ticketId: number,
  state: ServersOnDoneState,
): void {
  store.db
    .prepare("UPDATE tickets SET servers_on_done = ?, updated_at = datetime('now') WHERE id = ?")
    .run(state, ticketId);
}

/** Related tables keyed by `ticket_id`, cleared on hard-delete (no FK cascade).
 *
 * The four append-only/current-state evidence tables (`gate_runs`, `stage_runs`,
 * `phase_marks`, `merge_checks`) declare no FK to `tickets` — a hard delete used
 * to leave their rows answering queries by a ticket id nothing owns. They are
 * ticket-owned evidence and die with the ticket (archive keeps them), so they
 * belong HERE, not as a cascade: the explicit leaf-first delete is the product
 * deletion contract, never SQLite's discovery. */
const TICKET_CHILD_TABLES = [
  'stages',
  // Leaf before its parent: `gate_runs.stage_run_id` references `stage_runs`
  // (ON DELETE SET NULL), so the rows that name a run go first.
  'gate_runs',
  'stage_runs',
  'phase_marks',
  'merge_checks',
  'worktrees',
  'worktree_archives',
  'port_allocations',
  'baseline_refs',
  'servers',
  'prs',
  'pr_feedback',
  'ticket_attachments',
  'test_logs',
  'test_hooks',
  // Relations authored ON the ticket die with it. A relation whose TARGET is the
  // deleted ticket is NOT deleted — its `target_ticket_id` is SET NULL and its
  // `target_ref` remains, so a deleted blocker degrades to a bare ref.
  'ticket_relations',
] as const;

/**
 * The extension's `<globalStorage>/baseline-review/` folder name, spelled here
 * because the store must never import `src/ui/**` (`scripts/arch-layers.json`:
 * `store` is core, `ui` is view). `baselineReviewRoot` in
 * `ui/dashboard/baselineRows.ts` is the owner of the same path.
 */
const BASELINE_REVIEW_DIR = 'baseline-review';

/**
 * Hard-delete a ticket and all its child rows in a transaction. There are no FK
 * cascades on the child tables (except `process_runs`, which cascades off
 * `tickets`), so each is cleared explicitly. Irreversible — the caller (UI)
 * confirms first.
 *
 * The ORDER is the product deletion contract (v27), not SQLite's discovery: the
 * global accounting ledger is detached FIRST so its rows survive the delete,
 * then every execution-attribution column is cleared so evidence rows can be
 * removed leaf-first, THEN ticket-owned evidence (findings, then the process
 * runs that are the roots of the `ON DELETE SET NULL` references) goes, then
 * the graph evidence subtree leaf-first (Slice 2 Task 8: tokens, overrides,
 * leases, workspaces, artifact instances, node runs, planner runs, revisions,
 * graph runs — no `ON DELETE CASCADE` fires on any of the nine, correctness
 * never depends on a cascade), and only finally the older child tables and the
 * ticket row itself. With foreign keys ON, any other order can surface a
 * `SQLITE_CONSTRAINT_FOREIGNKEY` — or, worse, silently delete spend that
 * belongs to the ledger, not the ticket.
 *
 * When `graphBytesRoot` (the `<globalStorage>/graph/<projectSlug>` directory)
 * is provided, the ticket's graph byte subtree is removed AFTER the rows
 * commit — the retention sweep covers the case where it is absent. Likewise
 * `artifactsRoot` (the `<globalStorage>/artifacts` directory) removes the
 * ticket's gate console-log dir AND the sibling baseline-review image cache
 * (`<globalStorage>/baseline-review/<ticketId>`, a cache the overlay
 * re-creates — @arch:BASELINE-REVIEW), with the same sweep covering the absent
 * case. Archive removes nothing (see archiveTicket).
 */
export function deleteTicket(
  store: Store,
  ticketId: number,
  graphBytesRoot?: string,
  artifactsRoot?: string,
): void {
  assertNoOpenSubtasks(store, ticketId);
  const del = store.db.transaction((): void => {
    // 1. Detach the global accounting ledger. `token_usage` is shared global
    // spend, not ticket-owned evidence: its rows survive the ticket as
    // unattributed counts, exactly like the rows recorded before the ticket
    // existed. `review_findings` has no `ticket_id` detachment — a finding is
    // ticket-owned evidence and dies with the ticket.
    store.db
      .prepare('UPDATE token_usage SET ticket_id = NULL WHERE ticket_id = ?')
      .run(ticketId);
    // 2. Clear every execution-attribution column present in the final schema,
    // so the deletions below never fire an FK action against a row about to be
    // deleted for another reason. token_usage rows were just detached, so they
    // are found through the ticket's own process runs — the same rows this
    // step clears attribution on.
    store.db
      .prepare(
        `UPDATE token_usage SET process_run_id = NULL
          WHERE process_run_id IN (SELECT id FROM process_runs WHERE ticket_id = ?)`,
      )
      .run(ticketId);
    store.db
      .prepare('UPDATE review_findings SET process_run_id = NULL WHERE ticket_id = ?')
      .run(ticketId);
    // 3. Delete ticket-owned evidence leaf-first: findings first, then the
    // process runs they (and the usage rows) referenced — the roots of the
    // v27 `ON DELETE SET NULL` columns. Both are deleted explicitly rather
    // than left to `ON DELETE CASCADE` from `tickets`, because evidence
    // cleanup is the ticket's contract, not SQLite's discovery.
    store.db.prepare('DELETE FROM review_findings WHERE ticket_id = ?').run(ticketId);
    store.db.prepare('DELETE FROM process_runs WHERE ticket_id = ?').run(ticketId);
    // 4. Graph evidence, leaf-first per graph run (Slice 2 Task 8). No
    // `ON DELETE CASCADE` is added to any graph table's ticket reference;
    // correctness never depends on a cascade firing. token_usage rows already
    // detached keep their spend and get their graph FKs SET NULL here. The
    // cascade lives in the graph store (NDL-38), not here.
    for (const graphRunId of graphRunIdsForTicket(store.db, ticketId)) {
      deleteGraphRunData(store.db, graphRunId);
    }
    // Mailbox rows name the ticket on either side; deleted explicitly (the
    // v64 FKs also cascade, but correctness never depends on a cascade).
    store.db
      .prepare('DELETE FROM ticket_messages WHERE to_ticket_id = ? OR from_ticket_id = ?')
      .run(ticketId, ticketId);
    // A relation whose TARGET is this ticket degrades to its `target_ref` via
    // `ON DELETE SET NULL`. A row with neither a ref nor a proposal has nothing
    // to degrade to, and the SET NULL would violate the at-least-one-target
    // CHECK — so drop those rows first. Rows with a ref survive as bare refs.
    store.db
      .prepare(
        'DELETE FROM ticket_relations WHERE target_ticket_id = ? AND target_ref IS NULL AND target_proposal_id IS NULL',
      )
      .run(ticketId);
    // Rows that still target a proposal this ticket was accepted from can never
    // resolve (the proposal is no longer pending): a deleted dependency must not
    // block, so drop them the way discarding the proposal does.
    store.db
      .prepare(
        'DELETE FROM ticket_relations WHERE target_proposal_id IN (SELECT id FROM planning_proposals WHERE ticket_id = ?)',
      )
      .run(ticketId);
    // Inverse provider rows this ticket's brief authored live on OTHER tickets
    // (`origin_ticket_id`); delete them explicitly rather than relying on the
    // FK cascade, matching the invariant above.
    store.db.prepare('DELETE FROM ticket_relations WHERE origin_ticket_id = ?').run(ticketId);
    for (const table of TICKET_CHILD_TABLES) {
      store.db.prepare(`DELETE FROM ${table} WHERE ticket_id = ?`).run(ticketId);
    }
    store.db.prepare('DELETE FROM tickets WHERE id = ?').run(ticketId);
  });
  del();
  if (graphBytesRoot !== undefined) {
    rmSync(join(graphBytesRoot, String(ticketId)), { recursive: true, force: true });
  }
  if (artifactsRoot !== undefined) {
    rmSync(join(artifactsRoot, String(ticketId)), { recursive: true, force: true });
    // The baseline-review image cache is a SIBLING of `artifacts/` and a cache,
    // not evidence (@arch:BASELINE-REVIEW): the overlay re-creates each image
    // from git. Removed here too — the store never imports `src/ui/**` (layer
    // rules), so the folder name is spelled locally.
    rmSync(join(dirname(artifactsRoot), BASELINE_REVIEW_DIR, String(ticketId)), {
      recursive: true,
      force: true,
    });
  }
}

/**
 * List tickets with their stage rows, ordered by created_at descending (most recent first),
 * with id descending as tiebreaker. Archived tickets are excluded by default;
 * pass `{ includeArchived: true }` to include them (the Archived facet / "show archived" path).
 */
export function listTickets(
  store: Store,
  opts: { includeArchived?: boolean } & ProjectScope = {},
): TicketWithStages[] {
  const { sql, params } = scopeClause(opts);
  const where = whereClause(opts.includeArchived ? '' : 'archived_at IS NULL', sql);
  const rows = store.db
    .prepare(`SELECT * FROM tickets ${where} ORDER BY created_at DESC, id DESC`)
    .all(...params) as TicketRow[];
  return withStages(store, rows);
}

/** Ids per `IN (...)` stage batch, well under SQLite's bound-variable limit. */
const STAGE_BATCH_SIZE = 500;

/**
 * Attach each ticket's stage rows with one query per batch of ids, not one per
 * ticket: a project with hundreds of archived tickets otherwise costs hundreds
 * of statements on every sidebar refresh.
 */
function withStages(store: Store, rows: readonly TicketRow[]): TicketWithStages[] {
  const byTicket = new Map<number, Stage[]>();
  for (let i = 0; i < rows.length; i += STAGE_BATCH_SIZE) {
    const ids = rows.slice(i, i + STAGE_BATCH_SIZE).map((r) => r.id);
    const marks = ids.map(() => '?').join(',');
    const stageRows = store.db
      .prepare(`SELECT * FROM stages WHERE ticket_id IN (${marks})`)
      .all(...ids) as Array<Parameters<typeof rowToStage>[0] & { ticket_id: number }>;
    for (const sr of stageRows) {
      const list = byTicket.get(sr.ticket_id) ?? [];
      list.push(rowToStage(sr));
      byTicket.set(sr.ticket_id, list);
    }
  }
  return rows.map((r) =>
    withHostRerunning(store, withShipCi(store, { ...rowToTicket(r), stages: byTicket.get(r.id) ?? [] })),
  );
}

/** Attach the derived `hostRerunning` reading; only a ticket at the fix stage costs a query. */
function withHostRerunning(store: Store, t: TicketWithStages): TicketWithStages {
  if (t.stageCurrent !== 'fix') return t;
  return { ...t, hostRerunning: readHostRerunning(store, t.id) };
}

/** Attach the derived `shipCi` and `deliverRunning` readings; only a ship/awaiting-merge ticket costs a query. */
function withShipCi(store: Store, t: TicketWithStages): TicketWithStages {
  if (!isShipAwaitingMerge(t)) return t;
  try {
    return { ...t, shipCi: readShipCi(store, t.id), deliverRunning: readDeliverRunning(store, t.id) };
  } catch (err) {
    reportShipCiFailure(t.id, err);
    // The reading is display-only: a table that cannot be read (for example a
    // dropped merge_checks) must not fail a ticket load. Null is the safe
    // answer: the ticket keeps its amber "Needs you" reading.
    return { ...t, shipCi: null, deliverRunning: false };
  }
}

/** List only archived tickets (the Archived facet view), ordered by created_at descending with id desc tiebreaker. */
export function listArchivedTickets(
  store: Store,
  scope: ProjectScope = {},
): TicketWithStages[] {
  const { sql, params } = scopeClause(scope);
  const where = whereClause('archived_at IS NOT NULL', sql);
  const rows = store.db
    .prepare(`SELECT * FROM tickets ${where} ORDER BY created_at DESC, id DESC`)
    .all(...params) as TicketRow[];
  return withStages(store, rows);
}

/**
 * The archived tickets' `id` and `key` only, same order as `listArchivedTickets`.
 * The sidebar reads this outside the Archived facet: it needs the count and the
 * parent-key lookup, not every column and every stage row.
 */
export function listArchivedTicketKeys(
  store: Store,
  scope: ProjectScope = {},
): Array<{ id: number; key: string | null }> {
  const { sql, params } = scopeClause(scope);
  const where = whereClause('archived_at IS NOT NULL', sql);
  return store.db
    .prepare(`SELECT id, key FROM tickets ${where} ORDER BY created_at DESC, id DESC`)
    .all(...params) as Array<{ id: number; key: string | null }>;
}
