import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type Store } from '../../store/db.js';
import { setStage } from '../../store/stages.js';
import { buildTicketFormState } from './state.js';
import { upsertProject } from '../../store/projects.js';
import { createPlanningSession } from '../../store/planningSessions.js';
import { insertProposal, markProposalAccepted } from '../../store/planningProposals.js';
import {
  createTicket,
  deleteTicket,
  getTicket,
  getTicketByKey,
  listTickets,
  setStageCurrent,
  updateTicketFields,
} from '../../store/tickets.js';
import {
  buildTicketFormActions,
  onSourceRefBound,
  type TicketFormActionsDeps,
  type StartTicketResult,
  type StartTicketOptions,
  REVIEW_STALLED_START_MESSAGE,
} from './actions.js';
import { recordPlacement } from '../../store/placement.js';
import { addRelation, isBlocked, listBlockers } from '../../store/ticketRelations.js';
import type { TicketFormActionsCtx } from './panel.js';
import { routeTicketFormAction } from './messages.js';
import type { TicketDraftFields } from './messages.js';
import type { TicketFormHostMessage } from './messages.js';
import type { ContextBrief, TicketingProvider } from '../../integrations/ticketing.js';
import type { AgentAdapter } from '../../agent/adapter.js';
import type { AgentProvider, Manifest, RepositoryDef } from '../../manifest/types.js';
import { manifest as buildManifest, runnableRepo, slot } from '../../manifest/fixtures.js';
import {
  getAttachment,
  insertAttachment,
  listAttachments,
} from '../../store/attachments.js';
import { listProcessRuns } from '../../store/processRuns.js';
import { insertOpenPark, listOpenParks } from '../../store/usageLimitParks.js';
import { activeCarryViews } from './state.js';
import type { CarryChoice } from '../../workflow/carriedPick.js';
import { UsageLimitError } from '../../agent/cliFailure.js';
import type { DriveProcessBundle } from '../../agent/processAssignment.js';
import { MAX_PASTE_BYTES } from '../../attachments/ingest.js';
import { attachmentDir, attachmentPath } from '../../attachments/paths.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function freshStorage(): string {
  const dir = mkdtempSync(join(tmpdir(), 'karst-ticket-form-attachments-'));
  dirs.push(dir);
  return dir;
}

function sourceFile(name: string, contents: string): string {
  const path = join(freshStorage(), name);
  writeFileSync(path, contents);
  return path;
}

function sourceImage(name: string): string {
  return sourceFile(name, `PNGDATA:${name}`);
}

function svc(over: Partial<RepositoryDef> = {}): RepositoryDef {
  return runnableRepo({ start: 'x', ports: [slot('port', 'PORT', 3000)] }, over);
}

const MANIFEST: Manifest = buildManifest(
  { fe: svc({ signals: ['ui'] }), be: svc({ signals: ['api'] }) },
  {
    portRange: [4000, 4100],
    approaches: [
      {
        id: 'rpi',
        label: 'RPI',
        recommended: true,
        source: { type: 'git', repo: 'a/b', ref: 'main', include: ['.claude/agents'] },
      },
    ],
    agents: {},
    worktreePathDisplay: 'absolute',
  },
);

const BRIEF: ContextBrief = {
  title: 'Login modal',
  description: 'ui bug',
  tags: ['frontend'],
  comments: [],
  attachments: [],
};

function fakeProvider(over: Partial<TicketingProvider> = {}): TicketingProvider {
  return {
    updateStatus: vi.fn(),
    fetchTicket: vi.fn(async () => BRIEF),
    ...over,
  };
}

function fakeAdapter(): AgentAdapter {
  return {
    requiredBinary: 'claude',
    capabilities: { lifecycleEvents: false, resume: false },
    buildInteractiveCommand: () => ({ command: 'c', args: [], env: {} }),
    runHeadless: vi.fn(async () => ({ sessionId: 's', verdict: null, raw: '["x","y"]' })),
  };
}

/**
 * A ctx with a mutable ticket binding (mirrors the real panel ctx). Records
 * posts; `bindTicket` flips it to edit mode so persist-on-fetch can rebind a
 * create panel to its new draft.
 */
function mkCtx(ticketId?: number): TicketFormActionsCtx & {
  posted: TicketFormHostMessage[];
  pushes: number;
  statePushes: number;
  boundTicketId?: number;
  closes: number;
} {
  let boundId = ticketId;
  let pushes = 0;
  let closes = 0;
  const posted: TicketFormHostMessage[] = [];
  const ctx = {
    posted,
    get pushes() {
      return pushes;
    },
    get statePushes() {
      return pushes;
    },
    get boundTicketId() {
      return boundId;
    },
    get closes() {
      return closes;
    },
    post: (m: TicketFormHostMessage) => posted.push(m),
    pushState: () => {
      pushes += 1;
    },
    get ticketId() {
      return boundId;
    },
    get mode(): 'create' | 'edit' {
      return boundId === undefined ? 'create' : 'edit';
    },
    bindTicket: (id: number) => {
      boundId = id;
    },
    commitPrefill: () => {},
    close: () => {
      closes += 1;
    },
  };
  return ctx as TicketFormActionsCtx & {
    posted: TicketFormHostMessage[];
    pushes: number;
    statePushes: number;
    boundTicketId?: number;
    closes: number;
  };
}

