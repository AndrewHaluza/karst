import { describe, it, expect, beforeEach } from 'vitest';
import { join } from 'node:path';
import { openStore, type Store } from '../../store/db.js';
import { createTicket, updateTicketFields } from '../../store/tickets.js';
import { recordPlacement } from '../../store/placement.js';
import { addRelation } from '../../store/ticketRelations.js';
import { insertAttachment } from '../../store/attachments.js';
import { setStage } from '../../store/stages.js';
import { upsertProject } from '../../store/projects.js';
import { createPlanningSession } from '../../store/planningSessions.js';
import { insertProposal, markProposalAccepted } from '../../store/planningProposals.js';
import { applyPrefill, buildTicketFormState, BACKEND_SANDBOX_LOCK, BACKEND_SESSION_LOCK } from './state.js';
import type { Manifest, RepositoryDef } from '../../manifest/types.js';
import {
  fullPreset,
  manifest as buildManifest,
  repo as bareRepo,
  runnableRepo,
  slot,
} from '../../manifest/fixtures.js';
import type { PoolAgent } from '../../agents/pool.js';
import type { ModelCatalog } from '../../agent/modelCatalog.js';

const AGENTS: PoolAgent[] = [{ name: 'reviewer', source: 'file' }];
const REMOTE_MODELS: ModelCatalog = {
  claude: [{ id: 'claude-remote', label: 'Claude Remote', providers: ['claude'] }],
  codex: [{ id: 'codex-remote', label: 'Codex Remote', providers: ['codex'] }],
  antigravity: [{ id: 'agy-remote', label: 'Antigravity Remote', providers: ['antigravity'] }],
  opencode: [],
  opencode2: [],
};

// The bundled catalog ships an empty opencode section, so a preset targeting
// opencode seeds its models from an injected catalog in these tests.
const PRESET_MODELS: ModelCatalog = {
  ...REMOTE_MODELS,
  opencode: [
    { id: 'opencode-go/deepseek-v4-flash', label: 'DeepSeek V4 Flash', providers: ['opencode'] },
  ],
};

function svc(over: Partial<RepositoryDef> = {}): RepositoryDef {
  return runnableRepo({ ports: [slot('port', 'PORT', 3000)] }, over);
}

const MANIFEST: Manifest = buildManifest(
  {
    fe: svc({ signals: ['ui', 'modal'] }),
    be: svc({ signals: ['api'] }),
  },
  {
    portRange: [4000, 4100],
    approaches: [
      {
        id: 'rpi',
        label: 'RPI',
        recommended: true,
        source: { type: 'git', repo: 'a/b', ref: 'main', include: ['.claude/agents'] },
      },
      {
        id: 'tdd',
        label: 'TDD',
        source: { type: 'git', repo: 'a/b', ref: 'main', include: ['skills/tdd'] },
      },
      // No source → built-in approach, needs no install, always offered.
      { id: 'direct', label: 'Direct' },
    ],
    agents: {},
    worktreePathDisplay: 'absolute',
  },
);

