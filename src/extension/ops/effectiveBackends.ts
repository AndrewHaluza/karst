/**
 * Which sandbox backends are ON for this window (T1417). The project's
 * `agentBackends` is not the only source: a ticket override turns the feature on
 * for that ticket, also when the project map is absent. Host steps, gates and the
 * boot reconcile ask this GLOBAL question (is the feature on at all?); the
 * per-ticket backend is a separate lookup (`effectiveTicketBackend`).
 *
 * Host-agnostic: no `vscode` import, plain store reads (ops ratchet).
 */
import { isSshBackend, parseTicketBackend, selectedSandboxBackends, type TicketBackend } from '../../agent/backendChoices.js';
import type { Manifest } from '../../manifest/types.js';
import type { Store } from '../../store/db.js';

/** The sandbox kinds a selection can turn on. `ssh` covers every `ssh:<remote>` value. */
export type SandboxSelectionKind = 'sbx' | 'docker' | 'ssh';

const ORDER: readonly SandboxSelectionKind[] = ['sbx', 'docker', 'ssh'];

/**
 * The project selection plus the overrides of open tickets (T1417). `projectId`
 * scopes the ticket read to this window's project; absent reads every project (a
 * deliberate over-inclusion: the caller only asks whether any sandbox can exist).
 */
export function effectiveSelectedBackends(manifest: Manifest | undefined, store: Store, projectId?: number): readonly SandboxSelectionKind[] {
  const chosen = new Set<SandboxSelectionKind>(selectedSandboxBackends(manifest?.agentBackends));
  for (const override of openTicketBackends(store, projectId)) {
    const kind = kindOf(override);
    // Stryker disable next-line ConditionalExpression: equivalent, a null kind is dropped by the ORDER filter
    if (kind !== null) chosen.add(kind);
  }
  return ORDER.filter((kind) => chosen.has(kind));
}

/** The union of several selections, in the stable `sbx`, `docker`, `ssh` order. */
export function mergeSelectedBackends(...selections: ReadonlyArray<readonly SandboxSelectionKind[]>): readonly SandboxSelectionKind[] {
  const chosen = new Set<SandboxSelectionKind>(selections.flat());
  return ORDER.filter((kind) => chosen.has(kind));
}

/** The stored override of every open (not archived) ticket, parsed by the one validator (a stray value reads as none). */
function openTicketBackends(store: Store, projectId: number | undefined): readonly TicketBackend[] {
  const sql = projectId === undefined
    ? 'SELECT agent_backend FROM tickets WHERE archived_at IS NULL'
    : 'SELECT agent_backend FROM tickets WHERE archived_at IS NULL AND project_id = ?';
  const rows = (projectId === undefined ? store.db.prepare(sql).all() : store.db.prepare(sql).all(projectId)) as ReadonlyArray<{ agent_backend: string | null }>;
  return rows.map((row) => parseTicketBackend(row.agent_backend)).filter((value): value is TicketBackend => value !== null);
}

/** The sandbox kind a stored value selects; `host` selects none. */
function kindOf(value: TicketBackend): SandboxSelectionKind | null {
  // Stryker disable next-line ConditionalExpression,StringLiteral: equivalent, the ORDER filter drops a `host` kind
  if (value === 'host') return null;
  return isSshBackend(value) ? 'ssh' : value;
}