describe('buildTicketFormActions', () => {
  let store: Store;
  let deps: TicketFormActionsDeps;
  let onCreated: ReturnType<typeof vi.fn<() => void>>;
  let writeSignals: ReturnType<typeof vi.fn<(p: string, s: string, sig: string[]) => void>>;
  let reloadManifest: ReturnType<typeof vi.fn<() => void>>;
  let listInstalledIds: ReturnType<typeof vi.fn<() => string[]>>;
  let startTicket: ReturnType<
    typeof vi.fn<(id: number, opts: StartTicketOptions) => Promise<StartTicketResult>>
  >;
  let openDashboard: ReturnType<typeof vi.fn<(id: number) => void>>;

  beforeEach(() => {
    store = openStore(':memory:');
    onCreated = vi.fn<() => void>();
    writeSignals = vi.fn<(p: string, s: string, sig: string[]) => void>();
    reloadManifest = vi.fn<() => void>();
    listInstalledIds = vi.fn<() => string[]>(() => ['rpi']);
    startTicket = vi.fn<(id: number, opts: StartTicketOptions) => Promise<StartTicketResult>>(
      async () => ({ ok: true }),
    );
    openDashboard = vi.fn<(id: number) => void>();
    const adapter = fakeAdapter();
    deps = {
      store,
      manifest: MANIFEST,
      manifestPath: '/tmp/karst.yml',
      provider: fakeProvider(),
      adapter,
      // Default resolver: the CURRENT deps.adapter under the approved default
      // assignment, read at CALL time so per-test `deps.adapter` swaps apply.
      // Individual tests override this with a configured bundle.
      resolveAnalysisProcess: vi.fn<(id: number | undefined) => DriveProcessBundle | null>(() => ({
        assignment: { agentName: 'Ticket Analysis Agent', provider: 'claude' },
        adapter: deps.adapter,
      })),
      onChange: onCreated,
      writeSignals,
      reloadManifest,
      listInstalledIds,
      startTicket,
      openDashboard,
      storageDir: freshStorage(),
      pickAttachment: async () => [],
      openFile: () => {},
    };
  });

  function makeActions(input: { mode: 'create' | 'edit' }) {
    const ticketId = input.mode === 'edit'
      ? createTicket(store, { key: `ATT-${Math.random()}`, title: 'attachments' }).id
      : undefined;
    const ctx = mkCtx(ticketId);
    const actions = buildTicketFormActions(deps)(ctx);
    return { actions, ctx, deps, ticketId };
  }

  it('fetchSource posts the brief and persists it for an existing ticket', async () => {
    const t = createTicket(store, { key: 'P-1', title: 't' });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m),
      pushState: () => {},
      mode: 'edit',
      ticketId: t.id,
      bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.fetchSource('CU-9');
    // busy on/off + brief posted
    expect(posted.find((m) => m.type === 'brief')).toBeTruthy();
    expect(getTicket(store, t.id).brief).toContain('Login modal');
  });

  it('fetchSource keeps the planning section of a ticket made from a draft, once, after each refetch', async () => {
    const projectId = upsertProject(store, { slug: 'plan-p' }).id;
    const sessionId = createPlanningSession(store, { projectId, title: 's', core: 'claude', model: null }).id;
    const draftId = insertProposal(store, sessionId, { title: 't', description: 'd', summary: 'plan summary', repos: [] });
    const t = createTicket(store, { key: 'P-2', title: 't', projectId });
    markProposalAccepted(store, draftId, t.id);
    const section = `## Planning brief\nplan summary\n\nPlanned in P${sessionId} as D${draftId}.`;
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));

    await actions.fetchSource('CU-9');
    await actions.fetchSource('CU-9');

    const brief = getTicket(store, t.id).brief ?? '';
    expect(brief).toContain('Login modal');
    expect(brief.endsWith(`\n\n${section}`)).toBe(true);
    expect(brief.split('## Planning brief').length).toBe(2);
  });

  describe('attachBriefAttachment', () => {
    const SPEC = { name: 'spec.md', url: 'https://files.example/spec.md' };

    async function fetched(over: Partial<TicketingProvider> = {}) {
      deps.provider = fakeProvider({
        fetchTicket: vi.fn(async () => ({ ...BRIEF, attachments: [SPEC] })),
        downloadAttachment: vi.fn(async () => new Uint8Array(Buffer.from('# spec'))),
        ...over,
      });
      const made = makeActions({ mode: 'edit' });
      await made.actions.fetchSource('CU-9');
      return made;
    }

    it('downloads the fetched brief attachment through the provider and stores it', async () => {
      const { actions, ctx, deps, ticketId } = await fetched();
      await actions.attachBriefAttachment(0);
      const rows = listAttachments(deps.store, ticketId!);
      expect(rows.map((r) => r.originalName)).toEqual(['spec.md']);
      expect(deps.provider.downloadAttachment).toHaveBeenCalledWith(SPEC);
      expect(ctx.statePushes).toBeGreaterThan(0);
    });

    it('rejects an index outside the last fetched brief', async () => {
      const { actions, ctx, deps, ticketId } = await fetched();
      await actions.attachBriefAttachment(5);
      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      expect(ctx.posted).toContainEqual(expect.objectContaining({ type: 'error' }));
    });

    it('asks for a re-fetch when no brief was fetched in this panel', async () => {
      const { actions, ctx } = makeActions({ mode: 'edit' });
      await actions.attachBriefAttachment(0);
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('Re-fetch') }),
      );
    });

    it('reports a provider without downloads instead of throwing', async () => {
      const { actions, ctx } = await fetched({ downloadAttachment: undefined });
      await actions.attachBriefAttachment(0);
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('cannot download') }),
      );
    });

    it('surfaces a failed download as an inline error', async () => {
      const { actions, ctx, deps, ticketId } = await fetched({
        downloadAttachment: vi.fn(async () => { throw new Error('download returned 403'); }),
      });
      await actions.attachBriefAttachment(0);
      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('403') }),
      );
    });
  });

  it('fetchSource persists the provider-native priority from the brief', async () => {
    const t = createTicket(store, { key: 'P-2', title: 't' });
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({ ...BRIEF, priority: 'urgent' })),
    });
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    await actions.fetchSource('CU-9');
    expect(getTicket(store, t.id).priority).toBe('urgent');
  });

  it('fetchSource clears a stale priority when the provider stops reporting one', async () => {
    const t = createTicket(store, { key: 'P-3', title: 't' });
    updateTicketFields(store, t.id, { priority: 'urgent' });
    // This brief carries no priority — the provider no longer exposes it.
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    await actions.fetchSource('CU-9');
    expect(getTicket(store, t.id).priority).toBeNull();
  });

  it('fetchSource binds the brief’s canonical sourceRef over the raw input ref', async () => {
    const t = createTicket(store, { key: 'P-5', title: 't' });
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({ ...BRIEF, sourceRef: 'DEF-456', internalRef: '9001' })),
    });
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    await actions.fetchSource('CU-9');
    const bound = getTicket(store, t.id);
    expect(bound.sourceRef).toBe('DEF-456');
    // The internal id is kept as the alias a dependency ref resolves through.
    expect(bound.sourceRefInternal).toBe('9001');
  });

  it('fetchSource un-resolves edges resolved through a ref the ticket abandons', async () => {
    // C waits on the provider task CU-T, imported as T.
    const c = createTicket(store, { key: 'RF-C', title: 'C' });
    updateTicketFields(store, c.id, { sourceRef: 'CU-C' });
    const t = createTicket(store, { key: 'RF-T', title: 'T' });
    updateTicketFields(store, t.id, { sourceRef: 'CU-T' });
    addRelation(store, { ticketId: c.id, kind: 'blocked-by', targetRef: 'CU-T', source: 'provider' });
    expect(listBlockers(store, c.id)[0]!.targetTicketId).toBe(t.id);

    // T is re-fetched against a DIFFERENT task: it no longer represents CU-T.
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({ ...BRIEF, sourceRef: 'CU-T2' })),
    });
    await buildTicketFormActions(deps)(mkCtx(t.id)).fetchSource('CU-T2');

    const after = listBlockers(store, c.id)[0]!;
    expect(after.targetTicketId).toBeNull();
    expect(after.targetRef).toBe('CU-T');
    // The dangling ref still blocks — marking T done must not unblock C.
    expect(isBlocked(store, c.id)).toBe(true);
  });

  it('fetchSource ingests the brief relations into ticket_relations', async () => {
    const t = createTicket(store, { key: 'P-4', title: 't' });
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({
        ...BRIEF,
        relations: [
          { kind: 'blocked-by', ref: 'CU-BLOCKER' },
          { kind: 'parent', ref: 'CU-PARENT' },
        ] satisfies NonNullable<ContextBrief['relations']>,
      })),
    });
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    await actions.fetchSource('CU-9');
    expect(listBlockers(store, t.id).map((r) => r.targetRef)).toEqual(['CU-BLOCKER']);
  });

  it('fetchSource of the second ticket does not error when it confirms the first ticket’s edge', async () => {
    // A fetched first: its blocker B is not imported yet (a dangling ref).
    const a = createTicket(store, { key: 'X-A', title: 'A' });
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({
        ...BRIEF,
        relations: [{ kind: 'blocked-by', ref: 'CU-B' }] satisfies NonNullable<
          ContextBrief['relations']
        >,
      })),
    });
    await buildTicketFormActions(deps)(mkCtx(a.id)).fetchSource('CU-A');

    // B fetched next; its brief reports it blocks A. The same edge must adopt
    // A's dangling row, not collide with the unique index.
    const b = createTicket(store, { key: 'X-B', title: 'B' });
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({
        ...BRIEF,
        relations: [{ kind: 'blocks', ref: 'CU-A' }] satisfies NonNullable<
          ContextBrief['relations']
        >,
      })),
    });
    const ctxB = mkCtx(b.id);
    await buildTicketFormActions(deps)(ctxB).fetchSource('CU-B');

    expect(ctxB.posted.find((m) => m.type === 'error')).toBeUndefined();
    expect(ctxB.posted.find((m) => m.type === 'brief')).toBeTruthy();
    const blockers = listBlockers(store, a.id);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.targetTicketId).toBe(b.id);
  });

  it('fetchSource rebinds to the canonical ref so a cross-form dangling edge resolves', async () => {
    // A is bound to its custom id; B to a legacy internal id.
    const a = createTicket(store, { key: 'XF-A', title: 'A' });
    updateTicketFields(store, a.id, { sourceRef: 'ABC-123' });
    const b = createTicket(store, { key: 'XF-B', title: 'B' });
    updateTicketFields(store, b.id, { sourceRef: '9002' });
    // A's brief named B by its custom id → a dangling row that never matches.
    addRelation(store, {
      ticketId: a.id,
      kind: 'blocked-by',
      targetRef: 'DEF-456',
      source: 'provider',
    });
    expect(listBlockers(store, a.id)[0]!.targetTicketId).toBeNull();

    // B is fetched; its brief carries the canonical ref and the reciprocal edge.
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({
        ...BRIEF,
        sourceRef: 'DEF-456',
        relations: [{ kind: 'blocks', ref: 'ABC-123' }] satisfies NonNullable<
          ContextBrief['relations']
        >,
      })),
    });
    await buildTicketFormActions(deps)(mkCtx(b.id)).fetchSource('9002');

    expect(getTicket(store, b.id).sourceRef).toBe('DEF-456');
    const blockers = listBlockers(store, a.id);
    expect(blockers).toHaveLength(1);
    expect(blockers[0]!.targetTicketId).toBe(b.id);
  });

  /** Persist a brief with the given attachments and return the stored text. */
  async function briefWithAttachments(
    attachments: ContextBrief['attachments'],
  ): Promise<string> {
    const t = createTicket(store, { key: `A-${attachments.length}-${Math.random()}`, title: 't' });
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => ({ ...BRIEF, attachments })),
    });
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    await actions.fetchSource('CU-9');
    return getTicket(store, t.id).brief ?? '';
  }

  it('renders an image attachment as a markdown image', async () => {
    const brief = await briefWithAttachments([
      { name: 'shot.png', url: 'https://files/shot.png', kind: 'image', mimeType: 'image/png', size: 900 },
    ]);
    expect(brief).toContain('## Attachments');
    expect(brief).toContain('![shot.png](https://files/shot.png)');
  });

  it('inlines a text attachment', async () => {
    const brief = await briefWithAttachments([
      { name: 'notes.md', url: 'https://files/notes.md', kind: 'text', content: 'inline body here' },
    ]);
    expect(brief).toContain('inline body here');
    expect(brief).toContain('```');
  });

  it('renders a binary attachment as a labeled link and does not throw', async () => {
    const brief = await briefWithAttachments([
      { name: 'app.zip', url: 'https://files/app.zip', kind: 'binary', mimeType: 'application/zip', size: 4096 },
    ]);
    expect(brief).toContain('[app.zip](https://files/app.zip)');
    expect(brief).toContain('application/zip');
  });

  it('still renders the brief when an attachment could not be downloaded', async () => {
    const brief = await briefWithAttachments([
      { name: 'x.pdf', url: 'https://files/x.pdf', kind: 'unavailable', error: 'download returned 403' },
    ]);
    expect(brief).toContain('Login modal'); // the rest of the brief survives
    expect(brief.toLowerCase()).toContain('unavailable');
  });

  it('leaves a brief with zero attachments byte-identical', async () => {
    const brief = await briefWithAttachments([]);
    expect(brief).toBe('# Login modal\n\nui bug\n\nTags: frontend');
  });

  it('fetchSource in create mode persists a draft, binds it, and scores repos', async () => {
    const ctx = mkCtx(); // create mode: no ticket yet
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.fetchSource('CU-42');

    const tickets = listTickets(store);
    expect(tickets).toHaveLength(1); // exactly one draft created
    const draft = tickets[0]!;
    expect(ctx.ticketId).toBe(draft.id); // panel rebound to the draft
    expect(ctx.mode).toBe('edit');
    expect(draft.key).toBe('CU-42'); // seeded from the ref
    expect(draft.title).toBe('Login modal'); // seeded from brief.title
    expect(getTicket(store, draft.id).brief).toContain('Login modal');
    // 'fe' has signal 'ui', which appears in the brief description → scored + selected.
    expect(draft.selectedRepos).toContain('fe');
    expect(onCreated).toHaveBeenCalled();
    expect(ctx.posted.find((m) => m.type === 'brief')).toBeTruthy();
  });

  it('fetchSource twice on one create panel updates the same draft, no duplicate', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.fetchSource('CU-42');
    await actions.fetchSource('CU-99');

    expect(listTickets(store)).toHaveLength(1); // still one ticket
  });

  it('fetchSource does not bind the panel when create fails', async () => {
    deps.provider = fakeProvider({
      fetchTicket: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.fetchSource('CU-42');
    expect(ctx.ticketId).toBeUndefined(); // half-bound state never happens
    expect(listTickets(store)).toHaveLength(0);
  });

  it('fetchSource posts a fetch-error when the provider rejects', async () => {
    deps.provider = fakeProvider({ fetchTicket: vi.fn(async () => { throw new Error('boom'); }) });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.fetchSource('CU-9');
    // SET-52: the failure goes to the Key-row surface, not the page bucket.
    const err = posted.find((m) => m.type === 'fetch-error') as { message: string } | undefined;
    expect(err?.message).toMatch(/boom/);
    expect(posted.some((m) => m.type === 'error')).toBe(false);
  });

  describe('onSourceRefBound', () => {
    it('re-resolves a dangling ref and writes back the agent edge', async () => {
      const a = createTicket(store, { key: 'REL-A', title: 'A' }).id;
      updateTicketFields(store, a, { sourceRef: 'CU-A' });
      const b = createTicket(store, { key: 'REL-B', title: 'B' }).id;
      // B has no ref yet, so A's edge is a dangling ref.
      const rel = addRelation(store, {
        ticketId: a,
        kind: 'blocked-by',
        targetRef: 'CU-B',
        source: 'agent',
      });
      expect(rel.targetTicketId).toBeNull();

      const addDependency = vi.fn(async () => {});
      deps.provider = fakeProvider({
        fetchTicket: vi.fn(async () => BRIEF),
        addDependency,
      });

      updateTicketFields(store, b, { sourceRef: 'CU-B' });
      await onSourceRefBound(deps, b);

      expect(addDependency).toHaveBeenCalledWith('CU-A', 'CU-B');
      const stored = listBlockers(store, a)[0]!;
      expect(stored.targetTicketId).toBe(b);
      expect(stored.writebackState).toBe('done');
    });

    it('is a no-op when the ticket has no source ref', async () => {
      const b = createTicket(store, { key: 'REL-C', title: 'C' }).id;
      const addDependency = vi.fn(async () => {});
      const fetchTicket = vi.fn(async () => BRIEF);
      deps.provider = fakeProvider({ fetchTicket, addDependency });

      await onSourceRefBound(deps, b);

      expect(addDependency).not.toHaveBeenCalled();
      expect(fetchTicket).not.toHaveBeenCalled();
    });

    it('skips the POST when the fetched brief already carries the edge', async () => {
      const a = createTicket(store, { key: 'REL-D', title: 'D' }).id;
      updateTicketFields(store, a, { sourceRef: 'CU-D' });
      const b = createTicket(store, { key: 'REL-E', title: 'E' }).id;
      updateTicketFields(store, b, { sourceRef: 'CU-E' });
      addRelation(store, {
        ticketId: a,
        kind: 'blocked-by',
        targetTicketId: b,
        source: 'user',
      });

      const addDependency = vi.fn(async () => {});
      deps.provider = fakeProvider({
        fetchTicket: vi.fn(async () => ({
          ...BRIEF,
          relations: [{ kind: 'blocked-by', ref: 'CU-E' }] satisfies NonNullable<
            ContextBrief['relations']
          >,
        })),
        addDependency,
      });

      await onSourceRefBound(deps, a);

      expect(addDependency).not.toHaveBeenCalled();
      expect(listBlockers(store, a)[0]!.writebackState).toBe('done');
    });

    it('records a failure and retries it on the next bind', async () => {
      const a = createTicket(store, { key: 'REL-F', title: 'F' }).id;
      updateTicketFields(store, a, { sourceRef: 'CU-F' });
      const b = createTicket(store, { key: 'REL-G', title: 'G' }).id;
      updateTicketFields(store, b, { sourceRef: 'CU-G' });
      addRelation(store, { ticketId: a, kind: 'blocked-by', targetTicketId: b, source: 'agent' });

      const addDependency = vi
        .fn<() => Promise<void>>()
        .mockRejectedValueOnce(new Error('POST /dependency returned 500'))
        .mockResolvedValueOnce(undefined);
      deps.provider = fakeProvider({ fetchTicket: vi.fn(async () => BRIEF), addDependency });

      await onSourceRefBound(deps, a);
      const failed = listBlockers(store, a)[0]!;
      expect(failed.writebackState).toBe('failed');
      expect(failed.writebackError).toContain('500');

      // A later bind retries the failed row and it succeeds.
      await onSourceRefBound(deps, a);
      expect(listBlockers(store, a)[0]!.writebackState).toBe('done');
      expect(addDependency).toHaveBeenCalledTimes(2);
    });

    it('treats an already-exists error as done', async () => {
      const a = createTicket(store, { key: 'REL-H', title: 'H' }).id;
      updateTicketFields(store, a, { sourceRef: 'CU-H' });
      const b = createTicket(store, { key: 'REL-I', title: 'I' }).id;
      updateTicketFields(store, b, { sourceRef: 'CU-I' });
      addRelation(store, { ticketId: a, kind: 'blocked-by', targetTicketId: b, source: 'agent' });

      deps.provider = fakeProvider({
        fetchTicket: vi.fn(async () => BRIEF),
        addDependency: vi.fn(async () => {
          throw new Error('dependency already exists');
        }),
      });

      await onSourceRefBound(deps, a);
      expect(listBlockers(store, a)[0]!.writebackState).toBe('done');
    });
  });

  it('searchTickets posts the provider results, echoing the request', async () => {
    deps.provider = fakeProvider({
      searchTickets: vi.fn(async (query, opts) => [
        { ref: 't1', title: `${query} one`, status: opts?.status ?? 'to do', priority: 'urgent' },
      ]),
    });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.searchTickets('pay', 'to do');
    const res = posted.find((m) => m.type === 'ticket-search-results') as
      | { query: string; status: string | null; results: { ref: string }[] }
      | undefined;
    expect(res?.query).toBe('pay');
    expect(res?.status).toBe('to do');
    expect(res?.results[0]?.ref).toBe('t1');
    expect(deps.provider.searchTickets).toHaveBeenCalledWith('pay', { status: 'to do' });
  });

  it('searchTickets drops the status option when the filter is null', async () => {
    deps.provider = fakeProvider({ searchTickets: vi.fn(async () => []) });
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.searchTickets('pay', null);
    expect(deps.provider.searchTickets).toHaveBeenCalledWith('pay', undefined);
  });

  it('searchTickets posts a dropdown error when the provider rejects', async () => {
    deps.provider = fakeProvider({
      searchTickets: vi.fn(async () => { throw new Error('rate limited'); }),
    });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.searchTickets('pay', null);
    const err = posted.find((m) => m.type === 'ticket-search-error') as
      | { message: string }
      | undefined;
    expect(err?.message).toMatch(/rate limited/);
  });

  it('searchTickets reports a provider without search support on the dropdown channel', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx); // fakeProvider has no searchTickets

    await actions.searchTickets('pay', null);
    const err = ctx.posted.find((m) => m.type === 'ticket-search-error') as
      | { message: string }
      | undefined;
    expect(err?.message).toMatch(/cannot search/);
  });

  it('searchStatuses posts the provider status names', async () => {
    deps.provider = fakeProvider({ listStatuses: vi.fn(async () => ['to do', 'in progress']) });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.searchStatuses();
    const res = posted.find((m) => m.type === 'ticket-search-statuses') as
      | { statuses: string[] }
      | undefined;
    expect(res?.statuses).toEqual(['to do', 'in progress']);
  });

  it('searchStatuses reports a provider failure on the dropdown channel', async () => {
    deps.provider = fakeProvider({ listStatuses: vi.fn(async () => { throw new Error('no list'); }) });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.searchStatuses();
    const err = posted.find((m) => m.type === 'ticket-search-error') as
      | { message: string }
      | undefined;
    expect(err?.message).toMatch(/no list/);
  });

  it('suggestSignals posts the suggested words for a service', async () => {
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.suggestSignals('fe');
    const s = posted.find((m) => m.type === 'signals-suggested') as
      | { service: string; signals: string[] }
      | undefined;
    expect(s?.service).toBe('fe');
    expect(s?.signals).toEqual(['x', 'y']);
  });

  it('records a re-runnable op park when suggestSignals dies on quota (K11)', async () => {
    const t = createTicket(store, { key: 'T-K11', title: 't' });
    deps.adapter = {
      ...fakeAdapter(),
      runHeadless: async () => {
        throw new UsageLimitError('Claude usage limit reached — out of credits.', {
          tool: 'Claude',
          provider: 'claude',
          model: 'claude-sonnet-5',
        });
      },
    };
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.suggestSignals('fe');

    expect(ctx.posted.some((m) => m.type === 'error')).toBe(true);
    const open = listOpenParks(store, t.id);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'op', stage: 'scope', provider: 'claude' });
  });

  /** A quota-throwing adapter, so the next AI op parks. */
  function quotaAdapter(): AgentAdapter {
    return {
      ...fakeAdapter(),
      runHeadless: async () => {
        throw new UsageLimitError('Claude usage limit reached — out of credits.', {
          tool: 'Claude',
          provider: 'claude',
          model: 'claude-sonnet-5',
        });
      },
    };
  }

  /** Park the SUGGEST op (lane `suggest`, target the service), returning its id. */
  async function parkSuggestOnQuota(ticketId: number): Promise<number> {
    deps.adapter = quotaAdapter();
    const ctx = mkCtx(ticketId);
    const actions = buildTicketFormActions(deps)(ctx);
    await actions.suggestSignals('fe');
    const err = ctx.posted.find((m) => m.type === 'error') as
      | { usageLimitParkId?: number }
      | undefined;
    if (err?.usageLimitParkId === undefined) throw new Error('no op park id on the error');
    return err.usageLimitParkId;
  }

  /** Park the ANALYSIS op (lane `analysis`), returning its id. */
  async function parkAnalysisOnQuota(ticketId: number): Promise<number> {
    updateTicketFields(store, ticketId, { description: 'do the thing' });
    deps.adapter = quotaAdapter();
    const ctx = mkCtx(ticketId);
    const actions = buildTicketFormActions(deps)(ctx);
    await actions.analyze('');
    const err = ctx.posted.find((m) => m.type === 'error') as
      | { usageLimitParkId?: number }
      | undefined;
    if (err?.usageLimitParkId === undefined) throw new Error('no op park id on the error');
    return err.usageLimitParkId;
  }

  it('a quota error rides its op park id and Dismiss resolves the row (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-DISMISS', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.usageLimitParkDismiss(parkId);

    expect(listOpenParks(store, t.id)).toHaveLength(0);
    expect(ctx.posted.at(-1)).toEqual({ type: 'usage-limit-park-resolved' });
  });

  it('Dismiss on an already-handled op park reports it and touches nothing (D159)', () => {
    const t = createTicket(store, { key: 'T-K11-HANDLED', title: 't' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.usageLimitParkDismiss(999);

    expect(ctx.posted.at(-1)).toMatchObject({
      type: 'error',
      message: 'This usage limit was already handled.',
    });
  });

  it('never claims or re-runs a stage-block park from the ticket form (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-STAGE-PARK', title: 't' });
    const parkId = insertOpenPark(store, {
      ticketId: t.id,
      kind: 'stage-block',
      stage: 'review',
      lane: 'review',
      target: 'fe',
      provider: 'claude',
      model: 'claude-sonnet-5',
      detail: 'out of credits',
      keptOutcome: null,
    });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.usageLimitParkDismiss(parkId);
    await actions.usageLimitParkRetry(parkId);
    deps.pickUsageLimitAgentModel = vi.fn();
    await actions.usageLimitParkPick(parkId);

    // The stage-block park stays open for the dashboard's stage action; the
    // form must not clear it nor run the analysis in the parked lane's place.
    expect(listOpenParks(store, t.id)).toHaveLength(1);
    expect(deps.pickUsageLimitAgentModel).not.toHaveBeenCalled();
    expect(ctx.posted.some((m) => m.type === 'analysis')).toBe(false);
  });

  /** The one-shot override capture used by the re-run tests. */
  function captureOverrides(): ({ provider: string; model: string | null } | undefined)[] {
    const seen: ({ provider: string; model: string | null } | undefined)[] = [];
    deps.resolveAnalysisProcess = vi.fn((_id, override) => {
      seen.push(override);
      return {
        assignment: { provider: override?.provider ?? 'claude', model: override?.model ?? null },
        adapter: deps.adapter,
      };
    });
    return seen;
  }

  it('Retry re-runs ONLY the parked SUGGEST op with the parked pair (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-RETRY', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.adapter = fakeAdapter(); // the re-run itself must not re-park

    const seen = captureOverrides();
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkRetry(parkId);

    expect(seen.at(-1)).toEqual({ provider: 'claude', model: 'claude-sonnet-5' });
    // It repeated the SUGGEST, never the analysis.
    expect(ctx.posted.some((m) => m.type === 'signals-suggested')).toBe(true);
    expect(ctx.posted.some((m) => m.type === 'analysis')).toBe(false);
    expect(listOpenParks(store, t.id)).toHaveLength(0);
  });

  it('Retry reports a re-run that throws after the claim instead of rejecting silently (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-RETRY-THROWS', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.adapter = fakeAdapter();
    deps.resolveAnalysisProcess = vi.fn(() => {
      throw new Error('resolver exploded');
    });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await expect(actions.usageLimitParkRetry(parkId)).resolves.toBeUndefined();

    // The park is spent (the claim won), so the user must at least be told why
    // nothing ran — not left with a dead banner and an unhandled rejection.
    expect(ctx.posted).toContainEqual({ type: 'error', message: 'resolver exploded' });
    expect(listOpenParks(store, t.id)).toHaveLength(0);
  });

  it('Pick reports a re-run that throws after the claim instead of rejecting silently (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-PICK-THROWS', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.adapter = fakeAdapter();
    deps.resolveAnalysisProcess = vi.fn(() => {
      throw new Error('resolver exploded');
    });
    deps.pickUsageLimitAgentModel = vi.fn(
      async (): Promise<{ provider: AgentProvider; model: string | null }> => ({
        provider: 'codex',
        model: 'gpt-4o',
      }),
    );
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await expect(actions.usageLimitParkPick(parkId)).resolves.toBeUndefined();

    expect(ctx.posted).toContainEqual({ type: 'error', message: 'resolver exploded' });
  });

  // T1313 / @arch:AC-65 (f): the form's Pick offers the carry step; the
  // carry shows as an active carry, and "Stop using pick" ends it once.
  it('Pick with "Use for this ticket" writes a carry that Stop using pick ends (T1313)', async () => {
    const t = createTicket(store, { key: 'T-CARRY-FORM', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.adapter = fakeAdapter();
    deps.pickUsageLimitAgentModel = vi.fn(
      async (): Promise<{ provider: AgentProvider; model: string | null }> => ({ provider: 'codex', model: 'gpt-4o' }),
    );
    let shown: string[] = [];
    deps.pickUsageLimitCarry = vi.fn(async (items: CarryChoice[]) => {
      shown = items.map((i) => i.label);
      return items[1];
    });
    deps.quotaResetFor = () => new Date(Date.now() + 3_600_000).toISOString();
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkPick(parkId);

    expect(shown[0]).toBe('Only this run');
    expect(shown[1]).toMatch(/^Use for this ticket until the limit resets \(/);
    const views = activeCarryViews(store, t.id, new Date());
    expect(views).toEqual([{ parkId, label: expect.stringMatching(/^Stop using pick: codex\/gpt-4o until .* \(parked on claude\)$/) }]);

    const pushesBefore = ctx.statePushes;
    actions.usageLimitCarryStop(parkId);
    expect(activeCarryViews(store, t.id, new Date())).toEqual([]);
    expect(ctx.statePushes).toBe(pushesBefore + 1);

    actions.usageLimitCarryStop(parkId);
    expect(ctx.posted.at(-1)).toEqual({ type: 'error', message: 'This pick is no longer in use.' });
  });

  it('a cancel at the carry step claims nothing (T1313)', async () => {
    const t = createTicket(store, { key: 'T-CARRY-CANCEL', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.pickUsageLimitAgentModel = vi.fn(
      async (): Promise<{ provider: AgentProvider; model: string | null }> => ({ provider: 'codex', model: 'gpt-4o' }),
    );
    deps.pickUsageLimitCarry = vi.fn(async () => undefined);
    const ctx = mkCtx(t.id);
    await buildTicketFormActions(deps)(ctx).usageLimitParkPick(parkId);
    expect(listOpenParks(store, t.id).map((p) => p.id)).toEqual([parkId]);
    expect(ctx.posted.at(-1)).toEqual({ type: 'usage-limit-park-cancelled' });
  });

  it('Retry re-runs ONLY the parked ANALYSIS op with the parked pair (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-RETRY-ANALYSIS', title: 't' });
    const parkId = await parkAnalysisOnQuota(t.id);
    deps.adapter = fakeAdapter();

    const seen = captureOverrides();
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkRetry(parkId);

    expect(seen.at(-1)).toEqual({ provider: 'claude', model: 'claude-sonnet-5' });
    expect(ctx.posted.some((m) => m.type === 'analysis')).toBe(true);
    expect(listOpenParks(store, t.id)).toHaveLength(0);
  });

  it('Retry re-runs a CREATE-mode analysis with the prompt it analyzed (D159)', async () => {
    // A create page holds the typed prompt in the webview; the draft that
    // `ensureTicket` binds on the first analysis carries no brief/description.
    // Passing '' on the re-run would return before the AI call — consuming the
    // park without doing anything.
    deps.adapter = quotaAdapter();
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('do the thing');
    const err = ctx.posted.find((m) => m.type === 'error') as
      | { usageLimitParkId?: number }
      | undefined;
    if (err?.usageLimitParkId === undefined) throw new Error('no op park id on the error');
    const boundTicketId = ctx.boundTicketId;
    expect(boundTicketId).toBeDefined();

    deps.adapter = fakeAdapter(); // the re-run itself must not re-park
    captureOverrides();
    await actions.usageLimitParkRetry(err.usageLimitParkId);

    expect(ctx.posted.some((m) => m.type === 'analysis')).toBe(true);
    expect(listOpenParks(store, boundTicketId!)).toHaveLength(0);
  });

  it('Pick forwards the picked model to the parked suggest call (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-PICK-MODEL', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    const adapter = fakeAdapter();
    deps.adapter = adapter; // the re-run itself must not re-park
    deps.resolveAnalysisProcess = vi.fn((_id, override) => ({
      assignment: {
        provider: override?.provider ?? 'claude',
        model: override?.model ?? null,
        effort: 'high',
      },
      adapter: deps.adapter,
    }));
    deps.pickUsageLimitAgentModel = vi.fn(
      async (): Promise<{ provider: AgentProvider; model: string | null }> => ({
        provider: 'codex',
        model: 'gpt-4o',
      }),
    );
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkPick(parkId);

    // The adapter is bound to the CORE only; the model (and effort) must ride
    // the call, or the pick silently runs the core's default.
    expect(adapter.runHeadless).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gpt-4o', effort: 'high' }),
    );
  });

  it('Pick asks for an agent/model and re-runs the parked op with the one-shot pick (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-PICK', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.adapter = fakeAdapter(); // the re-run itself must not re-park

    const seen = captureOverrides();
    deps.pickUsageLimitAgentModel = vi.fn(
      async (): Promise<{ provider: AgentProvider; model: string | null }> => ({
        provider: 'codex',
        model: 'gpt-4o',
      }),
    );
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkPick(parkId);

    expect(deps.pickUsageLimitAgentModel).toHaveBeenCalledWith('claude', 'claude-sonnet-5');
    expect(seen.at(-1)).toEqual({ provider: 'codex', model: 'gpt-4o' });
    expect(listOpenParks(store, t.id)).toHaveLength(0);
  });

  it('a cancelled Pick claims nothing and re-arms the page buttons (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-PICK-CANCEL', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id);
    deps.adapter = fakeAdapter();

    // Escape on the QuickPick: no provider/model comes back.
    deps.pickUsageLimitAgentModel = vi.fn(async () => undefined);
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkPick(parkId);

    // The park is still open for a later attempt, and the page is told to
    // re-arm the buttons it disabled on click — otherwise a cancel would leave
    // them inert forever.
    expect(listOpenParks(store, t.id)).toHaveLength(1);
    expect(ctx.posted.at(-1)).toEqual({ type: 'usage-limit-park-cancelled' });
  });

  it('a suggest re-run whose repo is gone does not leak its one-shot override (D159)', async () => {
    const t = createTicket(store, { key: 'T-K11-LEAK', title: 't' });
    const parkId = await parkSuggestOnQuota(t.id); // target 'fe'
    deps.adapter = fakeAdapter();

    // The parked op's repo has since been removed from the manifest, so the
    // suggest re-run hits the "Unknown repository" early return.
    const repositories = { ...MANIFEST.repositories };
    delete (repositories as Record<string, unknown>).fe;
    deps.manifest = { ...MANIFEST, repositories };

    const seen = captureOverrides();
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.usageLimitParkRetry(parkId);
    expect(ctx.posted.some((m) => m.type === 'error')).toBe(true);

    // The override was consumed by the re-run and must NOT stay armed: the
    // user's next analyze runs on the configured identity, not the stale pick.
    updateTicketFields(store, t.id, { description: 'do the thing' });
    await actions.analyze('');
    expect(seen.at(-1)).toBeUndefined();
  });

  it('saveSignals writes to the manifest and re-pushes state', async () => {
    let pushes = 0;
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => (pushes += 1), mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.saveSignals('be', ['api', 'endpoint']);
    expect(deps.writeSignals).toHaveBeenCalledWith('/tmp/karst.yml', 'be', ['api', 'endpoint']);
    expect(pushes).toBeGreaterThan(0);
  });

  it('saveSignals reloads the manifest BEFORE re-pushing state (so the gate clears)', async () => {
    const order: string[] = [];
    reloadManifest.mockImplementation(() => order.push('reload'));
    const ctx: TicketFormActionsCtx = {
      post: () => {},
      pushState: () => order.push('push'),
      mode: 'create',
      bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.saveSignals('be', ['api']);
    expect(reloadManifest).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['reload', 'push']);
  });

  it('saveSignals does not reload or push when the write throws', async () => {
    writeSignals.mockImplementation(() => { throw new Error('bad yml'); });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.saveSignals('be', ['api']);
    expect(reloadManifest).not.toHaveBeenCalled();
    expect((posted.find((m) => m.type === 'error') as { message: string }).message).toMatch(/bad yml/);
  });

  it('submit in create mode creates a ticket with the entered fields', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: 'NEW-1', title: 'a title', description: 'a desc', repos: ['fe'], approach: 'rpi', agent: null, model: null, ticketType: null,
      createInProvider: false });
    const tickets = listTickets(store);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.key).toBe('NEW-1');
    expect(tickets[0]!.description).toBe('a desc');
    expect(onCreated).toHaveBeenCalled();
    // Finish hands the just-created ticket off to the workflow.
    expect(startTicket).toHaveBeenCalledWith(tickets[0]!.id, { pullBase: true });
  });

  it('submit in create mode writes the host opt-out before launch; absent leaves it untouched', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    let seen: string | null | undefined;
    startTicket.mockImplementation(async (id: number) => { seen = getTicket(store, id).agentBackend; return { ok: true }; });
    await buildTicketFormActions(deps)(ctx).submit({ key: 'BK-1', title: 'a', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null, createInProvider: false, agentBackend: 'host' });
    expect(seen).toBe('host');
    await buildTicketFormActions(deps)(ctx).submit({ key: 'BK-2', title: 'b', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null, createInProvider: false });
    expect(seen).toBeNull();
  });

  it('submit generates a unique key when the key field is left blank (manual creation)', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: '', title: 'no key please', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    const tickets = listTickets(store);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.key).toBeTruthy(); // never persists an empty string
  });

  it('a blank key is derived from the title, not a random MANUAL- id', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: '', title: 'Fix login redirect', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    expect(listTickets(store)[0]!.key).toBe('FIX-LOGIN-REDIRECT');
  });

  it('two blank-key submissions of the SAME title still get distinct keys', async () => {
    const mk = () => buildTicketFormActions(deps)({
      post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    });
    const fields = { key: '', title: 'Fix login redirect', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false };

    await mk().submit({ ...fields });
    await mk().submit({ ...fields });
    const keys = listTickets(store).map((t) => t.key).sort();
    expect(keys).toEqual(['FIX-LOGIN-REDIRECT', 'FIX-LOGIN-REDIRECT-2']);
  });

  it('auto-derived (non-blank preview) submissions of the SAME title still get distinct keys', async () => {
    const mk = () => buildTicketFormActions(deps)({
      post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    });
    // Simulates the webview: the Key field holds the derived preview (non-empty),
    // and keyAutoDerived tells the host it is NOT user-owned.
    const fields = { key: 'FIX-LOGIN-REDIRECT', title: 'Fix login redirect', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null, createInProvider: false, keyAutoDerived: true };

    await mk().submit({ ...fields });
    await mk().submit({ ...fields });
    const keys = listTickets(store).map((t) => t.key).sort();
    expect(keys).toEqual(['FIX-LOGIN-REDIRECT', 'FIX-LOGIN-REDIRECT-2']);
  });

  it('a user-typed key that another ticket already has is rejected, and nothing is written or started', async () => {
    const existing = createTicket(store, { key: 'MY-KEY', title: 'done one' });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const base = { title: 'Fix login redirect', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null, createInProvider: false };

    await buildTicketFormActions(deps)(ctx).submit({ ...base, key: 'MY-KEY', keyAutoDerived: false });

    expect(listTickets(store)).toHaveLength(1);
    expect(getTicket(store, existing.id).selectedRepos).toEqual([]);
    expect(startTicket).not.toHaveBeenCalled();
    expect((posted.find((m) => m.type === 'error') as { message: string }).message).toMatch(/MY-KEY.*already used by/);
  });

  it('a taken key equal to the title-derived key gets the collision suffix, never the existing row', async () => {
    const existing = createTicket(store, { key: 'FIX-LOGIN-REDIRECT', title: 'done one' });
    const bound: number[] = [];
    const ctx: TicketFormActionsCtx = {
      post: () => {}, pushState: () => {}, mode: 'create', bindTicket: (id) => bound.push(id), commitPrefill: () => {}, close: () => {},
    };

    await buildTicketFormActions(deps)(ctx).submit({ key: 'FIX-LOGIN-REDIRECT', title: 'Fix login redirect', description: '', repos: ['fe'], approach: 'rpi', agent: null, model: null, ticketType: null, createInProvider: false, keyAutoDerived: false });

    expect(bound).toHaveLength(1);
    expect(bound[0]).not.toBe(existing.id);
    expect(getTicket(store, bound[0]!).key).toBe('FIX-LOGIN-REDIRECT-2');
    expect(getTicket(store, existing.id).selectedRepos).toEqual([]);
    expect(startTicket).toHaveBeenCalledWith(bound[0], { pullBase: true });
    expect(startTicket).not.toHaveBeenCalledWith(existing.id, expect.anything());
  });

  it('submit does not start the ticket when the prefill link fails, and posts the error', async () => {
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {},
      commitPrefill: () => { throw new Error('adding this blocked-by relation would create a cycle'); }, close: () => {},
    };

    await buildTicketFormActions(deps)(ctx).submit({ key: '', title: 'linked draft', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null, createInProvider: false });

    expect(startTicket).not.toHaveBeenCalled();
    expect((posted.find((m) => m.type === 'error') as { message: string }).message).toMatch(/cycle/);
  });

  it('two blank-key submissions generate distinct keys — no collision', async () => {
    const actionsA = buildTicketFormActions(deps)({
      post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    });
    const actionsB = buildTicketFormActions(deps)({
      post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    });

    await actionsA.submit({ key: '', title: 'first', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    await actionsB.submit({ key: '', title: 'second', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    const [a, b] = listTickets(store);
    expect(a!.key).not.toBe(b!.key);
  });

  it('submit persists the create-mode repo + approach selection before starting', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: 'NEW-R', title: 't', description: '', repos: ['fe', 'be'], approach: 'rpi', agent: null, model: null, ticketType: null,
      createInProvider: false });
    const t = getTicket(store, listTickets(store)[0]!.id);
    expect(t.selectedRepos).toEqual(['fe', 'be']);
    expect(t.approach).toBe('rpi');
  });

  it('submit persists the per-ticket model when chosen, and leaves it null on inherit', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: 'NEW-M', title: 't', description: '', repos: [], approach: null, agent: null, model: 'claude-opus-4-8', ticketType: null,
      createInProvider: false });
    expect(getTicket(store, listTickets(store)[0]!.id).model).toBe('claude-opus-4-8');
  });

  it('submit persists the chosen agentProvider on a newly created ticket', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'NEW-P', title: 't', description: '', repos: [], approach: null, agent: null,
      model: null, agentProvider: 'antigravity', ticketType: null,
      createInProvider: false,
    });
    expect(getTicket(store, listTickets(store)[0]!.id).agentProvider).toBe('antigravity');
  });

  it('submit with a null model leaves the ticket inheriting the default', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: 'NEW-I', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    expect(getTicket(store, listTickets(store)[0]!.id).model).toBeNull();
  });

  it('submit persists the agent selection when present', async () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'NEW-A', title: 't', description: '', repos: [], approach: null, agent: 'reviewer', model: null, ticketType: null,
      createInProvider: false,
    });
    const t = getTicket(store, listTickets(store)[0]!.id);
    expect(t.agent).toBe('reviewer');
  });

  it('submit binds the create panel to the new draft before starting it', async () => {
    let bound: number | undefined;
    let committed = 0;
    const ctx: TicketFormActionsCtx = {
      post: () => {}, pushState: () => {}, mode: 'create',
      bindTicket: (id) => { bound = id; },
      commitPrefill: () => { committed += 1; },
      close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: 'NEW-2', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    const id = listTickets(store)[0]!.id;
    expect(bound).toBe(id);
    // The user's Save/Submit is what commits a prefilled page (never a bind).
    expect(committed).toBe(1);
    expect(startTicket).toHaveBeenCalledWith(id, { pullBase: true });
  });

  describe('submit of a sub-task at scope (autostart queue)', () => {
    function subtaskCtx() {
      const parent = createTicket(store, { key: 'PAR', title: 'parent' });
      const child = createTicket(store, { key: 'PAR-s1', title: 'child', subtaskParentId: parent.id });
      const ctx = mkCtx(child.id);
      return { child, ctx };
    }
    const fields = { key: 'PAR-s1', title: 'child', description: '', repos: ['fe'], approach: null, agent: null, model: null,
      ticketType: null, createInProvider: false };

    it('queues the sub-task and triggers the sweep instead of starting it', async () => {
      const requestSubtaskAutostart = vi.fn<() => void>();
      deps.requestSubtaskAutostart = requestSubtaskAutostart;
      const { child, ctx } = subtaskCtx();
      await buildTicketFormActions(deps)(ctx).submit(fields);
      expect(startTicket).not.toHaveBeenCalled();
      expect(getTicket(store, child.id).autostartPending).toBe(true);
      expect(requestSubtaskAutostart).toHaveBeenCalledTimes(1);
      expect(openDashboard).toHaveBeenCalledWith(child.id);
      expect(ctx.closes).toBe(1);
    });

    it('queues a blocked sub-task silently; autostart will start it later', async () => {
      const requestSubtaskAutostart = vi.fn<() => void>();
      deps.requestSubtaskAutostart = requestSubtaskAutostart;
      const { child, ctx } = subtaskCtx();
      const blocker = createTicket(store, { key: 'BLOCK-7', title: 'blocker' });
      setStageCurrent(store, blocker.id, 'impl');
      addRelation(store, { ticketId: child.id, kind: 'blocked-by', targetTicketId: blocker.id, source: 'user' });

      await buildTicketFormActions(deps)(ctx).submit(fields);

      expect(startTicket).not.toHaveBeenCalled();
      expect(getTicket(store, child.id).autostartPending).toBe(true);
      expect(requestSubtaskAutostart).toHaveBeenCalledTimes(1);
      expect(openDashboard).toHaveBeenCalledWith(child.id);
      expect(ctx.closes).toBe(1);
    });

    it('queues a blocked sub-task with unresolved ref for autostart', async () => {
      const requestSubtaskAutostart = vi.fn<() => void>();
      deps.requestSubtaskAutostart = requestSubtaskAutostart;
      const { child, ctx } = subtaskCtx();
      addRelation(store, { ticketId: child.id, kind: 'blocked-by', targetRef: 'CU-GHOST', source: 'user' });

      await buildTicketFormActions(deps)(ctx).submit(fields);

      expect(startTicket).not.toHaveBeenCalled();
      expect(getTicket(store, child.id).autostartPending).toBe(true);
      expect(requestSubtaskAutostart).toHaveBeenCalledTimes(1);
      expect(ctx.closes).toBe(1);
    });

    it('a sub-task with no repositories is refused on the form and not queued', async () => {
      const requestSubtaskAutostart = vi.fn<() => void>();
      deps.requestSubtaskAutostart = requestSubtaskAutostart;
      const { child, ctx } = subtaskCtx();
      await buildTicketFormActions(deps)(ctx).submit({ ...fields, repos: [] });
      expect(getTicket(store, child.id).autostartPending).toBe(false);
      expect(requestSubtaskAutostart).not.toHaveBeenCalled();
      expect(ctx.posted).toContainEqual({ type: 'error', message: 'Select at least one repository to start this ticket.' });
      expect(ctx.closes).toBe(0);
      expect(startTicket).not.toHaveBeenCalled();
    });

    it('a failing queue trigger reports on the form and keeps it open', async () => {
      deps.requestSubtaskAutostart = () => {
        throw new Error('sweep exploded');
      };
      const { ctx } = subtaskCtx();
      await buildTicketFormActions(deps)(ctx).submit(fields);
      expect(ctx.posted).toContainEqual({ type: 'error', message: expect.stringContaining('sweep exploded') });
      expect(ctx.closes).toBe(0);
    });

    it('never touches a sub-task already starting (pending 2)', async () => {
      const { child, ctx } = subtaskCtx();
      store.db.prepare('UPDATE tickets SET autostart_pending = 2 WHERE id = ?').run(child.id);
      await buildTicketFormActions(deps)(ctx).submit(fields);
      expect(getTicket(store, child.id).autostartStarting).toBe(true);
      expect(startTicket).not.toHaveBeenCalled();
    });

    it('a sub-task already past scope is started directly (edit surface)', async () => {
      const { child, ctx } = subtaskCtx();
      setStageCurrent(store, child.id, 'impl');
      await buildTicketFormActions(deps)(ctx).submit(fields);
      expect(startTicket).toHaveBeenCalledWith(child.id, { pullBase: true });
      expect(getTicket(store, child.id).autostartPending).toBe(false);
    });

    it('save (draft) never queues a sub-task', async () => {
      const { child, ctx } = subtaskCtx();
      await buildTicketFormActions(deps)(ctx).save(fields);
      expect(getTicket(store, child.id).autostartPending).toBe(false);
      expect(startTicket).not.toHaveBeenCalled();
    });
  });

  it('submit in edit mode updates key/title of the existing ticket', async () => {
    const t = createTicket(store, { key: 'OLD', title: 'old' });
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({ key: 'NEW', title: 'new', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    const reloaded = getTicket(store, t.id);
    expect(reloaded.key).toBe('NEW');
    expect(reloaded.title).toBe('new');
    expect(listTickets(store)).toHaveLength(1); // no duplicate created
    expect(startTicket).toHaveBeenCalledWith(t.id, { pullBase: true });
  });

  it('submit hands off to the dashboard and closes the panel once the ticket starts', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'NEW-D', title: 't', description: '', repos: ['fe'], approach: 'rpi', agent: null, model: null, ticketType: null,
      createInProvider: false,
    });

    const id = listTickets(store)[0]!.id;
    expect(openDashboard).toHaveBeenCalledWith(id);
    expect(ctx.closes).toBe(1);
    // Busy brackets the start so the button can't be double-fired mid-launch,
    // and clears before the panel goes away.
    // The store write is announced first, then busy brackets the start.
    expect(ctx.posted[0]).toEqual({ type: 'draft-saved' });
    expect(ctx.posted[1]).toEqual({ type: 'busy', what: 'submit', on: true });
    expect(ctx.posted.at(-1)).toEqual({ type: 'busy', what: 'submit', on: false });
  });

  // The pull switch is a LAUNCH choice, not a stored field: submit forwards
  // whatever the page said, and its absence means "pull" (the default).
  it('submit forwards an explicit pull opt-out to startTicket', async () => {
    const actions = buildTicketFormActions(deps)(mkCtx());

    await actions.submit({
      key: 'NEW-P', title: 't', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false, pullBase: false,
    });

    const id = listTickets(store)[0]!.id;
    expect(startTicket).toHaveBeenCalledWith(id, { pullBase: false });
    // Nothing about the switch is persisted on the ticket.
    expect(getTicket(store, id)).not.toHaveProperty('pullBase');
  });

  it('submit opens the dashboard only after startTicket resolves', async () => {
    const order: string[] = [];
    let release: (() => void) | undefined;
    startTicket.mockImplementation(async () => {
      order.push('start');
      await new Promise<void>((r) => (release = r));
      return { ok: true };
    });
    openDashboard.mockImplementation(() => order.push('dashboard'));
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    const done = actions.submit({
      key: 'NEW-O', title: 't', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false,
    });
    // Persisting is async now (it attaches staged files first), so wait for the launch to begin.
    await vi.waitFor(() => expect(order).toEqual(['start'])); // still launching — panel stays put
    expect(ctx.closes).toBe(0);
    release!();
    await done;
    expect(order).toEqual(['start', 'dashboard']);
  });

  it('submit keeps the panel open and posts the reason when the ticket cannot start', async () => {
    startTicket.mockResolvedValue({ ok: false, message: 'Select at least one repository.' });
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'NEW-F', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false,
    });

    expect(ctx.posted.find((m) => m.type === 'error')).toEqual({
      type: 'error',
      message: 'Select at least one repository.',
    });
    expect(openDashboard).not.toHaveBeenCalled();
    expect(ctx.closes).toBe(0);
    expect(ctx.posted.at(-1)).toEqual({ type: 'busy', what: 'submit', on: false });
    // The ticket itself was still created — the user can retry from the panel.
    expect(listTickets(store)).toHaveLength(1);
  });

  it('submit posts the error and keeps the panel open when startTicket throws', async () => {
    startTicket.mockRejectedValue(new Error('worktree exists'));
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'NEW-T', title: 't', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false,
    });

    expect((ctx.posted.find((m) => m.type === 'error') as { message: string }).message).toMatch(
      /worktree exists/,
    );
    expect(ctx.closes).toBe(0);
    expect(ctx.posted.at(-1)).toEqual({ type: 'busy', what: 'submit', on: false });
  });

  it('submit in edit mode also hands off to the dashboard and closes the panel', async () => {
    const t = createTicket(store, { key: 'OLD-D', title: 'old' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'OLD-D', title: 'new', description: '', repos: ['fe'], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false,
    });

    expect(openDashboard).toHaveBeenCalledWith(t.id);
    expect(ctx.closes).toBe(1);
  });

  it('save in create mode persists a ticket WITHOUT starting it', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({
      key: 'DRAFT-1', title: 'a draft', description: 'no run yet', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false,
    });

    const tickets = listTickets(store);
    expect(tickets).toHaveLength(1);
    const t = tickets[0]!;
    expect(t.key).toBe('DRAFT-1');
    expect(t.title).toBe('a draft');
    expect(t.description).toBe('no run yet');
    // run-less: never advanced past the seed stage, no session, no worktrees
    expect(t.stageCurrent).toBe('scope');
    expect(t.agentState).toBe('none');
    expect(t.sessionId).toBeNull();
    expect(startTicket).not.toHaveBeenCalled();
    expect(openDashboard).not.toHaveBeenCalled();
    expect(ctx.closes).toBe(0); // panel stays open
    expect(onCreated).toHaveBeenCalled();
  });

  describe('staged draft attachments', () => {
    const fields: TicketDraftFields = {
      key: 'ST-1', title: 'staged', description: 'd', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false,
    };
    const stagedCtx = (draftId: number, files: { name: string; storedName: string }[]) => {
      const base = mkCtx();
      let list = files.map((f) => ({ ...f, kind: 'file', byteSize: 1 }));
      const order: string[] = [];
      const ctx = Object.assign(base, {
        get stagedAttachments() { return list; },
        stagedDraftId: draftId,
        unstage: (n: string) => { list = list.filter((x) => x.storedName !== n); },
        commitPrefill: () => { order.push('commit'); },
      });
      return { ctx, order, left: () => list };
    };
    const writeBlob = (draftId: number, storedName: string, text: string) => {
      const dir = join(deps.storageDir, 'attachments', `draft-${draftId}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, storedName), text);
    };

    it('save attaches the staged files under their original names before the draft link commits', async () => {
      writeBlob(5, '0123456789abcdef.txt', 'hello');
      const { ctx, order, left } = stagedCtx(5, [{ name: 'notes.txt', storedName: '0123456789abcdef.txt' }]);
      await buildTicketFormActions(deps)(ctx).save(fields);
      const rows = listAttachments(deps.store, ctx.boundTicketId!);
      expect(rows.map((r) => r.originalName)).toEqual(['notes.txt']);
      expect(left()).toEqual([]);
      expect(order).toEqual(['commit']);
    });

    it('two attaches at the same time attach each staged file once and post no error', async () => {
      writeBlob(11, '0123456789abcdef.txt', 'hello');
      const { ctx, left } = stagedCtx(11, [{ name: 'notes.txt', storedName: '0123456789abcdef.txt' }]);
      // Each ingest reads the staged list once: the second one runs after the first and finds it empty.
      const reads: number[] = [];
      Object.defineProperty(ctx, 'stagedAttachments', { get: () => { const l = left(); reads.push(l.length); return l; } });
      const actions = buildTicketFormActions(deps)(ctx);
      const png = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n]).toString('base64');
      await Promise.all([actions.attachBytes('one.png', png(1), fields), actions.attachBytes('two.png', png(2), fields)]);
      expect(ctx.posted.filter((m) => m.type === 'error')).toEqual([]);
      const names = listAttachments(deps.store, ctx.boundTicketId!).map((r) => r.originalName).sort();
      expect(names).toEqual(['notes.txt', 'one.png', 'two.png']);
      expect(left()).toEqual([]);
      expect(reads).toEqual([1, 0]);
    });

    it('save throws before commitPrefill when a staged file cannot be read', async () => {
      const { ctx, order } = stagedCtx(6, [{ name: 'gone.txt', storedName: 'ffffffffffffffff.txt' }]);
      await buildTicketFormActions(deps)(ctx).save(fields);
      expect(order).toEqual([]);
      expect(ctx.posted.some((m) => m.type === 'error')).toBe(true);
    });

    it('save attaches none of the staged files when one host copy is unreadable', async () => {
      writeBlob(8, '0123456789abcdef.txt', 'hello');
      const { ctx, left } = stagedCtx(8, [
        { name: 'a.txt', storedName: '0123456789abcdef.txt' },
        { name: 'b.txt', storedName: 'ffffffffffffffff.txt' },
      ]);
      await buildTicketFormActions(deps)(ctx).save(fields);
      expect(listAttachments(deps.store, ctx.boundTicketId!)).toEqual([]);
      expect(left().map((f) => f.name)).toEqual(['a.txt', 'b.txt']);
    });

    it('save removes the first attached file again when the second cannot be attached', async () => {
      writeBlob(10, '0123456789abcdef.txt', 'hello');
      writeBlob(10, 'aaaaaaaaaaaaaaaa.exe', 'MZ');
      const { ctx, order, left } = stagedCtx(10, [
        { name: 'a.txt', storedName: '0123456789abcdef.txt' },
        { name: 'noext', storedName: 'aaaaaaaaaaaaaaaa.exe' },
      ]);
      await buildTicketFormActions(deps)(ctx).save(fields);
      expect(listAttachments(deps.store, ctx.boundTicketId!)).toEqual([]);
      expect(left().map((f) => f.name)).toEqual(['a.txt', 'noext']);
      expect(order).toEqual([]);
      expect(ctx.posted.some((m) => m.type === 'error')).toBe(true);
    });

    it('unstageAttachment also works once the form is bound to a ticket', () => {
      const { ctx, left } = stagedCtx(9, [{ name: 'a.txt', storedName: '0123456789abcdef.txt' }]);
      ctx.bindTicket(12);
      buildTicketFormActions(deps)(ctx).unstageAttachment('0123456789abcdef.txt');
      expect(left()).toEqual([]);
    });

    it('pushes the state once the staged files are attached, also when the picked file then fails', async () => {
      writeBlob(11, '0123456789abcdef.txt', 'hello');
      const { ctx, left } = stagedCtx(11, [{ name: 'a.txt', storedName: '0123456789abcdef.txt' }]);
      deps.pickAttachment = async () => [join(deps.storageDir, 'no-such-file.png')];
      await buildTicketFormActions(deps)(ctx).attachPick();
      expect(left()).toEqual([]);
      expect(ctx.pushes).toBe(1);
      expect(ctx.posted.some((m) => (m as { type: string }).type === 'error')).toBe(true);
    });

    it('unstageAttachment drops one staged file and pushes the state', () => {
      const { ctx, left } = stagedCtx(7, [{ name: 'a.txt', storedName: '0123456789abcdef.txt' }]);
      buildTicketFormActions(deps)(ctx).unstageAttachment('0123456789abcdef.txt');
      expect(left()).toEqual([]);
      expect(ctx.pushes).toBe(1);
    });
  });

  it('save generates a unique key when the key field is left blank (manual creation)', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({ key: '', title: 'a draft', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });

    const tickets = listTickets(store);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]!.key).toBeTruthy();
  });

  it('save persists repos/approach/agent/model exactly like submit does', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({
      key: 'DRAFT-2', title: 't', description: '', repos: ['fe', 'be'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', ticketType: null,
      createInProvider: false,
    });

    const t = getTicket(store, listTickets(store)[0]!.id);
    expect(t.selectedRepos).toEqual(['fe', 'be']);
    expect(t.approach).toBe('rpi');
    expect(t.agent).toBe('reviewer');
    expect(t.model).toBe('claude-opus-4-8');
  });

  it('save binds the create panel to the new draft (retrievable afterward)', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({ key: 'DRAFT-3', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });

    const id = listTickets(store)[0]!.id;
    expect(ctx.ticketId).toBe(id);
    expect(getTicketByKey(store, 'DRAFT-3')?.id).toBe(id);
  });

  it('save in edit mode updates the existing ticket WITHOUT starting it, no duplicate', async () => {
    const t = createTicket(store, { key: 'OLD-S', title: 'old' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({ key: 'NEW-S', title: 'new title', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });

    const reloaded = getTicket(store, t.id);
    expect(reloaded.key).toBe('NEW-S');
    expect(reloaded.title).toBe('new title');
    expect(listTickets(store)).toHaveLength(1);
    expect(startTicket).not.toHaveBeenCalled();
  });

  it('save in edit mode with a blank key assigns a fresh generated key, never persists empty', async () => {
    const t = createTicket(store, { key: 'HAD-1', title: 'old' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({ key: '', title: 'old', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });

    const reloaded = getTicket(store, t.id);
    expect(reloaded.key).toBeTruthy();
    expect(reloaded.key).not.toBe('');
  });

  it('save posts busy on/off around the persist and pushes fresh state on success', async () => {
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({ key: 'DRAFT-4', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });

    expect(ctx.posted[0]).toEqual({ type: 'busy', what: 'save', on: true });
    expect(ctx.posted.at(-1)).toEqual({ type: 'busy', what: 'save', on: false });
    expect(ctx.pushes).toBeGreaterThan(0);
  });

  it('save posts a user-facing error and persists nothing when the store rejects the write', async () => {
    store.close();
    const ctx = mkCtx();
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({ key: 'DRAFT-5', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });

    expect(ctx.posted.find((m) => m.type === 'error')).toBeTruthy();
    expect(ctx.posted.at(-1)).toEqual({ type: 'busy', what: 'save', on: false });
  });

  /** An adapter whose analyzer returns a canned coupled-JSON object. */
  function analyzerAdapter(raw: string): AgentAdapter {
    return { ...fakeAdapter(), runHeadless: vi.fn(async () => ({ sessionId: 's', verdict: null, raw })) };
  }

  /**
   * An adapter that returns different results for the classify call (prompt
   * contains 'conventional-commit type') vs. the improve call (anything else).
   */
  function branchAdapter(opts: { classifyRaw: string; improveProse: string }): AgentAdapter {
    return {
      ...fakeAdapter(),
      runHeadless: vi.fn(async (input: { prompt: string }) => {
        const raw = input.prompt.includes('conventional-commit type')
          ? opts.classifyRaw
          : opts.improveProse;
        return { sessionId: 's', verdict: null, raw };
      }),
    };
  }

  const INTENT = '## Goal\ng\n\n## Scenarios\n- Given a, when b, then c';
  const CLASSIFY_FE = '{"prompt":"p","approach":"rpi","repos":["fe"],"reason":"r","type":"feat"}';
  function siteAdapter(answers: Record<string, string>): AgentAdapter {
    return {
      ...fakeAdapter(),
      runHeadless: vi.fn(async (o: { tracking?: { callSite?: string } }) => ({
        sessionId: 's',
        verdict: null,
        raw: answers[o.tracking?.callSite ?? ''] ?? '',
      })),
    };
  }
  function analysisCtx(ticketId: number) {
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId,
      bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    return { ctx, posted };
  }

  it('analyze persists intent and pointers and posts no warnings when every pass succeeds', async () => {
    const t = createTicket(store, { key: 'P-I1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.manifest = { ...MANIFEST, analysis: { codePointers: true } };
    deps.adapter = siteAdapter({
      'ticket-analysis': CLASSIFY_FE, 'ticket-improve': 'IMPROVED', 'ticket-intent': INTENT, 'ticket-code-pointers': '- src/a.ts — x',
    });
    const { ctx, posted } = analysisCtx(t.id);
    await buildTicketFormActions(deps)(ctx).analyze('');
    const stored = getTicket(store, t.id);
    expect(stored.description).toBe('IMPROVED');
    expect(stored.intent).toBe(INTENT);
    expect(stored.codePointers).toBe('- src/a.ts — x');
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ intent: INTENT, codePointers: '- src/a.ts — x', warnings: [] });
  });

  it('analyze with invalid intent stores NULL (never half-valid) and posts warnings naming intent', async () => {
    const t = createTicket(store, { key: 'P-I2', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.adapter = siteAdapter({ 'ticket-analysis': CLASSIFY_FE, 'ticket-improve': 'IMPROVED', 'ticket-intent': 'just prose' });
    const { ctx, posted } = analysisCtx(t.id);
    await buildTicketFormActions(deps)(ctx).analyze('');
    expect(getTicket(store, t.id).intent).toBeNull();
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ intent: null, codePointers: null, warnings: ['intent'] });
  });

  it('analyze with classify prose twice posts warnings naming classify and still applies fallbacks', async () => {
    const t = createTicket(store, { key: 'P-I3', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.adapter = siteAdapter({ 'ticket-analysis': 'prose', 'ticket-improve': 'IMPROVED', 'ticket-intent': INTENT });
    const { ctx, posted } = analysisCtx(t.id);
    await buildTicketFormActions(deps)(ctx).analyze('');
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ warnings: ['classify'] });
  });

  it('analyze in pure create mode persists intent on the bound draft so the page need not resend it', async () => {
    deps.adapter = siteAdapter({ 'ticket-analysis': CLASSIFY_FE, 'ticket-improve': 'IMPROVED', 'ticket-intent': INTENT });
    const ctx = mkCtx();
    await buildTicketFormActions(deps)(ctx).analyze('a prompt');
    expect(ctx.boundTicketId).toBeDefined();
    expect(getTicket(store, ctx.boundTicketId!).intent).toBe(INTENT);
  });

  it('save without intent in the payload leaves stored intent and pointers untouched', async () => {
    const t = createTicket(store, { key: 'I-1', title: 't' });
    updateTicketFields(store, t.id, { intent: '## Goal\ng', codePointers: '- a.ts — x' });
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    await actions.save({ key: 'I-1', title: 'retitled', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false });
    expect(getTicket(store, t.id)).toMatchObject({ title: 'retitled', intent: '## Goal\ng', codePointers: '- a.ts — x' });
  });

  it('save with an edited intent persists it; an empty string clears it', async () => {
    const t = createTicket(store, { key: 'I-2', title: 't' });
    updateTicketFields(store, t.id, { intent: '## Goal\nold' });
    const actions = buildTicketFormActions(deps)(mkCtx(t.id));
    const base = { key: 'I-2', title: 't', description: '', repos: [], approach: null, agent: null, model: null, ticketType: null,
      createInProvider: false };
    await actions.save({ ...base, intent: '## Goal\nnew' });
    expect(getTicket(store, t.id).intent).toBe('## Goal\nnew');
    await actions.save({ ...base, intent: '' });
    expect(getTicket(store, t.id).intent).toBeNull();
  });


  it('analyze posts busy on, persists the coupled result, and posts analysis, then busy off', async () => {
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.adapter = branchAdapter({
      classifyRaw: '{"prompt":"Add an X button","approach":"rpi","repos":["fe"],"reason":"UI-only change"}',
      improveProse: 'Add an X button to close the modal.',
    });
    const posted: TicketFormHostMessage[] = [];
    let pushes = 0;
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m),
      pushState: () => { pushes += 1; },
      mode: 'edit',
      ticketId: t.id,
      bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    expect(posted[0]).toEqual({ type: 'busy', what: 'analyze', on: true });
    expect(posted.find((m) => m.type === 'analysis')).toEqual({
      type: 'analysis',
      prompt: 'Add an X button to close the modal.',
      approachId: 'rpi',
      repos: ['fe'],
      reason: 'UI-only change',
      ticketType: 'feat',
      intent: null,
      codePointers: null,
      warnings: ['intent'],
    });
    expect(posted[posted.length - 1]).toEqual({ type: 'busy', what: 'analyze', on: false });
    // prompt + repos are prefilled onto the ticket + re-pushed state…
    const reloaded = getTicket(store, t.id);
    expect(reloaded.description).toBe('Add an X button to close the modal.');
    expect(reloaded.selectedRepos).toEqual(['fe']);
    // …as is the conventional type, which the ticket did not have yet.
    expect(reloaded.type).toBe('feat');
    // …and — fresh form, no persisted choice, picker untouched (design,
    // Selection and Enablement) — the analyzer's approach pick is applied.
    expect(reloaded.approach).toBe('rpi');
    expect(pushes).toBe(1);
  });

  it('analyze never overwrites the approach the user already selected', async () => {
    const t = createTicket(store, { key: 'P-A', title: 't' });
    // The ticket already carries a launched approach (stored verbatim).
    updateTicketFields(store, t.id, {
      brief: 'the brief text', selectedRepos: [], approach: 'superpowers:writing-plans',
    });
    deps.adapter = analyzerAdapter(
      '{"prompt":"Add an X button","approach":"rpi","repos":[],"reason":"plan first"}',
    );
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // The analyzer's pick still surfaces to the page as a suggestion (badge)…
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ approachId: 'rpi' });
    // …but the ticket's stored approach is untouched — no silent clobber.
    expect(getTicket(store, t.id).approach).toBe('superpowers:writing-plans');
  });

  it('analyze does not set the approach once the user has touched the picker', async () => {
    const t = createTicket(store, { key: 'P-TCH', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.adapter = analyzerAdapter(
      '{"prompt":"p","approach":"rpi","repos":[],"reason":"r"}',
    );
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id,
      bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
      // The user picked (or at least interacted with) the approach picker
      // earlier in this form session — the host never clears the flag.
      pickerTouched: true,
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // Still a recommendation — the badge carries the suggestion…
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ approachId: 'rpi' });
    // …but the pick is NOT applied: after a touch, later analysis may never
    // move the selection (design, Selection and Enablement).
    expect(getTicket(store, t.id).approach).toBeNull();
  });

  it('analyze never overwrites the ticket type the user already picked', async () => {
    const t = createTicket(store, { key: 'P-T', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', type: 'chore' });
    deps.adapter = analyzerAdapter(
      '{"prompt":"p","approach":"rpi","repos":[],"reason":"r","type":"feat"}',
    );
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    expect(getTicket(store, t.id).type).toBe('chore');
    // The page is told what the ticket actually carries, not the model's guess.
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ ticketType: 'chore' });
  });

  it('analyze posts an error and busy off when the adapter rejects', async () => {
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text' });
    deps.adapter = { ...fakeAdapter(), runHeadless: vi.fn(async () => { throw new Error('agent down'); }) };
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    const err = posted.find((m) => m.type === 'error') as { message: string } | undefined;
    expect(err?.message).toMatch(/agent down/);
    expect(posted[posted.length - 1]).toEqual({ type: 'busy', what: 'analyze', on: false });
  });

  it('analyze in create mode binds a draft and records the prefill process run', async () => {
    deps.adapter = branchAdapter({
      classifyRaw: '{"prompt":"Rename the button","approach":"rpi","repos":["fe"],"reason":"trivial"}',
      improveProse: 'Rename the settings button.',
    });
    const posted: TicketFormHostMessage[] = [];
    // Mirrors the real panel ctx: bindTicket flips the panel to edit mode, so
    // the post-ensureTicket persist block runs against the freshly minted draft.
    let bound: number | undefined;
    let pushes = 0;
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m),
      pushState: () => { pushes += 1; },
      get mode(): 'create' | 'edit' {
        return bound === undefined ? 'create' : 'edit';
      },
      get ticketId() {
        return bound;
      },
      bindTicket: (id) => { bound = id; },
      commitPrefill: () => {},
      close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('rename the settings button');

    // The analysis is the scope stage's prefill process, and a process run
    // needs a ticket to attach to — the draft is bound on Analyze now.
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({ prompt: 'Rename the settings button.' });
    const tickets = listTickets(store);
    expect(tickets).toHaveLength(1);
    expect(bound).toBe(tickets[0]!.id);
    // The call was attributed to a closed, passed prefill run.
    const runs = listProcessRuns(store, tickets[0]!.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ processId: 'prefill', stageKey: 'scope', status: 'passed' });
    // The bound draft is a fresh form with no persisted choice and an untouched
    // picker — the analyzer's approach pick is applied to it (the state push
    // carries it back so the webview radio reflects the applied pick).
    expect(getTicket(store, tickets[0]!.id).approach).toBe('rpi');
    expect(pushes).toBe(1);
  });

  it('analyze in create mode uses the prefill summary as the brief before the panel binds', async () => {
    const prompts: string[] = [];
    deps.adapter = {
      ...fakeAdapter(),
      runHeadless: vi.fn(async (input: { prompt: string }) => {
        prompts.push(input.prompt);
        const raw = input.prompt.includes('conventional-commit type')
          ? '{"prompt":"p","approach":"rpi","repos":["fe"],"reason":"r"}'
          : 'Improved p';
        return { sessionId: 's', verdict: null, raw };
      }),
    };
    const posted: TicketFormHostMessage[] = [];
    let bound: number | undefined;
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m),
      pushState: () => {},
      get mode(): 'create' | 'edit' {
        return bound === undefined ? 'create' : 'edit';
      },
      get ticketId() {
        return bound;
      },
      get prefillSummary() {
        return 'PROPOSAL SUMMARY TEXT';
      },
      bindTicket: (id) => { bound = id; },
      commitPrefill: () => {},
      close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('do the thing');

    // The review form's Context brief reaches the analyzer before any ticket
    // exists, not just after a bind.
    expect(prompts.some((p) => p.includes('PROPOSAL SUMMARY TEXT'))).toBe(true);
  });

  it('analyze runs through the configured ticket-analysis process and snapshots its identity', async () => {
    const classifyRaw = '{"prompt":"p","approach":"rpi","repos":["fe"],"reason":"r"}';
    const runHeadless = vi.fn(async (opts: { prompt: string; model?: string }) => {
      // Branch by classify marker: classify returns JSON, improve returns prose.
      const raw = opts.prompt.includes('conventional-commit type') ? classifyRaw : 'Improved p';
      return { sessionId: 's', verdict: null, raw };
    });
    const configured: AgentAdapter = { ...fakeAdapter(), runHeadless };
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.resolveAnalysisProcess = () => ({
      assignment: { agentName: 'My Analyzer', provider: 'opencode', model: 'gemini-2.5-pro' },
      adapter: configured,
    });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('a ticket prompt');

    // Four headless calls: classify, improve, intent, intent reformat retry; classify and improve (calls 0 and 1) carry the configured model.
    expect(runHeadless).toHaveBeenCalledTimes(4);
    expect(runHeadless.mock.calls[0]![0].model).toBe('gemini-2.5-pro');
    expect(runHeadless.mock.calls[1]![0].model).toBe('gemini-2.5-pro');
    // The prefill run snapshots the identity that actually ran — the settings
    // pick, never the manifest default.
    const runs = listProcessRuns(store, t.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      processId: 'prefill',
      stageKey: 'scope',
      status: 'passed',
      agentName: 'My Analyzer',
      provider: 'opencode',
      model: 'gemini-2.5-pro',
    });
    expect(posted.find((m) => m.type === 'analysis')).toBeTruthy();
  });

  // The analysis runs through the configured Ticket-analysis assignment: the
  // resolver overlays the Settings profile's body (or inline `instructions`)
  // as the assignment's `instructions`, and improve must receive it as its
  // prompt while classify uses the built-in analyzer.
  it('analyze threads the resolved assignment instructions into the improve call, not classify', async () => {
    const classifyRaw = '{"prompt":"p","approach":"rpi","repos":["fe"],"reason":"r"}';
    const runHeadless = vi.fn(async (opts: { prompt: string }) => {
      const raw = opts.prompt.includes('conventional-commit type') ? classifyRaw : 'Improved p';
      return { sessionId: 's', verdict: null, raw };
    });
    const configured: AgentAdapter = { ...fakeAdapter(), runHeadless };
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.resolveAnalysisProcess = () => ({
      assignment: {
        agentName: 'description-improver',
        provider: 'claude',
        instructions: '# description-improver\nRewrite the description.',
      },
      adapter: configured,
    });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    expect(runHeadless).toHaveBeenCalledTimes(4);
    // Call[0] is classify — built-in analyzer, NO profile body.
    expect(runHeadless.mock.calls[0]![0].prompt).toContain('conventional-commit type');
    expect(runHeadless.mock.calls[0]![0].prompt).not.toContain('# description-improver');
    // Call[1] is improve — profile body is the prompt, no JSON contract.
    expect(runHeadless.mock.calls[1]![0].prompt).toContain('# description-improver');
    expect(runHeadless.mock.calls[1]![0].prompt).toContain('Rewrite the description.');
    expect(runHeadless.mock.calls[1]![0].prompt).not.toContain('Respond with ONLY a single JSON object');
  });

  it('analyze refuses with an inline error when the ticket-analysis process is disabled', async () => {
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.resolveAnalysisProcess = () => null;
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // Configured absence: the analyzer performs no model call and opens no run —
    // the page gets a reason it can act on (enable it), not a silent no-op.
    expect(deps.adapter.runHeadless).not.toHaveBeenCalled();
    expect(listProcessRuns(store, t.id)).toHaveLength(0);
    const err = posted.find((m) => m.type === 'error') as { message: string } | undefined;
    expect(err?.message).toMatch(/disabled/i);
    expect(posted.at(-1)).toEqual({ type: 'busy', what: 'analyze', on: false });
  });

  it('analyze is a no-op with no bound ticket AND no live prompt (nothing to reason over)', async () => {
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = { post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');
    expect(posted).toEqual([]);
  });

  it('analyze is a no-op when the ticket has neither a brief nor a prompt', async () => {
    const t = createTicket(store, { key: 'P-1', title: 't' }); // no description/brief
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');
    expect(posted).toEqual([]);
  });

  it('analyze runs off the live prompt alone for a manual ticket (no brief)', async () => {
    const t = createTicket(store, { key: 'P-1', title: 't' });
    const runHeadless = vi.fn(async (opts: { prompt: string; cwd: string }) => {
      void opts;
      return { sessionId: 's', verdict: null, raw: '{"prompt":"p","approach":"rpi","repos":["be"],"reason":"from prompt"}' };
    });
    deps.adapter = { ...fakeAdapter(), runHeadless };
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('Add a rate limiter');

    expect(posted.find((m) => m.type === 'analysis')).toBeTruthy();
    // The live prompt reached the analyzer prompt.
    expect(runHeadless.mock.calls[0]![0].prompt).toContain('Add a rate limiter');
  });

  it('analyze is a no-op when no approaches are available (adapter not called)', async () => {
    listInstalledIds.mockReturnValue([]); // rpi is sourced → unavailable, and no built-ins
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text' });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');
    expect(posted).toEqual([]);
    expect(deps.adapter.runHeadless).not.toHaveBeenCalled();
  });

  it('analyze considers built-in (sourceless) approaches even when nothing is installed', async () => {
    listInstalledIds.mockReturnValue([]);
    deps.manifest = { ...MANIFEST, approaches: [{ id: 'direct', label: 'Direct' }] }; // built-in
    deps.adapter = analyzerAdapter(
      '{"prompt":"p","approach":"direct","repos":["fe"],"reason":"tiny change"}',
    );
    const t = createTicket(store, { key: 'P-1', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text' });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({
      approachId: 'direct',
      reason: 'tiny change',
    });
  });

  it('improve failure degrades to the classify prompt and keeps the run passed', async () => {
    const t = createTicket(store, { key: 'P-IMP-FAIL', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    const classifyRaw = '{"prompt":"Fallback prompt","approach":"rpi","repos":["fe"],"reason":"r"}';
    const runHeadless = vi.fn(async (opts: { prompt: string }) => {
      if (opts.prompt.includes('conventional-commit type')) {
        return { sessionId: 's', verdict: null, raw: classifyRaw };
      }
      throw new Error('improve crashed');
    });
    deps.adapter = { ...fakeAdapter(), runHeadless };
    const posted: TicketFormHostMessage[] = [];
    const warns: string[] = [];
    deps.warn = (msg: string) => { warns.push(msg); };
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // The posted analysis uses the classify prompt as fallback.
    expect(posted.find((m) => m.type === 'analysis')).toMatchObject({
      prompt: 'Fallback prompt',
    });
    // The run stayed passed despite the improve failure.
    const runs = listProcessRuns(store, t.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'passed' });
    // A warning was emitted.
    expect(warns.some((w) => w.includes('description improve failed'))).toBe(true);
  });

  it('improve runs at the project root, not in the picked repo', async () => {
    const t = createTicket(store, { key: 'P-CWD', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.manifest = buildManifest(
      { fe: svc({ signals: ['ui'], repoPath: '/elsewhere/fe' }), be: svc({ signals: ['api'] }) },
      { portRange: [4000, 4100], approaches: [{ id: 'rpi', label: 'RPI', recommended: true, source: { type: 'git', repo: 'a/b', ref: 'main', include: ['.claude/agents'] } }] },
    );
    deps.manifestPath = '/proj/.karst/karst.yml';
    const classifyRaw = '{"prompt":"p","approach":"rpi","repos":["fe"],"reason":"r"}';
    const runHeadless = vi.fn(async (opts: { prompt: string; cwd: string }) => {
      const raw = opts.prompt.includes('conventional-commit type') ? classifyRaw : 'Improved';
      return { sessionId: 's', verdict: null, raw };
    });
    deps.adapter = { ...fakeAdapter(), runHeadless };
    const t2 = createTicket(store, { key: 'P-CWD-2', title: 't2' });
    updateTicketFields(store, t2.id, { brief: 'the brief text', selectedRepos: [] });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t2.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // The improve (2nd) call's cwd is the PROJECT ROOT (/proj), not the repo.
    expect(runHeadless.mock.calls[1]![0].cwd).toBe('/proj');
    // The improve prompt contains the picked repo as data.
    expect(runHeadless.mock.calls[1]![0].prompt).toContain('Primary repository: /elsewhere/fe');
  });

  it('improve omits the repository line when classify yields no repo and the manifest is multi-repo', async () => {
    const t = createTicket(store, { key: 'P-NO-REPO', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.manifest = buildManifest(
      { fe: svc({ signals: ['ui'] }), be: svc({ signals: ['api'] }) },
      { portRange: [4000, 4100], approaches: [{ id: 'rpi', label: 'RPI', recommended: true, source: { type: 'git', repo: 'a/b', ref: 'main', include: ['.claude/agents'] } }] },
    );
    deps.manifestPath = '/proj/.karst/karst.yml';
    const classifyRaw = '{"prompt":"p","approach":"rpi","repos":[],"reason":"r"}';
    const runHeadless = vi.fn(async (opts: { prompt: string; cwd: string }) => {
      const raw = opts.prompt.includes('conventional-commit type') ? classifyRaw : 'Improved';
      return { sessionId: 's', verdict: null, raw };
    });
    deps.adapter = { ...fakeAdapter(), runHeadless };
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // The improve call's cwd is still the project root.
    expect(runHeadless.mock.calls[1]![0].cwd).toBe('/proj');
    // No Primary repository: line.
    expect(runHeadless.mock.calls[1]![0].prompt).not.toContain('Primary repository:');
  });

  it('improve names the sole repository when classify yields none', async () => {
    const t = createTicket(store, { key: 'P-sole', title: 't' });
    updateTicketFields(store, t.id, { brief: 'the brief text', selectedRepos: [] });
    deps.manifest = buildManifest(
      { fe: svc({ signals: ['ui'], repoPath: '/solo/fe' }) },
      { portRange: [4000, 4100], approaches: [{ id: 'rpi', label: 'RPI', recommended: true, source: { type: 'git', repo: 'a/b', ref: 'main', include: ['.claude/agents'] } }] },
    );
    deps.manifestPath = '/proj/.karst/karst.yml';
    const classifyRaw = '{"prompt":"p","approach":"rpi","repos":[],"reason":"r"}';
    const runHeadless = vi.fn(async (opts: { prompt: string }) => {
      const raw = opts.prompt.includes('conventional-commit type') ? classifyRaw : 'Improved';
      return { sessionId: 's', verdict: null, raw };
    });
    deps.adapter = { ...fakeAdapter(), runHeadless };
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.analyze('');

    // The improve prompt contains the sole repo's path.
    expect(runHeadless.mock.calls[1]![0].prompt).toContain('Primary repository: /solo/fe');
  });

  it('setApproach and setRepos persist onto an existing ticket', () => {
    const t = createTicket(store, { key: 'P', title: 't' });
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setApproach('rpi');
    actions.setRepos(['fe', 'be']);
    const reloaded = getTicket(store, t.id);
    expect(reloaded.approach).toBe('rpi');
    expect(reloaded.selectedRepos).toEqual(['fe', 'be']);
  });

  it('setApproach keeps the old approach and reports the error when the graph cancel refuses', async () => {
    const t = createTicket(store, { key: 'P-GC', title: 't' });
    updateTicketFields(store, t.id, { approach: 'rpi' });
    const post = vi.fn();
    const cancel = vi.fn(async () => ({ ok: false as const, message: 'live pid 4242' }));
    const ctx: TicketFormActionsCtx = { post, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions({ ...deps, cancelGraphRunForApproachChange: cancel })(ctx);

    await actions.setApproach('direct');

    expect(cancel).toHaveBeenCalledWith(t.id, 'direct');
    expect(getTicket(store, t.id).approach).toBe('rpi');
    expect(post).toHaveBeenCalledWith({ type: 'error', message: 'live pid 4242' });
  });

  it('setApproach reports a throwing graph cancel and keeps the old approach', async () => {
    const t = createTicket(store, { key: 'P-GT', title: 't' });
    updateTicketFields(store, t.id, { approach: 'rpi' });
    const post = vi.fn();
    const cancel = vi.fn(async () => { throw new Error('boom'); });
    const ctx: TicketFormActionsCtx = { post, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions({ ...deps, cancelGraphRunForApproachChange: cancel })(ctx);

    await expect(actions.setApproach('direct')).resolves.toBeUndefined();

    expect(getTicket(store, t.id).approach).toBe('rpi');
    expect(post).toHaveBeenCalledWith({ type: 'error', message: expect.stringContaining('boom') });
  });

  it('setApproach saves the new approach after the graph cancel succeeds', async () => {
    const t = createTicket(store, { key: 'P-GD', title: 't' });
    updateTicketFields(store, t.id, { approach: 'rpi' });
    const cancel = vi.fn(async () => ({ ok: true as const }));
    const onChange = vi.fn();
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions({ ...deps, onChange, cancelGraphRunForApproachChange: cancel })(ctx);

    await actions.setApproach('direct');

    expect(getTicket(store, t.id).approach).toBe('direct');
    expect(onChange).toHaveBeenCalled();
  });

  it('stores a base ref override on the ticket', () => {
    const t = createTicket(store, { key: 'P-BR', title: 't' });
    // Give fe/be distinct repoPaths for this test — MANIFEST's default (both
    // '/repo') deliberately shares a path so the "refuses" test below has a
    // real conflict to reject; an isolated override needs no such collision.
    deps.manifest = buildManifest(
      { fe: svc({ signals: ['ui'], repoPath: '/repo/fe' }), be: svc({ signals: ['api'], repoPath: '/repo/be' }) },
      { portRange: [4000, 4100] },
    );
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setBaseRef('fe', 'epic/x');
    expect(getTicket(store, t.id).baseRefs).toEqual({ fe: 'epic/x' });
  });

  it('drops an override that equals the manifest default', () => {
    const t = createTicket(store, { key: 'P-BR-2', title: 't' });
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    // MANIFEST's baseline branch (the manifest default with no repo-level
    // override) is 'develop' — see manifest/fixtures.ts.
    actions.setBaseRef('fe', 'develop');
    expect(getTicket(store, t.id).baseRefs).toEqual({});
  });

  it('sub-task: picking manifest default develop persists as override when differing from parent branch', () => {
    deps.manifest = buildManifest(
      { fe: svc({ signals: ['ui'], repoPath: '/repo/fe' }), be: svc({ signals: ['api'], repoPath: '/repo/be' }) },
      { portRange: [4000, 4100] },
    );
    const parent = createTicket(store, { key: 'PAR-1', title: 'parent' });
    store.db
      .prepare(
        `INSERT INTO worktrees (ticket_id, repo, path, branch, base_ref, deps_mode)
         VALUES (?, ?, ?, ?, ?, 'inherited')`,
      )
      .run(parent.id, '/repo/fe', '/tmp/parent-fe', 'karst/feat/par-1', 'develop');
    const child = createTicket(store, { key: 'PAR-1-s1', title: 'child', subtaskParentId: parent.id });

    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: child.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    // Picking manifest default 'develop' differs from parent branch 'karst/feat/par-1'.
    // It must persist as an override, not be dropped.
    actions.setBaseRef('fe', 'develop');
    expect(getTicket(store, child.id).baseRefs).toEqual({ fe: 'develop' });

    // Picking the effective default (parent branch) or empty string clears the override.
    actions.setBaseRef('fe', 'karst/feat/par-1');
    expect(getTicket(store, child.id).baseRefs).toEqual({});

    actions.setBaseRef('fe', 'develop');
    expect(getTicket(store, child.id).baseRefs).toEqual({ fe: 'develop' });
    actions.setBaseRef('fe', '');
    expect(getTicket(store, child.id).baseRefs).toEqual({});
  });

  it('refuses two different bases for entries sharing a repoPath', () => {
    const t = createTicket(store, { key: 'P-BR-3', title: 't' });
    const posted: TicketFormHostMessage[] = [];
    // MANIFEST's `fe` and `be` both default to repoPath '/repo' (see svc()
    // in manifest/fixtures.ts) — one deduped worktree, so they cannot be
    // given different base branches.
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m),
      pushState: () => {},
      mode: 'edit',
      ticketId: t.id,
      bindTicket: () => {},
      commitPrefill: () => {},
      close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setBaseRef('fe', 'epic/x');
    // Reported through the form's existing error channel — the same `error`
    // post used by every other validation failure in this module.
    expect(posted.find((m) => m.type === 'error')).toBeTruthy();
    // The rejected override must not have been persisted.
    expect(getTicket(store, t.id).baseRefs).toEqual({});
  });

  // The webview's setBaseRef rejection leaves stale text in the input, which
  // collectBaseRefs() re-sends on Submit — persistDraft must not trust it.
  it('submit refuses conflicting base refs for entries sharing a repoPath, and creates nothing', async () => {
    // MANIFEST's `fe` and `be` share repoPath '/repo' by default.
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'NEW-BR', title: 't', description: '', repos: ['fe', 'be'], approach: null, agent: null,
      model: null, ticketType: null, createInProvider: false,
      baseRefs: { fe: 'epic/x' },
    });

    expect(posted.find((m) => m.type === 'error')).toBeTruthy();
    expect(listTickets(store)).toHaveLength(0);
    expect(startTicket).not.toHaveBeenCalled();
  });

  it('save refuses conflicting base refs for entries sharing a repoPath, and creates nothing', async () => {
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.save({
      key: 'DRAFT-BR', title: 't', description: '', repos: ['fe', 'be'], approach: null, agent: null,
      model: null, ticketType: null, createInProvider: false,
      baseRefs: { fe: 'epic/x' },
    });

    expect(posted.find((m) => m.type === 'error')).toBeTruthy();
    expect(listTickets(store)).toHaveLength(0);
  });

  // An edit-mode submit must not silently overwrite the ticket's key/title
  // with a rejected baseRefs payload attached — the assert must run BEFORE
  // any field is written, not after some fields already landed.
  it('an edit-mode submit with conflicting base refs leaves the existing ticket untouched', async () => {
    const t = createTicket(store, { key: 'P-BR-EDIT', title: 'original title' });
    const posted: TicketFormHostMessage[] = [];
    const ctx: TicketFormActionsCtx = {
      post: (m) => posted.push(m), pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {},
    };
    const actions = buildTicketFormActions(deps)(ctx);

    await actions.submit({
      key: 'P-BR-EDIT', title: 'a hijacked title', description: '', repos: ['fe', 'be'], approach: null,
      agent: null, model: null, ticketType: null, createInProvider: false,
      baseRefs: { fe: 'epic/x' },
    });

    expect(posted.find((m) => m.type === 'error')).toBeTruthy();
    expect(getTicket(store, t.id).title).toBe('original title');
    expect(getTicket(store, t.id).baseRefs).toEqual({});
    expect(startTicket).not.toHaveBeenCalled();
  });

  it('setAgent persists onto an existing ticket', () => {
    const t = createTicket(store, { key: 'P-A', title: 't' });
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setAgent('reviewer');
    expect(getTicket(store, t.id).agent).toBe('reviewer');
  });

  it('reports an agent, model, effort, provider and preset pick to the host (T1138)', () => {
    const t = createTicket(store, { key: 'P-NOTE', title: 't' });
    const picked: number[] = [];
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions({ ...deps, onAgentChoiceChanged: (id) => picked.push(id) })(ctx);

    actions.setAgent('reviewer');
    actions.setModel('claude-sonnet-5');
    actions.setEffort('high');
    actions.setProvider('claude');
    actions.setPreset('');
    expect(picked).toEqual([t.id, t.id, t.id, t.id, t.id]);
  });

  it('does not report a pick in create mode with no bound ticket (T1138)', () => {
    const picked: number[] = [];
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions({ ...deps, onAgentChoiceChanged: (id) => picked.push(id) })(ctx);
    actions.setModel('claude-sonnet-5');
    expect(picked).toEqual([]);
  });

  it('setAgent is a no-op in create mode with no bound ticket', () => {
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'create', bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    expect(() => actions.setAgent('reviewer')).not.toThrow();
    expect(listTickets(store)).toHaveLength(0);
  });

  it('setModel persists onto an existing ticket, and empty clears it to inherit', () => {
    const t = createTicket(store, { key: 'P-M', title: 't' });
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setModel('claude-sonnet-5');
    expect(getTicket(store, t.id).model).toBe('claude-sonnet-5');
    actions.setModel('');
    expect(getTicket(store, t.id).model).toBeNull();
  });

  it('setEffort persists onto an existing ticket, and empty clears it to inherit', () => {
    const t = createTicket(store, { key: 'P-EF', title: 't' });
    const ctx: TicketFormActionsCtx = { post: () => {}, pushState: () => {}, mode: 'edit', ticketId: t.id, bindTicket: () => {}, commitPrefill: () => {}, close: () => {} };
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setEffort('high');
    expect(getTicket(store, t.id).effort).toBe('high');
    actions.setEffort('');
    expect(getTicket(store, t.id).effort).toBeNull();
  });

  it('setProvider persists onto an existing ticket, re-pushes state, and empty clears it to inherit', () => {
    const t = createTicket(store, { key: 'P-PR', title: 't' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setProvider('codex');
    expect(getTicket(store, t.id).agentProvider).toBe('codex');
    expect(ctx.pushes).toBe(1);
    actions.setProvider('');
    expect(getTicket(store, t.id).agentProvider).toBeNull();
    expect(ctx.pushes).toBe(2);
  });

  it('setPreset persists the preset and clears explicit core/model/effort', () => {
    const t = createTicket(store, { key: 'P-PRESET', title: 't' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setProvider('claude');
    actions.setModel('claude-opus-5');
    actions.setEffort('high');
    actions.setPreset('fast');

    const reloaded = getTicket(store, t.id);
    expect(reloaded.agentPreset).toBe('fast');
    expect(reloaded.agentProvider).toBeNull();
    expect(reloaded.model).toBeNull();
    expect(reloaded.effort).toBeNull();
    expect(ctx.pushes).toBe(2); // setProvider re-pushed, then setPreset
  });

  it('setPreset("") (Inherit) clears the preset and the explicit core/model/effort too (arch:AC-63)', () => {
    const t = createTicket(store, { key: 'P-INHERIT', title: 't' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setPreset('fast');
    actions.setProvider('opencode2');
    actions.setModel('kimi-k2');
    actions.setEffort('max');
    actions.setPreset('');

    const reloaded = getTicket(store, t.id);
    expect(reloaded.agentPreset).toBeNull();
    expect(reloaded.agentProvider).toBeNull();
    expect(reloaded.model).toBeNull();
    expect(reloaded.effort).toBeNull();
  });

  it('setBackend persists any usable backend and clears it, re-pushing state', async () => {
    deps.manifest = {
      ...MANIFEST,
      remotes: { devbox: { host: 'vm', user: 'u', mode: 'direct', remoteDir: '/w' } },
    };
    const t = createTicket(store, { key: 'P-BACKEND', title: 't' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);
    await actions.setBackend('ssh:devbox');
    expect(getTicket(store, t.id).agentBackend).toBe('ssh:devbox');
    await actions.setBackend('');
    expect(getTicket(store, t.id).agentBackend).toBeNull();
    expect(ctx.pushes).toBe(2);
  });

  it('setBackend refuses a change while a sandbox exists, and an unusable value', async () => {
    deps.manifest = {
      ...MANIFEST,
      remotes: { devbox: { host: 'vm', user: 'u', mode: 'direct', remoteDir: '/w' } },
    };
    const t = createTicket(store, { key: 'P-BACKEND-2', title: 't' });
    recordPlacement(store, t.id, { backend: 'sbx', core: 'claude', sandboxName: 'box', reason: null }, 'claude');
    const lockedCtx = mkCtx(t.id);
    const locked = buildTicketFormActions({ ...deps, hasSandbox: async () => true })(lockedCtx);
    await locked.setBackend('host');
    expect(getTicket(store, t.id).agentBackend).toBeNull();
    expect(lockedCtx.posted).toContainEqual(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/Remove the sandbox first/) }),
    );

    updateTicketFields(store, t.id, { agentProvider: 'antigravity' });
    const unusableCtx = mkCtx(t.id);
    const unusable = buildTicketFormActions({ ...deps, hasSandbox: async () => false })(unusableCtx);
    await unusable.setBackend('ssh:devbox');
    expect(getTicket(store, t.id).agentBackend).toBeNull();
    expect(unusableCtx.posted).toContainEqual(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/not usable for antigravity/) }),
    );

    const noTicketCtx = mkCtx(undefined);
    expect(buildTicketFormActions(deps)(noTicketCtx).setBackend('host')).toBeUndefined();
  });

  it('an edit-mode save obeys the backend lock for a changed value, and keeps an unchanged one (T1417)', async () => {
    const draft = {
      key: 'P-SAVE-LOCK', title: 'renamed', description: '', repos: [], approach: null, agent: null, model: null,
      ticketType: null, createInProvider: false, agentProvider: 'claude',
    };
    const t = createTicket(store, { key: 'P-SAVE-LOCK', title: 't' });
    recordPlacement(store, t.id, { backend: 'sbx', core: 'claude', sandboxName: 'box', reason: null }, 'claude');

    const lockedCtx = mkCtx(t.id);
    await buildTicketFormActions({ ...deps, hasSandbox: async () => true })(lockedCtx).save({ ...draft, agentBackend: 'host' });
    expect(getTicket(store, t.id)).toMatchObject({ agentBackend: null, title: 't' });
    expect(lockedCtx.posted).toContainEqual(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/Remove the sandbox first/) }),
    );

    const probeFailsCtx = mkCtx(t.id);
    await buildTicketFormActions({ ...deps, hasSandbox: async () => { throw new Error('ssh down'); } })(probeFailsCtx).save({ ...draft, agentBackend: 'host' });
    expect(getTicket(store, t.id).agentBackend).toBeNull();

    const sessionCtx = mkCtx(t.id);
    await buildTicketFormActions({ ...deps, hasSandbox: async () => false, isSessionOpen: () => true })(sessionCtx).save({ ...draft, agentBackend: 'host' });
    expect(getTicket(store, t.id).agentBackend).toBeNull();
    expect(sessionCtx.posted).toContainEqual(
      expect.objectContaining({ type: 'error', message: 'Changes apply on the next start.' }),
    );

    const unchangedCtx = mkCtx(t.id);
    await buildTicketFormActions({ ...deps, hasSandbox: async () => true })(unchangedCtx).save({ ...draft, agentBackend: '' });
    expect(getTicket(store, t.id)).toMatchObject({ agentBackend: null, title: 'renamed' });

    const freeCtx = mkCtx(t.id);
    await buildTicketFormActions({ ...deps, hasSandbox: async () => false })(freeCtx).save({ ...draft, agentBackend: 'host' });
    expect(getTicket(store, t.id).agentBackend).toBe('host');
  });

  it('create submit refuses a backend the core cannot use', async () => {
    deps.manifest = {
      ...MANIFEST,
      remotes: { devbox: { host: 'vm', user: 'u', mode: 'direct', remoteDir: '/w' } },
    };
    const ctx = mkCtx(undefined);
    const actions = buildTicketFormActions(deps)(ctx);
    await actions.submit({
      key: 'BAD-BACKEND', title: 'a', description: '', repos: [], approach: null, agent: null, model: null,
      ticketType: null, createInProvider: false, agentProvider: 'antigravity', agentBackend: 'ssh:devbox',
    });
    expect(listTickets(store)).toHaveLength(0);
    expect(ctx.posted).toContainEqual(
      expect.objectContaining({ type: 'error', message: expect.stringMatching(/not usable for antigravity/) }),
    );
  });

  it('picking an explicit core clears the ticket preset', () => {
    const t = createTicket(store, { key: 'P-PRESET-2', title: 't' });
    const ctx = mkCtx(t.id);
    const actions = buildTicketFormActions(deps)(ctx);

    actions.setPreset('fast');
    actions.setProvider('claude');
    expect(getTicket(store, t.id).agentPreset).toBeNull();
  });

  describe('attachments', () => {
    it('persists a draft ticket on the first attach in create mode', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });
      deps.pickAttachment = async () => [sourceImage('shot.png')];
      await actions.attachPick();
      expect(ctx.boundTicketId).toBeGreaterThan(0);
      expect(listAttachments(deps.store, ctx.boundTicketId!)).toHaveLength(1);
    });

    it('does not create a second draft on the next attach', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });
      deps.pickAttachment = async () => [sourceImage('one.png')];
      await actions.attachPick();
      const first = ctx.boundTicketId;
      deps.pickAttachment = async () => [sourceImage('two.png')];
      await actions.attachPick();
      expect(ctx.boundTicketId).toBe(first);
      expect(listAttachments(deps.store, first!)).toHaveLength(2);
    });

    it('does nothing when the picker is cancelled', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });
      deps.pickAttachment = async () => [];
      await actions.attachPick();
      expect(ctx.boundTicketId).toBeUndefined();
      expect(ctx.posted.filter((m) => m.type === 'error')).toEqual([]);
    });

    it('reports a picker rejection inline without binding a draft', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });
      deps.pickAttachment = async () => {
        throw new Error('picker failed');
      };
      const outcome = await actions.attachPick().then(
        () => 'resolved',
        () => 'rejected',
      );
      expect(outcome).toBe('resolved');
      expect(ctx.boundTicketId).toBeUndefined();
      expect(ctx.posted).toContainEqual({ type: 'error', message: 'picker failed' });
    });

    it('ingests every file the picker returns', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      deps.pickAttachment = async () => [sourceImage('a.png'), sourceImage('b.png')];
      await actions.attachPick();
      expect(listAttachments(deps.store, ticketId!)).toHaveLength(2);
    });

    it('reports an unsupported file as an inline error and attaches nothing', async () => {
      const { actions, ctx, deps, ticketId } = makeActions({ mode: 'edit' });
      deps.pickAttachment = async () => [sourceFile('README', 'plain text, no extension')];
      await actions.attachPick();
      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('not a supported attachment') }),
      );
    });

    it('stores pasted bytes and pushes fresh state', async () => {
      const { actions, ctx, deps, ticketId } = makeActions({ mode: 'edit' });
      await actions.attachBytes('shot.png', Buffer.from('PNGDATA').toString('base64'));
      const rows = listAttachments(deps.store, ticketId!);
      expect(rows).toHaveLength(1);
      expect(rows[0]!.originalName).toBe('shot.png');
      expect(ctx.statePushes).toBeGreaterThan(0);
    });

    it('rejects invalid base64 as an inline error, not a throw', async () => {
      const { actions, ctx, deps, ticketId } = makeActions({ mode: 'edit' });
      await actions.attachBytes('shot.png', '!!!not-base64!!!');
      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      expect(ctx.posted).toContainEqual(expect.objectContaining({ type: 'error' }));
    });

    it('rejects invalid base64 before binding a create-mode draft', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });
      await actions.attachBytes('shot.png', '!!!not-base64!!!');
      expect(ctx.boundTicketId).toBeUndefined();
      expect(listTickets(deps.store)).toEqual([]);
      expect(ctx.posted).toContainEqual({
        type: 'error',
        message: 'shot.png could not be decoded',
      });
    });

    it('rejects an unsupported pasted filename before binding a create-mode draft', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });

      await actions.attachBytes('README', Buffer.from('no extension').toString('base64'));

      expect(ctx.boundTicketId).toBeUndefined();
      expect(listTickets(deps.store)).toEqual([]);
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({
          type: 'error',
          message: expect.stringContaining('not a supported attachment'),
        }),
      );
    });

    it('rejects the largest encoded payload that decodes over the cap before binding a draft', async () => {
      const { actions, ctx, deps } = makeActions({ mode: 'create' });
      const maximumEncodedPayload = Buffer.alloc(MAX_PASTE_BYTES + 1).toString('base64');
      expect(maximumEncodedPayload).toHaveLength(Math.ceil(MAX_PASTE_BYTES / 3) * 4);
      expect(Buffer.from(maximumEncodedPayload, 'base64').byteLength).toBe(MAX_PASTE_BYTES + 1);

      await actions.attachBytes('edge.png', maximumEncodedPayload);

      expect(ctx.boundTicketId).toBeUndefined();
      expect(listTickets(deps.store)).toEqual([]);
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('too large') }),
      );
    });

    // Identical bytes are one file, so a second attach must not add a second tile
    // pointing at it — and must certainly not leave a row whose file a later
    // detach would unlink out from under the first.
    it('does not add a second row for identical bytes', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      const b64 = Buffer.from('SAME').toString('base64');
      await actions.attachBytes('one.png', b64);
      await actions.attachBytes('two.png', b64);
      expect(listAttachments(deps.store, ticketId!)).toHaveLength(1);
    });

    it('removes bytes when an in-flight attach loses its parent ticket', async () => {
      const { actions, ctx, deps, ticketId } = makeActions({ mode: 'edit' });

      const attaching = actions.attachBytes('late.png', Buffer.from('LATE').toString('base64'));
      deleteTicket(deps.store, ticketId!);
      await attaching;

      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      const directory = attachmentDir(deps.storageDir, ticketId!);
      expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
      expect(ctx.posted).toContainEqual({
        type: 'error',
        message: 'This ticket was deleted before the attachment could be saved.',
      });
    });

    it('detaches an attachment and unlinks its file', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      await actions.attachBytes('shot.png', Buffer.from('X').toString('base64'));
      const row = listAttachments(deps.store, ticketId!)[0]!;
      const path = attachmentPath(deps.storageDir, ticketId!, row.storedName);
      expect(existsSync(path)).toBe(true);
      await actions.detachAttachment(row.id);
      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      expect(existsSync(path)).toBe(false);
    });

    it('keeps shared bytes until a deliberately seeded duplicate row is the last reference', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      await actions.attachBytes('shot.png', Buffer.from('SHARED').toString('base64'));
      const first = listAttachments(deps.store, ticketId!)[0]!;
      const path = attachmentPath(deps.storageDir, ticketId!, first.storedName);
      deps.store.db.exec('DROP INDEX idx_ticket_attachments_ticket_stored_name');
      const info = deps.store.db.prepare(
        `INSERT INTO ticket_attachments
           (ticket_id, kind, stored_name, original_name, byte_size, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        ticketId!,
        first.kind,
        first.storedName,
        'legacy-copy.png',
        first.byteSize,
        '2026-08-01T00:00:00.000Z',
      );
      const duplicateId = Number(info.lastInsertRowid);

      await actions.detachAttachment(first.id);

      expect(getAttachment(deps.store, duplicateId)).not.toBeNull();
      expect(existsSync(path)).toBe(true);

      await actions.detachAttachment(duplicateId);

      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
      expect(existsSync(path)).toBe(false);
    });

    it('reports an unlink failure inline and keeps the row retryable', async () => {
      const { actions, ctx, deps, ticketId } = makeActions({ mode: 'edit' });
      await actions.attachBytes('shot.png', Buffer.from('X').toString('base64'));
      const row = listAttachments(deps.store, ticketId!)[0]!;
      const path = attachmentPath(deps.storageDir, ticketId!, row.storedName);
      rmSync(path);
      mkdirSync(path);

      const outcome = await actions.detachAttachment(row.id).then(
        () => 'resolved',
        () => 'rejected',
      );

      expect(getAttachment(deps.store, row.id)).not.toBeNull();
      expect(outcome).toBe('resolved');
      expect(ctx.posted).toContainEqual(
        expect.objectContaining({ type: 'error', message: expect.stringContaining('directory') }),
      );
    });

    it('ignores a detach for an unknown id', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      await expect(actions.detachAttachment(9999)).resolves.toBeUndefined();
      expect(listAttachments(deps.store, ticketId!)).toEqual([]);
    });

    // An id belonging to another ticket must not let this panel delete its file.
    it('ignores a detach for an attachment on another ticket', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      const other = createTicket(deps.store, { key: 'OTHER-1', title: 'other' }).id;
      const foreign = insertAttachment(deps.store, {
        ticketId: other, kind: 'image', storedName: 'x.png', originalName: 'x.png', byteSize: 1,
      });
      expect(foreign).not.toBeNull();
      if (!foreign) return;
      await actions.detachAttachment(foreign.id);
      expect(getAttachment(deps.store, foreign.id)).not.toBeNull();
      expect(ticketId).not.toBe(other);
    });

    it('opens an attachment by its absolute path', async () => {
      const { actions, deps, ticketId } = makeActions({ mode: 'edit' });
      const opened: string[] = [];
      deps.openFile = (p: string) => {
        opened.push(p);
      };
      await actions.attachBytes('shot.png', Buffer.from('X').toString('base64'));
      const row = listAttachments(deps.store, ticketId!)[0]!;
      await actions.openAttachment(row.id);
      expect(opened).toEqual([attachmentPath(deps.storageDir, ticketId!, row.storedName)]);
    });

    it('reports an asynchronous open failure inline', async () => {
      const { actions, ctx, deps, ticketId } = makeActions({ mode: 'edit' });
      const rejected = Promise.reject(new Error('open failed'));
      // Avoid an unhandled rejection in the pre-fix implementation, which
      // discards this promise instead of awaiting it.
      void rejected.catch(() => {});
      deps.openFile = () => rejected;
      await actions.attachBytes('shot.png', Buffer.from('X').toString('base64'));
      const row = listAttachments(deps.store, ticketId!)[0]!;

      await actions.openAttachment(row.id);

      expect(ctx.posted).toContainEqual({ type: 'error', message: 'open failed' });
    });

    it('does not open an attachment belonging to another ticket', async () => {
      const { actions, deps } = makeActions({ mode: 'edit' });
      const opened: string[] = [];
      deps.openFile = (p: string) => {
        opened.push(p);
      };
      const other = createTicket(deps.store, { key: 'OTHER-2', title: 'other' }).id;
      const foreign = insertAttachment(deps.store, {
        ticketId: other, kind: 'image', storedName: 'x.png', originalName: 'x.png', byteSize: 1,
      });
      expect(foreign).not.toBeNull();
      if (!foreign) return;
      await actions.openAttachment(foreign.id);
      expect(opened).toEqual([]);
    });
  });

  describe('provider ticket creation (869e9xq5y-fu1)', () => {
    const CREATED = { ref: 'cu-new-1', url: 'https://app.clickup.com/t/cu-new-1' };

    it('createProviderTicket mints the task and binds sourceRef on an unbound edit-mode ticket', async () => {
      const t = createTicket(store, { key: 'P-1', title: 'Fix login', description: 'modal' });
      deps.provider = fakeProvider({ createTicket: vi.fn(async () => CREATED) });
      const ctx = mkCtx(t.id);
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.createProviderTicket();

      expect(deps.provider.createTicket).toHaveBeenCalledWith({ title: 'Fix login', description: 'modal' });
      expect(getTicket(store, t.id).sourceRef).toBe('cu-new-1');
      expect(ctx.posted).toContainEqual({ type: 'provider-ticket-created', ...CREATED });
      expect(ctx.posted).toContainEqual({ type: 'busy', what: 'provider-ticket', on: true });
      expect(ctx.posted).toContainEqual({ type: 'busy', what: 'provider-ticket', on: false });
      expect(ctx.pushes).toBe(1); // re-seeded so the link appears
    });

    it('never re-creates a task for an already-bound ticket (no double-creation)', async () => {
      const t = createTicket(store, { key: 'P-2', title: 't' });
      updateTicketFields(store, t.id, { sourceRef: 'cu-existing' });
      const providerCreate = vi.fn(async () => CREATED);
      deps.provider = fakeProvider({ createTicket: providerCreate });
      const ctx = mkCtx(t.id);
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.createProviderTicket();

      expect(providerCreate).not.toHaveBeenCalled();
      expect(getTicket(store, t.id).sourceRef).toBe('cu-existing');
    });

    it('reports a provider failure inline and leaves the ticket untouched', async () => {
      const t = createTicket(store, { key: 'P-3', title: 't' });
      deps.provider = fakeProvider({
        createTicket: vi.fn(async () => {
          throw new Error('ClickUp: a List ID is required to create tickets');
        }),
      });
      const ctx = mkCtx(t.id);
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.createProviderTicket();

      expect(getTicket(store, t.id).sourceRef).toBeNull(); // ticket survives
      expect(ctx.posted).toContainEqual({
        type: 'provider-ticket-error',
        message: 'ClickUp: a List ID is required to create tickets',
      });
      expect(ctx.pushes).toBe(1); // stays on the page, retryable
    });

    it('refuses when the provider cannot create tickets', async () => {
      const t = createTicket(store, { key: 'P-4', title: 't' });
      const ctx = mkCtx(t.id);
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.createProviderTicket();

      expect(ctx.posted).toContainEqual({
        type: 'provider-ticket-error',
        message: 'This provider cannot create tickets.',
      });
      expect(getTicket(store, t.id).sourceRef).toBeNull();
    });

    it('is a no-op in create mode with no bound ticket', async () => {
      const providerCreate = vi.fn(async () => CREATED);
      deps.provider = fakeProvider({ createTicket: providerCreate });
      const ctx = mkCtx();
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.createProviderTicket();

      expect(providerCreate).not.toHaveBeenCalled();
    });

    it('submit with createInProvider creates + binds the task before starting', async () => {
      deps.provider = fakeProvider({ createTicket: vi.fn(async () => CREATED) });
      const ctx = mkCtx();
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.submit({
        key: 'NEW-CU', title: 'Fix login', description: 'modal', repos: ['fe'], approach: 'rpi',
        agent: null, model: null, ticketType: null, createInProvider: true,
      });

      const t = getTicket(store, listTickets(store)[0]!.id);
      expect(t.sourceRef).toBe('cu-new-1');
      expect(ctx.posted).toContainEqual({ type: 'provider-ticket-created', ...CREATED });
      expect(startTicket).toHaveBeenCalledWith(t.id, { pullBase: true });
    });

    it('submit with createInProvider on a provider failure keeps the ticket, skips the launch, and stays retryable', async () => {
      deps.provider = fakeProvider({
        createTicket: vi.fn(async () => {
          throw new Error('ClickUp: a List ID is required to create tickets');
        }),
      });
      const ctx = mkCtx();
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.submit({
        key: 'NEW-FAIL', title: 'Fix login', description: 'modal', repos: ['fe'], approach: 'rpi',
        agent: null, model: null, ticketType: null, createInProvider: true,
      });

      // The Karst ticket was persisted FIRST and must survive the provider failure.
      const tickets = listTickets(store);
      expect(tickets).toHaveLength(1);
      expect(tickets[0]!.sourceRef).toBeNull();
      expect(startTicket).not.toHaveBeenCalled();
      expect(ctx.posted).toContainEqual({
        type: 'provider-ticket-error',
        message: 'ClickUp: a List ID is required to create tickets',
      });
      expect(ctx.pushes).toBeGreaterThan(0); // re-seeded so the page offers a retry
    });

    it('submit with createInProvider:false never calls the provider', async () => {
      const providerCreate = vi.fn(async () => CREATED);
      deps.provider = fakeProvider({ createTicket: providerCreate });
      const ctx = mkCtx();
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.submit({
        key: 'NEW-LOCAL', title: 't', description: '', repos: ['fe'], approach: 'rpi',
        agent: null, model: null, ticketType: null, createInProvider: false,
      });

      expect(providerCreate).not.toHaveBeenCalled();
      expect(listTickets(store)[0]!.sourceRef).toBeNull();
    });

    it('save with createInProvider binds the task without starting anything', async () => {
      deps.provider = fakeProvider({ createTicket: vi.fn(async () => CREATED) });
      const ctx = mkCtx();
      const actions = buildTicketFormActions(deps)(ctx);

      await actions.save({
        key: 'SAVE-CU', title: 'Fix login', description: 'modal', repos: [], approach: null,
        agent: null, model: null, ticketType: null, createInProvider: true,
      });

      expect(getTicket(store, listTickets(store)[0]!.id).sourceRef).toBe('cu-new-1');
      expect(startTicket).not.toHaveBeenCalled();
      expect(ctx.posted).toContainEqual({ type: 'provider-ticket-created', ...CREATED });
    });
  });

  describe('parser → router → persist pipeline', () => {
    // Regression (P1-01, NDL-14): routeTicketFormAction rebuilt the submit/save
    // action input field by field and omitted `effort`, so a picked effort was
    // silently erased on Save and Create & run (the route expectations asserted
    // the buggy object, so nothing caught it). The webview posts `effort` in
    // both payloads; drive a raw message through the real parser, router, and
    // actions into the store so the whole path is pinned, not just one layer.
    it('keeps the picked effort on Create & run (submit)', async () => {
      const ctx = mkCtx();
      const actions = buildTicketFormActions(deps)(ctx);

      routeTicketFormAction(
        { type: 'submit', key: 'EFF-S', title: 'keep my effort', description: '', effort: 'high' },
        actions,
      );

      await vi.waitFor(() => expect(ctx.boundTicketId).toBeDefined());
      const id = ctx.boundTicketId!;
      expect(getTicket(store, id).effort).toBe('high');
      await vi.waitFor(() => expect(startTicket).toHaveBeenCalledWith(id, { pullBase: true }));
    });

    it('keeps the picked effort on Save, and an absent effort still clears to inherit', async () => {
      const t = createTicket(store, { key: 'EFF-V', title: 't' });
      updateTicketFields(store, t.id, { effort: 'high' });
      const actions = buildTicketFormActions(deps)(mkCtx(t.id));

      routeTicketFormAction(
        { type: 'save', key: 'EFF-V', title: 't', description: '', effort: 'low' },
        actions,
      );
      await vi.waitFor(() => expect(getTicket(store, t.id).effort).toBe('low'));
      expect(startTicket).not.toHaveBeenCalled();

      // "No effort in the message" must stay a clear-to-inherit, not a stale
      // keep: blank/absent parses to null, which persistDraft writes as ''.
      routeTicketFormAction({ type: 'save', key: 'EFF-V', title: 't', description: '' }, actions);
      await vi.waitFor(() => expect(getTicket(store, t.id).effort).toBeNull());
    });
  });

  describe('ensureTicket on a prefilled review page', () => {
    const SEED = { title: 'Draft title', description: 'Draft body' };
    const prefillCtx = () => Object.assign(mkCtx(), { prefillSeed: SEED });
    const only = () => {
      const rows = listTickets(store);
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };

    it('attachPick seeds title/description/source from the draft', async () => {
      const ctx = prefillCtx();
      deps.pickAttachment = async () => [sourceImage('shot.png')];
      await buildTicketFormActions(deps)(ctx).attachPick();
      expect(only()).toMatchObject({ title: 'Draft title', description: 'Draft body', source: 'planning' });
    });

    it('attachPick and attachBytes seed from the live form values over the draft', async () => {
      const live = { title: 'Edited title', description: 'Edited body' };
      const a = prefillCtx();
      deps.pickAttachment = async () => [sourceImage('shot.png')];
      await buildTicketFormActions(deps)(a).attachPick(live);
      expect(only()).toMatchObject({ title: 'Edited title', description: 'Edited body', source: 'planning' });
    });

    it('a blank live title falls back to the draft title', async () => {
      const ctx = prefillCtx();
      await buildTicketFormActions(deps)(ctx).attachBytes('shot.png', Buffer.from('PNGDATA').toString('base64'), { title: '  ', description: '' });
      expect(only()).toMatchObject({ title: 'Draft title', description: 'Draft body' });
    });

    it('attachBytes seeds from the draft', async () => {
      const ctx = prefillCtx();
      await buildTicketFormActions(deps)(ctx).attachBytes('shot.png', Buffer.from('PNGDATA').toString('base64'));
      expect(only()).toMatchObject({ title: 'Draft title', description: 'Draft body', source: 'planning' });
    });

    it('analyze seeds from the draft when analysis is enabled', async () => {
      const ctx = prefillCtx();
      await buildTicketFormActions(deps)(ctx).analyze('improve me');
      // The pass then rewrites the description, so only title/source pin the seed.
      expect(only()).toMatchObject({ title: 'Draft title', source: 'planning' });
    });

    it('a disabled analysis mints no row (prefilled and plain panels)', async () => {
      deps.resolveAnalysisProcess = () => null;
      for (const ctx of [prefillCtx(), mkCtx()]) {
        await buildTicketFormActions(deps)(ctx).analyze('improve me');
        expect(ctx.ticketId).toBeUndefined();
      }
      expect(listTickets(store)).toHaveLength(0);
    });

    it('a plain create panel keeps the Untitled/manual placeholder', async () => {
      await buildTicketFormActions(deps)(mkCtx()).attachBytes('shot.png', Buffer.from('PNGDATA').toString('base64'));
      expect(only()).toMatchObject({ title: 'Untitled ticket', source: 'manual' });
    });
  });

  // T998: the form once accepted an edited Acceptance check and dropped it
  // (the router omitted intent), and Save and start opened an agent beside a
  // review-stalled park.
  describe('edit round trip and review-stalled park', () => {
    const edited = {
      key: 'RT-1', title: 'New title', description: 'New description',
      repos: ['fe', 'be'], approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: 'high',
      agentProvider: 'codex', agentPreset: 'fast', ticketType: 'fix', agentBackend: 'host' as const,
      createInProvider: false, keyAutoDerived: false, baseRefs: { fe: 'epic/x', be: 'epic/x' },
      intent: 'NEW ACCEPTANCE CHECK', codePointers: 'src/a.ts:1',
    };

    // The router fires save without awaiting it; let the action settle.
    const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

    function expectRoundTrip(id: number): void {
      expect(getTicket(store, id)).toMatchObject({
        title: 'New title', description: 'New description', selectedRepos: ['fe', 'be'],
        approach: 'rpi', agent: 'reviewer', model: 'claude-opus-4-8', effort: 'high', agentProvider: 'codex',
        agentPreset: 'fast', type: 'fix', agentBackend: 'host', baseRefs: { fe: 'epic/x', be: 'epic/x' },
        intent: 'NEW ACCEPTANCE CHECK', codePointers: 'src/a.ts:1',
      });
      // Reopen: the state the form is seeded from carries the saved values.
      const reopened = buildTicketFormState(store, MANIFEST, () => ['rpi'], () => [], id);
      expect(reopened).toMatchObject({
        title: 'New title', description: 'New description', intent: 'NEW ACCEPTANCE CHECK',
        codePointers: 'src/a.ts:1', selectedApproach: 'rpi', selectedAgent: 'reviewer',
        selectedModel: 'claude-opus-4-8', selectedEffort: 'high',
      });
      expect(reopened.repos.filter((r) => r.selected).map((r) => r.service).sort()).toEqual(['be', 'fe']);
    }

    it('Save stores every field of a new ticket', async () => {
      const ctx = mkCtx();
      routeTicketFormAction({ type: 'save', ...edited }, buildTicketFormActions(deps)(ctx));
      await settle();
      expectRoundTrip(ctx.boundTicketId!);
    });

    it('Save stores every field of a ticket at fix with a review-stalled block', async () => {
      const t = createTicket(store, { key: 'RT-1', title: 'old', description: 'old' });
      updateTicketFields(store, t.id, { intent: 'OLD CHECK' });
      setStageCurrent(store, t.id, 'fix');
      setStage(store, t.id, 'fix', { blockedKind: 'review-stalled', blockedReason: 'stalled' });
      routeTicketFormAction({ type: 'save', ...edited }, buildTicketFormActions(deps)(mkCtx(t.id)));
      await settle();
      expectRoundTrip(t.id);
    });

    it('Save and start on a review-stalled park stores the edit but starts no agent', async () => {
      const t = createTicket(store, { key: 'RT-1', title: 'old' });
      setStageCurrent(store, t.id, 'fix');
      setStage(store, t.id, 'fix', { blockedKind: 'review-stalled', blockedReason: 'stalled' });
      const ctx = mkCtx(t.id);
      await buildTicketFormActions(deps)(ctx).submit({ ...edited, pullBase: true });
      expectRoundTrip(t.id);
      expect(startTicket).not.toHaveBeenCalled();
      expect(openDashboard).not.toHaveBeenCalled();
      expect(ctx.closes).toBe(0);
      expect(ctx.posted).toContainEqual({ type: 'error', message: REVIEW_STALLED_START_MESSAGE });
    });

    it('Save stores a description the user cleared in edit mode', async () => {
      const t = createTicket(store, { key: 'RT-2', title: 'old', description: 'something' });
      routeTicketFormAction({ type: 'save', ...edited, key: 'RT-2', description: '' }, buildTicketFormActions(deps)(mkCtx(t.id)));
      await settle();
      expect(getTicket(store, t.id).description).toBe('');
    });

    it('the refusal unlocks the page buttons before it reports the reason', async () => {
      const t = createTicket(store, { key: 'RT-3', title: 'old' });
      setStageCurrent(store, t.id, 'fix');
      setStage(store, t.id, 'fix', { blockedKind: 'review-stalled', blockedReason: 'stalled' });
      const ctx = mkCtx(t.id);
      await buildTicketFormActions(deps)(ctx).submit({ ...edited, pullBase: true });
      const types = ctx.posted.map((m) => m.type);
      expect(ctx.posted).toContainEqual({ type: 'busy', what: 'submit', on: false });
      expect(types.indexOf('busy')).toBeLessThan(types.indexOf('error'));
    });
  });

  // SET-54 (Q13, @ui:UI-R33): the confirmation stays on the host. The page only
  // reports that it holds edits; the host asks and only "Discard" closes.
  describe('Cancel with edits (SET-54)', () => {
    it('a clean form closes at once and never asks', async () => {
      const confirmDiscard = vi.fn(async () => true);
      deps.confirmDiscard = confirmDiscard;
      const ctx = mkCtx();
      await buildTicketFormActions(deps)(ctx).closeForm();
      expect(confirmDiscard).not.toHaveBeenCalled();
      expect(ctx.closes).toBe(1);
    });

    it('a dirty create asks "Discard this ticket?" and stays open on Cancel', async () => {
      const confirmDiscard = vi.fn(async () => false);
      deps.confirmDiscard = confirmDiscard;
      const ctx = mkCtx();
      await buildTicketFormActions(deps)(ctx).closeForm(true);
      expect(confirmDiscard).toHaveBeenCalledWith('Discard this ticket?');
      expect(ctx.closes).toBe(0);
    });

    it('a dirty edit asks "Discard the changes to this ticket?" and closes on Discard', async () => {
      const t = createTicket(store, { key: 'T-CLOSE', title: 'typed' });
      const confirmDiscard = vi.fn(async () => true);
      deps.confirmDiscard = confirmDiscard;
      const ctx = mkCtx(t.id);
      await buildTicketFormActions(deps)(ctx).closeForm(true);
      expect(confirmDiscard).toHaveBeenCalledWith('Discard the changes to this ticket?');
      expect(ctx.closes).toBe(1);
    });

    it('a missing dialog is a bug: it reports and keeps the form open', async () => {
      const ctx = mkCtx();
      await buildTicketFormActions(deps)(ctx).closeForm(true);
      expect(ctx.closes).toBe(0);
      expect(ctx.posted).toContainEqual({
        type: 'error',
        message: 'Internal: confirmDiscard dialog not injected. This is a bug — please report it.',
      });
    });
  });

  // SET-52: the fetch failure has its own message (so the page can place it
  // under Key), and a quota sentence leads with the product name, not a raw id.
  describe('failure surfaces (SET-52)', () => {
    it('fetchSource posts a fetch-error, not the page-level error', async () => {
      deps.provider = fakeProvider({
        fetchTicket: vi.fn(async () => { throw new Error('the provider returned 404 (check the list id)'); }),
      });
      const ctx = mkCtx();
      await buildTicketFormActions(deps)(ctx).fetchSource('FEAT-9999');
      expect(ctx.posted).toContainEqual({
        type: 'fetch-error',
        message: 'the provider returned 404 (check the list id)',
      });
      expect(ctx.posted.some((m) => m.type === 'error')).toBe(false);
    });

    it('a usage-limit failure shows the provider label, never the raw id', async () => {
      const t = createTicket(store, { key: 'T-QUOTA-LABEL', title: 't' });
      deps.adapter = {
        ...fakeAdapter(),
        runHeadless: async () => {
          throw new UsageLimitError(
            'claude usage limit reached — monthly quota exceeded. Pick another agent/model, retry, or dismiss.',
            { tool: 'claude', provider: 'claude' },
          );
        },
      };
      const ctx = mkCtx(t.id);
      await buildTicketFormActions(deps)(ctx).suggestSignals('fe');
      const err = ctx.posted.find((m) => m.type === 'error') as { message: string } | undefined;
      expect(err?.message).toBe(
        'Claude Code usage limit reached — monthly quota exceeded. Pick another agent/model, retry, or dismiss.',
      );
    });

    it('a usage-limit failure whose sentence does not lead with the tool is not reworded', async () => {
      const t = createTicket(store, { key: 'T-QUOTA-PREFIX', title: 't' });
      deps.adapter = {
        ...fakeAdapter(),
        runHeadless: async () => {
          throw new UsageLimitError('Rate limit hit by the proxy in front of the API.', {
            tool: 'claude',
            provider: 'claude',
          });
        },
      };
      const ctx = mkCtx(t.id);
      await buildTicketFormActions(deps)(ctx).suggestSignals('fe');
      const err = ctx.posted.find((m) => m.type === 'error') as { message: string } | undefined;
      expect(err?.message).toBe('Rate limit hit by the proxy in front of the API.');
    });

    it('a non-usage-limit failure keeps its message verbatim', async () => {
      const t = createTicket(store, { key: 'T-PLAIN-LABEL', title: 't' });
      deps.adapter = {
        ...fakeAdapter(),
        runHeadless: async () => { throw new Error('claude crashed for an unrelated reason'); },
      };
      const ctx = mkCtx(t.id);
      await buildTicketFormActions(deps)(ctx).suggestSignals('fe');
      const err = ctx.posted.find((m) => m.type === 'error') as { message: string } | undefined;
      expect(err?.message).toBe('claude crashed for an unrelated reason');
    });
  });
});
