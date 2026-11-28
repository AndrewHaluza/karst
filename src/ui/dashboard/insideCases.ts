import type { DashboardState } from './state.js';
import type { ArtifactSummary } from '../../model/artifacts.js';
import { UNREADABLE_RESULT_KIND } from '../../model/unreadableRun.js';
import { STEP_CI_AGENT, STEP_CONFLICT_AGENT, STEP_FETCH_LOG, STEP_GATES_AGAIN, STEP_RESHIP, STEP_SHIP_WAITS, DETAIL_SHIP_WAITS, autofixRow, type AutofixAttempt, type AutofixAttemptRow, type AutofixFacts, type AutofixRound, type AutofixRowView, type AutofixStepRow } from '../../model/inside/autofix.js';
import { autofixProcess } from '../../model/inside/ship.js';
import { ciNowView, type CiNowView } from '../../model/inside/ciNow.js';
import { withCiNow } from './stateInside.js';
import type { ShipRoundFacts } from './stateAutofix.js';
import type { DeliverRun } from '../../store/deliverRuns.js';
import type { ShipEvidence, ShipRepoStepEvidence } from '../../store/shipRuns.js';
import type { EvidenceRow, GraphNodeListRow, InsideProcessView, InsideStageKey, InsideStageView } from '../../model/inside/types.js';
import type { StageKey } from '../../model/types.js';
import { buildStageRail } from '../../model/stageRail.js';
import { populatedStateFor, renderFixtures, shipPreviewStateFor, withDeliverRow } from './renderFixtures.js';
import {
  buildCaseViews,
  caseCell,
  caseFinding,
  caseGate,
  caseGraphAttach,
  caseProcessRun,
  caseRound,
  caseStageRun,
  caseTime as t,
  CASE_API,
  CASE_WEB,
  type CaseFacts,
} from './insideCaseFacts.js';

/**
 * The per-stage Inside case registry (ui:VISUAL-VARIANTS): every stage ×
 * state case the Inside block can show, as one full `DashboardState`. Each
 * case becomes the dashboard variant `inside-<stage>-<id>`.
 *
 * Views come from fixed store-shaped rows run through the real reducers
 * (`insideCaseFacts.buildCaseViews`) wherever a selector exists, so a copy
 * change in `src/model/inside/*` shows in the baselines. A case marked
 * HAND-WRITTEN reuses a `renderFixtures.ts` view (no selector input exists
 * for it in this registry) and patches only the envelope.
 */

export interface InsideCase {
  readonly stage: InsideStageKey;
  readonly id: string;
  /** The ticket's current runtime stage when it differs from `stage`. */
  readonly state: () => DashboardState;
  /** Already registered as this dashboard variant (ledger-keyed); no second baseline. */
  readonly aliasOf?: string;
  /** Baselines in dark, light and high contrast, not dark only (the amber and blue states must hold in every theme). */
  readonly allThemes?: boolean;
}

/** Build a case from rows: `current` is the stage the ticket sits on. */
function fromFacts(
  stage: InsideStageKey,
  facts: CaseFacts,
  patch: (s: DashboardState) => DashboardState = (s) => s,
): () => DashboardState {
  return () => {
    const views = buildCaseViews({ ...facts, stageCurrent: facts.stageCurrent ?? (stage as StageKey) });
    const base = populatedStateFor(stage);
    const cell = facts.cells?.[stage as StageKey];
    return patch({
      ...base,
      insideViews: views,
      currentStage: cell ? caseCell(stage as StageKey, cell.status ?? 'pending', cell) : null,
    });
  };
}

/** HAND-WRITTEN: the legacy matrix view of a stage (2 repos), envelope patched. */
function legacy(stage: InsideStageKey, patch: (s: DashboardState, v: InsideStageView) => DashboardState = (s) => s): () => DashboardState {
  return () => {
    const f = renderFixtures().find((x) => x.repositoryCount === 2 && x.stage === stage);
    if (!f) throw new Error(`insideCases: no legacy ${stage} view`);
    const base = populatedStateFor(stage);
    return patch({ ...base, insideViews: { ...base.insideViews, [stage]: f.view } }, f.view);
  };
}

// ------------------------------------------------- auto-fix on the ship panel (T1004)

type AutopilotPatch = Partial<DashboardState['autopilot']>;

/**
 * HAND-WRITTEN: the legacy ship view with an Auto-fix row after the PR row (T1070). `row` is the host-built view;
 * `banner` (with `reason`) parks the ticket the way the engine does (an awaiting-merge block). The cases skip the
 * layout ledger: it only ever shrinks, and these are new dashboard routes.
 */
function autofixShip(
  row: AutofixRowView | null,
  slice: AutopilotPatch,
  park?: { readonly reason: string },
  /** T1140/T1422: GitHub CI alone waits — the header states the CI live line and the open Merge row states the step after it. */
  ciWait?: CiNowView,
): () => DashboardState {
  return legacy('ship', (s, v) => {
    const own = row ? autofixProcess(row) : undefined;
    const base = own ? v.processes.flatMap((p) => (p.id === 'merge' ? [own, p] : [p])) : v.processes;
    const processes = ciWait ? base.map((p) => (p.id === 'merge' ? openRowsNamed(p) : p)) : base;
    const cell = s.currentStage ?? caseCell('ship', 'running');
    return {
      ...s,
      autopilot: { override: 'inherit', projectDefault: true, effective: true, banner: null, roundActive: row?.state === 'running', roundRunning: row?.state === 'running', ...slice },
      insideViews: { ...s.insideViews, ship: withCiNow({ ...v, processes }, ciWait, row?.state === 'pending') },
      currentStage: park
        ? { ...cell, blocked: { kind: 'awaiting-merge', reason: park.reason, at: t(30), resumable: false } }
        : cell,
    } as DashboardState;
  });
}

/**
 * The hand-written ship view labels its PR rows `open`/`conflict`; production names the repository (`api · open`),
 * the label `withCiNow` keys the CI suffix on (T1422). Rename the open row from its own detail (`api #121 · …`) and
 * read the row as running, as an unfinished CI makes it (T1140).
 */
function openRowsNamed(process: InsideProcessView): InsideProcessView {
  if (process.evidence?.kind !== 'rows') return { ...process, status: 'run' as const };
  return {
    ...process,
    status: 'run' as const,
    evidence: {
      ...process.evidence,
      rows: process.evidence.rows.map((row): EvidenceRow => {
        const name = row.label === 'open' ? row.detail?.split(' ')[0] : undefined;
        return name ? { ...row, label: `${name} · open` } : row;
      }),
    },
  };
}

const attempt = (kind: 'ci' | 'conflicts', n: number, max: number, at: string): AutofixAttemptRow => ({
  label: `round ${n}`,
  detail: `${kind === 'ci' ? 'CI' : 'conflict'} round ${n} of ${max} ran`,
  result: 'ran',
  at,
});
const failed = (a: AutofixAttemptRow): AutofixAttemptRow => ({ ...a, detail: 'CI lint still fails', result: 'fails' });

const RUNNING_CONFLICT: AutofixRowView = {
  state: 'running', message: 'conflict on web #421 · round 1 of 2', attempts: [],
  steps: [{ label: STEP_CONFLICT_AGENT, detail: 'round 1', status: 'run', stopAfter: true }], stopAfterRequested: false,
};
const CI_ATTEMPT_1 = attempt('ci', 1, 3, t(40));
const RUNNING_CI: AutofixRowView = {
  state: 'running', message: 'CI lint on api #88 · round 2 of 3', attempts: [CI_ATTEMPT_1],
  steps: [
    { label: STEP_FETCH_LOG, detail: 'gh · lint', status: 'pass' },
    { label: STEP_CI_AGENT, detail: 'round 2', status: 'run', stopAfter: true },
  ],
  stopAfterRequested: false,
};
/** T1193: the agent fired the impl marker; the gates run again and karst re-ships next (@arch:AP-06). */
const gatesAgain = (word: 'UAT' | 'Review', reship: AutofixStepRow): AutofixRowView => ({
  ...RUNNING_CI,
  steps: [
    { label: STEP_FETCH_LOG, detail: 'gh · lint', status: 'pass' },
    { label: STEP_CI_AGENT, detail: 'round 2', status: 'pass' },
    { label: STEP_GATES_AGAIN, detail: word, status: 'run', stopAfter: true },
    reship,
  ],
});
const RESHIP: AutofixStepRow = { label: STEP_RESHIP, detail: 'to api #88', status: 'pending' };
const PARKED = { attempts: [] as readonly AutofixAttemptRow[], steps: [] as readonly never[], stopAfterRequested: false };

