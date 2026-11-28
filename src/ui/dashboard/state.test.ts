import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openStore, type Store } from '../../store/db.js';
import { createTicket, getTicket, updateTicketFields, setAgentState } from '../../store/tickets.js';
import { setStage } from '../../store/stages.js';
import { transition } from '../../workflow/machine.js';
import { recordGateRun, HOST_RERUN_SOURCE } from '../../store/gateRuns.js';
import { setMergeCheck } from '../../store/mergeChecks.js';
import { recordPhaseMark } from '../../store/phaseMarks.js';
import { recordTokenUsage } from '../../store/tokenUsage.js';
import { createPlanningSession } from '../../store/planningSessions.js';
import { insertProposal, markProposalAccepted, discardProposal } from '../../store/planningProposals.js';
import { addRelation } from '../../store/ticketRelations.js';
import { upsertProject } from '../../store/projects.js';
import { openProcessRun } from '../../store/processRuns.js';
import { openStageRun } from '../../store/stageRuns.js';
import { parkGateStage } from '../../store/stageBlocks.js';
import { openRecoveryRound } from '../../store/recoveryRounds.js';
import { reconcilePrFeedback } from '../../store/prFeedback.js';
import { FIX_ATTEMPT_CAP } from '../../workflow/fixAttempts.js';
import type {
  PrFeedbackSnapshot,
  PrReviewAuthor,
  PrReviewThread,
} from '../../model/prReview.js';
import { recordFindings } from '../../store/reviewFindings.js';
import { recordPlacement } from '../../store/placement.js';
import { MAX_DIAGNOSTIC_CHARS } from '../../model/diagnosticText.js';
import { formatTime } from '../../model/inside/types.js';
import { attemptKey } from '../../model/inside/rounds.js';
import { InsideActionRegistry } from './insideActions.js';
import { buildDashboardPriority, buildDashboardState } from './state.js';
import { emptyCapabilityIdentity } from './stateAgent.js';
import { agentContextFor } from './resolvers.js';
import { ticketLaunchFields } from '../../approaches/graph/profileResolver.js';
import type { ArtifactSummary } from '../../model/artifacts.js';
import { fullPreset, graphApproach, manifest, repo } from '../../manifest/fixtures.js';
import { PRESET_CAPABILITIES, type AgentProvider } from '../../manifest/types.js';

