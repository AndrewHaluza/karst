import { describe, expect, it } from 'vitest';
import { ciNowView } from '../../model/inside/ciNow.js';
import { shipProcesses, type ShipProcessesInput } from '../../model/inside/ship.js';
import type { EvidenceRow, InsideProcessView, InsideStageView, ShipPrView } from '../../model/inside/types.js';
import { withCiNow } from './stateInside.js';

const NOW = '2026-07-20T12:30:00.000Z';

function pr(repo: string, over: Partial<ShipPrView> = {}): ShipPrView {
  return { repo, number: null, status: null, headRef: null, baseRef: null, mergedAt: null, ...over };
}

function processes(over: Partial<ShipProcessesInput> = {}): InsideProcessView[] {
  return shipProcesses({
    cell: { stageKey: 'ship', status: 'running', startedAt: NOW } as ShipProcessesInput['cell'],
    evidence: { run: undefined, repos: {} },
    prs: [],
    mergeChecks: [],
    now: NOW,
    ...over,
  } as ShipProcessesInput);
}

/**
 * The stage shell `stateInside.ts` builds around the same processes: its live
 * line names the first running (else waiting) row, as `liveFor` does.
 */
function stageOf(rows: readonly InsideProcessView[]): InsideStageView {
  const active = rows.find((p) => p.status === 'run') ?? rows.find((p) => p.status === 'wait');
  return {
    stageKey: 'ship',
    title: 'Ship',
    dot: 'run',
    clock: '',
    ...(active ? { live: { status: active.status === 'run' ? ('run' as const) : ('wait' as const), label: active.label } } : {}),
    processes: [...rows],
    blurb: '',
  };
}

function mergeRows(view: InsideStageView): readonly EvidenceRow[] {
  const merge = view.processes.find((p) => p.id === 'merge');
  if (merge?.evidence?.kind !== 'rows') throw new Error('no merge rows');
  return merge.evidence.rows;
}

const CI = { status: 'run' as const, label: 'GitHub CI', detail: 'api #88 · 2 of 5 passed, 3 pending' };

describe('withCiNow (T1422)', () => {
  it('fills the empty live slot with the CI line and states the Merge step on the open row', () => {
    const before = stageOf(processes({ prs: [pr('/api', { number: 88, status: 'open' })], ciOpen: true, ciWaiting: true, repoNameFor: () => 'api' }));
    const after = withCiNow(before, ciNowView({ waiting: [{ label: 'api', number: 88, total: 5, passed: 2, pending: 3 }] }), false);
    expect(after.live).toEqual(CI);
    expect(mergeRows(after)[0]!.detail).toBe('#88 · not merged yet · after CI is green');
    // New objects: the source view and its rows are untouched.
    expect(before.live).toEqual({ status: 'run', label: 'Merge' });
    expect(mergeRows(before)[0]!.detail).toBe('#88 · not merged yet');
  });

  it('states the Merge step on open rows only, never on a draft, closed or merged one', () => {
    const before = stageOf(
      processes({
        prs: [
          pr('/api', { number: 88, status: 'open' }),
          pr('/web', { number: 42, status: 'draft' }),
          pr('/docs', { number: 7, status: 'merged', mergedAt: NOW }),
        ],
        ciOpen: true,
        ciWaiting: true,
        repoNameFor: (repo) => repo.replace('/', ''),
      }),
    );
    const after = withCiNow(before, ciNowView({ waiting: [{ label: 'api', number: 88, total: 5, passed: 2, pending: 3 }] }), false);
    const rows = mergeRows(after);
    expect(rows.map((r) => r.label)).toEqual(['api · open', 'web · draft', 'docs · merged']);
    expect(rows[0]!.detail).toBe('#88 · not merged yet · after CI is green');
    expect(rows[1]!.detail).not.toContain('after CI is green');
    expect(rows[2]!.detail).not.toContain('after CI is green');
  });

  it('keeps a running ship step’s own live line (Push), and still states the Merge step', () => {
    const before = stageOf(
      processes({
        evidence: {
          run: undefined,
          repos: {
            '/api': {
              steps: { push: { status: 'running', detail: '', startedAt: NOW, endedAt: null } },
              commits: [],
              intents: {},
            },
          },
        } as unknown as ShipProcessesInput['evidence'],
        prs: [pr('/api', { number: 88, status: 'open' })],
        ciOpen: true,
        ciWaiting: true,
        repoNameFor: () => 'api',
      }),
    );
    expect(before.live?.label).toBe('Push');
    const after = withCiNow(before, ciNowView({ waiting: [{ label: 'api', number: 88, total: 5, passed: 2, pending: 3 }] }), false);
    expect(after.live).toEqual(before.live);
    expect(after.live?.label).toBe('Push');
    expect(mergeRows(after)[0]!.detail).toBe('#88 · not merged yet · after CI is green');
  });

  it('lets the CI line win over a Merge run and a pending Auto-fix row, which only wait on CI', () => {
    const before = stageOf(
      processes({
        prs: [pr('/api', { number: 88, status: 'open' })],
        ciOpen: true,
        ciWaiting: true,
        autofix: { state: 'pending', message: 'CI running for api #88. Auto-fix waits.', attempts: [], steps: [], stopAfterRequested: false },
        repoNameFor: () => 'api',
      }),
    );
    // The stage's own derivation names the Auto-fix row; both it and Merge are the CI wait.
    expect(before.live?.label).toBe('Auto-fix');
    const after = withCiNow(before, ciNowView({ waiting: [{ label: 'api', number: 88, total: 5, passed: 2, pending: 3 }] }), true);
    expect(after.live).toEqual(CI);
  });

  it('changes nothing when the host states no CI wait (CI green, or a blocked ticket)', () => {
    const before = stageOf(processes({ prs: [pr('/api', { number: 88, status: 'open' })] }));
    expect(withCiNow(before, undefined, false)).toBe(before);
    expect(mergeRows(withCiNow(before, undefined, false))[0]!.detail).toBe('#88 · not merged yet');
  });
});