// -------------------------------------------- Ship rounds (T1410, T1365)

/** One `Autopilot: <kind> round n/m` note at a fixture time. */
const shipNote = (kind: AutofixAttempt['kind'], n: number, max: number, at: string): AutofixAttempt => ({ kind, n, max, at });

/** A CI round running now, as the engine's resolved reading holds it. */
const liveCi = (used: number, max: number): AutofixRound => ({ kind: 'ci', repo: CASE_API, pr: 88, check: 'lint', used, max });

/** The Auto-fix row the real reducer builds from the notes, round and park. */
const shipAutofix = (
  attempts: readonly AutofixAttempt[],
  round: AutofixRound | null,
  reason: string | null = null,
): AutofixRowView | null =>
  autofixRow({
    override: 'inherit', projectDefault: true, effective: true, reason, round,
    stopAfter: false, unknownCi: [], pendingCi: [], target: null, attempts,
  } satisfies AutofixFacts);

/** One recorded push step (the durable `ship_repo_steps` row). */
const casePushStep = (over: Partial<ShipRepoStepEvidence> & Pick<ShipRepoStepEvidence, 'startedAt'>): ShipRepoStepEvidence => ({
  id: 1, shipRunId: 1, repo: CASE_API, step: 'push', status: 'passed', detail: '1 commit',
  prNumber: 88, existedBeforeShip: true, processRunId: null, operationIntentId: null,
  endedAt: t(46), hasIntent: true, number: 88, ...over,
});

/** A ship evidence shell holding one recorded step for the api repo. */
const caseShipEvidence = (step: ShipRepoStepEvidence): ShipEvidence => ({
  run: undefined,
  repos: { [CASE_API]: { steps: { push: step }, commits: [], intents: {} } },
});

/** One auto-deliver run (a later push the round window can hold). */
const caseDeliverRun = (over: Partial<DeliverRun> & Pick<DeliverRun, 'id' | 'startedAt'>): DeliverRun => ({
  ticketId: 1, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', gates: ['unit'],
  currentGate: null, finished: 1, state: 'passed', kind: 'auto', endedAt: t(56), ...over,
});

/** The Ship round facts shared by the T1410 cases. */
const shipRoundFacts = (
  attempts: readonly AutofixAttempt[],
  liveRound: AutofixRound | null,
  deliverRuns: readonly DeliverRun[] = [],
  spent: ShipRoundFacts['spent'] = null,
): ShipRoundFacts => ({ attempts, liveRound, spent, deliverRuns });


// ----------------------------------------------------------- gate-stage rows

const FAILED_GATE = { gateName: 'test (web)', exitCode: 1, summary: '3 tests failed in override.test.ts' } as const;

type Gate = 'uat' | 'review';

/** Round 1 failed (stage run 1); round 2 passed (run 2) or is live (no rows yet). */
function loopFacts(stage: Gate, round2: 'live' | 'passed' | 'failed', extra: Partial<CaseFacts> = {}): CaseFacts {
  const source = stage === 'review' ? ('review' as const) : ('uat' as const);
  const status = round2 === 'live' ? 'running' : round2 === 'passed' ? 'passed' : 'failed';
  const gates = [
    caseGate({ id: 1, stageKey: stage, stageRunId: 1, runAt: t(10), ...FAILED_GATE }),
    ...(round2 === 'live'
      ? []
      : [
          caseGate({
            id: 2,
            stageKey: stage,
            stageRunId: 2,
            runAt: t(35),
            gateName: 'test (web)',
            exitCode: round2 === 'passed' ? 0 : 1,
            summary: round2 === 'passed' ? null : FAILED_GATE.summary,
          }),
        ]),
  ];
  return {
    cells: { [stage]: { status, startedAt: t(33), ...(round2 === 'live' ? {} : { endedAt: t(40) }) } },
    gateRuns: gates,
    stageRuns: [
      caseStageRun({ id: 1, stageKey: stage, runAt: t(10), startedAt: t(10), endedAt: t(20) }),
      caseStageRun({
        id: 2,
        stageKey: stage,
        runAt: t(35),
        startedAt: t(34),
        status: round2 === 'live' ? 'running' : 'finished',
        endedAt: round2 === 'live' ? null : t(40),
      }),
    ],
    rounds: [
      caseRound({
        id: 1,
        sourceStage: source,
        round: 1,
        sourceStageRunId: 1,
        status: round2 === 'live' ? 'fixing' : 'passed',
        endedAt: round2 === 'live' ? null : t(30),
      }),
    ],
    ...extra,
  };
}

/** Three rounds, all spent: the third gate batch fails and the fix budget is gone. */
function exhaustedFacts(stage: Gate): CaseFacts {
  const run = (n: number) => caseStageRun({ id: n, stageKey: stage, runAt: t(10 * n), startedAt: t(10 * n), endedAt: t(10 * n + 5) });
  return {
    cells: { [stage]: { status: 'failed', startedAt: t(30), endedAt: t(36) } },
    gateRuns: [1, 2, 3].map((n) => caseGate({ id: n, stageKey: stage, stageRunId: n, runAt: t(10 * n), ...FAILED_GATE })),
    stageRuns: [run(1), run(2), run(3)],
    rounds: [1, 2, 3].map((n) =>
      caseRound({
        id: n,
        sourceStage: stage,
        round: n,
        sourceStageRunId: n,
        status: n === 3 ? 'exhausted' : 'failed',
      }),
    ),
  };
}

const uatTesterRun = (over: Parameters<typeof caseProcessRun>[0] extends infer P ? Partial<P> : never = {}) =>
  caseProcessRun({ id: 11, stageKey: 'uat', processId: 'tester', ...over });

/** T1393: enough realistic UAT gates to pass the 8-row cap (11 hides 3, 9 hides 1: 1 and 2 hidden rows show all). */
const CAPPED_GATE_NAMES = ['unit', 'integration', 'visual', 'docs', 'docs-gate', 'docs-graph', 'typecheck', 'layer-rules', 'lint-react', 'build', 'sast'] as const;
const cappedGateRuns = (count: number) =>
  CAPPED_GATE_NAMES.slice(0, count).map((gateName, i) =>
    caseGate({ id: i + 1, stageKey: 'uat', gateName, exitCode: 0 }),
  );
const reviewRun = (over: Parameters<typeof caseProcessRun>[0] extends infer P ? Partial<P> : never = {}) =>
  caseProcessRun({ id: 21, stageKey: 'review', processId: 'review', agentName: 'reviewer', ...over });

const BLOCKING = [
  caseFinding({ id: 1, severity: 'high', title: 'Override applied before the base ref resolves', processRunId: 21 }),
  caseFinding({ id: 2, severity: 'critical', title: 'Picker crashes on an empty candidate list', file: 'src/picker/list.ts', line: 7, processRunId: 21 }),
];
const MULTI_REPO = [
  ...BLOCKING,
  caseFinding({ id: 3, severity: 'high', title: 'API resolver ignores the override', repo: CASE_API, file: 'src/resolve.ts', line: 90, processRunId: 21 }),
];

/** T1321 DB-5: the review card of an unreadable answer: `Unknown`, never `Failed`, with the host's own sentence. */
function unreadableReviewArtifact(): ArtifactSummary {
  return {
    id: 'review',
    stage: 'review',
    kind: 'review',
    title: 'Review',
    scope: null,
    summary: 'output unreadable',
    status: 'unknown',
    freshness: 'current',
    origin: { kind: 'karst', core: null },
    versionCount: 1,
    currentVersionLabel: 'v1',
    createdAt: null,
    metrics: [],
    gates: [],
    findings: [],
    prs: [],
    commits: [],
    tasks: [],
    resources: [],
    detail: null,
    agentConsole: 'review',
  };
}

/** A usage-limit park on a gate stage (V82): non-resumable, the banner carries the actions. */
const USAGE_PARK = {
  kind: 'usage-limit' as const,
  reason: 'anthropic: monthly quota exceeded',
  at: t(25),
  resumable: false,
};

const fixParkPatch = (fixPark: NonNullable<DashboardState['fixPark']>) => (s: DashboardState): DashboardState => ({ ...s, fixPark });

const parkPatch = (blocked: NonNullable<DashboardState['currentStage']>['blocked']) => (s: DashboardState): DashboardState => ({
  ...s,
  currentStage: s.currentStage ? { ...s.currentStage, blocked } : s.currentStage,
});


// ------------------------------------------------- long-text and menu cases (T1039)

const LONG_WORDS = 'overlong-repository-identifier-without-any-break-opportunity-' + 'x'.repeat(40);
const LONG_SENTENCE =
  'The resolver applied the override before the base ref was known, so the picker showed a stale branch for every repository in the ticket';
