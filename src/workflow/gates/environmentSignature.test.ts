import { describe, expect, it } from 'vitest';
import {
  ENVIRONMENT_SIGNATURE_PREFIX,
  environmentSignature,
  signatureOfSummary,
  summarizeWithSignature,
} from './environmentSignature.js';

describe('environmentSignature', () => {
  it.each([
    ['a test timeout', 'visual', 'Error: Test exceeded the test timeout of 60000ms', 'a gate or test timeout'],
    ['a webServer timeout', 'visual', 'Error: Timed out waiting 120000ms from config.webServer.', 'a gate or test timeout'],
    ['an unparseable base check', 'test:unit', 'base check skipped: some vitest failures are not parseable test ids', 'the base check could not parse the vitest failures'],
    ['a non-screenshot failure', 'visual', '1 failure is not a screenshot mismatch: [layout] layout.teardown', 'a failure that is not a screenshot mismatch'],
    ['plural non-screenshot failures', 'visual', '3 failures are not screenshot mismatches: x', 'a failure that is not a screenshot mismatch'],
    ['a non-screenshot failure that is a Playwright test timeout', 'visual', '1 failure is not a screenshot mismatch: [dark] pages — Test timeout of 30000ms exceeded.', 'a failure that is not a screenshot mismatch'],
    ['the port window', 'test:integration', 'no free window of 4 ports in [4100, 4200]', 'no free port window'],
    ['a fixture spawn timeout', 'visual', '[WebServer] Failed to generate fixtures: Command failed: spawnSync /bin/sh ETIMEDOUT', 'a gate or test timeout'],
    ['a fixture spawn timeout with ANSI codes', 'visual', '\u001b[2m[WebServer]\u001b[22m Failed to generate fixtures: spawnSync /bin/sh ETIMEDOUT', 'a gate or test timeout'],
    ['a web server that cannot start', 'visual', 'Error: Process from config.webServer was not able to start. Exit code: 1', 'the gate web server could not start'],
    ['a web server that cannot start with ANSI codes', 'visual', '\u001b[31mError: Process from config.webServer was not able to start.\u001b[0m', 'the gate web server could not start'],
  ])('%s gives a reason', (_label, gate, output, reason) => {
    expect(environmentSignature(gate, output)).toBe(reason);
  });

  it('returns null for a visual run with more screenshot failures than the base-check cap', () => {
    // T1325: the cap line is a ticket failure, not an environment fault. The brief carries
    // the re-record rule and the host spends no re-run on the same head.
    expect(environmentSignature('visual', '92 screenshots fail (cap 40): too many for a per-screenshot base check; the base was not checked')).toBeNull();
    expect(environmentSignature('visual', 'flake re-run skipped: 41 screenshots fail (cap 40), a real break')).toBeNull();
  });

  it('returns null for a layout ledger verdict failure', () => {
    // T1423: the ledger verdict is a deterministic assertion (a NEW or STALE entry), so a re-run
    // gives the same result and the host must not spend one before the fix brief.
    expect(
      environmentSignature('visual', '1 failure is not a screenshot mismatch: [layout-teardown] layout ledger verdict — Error: 1 NEW layout failure(s): x'),
    ).toBeNull();
  });

  it('returns null for a mixed run that has a timeout and a layout ledger verdict', () => {
    const output = [
      '2 failures are not screenshot mismatches: [dark] pages — Test timeout of 30000ms exceeded.; [layout-teardown] layout ledger verdict — Error: 1 NEW layout failure(s): x',
    ].join('\n');
    expect(environmentSignature('visual', output)).toBeNull();
  });

  it('returns null for the stored-summary shape of the T1415 layout ledger run', () => {
    const output = [
      '1 failure is not a screenshot mismatch: [layout-teardown] layout ledger verdict — Error: 1 NEW layout failure(s): x',
      '1 failed',
      '[layout-teardown] › tests/visual/layout.teardown.ts:105:1 › layout ledger verdict',
    ].join('\n');
    expect(environmentSignature('visual', output)).toBeNull();
  });

  it('keeps the timeout signature when the ledger verdict test passed in the list output', () => {
    const output = [
      '  ✘  12 [dark] › tests/visual/pages.spec.ts:20:1 › pages (30.0s)',
      '  ✓  40 [layout-teardown] › tests/visual/layout.teardown.ts:105:1 › layout ledger verdict (15ms)',
      '  1 failed',
      '    [dark] › tests/visual/pages.spec.ts:20:1 › pages',
      '  39 passed (2.1m)',
      '1 failure is not a screenshot mismatch: [dark] pages — Test timeout of 30000ms exceeded.',
    ].join('\n');
    expect(environmentSignature('visual', output)).toBe('a failure that is not a screenshot mismatch');
  });

  it('returns null when a failed ledger verdict list line is past the names of the base-check line', () => {
    const output = [
      '  ✘  40 [layout-teardown] › tests/visual/layout.teardown.ts:105:1 › layout ledger verdict (15ms)',
      '6 failures are not screenshot mismatches: [dark] a — Test timeout of 30000ms exceeded.; +1 more',
    ].join('\n');
    expect(environmentSignature('visual', output)).toBeNull();
  });

  it('returns null when the failed summary block names the ledger verdict', () => {
    const output = [
      '  2 failed',
      '    [dark] › tests/visual/pages.spec.ts:20:1 › pages',
      '    [layout-teardown] › tests/visual/layout.teardown.ts:105:1 › layout ledger verdict',
      '  39 passed (2.1m)',
      '6 failures are not screenshot mismatches: [dark] a — Test timeout of 30000ms exceeded.; +1 more',
    ].join('\n');
    expect(environmentSignature('visual', output)).toBeNull();
  });

  it('keeps the timeout signature when the ledger verdict is only in a flaky summary block', () => {
    const output = [
      '  1 failed',
      '    [dark] › tests/visual/pages.spec.ts:20:1 › pages',
      '  1 flaky',
      '    [layout-teardown] › tests/visual/layout.teardown.ts:105:1 › layout ledger verdict',
      '1 failure is not a screenshot mismatch: [dark] pages — Test timeout of 30000ms exceeded.',
    ].join('\n');
    expect(environmentSignature('visual', output)).toBe('a failure that is not a screenshot mismatch');
  });

  it('returns null for a visual ticket break line', () => {
    expect(environmentSignature('visual', 'ticket breaks (pass at the base, fail here) — 1:\n  - settings-a')).toBeNull();
  });

  it('returns null for an assertion failure', () => {
    expect(environmentSignature('test:unit', 'FAIL a.test.ts > x\nAssertionError: expected 1 to be 2')).toBeNull();
  });

  it('returns null when a test title only names ETIMEDOUT', () => {
    expect(environmentSignature('test:unit', 'FAIL a.test.ts > maps ETIMEDOUT to a retry\nAssertionError: expected 1 to be 2')).toBeNull();
  });

  it('returns null for a spawnSync failure that is not a timeout', () => {
    expect(environmentSignature('visual', 'Failed to generate fixtures: spawnSync /bin/sh ENOENT')).toBeNull();
  });

  it('gives a signature for a gate timeout with no real failure before it', () => {
    expect(environmentSignature('visual', 'running 300 tests\nCommand timed out after 2700000ms\n')).toBe(
      'the gate timed out with no failing test or screenshot before it',
    );
  });

  it('gives no signature for a gate timeout after a screenshot mismatch', () => {
    const out = 'Error: 1200 pixels (ratio 0.02 of all image pixels) are different.\nCommand timed out after 2700000ms';
    expect(environmentSignature('visual', out)).toBeNull();
    expect(environmentSignature('visual', 'Expected an image 800px by 600px, received 1px\nCommand timed out after 5ms')).toBeNull();
  });

  it('gives no signature for a gate timeout after a failing test line', () => {
    expect(environmentSignature('test:unit', ' FAIL a.test.ts > x\nCommand timed out after 5ms'.replace(' FAIL', 'FAIL'))).toBeNull();
    expect(environmentSignature('test:unit', '  × a.test.ts > x 12ms\nCommand timed out after 5ms')).toBeNull();
    expect(environmentSignature('test:unit', 'FAIL a.test.ts\nCommand timed out after 5ms')).toBeNull();
  });

  it('gives no signature for a gate timeout after a Playwright failure mark', () => {
    for (const line of ['  ✘  12 [chromium] › a.visual.ts:3:1 › title (1.2s)', '  1) [chromium] › a.visual.ts:3:1 › title', '  11 failed']) {
      expect(environmentSignature('visual', `${line}\nCommand timed out after 2700000ms`)).toBeNull();
    }
  });

  it('returns null for empty output', () => {
    expect(environmentSignature('lint', '')).toBeNull();
  });

  it('strips ANSI before it matches', () => {
    expect(environmentSignature('visual', '\u001b[31mexceeded the test timeout\u001b[0m')).toBe('a gate or test timeout');
  });
});