describe('buildDashboardState', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  it('collects ticket, ordered stepper, servers, worktrees, prs', () => {
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    setStage(store, t.id, 'scope', { status: 'passed' });
    store.db
      .prepare(
        `INSERT INTO servers (ticket_id, repo, host, port, pid, status, log_path)
         VALUES (?, 'web', 'localhost', 5173, 1, 'running', '/tmp/x')`,
      )
      .run(t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.ticketId).toBe(t.id);
    expect(state.title).toBe('thing');
    expect(state.stageCurrent).toBe('scope');
    // stepper ordered by STAGE_KEYS, scope first + passed
    expect(state.stepper[0]!.stageKey).toBe('scope');
    expect(state.stepper[0]!.status).toBe('passed');
    expect(state.stepper.map((s) => s.stageKey)).toEqual([
      'scope', 'impl', 'uat', 'review', 'fix', 'ship', 'done',
    ]);
    expect(state.servers).toHaveLength(1);
    expect(state.servers[0]!.port).toBe(5173);
    expect(state.sharedServers).toEqual([]);
    expect(state.worktrees).toEqual([]);
    expect(state.prs).toEqual([]);
    // No evidence → no artifacts section (spec §4.1: absence, never empty).
    expect(state.artifacts).toEqual([]);
  });

  it('places the injected shared services beside the ticket rows', () => {
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    const shared = {
      id: 5,
      service: 'api',
      status: 'running' as const,
      host: 'localhost',
      port: 4000,
      logPath: '/tmp/api.log',
      container: null,
      baseBranch: 'develop',
      checkoutPath: '/repo/.karst/baseline/api',
      sharedWith: 'no other live tickets',
      missingReason: null,
      dependents: [],
    };

    const state = buildDashboardState(
      store, t.id,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined,
      () => [shared],
    );

    expect(state.sharedServers).toEqual([shared]);
    // `servers` keeps its own meaning: the shared half never leaks into it.
    expect(state.servers).toEqual([]);
  });

  it('resolves the PR repo to its manifest NAME and stamps adaptively', () => {    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    setStage(store, t.id, 'ship', { status: 'passed' });
    store.db
      .prepare(
        `INSERT INTO prs (ticket_id, repo, number, url, status, head_ref, base_ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id,
        '/wt/web',
        42,
        'https://github.com/o/r/pull/42',
        'open',
        'karst/feat/x',
        'develop',
        new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
      );
    const state = buildDashboardState(
      store, t.id,
      undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined,
      (repo) => (repo === '/wt/web' ? 'web' : undefined),
    );
    // The NAME wins over the display path; the identity stays the path.
    expect(state.prs[0]!.repoDisplay).toBe('web');
    expect(state.prs[0]!.repo).toBe('/wt/web');
    // Adaptive stamp: fresh → relative label, full stamp preserved for the tooltip.
    expect(state.prs[0]!.opened).toMatch(/^opened \d+h ago$/);
    expect(state.prs[0]!.openedTitle).toMatch(/^opened /);
  });

  it('builds the sandbox card only under a sandbox backend, honouring the ticket opt-out', () => {
    const t = createTicket(store, { key: 'PROJ-7', title: 'sb' });
    const withBackend = (backend: 'host' | 'sbx' | 'docker' | undefined) =>
      buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'claude', { agentBackends: backend ? { claude: backend } : undefined }).sandbox;
    expect(withBackend(undefined)).toMatchObject({ backend: 'host', workspace: 'worktree', actions: false, hostProtection: 'prompted' });
    expect(withBackend('host')).toMatchObject({ backend: 'host', workspace: 'worktree', actions: false, hostProtection: 'prompted' });
    expect(withBackend('sbx')).toMatchObject({ backend: 'sbx', core: 'claude', workspace: 'clone', actions: true });
    expect(withBackend('docker')).toMatchObject({ backend: 'host', note: 'claude: docker backend unsupported', actions: false });
    updateTicketFields(store, t.id, { agentBackend: 'host' });
    expect(withBackend('sbx')).toMatchObject({ backend: 'host', note: 'ticket opted out of the sandbox backend', actions: true });
  });

  it('shows the sandbox card by the ticket session core, not by any core', () => {
    const t = createTicket(store, { key: 'PROJ-8', title: 'cores' });
    const agentBackends = { opencode: 'docker' } as const;
    expect(buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'claude', { agentBackends }).sandbox)
      .toMatchObject({ backend: 'host', core: 'claude' });
    expect(buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'opencode', { agentBackends }).sandbox)
      .toMatchObject({ backend: 'docker', core: 'opencode', workspace: 'clone' });
  });

  it('builds sandbox strip from recorded placement or resolved core (T824)', () => {
    const t = createTicket(store, { key: 'T824', title: 'strip' });
    const agentContext = {
      agentBackends: { opencode2: 'docker' } as const,
      capabilityIdentity: {
        ...emptyCapabilityIdentity(),
        implementation: { provider: 'claude' as const, model: 'claude-sonnet-5', effort: null },
      },
    };

    // 1. With recorded host placement with core claude: host strip, core claude, no actions
    recordPlacement(store, t.id, { backend: 'host', core: 'claude', sandboxName: null, reason: 'agentBackends.claude: host' }, null);
    const hostState = buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'opencode2', agentContext);
    expect(hostState.sandbox).toEqual({
      backend: 'host',
      core: 'claude',
      workspace: 'worktree',
      network: 'none (host)',
      actions: false,
      carry: false,
      hostProtection: 'prompted',
      shell: { available: false, why: 'No sandbox yet' },
    });
    expect(hostState.agentSession.provider).toBe('claude');

    // 2. Same without a placement: strip core is claude matching header
    const tNoPlacement = createTicket(store, { key: 'T824-NP', title: 'strip-no-placement' });
    const noPlacementState = buildDashboardState(store, tNoPlacement.id, undefined, undefined, undefined, undefined, 'opencode2', agentContext);
    expect(noPlacementState.sandbox).toEqual({
      backend: 'host',
      core: 'claude',
      workspace: 'worktree',
      network: 'none (host)',
      actions: false,
      carry: false,
      hostProtection: 'prompted',
      shell: { available: false, why: 'No sandbox yet' },
    });
    expect(noPlacementState.agentSession.provider).toBe('claude');

    // 3. A docker placement with core opencode2: docker strip, OpenCode v2
    const tDocker = createTicket(store, { key: 'T824-DOC', title: 'strip-docker' });
    recordPlacement(store, tDocker.id, { backend: 'docker', core: 'opencode2', sandboxName: 'karst-1', reason: null }, null);
    const dockerState = buildDashboardState(store, tDocker.id, undefined, undefined, undefined, undefined, 'claude', {});
    expect(dockerState.sandbox).toEqual({
      backend: 'docker',
      core: 'opencode2',
      workspace: 'clone',
      network: 'allowlist proxy on an internal network',
      actions: true,
      carry: false,
      shell: { available: false, why: 'No sandbox yet' },
    });

    // 4. Recorded host placement with no core: shows host layout with core resolved as in no-placement case
    const tHostNoCore = createTicket(store, { key: 'T824-HNC', title: 'strip-host-no-core' });
    recordPlacement(store, tHostNoCore.id, { backend: 'host', core: null, sandboxName: null, reason: 'host' }, null);
    const hostNoCoreState = buildDashboardState(store, tHostNoCore.id, undefined, undefined, undefined, undefined, 'opencode2', agentContext);
    expect(hostNoCoreState.sandbox).toMatchObject({
      backend: 'host',
      core: 'claude',
      workspace: 'worktree',
      actions: false,
    });

    // 5. No recorded placement, no capability identity: resolves agentProvider, then sessionProvider, then defaultProvider, then claude
    const tFallback = createTicket(store, { key: 'T824-FB', title: 'fallback' });
    store.db.prepare("UPDATE tickets SET session_provider = 'codex' WHERE id = ?").run(tFallback.id);
    const fallbackState = buildDashboardState(store, tFallback.id, undefined, undefined, undefined, undefined, 'opencode2', {});
    expect(fallbackState.sandbox).toMatchObject({
      backend: 'host',
      core: 'codex',
    });
    expect(fallbackState.agentSession.provider).toBe('codex');
  });

  it('passes the manifest agentSandbox opt-in to the host strip', () => {
    const t = createTicket(store, { key: 'PROJ-9', title: 'native' });
    const sandbox = (agentSandbox: boolean) =>
      buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'claude', { agentSandbox }).sandbox;
    expect(sandbox(true)).toMatchObject({ backend: 'host', hostProtection: 'core-native' });
    expect(sandbox(false)).toMatchObject({ backend: 'host', hostProtection: 'prompted' });
  });

  it('carries the parent relationship for a follow-up and null otherwise', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    const child = createTicket(store, {
      key: 'PROJ-1-fu1',
      title: 'root work',
      parentTicketId: parent.id,
    });
    const childState = buildDashboardState(store, child.id);
    expect(childState.parent).toEqual({ key: 'PROJ-1', ref: `T${parent.id} · PROJ-1`, title: 'root work' });
    expect(buildDashboardState(store, parent.id).parent).toBeNull();
  });

  it('carries the prefixed id label and no origin for a hand-made ticket', () => {
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    const state = buildDashboardState(store, t.id);
    expect(state.idLabel).toBe(`T${t.id}`);
    expect(state.origin).toBeNull();
  });

  it('builds the structured origin of a ticket filed from a draft, with the session facts and draft counts', () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const session = createPlanningSession(store, { projectId, title: 'Plan the header', core: 'claude', model: 'm1' });
    const draft = insertProposal(store, session.id, { title: 'D', description: 'd', summary: 's', repos: [] });
    insertProposal(store, session.id, { title: 'pending one', description: 'd', summary: 's', repos: [] });
    insertProposal(store, session.id, { title: 'pending two', description: 'd', summary: 's', repos: [] });
    const t = createTicket(store, { key: 'PROJ-2', title: 'from draft', projectId });
    markProposalAccepted(store, draft, t.id);
    const second = insertProposal(store, session.id, { title: 'accepted too', description: 'd', summary: 's', repos: [] });
    markProposalAccepted(store, second, createTicket(store, { key: 'PROJ-3', title: 'another', projectId }).id);
    const discarded = insertProposal(store, session.id, { title: 'discarded one', description: 'd', summary: 's', repos: [] });
    discardProposal(store, discarded);

    expect(buildDashboardState(store, t.id).origin).toEqual({
      draftRef: `D${draft}`,
      session: {
        id: session.id,
        ref: `P${session.id}`,
        title: 'Plan the header',
        status: 'filed',
        core: 'claude',
        model: 'm1',
        drafts: { accepted: 2, pending: 2, discarded: 1 },
        createdAt: session.createdAt,
      },
    });
  });

  it('degrades to no origin when the planning session was deleted', () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const session = createPlanningSession(store, { projectId, title: 'Plan', core: 'claude', model: null });
    const draft = insertProposal(store, session.id, { title: 'D', description: 'd', summary: 's', repos: [] });
    const t = createTicket(store, { key: 'PROJ-4', title: 'from draft', projectId });
    markProposalAccepted(store, draft, t.id);
    expect(buildDashboardState(store, t.id).origin).not.toBeNull();
    store.db.prepare('DELETE FROM planning_sessions WHERE id = ?').run(session.id);
    expect(buildDashboardState(store, t.id).origin).toBeNull();
  });

  it('degrades to null when the linked parent was hard-deleted', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    const child = createTicket(store, {
      key: 'PROJ-1-fu1',
      title: 'root work',
      parentTicketId: parent.id,
    });
    store.db.prepare('DELETE FROM tickets WHERE id = ?').run(parent.id);
    expect(buildDashboardState(store, child.id).parent).toBeNull();
  });

  it('carries the sub-task composition relation distinctly from the follow-up line (NDL-76)', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    const sub = createTicket(store, {
      key: 'PROJ-1-s1',
      title: 'part of it',
      subtaskParentId: parent.id,
    });
    const subState = buildDashboardState(store, sub.id);
    expect(subState.subtaskParent).toEqual({ key: 'PROJ-1', ref: `T${parent.id} · PROJ-1`, title: 'root work' });
    // The two relations are orthogonal: a sub-task is not a follow-up.
    expect(subState.parent).toBeNull();
    expect(buildDashboardState(store, parent.id).subtaskParent).toBeNull();
  });

  it('marks a sub-task queued only while autostart is pending at scope', () => {
    const parent = createTicket(store, { key: 'PROJ-9', title: 'root' });
    const queued = createTicket(store, { key: 'PROJ-9-s1', title: 'q', subtaskParentId: parent.id, autostartPending: true });
    createTicket(store, { key: 'PROJ-9-s2', title: 'idle', subtaskParentId: parent.id });
    const started = createTicket(store, { key: 'PROJ-9-s3', title: 's', subtaskParentId: parent.id, autostartPending: true });
    store.db.prepare("UPDATE tickets SET stage_current = 'impl' WHERE id = ?").run(started.id);

    const rows = buildDashboardState(store, parent.id).subtasks;
    expect(rows.map((r) => [r.id, r.autostart])).toEqual([
      [queued.id, 'queued'],
      [queued.id + 1, null],
      [started.id, null],
    ]);
    store.db.prepare('UPDATE tickets SET autostart_pending = 2 WHERE id = ?').run(queued.id);
    expect(buildDashboardState(store, parent.id).subtasks[0]!.autostart).toBe('starting');
  });

  it('lists direct sub-tasks with glyph, stage, blocking and n/m progress (NDL-76)', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    const first = createTicket(store, {
      key: 'PROJ-1-s1',
      title: 'first',
      subtaskParentId: parent.id,
    });
    const blocking = createTicket(store, {
      key: 'PROJ-1-s2',
      title: 'second',
      subtaskParentId: parent.id,
      blocksParent: true,
    });
    // Move the first sub-task to the terminal stage so progress reads 1/2.
    setStage(store, first.id, 'done', { status: 'passed', verdict: 'merged' });
    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id = ?").run(first.id);

    const state = buildDashboardState(store, parent.id);
    expect(state.subtasks.map((s) => s.key)).toEqual(['PROJ-1-s1', 'PROJ-1-s2']);
    expect(state.subtasks[0]!.done).toBe(true);
    expect(state.subtasks[0]!.stageClass).toBe('stg-done');
    expect(state.subtasks[1]!.blocking).toBe(true);
    expect(state.subtasks[1]!.done).toBe(false);
    expect(state.subtaskProgress).toEqual({ done: 1, total: 2 });
    expect(state.subtasks[1]!.id).toBe(blocking.id);
  });

  it('offers Add sub-task only while the parent can still gain one (NDL-76)', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    expect(buildDashboardState(store, parent.id).canAddSubtask).toBe(true);
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(parent.id);
    expect(buildDashboardState(store, parent.id).canAddSubtask).toBe(false);
    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id = ?").run(parent.id);
    expect(buildDashboardState(store, parent.id).canAddSubtask).toBe(false);
  });

  it('offers Detach from parent only for a non-blocking, not-done, childless sub-task (NDL-77)', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    const blocking = createTicket(store, {
      key: 'PROJ-1-s1',
      title: 'blocks',
      subtaskParentId: parent.id,
      blocksParent: true,
    });
    const free = createTicket(store, {
      key: 'PROJ-1-s2',
      title: 'free',
      subtaskParentId: parent.id,
    });

    // A top-level ticket and a blocking child never offer detach.
    expect(buildDashboardState(store, parent.id).canDetachSubtask).toBe(false);
    expect(buildDashboardState(store, blocking.id).canDetachSubtask).toBe(false);
    expect(buildDashboardState(store, free.id).canDetachSubtask).toBe(true);

    // A child of its own hides it: the rebase would rewrite that child's base.
    createTicket(store, { key: 'PROJ-1-s2-s1', title: 'grandchild', subtaskParentId: free.id });
    expect(buildDashboardState(store, free.id).canDetachSubtask).toBe(false);

    // A done sub-task is already leaving the stack.
    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id = ?").run(blocking.id);
    expect(buildDashboardState(store, blocking.id).canDetachSubtask).toBe(false);

    // A closed sub-task (and the Reopen it also offers) can still leave the stack.
    const closed = createTicket(store, { key: 'PROJ-1-s3', title: 'closed', subtaskParentId: parent.id });
    store.db.prepare("UPDATE tickets SET stage_current = 'closed' WHERE id = ?").run(closed.id);
    expect(buildDashboardState(store, closed.id)).toMatchObject({ canDetachSubtask: true, canReopen: true, canClose: false });
  });

  it('offers Close only to an unfinished, unarchived ticket and Reopen only to a closed one', () => {
    const t = createTicket(store, { key: 'PROJ-9', title: 'work' });
    expect(buildDashboardState(store, t.id)).toMatchObject({ canClose: true, canReopen: false });

    store.db.prepare("UPDATE tickets SET stage_current = 'closed' WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id)).toMatchObject({ canClose: false, canReopen: true });

    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id)).toMatchObject({ canClose: false, canReopen: false });

    store.db.prepare("UPDATE tickets SET stage_current = 'impl', archived_at = datetime('now') WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id)).toMatchObject({ canClose: false, canReopen: false });
  });

  it('offers Archive only to a ticket that is not archived yet', () => {
    const t = createTicket(store, { key: 'PROJ-10', title: 'work' });
    expect(buildDashboardState(store, t.id).canArchive).toBe(true);
    store.db.prepare("UPDATE tickets SET archived_at = datetime('now') WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id).canArchive).toBe(false);
  });

  it('offers Deliver to PR only at ship with an open PR and measured missing commits', () => {
    const t = createTicket(store, { key: 'DLV-1', title: 'deliver' });
    for (const from of ['scope', 'impl', 'uat', 'review'] as const) transition(store, t.id, from, { kind: 'passed' });
    setStage(store, t.id, 'ship', { status: 'passed', startedAt: '2026-08-09T10:00:00.000Z' });
    store.db.prepare('INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, ?, ?, ?)').run(t.id, 'r', '/w/r', 'b');
    store.db.prepare('INSERT INTO prs (ticket_id, repo, number, url, status, head_ref, base_ref) VALUES (?, ?, 5, ?, ?, ?, ?)')
      .run(t.id, 'r', 'https://github.com/o/r/pull/5', 'open', 'feat/x', 'develop');
    const build = (counts?: { hostAhead: number; sandboxAhead: number }) =>
      buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, undefined, { undelivered: () => counts }).deliver;
    expect(build()).toEqual({ available: false, notOnPr: 0, inSandbox: 0 });
    expect(build({ hostAhead: 1, sandboxAhead: 2 })).toEqual({ available: true, notOnPr: 3, inSandbox: 2 });
    store.db.prepare("UPDATE prs SET status = 'closed' WHERE ticket_id = ?").run(t.id);
    expect(build({ hostAhead: 1, sandboxAhead: 2 }).available).toBe(false);
  });

  it('states the Inside ship CI wait in the header live slot and on the open Merge row (T1140, T1422)', () => {
    const t = createTicket(store, { key: 'NOW-1', title: 'ci wait' });
    for (const from of ['scope', 'impl', 'uat', 'review'] as const) transition(store, t.id, from, { kind: 'passed' });
    setStage(store, t.id, 'ship', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    const checks = (over: object) => JSON.stringify({ state: 'pending', total: 14, passed: 13, failed: 0, pending: 1, failing: [], failedShown: 0, ...over });
    store.db.prepare('INSERT INTO prs (ticket_id, repo, number, url, status, head_ref, base_ref, checks) VALUES (?, ?, 5, ?, ?, ?, ?, ?)')
      .run(t.id, 'r', 'https://github.com/o/r/pull/5', 'open', 'feat/x', 'develop', checks({}));
    const ship = () => buildDashboardState(store, t.id).insideViews.ship;
    const merge = () => ship().processes.find((p) => p.id === 'merge');
    expect(ship().live).toEqual({ status: 'run', label: 'GitHub CI', detail: 'r #5 · 13 of 14 passed, 1 pending' });
    expect(merge()?.status).toBe('run');
    expect(merge()?.evidence).toMatchObject({ kind: 'rows', rows: [{ label: 'r · open', detail: '#5 · not merged yet · after CI is green' }] });
    store.db.prepare('UPDATE prs SET checks = ?').run(checks({ state: 'unknown' }));
    expect(ship().live?.label).toBe('Merge');
    expect(merge()?.evidence).toMatchObject({ kind: 'rows', rows: [{ label: 'r · open', detail: '#5 · not merged yet' }] });
    store.db.prepare('UPDATE prs SET checks = ?').run(checks({ state: 'failing', failed: 1, pending: 0 }));
    expect(ship().live?.label).toBe('Merge');
  });

  it('marks only the PR whose own repo lacks commits as unpushed (per-repo count)', () => {
    const t = createTicket(store, { key: 'UNP-1', title: 'unpushed' });
    for (const from of ['scope', 'impl', 'uat', 'review'] as const) transition(store, t.id, from, { kind: 'passed' });
    setStage(store, t.id, 'ship', { status: 'passed', startedAt: '2026-08-09T10:00:00.000Z' });
    for (const [repo, n] of [['r1', 1], ['r2', 2]] as const) {
      store.db.prepare('INSERT INTO worktrees (ticket_id, repo, path, branch) VALUES (?, ?, ?, ?)').run(t.id, repo, `/w/${repo}`, 'b');
      store.db.prepare('INSERT INTO prs (ticket_id, repo, number, url, status, head_ref, base_ref) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(t.id, repo, n, `https://github.com/o/${repo}/pull/${n}`, 'open', 'feat/x', 'develop');
    }
    const counts = { hostAhead: 0, sandboxAhead: 0, byRepo: { r1: 3 } };
    const state = buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, undefined, { undelivered: () => counts });
    const kinds = (repo: string): string[] =>
      (state.prs.find((p) => p.repo === repo)?.readiness.reasons ?? []).map((r) => r.kind);
    expect(kinds('r1')).toContain('unpushed');
    expect(kinds('r2')).not.toContain('unpushed');
  });

  it('reads 0/0 progress and no sub-tasks for a ticket with none (NDL-76)', () => {
    const parent = createTicket(store, { key: 'PROJ-1', title: 'root work' });
    const state = buildDashboardState(store, parent.id);
    expect(state.subtasks).toEqual([]);
    expect(state.subtaskProgress).toEqual({ done: 0, total: 0 });
  });

  it('derives the artifacts shelf from the same evidence the inside view renders', () => {
    const t = createTicket(store, { key: 'ART-ST', title: 'artifacts' });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'uat', { status: 'passed', startedAt: '2026-08-01T09:00:00.000Z', endedAt: '2026-08-01T10:00:00.000Z' });
    recordGateRun(store, {
      ticketId: t.id,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-01T09:30:00.000Z',
      gates: [{ gateName: 'test', exitCode: 0, repo: '/wt/web' }],
    });

    const state = buildDashboardState(store, t.id);
    expect(state.artifacts).toHaveLength(1);
    expect(state.artifacts[0]).toMatchObject({ id: 'uat-report', status: 'passed' });
  });

  it('leads the artifacts shelf with the plan when the graph approach drove the ticket', () => {
    const t = createTicket(store, { key: 'ART-P', title: 'plan' });
    store.db.prepare("UPDATE tickets SET stage_current = 'impl' WHERE id = ?").run(t.id);
    store.db
      .prepare(
        `INSERT INTO approach_graph_runs
           (ticket_id, stage_key, stage_attempt, approach_id, status, created_at)
         VALUES (?, 'impl', 0, 'karst-graph-engineering', 'running', '2026-08-01T08:00:00.000Z')`,
      )
      .run(t.id);
    const graphRunId = (store.db.prepare('SELECT id FROM approach_graph_runs WHERE ticket_id = ?').get(t.id) as { id: number }).id;
    store.db
      .prepare(
        `INSERT INTO approach_graph_revisions
           (graph_run_id, revision_number, canonical_graph, fingerprint, status, created_at)
         VALUES (?, 1, '{}', 'fp', 'active', '2026-08-01T08:05:00.000Z')`,
      )
      .run(graphRunId);

    const state = buildDashboardState(store, t.id);
    expect(state.artifacts[0]).toMatchObject({ id: 'plan', stage: 'impl' });
    // No planner-produced artifacts and no node runs → no resources, no tasks.
    expect(state.artifacts[0]!.resources).toEqual([]);
    expect(state.artifacts[0]!.tasks).toEqual([]);
  });

  it('derives the session-phases plan for a non-graph ticket whose workflow declares phases', () => {
    const t = createTicket(store, { key: 'ART-PH', title: 'phases' });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'impl', approach = 'rpi' WHERE id = ?")
      .run(t.id);
    setStage(store, t.id, 'impl', {
      status: 'running',
      startedAt: '2026-08-01T08:00:00.000Z',
      endedAt: null,
      attempt: 0,
    });
    recordPhaseMark(store, {
      ticketId: t.id,
      stageKey: 'impl',
      attempt: 0,
      phaseName: 'plan',
      markedAt: '2026-08-01T08:20:00.000Z',
      source: 'agent',
    });

    const state = buildDashboardState(
      store, t.id, undefined, undefined,
      (approachId) =>
        approachId === 'rpi' ? ['describe', 'research', 'plan', 'implement'] : [],
    );
    const [plan] = state.artifacts as [ArtifactSummary];
    expect(plan).toMatchObject({
      id: 'plan',
      status: 'info',
      summary: '4 tasks · 0 done · 1 in progress',
    });
    expect(plan.tasks.find((task) => task.label === 'plan')).toMatchObject({ status: 'doing' });
    expect(plan.tasks.find((task) => task.label === 'describe')).toMatchObject({ status: 'todo' });
  });

  it('passes the real estimated call count into the session process token view', () => {
    const t = createTicket(store, { key: 'TK-1', title: 'tokens' });
    const run = openProcessRun(store, {
      ticketId: t.id, stageKey: 'impl', processId: 'session', attempt: 0,
      startedAt: '2026-08-01T10:00:00.000Z',
    });
    recordTokenUsage(store, {
      projectId: null, ticketId: t.id, processRunId: run.id, callSite: 'impl-run',
      provider: 'codex', outcome: 'ok', recordedAt: '2026-08-01T10:01:00.000Z',
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
               totalTokens: 150, model: 'gpt-5.6-sol', estimated: false },
    });
    recordTokenUsage(store, {
      projectId: null, ticketId: t.id, processRunId: run.id, callSite: 'impl-run',
      provider: 'codex', outcome: 'ok', recordedAt: '2026-08-01T10:02:00.000Z',
      usage: { inputTokens: 999, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
               totalTokens: 999, model: 'gpt-5.6-sol', estimated: true },
    });

    // The count is a real fact from the ledger, never the hardcoded 0: the
    // mixed measured + estimated process reads as estimated.
    const state = buildDashboardState(store, t.id);
    const session = state.insideViews.impl.processes.find((p) => p.id === 'session')!;
    expect(session.tokens).toMatchObject({ state: 'estimated' });
  });

  it('states absence for a process whose every recorded token was a cache read', () => {
    // The pill headlines FRESH spend, so a cache-only process has nothing to
    // headline. Admitting it would render a clamped "0 tok", which reads as a
    // measured free run — decision 8 forbids the fabricated zero.
    const t = createTicket(store, { key: 'TK-2', title: 'cache only' });
    const run = openProcessRun(store, {
      ticketId: t.id, stageKey: 'impl', processId: 'session', attempt: 0,
      startedAt: '2026-08-01T10:00:00.000Z',
    });
    recordTokenUsage(store, {
      projectId: null, ticketId: t.id, processRunId: run.id, callSite: 'impl-run',
      provider: 'opencode', outcome: 'ok', recordedAt: '2026-08-01T10:01:00.000Z',
      usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 900_000,
               cacheWriteTokens: 0, totalTokens: 900_000, model: null, estimated: false },
    });

    const state = buildDashboardState(store, t.id);
    const session = state.insideViews.impl.processes.find((p) => p.id === 'session')!;
    expect(session.tokens).toBeUndefined();
  });

  it('headlines fresh spend on the pill and carries the cache read beside it', () => {
    const t = createTicket(store, { key: 'TK-3', title: 'cached session' });
    const run = openProcessRun(store, {
      ticketId: t.id, stageKey: 'impl', processId: 'session', attempt: 0,
      startedAt: '2026-08-01T10:00:00.000Z',
    });
    recordTokenUsage(store, {
      projectId: null, ticketId: t.id, processRunId: run.id, callSite: 'impl-run',
      provider: 'opencode', outcome: 'ok', recordedAt: '2026-08-01T10:01:00.000Z',
      usage: { inputTokens: 215_929, outputTokens: 4_114, reasoningTokens: 0,
               cacheReadTokens: 3_704_064, cacheWriteTokens: 0, totalTokens: 3_924_107,
               model: null, estimated: false },
    });

    const state = buildDashboardState(store, t.id);
    const session = state.insideViews.impl.processes.find((p) => p.id === 'session')!;
    expect(session.tokens).toMatchObject({
      state: 'measured',
      total: '220k',
      cacheRead: '3.7M',
    });
  });

  describe('round-scoped Inside pills (T1041)', () => {
    function usage(runId: number, ticketId: number, total: number, estimated = false) {
      recordTokenUsage(store, {
        projectId: null, ticketId, processRunId: runId, callSite: 'uat-tester',
        provider: 'claude', outcome: 'ok', recordedAt: '2026-08-01T10:01:00.000Z',
        usage: { inputTokens: total, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0,
                 cacheWriteTokens: 0, totalTokens: total, model: null, estimated },
      });
    }
    const tester = (state: ReturnType<typeof buildDashboardState>) =>
      state.insideViews.uat.processes.find((p) => p.id === 'tester')!;

    it('a running tester run with no ledger row reads pending, never 0 tok', () => {
      const t = createTicket(store, { key: 'TK-P1', title: 'running' });
      openProcessRun(store, {
        ticketId: t.id, stageKey: 'uat', processId: 'tester', attempt: 0,
        startedAt: '2026-08-01T10:00:00.000Z',
      });
      expect(tester(buildDashboardState(store, t.id)).tokens).toMatchObject({
        state: 'pending', label: 'Σ counted at end',
      });
    });

    it('a running tester run shows the live reading, writes no ledger row, and the ledger row replaces it (@arch:AC-14)', () => {
      const t = createTicket(store, { key: 'TK-L1', title: 'live' });
      const run = openProcessRun(store, {
        ticketId: t.id, stageKey: 'uat', processId: 'tester', attempt: 0,
        startedAt: '2026-08-01T10:00:00.000Z',
      });
      let reading: { total: number; cacheRead: number } | null = { total: 161_379 + 1_000, cacheRead: 161_379 };
      const ctx = { liveRunUsage: (ids: readonly number[]) => (ids.includes(run.id) ? reading : null) };
      const rows = () => (store.db.prepare('SELECT COUNT(*) AS n FROM token_usage').get() as { n: number }).n;
      const build = () => buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'claude', ctx);

      expect(tester(build()).tokens).toMatchObject({ state: 'measured', total: '1k', cacheRead: '161.4k' });
      expect(rows()).toBe(0); // the read path never writes the ledger

      // The call ends: the seam writes the one row, then drops the reading.
      usage(run.id, t.id, 1_500);
      reading = null;
      expect(rows()).toBe(1);
      expect(tester(build()).tokens).toMatchObject({ state: 'measured', total: '1.5k' });
    });

    it('a running row whose reading is absent keeps the placeholder', () => {
      const t = createTicket(store, { key: 'TK-L2', title: 'no live' });
      openProcessRun(store, {
        ticketId: t.id, stageKey: 'uat', processId: 'tester', attempt: 0,
        startedAt: '2026-08-01T10:00:00.000Z',
      });
      const state = buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'claude', {
        liveRunUsage: () => null,
      });
      expect(tester(state).tokens).toMatchObject({ state: 'pending' });
    });

    it('an estimate-only tester run shows the estimate, not an absent pill', () => {
      const t = createTicket(store, { key: 'TK-P2', title: 'estimate' });
      const run = openProcessRun(store, {
        ticketId: t.id, stageKey: 'uat', processId: 'tester', attempt: 0,
        startedAt: '2026-08-01T10:00:00.000Z',
      });
      usage(run.id, t.id, 3700, true);
      expect(tester(buildDashboardState(store, t.id)).tokens).toMatchObject({
        state: 'estimated', estimateOnly: true, total: '3.7k',
      });
    });
  });

  it('shows the resolved agent core/model and enables switching', () => {
    const t = createTicket(store, { key: 'SW-1', title: 'switch' });
    updateTicketFields(store, t.id, { agentProvider: 'codex', model: 'gpt-5.6-sol' });
    store.db.prepare("UPDATE tickets SET stage_current = 'impl' WHERE id = ?").run(t.id);

    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, 'claude',
      { defaultModel: null },
    );

    expect(state.agentSession).toMatchObject({
      provider: 'codex', providerLabel: 'Codex',
      modelId: 'gpt-5.6-sol', modelLabel: 'GPT-5.6 Sol', canSwitch: true,
    });
  });

  it.each([
    'impl', 'fix', 'uat', 'review', 'ship', 'done', 'scope', null,
  ] as const)('offers switching at %s whether or not a session is open', (stage) => {
    const t = createTicket(store, { key: `SW-${stage ?? 'null'}`, title: 'switch' });
    if (stage !== null) store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run(stage, t.id);
    const state = buildDashboardState(store, t.id);
    expect(state.agentSession.canSwitch).toBe(true);
  });

  it('does not offer switching while a Fix recovery execution owns the live session', () => {
    const t = createTicket(store, { key: 'SW-FIX', title: 'switch' });
    store.db.prepare("UPDATE tickets SET stage_current = 'fix' WHERE id = ?").run(t.id);
    store.db.prepare(
      `INSERT INTO recovery_rounds
         (ticket_id, source_stage, source_process_id, trigger_kind, trigger_detail,
          round, max_rounds, status, started_at)
       VALUES (?, 'uat', 'gates', 'gate-failure', 'test failed', 1, 3, 'fixing', ?)`,
    ).run(t.id, '2026-08-09T10:00:00.000Z');

    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, 'claude',
    );

    expect(state.agentSession.canSwitch).toBe(false);
  });

  it('marks a core the host reports unavailable with its reason, and no other core', () => {
    const t = createTicket(store, { key: 'SW-UN', title: 'switch' });
    const state = buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, undefined, {
      unavailableCores: { opencode2: 'not installed' },
    });
    expect(state.agentSwitch.cores.find((c) => c.id === 'opencode2')?.disabledReason).toBe('not installed');
    expect(state.agentSwitch.cores.find((c) => c.id === 'claude')).not.toHaveProperty('disabledReason');
  });

  it('exposes the header agent-switch choices for every implemented core', () => {
    const t = createTicket(store, { key: 'SW-CH', title: 'switch' });
    const state = buildDashboardState(store, t.id);
    expect(state.agentSwitch.cores.map((c) => c.id)).toEqual(['claude', 'codex', 'antigravity', 'opencode', 'opencode2']);
    expect(state.agentSwitch.cores.find((c) => c.id === 'codex')?.label).toBe('Codex');
    expect(Array.isArray(state.agentSwitch.models.codex)).toBe(true);
    expect(state.agentSwitch.models.codex!.some((m) => m.model === null)).toBe(true); // inherit choice
  });

  // §7.6: the dashboard states the EFFECTIVE agent per capability — ticket
  // override → active preset slot → manifest default — as plain data, because
  // state crosses `postMessage` and a function would not survive the clone.
  const presetManifest = () =>
    manifest({ extention: repo() }, {
      agentPresets: { turbo: fullPreset('opencode', 'opencode-go/deepseek-v4-flash') },
      agentProvider: 'claude',
      defaultModel: 'claude-sonnet-5',
    });

  /** Capabilities whose identity composes over the manifest defaults. */
  const NON_GRAPH = PRESET_CAPABILITIES.filter((c) => !c.startsWith('graph'));
  /** Graph profile ids: a preset slot is the only rung that can fill them. */
  const GRAPH = ['graphExpert', 'graphWorker', 'graphFast'] as const;
  const DEEPSEEK = { provider: 'opencode', model: 'opencode-go/deepseek-v4-flash', effort: null };
  const MANIFEST_DEFAULT = { provider: 'claude', model: 'claude-sonnet-5', effort: null };

  /**
   * Wired exactly the way the panel wires it: the host's manifest-derived
   * defaults first, then the resolver, then the state builder.
   */
  function presetState(
    key: string,
    over: { agentPreset?: string; agentProvider?: AgentProvider },
    m = presetManifest(),
  ) {
    const t = createTicket(store, { key, title: 'preset' });
    updateTicketFields(store, t.id, over);
    const rec = getTicket(store, t.id)!;
    return buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined,
      agentContextFor(
        { defaultModel: m.defaultModel ?? null, defaultEffort: m.defaultEffort ?? null },
        m, rec.agentPreset, rec.agentProvider,
      ),
    );
  }

  it('computes the effective identity for EVERY capability, not only the labelled three (NDL-116)', () => {
    const state = presetState('PRESET-ID', { agentPreset: 'turbo' });

    expect(PRESET_CAPABILITIES).toHaveLength(12);
    for (const capability of PRESET_CAPABILITIES) {
      // Planning is not a ticket: the ticket's preset never reaches it, so it
      // stays on the manifest's planning resolution (here the manifest default).
      if (capability === 'planning') {
        expect(state.capabilityIdentity[capability]).toEqual(MANIFEST_DEFAULT);
        continue;
      }
      expect(state.capabilityIdentity[capability]).toEqual(DEEPSEEK);
    }
  });

  it('lets the ticket agentProvider override win for every non-graph capability (NDL-116)', () => {
    const state = presetState('PRESET-OVR', { agentPreset: 'turbo', agentProvider: 'claude' });

    // The explicit core wins, and the preset's model never crosses onto it.
    for (const capability of NON_GRAPH) {
      expect(state.capabilityIdentity[capability]).toEqual(MANIFEST_DEFAULT);
    }
    // Graph roles are bound by the preset slot (the approach's own profile
    // config), never by the ticket's session core.
    for (const capability of GRAPH) {
      expect(state.capabilityIdentity[capability]).toEqual(DEEPSEEK);
    }
  });

  it('leaves an uncovered graph role of a sparse preset as Inherit, never a guess (NDL-116)', () => {
    const sparse = manifest({ extention: repo() }, {
      agentPresets: {
        lean: { slots: { implementation: { provider: 'codex', model: 'gpt-5.6-sol' } } },
      },
      agentProvider: 'claude',
      defaultModel: 'claude-sonnet-5',
    });
    const state = presetState('PRESET-SPARSE', { agentPreset: 'lean' }, sparse);

    expect(state.capabilityIdentity.implementation).toEqual({
      provider: 'codex', model: 'gpt-5.6-sol', effort: null,
    });
    // No slot → the manifest defaults, exactly what launch composes.
    for (const capability of ['uatTester', 'uatFix', 'review', 'reviewFix', 'prDescription', 'ticketAnalysis'] as const) {
      expect(state.capabilityIdentity[capability]).toEqual(MANIFEST_DEFAULT);
    }
    // A graph profile no preset slot names stays Inherit (null).
    for (const capability of GRAPH) {
      expect(state.capabilityIdentity[capability]).toBeNull();
    }
  });

  it('shows the approach profile for a graph ticket whose slot is absent, and the slot when set (T1266)', () => {
    const m = manifest({ extention: repo() }, {
      approaches: [graphApproach({ enabled: true })],
      agentPresets: { lean: { slots: { graphExpert: { provider: 'codex', model: 'gpt-5.6-sol' } } } },
      agentProvider: 'claude',
      defaultModel: 'claude-sonnet-5',
    });
    const t = createTicket(store, { key: 'GRAPH-VIEW', title: 'graph' });
    updateTicketFields(store, t.id, { agentPreset: 'lean', approach: 'karst-graph-engineering' });
    const rec = getTicket(store, t.id)!;
    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined,
      agentContextFor({ defaultModel: null, defaultEffort: null }, m, rec.agentPreset, rec.agentProvider, {
        approach: rec.approach,
        fields: ticketLaunchFields(rec),
      }),
    );
    expect(state.capabilityIdentity.graphExpert).toEqual({ provider: 'codex', model: 'gpt-5.6-sol', effort: null });
    expect(state.capabilityIdentity.graphWorker).toEqual({ provider: 'claude', model: 'claude-sonnet-5', effort: 'low' });
    expect(state.capabilityIdentity.graphFast).toEqual({ provider: 'claude', model: 'claude-sonnet-5', effort: 'low' });
  });

  it('ignores a stale ticket core on a graph ticket: expert/worker/fast stay preset/approach (arch:AC-63)', () => {
    const m = manifest({ extention: repo() }, {
      approaches: [graphApproach({ enabled: true })],
      agentPresets: { lean: { slots: { graphExpert: { provider: 'codex', model: 'gpt-5.6-sol' } } } },
      agentProvider: 'claude',
      defaultModel: 'claude-sonnet-5',
    });
    const t = createTicket(store, { key: 'GRAPH-STALE', title: 'graph' });
    updateTicketFields(store, t.id, { agentPreset: 'lean', approach: 'karst-graph-engineering' });
    updateTicketFields(store, t.id, { agentProvider: 'opencode', model: 'opencode-go/kimi-k2', effort: 'max' });
    const rec = getTicket(store, t.id)!;
    expect(rec.agentProvider).toBe('opencode');
    expect(rec.agentPreset).toBe('lean');
    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined,
      agentContextFor({ defaultModel: null, defaultEffort: null }, m, rec.agentPreset, rec.agentProvider, {
        approach: rec.approach,
        fields: ticketLaunchFields(rec),
      }),
    );
    expect(state.capabilityIdentity.graphExpert).toEqual({ provider: 'codex', model: 'gpt-5.6-sol', effort: null });
    expect(state.capabilityIdentity.graphWorker).toEqual({ provider: 'claude', model: 'claude-sonnet-5', effort: 'low' });
    expect(state.capabilityIdentity.graphFast).toEqual({ provider: 'claude', model: 'claude-sonnet-5', effort: 'low' });
  });

  it('names no graph role for a classic ticket whose preset has graph slots (T1266 fix)', () => {
    const m = manifest({ extention: repo() }, {
      approaches: [graphApproach({ enabled: true })],
      agentPresets: { lean: { slots: { graphExpert: { provider: 'codex', model: 'gpt-5.6-sol' } } } },
      agentProvider: 'claude',
      defaultModel: 'claude-sonnet-5',
    });
    const t = createTicket(store, { key: 'CLASSIC-VIEW', title: 'classic' });
    updateTicketFields(store, t.id, { agentPreset: 'lean' });
    const rec = getTicket(store, t.id)!;
    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined,
      agentContextFor({ defaultModel: null, defaultEffort: null }, m, rec.agentPreset, rec.agentProvider, {
        approach: rec.approach,
        fields: ticketLaunchFields(rec),
      }),
    );
    for (const capability of GRAPH) expect(state.capabilityIdentity[capability]).toBeNull();
  });

  it('states what launch opens when a preset owns implementation (NDL-116)', () => {
    const state = presetState('PRESET-SES', { agentPreset: 'turbo' });

    // The session is the PRESET's identity, not the bare manifest default the
    // old defaults source reported.
    expect(state.agentSession.provider).toBe('opencode');
    expect(state.agentSession.modelId).toBe('opencode-go/deepseek-v4-flash');
    // …and the inherit rows are gated to that same core, so the picker never
    // offers an opencode model under claude.
    expect(state.agentSwitch.inheritCore).toBe('opencode');
    expect(state.agentSwitch.models.claude![0]!.label).toContain('Sonnet 5');
    expect(state.agentSwitch.models.claude![0]!.label).not.toContain('opencode-go/deepseek-v4-flash');
  });

  it('does not leak a preset model onto the other cores in the switch popover (NDL-116)', () => {
    const t = createTicket(store, { key: 'PRESET-SW', title: 'preset switch' });
    updateTicketFields(store, t.id, { agentPreset: 'fast' });
    const rec = getTicket(store, t.id)!;
    const m = manifest({ extention: repo() }, {
      agentPresets: { fast: fullPreset('opencode', 'opencode-go/deepseek-v4-flash') },
      defaultAgentPreset: 'fast',
      defaultModel: 'claude-sonnet-5',
    });
    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined,
      agentContextFor(
        { defaultModel: m.defaultModel ?? null, defaultEffort: m.defaultEffort ?? null },
        m, rec.agentPreset, rec.agentProvider,
      ),
    );
    // The preset's own core inherits it…
    expect(state.agentSwitch.models.opencode![0]!.label).toContain('opencode-go/deepseek-v4-flash');
    // …every other core inherits the legacy manifest default, never the preset's.
    expect(state.agentSwitch.models.claude![0]!.label).toContain('Sonnet 5');
    expect(state.agentSwitch.models.claude![0]!.label).not.toContain('opencode-go/deepseek-v4-flash');
    expect(state.agentSwitch.models.codex![0]!.label).not.toContain('opencode-go/deepseek-v4-flash');
  });

  it('exposes the recently used models per core for the picker\'s "Last used" group', () => {
    const project = upsertProject(store, { slug: 'recent-proj' });
    const t = createTicket(store, { key: 'RECENT', title: 'recent', projectId: project.id });
    recordTokenUsage(store, {
      projectId: project.id,
      ticketId: t.id,
      callSite: 'ticket-analysis',
      provider: 'claude',
      outcome: 'ok',
      recordedAt: '2026-08-01T09:00:00.000Z',
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 2,
        model: 'claude-opus-5',
        estimated: false,
      },
    });
    recordTokenUsage(store, {
      projectId: project.id,
      ticketId: t.id,
      callSite: 'ticket-analysis',
      provider: 'claude',
      outcome: 'ok',
      recordedAt: '2026-08-02T09:00:00.000Z',
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 2,
        model: 'claude-sonnet-5',
        estimated: false,
      },
    });

    const state = buildDashboardState(store, t.id);
    expect(state.agentSwitch.recentByCore.claude).toEqual(['claude-sonnet-5', 'claude-opus-5']);
  });

  // The picker suppresses the model/effort inherit rows under a core that is
  // not the one the defaults were configured for, so it must be told which core
  // that is — an inherited Claude model is not inheritable under opencode.
  it('names the core the switch popover’s inherit labels belong to', () => {
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });

    expect(buildDashboardState(store, t.id).agentSwitch.inheritCore).toBeNull();
    expect(
      buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, 'claude')
        .agentSwitch.inheritCore,
    ).toBe('claude');
  });

  // The merge verdicts already feed the ship strip; the PR panel needs them at
  // the top level too, because that is where the conflict is acted on and the
  // webview cannot query the store.
  it('exposes each repo’s current merge verdict alongside the PRs', () => {
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    setMergeCheck(store, {
      ticketId: t.id,
      repo: 'api',
      state: 'conflicted',
      files: ['src/a.ts'],
      reason: null,
      headSha: 'h',
      baseSha: 'b',
      baseRef: 'main',
      checkedAt: '2026-07-28T12:00:00.000Z',
    });

    const state = buildDashboardState(store, t.id);

    // Fully worded host-side: the webview must never phrase a verdict of its own,
    // and the age is relative to the push, so only the fixed parts are pinned.
    expect(state.mergeChecks).toHaveLength(1);
    const row = state.mergeChecks[0]!;
    expect(row.repo).toBe('api');
    expect(row.state).toBe('conflicted');
    expect(row.headline).toMatch(/^conflicted · 1 file · vs main · /);
    expect(row.detailsLabel).toBe('1 conflicting file');
    expect(row.files).toEqual(['src/a.ts']);
    expect(row.reason).toBe('');
    expect(row.checkedTitle).not.toBe('');
  });

  it('throws for an unknown ticket', () => {
    expect(() => buildDashboardState(store, 999)).toThrow();
  });

  it('summarises the current stage with its reason, log and next-step line', () => {
    const t = createTicket(store, { key: 'PROJ-2', title: 'failing' });
    setStage(store, t.id, 'review', {
      status: 'failed',
      verdict: 'gates failed: lint, test',
      artifactPath: '/logs/review-ticket-1.log',
    });
    store.db.prepare("UPDATE tickets SET stage_current = 'review' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.currentStage).toMatchObject({
      stageKey: 'review',
      status: 'failed',
      reason: 'gates failed: lint, test',
      artifactPath: '/logs/review-ticket-1.log',
    });
  });

  it('carries a blocked stage’s kind/reason/at through to currentStage', () => {
    const t = createTicket(store, { key: 'PROJ-4', title: 'parked' });
    setStage(store, t.id, 'review', {
      status: 'running',
      blockedKind: 'nothing-to-run',
      blockedReason: 'no target resolved',
      blockedAt: '2026-07-16T10:00:00.000Z',
    });
    store.db.prepare("UPDATE tickets SET stage_current = 'review' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.currentStage?.blocked).toEqual({
      kind: 'nothing-to-run',
      reason: 'no target resolved',
      at: '2026-07-16T10:00:00.000Z',
      resumable: true,
    });
  });

  it('ends a blocked stage’s elapsed clock at the block, never at now', () => {
    // `parkGateStage` leaves the runner's `running` status in place; the strip
    // header must not keep counting against a stage that stopped the moment it
    // parked. The block carries its own timestamp — that is the end.
    const t = createTicket(store, { key: 'PROJ-BLK', title: 'parked clock' });
    setStage(store, t.id, 'uat', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    parkGateStage(store, {
      ticketId: t.id,
      stageKey: 'uat',
      kind: 'nothing-to-run',
      reason: 'no target resolved',
      runAt: '2026-08-09T10:33:42.000Z',
      gates: [],
    });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.uat.clock).toContain('· 33m 42s elapsed');
    expect(state.insideViews.uat.clock).not.toContain('h elapsed');
  });

  it('names only the completion time on the done stage header — no 0.0s span', () => {
    // Done is stamped at arrival ("nothing runs here, arriving is completing"),
    // so both stamps are the same instant and the span reads 0.0s. The header
    // shows the timestamp; the durations live in the receipt's Timing strip.
    const stamp = '2026-08-09T10:00:00.000Z';
    const t = createTicket(store, { key: 'PROJ-DONE', title: 'delivered' });
    setStage(store, t.id, 'done', { status: 'passed', startedAt: stamp, endedAt: stamp });
    store.db.prepare("UPDATE tickets SET stage_current = 'done' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.done.clock).toBe(formatTime(stamp));
    expect(state.insideViews.done.clock).not.toContain('0.0s');
  });

  // The reviewer's Important finding (task 8, fix round 1): `reason`/`blocked`
  // arrive from raw git/CLI stderr and reach the blocked banner
  // verbatim unless collapsed and capped BEFORE they land in DashboardState —
  // the webview does nothing but `esc()` them. This exercises the real
  // buildDashboardState path (store → stepper → state), not the collapse
  // helper in isolation.
  it('delivers a multi-line, over-length failed-stage reason to the state as one capped line', () => {
    const t = createTicket(store, { key: 'PROJ-5', title: 'noisy failure' });
    const noisy = `error: something broke\n${'z'.repeat(MAX_DIAGNOSTIC_CHARS + 200)}\nmore lines\nand more`;
    setStage(store, t.id, 'review', { status: 'failed', verdict: noisy });
    store.db.prepare("UPDATE tickets SET stage_current = 'review' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    const reason = state.currentStage!.reason!;
    expect(reason).not.toContain('\n');
    expect(reason.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS + 1);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('delivers a multi-line, over-length blocked reason to the state as one capped line', () => {
    const t = createTicket(store, { key: 'PROJ-6', title: 'noisy block' });
    const noisy = `cannot determine review changes:\n${'q'.repeat(MAX_DIAGNOSTIC_CHARS + 200)}\nfatal: not a repo`;
    setStage(store, t.id, 'review', {
      status: 'running',
      blockedKind: 'capability-missing',
      blockedReason: noisy,
      blockedAt: '2026-07-16T10:00:00.000Z',
    });
    store.db.prepare("UPDATE tickets SET stage_current = 'review' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    const reason = state.currentStage!.blocked!.reason;
    expect(reason).not.toContain('\n');
    expect(reason.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS + 1);
    expect(reason.endsWith('…')).toBe(true);
  });

  it('falls back to the not-started line when the ticket sits at no stage', () => {
    const t = createTicket(store, { key: 'PROJ-3', title: 'fresh' });
    store.db.prepare('UPDATE tickets SET stage_current = NULL WHERE id = ?').run(t.id);
    const state = buildDashboardState(store, t.id);
    expect(state.currentStage).toBeNull();
    expect(state.ship).toEqual({ kind: 'none' });
  });

  it('builds a provider ticket URL from the source ref for a clickup ticket', () => {
    const t = createTicket(store, { key: 'CU-1', title: 't' });
    updateTicketFields(store, t.id, { sourceRef: 'abc123' });
    const state = buildDashboardState(store, t.id, undefined, { provider: 'clickup' });
    expect(state.provider).toBe('clickup');
    expect(state.sourceRef).toBe('abc123');
    expect(state.ticketUrl).toBe('https://app.clickup.com/t/abc123');
  });

  it('carries the provider-native priority as a level plus its label when one was fetched', () => {
    const t = createTicket(store, { key: 'CU-2', title: 't' });
    expect(buildDashboardState(store, t.id).priority).toBeNull();
    updateTicketFields(store, t.id, { priority: 'urgent' });
    expect(buildDashboardState(store, t.id).priority).toEqual({ level: 'urgent', text: 'urgent', source: 'provider' });
  });

  it('sends the user override as the level, named as yours', () => {
    const t = createTicket(store, { key: 'CU-3', title: 't' });
    updateTicketFields(store, t.id, { priority: 'low', priorityOverride: 'high' });
    expect(buildDashboardState(store, t.id).priority).toEqual({ level: 'high', text: 'high', source: 'you' });
  });

  it('names a planner-written priority as the planner and keeps a non-level provider label', () => {
    const planner = createTicket(store, { key: 'CU-4', title: 't' });
    updateTicketFields(store, planner.id, { priority: 'high', source: 'planning' });
    expect(buildDashboardState(store, planner.id).priority).toEqual({ level: 'high', text: 'high', source: 'planner' });
    const label = createTicket(store, { key: 'CU-5', title: 't' });
    updateTicketFields(store, label.id, { priority: 'P2' });
    expect(buildDashboardState(store, label.id).priority).toEqual({ level: null, text: 'P2', source: null });
  });

  it('keeps a normal priority as a level (the shared chip renders nothing for it)', () => {
    const t = createTicket(store, { key: 'CU-6', title: 't' });
    updateTicketFields(store, t.id, { priority: 'normal' });
    expect(buildDashboardState(store, t.id).priority).toEqual({ level: 'normal', text: 'normal', source: 'provider' });
  });

  it('builds no view for a ticket with no priority at all', () => {
    expect(buildDashboardPriority({ priority: null, priorityOverride: null })).toBeNull();
    expect(buildDashboardPriority({ priority: '  ', priorityOverride: null })).toBeNull();
  });

  it('carries the planner reason only while the planner is the source', () => {
    const planner = { priority: 'high', priorityOverride: null, source: 'planning', sourceRef: null };
    expect(buildDashboardPriority(planner, 'touches the release')).toEqual({ level: 'high', text: 'high', source: 'planner', reason: 'touches the release' });
    expect(buildDashboardPriority(planner)).toEqual({ level: 'high', text: 'high', source: 'planner' });
    expect(buildDashboardPriority({ priority: 'high', priorityOverride: null }, 'ignored')).toEqual({ level: 'high', text: 'high', source: 'provider' });
  });

  it('has no ticket URL for a manual provider or a missing source ref', () => {
    const manual = createTicket(store, { key: 'M-1', title: 't' });
    updateTicketFields(store, manual.id, { sourceRef: 'abc123' });
    expect(buildDashboardState(store, manual.id, undefined, { provider: 'manual' }).ticketUrl).toBeNull();
    const noRef = createTicket(store, { key: 'CU-2', title: 't' });
    expect(buildDashboardState(store, noRef.id, undefined, { provider: 'clickup' }).ticketUrl).toBeNull();
  });

  it('defaults provider fields to null when no ticketing config is passed', () => {
    const t = createTicket(store, { key: 'N-1', title: 't' });
    updateTicketFields(store, t.id, { sourceRef: 'abc123' });
    const state = buildDashboardState(store, t.id);
    expect(state.provider).toBeNull();
    expect(state.ticketUrl).toBeNull();
  });

  it('names the approach driving impl and its declared phases', () => {
    const t = createTicket(store, { key: 'W-1', title: 't' });
    updateTicketFields(store, t.id, { approach: 'rpi' });
    const phases = (approachId: string | null) =>
      approachId === 'rpi' ? ['research', 'plan', 'implement'] : [];
    const state = buildDashboardState(store, t.id, undefined, undefined, phases);
    expect(state.approach).toEqual({
      id: 'rpi',
      phases: ['research', 'plan', 'implement'],
      reported: [],
    });
  });

  it('has no approach when the ticket was never given one', () => {
    const t = createTicket(store, { key: 'W-2', title: 't' });
    expect(buildDashboardState(store, t.id).approach).toBeNull();
  });

  it('keeps fix off the track — it is drawn on the gate it retries', () => {
    // The bug: projecting all eight stage keys onto a line drew fix as a step
    // between review and ship, a forward path the graph does not have.
    const t = createTicket(store, { key: 'R-1', title: 't' });
    const state = buildDashboardState(store, t.id);
    expect(state.rail.main.map((s) => s.cell.stageKey)).not.toContain('fix');
    expect(state.rail.main.every((s) => s.retry === null)).toBe(true);
  });

  it('marks the current segment needs-you when the ticket is parked at ship', () => {
    // ship is a CONFIRM stage: nothing runs, and the ticket waits on a click.
    // Every other surface already reports this; the rail was the last that did not.
    const t = createTicket(store, { key: 'N-1', title: 't' });
    setStage(store, t.id, 'ship', { status: 'pending' });
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(t.id);

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needsUser).toBe(true);
    expect(ship.needs).toEqual({
      detail: 'ready to open the PRs',
      action: 'Confirm ship',
      cta: { kind: 'ship-confirm' },
    });
    expect(state.rail.main.filter((s) => s.needsUser)).toHaveLength(1);
  });

  it('offers Retry ship on the ship segment when ship failed, without changing the ticket badge', () => {
    const t = createTicket(store, { key: 'N-1F', title: 't' });
    setStage(store, t.id, 'ship', { status: 'failed', verdict: 'describe step failed for /web' });
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(t.id);

    const ship = buildDashboardState(store, t.id).rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needsUser).toBe(true);
    expect(ship.needs).toEqual({
      detail: 'describe step failed for /web',
      action: 'Retry ship',
      cta: { kind: 'retry-ship' },
    });
  });

  it('puts needs-you on impl when the agent is the one waiting', () => {
    const t = createTicket(store, { key: 'N-2', title: 't' });
    setStage(store, t.id, 'impl', { status: 'running' });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'impl', agent_state = 'waiting' WHERE id = ?")
      .run(t.id);

    const state = buildDashboardState(store, t.id);
    const impl = state.rail.main.find((s) => s.cell.stageKey === 'impl')!;
    expect(impl.needsUser).toBe(true);
    expect(impl.needs?.action).toBe('Open session');
    expect(state.rail.main.filter((s) => s.needsUser)).toHaveLength(1);
  });

  it('explains each graph-specific needs-you state on the implementation rail', () => {
    const t = createTicket(store, { key: 'N-GRAPH', title: 't' });
    setStage(store, t.id, 'impl', {
      status: 'running',
      blockedKind: 'approach-graph-failed',
      blockedReason: 'node needs recovery',
      blockedAt: '2026-08-15T00:00:00.000Z',
    });
    store.db.prepare("UPDATE tickets SET stage_current = 'impl' WHERE id = ?").run(t.id);

    const failed = buildDashboardState(store, t.id);
    expect(failed.rail.main.find((s) => s.cell.stageKey === 'impl')?.needs).toEqual({
      detail: 'the graph needs a recovery decision',
      action: 'Open graph',
      cta: { kind: 'graph-panel' },
    });

    setStage(store, t.id, 'impl', {
      status: 'running',
      blockedKind: 'awaiting-impl-marker',
      blockedReason: 'graph completed',
      blockedAt: '2026-08-15T00:01:00.000Z',
    });
    const awaitingMarker = buildDashboardState(store, t.id);
    expect(awaitingMarker.rail.main.find((s) => s.cell.stageKey === 'impl')?.needs).toEqual({
      detail: 'the graph needs the implementation marker',
      action: 'Open graph',
      cta: { kind: 'graph-panel' },
    });
  });

  it('does NOT mark a RUNNING ship needs-you when the agent state reads waiting', () => {
    // The hook that set 'waiting' fired inside ship's own headless run: the
    // ticket is shipping, not parked on the user (869ed7bpd). Every surface —
    // the rail segment, its wording, and the Now line — must read "shipping".
    const t = createTicket(store, { key: 'N-5', title: 't' });
    setStage(store, t.id, 'ship', { status: 'running' });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'waiting' WHERE id = ?")
      .run(t.id);

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needsUser).toBe(false);
    expect(state.rail.main.every((s) => s.needs === null)).toBe(true);
  });

  it('reads a resolve session at a conflicted ship as in-progress, not needs-you', () => {
    // The user clicked "Resolve conflicts": the session is actively working,
    // so the ticket must read in progress. The awaiting-merge block stays
    // stored (`settleShipGate` needs it) — only its needs-you READING yields,
    // on every surface at once: the rail loses the needs wording, and the Now
    // line stops instructing the user to resolve what the agent is resolving.
    const t = createTicket(store, { key: 'N-6', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'running' WHERE id = ?")
      .run(t.id);
    store.db
      .prepare('INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, ?, ?, ?, ?)')
      .run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');
    setMergeCheck(store, {
      ticketId: t.id,
      repo: 'api',
      state: 'conflicted',
      files: ['src/a.ts'],
      reason: null,
      headSha: 'h',
      baseSha: 'b',
      baseRef: 'main',
      checkedAt: '2026-08-01T10:00:00.000Z',
    });

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needsUser).toBe(false);
    expect(ship.needs).toBeNull();
    expect(state.rail.main.every((s) => s.needs === null)).toBe(true);
    // The session works the conflict: the header chip and the banner stay a calm wait (DB-3).
    expect(state.ship).toEqual({ kind: 'waiting-merge', repos: 1 });
  });

  it('returns to needs-you on the same conflicted ship once the session ends', () => {
    // SessionEnd → idle: nobody is working the ticket, so the wait for a human
    // merge click resumes on every surface — the rail and the Now line.
    const t = createTicket(store, { key: 'N-7', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    store.db
      .prepare('INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, ?, ?, ?, ?)')
      .run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');
    setMergeCheck(store, {
      ticketId: t.id,
      repo: 'api',
      state: 'conflicted',
      files: ['src/a.ts'],
      reason: null,
      headSha: 'h',
      baseSha: 'b',
      baseRef: 'main',
      checkedAt: '2026-08-01T10:00:00.000Z',
    });

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needsUser).toBe(true);
    expect(ship.needs).toEqual({
      detail: '1 repo no longer merges cleanly',
      action: 'Resolve',
      cta: { kind: 'resolve-conflicts', repo: 'api' },
    });
    // The banner and the chip read this one slot; its repo is the PR row's repo, the key Resolve sends (DB-3).
    expect(state.ship).toEqual({ kind: 'merge-blocked', repos: ['api'] });
    expect(state.prs[0]!.repo).toBe('api');
  });

  it('points a multi-repo conflict at the PR panel, never resolving blindly', () => {
    // Resolve is per-repo (one conflict brief, one session): a track-level
    // button cannot choose which of several conflicted repos to hand off, so
    // the verdict names the panel; the blocked banner owns one Resolve per repo (Q1).
    const t = createTicket(store, { key: 'N-11', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: pull requests for api, web are not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    const ins = store.db.prepare(
      'INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');
    ins.run(t.id, 'web', 13, 'https://github.com/o/r/pull/13', 'open');
    for (const repo of ['api', 'web']) {
      setMergeCheck(store, {
        ticketId: t.id,
        repo,
        state: 'conflicted',
        files: ['src/a.ts'],
        reason: null,
        headSha: 'h',
        baseSha: 'b',
        baseRef: 'main',
        checkedAt: '2026-08-01T10:00:00.000Z',
      });
    }

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '2 repos no longer merge cleanly',
      action: 'Resolve',
      cta: { kind: 'resolve-panel' },
    });
  });

  it('leaves every segment clear when nothing is blocked on the user', () => {
    const t = createTicket(store, { key: 'N-3', title: 't' });
    setStage(store, t.id, 'impl', { status: 'running' });
    store.db.prepare("UPDATE tickets SET stage_current = 'impl' WHERE id = ?").run(t.id);
    const state = buildDashboardState(store, t.id);
    expect(state.rail.main.some((s) => s.needsUser)).toBe(false);
    expect(state.rail.main.every((s) => s.needs === null)).toBe(true);
  });

  it('acts on the ONE waiting repo when its current PR can merge', () => {
    // A single unmerged repo whose PR is open is exactly the case the rail can
    // act on: it names the repo and posts `merge-pr`, the host modal still
    // guarding the irreversible step.
    const t = createTicket(store, { key: 'N-8', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    store.db
      .prepare('INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, ?, ?, ?, ?)')
      .run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '1 repo to merge',
      action: 'Merge',
      cta: { kind: 'merge', repo: 'api' },
    });
  });

  it('points a multi-repo wait at the PR panel, never merging blindly', () => {
    // A track-level button cannot pick which of several repos to merge — each
    // merge is its own host-confirmed step, so the rail navigates to the panel
    // that owns one Merge button per repo.
    const t = createTicket(store, { key: 'N-9', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: pull requests for api, web are not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    const ins = store.db.prepare(
      'INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');
    ins.run(t.id, 'web', 13, 'https://github.com/o/r/pull/13', 'open');

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '2 repos to merge',
      action: 'Merge',
      cta: { kind: 'merge-panel' },
    });
  });

  it('will not act on a single waiting repo whose PR cannot currently merge', () => {
    // A draft/closed/unknown PR is not offered a merge by the PR panel; the rail
    // must not fire an irreversible command the panel's own button would refuse,
    // so a single NON-mergeable waiting repo still navigates to the panel.
    const t = createTicket(store, { key: 'N-10', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    store.db
      .prepare('INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, ?, ?, ?, ?)')
      .run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'draft');

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '1 repo to merge',
      action: 'Merge',
      cta: { kind: 'merge-panel' },
    });
  });

  it('will not act on a single waiting repo whose open PR GitHub is blocking', () => {
    // The coupling regression: `mergeableRepos` is derived from the panel rows'
    // `canMerge`, so GitHub's own refusal empties it and the rail declines to
    // fire an irreversible merge the panel's own button refuses.
    const t = createTicket(store, { key: 'N-11', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    store.db
      .prepare(
        "INSERT INTO prs (ticket_id, repo, number, url, status, merge_block) VALUES (?, ?, ?, ?, ?, 'blocked')",
      )
      .run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '1 repo to merge',
      action: 'Merge',
      cta: { kind: 'merge-panel' },
    });
  });

  it('acts on the ONE waiting repo when GitHub says the merge is clean', () => {
    const t = createTicket(store, { key: 'N-12', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    store.db
      .prepare(
        "INSERT INTO prs (ticket_id, repo, number, url, status, merge_block) VALUES (?, ?, ?, ?, ?, 'clean')",
      )
      .run(t.id, 'api', 12, 'https://github.com/o/r/pull/12', 'open');

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '1 repo to merge',
      action: 'Merge',
      cta: { kind: 'merge', repo: 'api' },
    });
  });

  it('reads only a repo’s CURRENT PR, never an older mergeable row it still carries', () => {
    // A re-shipped repo keeps both rows. The rail merges the repo's CURRENT PR
    // (`CURRENT_PR_ORDER`: newest open), so an older OPEN row that happens to be
    // mergeable must not licence a merge of the current one GitHub is blocking.
    const t = createTicket(store, { key: 'N-13', title: 't' });
    setStage(store, t.id, 'ship', {
      status: 'passed',
      endedAt: '2026-08-01T10:00:00.000Z',
      blockedKind: 'awaiting-merge',
      blockedReason: 'blocked: the pull request for "api" is not merged yet',
      blockedAt: '2026-08-01T10:00:00.000Z',
    });
    store.db
      .prepare("UPDATE tickets SET stage_current = 'ship', agent_state = 'idle' WHERE id = ?")
      .run(t.id);
    const ins = store.db.prepare(
      "INSERT INTO prs (ticket_id, repo, number, url, status, merge_block) VALUES (?, ?, ?, ?, 'open', ?)",
    );
    ins.run(t.id, 'api', 13, 'https://github.com/o/r/pull/13', 'clean');
    ins.run(t.id, 'api', 14, 'https://github.com/o/r/pull/14', 'blocked');

    const state = buildDashboardState(store, t.id);
    const ship = state.rail.main.find((s) => s.cell.stageKey === 'ship')!;
    expect(ship.needs).toEqual({
      detail: '1 repo to merge',
      action: 'Merge',
      cta: { kind: 'merge-panel' },
    });
  });

  it('draws the meter with the manifest’s narrowed uat budget', () => {
    // The meter must draw exactly the attempts the driver will spend, or it lies
    // about how many retries are left.
    const t = createTicket(store, { key: 'N-4', title: 't' });
    setStage(store, t.id, 'uat', { status: 'failed', attempt: 1 });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);

    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined, undefined,
      () => 1,
    );
    const uat = state.rail.main.find((s) => s.cell.stageKey === 'uat')!;
    expect(uat.retry).toMatchObject({ spent: 1, cap: 1 });
  });

  it('reports which declared phases the agent has actually marked', () => {
    // Declared is not observed: an unmarked phase renders hollow and must never
    // be claimed as done.
    const t = createTicket(store, { key: 'N-5', title: 't' });
    updateTicketFields(store, t.id, { approach: 'rpi' });
    setStage(store, t.id, 'impl', { status: 'running' });
    recordPhaseMark(store, {
      ticketId: t.id,
      stageKey: 'impl',
      attempt: 0,
      phaseName: 'research',
      markedAt: '2026-08-02T10:00:00.000Z',
      source: 'agent',
    });

    const state = buildDashboardState(store, t.id, undefined, undefined, () => [
      'research', 'plan', 'implement',
    ]);
    expect(state.approach).toMatchObject({
      id: 'rpi',
      phases: ['research', 'plan', 'implement'],
      reported: ['research'],
    });
  });

  function seedWorktree(ticketId: number, repo: string): void {
    store.db
      .prepare(
        `INSERT INTO worktrees (ticket_id, repo, path, branch, base_ref, deps_mode)
         VALUES (?, ?, ?, 'karst/x', 'develop', 'inherited')`,
      )
      .run(ticketId, repo, `${repo}/.karst/worktrees/x`);
  }

  it('defaults worktree repoDisplay to the absolute repo path', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    seedWorktree(t.id, '/Users/nd/Work/projects/tatto-timer');
    const state = buildDashboardState(store, t.id);
    expect(state.worktrees[0]!.repoDisplay).toBe('/Users/nd/Work/projects/tatto-timer');
  });

  it('renders ./<name> when the repo IS the workspace root (single-repo case)', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    seedWorktree(t.id, '/Users/nd/Work/projects/tatto-timer');
    const state = buildDashboardState(store, t.id, {
      display: 'relative',
      projectRoot: '/Users/nd/Work/projects/tatto-timer',
    });
    expect(state.worktrees[0]!.repoDisplay).toBe('./tatto-timer');
  });

  it('renders ./sub for a repo nested under the workspace root', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    seedWorktree(t.id, '/Users/nd/Work/projects/mono/frontend');
    const state = buildDashboardState(store, t.id, {
      display: 'relative',
      projectRoot: '/Users/nd/Work/projects/mono',
    });
    expect(state.worktrees[0]!.repoDisplay).toBe('./frontend');
  });

  it('renders ../name for a sibling repo outside the workspace root', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    seedWorktree(t.id, '/Users/nd/Work/projects/other-repo');
    const state = buildDashboardState(store, t.id, {
      display: 'relative',
      projectRoot: '/Users/nd/Work/projects/tatto-timer',
    });
    expect(state.worktrees[0]!.repoDisplay).toBe('../other-repo');
  });

  it('marks a worktree launchable only when the probe says it is a karst checkout', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    seedWorktree(t.id, '/Users/nd/Work/projects/karst');
    const probe = (path: string) => path.includes('karst');
    // isCheckout is the LAST optional param; every position before it must be
    // skipped explicitly (the signature only defaults trailing params).
    const state = buildDashboardState(
      store,
      t.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      probe,
    );
    expect(state.worktrees[0]!.launchable).toBe(true);
  });

  it('defaults launchable to false without a probe (never a dead button)', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    seedWorktree(t.id, '/nope');
    const state = buildDashboardState(store, t.id);
    expect(state.worktrees[0]!.launchable).toBe(false);
  });

  it('flags console on a gate stage whose stage row recorded an artifactPath', () => {
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    setStage(store, t.id, 'uat', { status: 'passed', artifactPath: '/logs/uat.log' });
    setStage(store, t.id, 'review', { status: 'passed', artifactPath: null });
    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.uat.console).toBe(true);
    expect(state.insideViews.review.console).toBe(false);
  });

  it('never flags a non-gate stage, whatever its artifactPath', () => {
    const t = createTicket(store, { key: 'PROJ-2', title: 'thing' });
    setStage(store, t.id, 'impl', { status: 'passed', artifactPath: '/logs/impl.log' });
    setStage(store, t.id, 'ship', { status: 'passed', artifactPath: '/logs/ship.log' });
    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.impl.console).toBeFalsy();
    expect(state.insideViews.ship.console).toBeFalsy();
  });

  it('flags console on a RUNNING gate stage before any artifactPath exists', () => {
    const t = createTicket(store, { key: 'PROJ-4', title: 'thing' });
    setStage(store, t.id, 'uat', { status: 'running', artifactPath: null });
    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.uat.console).toBe(true);
  });

  it('does not flag a gate stage that has no stage row at all', () => {
    const t = createTicket(store, { key: 'PROJ-3', title: 'thing' });
    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.uat.console).toBeFalsy();
    expect(state.insideViews.review.console).toBeFalsy();
  });
});