const LONG_KEYS = new Set(['repo', 'repoDisplay', 'summary', 'message', 'detail', 'note', 'title', 'reason', 'label']);

/** Deep copy of a view where every long-text key carries a long unbroken string, so a clipped cell shows. */
function lengthen<T>(value: T, key = ''): T {
  if (typeof value === 'string') return (LONG_KEYS.has(key) && value ? `${value} ${key === 'repo' || key === 'repoDisplay' ? LONG_WORDS : LONG_SENTENCE}` : value) as T;
  if (Array.isArray(value)) return value.map((v) => lengthen(v, key)) as unknown as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, lengthen(v, k)])) as T;
  }
  return value;
}

const longViewPatch = (stage: InsideStageKey) => (s: DashboardState): DashboardState => {
  const base = s.insideViews[stage];
  // The stage's display title is a short constant (`Implementation`, `UAT`): DB-13 renders it in the heading, so the
  // long-content cases keep it as it is and lengthen only the content cells.
  const lengthened = lengthen(base);
  return { ...s, insideViews: { ...s.insideViews, [stage]: { ...lengthened, title: base.title } } };
};

/** The stage menu offers actions: Retry only, or Retry plus Send back (UI brief states). */
const menuPatch = (sendBack: boolean) => (s: DashboardState): DashboardState => ({
  ...s,
  rerunGate: { available: true, stage: 'review' } as DashboardState['rerunGate'],
  sendBack: sendBack ? ({ available: true, stage: 'review' } as DashboardState['sendBack']) : s.sendBack,
});

/** HAND-WRITTEN: twelve round tabs and a long caption in the tab row (the model caps real attempts lower); the round row must wrap, not clip. */
const manyRoundsPatch = (count: number, caption: string, note?: string) => (s: DashboardState): DashboardState => {
  const view = s.insideViews.review;
  const base = view.attempts?.[0];
  if (!base) throw new Error('insideCases: no review attempt to repeat');
  const attempts = Array.from({ length: count }, (_, i) => ({ ...base, key: `sr:${i + 1}` as typeof base.key, label: `R${i + 1}`, round: i + 1, latest: i === count - 1 }));
  // The base view's own caption/warning describe ITS selected attempt, not the
  // hand-written series here, so both are replaced rather than merged.
  const { attemptCaption: _caption, attemptNote: _note, ...rest } = view;
  return {
    ...s,
    insideViews: {
      ...s.insideViews,
      review: {
        ...rest,
        attempts,
        selectedAttempt: attempts[count - 1]!.key,
        attemptCaption: caption,
        ...(note ? { attemptNote: note } : {}),
      },
    },
  };
};

const LONG_GATE = caseGate({ id: 1, stageKey: 'review', gateName: `test (${LONG_WORDS})`, exitCode: 1, summary: LONG_SENTENCE });
const LONG_FINDING = caseFinding({ id: 1, severity: 'high', title: `${LONG_SENTENCE} ${LONG_WORDS}`, processRunId: 21 });

/** HAND-WRITTEN: one graph node whose reason, identity and outcome are long, with its age and visit facts beside them. */
const longGraphNodePatch = (s: DashboardState): DashboardState => {
  const view = s.insideViews.impl;
  const node = {
    entry: 'node' as const,
    nodeRunId: 7,
    nodeId: `worker-${LONG_WORDS}`,
    nodeKind: 'worker',
    status: 'blocked',
    displayStatus: 'fail' as const,
    identity: `claude · claude-opus-4-1 · high · ${LONG_WORDS}`,
    visit: 'visit 3/40',
    age: 'ran 3m',
    outcome: LONG_SENTENCE,
    reason: `${LONG_SENTENCE} ${LONG_WORDS}`,
  } as unknown as GraphNodeListRow;
  const graph: InsideProcessView = {
    id: 'graph',
    kind: 'graph',
    label: 'Implementation graph',
    status: 'fail',
    evidence: {
      kind: 'rows',
      // The run header leads the ledger: its long detail wraps to row 2 at the narrow tiers.
      rows: [{ label: 'run 1', detail: `Blocked · ${LONG_WORDS} · rev 1 (aa5fe61e0657) · started 22m ago · 0 of 3 nodes running`, status: 'wait' }],
      leadRows: 1,
      nodes: [node],
    },
  } as InsideProcessView;
  const processes = [...view.processes, graph];
  return { ...s, insideViews: { ...s.insideViews, impl: { ...view, processes } } };
};

// ------------------------------------------------- dynamic graph cases (T1361)

type GraphFacts = NonNullable<CaseFacts['graphInside']>;

/**
 * The planner + worker rows every graph case shares. All fields are store-shaped
 * rows, so the projection words and orders them exactly as production does.
 */
const graphRunningFacts: GraphFacts = {
  enabled: true,
  graphRun: {
    id: 101,
    runNumber: 1,
    status: 'running',
    approachId: 'graph-engineering',
    stageAttempt: 1,
    createdAt: t(10),
  },
  tokens: { total: 18_400, cacheRead: 6_200 },
  revision: {
    revisionNumber: 1,
    status: 'active',
    fingerprint: 'aa5fe61e0657b90c',
    plannerArtifactSnapshotId: 'snap-1',
  },
  execution: { maxParallel: 2, maxNodeRuns: 20 },
  plannerRuns: [
    {
      plannerRunNumber: 1,
      plannerRunId: 1,
      kind: 'bootstrap',
      status: 'submitted',
      compileAttempt: 1,
      reason: null,
      startedAt: t(10),
      submittedAt: t(12),
      endedAt: t(12),
      graphSnapshotId: 'snap-1',
    },
  ],
  nodeRuns: [
    {
      nodeRunId: 10,
      nodeId: 'spec-api',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 1,
      status: 'completed',
      outcome: 'complete',
      reason: null,
      provider: 'claude',
      model: 'claude-sonnet-5',
      effort: 'low',
      profile: 'worker',
      launchAttempt: 1,
      startedAt: t(13),
      endedAt: t(20),
      // T1418: the details card's Tokens fact — measured spend, summed per node run by the host as in production.
      tokens: { input: 4_200, output: 900, cacheRead: 1_800, cacheWrite: 400, total: 7_300 },
    },
    {
      nodeRunId: 11,
      nodeId: 'build-ui',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 2,
      status: 'running',
      outcome: null,
      reason: null,
      provider: 'claude',
      model: 'claude-opus-5',
      effort: 'high',
      profile: 'expert',
      launchAttempt: 1,
      startedAt: t(21),
      endedAt: null,
      tokens: { input: 3_100, output: 640, cacheRead: 1_200, cacheWrite: 0, total: 4_940 },
    },
  ],
  overrides: [{ revisionId: 1, nodeId: 'build-ui', kinds: ['model', 'effort'] }],
  deferrals: [
    {
      nodeId: 'verify-e2e',
      reason: 'waiting for maxParallel slot (2 of 2 active)',
      waitSince: t(22),
    },
  ],
  artifacts: [
    {
      artifactId: 'plan-rationale',
      byteSize: 4300,
      mediaType: 'text/markdown',
      createdAt: t(12),
      producerPlannerRunNumber: 1,
    },
    {
      artifactId: 'api-contract',
      byteSize: 2860,
      mediaType: 'application/json',
      createdAt: t(20),
      producerNodeRunId: 10,
    },
    {
      artifactId: 'schema-diff',
      byteSize: 1420,
      mediaType: 'text/plain',
      createdAt: t(20),
      producerNodeRunId: 10,
    },
  ],
  diagnostics: [],
  liveSessions: [{ kind: 'node', runId: 11 }],
  attach: caseGraphAttach,
  topology: {
    // T1418: the authored title (`label`) and instructions artifact (`task`) ride the topology so the real
    // `nodeCardView` words the card's title and Task fact; the webview never invents either.
    nodes: [
      { id: 'spec-api', label: 'Specify the API', task: 'spec-api-task' },
      { id: 'build-ui', label: 'Build the UI', task: 'build-ui-task' },
      { id: 'verify-e2e', label: 'Verify end to end', task: 'verify-e2e-task' },
      { id: 'join-impl', label: 'Join the implementation', task: 'join-impl-task' },
    ],
    edges: [
      { from: 'spec-api', to: 'build-ui' },
      { from: 'spec-api', to: 'verify-e2e' },
      { from: 'build-ui', to: 'join-impl' },
      { from: 'verify-e2e', to: 'join-impl' },
    ],
  },
};