describe('summarizeWithSignature', () => {
  it('leads the summary with the signature line', () => {
    const s = summarizeWithSignature('visual', 'boom\nexceeded the test timeout of 5ms');
    expect(s?.startsWith(`${ENVIRONMENT_SIGNATURE_PREFIX} a gate or test timeout\n`)).toBe(true);
    expect(signatureOfSummary(s)).toBe('a gate or test timeout');
  });

  it('keeps the plain summary when no signature matches', () => {
    expect(summarizeWithSignature('lint', 'error: bad')).toBe('error: bad');
    expect(signatureOfSummary('error: bad')).toBeNull();
  });

  it('returns null for blank output', () => {
    expect(summarizeWithSignature('lint', '  ')).toBeNull();
    expect(signatureOfSummary(null)).toBeNull();
  });

  it('finds the signature although the 600-char tail cut it', () => {
    const output = `exceeded the test timeout\n${'x'.repeat(50)}\n`.repeat(1) + Array.from({ length: 30 }, (_, i) => `line ${i} ${'y'.repeat(40)}`).join('\n');
    expect(signatureOfSummary(summarizeWithSignature('visual', output))).toBe('a gate or test timeout');
  });

  it('names the port window when the unparseable-failure line also appears', () => {
    const output = [
      'Error: no free window of 140 ports in [28600, 29000] — a previous run probably leaked servers',
      'base check skipped: some vitest failures are not parseable',
    ].join('\n');
    expect(environmentSignature('integration', output)).toBe('no free port window');
  });
});