describe('buildTicketFormState — create mode', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('starts an empty draft in create mode', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(s.mode).toBe('create');
    expect(s.ticketId).toBeUndefined();
    expect(s.key).toBe('');
    expect(s.title).toBe('');
    expect(s.brief).toBeNull();
    expect(s.briefFetchedAt).toBeNull();
    expect(s.stepper).toEqual([]); // no ticket yet → no workflow to show
  });

  it("defaults provider to 'manual' when the manifest has no ticketing config", () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(s.provider).toBe('manual');
  });

  it('reflects the configured ticketing provider', () => {
    const withClickup: Manifest = { ...MANIFEST, ticketing: { provider: 'clickup' } };
    const s = buildTicketFormState(store, withClickup, () => [], () => []);
    expect(s.provider).toBe('clickup');
  });

  it('builds the Key placeholder from the provider format (SET-62)', () => {
    expect(buildTicketFormState(store, MANIFEST, () => [], () => []).keyPlaceholder).toBe(
      'e.g. PROJ-142',
    );
    const withClickup: Manifest = { ...MANIFEST, ticketing: { provider: 'clickup' } };
    expect(
      buildTicketFormState(store, withClickup, () => [], () => []).keyPlaceholder,
    ).toBe('e.g. 869e889uh');
  });

  it('enables ticket search for a clickup provider with a configured list (default on)', () => {
    const withClickup: Manifest = {
      ...MANIFEST,
      ticketing: { provider: 'clickup', listId: '42' },
    };
    const s = buildTicketFormState(store, withClickup, () => [], () => []);
    expect(s.ticketSearchEnabled).toBe(true);
  });

  it('disables ticket search without a configured list (nothing to search)', () => {
    const withClickup: Manifest = { ...MANIFEST, ticketing: { provider: 'clickup' } };
    const s = buildTicketFormState(store, withClickup, () => [], () => []);
    expect(s.ticketSearchEnabled).toBe(false);
  });

  it('honors an explicit searchEnabled: false', () => {
    const off: Manifest = {
      ...MANIFEST,
      ticketing: { provider: 'clickup', listId: '42', searchEnabled: false },
    };
    const s = buildTicketFormState(store, off, () => [], () => []);
    expect(s.ticketSearchEnabled).toBe(false);
  });

  it('disables ticket search for the manual provider', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(s.ticketSearchEnabled).toBe(false);
  });

  it('enables provider-ticket creation only for the clickup provider (869e9xq5y-fu1)', () => {
    const withClickup: Manifest = { ...MANIFEST, ticketing: { provider: 'clickup' } };
    expect(
      buildTicketFormState(store, withClickup, () => [], () => []).canCreateProviderTicket,
    ).toBe(true);
    // No listId still allows creation — an unconfigured list must surface its
    // clear inline error, not hide the control that would say so.
    expect(
      buildTicketFormState(store, withClickup, () => [], () => []).canCreateProviderTicket,
    ).toBe(true);
    expect(buildTicketFormState(store, MANIFEST, () => [], () => []).canCreateProviderTicket).toBe(
      false,
    );
  });

  it('offers the current provider models from an injected catalog', () => {
    const withCodex: Manifest = { ...MANIFEST, agentProvider: 'codex' };
    const s = buildTicketFormState(
      store,
      withCodex,
      () => [],
      () => [],
      undefined,
      undefined,
      REMOTE_MODELS,
    );
    expect(s.models).toEqual([
      { id: 'codex-remote', label: 'Codex Remote', providers: ['codex'] },
    ]);
  });

  it('carries the whole model catalog so the webview can re-filter on an agent-core switch', () => {
    // Create mode: the host no-ops set-provider (no ticket to persist), so no
    // state push follows a provider pick. The page must be able to re-render
    // the Model select locally, which needs every provider's models — the
    // flattened `models` list alone (current provider only) cannot answer a
    // switch to a different core.
    const s = buildTicketFormState(
      store,
      MANIFEST,
      () => [],
      () => [],
      undefined,
      undefined,
      REMOTE_MODELS,
    );
    expect(s.modelCatalog).toEqual(REMOTE_MODELS);
  });

  it('offers installed sourced approaches plus built-in (sourceless) ones', () => {
    // rpi installed; tdd sourced-but-not-installed (dropped); direct built-in
    // (always); karst-graph-engineering offered since the Slice 3 T12 flip
    // ships the packaged default ENABLED.
    const s = buildTicketFormState(store, MANIFEST, () => ['rpi'], () => []);
    expect(s.approaches.map((a) => a.id)).toEqual(['rpi', 'direct', 'karst-graph-engineering']);
    expect(s.approaches.every((a) => a.installed === true)).toBe(true);
  });

  it('drops disabled approaches (built-in and installed sourced) from the picker', () => {
    const m: Manifest = {
      ...MANIFEST,
      approaches: [
        { id: 'rpi', label: 'RPI', source: { type: 'git', repo: 'a/b', ref: 'main', include: ['x'] }, enabled: false },
        { id: 'tdd', label: 'TDD', source: { type: 'git', repo: 'a/b', ref: 'main', include: ['y'] } },
        { id: 'direct', label: 'Direct', enabled: false },
        { id: 'single-subagent', label: 'Single subagent' },
      ],
    };
    // rpi installed but disabled → dropped; direct built-in but disabled → dropped;
    // tdd installed+enabled → kept; single-subagent built-in+enabled → kept;
    // karst-graph-engineering packaged default is ENABLED (Slice 3 T12 flip) → kept.
    const s = buildTicketFormState(store, m, () => ['rpi', 'tdd'], () => []);
    expect(s.approaches.map((a) => a.id)).toEqual(['tdd', 'single-subagent', 'karst-graph-engineering']);
  });

  it('always offers a built-in (sourceless) approach even when nothing is installed', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    // direct + the ENABLED packaged graph built-in (Slice 3 T12 flip).
    expect(s.approaches.map((a) => a.id)).toEqual(['direct', 'karst-graph-engineering']);
  });

  it('defaults to the recommended-flagged approach even when it is not first', () => {
    const m: Manifest = {
      ...MANIFEST,
      approaches: [
        { id: 'tdd', label: 'TDD', source: { type: 'git', repo: 'a/b', ref: 'main', include: ['x'] } },
        { id: 'rpi', label: 'RPI', recommended: true, source: { type: 'git', repo: 'a/b', ref: 'main', include: ['y'] } },
      ],
    };
    const s = buildTicketFormState(store, m, () => ['tdd', 'rpi'], () => []);
    expect(s.selectedApproach).toBe('rpi'); // recommended wins over first
  });

  it('returns only built-in approaches and defaults to one when nothing is installed', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    // direct + the ENABLED packaged graph built-in (Slice 3 T12 flip); the
    // default pick stays the first (direct), never the graph built-in.
    expect(s.approaches.map((a) => a.id)).toEqual(['direct', 'karst-graph-engineering']);
    expect(s.selectedApproach).toBe('direct');
  });

  it('returns an empty approaches array and null selectedApproach only when the built-in is disabled', () => {
    // An explicit `approaches: []` still resolves the ENABLED packaged
    // built-in (absence = packaged defaults, Slice 3 T12 flip); with nothing
    // else to pick it IS the default pick. The picker is truly empty only
    // when the built-in is explicitly disabled.
    const m = { ...MANIFEST, approaches: [] };
    const s = buildTicketFormState(store, m, () => [], () => []);
    expect(s.approaches.map((a) => a.id)).toEqual(['karst-graph-engineering']);
    expect(s.selectedApproach).toBe('karst-graph-engineering');
    const disabled = { ...MANIFEST, approaches: [{ id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: false }] };
    const s2 = buildTicketFormState(store, disabled, () => [], () => []);
    expect(s2.approaches).toEqual([]);
    expect(s2.selectedApproach).toBeNull();
  });

  it('lists unclassified repositories', () => {
    const m: Manifest = {
      ...MANIFEST,
      repositories: { fe: svc({ signals: [] }), be: svc({ signals: ['api'] }) },
    };
    const s = buildTicketFormState(store, m, () => [], () => []);
    expect(s.unclassified).toEqual(['fe']);
  });

  it('seeds a repo row per repository with its signals and no selection yet', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(s.repos.map((r) => r.service).sort()).toEqual(['be', 'fe']);
    const fe = s.repos.find((r) => r.service === 'fe')!;
    expect(fe.signals).toEqual(['ui', 'modal']);
    expect(fe.selected).toBe(false);
  });

  it('populates agents from the injected listAgents fn, with no selection yet', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => AGENTS);
    expect(s.agents).toEqual(AGENTS);
    expect(s.selectedAgent).toBeNull();
  });
});