/**
 * A long, fan-out/fan-in chain: the DAG strip keeps the planner plus depth
 * 0..10 (12 columns) and drops the two depth-11 tails into `+2 more`.
 */
const DAG_CHAIN = Array.from({ length: 8 }, (_, i) => `step-${i + 4}`);

const graphDagFacts: GraphFacts = {
  enabled: true,
  graphRun: {
    id: 103,
    runNumber: 1,
    status: 'running',
    approachId: 'graph-engineering',
    stageAttempt: 1,
    createdAt: t(10),
  },
  tokens: { total: 41_200, cacheRead: 12_800 },
  revision: {
    revisionNumber: 1,
    status: 'active',
    fingerprint: 'aa5fe61e0657b90c',
    plannerArtifactSnapshotId: 'snap-1',
  },
  execution: { maxParallel: 3, maxNodeRuns: 20 },
  plannerRuns: [
    {
      plannerRunNumber: 1,
      plannerRunId: 1,
      kind: 'bootstrap',
      status: 'submitted',
      compileAttempt: 1,
      reason: null,
      startedAt: t(10),
      submittedAt: t(12),
      endedAt: t(12),
      graphSnapshotId: 'snap-1',
    },
  ],
  nodeRuns: [
    {
      nodeRunId: 30,
      nodeId: 'spec-api',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 1,
      status: 'completed',
      outcome: 'complete',
      reason: null,
      provider: 'claude',
      model: 'claude-sonnet-5',
      effort: 'low',
      profile: 'worker',
      launchAttempt: 1,
      startedAt: t(13),
      endedAt: t(16),
      // T1418: the first chip's card carries every fact, Tokens included (the host sums the run's spend).
      tokens: { input: 3_800, output: 820, cacheRead: 1_500, cacheWrite: 200, total: 6_320 },
    },
    {
      nodeRunId: 31,
      nodeId: 'build-ui',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 1,
      status: 'running',
      outcome: null,
      reason: null,
      provider: 'claude',
      model: 'claude-opus-5',
      effort: 'high',
      profile: 'expert',
      launchAttempt: 1,
      startedAt: t(17),
      endedAt: null,
    },
    {
      nodeRunId: 32,
      nodeId: 'build-api',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 1,
      status: 'completed',
      outcome: 'complete',
      reason: null,
      provider: 'claude',
      model: 'claude-sonnet-5',
      effort: 'low',
      profile: 'worker',
      launchAttempt: 1,
      startedAt: t(17),
      endedAt: t(20),
    },
  ],
  overrides: [],
  deferrals: [
    {
      nodeId: 'verify-e2e',
      reason: 'waiting for maxParallel slot (3 of 3 active)',
      waitSince: t(21),
    },
  ],
  artifacts: [
    // T1418: the first chip's card has an Output fact; the real nesting attributes it to node run 30.
    {
      artifactId: 'api-contract',
      byteSize: 2860,
      mediaType: 'application/json',
      createdAt: t(16),
      producerNodeRunId: 30,
    },
  ],
  diagnostics: [],
  liveSessions: [{ kind: 'node', runId: 31 }],
  attach: caseGraphAttach,
  topology: {
    nodes: [
      { id: 'spec-api', label: 'Specify the API', task: 'spec-api-task' },
      { id: 'build-ui', label: 'Build the UI', task: 'build-ui-task' },
      { id: 'build-api', label: 'Build the API', task: 'build-api-task' },
      { id: 'verify-e2e', label: 'Verify end to end', task: 'verify-e2e-task' },
      { id: 'join-build', label: 'Join the builds', task: 'join-build-task' },
      ...DAG_CHAIN.map((id) => ({ id })),
      { id: 'tail-a' },
      { id: 'tail-b' },
    ],
    edges: [
      { from: 'spec-api', to: 'build-ui' },
      { from: 'spec-api', to: 'build-api' },
      { from: 'spec-api', to: 'verify-e2e' },
      { from: 'build-ui', to: 'join-build' },
      { from: 'build-api', to: 'join-build' },
      { from: 'join-build', to: 'step-4' },
      ...DAG_CHAIN.slice(0, -1).map((from, i) => ({ from, to: DAG_CHAIN[i + 1]! })),
      { from: 'step-11', to: 'tail-a' },
      { from: 'step-11', to: 'tail-b' },
    ],
  },
};

/** T1361: the graph block the impl cell carries when a node blocks the run. */
const GRAPH_FAILED_BLOCKED = {
  kind: 'approach-graph-failed' as const,
  reason: 'approach-graph-failed: node build-api blocked after compile failure (graph run 102)',
  at: t(25),
  resumable: true,
};

const graphFailedFacts: GraphFacts = {
  enabled: true,
  graphRun: {
    id: 102,
    runNumber: 1,
    status: 'blocked',
    approachId: 'graph-engineering',
    stageAttempt: 1,
    createdAt: t(10),
    blockedReason: 'node build-api blocked after compile failure',
  },
  revision: {
    revisionNumber: 1,
    status: 'active',
    fingerprint: 'aa5fe61e0657b90c',
    plannerArtifactSnapshotId: 'snap-1',
  },
  execution: { maxParallel: 2, maxNodeRuns: 20 },
  plannerRuns: [
    {
      plannerRunNumber: 1,
      plannerRunId: 1,
      kind: 'bootstrap',
      status: 'submitted',
      compileAttempt: 1,
      reason: null,
      startedAt: t(10),
      submittedAt: t(12),
      endedAt: t(12),
      graphSnapshotId: 'snap-1',
    },
  ],
  nodeRuns: [
    {
      nodeRunId: 20,
      nodeId: 'spec-api',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 1,
      status: 'completed',
      outcome: 'complete',
      reason: null,
      provider: 'claude',
      model: 'claude-sonnet-5',
      effort: 'low',
      profile: 'worker',
      launchAttempt: 1,
      startedAt: t(13),
      endedAt: t(17),
      tokens: { input: 2_900, output: 560, cacheRead: 900, cacheWrite: 0, total: 4_360 },
    },
    {
      nodeRunId: 21,
      nodeId: 'build-api',
      nodeKind: 'agent',
      revisionId: 1,
      visitNumber: 2,
      status: 'blocked',
      outcome: 'blocked',
      reason: 'TypeScript compile failed in src/api/routes.ts (2 errors)',
      provider: 'claude',
      model: 'claude-sonnet-5',
      effort: 'low',
      profile: 'worker',
      launchAttempt: 1,
      startedAt: t(18),
      endedAt: t(25),
      tokens: { input: 3_400, output: 700, cacheRead: 1_100, cacheWrite: 150, total: 5_350 },
    },
  ],
  overrides: [],
  deferrals: [],
  artifacts: [],
  diagnostics: [{ code: 'node-blocked', where: 'build-api', message: 'worker reported blocked outcome' }],
  liveSessions: [],
  attach: caseGraphAttach,
  topology: {
    nodes: [
      { id: 'spec-api', label: 'Specify the API', task: 'spec-api-task' },
      { id: 'build-api', label: 'Build the API', task: 'build-api-task' },
    ],
    edges: [{ from: 'spec-api', to: 'build-api' }],
  },
};

/**
 * T1361: the parked graph's impl cell + needs-you rail. The patch mirrors the
 * production rail wording for `approach-graph-failed` (`src/model/railNeeds.ts`).
 */
const graphFailedPatch = (s: DashboardState): DashboardState => {
  const implCell = s.currentStage ?? caseCell('impl', 'running', { blocked: GRAPH_FAILED_BLOCKED });
  const stepper = s.stepper.map((cell) => (cell.stageKey === 'impl' ? implCell : cell));
  return {
    ...s,
    stepper,
    rail: buildStageRail(stepper, stepper, {
      current: 'impl',
      needsUser: true,
      needs: { detail: 'the graph needs a recovery decision', action: 'Open graph', cta: { kind: 'graph-panel' } },
    }),
  };
};

// ------------------------------------------------------------------- registry