describe('buildDashboardState — ship header slot', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  it('offers confirm when the ticket sits at ship ready', () => {
    const t = createTicket(store, { key: 'SHIP-C', title: 'ship' });
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id).ship).toEqual({ kind: 'confirm' });
  });

  it('reports waiting-merge when ship is parked awaiting merge', () => {
    const t = createTicket(store, { key: 'SHIP-W', title: 'ship' });
    setStage(store, t.id, 'ship', { status: 'passed', startedAt: '2026-08-09T10:00:00.000Z' });
    parkGateStage(store, {
      ticketId: t.id, stageKey: 'ship', kind: 'awaiting-merge',
      reason: 'PR #412 is open and unmerged', runAt: '2026-08-09T10:33:42.000Z', gates: [],
    });
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id).ship.kind).toBe('waiting-merge');
  });

  it('reports retry when ship failed', () => {
    const t = createTicket(store, { key: 'SHIP-F', title: 'ship' });
    setStage(store, t.id, 'ship', { status: 'failed', verdict: 'gh pr create failed' });
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(t.id);
    expect(buildDashboardState(store, t.id).ship).toEqual({ kind: 'retry', reason: 'gh pr create failed' });
  });
});

describe('buildDashboardState — send back to implement', () => {
  let store: Store;
  let seq = 0;
  beforeEach(() => {
    store = openStore(':memory:');
    seq = 0;
  });
  afterEach(() => store.close());

  function at(stage: string): number {
    seq += 1;
    const t = createTicket(store, { key: `SB-${seq}`, title: 't' });
    store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run(stage, t.id);
    return t.id;
  }

  it('offers the action on a settled uat stage', () => {
    const id = at('uat');
    setStage(store, id, 'uat', { status: 'passed' });
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: true, stage: 'uat' });
  });

  it('offers the action on a settled review stage', () => {
    const id = at('review');
    setStage(store, id, 'review', { status: 'passed' });
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: true, stage: 'review' });
  });

  it('withholds the action at ship once any current PR has merged', () => {
    const id = at('ship');
    store.db
      .prepare("INSERT INTO prs (ticket_id, repo, number, url, status) VALUES (?, 'api', 12, 'u', 'merged')")
      .run(id);
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: false, reason: 'landed' });
  });

  it('offers the action at ship awaiting confirm (no PR yet)', () => {
    const id = at('ship');
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: true, stage: 'ship' });
  });

  it('offers the action at ship while awaiting merge', () => {
    const id = at('ship');
    setStage(store, id, 'ship', { status: 'passed', startedAt: '2026-08-09T10:00:00.000Z' });
    parkGateStage(store, {
      ticketId: id, stageKey: 'ship', kind: 'awaiting-merge',
      reason: 'PR #412 is open and unmerged', runAt: '2026-08-09T10:33:42.000Z', gates: [],
    });
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: true, stage: 'ship' });
  });

  it('withholds the action while a run is genuinely in flight', () => {
    const id = at('uat');
    setStage(store, id, 'uat', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    openStageRun(store, {
      ticketId: id,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-09T10:00:00.000Z',
      pid: 4242,
      startedAt: '2026-08-09T10:00:00.000Z',
    });
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: false, reason: 'in-flight' });
  });

  it('offers the action on an entered-but-not-driven gate — no active run', () => {
    // The machine enters every gate stage `running` (entryPatch); with no open
    // stage_runs row the stage is settled, never in flight.
    const id = at('uat');
    setStage(store, id, 'uat', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: true, stage: 'uat' });
  });

  it('offers the action on a parked (blocked) gate — settled, not running', () => {
    const id = at('uat');
    setStage(store, id, 'uat', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    parkGateStage(store, {
      ticketId: id, stageKey: 'uat', kind: 'capability-missing',
      reason: 'playwright missing', runAt: '2026-08-09T10:33:42.000Z', gates: [],
    });
    expect(buildDashboardState(store, id).sendBack).toEqual({ available: true, stage: 'uat' });
  });

  it('never offers the action at scope/impl/fix/done', () => {
    for (const stage of ['scope', 'impl', 'fix', 'done'] as const) {
      const id = at(stage);
      expect(buildDashboardState(store, id).sendBack).toEqual({ available: false, reason: 'stage' });
    }
  });
});

