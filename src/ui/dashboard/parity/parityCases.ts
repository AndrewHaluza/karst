/**
 * Dashboard parity cases — every posting control (migration plan §3 A2, §5 Phase 1).
 * Data only: shared by the jsdom oracle (`actions.render.integration.test.ts`) and the
 * source-reading coverage guard (`coverage.test.ts`, unit). Adding a `data-act` needs a
 * case in `COVERED` or a reason in `NOT_COVERED`.
 */
import { autofixProcess } from '../../../model/inside/ship.js';
import { expect } from 'vitest';
import type { RenderHandle } from '../../testing/renderHarness.js';
import { populatedStateFor, shipPreviewStateFor, sharedServerFixtures, withDeliverRow } from '../renderFixtures.js';
import type { DashboardState } from '../state.js';
import { buildStageRail } from '../../../model/stageRail.js';

type Stage = Parameters<typeof populatedStateFor>[0];

const REPO = 'fixture:/repos/web';
const WT_PATH = 'fixture:/worktrees/FEAT-142/web';
const PR_URL = 'fixture:https://github.com/fixture-org/web/pull/421';

const st = (stage: Stage, over: Record<string, unknown> = {}): DashboardState =>
  ({ ...populatedStateFor(stage), ...over }) as DashboardState;

const pr = (over: Record<string, unknown>) => {
  const [base] = populatedStateFor('ship').prs;
  return { ...base!, ...over };
};