describe('buildTicketFormState — repo auto-selection & approach default', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('auto-selects the lone repository even with a zero score', () => {
    const solo: Manifest = { ...MANIFEST, repositories: { only: svc({ signals: [] }) } };
    const s = buildTicketFormState(store, solo, () => [], () => []);
    const row = s.repos.find((r) => r.service === 'only')!;
    expect(row.score).toBe(0);
    expect(row.selected).toBe(true); // single repository is always chosen
  });

  // The motivating case: karst's own extension repo is edited but never run.
  it('offers a repository with no service, marked not runnable', () => {
    const m: Manifest = {
      ...MANIFEST,
      repositories: { docs: bareRepo({ repoPath: '/repo/docs', signals: ['guide'] }) },
    };
    const s = buildTicketFormState(store, m, () => [], () => []);
    const row = s.repos.find((r) => r.service === 'docs')!;
    expect(row.runnable).toBe(false);
    expect(row.selected).toBe(true); // sole repo: still auto-selected
  });

  it('marks a repository that declares a service as runnable', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(s.repos.every((r) => r.runnable)).toBe(true);
  });

  it('marks a container service as docker, and a command service as not', () => {
    const m: Manifest = {
      ...MANIFEST,
      repositories: {
        db: runnableRepo(
          {
            ports: [slot('port', 'PORT', 5432)],
            docker: { image: 'postgres:16', containerPort: 5432, env: {}, volumes: [], args: [] },
          },
          { repoPath: '/repo/db', signals: [] },
        ),
        api: svc({ repoPath: '/repo/api', signals: [] }),
      },
    };
    const s = buildTicketFormState(store, m, () => [], () => []);
    // What spin does to the machine differs, so the picker says which it is.
    expect(s.repos.find((r) => r.service === 'db')!.docker).toBe(true);
    expect(s.repos.find((r) => r.service === 'api')!.docker).toBe(false);
  });

  it('does not auto-select any repo in a multi-service stack with no score hits', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(s.repos.every((r) => r.selected === false)).toBe(true);
  });

  it('defaults the selected approach to the manifest recommended one, not the first', () => {
    const m: Manifest = {
      ...MANIFEST,
      approaches: [
        { id: 'tdd', label: 'TDD' },
        { id: 'rpi', label: 'RPI', recommended: true },
      ],
    };
    const s = buildTicketFormState(store, m, () => ['tdd', 'rpi'], () => []);
    expect(s.selectedApproach).toBe('rpi'); // recommended wins over first
  });

  it('falls back to the first approach when none is flagged recommended', () => {
    const m: Manifest = {
      ...MANIFEST,
      approaches: [
        { id: 'tdd', label: 'TDD' },
        { id: 'rpi', label: 'RPI' },
      ],
    };
    const s = buildTicketFormState(store, m, () => ['tdd', 'rpi'], () => []);
    expect(s.selectedApproach).toBe('tdd');
  });
});