describe('buildDashboardState — PR feedback action', () => {
  let store: Store;
  let seq = 0;
  const T0 = '2026-01-01T00:00:00.000Z';
  const BLOCK_REASON = 'PR #412 is open and unmerged';
  beforeEach(() => {
    store = openStore(':memory:');
    seq = 0;
  });
  afterEach(() => store.close());

  const AUTHOR: PrReviewAuthor = { login: 'reviewer', typeName: 'User', association: 'MEMBER' };

  function thread(upstreamKey: string): PrReviewThread {
    return {
      nodeId: `PRRT_${upstreamKey}`,
      upstreamKey,
      isResolved: false,
      isOutdated: false,
      path: 'src/app.ts',
      line: 12,
      startLine: null,
      originalLine: 10,
      originalCommitId: 'abc',
      subjectType: 'LINE',
      author: AUTHOR,
      body: 'please fix',
      comments: [],
      updatedAt: T0,
    };
  }

  function feedback(ticketId: number, keys: string[]): void {
    const snapshot: PrFeedbackSnapshot = {
      decision: null,
      reviews: [],
      threads: keys.map(thread),
    };
    reconcilePrFeedback(store, {
      ticketId,
      repo: 'frontend',
      prUrl: 'https://github.com/acme/repo/pull/1',
      snapshot,
      at: T0,
    });
  }

  /** A ticket parked at ship, awaiting merge. Returns its id. */
  function shipTicket(): number {
    seq += 1;
    const t = createTicket(store, { key: `PF-${seq}`, title: 't' });
    store.db.prepare("UPDATE tickets SET stage_current = 'ship' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'ship', {
      status: 'passed',
      startedAt: T0,
      endedAt: T0,
      blockedKind: 'awaiting-merge',
      blockedReason: BLOCK_REASON,
      blockedAt: T0,
    });
    return t.id;
  }

  it('offers the action and reports the open count with unadopted feedback', () => {
    const id = shipTicket();
    feedback(id, ['1', '2']);
    const state = buildDashboardState(store, id);
    expect(state.prFeedbackFix).toEqual({ available: true, round: 1, items: 2 });
    expect(state.openPrFeedback).toBe(2);
  });

  it('withholds the action at impl with reason stage', () => {
    seq += 1;
    const t = createTicket(store, { key: `PF-${seq}`, title: 't' });
    store.db.prepare("UPDATE tickets SET stage_current = 'impl' WHERE id = ?").run(t.id);
    const state = buildDashboardState(store, t.id);
    expect(state.prFeedbackFix).toEqual({ available: false, reason: 'stage' });
    expect(state.openPrFeedback).toBe(0);
  });

  it('keeps the open count while a ship-sourced round is already active', () => {
    const id = shipTicket();
    feedback(id, ['1']);
    const round = openRecoveryRound(store, {
      ticketId: id,
      sourceStage: 'ship',
      sourceProcessId: 'pr-review',
      sourceStageRunId: null,
      sourceProcessRunId: null,
      triggerKind: 'upstream-changes-requested',
      triggerDetail: 'x',
      maxRounds: FIX_ATTEMPT_CAP,
      startedAt: T0,
    });
    store.db
      .prepare("UPDATE recovery_rounds SET status = 'pending' WHERE id = ?")
      .run(round.id);
    const state = buildDashboardState(store, id);
    expect(state.prFeedbackFix).toEqual({ available: false, reason: 'round-active' });
    expect(state.openPrFeedback).toBe(1);
  });

  it('reports zero open feedback with no rows', () => {
    const id = shipTicket();
    expect(buildDashboardState(store, id).openPrFeedback).toBe(0);
  });

  it('leaves the awaiting-merge blocker reason byte-identical with and without feedback', () => {
    // The reason is authored by mergeGate.ts at park time and is out of scope;
    // this ticket adds state fields and nothing else.
    const clean = shipTicket();
    const cleanReason = buildDashboardState(store, clean).currentStage?.blocked?.reason;
    expect(cleanReason).toBe(BLOCK_REASON);

    const reviewed = shipTicket();
    feedback(reviewed, ['1', '2']);
    const reviewedReason = buildDashboardState(store, reviewed).currentStage?.blocked?.reason;
    expect(reviewedReason).toBe(cleanReason);
    expect(buildDashboardState(store, reviewed).openPrFeedback).toBe(2);
  });
});