/** A blocked PR whose one reason carries `action`: the merge-readiness block renders its button. */
const blockedPr = (kind: string, action: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  pr({
    readiness: { ready: false, headline: 'Merge blocked', facts: '', reasons: [{ kind, state: 'bad', label: kind, detail: '', action }] },
    ...over,
  });

/** Two ready PRs: the header's Merge all renders. */
const mergeAllState = (): DashboardState => {
  const ready = { canMerge: true, mergeBlockedReason: '', readiness: { ready: true, headline: 'Ready to merge', facts: '', reasons: [] } };
  return st('ship', { prs: [pr(ready), pr({ ...ready, repo: '/repos/api', repoDisplay: 'api', number: 7, url: 'https://github.com/o/api/pull/7' })] });
};

/** Every server row stopped except the first, so Start (row + header) renders. */
const withStoppedServer = (): DashboardState => {
  const s = populatedStateFor('impl');
  return {
    ...s,
    servers: [s.servers[0]!, { ...s.servers[1]!, status: 'stopped', host: null, port: null }],
    sharedServers: sharedServerFixtures(),
  } as DashboardState;
};

/** The stage rail's needs-you button on the current stage, carrying one call to action. */
const railNeedsState = (stage: Stage, cta: Record<string, unknown>): DashboardState => {
  const s = populatedStateFor(stage);
  const rail = buildStageRail(s.stepper, s.stepper, {
    current: stage,
    needsUser: true,
    needs: { detail: 'needs you', action: 'Do it', cta },
  } as unknown as Parameters<typeof buildStageRail>[2]);
  return { ...s, rail } as DashboardState;
};

const shipMenuState = (): DashboardState =>
  withDeliverRow(st('ship', {
    sendBack: { available: true, stage: 'ship' },
    prFeedbackFix: { available: true, round: 1, items: 2 },
    ciFailure: { available: true, repos: [REPO] },
    rebase: { available: true, stage: 'ship' },
    deliver: { available: true, notOnPr: 2, inSandbox: 1 },
  }));

/** The ship state with the CI failure and the rebase off (and the PR feedback too, unless asked), so the next action is the main one. */
const withNoCiOrFeedback = (s: DashboardState, keep: { feedback?: boolean } = {}): DashboardState =>
  ({
    ...s,
    ciFailure: { available: false, repos: [] },
    ...(keep.feedback ? { rebase: { available: false } } : { prFeedbackFix: { available: false } }),
  }) as DashboardState;

const deliverFailureState = (): DashboardState =>
  withDeliverRow(st('ship', {
    deliver: {
      available: true, notOnPr: 2, inSandbox: 0,
      auto: {
        running: null, takenOver: null, roundActive: false, headSha: 'a1b2c3d4e5f6',
        failures: [{ gate: 'unit', repo: 'karst', exitCode: 1, headSha: 'a1b2c3d4e5f6', summary: 'boom' }],
      },
    },
  }));

const uatMenuState = (): DashboardState =>
  st('uat', {
    sendBack: { available: true, stage: 'uat' },
    rerunGate: { available: true, stage: 'uat' },
    resetStage: { available: true, stage: 'uat' },
  });

const blockedState = (
  kind: string,
  resumable: boolean,
  opts: { stage?: Stage; graphBlock?: DashboardState['graphBlock'] } = {},
): DashboardState => {
  const stage = opts.stage ?? 'uat';
  const s = populatedStateFor(stage);
  const cell = s.stepper.find((c) => c.stageKey === stage)!;
  return {
    ...s,
    ...(opts.graphBlock === undefined ? {} : { graphBlock: opts.graphBlock }),
    currentStage: { ...cell, blocked: { kind, reason: 'quota exhausted', at: '2026-08-12T10:00:00.000Z', resumable } },
  } as DashboardState;
};

/** A ship conflict that parks the ticket on the user: the host's `merge-blocked` slot, which the banner reads. */
const mergeBlockedState = (): DashboardState => {
  const s = populatedStateFor('ship');
  const cell = s.stepper.find((c) => c.stageKey === 'ship')!;
  return {
    ...s,
    stageCurrent: 'ship',
    currentStage: { ...cell, status: 'passed', blocked: { kind: 'awaiting-merge', reason: 'conflicts in web', at: '2026-08-12T10:00:00.000Z', resumable: false } },
    ship: { kind: 'merge-blocked', repos: [REPO] },
  } as DashboardState;
};

/** A fix round parked by the no-change rule: the banner offers Retry gate and Accept and continue. */
const fixParkedState = (): DashboardState =>
  ({
    ...populatedStateFor('uat'),
    fixPark: { sourceStage: 'uat', trigger: 'gate-failure', reason: 'second no-change verdict on the same head', items: ['unit'] },
  }) as DashboardState;

/** A review-stalled park carrying a written suggestion in one state (T1001). */
const stalledState = (status: 'ready' | 'failed'): DashboardState => ({
  ...blockedState('review-stalled', false),
  stall: {
    parkAt: '2026-08-12T10:00:00.000Z', status,
    rounds: [{ attempt: 0, runAt: '2026-08-12T09:00:00.000Z', findings: [{ severity: 'high', file: 'a.ts', line: 3, title: 'Bad split' }] }],
    diff: { fileCount: 1, stat: ' a.ts | 2 +-' }, current: { description: 'D', acceptanceCheck: 'C' },
    ...(status === 'ready'
      ? { cause: 'The scope is too wide.', options: [{ kind: 'agent', label: 'Cut the scope', note: 'Remove the extra part.', recommended: true }] }
      : { options: [], error: 'The agent call failed.' }),
  },
}) as DashboardState;

const baselineRows = (decision: 'pending' | 'approved' = 'pending') =>
  [0, 1].map((index) => ({
    index,
    path: `shots/a${index}.png`,
    label: `a${index}.png`,
    status: 'modified',
    oldSrc: 'https://img.test/old.png',
    newSrc: 'https://img.test/new.png',
    decision,
    reason: null,
    priorRejection: null,
  }));
/** Two themes of one screenshot: a group with more than one pending entry. */
const groupState = (): DashboardState =>
  ({
    ...blockedState('baseline-review', false),
    baselineReview: ['dark', 'light'].map((theme, index) => ({
      index, path: `shots/${theme}/a.png`, label: `${theme}/a.png`, status: 'modified',
      oldSrc: 'https://img.test/old.png', newSrc: 'https://img.test/new.png', decision: 'pending', reason: null, priorRejection: null,
    })),
  }) as DashboardState;
const baselineState = (): DashboardState =>
  ({ ...blockedState('baseline-review', false), baselineReview: baselineRows() }) as DashboardState;
/** One entry rejected, one still pending: the banner shows Send, and Approve all says it sends the rejection too. */
const rejectedBaselineState = (): DashboardState =>
  ({
    ...blockedState('baseline-review', false),
    baselineReview: baselineRows().map((r, i) => (i === 0 ? { ...r, decision: 'rejected', reason: 'clipped' } : r)),
  }) as DashboardState;

const storedState = (): DashboardState =>
  st('impl', {
    storedArtifacts: {
      total: 1,
      globs: ['docs/**'],
      skips: [],
      groups: [
        {
          kind: 'doc',
          approaches: [
            {
              approach: 'direct',
              rows: [
                {
                  path: 'web/docs/a.md',
                  repo: 'web',
                  relPath: 'docs/a.md',
                  kind: 'doc',
                  approach: 'direct',
                  source: 'agent',
                  revisions: 2,
                  lastAt: '2026-08-12T10:00:00.000Z',
                  latestSha: 'sha-new',
                  stage: 'unassigned',
                  artifactKind: null,
                  history: [
                    { sha: 'sha-new', at: '2026-08-12T10:00:00.000Z', source: 'agent' },
                    { sha: 'sha-old', at: '2026-08-11T10:00:00.000Z', source: 'agent' },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  });

const artifactState = (): DashboardState =>
  st('impl', {
    artifacts: [
      {
        id: 'uat-report', stage: 'uat', kind: 'uat-report', title: 'UAT report', scope: null,
        summary: '2 passed', status: 'passed', freshness: 'current', origin: { kind: 'karst', core: 'codex' },
        versionCount: 1, currentVersionLabel: 'v1', createdAt: '2026-08-01T10:00:00.000Z',
        metrics: [], gates: [], findings: [], prs: [], commits: [], tasks: [],
        resources: [
          { name: 'a.log', path: '/data/a.log', label: 'A log', taskId: null },
          { name: 'b.log', path: '/data/b.log', label: 'B log', taskId: null },
        ],
        detail: null, agentConsole: null,
      },
    ],
  });

/** The Implementation view with the graph process's node ledger AND a DAG, so the Graph view toggle renders. */
const graphState = (): DashboardState => {
  const s = populatedStateFor('impl');
  const view = s.insideViews.impl;
  const evidence = {
    kind: 'rows',
    rows: [],
    nodes: [
      { entry: 'node', nodeRunId: 1, nodeId: 'build', nodeKind: 'agent', status: 'running', displayStatus: 'run', identity: 'codex' },
    ],
    dag: { columns: [[{ id: 'build', label: 'build', displayStatus: 'run', state: 'running' }]] },
  };
  const processes = [{ ...view.processes[0]!, evidence }, ...view.processes.slice(1)];
  return { ...s, insideViews: { ...s.insideViews, impl: { ...view, processes } } } as unknown as DashboardState;
};

/** The ship view with an auto-fix round running: its own Auto-fix row after the PR row (T1070). */
const autofixRunningState = (): DashboardState => {
  const s = populatedStateFor('ship');
  const view = s.insideViews.ship;
  const row = autofixProcess({
    state: 'running', message: 'conflict on web #421 · round 1 of 2', attempts: [],
    steps: [{ label: 'agent resolving', detail: 'round 1', status: 'run', stopAfter: true }], stopAfterRequested: false,
  })!;
  const processes = view.processes.flatMap((p) => (p.id === 'merge' ? [row, p] : [p]));
  return {
    ...s,
    autopilot: { override: 'inherit', projectDefault: true, effective: true, banner: null, roundActive: true, roundRunning: true },
    insideViews: { ...s.insideViews, ship: { ...view, processes } },
  } as unknown as DashboardState;
};

/** An artifact whose findings span two repos, so the detail view offers the repo scope chips. */
const artifactFindingsState = (): DashboardState => {
  const s = artifactState();
  const finding = (repo: string) => ({ severity: 'high', title: `in ${repo}`, detail: 'd', repo, file: 'a.ts', line: 1, action: { actionId: `fixture:open-file:${repo}`, kind: 'open-file' } });
  const [a] = s.artifacts;
  return { ...s, artifacts: [{ ...a!, findings: [finding('/wt/web'), finding('/wt/api')] }] } as unknown as DashboardState;
};

/** The Review view with two attempt tabs (the round switcher). */
const attemptsState = (): DashboardState => {
  const s = populatedStateFor('review');
  const view = s.insideViews.review;
  return {
    ...s,
    insideViews: {
      ...s.insideViews,
      review: {
        ...view,
        attempts: [
          { key: 'r1', label: 'R1', status: 'failed', statusLabel: 'failed', latest: false },
          { key: 'r2', label: 'R2', status: 'passed', statusLabel: 'passed', latest: true },
        ],
        selectedAttempt: 'r2',
      },
    },
  } as unknown as DashboardState;
};

/** A findings body scoped over two repos (the findings repo chips). */
const findingsFilterState = (): DashboardState => {
  const s = populatedStateFor('review');
  const view = s.insideViews.review;
  const processes = view.processes.map((p: any) =>
    p.evidence?.kind === 'findings'
      ? { ...p, repoFilter: { repos: ['fixture:/repos/web', 'fixture:/repos/api'], selected: null } }
      : p,
  );
  return { ...s, insideViews: { ...s.insideViews, review: { ...view, processes } } } as unknown as DashboardState;
};

/** T1393: a UAT gates body with 11 rows (8 visible + 3 `collapsed`), so the local toggle renders. */
const cappedGatesState = (): DashboardState => {
  const s = populatedStateFor('uat');
  const view = s.insideViews.uat;
  const rows = Array.from({ length: 11 }, (_, i) => ({
    status: 'pass' as const,
    label: `gate-${i + 1}`,
    detail: 'exit 0',
    ...(i >= 8 ? { collapsed: true } : {}),
  }));
  const processes = view.processes.map((p) =>
    p.id === 'gates' ? { ...p, evidence: { kind: 'gates', rows, passed: 11, failed: 0, skipped: 0 } } : p,
  );
  return { ...s, insideViews: { ...s.insideViews, uat: { ...view, processes } } } as unknown as DashboardState;
};

// ---- case machinery -------------------------------------------------------

export interface ParityCase {
  /** `data-act` this case covers (the guard key). */
  act: string;
  /** Distinguishes several cases of one act (different surface / state). */
  variant?: string;
  state: () => DashboardState;
  /** Idempotent: navigates / opens whatever makes `sel` render. Also re-run before the repeat click. */
  prep?: (h: RenderHandle) => void | Promise<void>;
  sel: string;
  /** Messages the click must post, in order. `[]` = posts nothing by design. */
  posts: Array<Record<string, unknown>>;
  /** Does the wire carry a `requestId`? Long-runners settle on a state push and carry none. */
  rid?: boolean;
  /** Where the pending marker lands after the click (default: `sel`); `false` = no pending contract. */
  pendingSel?: string | false;
  /** Extra DOM assertions after the click, for controls whose only effect is local view state. */
  after?: (h: RenderHandle) => void;
  /** Re-open the control after the click and assert a second click posts nothing. */
  repeat?: boolean;
}

export const q = (h: RenderHandle, sel: string): HTMLElement | null => h.query<HTMLElement>(sel);
export const clickEl = (el: HTMLElement): void => {
  el.dispatchEvent(new el.ownerDocument.defaultView!.MouseEvent('click', { bubbles: true, cancelable: true }));
};
/** jsdom has no `CSS`; VS Code's webview does and the page calls `CSS.escape`. */
export const polyfillCss = (h: RenderHandle): void => {
  (h.window as unknown as { CSS: { escape(s: string): string } }).CSS = {
    escape: (v: string) => v.replace(/[^a-zA-Z0-9_\u00A0-\uFFFF-]/g, (ch) => `\\${ch}`),
  };
};
export const isShown = (el: Element): boolean => !el.closest('[hidden], .hidden');

/** Open the current stage header's ⋯ menu when its items are not rendered. */
const ensureMenu = (stage: string, item: string) => (h: RenderHandle) => {
  if (!q(h, item)) clickEl(q(h, `[data-stage-menu="${stage}"]`)!);
};
const ensureClick = (trigger: string, target: string) => (h: RenderHandle) => {
  if (!q(h, target)) clickEl(q(h, trigger)!);
};

/** The ticket-controls (⋯) popover in the header: open it when its items are hidden. */
const headerMenu = (item: string) => (h: RenderHandle) => {
  if (q(h, item) && !isShown(q(h, item)!)) clickEl(q(h, '#moreBtn')!);
};

/** T1397: the gate switches of one stage sit behind its tab; make sure that tab is the selected one. */
const selectGateTab = (stage: 'uat' | 'review') => (h: RenderHandle) => {
  const tab = q(h, `#gateTab-${stage}`);
  if (tab && tab.getAttribute('aria-selected') !== 'true') clickEl(tab);
};

/** The runtime strip's sandbox dropdown: open its details popover when the settings button is hidden. */
const sandboxDetails = (h: RenderHandle) => {
  const btn = q(h, act('open-settings'));
  if (btn && !isShown(btn)) clickEl(q(h, '[data-region="runtime"] .rs-dd[aria-haspopup="dialog"]:not(#agentButton)')!);
};

const SANDBOX_VIEW = {
  backend: 'docker', core: 'claude', workspace: 'clone', network: 'allowlist proxy', actions: true, carry: true,
  shell: { available: true, why: null },
};
/** D825: an ssh remote renders the same actions behind `ssh · <remote>` (direct → prompted, docker → sandboxed). */
const SSH_VIEW = {
  backend: 'ssh', core: 'claude', workspace: 'clone', network: 'none enforced', actions: true, carry: true,
  ssh: { remote: 'devbox', mode: 'direct' },
  shell: { available: true, why: null },
};

/** Idempotent: the Review button opens the baseline overlay. */
const openBaselines = (h: RenderHandle): void => {
  if (!h.query('#baselineView [data-region="baseline-review"]')) clickEl(h.query<HTMLElement>('[data-act="baseline-open"]')!);
};
const openRejectForm = (h: RenderHandle): void => {
  openBaselines(h);
  if (!h.query('#blreason-0')) clickEl(h.query<HTMLElement>('[data-act="baseline-reject-open"]')!);
};
export const act = (a: string, extra = ''): string => `[data-act="${a}"]${extra}`;
const forRepo = (a: string): string => act(a, `[data-repo="${REPO}"]`);

/** Opens the "Stop auto-fix now…" confirm from the stage menu (idempotent: a no-op once the confirm shows). */
const openStopConfirm = (h: RenderHandle): void => {
  if (q(h, act('autopilot-stop-now'))) return;
  if (!q(h, act('autopilot-stop-confirm'))) clickEl(q(h, '[data-stage-menu="ship"]')!);
  clickEl(q(h, act('autopilot-stop-confirm'))!);
};
/** Opens the Auto-fix chip's menu (idempotent). */
const openChipMenu = (h: RenderHandle): void => {
  if (!q(h, act('autopilot-override'))) clickEl(q(h, act('autopilot-menu'))!);
};

/** The ticket details drawer opens locally from the doc icon (no host message). */
const DRAWER_BRIEF = '# Seven\n\nBody text';
const openTicketDrawer = (h: RenderHandle): void => {
  if (!q(h, '#ticketDataDrawer.open')) clickEl(q(h, '#ticketDataBtn')!);
};

/** Keyboard focus on `#planLink` opens the planning card synchronously, where its Artifacts button renders. */
const focusPlanLink = (h: RenderHandle): void => {
  if (!q(h, '#planCard')) q(h, '#planLink')!.focus();
};

export const COVERED: readonly ParityCase[] = [
  // --- header --------------------------------------------------------------
  { act: 'copy-ticket-key', state: () => st('impl'), sel: act('copy-ticket-key'), posts: [{ type: 'copy-ticket-key' }], rid: true },
  // T1400: the `P<n>` identifier is the link that opens the planning session (UI-R09c).
  {
    act: 'plan-open', state: () => st('impl'), sel: '#planLink' + act('plan-open'),
    posts: [{ type: 'plan-open', sessionId: 17 }], rid: true,
  },
  // The card opens synchronously on keyboard focus (0 ms), so focus then click renders the one action.
  {
    act: 'plan-artifacts', state: () => st('impl'), prep: focusPlanLink, sel: act('plan-artifacts'),
    posts: [{ type: 'plan-artifacts', sessionId: 17 }], rid: true,
  },
  {
    act: 'open-ticket-link', state: () => st('impl', { ticketUrl: 'https://tickets.example/FEAT-142' }),
    sel: act('open-ticket-link'), posts: [{ type: 'open-ticket-link', url: 'https://tickets.example/FEAT-142' }], rid: true,
  },
  { act: 'edit-ticket', state: () => st('impl'), prep: headerMenu(act('edit-ticket')), sel: act('edit-ticket'), posts: [{ type: 'edit-ticket' }], rid: true },
  { act: 'pause-execution', state: () => st('impl', { paused: false }), prep: headerMenu(act('pause-execution')), sel: act('pause-execution'), posts: [{ type: 'pause-execution' }], rid: true },
  {
    act: 'unpause-execution', variant: 'menu item', state: () => st('impl', { paused: true, pausedAt: '2026-08-12T10:00:00.000Z' }),
    prep: headerMenu('#resumeItem'), sel: '#resumeItem' + act('unpause-execution'), posts: [{ type: 'unpause-execution' }], rid: true,
  },
  {
    act: 'unpause-execution', variant: 'paused chip', state: () => st('impl', { paused: true, pausedAt: '2026-08-12T10:00:00.000Z' }),
    sel: '#pauseWait ' + act('unpause-execution'), posts: [{ type: 'unpause-execution' }], rid: true,
  },
  { act: 'create-follow-up-ticket', state: () => st('done'), prep: headerMenu(act('create-follow-up-ticket')), sel: act('create-follow-up-ticket'), posts: [{ type: 'create-follow-up-ticket' }], rid: true },
  { act: 'create-subtask', state: () => st('impl', { canAddSubtask: true }), sel: act('create-subtask'), posts: [{ type: 'create-subtask' }], rid: true },
  { act: 'detach-subtask', state: () => st('impl', { canDetachSubtask: true }), prep: headerMenu(act('detach-subtask')), sel: act('detach-subtask'), posts: [{ type: 'detach-subtask' }], rid: true },
  { act: 'close-ticket', state: () => st('impl', { canClose: true }), prep: headerMenu(act('close-ticket')), sel: act('close-ticket'), posts: [{ type: 'close-ticket' }], rid: true },
  { act: 'reopen-ticket', state: () => st('impl', { canReopen: true }), prep: headerMenu(act('reopen-ticket')), sel: act('reopen-ticket'), posts: [{ type: 'reopen-ticket' }], rid: true },
  { act: 'archive-ticket', state: () => st('impl', { canArchive: true }), prep: headerMenu(act('archive-ticket')), sel: act('archive-ticket'), posts: [{ type: 'archive-ticket' }], rid: true },
  {
    act: 'open-dependency', state: () => st('impl', { blockers: [{ ticketId: 42, idLabel: 'T42', label: 'CU-123' }] }),
    sel: act('open-dependency'), posts: [{ type: 'open-dependency', ticketId: 42 }], rid: true,
  },
  { act: 'sandbox-carry', state: () => st('impl', { sandbox: SANDBOX_VIEW }), sel: act('sandbox-carry'), posts: [{ type: 'sandbox-carry' }], rid: true },
  { act: 'sandbox-carry', variant: 'ssh remote', state: () => st('impl', { sandbox: SSH_VIEW }), sel: act('sandbox-carry'), posts: [{ type: 'sandbox-carry' }], rid: true },
  {
    act: 'open-settings', state: () => st('impl', { sandbox: SANDBOX_VIEW }), prep: sandboxDetails, sel: act('open-settings'),
    posts: [{ type: 'open-settings' }], rid: false, pendingSel: false,
  },
  {
    act: 'open-settings', variant: 'ssh remote', state: () => st('impl', { sandbox: SSH_VIEW }), prep: sandboxDetails, sel: act('open-settings'),
    posts: [{ type: 'open-settings' }], rid: false, pendingSel: false,
  },
  { act: 'preview-ticket-data', state: () => st('impl'), sel: act('preview-ticket-data'), posts: [], pendingSel: false },
  {
    act: 'copy-ticket-markdown', state: () => st('impl', { brief: DRAWER_BRIEF }), prep: openTicketDrawer, sel: act('copy-ticket-markdown'),
    posts: [{ type: 'copy-ticket-markdown', text: DRAWER_BRIEF }], rid: true,
  },
  {
    act: 'open-ticket-markdown', state: () => st('impl', { brief: DRAWER_BRIEF }), prep: openTicketDrawer, sel: act('open-ticket-markdown'),
    posts: [{ type: 'open-ticket-markdown', text: DRAWER_BRIEF }], rid: true,
  },
  {
    act: 'refresh-ship-preview', state: () => shipPreviewStateFor('ready'), sel: act('refresh-ship-preview'),
    posts: [{ type: 'refresh-ship-preview' }], rid: false, pendingSel: act('refresh-ship-preview', '[aria-busy="true"]'),
  },

  {
    act: 'ship-ticket', variant: 'rail needs-you', state: () => railNeedsState('ship', { kind: 'ship-confirm' }), sel: '.go' + act('ship-ticket'),
    posts: [{ type: 'ship-ticket' }], rid: false, pendingSel: '.go[aria-busy="true"]',
  },
  {
    act: 'retry-ship', variant: 'rail needs-you', state: () => railNeedsState('ship', { kind: 'retry-ship' }), sel: '.go' + act('retry-ship'),
    posts: [{ type: 'retry-ship' }], rid: true,
  },
  {
    act: 'resume-ticket', variant: 'rail needs-you', state: () => railNeedsState('impl', { kind: 'open-session' }), sel: '.go' + act('resume-ticket'),
    posts: [{ type: 'resume-ticket' }], rid: true,
  },
  {
    act: 'merge-pr', variant: 'rail needs-you', state: () => railNeedsState('ship', { kind: 'merge', repo: REPO }), sel: '.go' + forRepo('merge-pr'),
    posts: [{ type: 'merge-pr', repo: REPO }], rid: false, pendingSel: '.go[aria-busy="true"]',
  },

  // --- servers -------------------------------------------------------------
  { act: 'open-server', state: () => st('impl'), sel: act('open-server', '[data-id="1"]'), posts: [{ type: 'open-server', serverId: 1 }], rid: true },
  { act: 'copy-server-url', state: () => st('impl'), sel: act('copy-server-url', '[data-id="1"]'), posts: [{ type: 'copy-server-url', serverId: 1 }], rid: true },
  { act: 'restart-server', state: () => st('impl'), sel: act('restart-server', '[data-id="1"]'), posts: [{ type: 'restart-server', serverId: 1 }], rid: true },
  { act: 'stop-server', state: () => st('impl'), sel: act('stop-server', '[data-id="1"]'), posts: [{ type: 'stop-server', serverId: 1 }], rid: true },
  { act: 'start-server', state: withStoppedServer, sel: act('start-server', '[data-id="2"]'), posts: [{ type: 'start-server', serverId: 2 }], rid: true },
  { act: 'spin-servers', state: withStoppedServer, sel: act('spin-servers'), posts: [{ type: 'spin-servers' }], rid: true },
  { act: 'restart-servers', state: () => st('impl'), sel: act('restart-servers'), posts: [{ type: 'restart-servers' }], rid: true },
  { act: 'stop-servers', state: () => st('impl'), sel: act('stop-servers'), posts: [{ type: 'stop-servers' }], rid: true },
  { act: 'open-resources', state: withStoppedServer, sel: act('open-resources'), posts: [{ type: 'open-resources' }], rid: true },
  { act: 'env-overrides-open', state: () => st('impl'), sel: act('env-overrides-open'), posts: [], pendingSel: false },
  {
    act: 'server-logs-request', state: () => st('impl'), sel: act('server-logs-request'),
    posts: [{ type: 'server-logs-request' }], rid: false, pendingSel: false,
  },

  // --- worktrees -----------------------------------------------------------
  { act: 'show-changes', state: () => st('impl'), sel: act('show-changes'), posts: [{ type: 'show-changes' }], rid: true },
  { act: 'open-worktree-terminal', state: () => st('impl'), sel: act('open-worktree-terminal', `[data-path="${WT_PATH}"]`), posts: [{ type: 'open-worktree-terminal', path: WT_PATH }], rid: true },
  { act: 'open-worktree-folder', state: () => st('impl'), sel: act('open-worktree-folder', `[data-path="${WT_PATH}"]`), posts: [{ type: 'open-worktree-folder', path: WT_PATH }], rid: true },
  {
    act: 'copy-worktree-branch', state: () => st('impl'), sel: act('copy-worktree-branch', `[data-branch="feat/FEAT-142-base-branch-override"]`),
    posts: [{ type: 'copy-worktree-branch', branch: 'feat/FEAT-142-base-branch-override' }], rid: true,
  },
  {
    act: 'launch-worktree-extension',
    state: () => { const s = populatedStateFor('impl'); return { ...s, worktrees: s.worktrees.map((w) => ({ ...w, launchable: true })) } as DashboardState; },
    sel: act('launch-worktree-extension', `[data-path="${WT_PATH}"]`), posts: [{ type: 'launch-worktree-extension', path: WT_PATH }], rid: true,
  },
  { act: 'toggle-base-form', state: () => st('impl'), sel: forRepo('toggle-base-form'), posts: [], pendingSel: false },
  {
    act: 'toggle-rebase-switch', state: () => st('impl'), prep: ensureClick(forRepo('toggle-base-form'), forRepo('toggle-rebase-switch')),
    sel: forRepo('toggle-rebase-switch'), posts: [], pendingSel: false,
  },
  {
    act: 'change-base-ref', state: () => st('impl'),
    prep: (h) => {
      ensureClick(forRepo('toggle-base-form'), forRepo('change-base-ref'))(h);
      const input = h.query<HTMLInputElement>(`[data-base-input="${REPO}"]`)!;
      input.value = 'origin/develop';
      input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    },
    sel: forRepo('change-base-ref'), posts: [{ type: 'change-base-ref', repo: REPO, baseRef: 'origin/develop', rebase: true }], rid: true,
  },
  { act: 'open-pr', variant: 'PR number', state: () => st('impl'), sel: act('open-pr', `[data-url="${PR_URL}"]`), posts: [{ type: 'open-pr', url: PR_URL }], rid: true },
  {
    act: 'copy-pr-url', state: () => st('impl'),
    prep: ensureClick(forRepo('toggle-pr-info'), act('copy-pr-url', `[data-url="${PR_URL}"]`)),
    sel: act('copy-pr-url', `[data-url="${PR_URL}"]`), posts: [{ type: 'copy-pr-url', url: PR_URL }], rid: true,
  },
  { act: 'toggle-pr-info', state: () => st('impl'), sel: forRepo('toggle-pr-info'), posts: [], pendingSel: false },

  // --- pull requests -------------------------------------------------------
  {
    act: 'refresh-prs', state: () => st('impl'), sel: '#prRefresh',
    posts: [{ type: 'refresh-prs' }], rid: false, pendingSel: '#prRefresh[aria-busy="true"]',
  },
  {
    act: 'merge-pr', variant: 'PR row', state: () => st('ship', { prs: [pr({ canMerge: true, mergeBlockedReason: '' })] }),
    sel: forRepo('merge-pr') + '.mgbtn', posts: [{ type: 'merge-pr', repo: REPO }], rid: false, pendingSel: '.mgbtn[aria-busy="true"]',
  },
  {
    act: 'dismiss-pr', state: () => st('ship', { prs: [pr({ canDismiss: true, status: 'closed' })] }),
    sel: forRepo('dismiss-pr'), posts: [{ type: 'dismiss-pr', repo: REPO }], rid: false, pendingSel: '.mgbtn[aria-busy="true"]',
  },
  {
    act: 'undismiss-pr', state: () => st('ship', { prs: [pr({ dismissed: true, dismissedLabel: 'dismissed', status: 'closed' })] }),
    sel: forRepo('undismiss-pr'), posts: [{ type: 'undismiss-pr', repo: REPO }], rid: false, pendingSel: '.mgbtn[aria-busy="true"]',
  },
  {
    // A ship conflict: the blocked banner is the ONE owner of Resolve; the rail and the PR row only mirror it (DB-3).
    act: 'resolve-conflicts', variant: 'blocked banner', state: mergeBlockedState,
    sel: '#blocked ' + forRepo('resolve-conflicts'), posts: [{ type: 'resolve-conflicts', repo: REPO }], rid: true,
  },
  {
    // Two conflicted repos: the one Resolve sends ONE resolve-all-conflicts; the host lists the repos (one session).
    act: 'resolve-conflicts', variant: 'blocked banner, two repos',
    state: () => { const s = mergeBlockedState(); return { ...s, ship: { kind: 'merge-blocked', repos: [REPO, 'fixture:/repos/api'] } } as DashboardState; },
    sel: '#blocked [data-act="resolve-conflicts"]', posts: [{ type: 'resolve-all-conflicts' }], rid: true,
  },
  {
    act: 'send-ci-failure', variant: 'PR row',
    state: () => st('ship', {
      prs: [blockedPr('checks', { act: 'send-ci-failure', label: 'Send CI failure to agent' })],
      ciFailure: { available: true, repos: [REPO] },
    }),
    sel: '.mgbtn' + act('send-ci-failure'), posts: [{ type: 'send-ci-failure' }], rid: false, pendingSel: '.mgbtn[aria-busy="true"]',
  },
  {
    act: 'rebase-on-base', variant: 'PR row',
    state: () => st('ship', { prs: [blockedPr('behind', { act: 'rebase-on-base', label: 'Rebase on base' })] }),
    sel: '.prsn ' + act('rebase-on-base'), posts: [{ type: 'rebase-on-base' }], rid: false, pendingSel: '.prsn .mgbtn[aria-busy="true"]',
  },
  {
    act: 'address-pr-feedback', variant: 'PR row',
    state: () => st('ship', { prs: [blockedPr('review', { act: 'address-pr-feedback', label: 'Address feedback' })] }),
    sel: '.prsn ' + act('address-pr-feedback'), posts: [{ type: 'address-pr-feedback' }], rid: false, pendingSel: '.prsn .mgbtn[aria-busy="true"]',
  },
  {
    act: 'merge-all-prs', state: mergeAllState, sel: '.phead ' + act('merge-all-prs'),
    posts: [{ type: 'merge-all-prs' }], rid: false, pendingSel: '.phead button[aria-busy="true"]',
  },

  // --- auto-fix on the ship panel (T1004) ---------------------------------
  {
    act: 'autopilot-menu', state: autofixRunningState, sel: act('autopilot-menu'), posts: [],
    after: (h) => { if (!q(h, act('autopilot-override'))) throw new Error('the chip menu did not open'); },
  },
  {
    act: 'autopilot-override', state: autofixRunningState, prep: openChipMenu, sel: act('autopilot-override') + '[data-mode="off"]',
    posts: [{ type: 'autopilot-override', mode: 'off' }], rid: true,
  },
  {
    act: 'autopilot-stop-after', state: autofixRunningState, sel: act('autopilot-stop-after'),
    posts: [{ type: 'autopilot-stop', when: 'after-round' }], rid: true,
  },
  {
    act: 'autopilot-stop-confirm', state: autofixRunningState, prep: ensureMenu('ship', act('autopilot-stop-confirm')), sel: act('autopilot-stop-confirm'), posts: [],
    after: (h) => { if (!q(h, act('autopilot-stop-now'))) throw new Error('the confirm did not open'); },
  },
  {
    act: 'autopilot-stop-cancel', state: autofixRunningState, prep: openStopConfirm, sel: act('autopilot-stop-cancel'), posts: [],
    after: (h) => { if (q(h, act('autopilot-stop-now'))) throw new Error('the confirm stayed open'); },
  },
  {
    act: 'autopilot-stop-now', state: autofixRunningState, prep: openStopConfirm, sel: act('autopilot-stop-now'),
    posts: [{ type: 'autopilot-stop', when: 'now' }], rid: true, pendingSel: false,
  },

  // --- stage ⋯ menu + inside ----------------------------------------------
  {
    // The host-picked main action (T1072): a visible secondary button beside the Actions trigger, not a menu item.
    act: 'send-ci-failure', variant: 'main action', state: shipMenuState,
    sel: '.stageMain' + act('send-ci-failure'), posts: [{ type: 'send-ci-failure' }], rid: false, pendingSel: false,
  },
  {
    act: 'rebase-on-base', variant: 'main action', state: () => withNoCiOrFeedback(shipMenuState()),
    sel: '.stageMain' + act('rebase-on-base'), posts: [{ type: 'rebase-on-base' }], rid: false, pendingSel: false,
  },
  {
    act: 'address-pr-feedback', variant: 'main action', state: () => withNoCiOrFeedback(shipMenuState(), { feedback: true }),
    sel: '.stageMain' + act('address-pr-feedback'), posts: [{ type: 'address-pr-feedback' }], rid: false, pendingSel: false,
  },
  {
    act: 'rebase-on-base', repeat: true, state: shipMenuState, prep: ensureMenu('ship', act('rebase-on-base')),
    sel: act('rebase-on-base'), posts: [{ type: 'rebase-on-base' }], rid: false, pendingSel: false,
  },
  {
    act: 'send-gate-failure', repeat: true, state: () => withDeliverRow(st('ship', { gateFailure: { available: true } })),
    prep: ensureMenu('ship', act('send-gate-failure')),
    sel: act('send-gate-failure'), posts: [{ type: 'send-gate-failure' }], rid: false, pendingSel: false,
  },
  {
    act: 'address-pr-feedback', repeat: true, state: shipMenuState, prep: ensureMenu('ship', act('address-pr-feedback')),
    sel: act('address-pr-feedback'), posts: [{ type: 'address-pr-feedback' }], rid: false, pendingSel: false,
  },
  {
    act: 'send-back-to-implement', repeat: true, state: uatMenuState, prep: ensureMenu('uat', act('send-back-to-implement')),
    sel: act('send-back-to-implement'), posts: [{ type: 'send-back-to-implement' }], rid: false, pendingSel: false,
  },
  {
    // "Re-run stage…" lives in Actions only, never a main header button (DB-4).
    act: 'rerun-gate', repeat: true, state: uatMenuState, prep: ensureMenu('uat', act('rerun-gate')),
    sel: act('rerun-gate', '[data-stage="uat"]'), posts: [{ type: 'rerun-gate', stage: 'uat' }], rid: false, pendingSel: false,
  },
  {
    act: 'reset-stage', repeat: true, state: uatMenuState, prep: ensureMenu('uat', act('reset-stage')),
    sel: act('reset-stage'), posts: [{ type: 'reset-stage' }], rid: false, pendingSel: false,
  },
  {
    act: 'deliver-to-pr', state: shipMenuState, sel: act('deliver-to-pr'),
    posts: [{ type: 'deliver-to-pr' }], rid: false,
  },
  {
    // A reload waits and holds this ticket: the banner (data-region drain-banner) offers Cancel reload (T1211).
    act: 'cancel-reload',
    state: () => {
      const base = st('impl');
      return { ...base, drain: { draining: true, live: [{ ticketKey: base.idLabel, kind: 'agent' }], held: [base.ticketId] } };
    },
    sel: act('cancel-reload'), posts: [{ type: 'cancel-reload' }], rid: true,
  },
  {
    act: 'dismiss-deliver-failures', variant: 'gate row', state: deliverFailureState, sel: act('dismiss-deliver-failures'),
    posts: [{ type: 'dismiss-deliver-failures', gate: 'unit' }], rid: false, pendingSel: false,
  },
  {
    act: 'dismiss-deliver-failures', variant: 'stage menu', state: deliverFailureState,
    prep: ensureMenu('ship', '.stageMenu ' + act('dismiss-deliver-failures')),
    sel: '.stageMenu ' + act('dismiss-deliver-failures'), posts: [{ type: 'dismiss-deliver-failures' }], rid: false, pendingSel: false,
    after: (h) => { if (q(h, '.stageMenu')) throw new Error('the menu stayed open after Dismiss'); },
  },
  {
    act: 'inside-action', state: () => st('impl'), sel: act('inside-action', '[data-action-id="fixture:open-full-evidence:1"]'),
    posts: [{ type: 'inside-action', actionId: 'fixture:open-full-evidence:1' }], rid: true,
  },
  {
    act: 'console', state: () => st('uat'), sel: act('console', '[data-console="uat"]:not([data-console-proc])'),
    posts: [{ type: 'xterm-request' }, { type: 'stage-log-request', stage: 'uat' }], rid: false, pendingSel: false,
  },
  {
    act: 'select-gate-attempt', state: attemptsState, sel: act('select-gate-attempt', '[data-key="r1"]'),
    posts: [{ type: 'select-gate-attempt', stage: 'review', key: 'r1' }], rid: false, pendingSel: false,
  },
  {
    act: 'select-findings-repo', state: findingsFilterState, sel: act('select-findings-repo', '[data-repo="fixture:/repos/api"]'),
    posts: [{ type: 'select-findings-repo', stage: 'review', repo: 'fixture:/repos/api' }], rid: false, pendingSel: false,
  },
  {
    act: 'set-disabled-gates',
    state: () => st('uat'),
    prep: (h) => {
      if (!q(h, act('set-disabled-gates'))) {
        h.receive({ type: 'gate-options', options: { uat: [{ name: 'e2e', disabled: false }], review: [{ name: 'sec', disabled: false }] } });
      }
      headerMenu(act('set-disabled-gates'))(h);
      selectGateTab('uat')(h);
    },
    sel: act('set-disabled-gates', '[data-name="e2e"]'),
    posts: [{ type: 'set-disabled-gates', stage: 'uat', name: 'e2e', disabled: true }], rid: true,
  },
  {
    // T1397: the Review stage lives behind its own tab; selecting it first must offer that stage's switches.
    act: 'set-disabled-gates', variant: 'review tab',
    state: () => st('uat'),
    prep: (h) => {
      if (!q(h, act('set-disabled-gates'))) {
        h.receive({ type: 'gate-options', options: { uat: [{ name: 'e2e', disabled: false }], review: [{ name: 'sec', disabled: false }] } });
      }
      headerMenu(act('set-disabled-gates'))(h);
      selectGateTab('review')(h);
    },
    sel: act('set-disabled-gates', '[data-stage="review"][data-name="sec"]'),
    posts: [{ type: 'set-disabled-gates', stage: 'review', name: 'sec', disabled: true }], rid: true,
  },

  {
    act: 'set-layout',
    state: () => st('uat'),
    prep: headerMenu(act('set-layout')),
    sel: act('set-layout', '[data-layout-option="full"]'),
    posts: [{ type: 'set-layout', layout: 'full' }], rid: true,
  },

  // --- blocked banner ------------------------------------------------------
  {
    act: 'stage-resume', state: () => blockedState('boot-failed', true), sel: act('stage-resume', '[data-stagekey="uat"]'),
    posts: [{ type: 'stage-resume', ticketId: 942017, stageKey: 'uat' }], rid: true,
  },
  {
    // T1359, D793: a graph block whose Resume would refuse offers the primary Replan instead — the same
    // ticket/stage payload on its own message, so the host can route it to graph-aware recovery.
    act: 'stage-replan', variant: 'blocked banner',
    state: () => blockedState('approach-graph-failed', true, {
      stage: 'impl',
      graphBlock: { primary: 'replan', replanCount: 1, maxReplans: 2 },
    }),
    sel: act('stage-replan', '[data-stagekey="impl"]'),
    posts: [{ type: 'stage-replan', ticketId: 942017, stageKey: 'impl' }], rid: true,
  },
  {
    act: 'run-gate-on-host', state: () => blockedState('resource-killed', true), sel: act('run-gate-on-host', '[data-stagekey="uat"]'),
    posts: [{ type: 'run-gate-on-host', ticketId: 942017, stageKey: 'uat' }], rid: true,
  },
  ...(['pick', 'retry', 'dismiss'] as const).map((k): ParityCase => ({
    act: `usage-limit-${k}`, state: () => blockedState('usage-limit', false), sel: act(`usage-limit-${k}`, '[data-stagekey="uat"]'),
    posts: [{ type: `usage-limit-${k}`, ticketId: 942017, stageKey: 'uat' }], rid: true,
  })),
  { act: 'stall-apply', state: () => stalledState('ready'), sel: act('stall-apply', '[data-stagekey="uat"]'), posts: [{ type: 'stall-apply', kind: 'agent', label: 'Cut the scope', note: 'Remove the extra part.' }], rid: true },
  { act: 'stall-retry', state: () => stalledState('failed'), sel: act('stall-retry', '[data-stagekey="uat"]'), posts: [{ type: 'stall-retry' }], rid: true },
  { act: 'stall-planning', state: () => stalledState('failed'), sel: act('stall-planning', '[data-stagekey="uat"]'), posts: [{ type: 'stall-planning' }], rid: true },
  ...(['rerun', 'accept'] as const).map((k): ParityCase => ({
    act: `tester-skipped-${k}`, state: () => blockedState('tester-skipped', false), sel: act(`tester-skipped-${k}`, '[data-stagekey="uat"]'),
    posts: [{ type: `tester-skipped-${k}` }], rid: true,
  })),
  { act: 'fix-parked-retry', state: fixParkedState, sel: act('fix-parked-retry', '[data-stagekey="uat"]'), posts: [{ type: 'fix-parked-retry' }], rid: true },
  { act: 'fix-parked-accept', state: fixParkedState, sel: act('fix-parked-accept', '[data-stagekey="uat"]'), posts: [], pendingSel: false },
  {
    act: 'fix-parked-accept-confirm', state: fixParkedState,
    prep: ensureClick(act('fix-parked-accept', '[data-stagekey="uat"]'), act('fix-parked-accept-confirm', '[data-stagekey="uat"]')),
    sel: act('fix-parked-accept-confirm', '[data-stagekey="uat"]'), posts: [{ type: 'fix-parked-accept', note: '' }], rid: true,
  },
  {
    act: 'fix-parked-accept-cancel', state: fixParkedState,
    prep: ensureClick(act('fix-parked-accept', '[data-stagekey="uat"]'), act('fix-parked-accept-cancel', '[data-stagekey="uat"]')),
    sel: act('fix-parked-accept-cancel', '[data-stagekey="uat"]'), posts: [], pendingSel: false,
  },
  { act: 'push-diverged-fix', state: () => blockedState('push-diverged', false), sel: act('push-diverged-fix', '[data-stagekey="uat"]'), posts: [], pendingSel: false },
  ...(['overwrite', 'integrate'] as const).map((k): ParityCase => ({
    act: `push-diverged-${k}`, state: () => blockedState('push-diverged', false),
    prep: ensureClick(act('push-diverged-fix', '[data-stagekey="uat"]'), act(`push-diverged-${k}`, '[data-stagekey="uat"]')),
    sel: act(`push-diverged-${k}`, '[data-stagekey="uat"]'),
    posts: [{ type: `push-diverged-${k}` }], rid: true,
  })),
  { act: 'baseline-open', state: baselineState, sel: act('baseline-open'), posts: [], pendingSel: false, after: (h) => expect(q(h, '#baselineView [data-region="baseline-review"]')).not.toBeNull() },
  {
    act: 'baseline-approve-all', variant: 'approve all in the banner', state: baselineState, sel: act('baseline-approve-all'),
    posts: [{ type: 'baseline-approve-all', blockId: 'baseline-review' }], rid: true,
  },
  {
    act: 'baseline-send-rejections', variant: 'one rejected entry in the banner', state: rejectedBaselineState,
    sel: act('baseline-send-rejections'),
    posts: [{ type: 'baseline-send-rejections', blockId: 'baseline-review' }], rid: true,
  },
  {
    act: 'baseline-approve', variant: 'one entry', state: baselineState, prep: openBaselines, sel: act('baseline-approve', '[data-role="approve"]'),
    posts: [{ type: 'baseline-approve', blockId: 'baseline-review', indices: [0] }], rid: true,
  },
  {
    act: 'baseline-approve', variant: 'every theme of one screenshot', state: groupState, prep: openBaselines,
    sel: act('baseline-approve', ':not([data-role])[data-indices="0,1"]'),
    posts: [{ type: 'baseline-approve', blockId: 'baseline-review', indices: [0, 1] }], rid: true,
  },
  { act: 'baseline-filter', state: baselineState, prep: openBaselines, sel: act('baseline-filter', '[data-filter="all"]'), posts: [], pendingSel: false, after: (h) => expect(q(h, act('baseline-filter', '[data-filter="all"]'))!.getAttribute('aria-pressed')).toBe('true') },
  { act: 'baseline-select', state: baselineState, prep: openBaselines, sel: act('baseline-select', '[data-index="1"]'), posts: [], pendingSel: false, after: (h) => expect(q(h, '.bllist [aria-current="true"]')!.getAttribute('data-index')).toBe('1') },
  { act: 'baseline-view', state: baselineState, prep: openBaselines, sel: act('baseline-view', '[data-view="sbs"]'), posts: [], pendingSel: false },
  { act: 'baseline-zoom', state: baselineState, prep: openBaselines, sel: act('baseline-zoom'), posts: [], pendingSel: false, after: (h) => expect(q(h, '.blstage')!.classList.contains('zoom')).toBe(true) },
  { act: 'baseline-next', state: baselineState, prep: openBaselines, sel: act('baseline-next'), posts: [], pendingSel: false, after: (h) => expect(q(h, '.bllist [aria-current="true"]')!.getAttribute('data-index')).toBe('1') },
  { act: 'baseline-prev', state: baselineState, prep: (h) => { openBaselines(h); clickEl(q(h, act('baseline-next'))!); }, sel: act('baseline-prev'), posts: [], pendingSel: false },
  { act: 'baseline-reject-open', state: baselineState, prep: openBaselines, sel: act('baseline-reject-open'), posts: [], pendingSel: false },
  {
    act: 'baseline-reject-cancel', state: baselineState, prep: openRejectForm,
    sel: act('baseline-reject-cancel'), posts: [], pendingSel: false,
  },
  {
    act: 'baseline-reject', variant: 'empty reason is refused locally', state: baselineState, prep: openRejectForm,
    sel: act('baseline-reject'), posts: [], pendingSel: false,
  },
  {
    act: 'baseline-reject', variant: 'with a reason', state: baselineState,
    prep: (h) => {
      openRejectForm(h);
      const ta = h.query<HTMLTextAreaElement>('#blreason-0')!;
      ta.value = '  button is clipped  ';
      ta.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    },
    sel: act('baseline-reject'),
    posts: [{ type: 'baseline-reject', blockId: 'baseline-review', index: 0, reason: 'button is clipped' }], rid: true,
  },

  {
    act: 'toggle-graph-view', state: graphState, sel: act('toggle-graph-view'), posts: [], pendingSel: false,
    after: (h) => expect(q(h, act('toggle-graph-view'))!.getAttribute('aria-pressed')).toBe('true'),
  },
  {
    // T1393: the capped gate list expands in place, from local state only.
    act: 'toggle-evidence-rows', state: cappedGatesState,
    prep: (h) => {
      const gates = q(h, '[data-proc-id="uat:gates"]');
      if (gates && !(gates as HTMLDetailsElement).open) clickEl(q(h, '[data-proc-id="uat:gates"] > summary')!);
    },
    sel: act('toggle-evidence-rows'), posts: [], pendingSel: false,
    after: (h) => {
      expect(q(h, act('toggle-evidence-rows'))!.getAttribute('aria-expanded')).toBe('true');
      expect(h.queryAll('.gate-row').length).toBe(11);
    },
  },
  {
    act: 'artifact-findings-repo', state: artifactFindingsState,
    prep: ensureClick('[data-art-open="uat-report"]', act('artifact-findings-repo', '[data-repo="/wt/api"]')),
    sel: act('artifact-findings-repo', '[data-repo="/wt/api"]'), posts: [], pendingSel: false,
    after: (h) => expect(q(h, act('artifact-findings-repo', '[data-repo="/wt/api"]'))!.getAttribute('aria-pressed')).toBe('true'),
  },

  // --- artifacts -----------------------------------------------------------
  {
    act: 'artifact-open-resource', state: artifactState, prep: ensureClick('[data-art-open="uat-report"]', act('artifact-open-resource')),
    sel: act('artifact-open-resource', '[data-index="1"]'), posts: [{ type: 'artifact-open-resource', artifactId: 'uat-report', index: 1 }], rid: true,
  },
  ...(
    [
      ['stored-artifact-open', 'latest', '.sa-main ', { type: 'stored-artifact-open', path: 'web/docs/a.md', sha: 'sha-new' }, '[data-sha="sha-new"]'],
      ['stored-artifact-live', '', '', { type: 'stored-artifact-live', path: 'web/docs/a.md' }, ''],
      ['stored-artifact-diff', '', '', { type: 'stored-artifact-diff', path: 'web/docs/a.md', from: 'sha-old', to: 'sha-new' }, ''],
      ['stored-artifact-reveal', '', '', { type: 'stored-artifact-reveal' }, ''],
      ['stored-artifact-purge', '', '', { type: 'stored-artifact-purge' }, ''],
    ] as const
  ).map(([a, , scope, msg, extra]): ParityCase => ({
    act: a,
    variant: scope ? 'latest revision' : undefined,
    state: () => ({ ...artifactState(), ...storedState() }),
    prep: ensureClick('#artPanel [data-art="index"]', act(a)),
    sel: scope + act(a, extra),
    posts: [msg],
    rid: true,
  })),
];

/** Acts the guard accepts without a case — each with the reason it cannot be driven through the DOM. */
export const NOT_COVERED: Readonly<Record<string, string>> = {
};