describe('buildTicketFormState — edit mode', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('loads persisted ticket fields into the draft', () => {
    const t = createTicket(store, { key: 'PROJ-7', title: 'a thing', description: 'desc' });
    updateTicketFields(store, t.id, {
      brief: 'the brief',
      approach: 'tdd',
      selectedRepos: ['be'],
    });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.mode).toBe('edit');
    expect(s.ticketId).toBe(t.id);
    expect(s.key).toBe('PROJ-7');
    expect(s.title).toBe('a thing');
    expect(s.description).toBe('desc');
    expect(s.brief).toBe('the brief');
    expect(s.selectedApproach).toBe('tdd');
  });

  it('carries the provider-shaped Key placeholder in edit mode too (SET-62)', () => {
    const t = createTicket(store, { key: 'PROJ-10', title: 'x' });
    expect(buildTicketFormState(store, MANIFEST, () => [], () => [], t.id).keyPlaceholder).toBe(
      'e.g. PROJ-142',
    );
    const withClickup: Manifest = { ...MANIFEST, ticketing: { provider: 'clickup' } };
    expect(
      buildTicketFormState(store, withClickup, () => [], () => [], t.id).keyPlaceholder,
    ).toBe('e.g. 869e889uh');
  });

  it('edit mode exposes source_fetched_at as briefFetchedAt', () => {
    const t = createTicket(store, { key: 'PROJ-8', title: 'x' });
    expect(buildTicketFormState(store, MANIFEST, () => [], () => [], t.id).briefFetchedAt).toBeNull();
    updateTicketFields(store, t.id, { sourceFetchedAt: '2026-10-30T10:00:00.000Z' });
    expect(buildTicketFormState(store, MANIFEST, () => [], () => [], t.id).briefFetchedAt).toBe(
      '2026-10-30T10:00:00.000Z',
    );
  });

  it('edit mode carries the stored intent and code pointers; a fresh ticket and create mode carry null', () => {
    const t = createTicket(store, { key: 'PROJ-9', title: 'x' });
    expect(buildTicketFormState(store, MANIFEST, () => [], () => [], t.id)).toMatchObject({ intent: null, codePointers: null });
    updateTicketFields(store, t.id, { intent: '## Goal\ng', codePointers: '- a.ts — x' });
    expect(buildTicketFormState(store, MANIFEST, () => [], () => [], t.id)).toMatchObject({ intent: '## Goal\ng', codePointers: '- a.ts — x' });
    expect(buildTicketFormState(store, MANIFEST, () => [], () => [])).toMatchObject({ intent: null, codePointers: null });
  });

  it('retains an absent saved ticket model for the model picker', () => {
    const t = createTicket(store, { key: 'P-MODEL', title: 'keep saved model' });
    updateTicketFields(store, t.id, { model: 'codex-preview-removed' });
    const withCodex: Manifest = { ...MANIFEST, agentProvider: 'codex' };

    const s = buildTicketFormState(
      store,
      withCodex,
      () => [],
      () => [],
      t.id,
      undefined,
      REMOTE_MODELS,
    );

    expect(s.selectedModel).toBe('codex-preview-removed');
    expect(s.models.map((model) => model.id)).toEqual(['codex-remote']);
  });

  it('carries the whole model catalog in edit mode too', () => {
    const t = createTicket(store, { key: 'P-CAT', title: 'catalog' });
    const s = buildTicketFormState(
      store,
      MANIFEST,
      () => [],
      () => [],
      t.id,
      undefined,
      REMOTE_MODELS,
    );
    expect(s.modelCatalog).toEqual(REMOTE_MODELS);
  });

  it('marks previously selected repos as selected', () => {
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { selectedRepos: ['fe'] });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.repos.find((r) => r.service === 'fe')!.selected).toBe(true);
    expect(s.repos.find((r) => r.service === 'be')!.selected).toBe(false);
  });

  it('scores repos against the ticket text and auto-selects hits when none chosen yet', () => {
    // Description contains 'modal' (fe signal) but no 'api' (be signal).
    const t = createTicket(store, { key: 'P-2', title: 'fix', description: 'the login modal breaks' });
    updateTicketFields(store, t.id, { brief: 'the brief' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    const fe = s.repos.find((r) => r.service === 'fe')!;
    const be = s.repos.find((r) => r.service === 'be')!;
    expect(fe.score).toBeGreaterThan(0);
    expect(fe.selected).toBe(true); // auto-selected: score > 0, no explicit pick
    expect(be.score).toBe(0);
    expect(be.selected).toBe(false);
  });

  it('does not override an explicit repo selection with the score-based default', () => {
    // 'modal' scores fe, but the user explicitly picked only be — respect it.
    const t = createTicket(store, { key: 'P-3', title: 'fix', description: 'login modal' });
    updateTicketFields(store, t.id, { selectedRepos: ['be'] });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.repos.find((r) => r.service === 'fe')!.selected).toBe(false);
    expect(s.repos.find((r) => r.service === 'be')!.selected).toBe(true);
  });

  it('reflects the persisted ticket.agent as selectedAgent, and populates agents', () => {
    const t = createTicket(store, { key: 'P-4', title: 'fix' });
    updateTicketFields(store, t.id, { agent: 'reviewer' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => AGENTS, t.id);
    expect(s.agents).toEqual(AGENTS);
    expect(s.selectedAgent).toBe('reviewer');
  });

  it('defaults selectedAgent to null when the ticket has no persisted agent', () => {
    const t = createTicket(store, { key: 'P-5', title: 'fix' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => AGENTS, t.id);
    expect(s.selectedAgent).toBeNull();
  });

  it('throws for an unknown ticket id', () => {
    expect(() => buildTicketFormState(store, MANIFEST, () => [], () => [], 9999)).toThrow(/not found|unknown/i);
  });

  it('projects the ticket stages onto an ordered read-only stepper', () => {
    const t = createTicket(store, { key: 'P-STEP', title: 'fix' });
    setStage(store, t.id, 'scope', { status: 'passed' });
    setStage(store, t.id, 'impl', { status: 'running' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.stepper.map((c) => c.stageKey)).toEqual([
      'scope', 'impl', 'uat', 'review', 'fix', 'ship', 'done',
    ]);
    expect(s.stepper[0]!.status).toBe('passed');
    expect(s.stepper[1]!.status).toBe('running');
    expect(s.stepper[2]!.status).toBe('pending');
  });

  it('reports sessionOpen from the injected predicate in edit mode', () => {
    const t = createTicket(store, { key: 'P-6', title: 'fix' });
    const open = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id, (id) => id === t.id);
    expect(open.sessionOpen).toBe(true);
    const closed = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id, () => false);
    expect(closed.sessionOpen).toBe(false);
  });

  it('defaults sessionOpen to false when no predicate is injected', () => {
    const t = createTicket(store, { key: 'P-7', title: 'fix' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.sessionOpen).toBe(false);
  });
});

describe('buildTicketFormState — sessionOpen in create mode', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('is always false in create mode (no ticket, nothing to lock)', () => {
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], undefined, () => true);
    expect(s.sessionOpen).toBe(false);
  });
});