export const INSIDE_CASES: readonly InsideCase[] = [
  // scope
  { stage: 'scope', id: 'pending', state: fromFacts('scope', {}) },
  { stage: 'scope', id: 'running', state: fromFacts('scope', { cells: { scope: { status: 'running' } } }) },
  { stage: 'scope', id: 'passed', state: fromFacts('scope', { cells: { scope: { status: 'passed' } } }) },
  {
    stage: 'scope',
    id: 'needs-you',
    state: fromFacts('scope', { cells: { scope: { status: 'running' } } }, (s) => ({ ...s, agentState: 'waiting' })),
  },

  // impl — HAND-WRITTEN session timeline (no store timeline rows in this registry)
  { stage: 'impl', id: 'pending', state: fromFacts('impl', {}) },
  { stage: 'impl', id: 'running', state: legacy('impl') },
  {
    stage: 'impl',
    id: 'interrupted',
    state: legacy('impl', (s) => ({ ...s, agentState: 'interrupted' })),
  },
  {
    stage: 'impl',
    id: 'fix-pending-delivery',
    state: legacy('impl', (s, v) => ({
      ...s,
      insideViews: {
        ...s.insideViews,
        impl: { ...v, live: { label: 'Fix brief not yet delivered to the session', status: 'wait' } as InsideStageView['live'] },
      },
    })),
  },
  { stage: 'impl', id: 'graph-long-reason', state: legacy('impl', (s) => longGraphNodePatch(s)) },
  // T1361 (@ui:VISUAL-VARIANTS): reducer-built Dynamic Graph states — multi-node ledger, the DAG strip, a failed park.
  {
    stage: 'impl',
    id: 'graph-running',
    allThemes: true,
    state: fromFacts('impl', {
      cells: { scope: { status: 'passed' }, impl: { status: 'running', startedAt: t(10) } },
      graphInside: graphRunningFacts,
    }),
  },
  {
    stage: 'impl',
    id: 'graph-dag',
    state: fromFacts('impl', {
      cells: { scope: { status: 'passed' }, impl: { status: 'running', startedAt: t(10) } },
      graphInside: graphDagFacts,
    }),
  },
  {
    stage: 'impl',
    id: 'graph-failed',
    state: fromFacts(
      'impl',
      {
        cells: {
          scope: { status: 'passed' },
          impl: { status: 'running', startedAt: t(10), blocked: GRAPH_FAILED_BLOCKED },
        },
        graphInside: graphFailedFacts,
      },
      graphFailedPatch,
    ),
  },
  { stage: 'impl', id: 'passed', state: fromFacts('impl', { cells: { impl: { status: 'passed' } } }) },
  {
    // A session with more rows than the timeline limit: the host ships the production '+N more' row (`role: 'event'` + action).
    stage: 'impl',
    id: 'bounded-timeline',
    // A new route would add the shared rail and PR-row layout findings to the ledger as NEW; the screenshot still records.
    state: legacy('impl', (s, v) => {
      const session = v.processes.find((p) => p.id === 'session');
      if (!session) throw new Error('insideCases: no legacy impl session row');
      const rails = Array.from({ length: 20 }, (_, i) => ({ status: 'pass', label: `step ${i + 1}`, detail: 'done', time: `09:${String(10 + i).padStart(2, '0')}` }));
      const more = {
        status: 'note',
        label: 'more',
        detail: '+7 more',
        role: 'event',
        action: { actionId: 'case:open-full-evidence', kind: 'open-full-evidence', label: 'Show 7 more' },
      };
      const evidence = { kind: 'timeline', rows: [...rails, more] } as unknown as typeof session.evidence;
      const processes = v.processes.map((p) => (p === session ? { ...p, evidence } : p));
      return { ...s, insideViews: { ...s.insideViews, impl: { ...v, processes } } };
    }),
  },

  // uat
  { stage: 'uat', id: 'pending', state: fromFacts('uat', {}) },
  {
    stage: 'uat',
    id: 'services-booting',
    state: fromFacts('uat', {
      cells: { uat: { status: 'running' } },
      services: [{ service: 'web', status: 'stopped', host: null, port: null, startedAt: null }],
    }),
  },
  {
    stage: 'uat',
    id: 'running',
    state: fromFacts('uat', {
      cells: { uat: { status: 'running' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 })],
      processRuns: [uatTesterRun({ status: 'running', endedAt: null })],
      services: [{ service: 'web', status: 'running', host: 'localhost', port: 5173, startedAt: null }],
    }),
  },
  {
    stage: 'uat',
    id: 'gates-skip-reasons',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: [
        caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 }),
        caseGate({ id: 2, stageKey: 'uat', gateName: 'visual (web)', exitCode: null, skipped: true, skipReason: 'no-ui-change', startedAt: null, endedAt: null }),
        caseGate({ id: 3, stageKey: 'uat', gateName: 'e2e (web)', exitCode: null, skipped: true, skipReason: 'ticket', startedAt: null, endedAt: null }),
      ],
      processRuns: [uatTesterRun()],
    }),
  },
  {
    // T1293: two lanes at once. The e2e gate waits for a slot (amber, no timer); the test gate runs in the other lane.
    stage: 'uat',
    id: 'gates-wait-and-run',
    state: fromFacts('uat', {
      cells: { uat: { status: 'running' } },
      resolvedGates: { uat: [{ name: 'test', disabled: false }, { name: 'e2e', disabled: false }], review: [] },
      liveGates: {
        uat: {
          test: { kind: 'run', since: t(57) },
          e2e: { kind: 'wait', wait: { kind: 'gate', held: 2, limit: 2 } },
        },
      },
    }),
  },
  {
    stage: 'uat',
    id: 'passed',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 })],
      processRuns: [uatTesterRun()],
    }),
  },
  {
    // T1393: 11 gates -> 8 rows + "Show 3 more" (the collapsed baseline).
    stage: 'uat',
    id: 'gates-capped-collapsed',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: cappedGateRuns(11),
      processRuns: [uatTesterRun()],
    }),
  },
  {
    // T1393: the same 11 gates after the toggle -> all 11 rows + "Show fewer".
    stage: 'uat',
    id: 'gates-capped-expanded',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: cappedGateRuns(11),
      processRuns: [uatTesterRun()],
    }),
  },
  {
    // T1393: 9 gates hide only 1 row, so SHOW_ALL_BELOW shows all 9 and no toggle renders.
    stage: 'uat',
    id: 'gates-nine',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: cappedGateRuns(9),
      processRuns: [uatTesterRun()],
    }),
  },
  {
    // T1041: a running tester run has no ledger row yet, so the pill states why.
    stage: 'uat',
    id: 'tokens-pending',
    state: fromFacts('uat', {
      cells: { uat: { status: 'running' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 })],
      processRuns: [uatTesterRun({ status: 'running', endedAt: null })],
      tokensForRuns: () => ({ total: 0, pending: true }),
    }),
  },
  {
    // T1041: a finished run whose rows are all estimates shows the marked estimate.
    stage: 'uat',
    id: 'tokens-estimate',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 })],
      processRuns: [uatTesterRun()],
      tokensForRuns: () => ({ total: 0, cacheRead: 0, estimatedCalls: 2, estimatedTotal: 3700 }),
    }),
  },
  { stage: 'uat', id: 'fix-running', state: fromFacts('uat', loopFacts('uat', 'live')) },
  {
    // T938: round 2 is the recovery revalidation, so its gates carry the "why they re-ran" caption.
    stage: 'uat',
    id: 'gates-revalidation',
    state: fromFacts('uat', {
      ...loopFacts('uat', 'passed'),
      rounds: [caseRound({ id: 1, sourceStage: 'uat', round: 1, sourceStageRunId: 1, uatRevalidationStageRunId: 2, endedAt: t(30) })],
    }),
  },
  { stage: 'uat', id: 'passed-round-2', state: fromFacts('uat', loopFacts('uat', 'passed')) },
  {
    stage: 'uat',
    id: 'older-round',
    state: fromFacts('uat', loopFacts('uat', 'passed', { attemptSelection: { uat: 'sr:1' } })),
  },
  { stage: 'uat', id: 'exhausted', state: fromFacts('uat', exhaustedFacts('uat')) },
  {
    stage: 'uat',
    id: 'boot-failed',
    state: fromFacts(
      'uat',
      {
        cells: { uat: { status: 'running', startedAt: t(20) } },
        services: [{ service: 'web', status: 'failed', host: null, port: null, reason: 'nothing listening on :5173 after 30s', startedAt: t(21) }],
      },
      parkPatch({ kind: 'boot-failed', reason: 'nothing listening on :5173 after 30s', at: t(25), resumable: true }),
    ),
  },
  {
    stage: 'uat',
    id: 'usage-limit',
    state: fromFacts('uat', { cells: { uat: { status: 'running' } }, processRuns: [uatTesterRun({ status: 'running', endedAt: null })] }, parkPatch(USAGE_PARK)),
  },
  {
    // T861: the Tester observed nothing — coverage SKIPPED, no observation.
    stage: 'uat',
    id: 'tester-skipped',
    state: fromFacts('uat', {
      cells: { uat: { status: 'passed' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 })],
      processRuns: [uatTesterRun({ resultKind: 'skipped' })],
      findings: [caseFinding({ id: 4, severity: 'info', title: 'COVERAGE (reported): SKIPPED — uat:host probe not run; unit tests only', processRunId: 11 })],
    }),
  },
  {
    // T861: `onSkip: reask-then-park` parked UAT; the banner offers Re-run tester / Accept skip.
    stage: 'uat',
    id: 'tester-skipped-blocked',
    state: fromFacts(
      'uat',
      { cells: { uat: { status: 'running' } }, gateRuns: [caseGate({ id: 1, stageKey: 'uat', gateName: 'test (web)', exitCode: 0 })], processRuns: [uatTesterRun({ resultKind: 'skipped' })] },
      parkPatch({ kind: 'tester-skipped', reason: 'tester observed nothing — uat:host probe not run; unit tests only', at: t(25), resumable: false }),
    ),
  },
  // A parked fix round (@arch:AC-66): the banner offers Retry gate and Accept and continue.
  {
    stage: 'uat',
    id: 'fix-parked-gate',
    state: fromFacts('uat', loopFacts('uat', 'failed', { stageCurrent: 'fix' }), fixParkPatch({
      sourceStage: 'uat',
      trigger: 'gate-failure',
      reason: 'the agent found no change to make, and the re-run of the failed gates did not close the round — test (web) exited 1. A code change from this session cannot fix this failure.',
      items: ['test (web)', 'visual (web)'],
    })),
  },
  {
    stage: 'uat',
    id: 'fix-parked-tester',
    state: fromFacts('uat', loopFacts('uat', 'failed', { stageCurrent: 'fix' }), fixParkPatch({
      sourceStage: 'uat',
      trigger: 'blocking-tester-observations',
      reason: 'second no-change verdict on the same head (no change: the migrations are already applied on the shared database)',
      items: ['[high] migration 0042 is not applied on the host database', '[medium] the seed step logs a warning'],
    })),
  },
  {
    stage: 'uat',
    id: 'bypassed',
    state: fromFacts('uat', {
      cells: { uat: { status: 'bypassed' } },
      resolvedGates: { uat: [{ name: 'test (web)', disabled: true }], review: [] },
    }),
  },

  // review
  { stage: 'review', id: 'pending', state: fromFacts('review', {}) },
  {
    stage: 'review',
    id: 'running',
    state: fromFacts('review', {
      cells: { review: { status: 'running' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'review', gateName: 'lint (web)', exitCode: 0 })],
      processRuns: [reviewRun({ status: 'running', endedAt: null })],
    }),
  },
  {
    // B9: a headless review still running, its Σ read live from the transcript (the pill gets the running border and "live").
    stage: 'review',
    id: 'live-tokens',
    state: fromFacts('review', {
      cells: { review: { status: 'running' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'review', gateName: 'lint (web)', exitCode: 0 })],
      processRuns: [reviewRun({ status: 'running', endedAt: null })],
      tokensForRuns: () => ({ total: 8100, live: true }),
    }),
  },
  {
    stage: 'review',
    id: 'passed',
    state: fromFacts('review', {
      cells: { review: { status: 'passed' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'review', gateName: 'lint (web)', exitCode: 0 })],
      processRuns: [reviewRun()],
    }),
  },
  {
    stage: 'review',
    id: 'failed-blocking',
    state: fromFacts('review', {
      cells: { review: { status: 'failed' } },
      gateRuns: [caseGate({ id: 1, stageKey: 'review', gateName: 'lint (web)', exitCode: 0 })],
      processRuns: [reviewRun({ resultKind: 'findings' })],
      findings: BLOCKING,
    }),
  },
  {
    stage: 'review',
    id: 'unreadable',
    // T1321 DB-5: an AI answer that could not be read is UNKNOWN, not failed (UI-R14, arch:REVIEW R6b). The row and
    // the review artifact chip must both say so, so the shelf carries the matching artifact.
    state: fromFacts(
      'review',
      {
        cells: { review: { status: 'running' } },
        processRuns: [reviewRun({ status: 'failed', resultKind: UNREADABLE_RESULT_KIND, failureDetail: 'unreadable output from /wt/web — no findings could be read' })],
      },
      (s) => ({ ...s, artifacts: [unreadableReviewArtifact()] }),
    ),
  },
  {
    stage: 'review',
    id: 'unreadable-blocked',
    // T1343 DB-9: the same unreadable answer while the blocked banner shows the full reason: the row keeps only the
    // short label "output unreadable", so the reason has one owner (UI-R40).
    state: fromFacts(
      'review',
      {
        cells: {
          review: {
            status: 'running',
            blocked: { kind: 'capability-missing', reason: 'review findings: unreadable output from /wt/web — no findings could be read', at: t(25), resumable: true },
          },
        },
        processRuns: [reviewRun({ status: 'failed', resultKind: UNREADABLE_RESULT_KIND, failureDetail: 'unreadable output from /wt/web — no findings could be read' })],
      },
      (s) => ({ ...s, artifacts: [unreadableReviewArtifact()] }),
    ),
  },
  {
    stage: 'review',
    id: 'multi-repo-filter',
    state: fromFacts('review', {
      cells: { review: { status: 'failed' } },
      processRuns: [reviewRun({ resultKind: 'findings' })],
      findings: MULTI_REPO,
      findingsRepoSelection: { review: CASE_WEB },
    }),
  },
  {
    stage: 'review',
    id: 'menu-retry-only',
    state: fromFacts('review', { cells: { review: { status: 'failed' } }, gateRuns: [LONG_GATE] }, menuPatch(false)),
  },
  {
    stage: 'review',
    id: 'menu-retry-send-back',
    state: fromFacts('review', { cells: { review: { status: 'failed' } }, gateRuns: [LONG_GATE] }, menuPatch(true)),
  },
  {
    stage: 'review',
    id: 'fix-parked-review',
    state: fromFacts('review', loopFacts('review', 'failed', { stageCurrent: 'fix' }), fixParkPatch({
      sourceStage: 'review',
      trigger: 'blocking-review-findings',
      reason: 'second no-change verdict on the same head (no change: the finding needs a real sandbox run to confirm)',
      items: ['[high] sandbox egress stays open after the run (src/agent/sbx.ts:88)', '[medium] the timeout is not configurable (src/agent/sbx.ts:120)'],
    })),
  },
  // D871: the caption is a plain fact in the tab row; only exhaustion is the band.
  { stage: 'review', id: 'rounds-12', state: fromFacts('review', loopFacts('review', 'failed'), manyRoundsPatch(12, 'opened by Review blocking findings · 1m 0s', 'no fix attempts left')) },
  { stage: 'review', id: 'long-attempt-note', state: fromFacts('review', loopFacts('review', 'failed'), manyRoundsPatch(2, `${LONG_SENTENCE} ${LONG_WORDS}`)) },
  {
    stage: 'review',
    id: 'long-gate-detail',
    state: fromFacts('review', { cells: { review: { status: 'failed' } }, gateRuns: [LONG_GATE] }, longViewPatch('review')),
  },
  {
    stage: 'review',
    id: 'long-finding-title',
    state: fromFacts('review', { cells: { review: { status: 'failed' } }, processRuns: [reviewRun({ resultKind: 'findings' })], findings: [LONG_FINDING] }),
  },
  { stage: 'ship', id: 'long-repo-names', state: legacy('ship', (s) => longViewPatch('ship')(s)) },
  { stage: 'done', id: 'long-text', state: legacy('done', (s) => longViewPatch('done')(s)) },
  { stage: 'review', id: 'fix-running', state: fromFacts('review', loopFacts('review', 'live')) },
  { stage: 'review', id: 'passed-round-2', state: fromFacts('review', loopFacts('review', 'passed')) },
  {
    stage: 'review',
    id: 'older-round',
    state: fromFacts('review', loopFacts('review', 'passed', { attemptSelection: { review: 'sr:1' } })),
  },
  { stage: 'review', id: 'exhausted', state: fromFacts('review', exhaustedFacts('review')) },
  {
    stage: 'review',
    id: 'usage-limit',
    state: fromFacts('review', { cells: { review: { status: 'running' } }, processRuns: [reviewRun({ status: 'running', endedAt: null })] }, parkPatch(USAGE_PARK)),
  },

  // ship — HAND-WRITTEN rows from the legacy matrix; the preview cases alias the dashboard ones
  { stage: 'ship', id: 'pending', state: fromFacts('ship', { cells: { ship: { status: 'running' } } }) },
  { stage: 'ship', id: 'running', state: legacy('ship') },
  {
    // A failed ship offers Retry ship on the stage rail (same needs-you segment as Confirm ship).
    stage: 'ship',
    id: 'failed',
    // Same rail segment markup as Confirm ship: adds no layout of its own, so it stays out of the ledger.
    state: fromFacts('ship', { cells: { ship: { status: 'failed' } } }, (s) => ({
      ...s,
      rail: buildStageRail(s.stepper, s.stepper, {
        current: 'ship',
        needsUser: true,
        needs: { detail: 'describe step failed for web', action: 'Retry ship', cta: { kind: 'retry-ship' } },
      }),
    })),
  },
  { stage: 'ship', id: 'passed', state: fromFacts('ship', { cells: { ship: { status: 'passed' } } }) },
  {
    stage: 'ship',
    id: 'merge-blocked',
    // T1343 Q1: a merge conflict parks the ticket on the user. The blocked banner owns "Merge is blocked" and one
    // one Resolve for all repos; the rail segment keeps only its glyph and short label, the header chip reads "Merge blocked"
    // and the PR rows carry no Resolve (UI-R40). Two repos, so the buttons name each repo and must wrap (UI-R44).
    state: fromFacts('ship', { cells: { ship: { status: 'passed' } } }, (s) => {
      const [first] = s.prs;
      // The populated fixture lists one PR: add a second repo, so the banner names each repo and its buttons must wrap.
      const prs = first ? [first, { ...first, repo: '/wt/api', repoDisplay: 'api', number: 422, url: 'https://github.com/o/api/pull/422' }] : s.prs;
      const repos = prs.map((p) => p.repo);
      const reason = { kind: 'conflicts', state: 'bad', label: 'Merge conflicts', short: 'conflicts', detail: 'the branch no longer merges cleanly' } as const;
      return {
        ...s,
        currentStage: s.currentStage ? { ...s.currentStage, blocked: { kind: 'awaiting-merge', reason: `conflicts in ${repos.length} repos`, at: t(30), resumable: false } } : s.currentStage,
        ship: { kind: 'merge-blocked', repos },
        prs: prs.map((p) => (repos.includes(p.repo) ? { ...p, canMerge: false, readiness: { ready: false, headline: 'Merge blocked', facts: '', reasons: [reason] } } : p)),
        rail: buildStageRail(s.stepper, s.stepper, {
          current: 'ship',
          needsUser: true,
          needs: { detail: `${repos.length} repos no longer merge cleanly`, action: 'Resolve', cta: { kind: 'resolve-panel' } },
        }),
      } as DashboardState;
    }),
  },
  {
    stage: 'ship',
    id: 'deliver',
    state: legacy('ship', (s) => withDeliverRow({ ...s, deliver: { available: true, notOnPr: 2, inSandbox: 1 } })),
  },
  {
    stage: 'ship',
    id: 'deliver-auto-running',
    // T1403: the Deliver push is the Push row, and its pre-push gates show one row per gate: gate 2 of 5 runs, 1 passed,
    // 3 queued. The clock is the fixture clock (renderFixtures.FIXTURE_NOW_MS).
    state: legacy('ship', (s) => withDeliverRow({
      ...s,
      deliver: {
        available: true, notOnPr: 2, inSandbox: 0,
        auto: {
          running: { n: 2, m: 5, gate: 'integration-sandbox-docker-layout-visual-regression-gate' },
          failures: [], takenOver: null, roundActive: true, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          gates: [
            { name: 'unit', repo: 'karst', status: 'pass', startedAt: '2026-10-27T21:44:00.000Z', endedAt: '2026-10-27T21:45:00.000Z', exitCode: 0 },
            { name: 'integration-sandbox-docker-layout-visual-regression-gate', repo: 'karst', status: 'run', startedAt: null, endedAt: null, exitCode: null },
            { name: 'visual', repo: 'karst', status: 'pending', startedAt: null, endedAt: null, exitCode: null },
            { name: 'layout', repo: 'karst', status: 'pending', startedAt: null, endedAt: null, exitCode: null },
            { name: 'docs-graph', repo: 'karst', status: 'pending', startedAt: null, endedAt: null, exitCode: null },
          ],
        },
      },
    })),
  },
  {
    stage: 'ship',
    id: 'deliver-auto-failed',
    state: legacy('ship', (s) => withDeliverRow({
      ...s,
      deliver: {
        available: true, notOnPr: 2, inSandbox: 0,
        auto: {
          running: { n: 4, m: 5, gate: 'visual' },
          failures: [
            { gate: 'docs', repo: 'karst', exitCode: 1, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', summary: 'Error: expected 3 results but received 2 while comparing the very-long-recorded-baseline-name-for-the-dashboard-view.png' },
          ],
          takenOver: null, roundActive: true, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          gates: [
            { name: 'unit', repo: 'karst', status: 'pass', startedAt: '2026-10-27T21:40:00.000Z', endedAt: '2026-10-27T21:41:00.000Z', exitCode: 0 },
            { name: 'integration-sandbox-docker-layout-visual-regression-gate', repo: 'karst', status: 'fail', startedAt: '2026-10-27T21:41:00.000Z', endedAt: '2026-10-27T21:43:00.000Z', exitCode: 1 },
            { name: 'docs-graph', repo: 'karst', status: 'pass', startedAt: '2026-10-27T21:43:00.000Z', endedAt: '2026-10-27T21:44:00.000Z', exitCode: 0 },
            { name: 'visual', repo: 'karst', status: 'run', startedAt: null, endedAt: null, exitCode: null },
            { name: 'layout', repo: 'karst', status: 'pending', startedAt: null, endedAt: null, exitCode: null },
          ],
        },
      },
    })),
  },
  {
    stage: 'ship',
    id: 'deliver-auto-taken-over',
    state: legacy('ship', (s) => withDeliverRow({ ...s, deliver: { available: true, notOnPr: 2, inSandbox: 0, auto: { running: null, failures: [{ gate: 'integration-sandbox-docker-layout-visual-regression-gate', repo: 'karst', exitCode: 1, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678', summary: 'Error: expected 3 results but received 2 while comparing the very-long-recorded-baseline-name-for-the-dashboard-view.png' }], takenOver: { failed: ['integration-sandbox-docker-layout-visual-regression-gate'], skipped: ['visual', 'docs-graph'] }, roundActive: false, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' } } })),
  },
  {
    stage: 'ship',
    id: 'deliver-auto-older-head',
    state: legacy('ship', (s) => withDeliverRow({ ...s, deliver: { available: true, notOnPr: 2, inSandbox: 0, auto: { running: null, failures: [{ gate: 'integration-sandbox-docker-layout-visual-regression-gate', repo: 'karst', exitCode: 1, headSha: '0f9e8d7c6b5a49382716f5e4d3c2b1a099887766', summary: 'Error: expected 3 results but received 2 while comparing the very-long-recorded-baseline-name-for-the-dashboard-view.png' }], takenOver: null, roundActive: false, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678' } } })),
  },
  {
    stage: 'ship',
    id: 'deliver-base-check',
    // A base check runs before a push: one phase heading, then one row per gate of that run.
    state: legacy('ship', (s) => withDeliverRow({
      ...s,
      deliver: {
        available: false, notOnPr: 2, inSandbox: 0,
        auto: {
          running: { n: 2, m: 3, gate: 'unit', baseCheck: true },
          failures: [], takenOver: null, roundActive: true, headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
          gates: [
            { name: 'docs-graph', repo: 'karst', status: 'pass', startedAt: '2026-10-27T21:50:00.000Z', endedAt: '2026-10-27T21:51:00.000Z', exitCode: 0 },
            { name: 'unit', repo: 'karst', status: 'run', startedAt: null, endedAt: null, exitCode: null },
            { name: 'integration', repo: 'karst', status: 'pending', startedAt: null, endedAt: null, exitCode: null },
          ],
        },
      },
    })),
  },
  { stage: 'ship', id: 'preview-ready', aliasOf: 'confirm-ship', state: () => shipPreviewStateFor('ready') },
  { stage: 'ship', id: 'preview-blocked', aliasOf: 'ship-blocked', state: () => shipPreviewStateFor('blocked') },
  { stage: 'ship', id: 'preview-error', aliasOf: 'ship-error', state: () => shipPreviewStateFor('error') },
  {
    stage: 'ship',
    id: 'ci-failure',
    state: legacy('ship', (s) => ({ ...s, ciFailure: { available: true, repos: ['web'] } })),
  },
  {
    stage: 'ship',
    id: 'autofix-header',
    // T1321 DB-1: the auto-fix chip AND the actions menu both render in the header: the chip has its own track, and
    // the menu one more. The main action is CI; Rebase keeps a rest item behind the ⋯ menu.
    state: legacy('ship', (s) => ({
      ...s,
      autopilot: { override: 'on', projectDefault: true, effective: true, banner: null, roundActive: false },
      ciFailure: { available: true, repos: ['web'] },
      rebase: { available: true, stage: 'ship' },
    })),
  },

  // auto-fix on the Merge row and the blocked banner (T1004): HAND-WRITTEN, outside the layout ledger
  { stage: 'ship', id: 'auto-conflict-running', allThemes: true, state: autofixShip(RUNNING_CONFLICT, {}) },
  { stage: 'ship', id: 'auto-ci-running', allThemes: true, state: autofixShip(RUNNING_CI, { override: 'on' }) },
  { stage: 'ship', id: 'auto-ci-uat', state: autofixShip(gatesAgain('UAT', RESHIP), { override: 'on' }) },
  { stage: 'ship', id: 'auto-ci-review', state: autofixShip(gatesAgain('Review', RESHIP), { override: 'on' }) },
  { stage: 'ship', id: 'auto-ci-review-confirm', state: autofixShip(gatesAgain('Review', { label: STEP_SHIP_WAITS, detail: DETAIL_SHIP_WAITS, status: 'pending' }), { override: 'on' }) },
  {
    stage: 'ship',
    id: 'auto-budget-spent',
    allThemes: true,
    state: autofixShip(
      { ...PARKED, state: 'spent', message: 'stopped: CI lint on api #88 · 3 of 3 rounds', attempts: [failed(attempt('ci', 1, 3, t(60))), failed(attempt('ci', 2, 3, t(50))), failed(attempt('ci', 3, 3, t(40)))] },
      {
        banner: {
          state: 'spent', title: 'lint', titleHref: 'https://github.com/example/api/actions/runs/1', titleSuffix: 'failed on api #88',
          cause: 'Auto-fix tried 3 of 3 times and the check still fails.',
          primary: { act: 'autopilot-approve-one', label: '+1 round', icon: 'refresh', title: 'Approve 1 more auto-fix round', repo: 'api', kind: 'ci' },
          secondary: { act: 'send-ci-failure', label: 'Send back…', icon: 'arrow-left', title: 'Send the CI failure to the agent with a note' },
          history: ['Round 1 · lint · 09:10', 'Round 2 · lint · 09:20', 'Round 3 · lint · 09:31'],
        },
      },
      { reason: 'auto-fix stopped: ci 3/3' },
    ),
  },
  {
    stage: 'ship',
    id: 'auto-gh-failed',
    allThemes: true,
    state: autofixShip(
      { ...PARKED, state: 'gh-failed', message: 'paused: could not read CI for api #88 (gh: HTTP 502)' },
      {
        banner: {
          state: 'gh-failed', title: 'Auto-fix paused', titleSuffix: 'could not read CI', cause: 'Could not read CI for api #88 (gh: HTTP 502)',
          primary: { act: 'autopilot-retry', label: 'Retry' }, secondary: null, history: [],
        },
      },
      { reason: 'auto-fix paused: could not read CI for api #88 (gh: HTTP 502)' },
    ),
  },
  {
    stage: 'ship',
    id: 'auto-status-pending',
    allThemes: true,
    state: autofixShip({ ...PARKED, state: 'pending', message: 'CI running for api #88 (4 of 14 pending). Auto-fix waits.' }, {}, undefined,
      ciNowView({ waiting: [{ label: 'api', number: 88, total: 14, passed: 10, pending: 4 }] })),
  },
  {
    stage: 'ship',
    id: 'auto-status-unknown',
    allThemes: true,
    state: autofixShip({ ...PARKED, state: 'unknown', message: 'CI status unknown for api #88. Waits; not counted as pass.' }, {}),
  },
  {
    stage: 'ship',
    id: 'auto-override-on-default',
    allThemes: true,
    state: autofixShip(null, {}),
  },
  {
    stage: 'ship',
    id: 'auto-override-off',
    allThemes: true,
    state: autofixShip(null, { override: 'off', effective: false }),
  },
  {
    stage: 'ship',
    id: 'auto-sandbox-paused',
    allThemes: true,
    state: autofixShip(
      { ...PARKED, state: 'paused', message: 'paused: sandbox clone is dirty' },
      {
        banner: {
          state: 'paused', title: 'Auto-fix paused', titleSuffix: 'sandbox ticket',
          cause: 'The sandbox cannot run a round. Fix the sandbox, then retry.',
          primary: { act: 'autopilot-retry', label: 'Retry' }, secondary: { act: 'sandbox-diff', label: 'Sync diff', icon: 'git-compare', title: 'Open the sandbox sync diff' }, history: [],
        },
      },
      { reason: 'auto-fix paused: sandbox clone is dirty' },
    ),
  },

  // ship rounds (T1410, T1365): the Auto-fix tries as one round tab row. Built
  // through the real reducers, so the tabs, statuses and the time-window join
  // are the production ones; only the rows are fixed.
  {
    stage: 'ship',
    id: 'rounds-one',
    // One round: no tabs, so the Auto-fix row list keeps the budget text.
    state: fromFacts('ship', {
      cells: { ship: { status: 'passed' } },
      autofix: shipAutofix([shipNote('conflicts', 1, 2, t(40))], null),
      shipRoundFacts: shipRoundFacts([shipNote('conflicts', 1, 2, t(40))], null),
    }),
  },
  {
    stage: 'ship',
    id: 'rounds-live',
    // R1 conflict, R2 CI live: one tab row across both kinds.
    state: fromFacts('ship', {
      cells: { ship: { status: 'running' } },
      autofix: shipAutofix([shipNote('conflicts', 1, 2, t(40)), shipNote('ci', 1, 3, t(50))], liveCi(1, 3)),
      shipRoundFacts: shipRoundFacts([shipNote('conflicts', 1, 2, t(40)), shipNote('ci', 1, 3, t(50))], liveCi(1, 3)),
      shipEvidence: caseShipEvidence(casePushStep({ startedAt: t(45) })),
      ciOpen: true,
    }),
  },
  {
    stage: 'ship',
    id: 'rounds-spent',
    // Three CI rounds, the budget spent: all fail, the newest says no fix attempts left.
    state: fromFacts('ship', {
      cells: { ship: { status: 'passed' } },
      autofix: shipAutofix([shipNote('ci', 1, 3, t(40)), shipNote('ci', 2, 3, t(50)), shipNote('ci', 3, 3, t(56))], null, 'auto-fix stopped: ci 3/3'),
      shipRoundFacts: shipRoundFacts([shipNote('ci', 1, 3, t(40)), shipNote('ci', 2, 3, t(50)), shipNote('ci', 3, 3, t(56))], null, [], { kind: 'ci', used: 3 }),
      ciOpen: true,
    }),
  },
  {
    stage: 'ship',
    id: 'rounds-history',
    // R1 selected: its own arm row, the push in its window, and the CI result that record holds
    // (`CI still failed`: a later CI round shows the check was still red).
    state: fromFacts('ship', {
      cells: { ship: { status: 'running' } },
      autofix: shipAutofix([shipNote('ci', 1, 3, t(40)), shipNote('ci', 2, 3, t(50))], liveCi(2, 3)),
      shipRoundFacts: shipRoundFacts([shipNote('ci', 1, 3, t(40)), shipNote('ci', 2, 3, t(50))], liveCi(2, 3)),
      shipEvidence: caseShipEvidence(casePushStep({ startedAt: t(45) })),
      ciOpen: true,
      attemptSelection: { ship: `ship:${t(40)}` },
    }),
  },
  {
    stage: 'ship',
    id: 'rounds-no-push',
    // A round whose window holds no push record: the Push row states the absence, never an invented push.
    state: fromFacts('ship', {
      cells: { ship: { status: 'running' } },
      autofix: shipAutofix([shipNote('ci', 1, 3, t(40)), shipNote('ci', 2, 3, t(50))], liveCi(2, 3)),
      shipRoundFacts: shipRoundFacts([shipNote('ci', 1, 3, t(40)), shipNote('ci', 2, 3, t(50))], liveCi(2, 3), [
        caseDeliverRun({ id: 1, startedAt: t(55) }),
      ]),
      attemptSelection: { ship: `ship:${t(40)}` },
    }),
  },

  // done — HAND-WRITTEN receipt (needs merged-PR + saga evidence rows)
  { stage: 'done', id: 'passed', state: legacy('done') },
  { stage: 'done', id: 'pending', state: fromFacts('done', {}) },
  { stage: 'done', id: 'running', state: fromFacts('done', { cells: { done: { status: 'running' } } }) },
  {
    stage: 'done',
    id: 'closed',
    state: legacy('done', (s) => ({ ...s, canClose: false, canReopen: true })),
  },
];