describe('buildDashboardState — runnable scope', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  function scoped(repos: string[]): number {
    const t = createTicket(store, { key: 'P-1', title: 'x' });
    updateTicketFields(store, t.id, { selectedRepos: repos });
    return t.id;
  }

  // A ticket scoping only non-runnable repos can never have a server, so the
  // dashboard must not offer a Start button for it.
  it('reports hasRunnableRepos false when nothing in scope declares a service', () => {
    const id = scoped(['docs']);
    const s = buildDashboardState(store, id, undefined, undefined, undefined, () => false);
    expect(s.hasRunnableRepos).toBe(false);
  });

  it('reports true when at least one scoped repo is runnable', () => {
    const id = scoped(['docs', 'api']);
    const s = buildDashboardState(store, id, undefined, undefined, undefined, (r) => r === 'api');
    expect(s.hasRunnableRepos).toBe(true);
  });

  it('assumes runnable when the caller injects nothing (manifest unresolved)', () => {
    const id = scoped(['docs']);
    expect(buildDashboardState(store, id).hasRunnableRepos).toBe(true);
  });

  it('reports false for an empty scope — there is nothing to start', () => {
    expect(buildDashboardState(store, scoped([])).hasRunnableRepos).toBe(false);
  });
});

describe('insideViews (the six-stage inside presentation)', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  function ticketAt(stage: string): number {
    const t = createTicket(store, { key: 'IN-1', title: 'inside' });
    store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run(stage, t.id);
    return t.id;
  }

  it('has EXACTLY six stages and never a peer Fix stage', () => {
    const ticketId = ticketAt('impl');
    const state = buildDashboardState(store, ticketId);
    expect(Object.keys(state.insideViews).sort()).toEqual(['done', 'impl', 'review', 'scope', 'ship', 'uat']);
    expect((state.insideViews as Record<string, unknown>).fix).toBeUndefined();
  });

  it('projects the runtime fix stage onto the stage it is causally attached to', () => {
    // A ticket parked at fix with an active UAT recovery round presents UAT.
    const ticketId = ticketAt('fix');
    const state = buildDashboardState(store, ticketId);
    expect(state.presentedStage).toBe('uat');
  });

  it('projects fix onto the interrupted round’s source stage — never the uat default', () => {
    // A ticket whose ONLY recovery round is interrupted (a fix session that
    // died without the marker) is still causally attached to the round's
    // source stage — an interrupted Review round must present Review, not the
    // 'uat' fallback a stage with no qualifying round would draw.
    const ticketId = ticketAt('fix');
    store.db
      .prepare(
        `INSERT INTO recovery_rounds
           (ticket_id, source_stage, source_process_id, trigger_kind, trigger_detail,
            round, max_rounds, status, started_at, ended_at)
         VALUES (?, 'review', 'review', 'blocking-review-findings', 'blocking findings',
                 1, 2, 'interrupted', ?, ?)`,
      )
      .run(ticketId, '2026-08-09T10:00:00.000Z', '2026-08-09T10:30:00.000Z');

    const state = buildDashboardState(store, ticketId);
    expect(state.presentedStage).toBe('review');
  });

  it('renders the quality stages as process lists with recovery inserted causally', () => {
    const ticketId = ticketAt('uat');
    const views = buildDashboardState(store, ticketId).insideViews;
    expect(views.uat.processes.map((p) => p.id)).toEqual(['gates', 'services', 'tester']);
    expect(views.review.processes.map((p) => p.id)).toEqual(['gates', 'review']);
  });

  it('renders the resolved gate names as pending rows before the uat stage runs', () => {
    // The wiring the reducer test cannot prove: the panel's cached resolution
    // must reach the uat view's gates process through buildDashboardState.
    const ticketId = ticketAt('uat');
    const state = buildDashboardState(
      store,
      ticketId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { uat: [{ name: 'test', disabled: false }], review: [] },
    );
    const gates = state.insideViews.uat.processes.find((p) => p.id === 'gates')!;
    const rows = (gates.evidence as { kind: 'gates'; rows: readonly { label: string }[] }).rows;
    expect(rows).toEqual([expect.objectContaining({ label: 'test' })]);
  });

  it('threads runOrder from resolvedGates to the gates process before the uat stage runs', () => {
    const ticketId = ticketAt('uat');
    const state = buildDashboardState(
      store,
      ticketId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        uat: [{ name: 'test', disabled: false }],
        review: [],
        runOrder: {
          uat: [{ name: 'test', repo: '/repos/web', disabled: false }],
          review: [],
        },
      },
      undefined,
      (r) => (r === '/repos/web' ? 'web' : undefined),
    );
    const gates = state.insideViews.uat.processes.find((p) => p.id === 'gates')!;
    const rows = (gates.evidence as { kind: 'gates'; rows: readonly { label: string; repo?: string }[] }).rows;
    expect(rows).toEqual([expect.objectContaining({ label: 'test', repo: 'web' })]);
  });

  it('renders ship and done from the same current PR read', () => {
    const ticketId = ticketAt('ship');
    store.db
      .prepare(
        `INSERT INTO prs (ticket_id, repo, number, url, status)
         VALUES (?, 'web', 40, 'https://github.com/o/r/pull/40', 'open')`,
      )
      .run(ticketId);
    const state = buildDashboardState(store, ticketId);
    const shipMerge = state.insideViews.ship.processes.find((p) => p.id === 'merge')!;
    expect(shipMerge.status).toBe('wait');
    // The done receipt stays pending — nothing is merged.
    expect(state.insideViews.done.processes[0]!.status).toBe('wait');
  });

  it('warns at ship when a blocking finding was recorded under the ticket\'s CURRENT review attempt', () => {
    const ticketId = ticketAt('ship');
    setStage(store, ticketId, 'review', { attempt: 2 });
    recordFindings(store, {
      ticketId,
      attempt: 2,
      runAt: '2026-08-09T10:00:00.000Z',
      findings: [{ severity: 'high', repo: '', title: 'still open', detail: '', source: 'agent' }],
    });
    const state = buildDashboardState(
      store, ticketId,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined,
      'high',
    );
    expect(state.insideViews.ship.processes.find((p) => p.id === 'ship-findings')).toBeDefined();
  });

  it('fix round 1, ruling 1: clears the ship warning once the ticket has moved past the attempt that recorded it', () => {
    // A ticket that got a `high` finding at review attempt 1, was sent back
    // to Implement, fixed, and cleanly re-reviewed (which climbs review's
    // `attempt` to 2 on the fail and records NO new batch on the clean pass,
    // per `workflow/gates/evidence.ts`'s early return on zero findings) must
    // NOT still show the attempt-1 finding forever — `latestFindingBatch`
    // could never clear it, because nothing superseded it with a later batch.
    const ticketId = ticketAt('ship');
    setStage(store, ticketId, 'review', { attempt: 1 });
    recordFindings(store, {
      ticketId,
      attempt: 1,
      runAt: '2026-08-09T10:00:00.000Z',
      findings: [{ severity: 'high', repo: '', title: 'fixed already', detail: '', source: 'agent' }],
    });
    // The fail→fix→clean-re-review climbed review's attempt to 2; no new
    // batch was ever recorded for attempt 2.
    setStage(store, ticketId, 'review', { attempt: 2 });

    const state = buildDashboardState(
      store, ticketId,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined,
      'high',
    );
    expect(state.insideViews.ship.processes.find((p) => p.id === 'ship-findings')).toBeUndefined();
  });

  it('lists the host re-run rows of a gate stage after its batch, with the batch count unchanged', () => {
    const ticketId = ticketAt('uat');
    const base = { ticketId, stageKey: 'uat' as const, attempt: 0 };
    recordGateRun(store, { ...base, runAt: '2026-08-08T10:00:00.000Z', gates: [{ gateName: 'test (web)', exitCode: 1 }] });
    recordGateRun(store, { ...base, runAt: '2026-08-08T10:30:00.000Z', source: HOST_RERUN_SOURCE, gates: [{ gateName: 'test (web)', exitCode: 0 }] });
    const gates = buildDashboardState(store, ticketId).insideViews.uat.processes.find((p) => p.id === 'gates')!;
    const rows = gates.evidence?.kind === 'gates' ? gates.evidence.rows : [];
    expect(rows.map((r) => r.detail)).toEqual(['exit 1', 'host re-run · exit 0']);
    expect(gates.count).toBe('0/1');
  });

  it('mints opaque actions onto evidence rows only when a registry is supplied', () => {
    const ticketId = ticketAt('uat');
    recordGateRun(store, {
      ticketId,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-08T10:00:00.000Z',
      gates: [{ gateName: 'test (web)', exitCode: 0 }],
    });
    const plain = buildDashboardState(store, ticketId).insideViews.uat;
    expect(plain.processes.find((p) => p.id === 'gates')!.action).toBeUndefined();
  });

  it('carries the continuation label through the attach seam (B9)', () => {
    // handoff §10: the label ("Show 2 more") is computed by the reducers on
    // the target; the attach seam must carry it beside the minted action,
    // because the registry itself models only {actionId, kind}.
    const ticketId = ticketAt('done');
    const insert = store.db.prepare(
      `INSERT INTO prs (ticket_id, repo, number, url, status, merged_at)
       VALUES (?, ?, ?, ?, 'merged', ?)`,
    );
    for (let i = 0; i < 8; i += 1) {
      insert.run(ticketId, `repo-${i}`, 100 + i, `https://github.com/o/r/pull/${100 + i}`, '2026-08-08T10:00:00.000Z');
    }
    const registry = new InsideActionRegistry(1, ticketId);
    const state = buildDashboardState(store, ticketId, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, registry);
    const receipt = state.insideViews.done.processes.find((p) => p.id === 'delivery-receipt')!;
    // The delivery rows now carry their own `open-pr` action (the PR number is
    // the link), so the continuation is selected by KIND, not by "the first row
    // that has an action".
    const continuation = receipt.evidence?.rows
      .map((r) => r.action)
      .find((a) => a?.kind === 'open-bounded-evidence');
    expect(continuation).toMatchObject({ kind: 'open-bounded-evidence', label: 'Show 2 more' });
  });

  it('states the running process as the stage live line', () => {
    const ticketId = ticketAt('impl');
    setStage(store, ticketId, 'impl', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    setAgentState(store, ticketId, 'running');
    const impl = buildDashboardState(store, ticketId).insideViews.impl;
    expect(impl.live).toMatchObject({ status: 'run', label: 'Session' });
  });

  it('T952: a running impl stage with no run and agent_state none shows no session and no spinner', () => {
    const ticketId = ticketAt('impl');
    setStage(store, ticketId, 'impl', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    const state = buildDashboardState(store, ticketId);
    expect(state.insideViews.impl.live).toBeUndefined();
    expect(state.insideViews.impl.processes.find((p) => p.id === 'session')).toMatchObject({
      status: 'pending',
      detail: 'no session started',
    });
    expect(state.rail.main.find((s) => s.cell.stageKey === 'impl')?.status).toBe('pending');
  });

  it('names the AI phase as the current process once the gates have passed', () => {
    // The uat stage runs gates first, THEN the Tester. While the Tester runs
    // the stage still reads `running` — the gates are done work, so the gates
    // row must read a checkmark and the header's current process must name the
    // Tester, never Gates (the reported UAT mislead).
    const ticketId = ticketAt('uat');
    setStage(store, ticketId, 'uat', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    const stageRunId = openStageRun(store, {
      ticketId,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-09T10:00:00.000Z',
      startedAt: '2026-08-09T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-09T10:00:00.000Z',
      stageRunId,
      gates: [{ gateName: 'test (web)', exitCode: 0 }],
    });
    openProcessRun(store, {
      ticketId,
      stageKey: 'uat',
      processId: 'tester',
      attempt: 0,
      stageRunId,
      provider: 'codex',
      startedAt: '2026-08-09T10:05:00.000Z',
    });
    const uat = buildDashboardState(store, ticketId).insideViews.uat;
    expect(uat.processes.find((p) => p.id === 'gates')!.status).toBe('pass');
    expect(uat.processes.find((p) => p.id === 'tester')!.status).toBe('run');
    expect(uat.live).toMatchObject({ status: 'run', label: 'Tester' });
  });

  it('the live header never copies the active row text (the row is the ledger of record)', () => {
    const ticketId = ticketAt('uat');
    setStage(store, ticketId, 'uat', { status: 'running', startedAt: '2026-08-09T10:00:00.000Z' });
    const stageRunId = openStageRun(store, {
      ticketId,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-09T10:00:00.000Z',
      startedAt: '2026-08-09T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId,
      stageKey: 'uat',
      attempt: 0,
      runAt: '2026-08-09T10:00:00.000Z',
      stageRunId,
      gates: [{ gateName: 'test (web)', exitCode: 0 }],
    });
    const uat = buildDashboardState(store, ticketId).insideViews.uat;
    const gates = uat.processes.find((p) => p.id === 'gates')!;
    expect(gates.detail).toBeTruthy();
    expect(uat.live).toMatchObject({ status: 'run', label: 'Gates' });
    expect(uat.live).not.toHaveProperty('detail');
  });

  it('omits the live line for a stage with nothing running or waiting', () => {
    const ticketId = ticketAt('impl');
    setStage(store, ticketId, 'impl', { status: 'passed' });
    expect(buildDashboardState(store, ticketId).insideViews.impl.live).toBeUndefined();
  });
});

describe('buildDashboardState — graph inside projection (Slice-2 T10)', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  it('appends graph rows to the impl view only when the host supplies the projection', () => {
    const t = createTicket(store, { key: 'G-1', title: 'graph' });
    store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run('impl', t.id);

    const inert = buildDashboardState(store, t.id);
    expect(inert.insideViews.impl.processes.map((p) => p.id)).toEqual(['session']);

    const wired = buildDashboardState(store, t.id, undefined, undefined, () => [], () => true, undefined, {}, () => 1, () => [], () => null, null, undefined, () => false, () => undefined, {
      enabled: true,
      graphRun: { id: 7, runNumber: 7, status: 'running', approachId: 'karst-graph-engineering', stageAttempt: 0, createdAt: '2026-08-11T00:00:00.000Z' },
      plannerRuns: [],
      nodeRuns: [],
      overrides: [],
      deferrals: [],
      execution: { maxParallel: 1, maxNodeRuns: 40 },
      revision: null,
      diagnostics: [],
      artifacts: [],
      liveSessions: [],
      now: '2026-08-11T01:00:00.000Z',
    });
    const impl = wired.insideViews.impl;
    expect(impl.processes.map((p) => p.id)).toEqual(['session', 'graph']);
    expect(impl.processes[1]!.label).toBe('Implementation graph');
    expect(impl.processes[1]!.status).toBe('run');
  });
});