describe('buildTicketFormState — attachments', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('is empty in create mode', () => {
    const state = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(state.attachments).toEqual([]);
  });

  it('carries each attachment with an absolute src path in edit mode', () => {
    const ticket = createTicket(store, { key: 'P-ATTACH', title: 'attachment' });
    insertAttachment(store, {
      ticketId: ticket.id,
      kind: 'image',
      storedName: 'aaaa1111bbbb2222.png',
      originalName: 'login-error.png',
      byteSize: 4096,
    });

    const state = buildTicketFormState(
      store,
      MANIFEST,
      () => [],
      () => [],
      ticket.id,
      () => false,
      undefined,
      '/storage',
    );

    expect(state.attachments).toEqual([
      {
        id: expect.any(Number),
        kind: 'image',
        name: 'login-error.png',
        byteSize: 4096,
        src: join('/storage', 'attachments', String(ticket.id), 'aaaa1111bbbb2222.png'),
      },
    ]);
  });

  it('is empty when no storage dir is supplied', () => {
    const ticket = createTicket(store, { key: 'P-NOSTORE', title: 'no storage' });
    insertAttachment(store, {
      ticketId: ticket.id,
      kind: 'image',
      storedName: 'aaaa.png',
      originalName: 'a.png',
      byteSize: 1,
    });

    const state = buildTicketFormState(store, MANIFEST, () => [], () => [], ticket.id);
    expect(state.attachments).toEqual([]);
  });
});

describe('buildTicketFormState — agent core (provider) fields', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('create mode offers every implemented provider, selects none, and defaults to the manifest provider', () => {
    const m: Manifest = { ...MANIFEST, agentProvider: 'codex' };
    const s = buildTicketFormState(store, m, () => [], () => []);
    expect(s.agentProviders).toEqual(['claude', 'codex', 'antigravity', 'opencode', 'opencode2']);
    expect(s.selectedAgentProvider).toBeNull();
    expect(s.defaultAgentProvider).toBe('codex');
  });

  it("edit mode reflects the ticket's persisted agentProvider override", () => {
    const t = createTicket(store, { key: 'K-1', title: 't' });
    updateTicketFields(store, t.id, { agentProvider: 'antigravity' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.selectedAgentProvider).toBe('antigravity');
    expect(s.defaultAgentProvider).toBe('claude');
  });

  it("the model list is filtered by the ticket's resolved provider, not always the manifest default", () => {
    const t = createTicket(store, { key: 'K-1', title: 't' });
    updateTicketFields(store, t.id, { agentProvider: 'antigravity' });
    const s = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(s.models.map((m) => m.id)).toContain('gemini-4-argon-high');
    expect(s.models.map((m) => m.id)).not.toContain('claude-opus-4-8');
  });
});

