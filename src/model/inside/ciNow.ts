/**
 * The ship header's CI reading (T1140, T1422): while GitHub CI runs and nothing needs the user, the stage's live slot
 * states who works and how far CI is, and each waiting Merge row states what comes after it. It restates facts the
 * rows hold, never a row's own text (the header is not a second process row).
 */
import type { InsideLiveView } from './types.js';

/** The step after a green CI, appended to the open Merge rows (T1422). */
export const CI_MERGE_NEXT = 'after CI is green';

/** One open PR whose checks pend. */
export interface CiWaitingPr {
  readonly label: string;
  readonly number: number | null;
  readonly total: number;
  readonly passed: number;
  readonly pending: number;
}

export interface CiNowInput {
  readonly waiting: readonly CiWaitingPr[];
}

/** The CI live line and the Merge step, or absent when no PR waits. */
export interface CiNowView {
  readonly live: InsideLiveView;
  readonly mergeNext: string;
}

export function ciNowView(input: CiNowInput): CiNowView | undefined {
  const { waiting } = input;
  if (waiting.length === 0) return undefined;
  const names = waiting.map((w) => (w.number === null ? w.label : `${w.label} #${w.number}`)).join(', ');
  const sum = (pick: (w: CiWaitingPr) => number): number => waiting.reduce((n, w) => n + pick(w), 0);
  return {
    live: {
      status: 'run',
      label: 'GitHub CI',
      detail: `${names} · ${sum((w) => w.passed)} of ${sum((w) => w.total)} passed, ${sum((w) => w.pending)} pending`,
    },
    mergeNext: CI_MERGE_NEXT,
  };
}