describe('buildDashboardState — round switcher selection (Option B, T4)', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  /**
   * Two full UAT rounds: attempt 1 fails and opens round 1, the fix runs,
   * attempt 2 fails and opens round 2, attempt 3 is the live/latest attempt
   * (still passing). Returns the ticket id and each attempt's `stageRunId` so
   * a test can build the canonical `attemptKey` for a selection.
   */
  function seedTwoRoundUatHistory(): { ticketId: number; stageRunIds: [number, number, number] } {
    const t = createTicket(store, { key: 'RS-1', title: 'round switcher' });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'uat', { status: 'running', startedAt: '2026-08-20T09:00:00.000Z' });

    // Attempt 1: fails, opens round 1.
    const sr1 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0,
      runAt: '2026-08-20T09:00:00.000Z', startedAt: '2026-08-20T09:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0, runAt: '2026-08-20T09:00:00.000Z', stageRunId: sr1,
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-08-20T09:00:00.000Z', endedAt: '2026-08-20T09:01:00.000Z' }],
    });
    openRecoveryRound(store, {
      ticketId: t.id, sourceStage: 'uat', sourceProcessId: 'gates', sourceStageRunId: sr1,
      sourceProcessRunId: null, triggerKind: 'gate-failure', triggerDetail: 'test (web) failed',
      maxRounds: 3, startedAt: '2026-08-20T09:01:00.000Z',
    });

    // Attempt 2 (round 1's revalidation): fails again, opens round 2.
    const sr2 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 1,
      runAt: '2026-08-20T10:00:00.000Z', startedAt: '2026-08-20T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 1, runAt: '2026-08-20T10:00:00.000Z', stageRunId: sr2,
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-08-20T10:00:00.000Z', endedAt: '2026-08-20T10:01:00.000Z' }],
    });
    openRecoveryRound(store, {
      ticketId: t.id, sourceStage: 'uat', sourceProcessId: 'gates', sourceStageRunId: sr2,
      sourceProcessRunId: null, triggerKind: 'gate-failure', triggerDetail: 'test (web) failed again',
      maxRounds: 3, startedAt: '2026-08-20T10:01:00.000Z',
    });

    // Attempt 3: the live attempt, still running (gates passed, Tester running).
    const sr3 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 2,
      runAt: '2026-08-20T11:00:00.000Z', startedAt: '2026-08-20T11:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 2, runAt: '2026-08-20T11:00:00.000Z', stageRunId: sr3,
      gates: [{ gateName: 'test (web)', exitCode: 0, startedAt: '2026-08-20T11:00:00.000Z', endedAt: '2026-08-20T11:01:00.000Z' }],
    });
    openProcessRun(store, {
      ticketId: t.id, stageKey: 'uat', processId: 'tester', attempt: 2, stageRunId: sr3,
      provider: 'codex', startedAt: '2026-08-20T11:02:00.000Z',
    });

    return { ticketId: t.id, stageRunIds: [sr1, sr2, sr3] };
  }

  it('defaults to the latest attempt and carries no banner when no selection is supplied', () => {
    const { ticketId, stageRunIds } = seedTwoRoundUatHistory();
    const uat = buildDashboardState(store, ticketId).insideViews.uat;
    expect(uat.attempts).toHaveLength(3);
    expect(uat.attempts!.map((a) => a.label)).toEqual([
      'R1',
      'R2',
      'R3',
    ]);
    expect(uat.selectedAttempt).toBe(attemptKey(stageRunIds[2], ''));
    expect(uat.attemptCaption).toBe('opened by UAT test failure');
    // Live: the Tester is still running, so the round states no duration.
    expect(uat.attemptNote).toBeUndefined();
    // The live attempt's own gates/ledger render — same as the pre-switcher read.
    expect(uat.processes.find((p) => p.id === 'gates')!.status).toBe('pass');
  });

  it('keeps a genuinely pre-v25 Tester run (no stage_runs at all) on the default view', () => {
    // Review round 1, [high], fix round 1 (Task 4 review): this test used to
    // simulate its "no stage_run_id" case by seeding a FULL post-v25
    // `stage_runs` history (`seedTwoRoundUatHistory`, 3 attempts) and then
    // nulling `stage_run_id` on the live attempt's OWN Tester row — as if a
    // ticket that HAS a knowable current invocation could still produce an
    // unattributed process run for it. Traced every production writer of a
    // `tester`/`review` process run at stageKey `uat`/`review`
    // (`grep -rn "openProcessRun(" src --include='*.ts' | grep -v '\.test\.'`):
    // only two call sites exist — `runUatTester` (`workflow/uat/tester.ts:474`)
    // and `runFindingsLane` (`workflow/review/findingsLane.ts:283`) — and BOTH
    // are invoked with `stageRunId: evidence.runId` from `workflow/stages/
    // uat.ts:599` and `workflow/stages/review.ts:261,566`, where `evidence` is
    // the SAME `GateRunEvidence` (`workflow/gates/evidence.ts`'s `openGateRun`)
    // that just opened the CURRENT invocation's `stage_runs` row via
    // `openStageRun` — a required, non-optional `number`, never null. Every
    // other `openProcessRun` call site writes a different `stageKey` (`impl`,
    // `ship`, `scope`, `fix`) or a different `processId` (`graph-node`,
    // `graph-planner`, `prefill`, `guide-pull`, `pr-description`, `session`,
    // `fix`), never `tester`/`review` at `uat`/`review`. So a post-v25 ticket
    // whose `currentAttemptFor` names a real live key can never produce a
    // Tester/Review run missing that same key — the scenario the old
    // arrangement manufactured cannot occur in production, and asserting
    // against it under that name overstated this test's coverage.
    //
    // What this test actually covers, and the only case that CAN occur: a
    // ticket with NO `stage_runs` rows at all (pre-v25, or a stage that opened
    // its process run through some future writer without ever calling
    // `openGateRun`) — `currentAttemptFor` then answers `undefined`, and
    // `effectiveAttempt` falls back to the untouched legacy
    // latest-by-process-run-id reduction, which tolerates a `stage_run_id`-less
    // row by construction (`processRunForAttempt`'s `key === null` branch).
    const t = createTicket(store, { key: 'RS-LEGACY', title: 'legacy tester row' });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'uat', { status: 'running', startedAt: '2026-08-20T09:00:00.000Z' });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0, runAt: '2026-08-20T09:00:00.000Z',
      gates: [{ gateName: 'test (web)', exitCode: 0, startedAt: '2026-08-20T09:00:00.000Z', endedAt: '2026-08-20T09:01:00.000Z' }],
    });
    openProcessRun(store, {
      ticketId: t.id, stageKey: 'uat', processId: 'tester', attempt: 0,
      provider: 'codex', startedAt: '2026-08-20T09:02:00.000Z',
    });

    const uat = buildDashboardState(store, t.id).insideViews.uat;
    const tester = uat.processes.find((p) => p.id === 'tester')!;
    expect(tester.detail).not.toBe('no recorded run for this attempt');
    expect(tester.execution).toBeDefined();
  });

  it('selects an explicitly requested historical attempt and renders its batch, with a banner', () => {
    const { ticketId, stageRunIds } = seedTwoRoundUatHistory();
    const requested = attemptKey(stageRunIds[0], '');
    const state = buildDashboardState(
      store, ticketId, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { uat: requested },
    );
    const uat = state.insideViews.uat;
    expect(uat.selectedAttempt).toBe(attemptKey(stageRunIds[0], ''));
    expect(uat.attemptCaption).toBe('1m 0s');
    // A settled attempt's caption is a fact, not a warning: no band.
    expect(uat.attemptNote).toBeUndefined();
    // Round 1's own (failing) batch renders, not the live attempt's.
    expect(uat.processes.find((p) => p.id === 'gates')!.status).toBe('fail');
  });

  it('falls back to latest, silently, when the requested key names no recorded attempt', () => {
    const { ticketId, stageRunIds } = seedTwoRoundUatHistory();
    const state = buildDashboardState(
      store, ticketId, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { uat: 'sr:99999-does-not-exist' },
    );
    const uat = state.insideViews.uat;
    expect(uat.selectedAttempt).toBe(attemptKey(stageRunIds[2], ''));
    expect(uat.attemptCaption).toBe('opened by UAT test failure');
    expect(uat.processes.find((p) => p.id === 'gates')!.status).toBe('pass');
  });

  it('emits no attempts array at all for a stage with fewer than 2 attempts', () => {
    const t = createTicket(store, { key: 'RS-2', title: 'no loop' });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'uat', { status: 'passed', startedAt: '2026-08-20T09:00:00.000Z', endedAt: '2026-08-20T09:30:00.000Z' });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0, runAt: '2026-08-20T09:00:00.000Z',
      gates: [{ gateName: 'test (web)', exitCode: 0 }],
    });
    const uat = buildDashboardState(store, t.id).insideViews.uat;
    expect(uat.attempts).toBeUndefined();
    expect(uat.selectedAttempt).toBeUndefined();
    expect(uat.attemptNote).toBeUndefined();
  });
});