describe('buildTicketFormState — sandbox backend override', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('create mode reports the backend map and no opt-out', () => {
    const state = buildTicketFormState(store, { ...MANIFEST, agentBackends: { codex: 'sbx', opencode: 'docker' } }, () => [], () => []);
    expect(state.agentBackends).toEqual({ codex: 'sbx', opencode: 'docker' });
    expect(state.selectedBackend).toBeNull();
  });

  it('the backend map is empty when the manifest has none', () => {
    expect(buildTicketFormState(store, MANIFEST, () => [], () => []).agentBackends).toEqual({});
  });

  it('reports the core of each preset, resolved like the launch', () => {
    const m: Manifest = {
      ...MANIFEST,
      agentPresets: { fast: fullPreset('codex', 'gpt-5.5'), deep: fullPreset('claude', 'claude-opus-5') },
    };
    const state = buildTicketFormState(store, m, () => [], () => []);
    expect(state.presetCores).toEqual({ fast: 'codex', deep: 'claude' });
  });

  it('previews expert/worker/fast per preset for each graph approach, with the approach fallback', () => {
    const m = {
      ...MANIFEST,
      activeAgentPreset: 'deep',
      agentPresets: {
        deep: { slots: { graphExpert: { provider: 'claude', model: 'claude-sonnet-5' } } },
        plain: { slots: {} },
      },
    } as unknown as Manifest;
    const state = buildTicketFormState(store, m, () => [], () => []);
    const dyn = state.graphRoles['karst-dynamic-graph'] ?? state.graphRoles[Object.keys(state.graphRoles)[0] ?? ''];
    expect(dyn).toBeDefined();
    // '' is the Inherit row: the active preset applies.
    expect(dyn?.['']?.find((l) => l.role === 'expert')).toMatchObject({ text: 'Claude Code · Sonnet 5', source: 'preset' });
    expect(dyn?.['deep']?.find((l) => l.role === 'expert')?.source).toBe('preset');
    expect(dyn?.['plain']?.find((l) => l.role === 'expert')?.source).toBe('approach');
    expect(dyn?.['plain']?.find((l) => l.role === 'worker')?.source).toBe('approach');
  });

  it('previews a dangling ticket preset as the approach profile, not the active preset (T1266 fix)', () => {
    const m = {
      ...MANIFEST,
      activeAgentPreset: 'deep',
      agentPresets: { deep: { slots: { graphExpert: { provider: 'claude', model: 'claude-sonnet-5' } } } },
    } as unknown as Manifest;
    const state = buildTicketFormState(store, m, () => [], () => []);
    const dyn = state.graphRoles['karst-dynamic-graph'] ?? state.graphRoles[Object.keys(state.graphRoles)[0] ?? ''];
    expect(dyn?.['\u0000dangling']?.find((l) => l.role === 'expert')?.source).toBe('approach');
  });

  it('has no graph preview for a manifest whose approaches declare no graph', () => {
    const state = buildTicketFormState(store, MANIFEST, () => [], () => []);
    for (const id of Object.keys(state.graphRoles)) expect(state.approaches.some((a) => a.id === id)).toBe(true);
  });

  it('the Inherit label follows the active preset, not only defaultAgentPreset', () => {
    const m = { ...MANIFEST, activeAgentPreset: 'deep', agentPresets: { deep: fullPreset('claude', 'claude-opus-5') } } as Manifest;
    expect(buildTicketFormState(store, m, () => [], () => []).defaultAgentPreset).toBe('deep');
  });

  it('edit mode surfaces the ticket host opt-out and the backend map', () => {
    const t = createTicket(store, { key: 'A-1', title: 'T' });
    updateTicketFields(store, t.id, { agentBackend: 'host' });
    const state = buildTicketFormState(store, { ...MANIFEST, agentBackends: { opencode: 'docker' } }, () => [], () => [], t.id);
    expect(state.agentBackends).toEqual({ opencode: 'docker' });
    expect(state.selectedBackend).toBe('host');
  });

  it('surfaces a full per-ticket backend override in edit mode', () => {
    const t = createTicket(store, { key: 'A-2', title: 'T' });
    updateTicketFields(store, t.id, { agentBackend: 'ssh:devbox' });
    const state = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    expect(state.selectedBackend).toBe('ssh:devbox');
  });

  const REMOTES = {
    devbox: { host: 'vm', user: 'dev', mode: 'direct' as const, remoteDir: '/srv/karst' },
    dock: { host: 'vm2', user: 'dev', mode: 'docker' as const, remoteDir: '/srv/karst' },
  };

  it('lists the declared remotes and the allowed backends per core', () => {
    const state = buildTicketFormState(
      store,
      { ...MANIFEST, remotes: REMOTES, agentBackends: { claude: 'sbx', opencode: 'docker' } },
      () => [],
      () => [],
    );
    expect(state.remotes).toEqual([
      { name: 'devbox', mode: 'direct' },
      { name: 'dock', mode: 'docker' },
    ]);
    expect(state.allowedBackends.claude).toEqual(['host', 'sbx', 'ssh:devbox']);
    expect(state.allowedBackends.codex).toEqual(['host', 'sbx', 'ssh:devbox']);
    expect(state.allowedBackends.opencode).toEqual(['host', 'docker', 'ssh:devbox', 'ssh:dock']);
    // agy never runs over ssh (arch:AC-26); both spellings carry the docker list.
    expect(state.allowedBackends.agy).toEqual(['host', 'docker']);
    expect(state.allowedBackends.antigravity).toEqual(['host', 'docker']);
  });

  it('locks the backend select while a sandbox exists; only a proven absent probe unlocks it', () => {
    const t = createTicket(store, { key: 'A-3', title: 'T' });
    recordPlacement(store, t.id, { backend: 'sbx', core: 'claude', sandboxName: 'box', reason: null }, 'claude');
    const lock = (present: boolean | undefined) =>
      buildTicketFormState(store, MANIFEST, () => [], () => [], t.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, () => present).backendLocked;
    expect(lock(undefined)).toBe(BACKEND_SANDBOX_LOCK);
    expect(lock(true)).toBe(BACKEND_SANDBOX_LOCK);
    expect(lock(false)).toBeNull();
  });

  it('locks the backend select while a session is open', () => {
    const t = createTicket(store, { key: 'A-4', title: 'T' });
    const state = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id, () => true);
    expect(state.backendLocked).toBe(BACKEND_SESSION_LOCK);
  });
});

