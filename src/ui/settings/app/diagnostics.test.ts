/**
 * Error attribution + local validation counts (SET-4, SET-5, SET-6, SET-12).
 *
 * Pure selectors: no React, no DOM. They run in plain node because everything
 * here has to be usable from both the reducer and the component render pass.
 */
import { describe, expect, it } from 'vitest';
import type { Manifest } from '../../../manifest/types.js';
import {
  applyQuotaPatch,
  fieldFaultFor,
  firstSectionWithLocalError,
  hasInlineFieldFault,
  localFieldErrors,
  manifestFaultDetail,
  sectionForError,
} from './diagnostics.js';

const manifest = (partial: Record<string, unknown>): Manifest =>
  partial as unknown as Manifest;

describe('manifestFaultDetail (SET-5)', () => {
  it('strips both file prefixes, with and without a path suffix', () => {
    expect(manifestFaultDetail('Invalid karst.yml: host must be a non-empty string')).toBe(
      'host must be a non-empty string',
    );
    expect(manifestFaultDetail('karst.yml: repositories[1] is not a mapping')).toBe(
      'repositories[1] is not a mapping',
    );
    expect(manifestFaultDetail('Invalid karst.yml (/repo/karst.yml): portRange min exceeds max')).toBe(
      'portRange min exceeds max',
    );
    expect(manifestFaultDetail(null)).toBe('');
  });

  it('routes a load-time repositories fault to Repositories (SET-5)', () => {
    expect(sectionForError('karst.yml: repositories[1] is not a mapping')).toBe('services');
  });
});

describe('inline field faults (SET-6)', () => {
  it('recognises the autopilot fields on the Autopilot tab only', () => {
    const fault = 'Invalid karst.yml: autopilot.conflicts.maxRounds must be a whole number of at least 1';
    expect(fieldFaultFor(fault, 'autopilot.conflicts.maxRounds')).toBe(
      'Enter a whole number of at least 1.',
    );
    expect(hasInlineFieldFault(fault, 'autopilot')).toBe(true);
    expect(hasInlineFieldFault(fault, 'general')).toBe(false);
  });

  it('does not hide a banner for a field the tab does not render', () => {
    const fault = 'Invalid karst.yml: conventions.branchName must include {slug}';
    expect(hasInlineFieldFault(fault, 'autopilot')).toBe(false);
    expect(hasInlineFieldFault(null, 'autopilot')).toBe(false);
  });
});

describe('localFieldErrors (SET-4 + SET-12)', () => {
  it('reports nothing for a defaulted manifest', () => {
    expect(localFieldErrors(manifest({}))).toEqual({});
  });

  it('counts each invalid stall field on Quality', () => {
    const draft = manifest({
      review: { stallDetection: { enabled: true, sameFileRounds: 0, repeatedFindingRounds: 0 } },
    });
    expect(localFieldErrors(draft)).toEqual({ quality: 2 });
  });

  it('counts the tester evidence fields when the rule is on', () => {
    const draft = manifest({
      uat: {
        testerObservations: {
          requireEvidence: { file: '/absolute/**', whenChanged: [] },
        },
      },
    });
    expect(localFieldErrors(draft)).toEqual({ quality: 2 });
  });

  it('counts each invalid remote field on Agents, and nothing for a valid remote (T1415)', () => {
    const valid = { host: 'vm.example', user: 'dev', mode: 'direct', remoteDir: '/srv/karst' };
    expect(localFieldErrors(manifest({ remotes: { devbox: valid } }))).toEqual({});
    const draft = manifest({
      remotes: {
        devbox: { ...valid, port: 99999 },
        'Bad Name': { ...valid, keyPath: '/etc/passwd', allowHostServices: 'yes' },
      },
    });
    expect(localFieldErrors(draft)).toEqual({ agents: 4 });
    const fields = manifest({ remotes: { devbox: { host: '-x', user: '', mode: 'other', remoteDir: 'rel', port: Number.NaN } } });
    expect(localFieldErrors(fields)).toEqual({ agents: 5 });
  });

  it('ignores a disabled stall rule', () => {
    const draft = manifest({
      review: { stallDetection: { enabled: false, sameFileRounds: 0, repeatedFindingRounds: 0 } },
    });
    expect(localFieldErrors(draft)).toEqual({});
  });

  it('returns the first nav section that has errors', () => {
    expect(firstSectionWithLocalError({ quality: 1 }, ['general', 'quality'])).toBe('quality');
    expect(firstSectionWithLocalError({}, ['general', 'quality'])).toBeNull();
  });
});

describe('applyQuotaPatch (Q4-SAVE)', () => {
  it('sets a key, deletes on null and resolves an emptied block to the default', () => {
    const base = manifest({ host: 'localhost', quota: { warnThresholdPct: 70 } });
    expect(applyQuotaPatch(base, { claudeOauthUsageApi: true }).quota).toEqual({
      warnThresholdPct: 70,
      claudeOauthUsageApi: true,
    });
    // The host writes no quota block, but validateManifest resolves the
    // default in the manifest it pushes; the draft must agree or the field
    // snaps from blank back to 80 on the next push.
    expect(applyQuotaPatch(base, { warnThresholdPct: null }).quota).toEqual({ warnThresholdPct: 80 });
    expect(applyQuotaPatch(manifest({ host: 'localhost' }), { warnThresholdPct: 90 }).quota).toEqual({
      warnThresholdPct: 90,
    });
    // A patch never names an unrelated key; it only merges over what is there.
    expect(applyQuotaPatch(base, { claudeGlobalStatusline: true }).quota).toEqual({
      warnThresholdPct: 70,
      claudeGlobalStatusline: true,
    });
  });

  it('runs the host validator, so clearing one key beside a sibling re-fills the default', () => {
    // setQuota deletes warnThresholdPct, then validateQuota({ claudeGlobalStatusline })
    // re-fills 80 before the write. The local mirror must agree, or the field
    // snaps back and Agents stays dirty against a baseline the file never held.
    const base = manifest({ host: 'localhost', quota: { warnThresholdPct: 90, claudeGlobalStatusline: true } });
    expect(applyQuotaPatch(base, { warnThresholdPct: null }).quota).toEqual({
      warnThresholdPct: 80,
      claudeGlobalStatusline: true,
    });
  });
});