describe('buildDashboardState — findings repo selection', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  it('threads findingsRepoSelection to the quality reducers', () => {
    const t = createTicket(store, { key: 'FR-1', title: 'findings repo' });
    store.db.prepare("UPDATE tickets SET stage_current = 'review' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'review', { status: 'passed', startedAt: '2026-08-20T09:00:00.000Z', endedAt: '2026-08-20T09:30:00.000Z' });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'review', attempt: 0, runAt: '2026-08-20T09:10:00.000Z',
      gates: [{ gateName: 'lint', exitCode: 0, repo: '/wt/web' }],
    });
    recordFindings(store, {
      ticketId: t.id, attempt: 0, runAt: '2026-08-20T09:10:00.000Z',
      findings: [
        { severity: 'high', repo: '/wt/web', title: 'high', detail: '', source: 'agent' },
        { severity: 'low', repo: '/wt/api', title: 'low', detail: '', source: 'agent' },
      ],
    });
    // Without selection: both repos shown, filter emitted with selected: null
    const all = buildDashboardState(store, t.id);
    const reviewAll = all.insideViews.review.processes.find((p) => p.id === 'review')!;
    expect(reviewAll.repoFilter).toEqual({ repos: ['/wt/web', '/wt/api'], selected: null });
    // With selection: only that repo's rows
    const scoped = buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { review: '/wt/api' });
    const reviewScoped = scoped.insideViews.review.processes.find((p) => p.id === 'review')!;
    expect(reviewScoped.repoFilter?.selected).toBe('/wt/api');
    const evidence = reviewScoped.evidence as { kind: 'findings'; rows: readonly { repo?: string }[] };
    expect(evidence.rows.every((r) => r.repo === '/wt/api')).toBe(true);
  });

  it('omitting findingsRepoSelection reproduces prior output', () => {
    const t = createTicket(store, { key: 'FR-2', title: 'no selection' });
    store.db.prepare("UPDATE tickets SET stage_current = 'review' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'review', { status: 'passed', startedAt: '2026-08-20T09:00:00.000Z', endedAt: '2026-08-20T09:30:00.000Z' });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'review', attempt: 0, runAt: '2026-08-20T09:10:00.000Z',
      gates: [{ gateName: 'lint', exitCode: 0, repo: '/wt/web' }],
    });
    recordFindings(store, {
      ticketId: t.id, attempt: 0, runAt: '2026-08-20T09:10:00.000Z',
      findings: [{ severity: 'high', repo: '/wt/web', title: 'h', detail: '', source: 'agent' }],
    });
    const without = buildDashboardState(store, t.id);
    const withUndef = buildDashboardState(store, t.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
    expect(without.insideViews.review).toEqual(withUndef.insideViews.review);
  });
});