describe('buildTicketFormState — agent presets', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('create mode seeds the default preset and its core/model', () => {
    const m: Manifest = {
      ...MANIFEST,
      agentPresets: { fast: fullPreset('opencode', 'opencode-go/deepseek-v4-flash') },
      defaultAgentPreset: 'fast',
    };
    const state = buildTicketFormState(
      store, m, () => [], () => [], undefined, undefined, PRESET_MODELS,
    );
    expect(state.agentPresetNames).toEqual(['fast']);
    expect(state.defaultAgentPreset).toBe('fast');
    expect(state.selectedAgentPreset).toBeNull();
    expect(state.defaultAgentProvider).toBe('opencode');
    expect(state.defaultModel).toBe('opencode-go/deepseek-v4-flash');
    expect(state.models.map((x) => x.id)).toContain('opencode-go/deepseek-v4-flash');
  });

  it('edit mode surfaces the ticket preset and resolves its core/model', () => {
    const m: Manifest = {
      ...MANIFEST,
      agentPresets: {
        fast: fullPreset('opencode', 'opencode-go/deepseek-v4-flash'),
        deep: fullPreset('claude', 'claude-opus-5'),
      },
      defaultAgentPreset: 'fast',
    };
    const t = createTicket(store, { key: 'A-1', title: 'T' });
    updateTicketFields(store, t.id, { agentPreset: 'deep' });
    const state = buildTicketFormState(store, m, () => [], () => [], t.id);
    expect(state.selectedAgentPreset).toBe('deep');
    expect(state.defaultAgentProvider).toBe('claude');
    expect(state.defaultModel).toBe('claude-opus-5');
  });
});

describe('buildTicketFormState — repoBases per-repo base branches', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  it('regular ticket: default is manifest baseline and source is manifest', () => {
    const state = buildTicketFormState(store, MANIFEST, () => [], () => []);
    const feBase = state.repoBases.find((b) => b.repo === 'fe');
    expect(feBase).toBeDefined();
    expect(feBase!.default).toBe('develop');
    expect(feBase!.defaultLabel).toBeUndefined();
    expect(feBase!.source).toBe('manifest');
    expect(feBase!.value).toBe('');
  });

  it('sub-task: default is parent branch, defaultLabel is parent branch: <branch> (default), manifest baseline in candidates', () => {
    const parent = createTicket(store, { key: 'PAR-10', title: 'Parent' });
    store.db
      .prepare(
        `INSERT INTO worktrees (ticket_id, repo, path, branch, base_ref, deps_mode)
         VALUES (?, ?, ?, ?, ?, 'inherited')`,
      )
      .run(parent.id, '/repo', '/tmp/wt-par', 'karst/feat/par-10', 'develop');
    const child = createTicket(store, { key: 'PAR-10-s1', title: 'Child', subtaskParentId: parent.id });

    const state = buildTicketFormState(store, MANIFEST, () => [], () => [], child.id);
    const feBase = state.repoBases.find((b) => b.repo === 'fe');
    expect(feBase).toBeDefined();
    expect(feBase!.default).toBe('karst/feat/par-10');
    expect(feBase!.defaultLabel).toBe('parent branch: karst/feat/par-10 (default)');
    expect(feBase!.source).toBe('parent');
    expect(feBase!.candidates).toContain('develop');

    // With an explicit override
    updateTicketFields(store, child.id, { baseRefs: { fe: 'develop' } });
    const stateOverridden = buildTicketFormState(store, MANIFEST, () => [], () => [], child.id);
    const feOver = stateOverridden.repoBases.find((b) => b.repo === 'fe');
    expect(feOver!.source).toBe('override');
    expect(feOver!.value).toBe('develop');
  });
});

