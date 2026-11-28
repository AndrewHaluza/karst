import { describe, expect, it } from 'vitest';
import { CI_MERGE_NEXT, ciNowView } from './ciNow.js';

const waiting = { label: 'extention', number: 1090, total: 14, passed: 13, pending: 1 };

describe('ciNowView (T1140)', () => {
  it('states the live CI line and the Merge step for one PR', () => {
    expect(ciNowView({ waiting: [waiting] })).toEqual({
      live: { status: 'run', label: 'GitHub CI', detail: 'extention #1090 · 13 of 14 passed, 1 pending' },
      mergeNext: 'after CI is green',
    });
  });

  it('names a PR with no number by its label alone', () => {
    const view = ciNowView({ waiting: [{ label: 'extention', number: null, total: 2, passed: 1, pending: 1 }] });
    expect(view!.live.detail).toBe('extention · 1 of 2 passed, 1 pending');
  });

  it('sums several PRs and names each', () => {
    const view = ciNowView({ waiting: [waiting, { label: 'web', number: 7, total: 4, passed: 1, pending: 3 }] });
    expect(view!.live.detail).toBe('extention #1090, web #7 · 14 of 18 passed, 4 pending');
  });

  it('states one Merge step, shared by every caller', () => {
    expect(CI_MERGE_NEXT).toBe('after CI is green');
  });

  it('has no line when nothing waits', () => {
    expect(ciNowView({ waiting: [] })).toBeUndefined();
  });
});