describe('inside: a re-entered gate stage shows the current invocation', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  it('renders no gate rows and no observations for a uat round 2 that has recorded nothing', () => {
    // Arrange: round 1 ran and failed, the fix landed, uat was re-entered.
    const t = createTicket(store, { key: 'PROJ-1', title: 'thing' });
    const r1 = openStageRun(store, {
      ticketId: t.id,
      stageKey: 'uat',
      attempt: 1,
      runAt: '2026-09-18T10:00:00.000Z',
      startedAt: '2026-09-18T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id,
      stageKey: 'uat',
      attempt: 1,
      runAt: '2026-09-18T10:00:00.000Z',
      stageRunId: r1,
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:00:30.000Z', repo: '/wt/web' }],
    });
    // The fix landed and `entryPatch` re-entered uat — later than r1's start.
    setStage(store, t.id, 'uat', { status: 'running', verdict: null, startedAt: '2026-09-18T13:00:00.000Z', endedAt: null });
    // `stage_runs` is written at stage ENTRY (before the first gate starts),
    // so a real re-entry opens round 2's stage run immediately — it is what
    // lets `currentAttemptFor` name an invocation that has recorded nothing
    // YET, distinct from "no invocation at all". Recording no gates for it
    // is the whole point of this arrangement.
    openStageRun(store, {
      ticketId: t.id,
      stageKey: 'uat',
      attempt: 2,
      runAt: '2026-09-18T13:00:00.000Z',
      startedAt: '2026-09-18T13:00:00.000Z',
    });

    const state = buildDashboardState(store, t.id);
    const uat = state.insideViews.uat;
    const gates = uat.processes.find((p) => p.id === 'gates')!;

    expect(gates.evidence).toMatchObject({ kind: 'gates', rows: [], failed: 0 });
    expect(gates.status).toBe('run');
    // Round 1 stays reachable, as the tab before the live one.
    expect(uat.attempts?.map((a) => a.label)).toEqual(['R1', 'R2']);
  });

  it('renders the recorded batch once the current invocation records one', () => {
    const t = createTicket(store, { key: 'PROJ-2', title: 'thing' });
    const r1 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 1,
      runAt: '2026-09-18T10:00:00.000Z', startedAt: '2026-09-18T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 1, runAt: '2026-09-18T10:00:00.000Z', stageRunId: r1,
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:00:30.000Z', repo: '/wt/web' }],
    });
    setStage(store, t.id, 'uat', { status: 'running', verdict: null, startedAt: '2026-09-18T13:00:00.000Z', endedAt: null });
    const r2 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 2,
      runAt: '2026-09-18T13:01:00.000Z', startedAt: '2026-09-18T13:01:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 2, runAt: '2026-09-18T13:01:00.000Z', stageRunId: r2,
      gates: [{ gateName: 'test (web)', exitCode: 0, startedAt: '2026-09-18T13:01:00.000Z', endedAt: '2026-09-18T13:01:30.000Z', repo: '/wt/web' }],
    });

    const state = buildDashboardState(store, t.id);
    const gates = state.insideViews.uat.processes.find((p) => p.id === 'gates')!;
    expect(gates.evidence).toMatchObject({ passed: 1, failed: 0 });
  });

  it('leaves a ticket with no stage_runs rows exactly as it was', () => {
    const t = createTicket(store, { key: 'PROJ-3', title: 'thing' });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0, runAt: '2026-09-18T10:00:00.000Z',
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:00:30.000Z', repo: '/wt/web' }],
    });
    setStage(store, t.id, 'uat', { status: 'failed', startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:01:00.000Z' });

    const state = buildDashboardState(store, t.id);
    const gates = state.insideViews.uat.processes.find((p) => p.id === 'gates')!;
    expect(gates.evidence).toMatchObject({ failed: 1 });
  });
});

describe('inside: a gate result superseded by an in-flight recovery round', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  it('notes that the review result predates the fix now in flight', () => {
    const t = createTicket(store, { key: 'SUP-1', title: 'thing' });
    setStage(store, t.id, 'review', {
      status: 'failed',
      verdict: 'blocking findings',
      startedAt: '2026-09-18T10:00:00.000Z',
      endedAt: '2026-09-18T10:05:00.000Z',
    });
    openRecoveryRound(store, {
      ticketId: t.id,
      sourceStage: 'review',
      sourceProcessId: 'review',
      sourceStageRunId: null,
      sourceProcessRunId: null,
      triggerKind: 'gate-failure',
      triggerDetail: 'blocking findings',
      maxRounds: 3,
      startedAt: '2026-09-18T10:06:00.000Z',
    });
    setStage(store, t.id, 'uat', { status: 'running', startedAt: '2026-09-18T13:00:00.000Z', endedAt: null });
    store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run('uat', t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.review.attemptNote).toBe(
      'round 1 is fixing — this result predates that fix, and this stage re-runs',
    );
  });

  it('adds no note to the stage the ticket is currently on', () => {
    const t = createTicket(store, { key: 'SUP-2', title: 'thing' });
    setStage(store, t.id, 'review', {
      status: 'failed',
      verdict: 'blocking findings',
      startedAt: '2026-09-18T10:00:00.000Z',
      endedAt: '2026-09-18T10:05:00.000Z',
    });
    openRecoveryRound(store, {
      ticketId: t.id,
      sourceStage: 'review',
      sourceProcessId: 'review',
      sourceStageRunId: null,
      sourceProcessRunId: null,
      triggerKind: 'gate-failure',
      triggerDetail: 'blocking findings',
      maxRounds: 3,
      startedAt: '2026-09-18T10:06:00.000Z',
    });
    store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run('review', t.id);

    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.review.attemptNote).toBeUndefined();
  });

  it('adds no note when no recovery round is in flight', () => {
    const t = createTicket(store, { key: 'SUP-3', title: 'thing' });
    setStage(store, t.id, 'review', {
      status: 'failed',
      verdict: 'blocking findings',
      startedAt: '2026-09-18T10:00:00.000Z',
      endedAt: '2026-09-18T10:05:00.000Z',
    });

    const state = buildDashboardState(store, t.id);
    expect(state.insideViews.review.attemptNote).toBeUndefined();
  });

  it('keeps a historical selection’s caption in the tab row, apart from the band', () => {
    // A reader who has explicitly selected a past tab still sees that round's
    // own caption, and a plain caption never takes the attention band (the
    // warning/superseded merge is covered in `stateGates.test.ts`).
    const t = createTicket(store, { key: 'SUP-4', title: 'thing' });

    // Two recorded review attempts (round 1 fails, opens round 2's fix).
    const sr1 = openStageRun(store, {
      ticketId: t.id, stageKey: 'review', attempt: 0,
      runAt: '2026-09-18T09:00:00.000Z', startedAt: '2026-09-18T09:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'review', attempt: 0, runAt: '2026-09-18T09:00:00.000Z', stageRunId: sr1,
      gates: [{ gateName: 'review', exitCode: 1, startedAt: '2026-09-18T09:00:00.000Z', endedAt: '2026-09-18T09:00:30.000Z' }],
    });
    setStage(store, t.id, 'review', {
      status: 'failed', verdict: 'blocking findings',
      startedAt: '2026-09-18T09:00:00.000Z', endedAt: '2026-09-18T09:01:00.000Z',
    });
    openRecoveryRound(store, {
      ticketId: t.id, sourceStage: 'review', sourceProcessId: 'review', sourceStageRunId: sr1,
      sourceProcessRunId: null, triggerKind: 'gate-failure', triggerDetail: 'blocking findings',
      maxRounds: 3, startedAt: '2026-09-18T09:01:00.000Z',
    });

    const sr2 = openStageRun(store, {
      ticketId: t.id, stageKey: 'review', attempt: 1,
      runAt: '2026-09-18T10:00:00.000Z', startedAt: '2026-09-18T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'review', attempt: 1, runAt: '2026-09-18T10:00:00.000Z', stageRunId: sr2,
      gates: [{ gateName: 'review', exitCode: 1, startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:00:30.000Z' }],
    });
    setStage(store, t.id, 'review', {
      status: 'failed', verdict: 'blocking findings',
      startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:01:00.000Z',
    });
    openRecoveryRound(store, {
      ticketId: t.id, sourceStage: 'review', sourceProcessId: 'review', sourceStageRunId: sr2,
      sourceProcessRunId: null, triggerKind: 'gate-failure', triggerDetail: 'blocking findings again',
      maxRounds: 3, startedAt: '2026-09-18T10:01:00.000Z',
    });

    // The ticket has since moved to (and is now current on) uat, with round 2
    // still in flight — review holds two settled attempts, neither of them
    // live, and is not the stage the ticket is on.
    setStage(store, t.id, 'uat', { status: 'running', startedAt: '2026-09-18T13:00:00.000Z', endedAt: null });
    store.db.prepare('UPDATE tickets SET stage_current = ? WHERE id = ?').run('uat', t.id);

    const older = attemptKey(sr1, '');
    const state = buildDashboardState(
      store, t.id, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { review: older },
    );
    expect(state.insideViews.review.attemptCaption).toBe('30.0s');
    expect(state.insideViews.review.attemptNote).toBeUndefined();
  });
});

describe('inside: the re-entry window with two or more recorded attempts (Finding 1)', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));
  afterEach(() => store.close());

  /**
   * Two SETTLED attempts, both recorded and finished, then the stage is
   * re-entered STRICTLY AFTER the newest one's `startedAt` — the re-entry
   * window `currentAttemptFor` answers `null` for (the new invocation's
   * `stage_runs` row has not been opened yet, e.g. the ticket paused right
   * after the fix marker fired). Deliberately no `recovery_rounds` row is
   * opened for either attempt, so neither tab's label is decided by the
   * `round !== undefined` branch — this isolates the `isLatest`/`running`
   * fallback the bug lived in.
   */
  function seedReentryWindowWithTwoAttempts(): { ticketId: number; stageRunIds: [number, number] } {
    const t = createTicket(store, { key: 'RE-1', title: 're-entry window' });
    store.db.prepare("UPDATE tickets SET stage_current = 'uat' WHERE id = ?").run(t.id);
    setStage(store, t.id, 'uat', { status: 'running', startedAt: '2026-09-18T09:00:00.000Z' });

    const sr1 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0,
      runAt: '2026-09-18T09:00:00.000Z', startedAt: '2026-09-18T09:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 0, runAt: '2026-09-18T09:00:00.000Z', stageRunId: sr1,
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-09-18T09:00:00.000Z', endedAt: '2026-09-18T09:01:00.000Z' }],
    });

    const sr2 = openStageRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 1,
      runAt: '2026-09-18T10:00:00.000Z', startedAt: '2026-09-18T10:00:00.000Z',
    });
    recordGateRun(store, {
      ticketId: t.id, stageKey: 'uat', attempt: 1, runAt: '2026-09-18T10:00:00.000Z', stageRunId: sr2,
      gates: [{ gateName: 'test (web)', exitCode: 1, startedAt: '2026-09-18T10:00:00.000Z', endedAt: '2026-09-18T10:01:00.000Z' }],
    });

    // Re-entered strictly after sr2's `startedAt` — the new invocation's own
    // `stage_runs` row has not landed yet (unlike `PROJ-1` above, where entry
    // and the new run share an instant). `currentAttemptFor` reads this as
    // `null`: an invocation exists but has recorded nothing.
    setStage(store, t.id, 'uat', { status: 'running', verdict: null, startedAt: '2026-09-18T13:00:00.000Z', endedAt: null });

    return { ticketId: t.id, stageRunIds: [sr1, sr2] };
  }

  it('does not label the newest SETTLED attempt live/run during the re-entry window (criterion 1)', () => {
    const { ticketId } = seedReentryWindowWithTwoAttempts();
    const uat = buildDashboardState(store, ticketId).insideViews.uat;
    expect(uat.attempts).toHaveLength(2);
    // Positional labels, own recorded status — never `live`/`latest`, never
    // a `run` status borrowed from the stage's re-entered `running` cell.
    expect(uat.attempts!.map((a) => a.label)).toEqual(['R1', 'R2']);
    expect(uat.attempts!.map((a) => a.status)).toEqual(['fail', 'fail']);
  });

  it('makes the newest recorded attempt reachable by explicit selection (criterion 2)', () => {
    const { ticketId, stageRunIds } = seedReentryWindowWithTwoAttempts();
    const newest = attemptKey(stageRunIds[1], '');
    const state = buildDashboardState(
      store, ticketId, undefined, undefined, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { uat: newest },
    );
    const gates = state.insideViews.uat.processes.find((p) => p.id === 'gates')!;
    // Reachable: the tab's own recorded (failing) batch renders, not an empty
    // ledger — selecting it must not collapse to the same `null` the default
    // (unclicked) view uses.
    expect(gates.evidence).toMatchObject({ kind: 'gates', failed: 1 });
  });

  it('still renders an empty default ledger when nothing is selected (criterion 3)', () => {
    const { ticketId } = seedReentryWindowWithTwoAttempts();
    const state = buildDashboardState(store, ticketId);
    const gates = state.insideViews.uat.processes.find((p) => p.id === 'gates')!;
    expect(gates.evidence).toMatchObject({ kind: 'gates', rows: [], failed: 0 });
  });

  it('renders a proposal-only blocker as a draft chip (D<n>, neutral dot, no stage)', () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const session = createPlanningSession(store, { projectId, title: 'Plan', core: 'claude', model: null });
    const draft = insertProposal(store, session.id, { title: 'Draft', description: 'd', summary: 's', repos: [] });
    const t = createTicket(store, { key: 'BLK-1', title: 'blocked', projectId });
    addRelation(store, { ticketId: t.id, kind: 'blocked-by', targetProposalId: draft, source: 'user' });

    const chip = buildDashboardState(store, t.id).blockers[0]!;
    expect(chip).toMatchObject({ kind: 'draft', glyph: 'gray', stage: null });
    expect(chip.displayTextParts.id).toBe(`D${draft}`);
  });

  it('lists what the ticket unblocks: waiting tickets then pending drafts that hold it', () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const session = createPlanningSession(store, { projectId, title: 'Plan', core: 'claude', model: null });
    const t = createTicket(store, { key: 'UNB-1', title: 'target', projectId });
    const waiter = createTicket(store, { key: 'UNB-2', title: 'waiter', projectId });
    addRelation(store, { ticketId: waiter.id, kind: 'blocked-by', targetTicketId: t.id, source: 'user' });
    const draft = insertProposal(store, session.id, { title: 'D', description: 'd', summary: 's', repos: [], dependsOn: [`T${t.id}`] });
    const unblocks = buildDashboardState(store, t.id).unblocks;
    expect(unblocks.map((u) => u.displayTextParts.id)).toEqual([`T${waiter.id}`, `D${draft}`]);
    expect(buildDashboardState(store, waiter.id).unblocks).toEqual([]);
  });

  /**
   * `graphInside` is the 16th positional argument (T1359): the projection is
   * injected, so this test supplies it and leaves every earlier default in place.
   */
  const withGraphInside = (ticketId: number, graphInside: unknown) =>
    buildDashboardState(
      store,
      ticketId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      graphInside as never,
    );

  const graphRun = (status: string, recovery?: Record<string, unknown>) => ({
    enabled: true,
    graphRun: { id: 1, runNumber: 1, status, approachId: 'dynamic-graph', stageAttempt: 0, createdAt: '2026-01-01T00:00:00.000Z', ...(recovery ? { recovery } : {}) },
    plannerRuns: [],
    nodeRuns: [],
    overrides: [],
    deferrals: [],
    execution: { maxParallel: 2, maxNodeRuns: 8 },
    revision: null,
    diagnostics: [],
    artifacts: [],
    liveSessions: [],
    now: '2026-01-01T00:00:00.000Z',
  });

  it('exposes a blocked graph run’s recovery verdict as graphBlock (T1359)', () => {
    const t = createTicket(store, { key: 'GB-1', title: 'graph' });
    const recovery = { primary: 'replan', replanCount: 1, maxReplans: 2 };
    expect(withGraphInside(t.id, graphRun('blocked', recovery)).graphBlock).toEqual(recovery);
  });

  it('omits graphBlock for a run that is not blocked, for a blocked run with no verdict, and with no projection', () => {
    const t = createTicket(store, { key: 'GB-2', title: 'graph' });
    // A running run has nothing to recover, so the field is absent.
    expect(withGraphInside(t.id, graphRun('running', { primary: 'resume', replanCount: 0, maxReplans: 2 }))).not.toHaveProperty('graphBlock');
    // A blocked run the host could not judge (an older projection) carries none either.
    expect(withGraphInside(t.id, graphRun('blocked'))).not.toHaveProperty('graphBlock');
    // No projection → no field, so every graph-less snapshot is unchanged.
    expect(buildDashboardState(store, t.id)).not.toHaveProperty('graphBlock');
  });
});