describe('applyPrefill — approved-draft base picks', () => {
  let store: Store;
  beforeEach(() => (store = openStore(':memory:')));

  const prefill = { title: 'T', description: 'D', summary: '', repos: [] as string[] };

  it('keeps a chosen base as an override even when it equals the manifest default', () => {
    const built = buildTicketFormState(store, MANIFEST, () => [], () => []);
    const state = applyPrefill(built, { ...prefill, baseRefs: { fe: 'develop' } });
    const fe = state.repoBases.find((b) => b.repo === 'fe')!;
    expect(fe.value).toBe('develop');
    expect(fe.source).toBe('override');
  });

  it('labels a draft review page D<n>, and a blank page nothing', () => {
    const built = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(built.refLabel).toBeUndefined();
    expect(applyPrefill(built, { ...prefill, draftId: 88 }).refLabel).toBe('D88');
  });

  it('lists the staged draft files as staged rows while unbound', () => {
    const built = buildTicketFormState(store, MANIFEST, () => [], () => []);
    const state = applyPrefill(built, {
      ...prefill,
      attachments: [{ name: 'a.html', storedName: '0123456789abcdef.html', kind: 'file', byteSize: 5 }],
    });
    expect(state.attachments).toEqual([
      { id: -1, kind: 'file', name: 'a.html', byteSize: 5, src: '', staged: true, storedName: '0123456789abcdef.html' },
    ]);
    expect(applyPrefill(built, prefill).attachments).toEqual(built.attachments);
  });

  it('sets briefSource: draft for a planning prefill, manual otherwise', () => {
    const built = buildTicketFormState(store, MANIFEST, () => [], () => []);
    expect(built.briefSource).toEqual({ kind: 'manual' });
    expect(applyPrefill(built, { ...prefill, draftId: 7 }).briefSource).toEqual({ kind: 'draft', draftId: 7 });
    expect(applyPrefill(built, prefill).briefSource).toEqual({ kind: 'manual' });
  });

  it('edit mode: provider only when a fetch wrote the brief, draft for a never-fetched planned ticket', () => {
    const fetched = createTicket(store, { key: 'F-1', title: 'f' });
    updateTicketFields(store, fetched.id, { sourceRef: 'abc', sourceFetchedAt: '2026-01-01T00:00:00.000Z' });
    const boundOnly = createTicket(store, { key: 'B-1', title: 'b' });
    updateTicketFields(store, boundOnly.id, { sourceRef: 'abd' });
    const hand = createTicket(store, { key: 'D-1', title: 'd' });
    const projectId = upsertProject(store, { slug: 'brief-src' }).id;
    const sessionId = createPlanningSession(store, { projectId, title: 's', core: 'claude', model: null }).id;
    const draftId = insertProposal(store, sessionId, { title: 'p', description: 'd', summary: 'sum', repos: [] });
    const planned = createTicket(store, { key: 'PL-1', title: 'p', projectId });
    markProposalAccepted(store, draftId, planned.id);
    updateTicketFields(store, planned.id, { sourceRef: 'abe' });
    const b = (id: number) => buildTicketFormState(store, MANIFEST, () => [], () => [], id).briefSource;
    expect(b(fetched.id).kind).toBe('provider');
    expect(b(boundOnly.id)).toEqual({ kind: 'manual' });
    expect(b(hand.id)).toEqual({ kind: 'manual' });
    expect(b(planned.id)).toEqual({ kind: 'draft', draftId });
    updateTicketFields(store, planned.id, { sourceFetchedAt: '2026-01-02T00:00:00.000Z' });
    expect(b(planned.id).kind).toBe('provider');
  });

  it('names the sub-task parent as T<n> on create, and the ticket as T<n> · KEY on edit', () => {
    const parent = createTicket(store, { key: 'P-1', title: 'p' });
    const child = createTicket(store, { key: 'P-1-s1', title: 'c', subtaskParentId: parent.id });
    const create = buildTicketFormState(store, MANIFEST, () => [], () => [], undefined, undefined, undefined, undefined, undefined, undefined, undefined, parent.id);
    expect(create.subtaskOf).toBe(`Sub-task of T${parent.id}`);
    const edit = buildTicketFormState(store, MANIFEST, () => [], () => [], child.id);
    expect(edit.refLabel).toBe(`T${child.id} · P-1-s1`);
    expect(edit.subtaskOf).toBe(`Sub-task of T${parent.id}`);
  });

  it('leaves repos without a pick on their default', () => {
    const built = buildTicketFormState(store, MANIFEST, () => [], () => []);
    const state = applyPrefill(built, prefill);
    expect(state.repoBases).toEqual(built.repoBases);
  });

  it('maps relation kinds to readable kind labels including parent and child', () => {
    const parent = createTicket(store, { key: 'PAR-1', title: 'Parent' });
    const child = createTicket(store, { key: 'CHD-1', title: 'Child' });
    const blocker = createTicket(store, { key: 'BLK-1', title: 'Blocker' });

    // ticket has parent PAR-1
    addRelation(store, { ticketId: child.id, kind: 'parent', targetTicketId: parent.id, source: 'user' });
    // ticket is blocked by BLK-1
    addRelation(store, { ticketId: child.id, kind: 'blocked-by', targetTicketId: blocker.id, source: 'user' });

    const childState = buildTicketFormState(store, MANIFEST, () => [], () => [], child.id);
    const parentRel = childState.relations?.find((r) => r.kind === 'parent');
    expect(parentRel?.kindLabel).toBe('Parent');

    const blockedByRel = childState.relations?.find((r) => r.kind === 'blocked-by');
    expect(blockedByRel?.kindLabel).toBe('Waits on');

    // On parent ticket, child relation is derived as 'child'
    const parentState = buildTicketFormState(store, MANIFEST, () => [], () => [], parent.id);
    const childRel = parentState.relations?.find((r) => r.kind === 'child');
    expect(childRel?.kindLabel).toBe('Child');

    // On blocker ticket, inverse relation is derived as 'blocks'
    const blockerState = buildTicketFormState(store, MANIFEST, () => [], () => [], blocker.id);
    const blocksRel = blockerState.relations?.find((r) => r.kind === 'blocks');
    expect(blocksRel?.kindLabel).toBe('Unblocks');
  });

  it('renders a proposal-only relation as a draft chip (D<n>, neutral dot, no stage)', () => {
    const projectId = upsertProject(store, { slug: 'p' }).id;
    const session = createPlanningSession(store, { projectId, title: 'Plan', core: 'claude', model: null });
    const draft = insertProposal(store, session.id, { title: 'Draft', description: 'd', summary: 's', repos: [] });
    const t = createTicket(store, { key: 'BLK-1', title: 'blocked', projectId });
    addRelation(store, { ticketId: t.id, kind: 'blocked-by', targetProposalId: draft, source: 'user' });

    const state = buildTicketFormState(store, MANIFEST, () => [], () => [], t.id);
    const rel = state.relations!.find((r) => r.kind === 'blocked-by')!;
    expect(rel.refView).toMatchObject({ kind: 'draft', glyph: 'gray', stage: null });
    expect(rel.refView!.displayTextParts.id).toBe(`D${draft}`);
  });
});
