import { describe, expect, it } from 'vitest';
import { ManifestError } from '../error.js';
import { validateSkillPacks } from './skillPacks.js';

const KNOWN = ['karst-fake'] as const;

describe('validateSkillPacks', () => {
  it('returns undefined when the file declares none', () => {
    expect(validateSkillPacks(undefined, KNOWN)).toBeUndefined();
  });

  it('accepts a known pack granted a role', () => {
    expect(validateSkillPacks({ 'karst-fake': { roles: ['implementation'] } }, KNOWN)).toEqual({
      'karst-fake': { roles: ['implementation'] },
    });
  });

  it('accepts both roles on one pack', () => {
    expect(
      validateSkillPacks({ 'karst-fake': { roles: ['implementation', 'uatTester'] } }, KNOWN),
    ).toEqual({ 'karst-fake': { roles: ['implementation', 'uatTester'] } });
  });

  it('refuses an unknown pack id and names the known packs', () => {
    expect(() => validateSkillPacks({ 'karst-nope': { roles: ['implementation'] } }, KNOWN)).toThrow(
      /unknown skill pack id "karst-nope" — known packs: karst-fake/,
    );
  });

  it('names "(none bundled)" when no pack is known', () => {
    expect(() => validateSkillPacks({ 'karst-fake': { roles: ['implementation'] } }, [])).toThrow(
      /known packs: \(none bundled\)/,
    );
  });

  it('refuses an id outside the karst-<slug> grammar (including the karst server)', () => {
    expect(() => validateSkillPacks({ karst: { roles: ['implementation'] } }, KNOWN)).toThrow(
      /pack id must match .*and must not be "karst"/,
    );
  });

  it('refuses an unknown role and names the known roles', () => {
    expect(() =>
      validateSkillPacks({ 'karst-fake': { roles: ['review'] } }, KNOWN),
    ).toThrow(/must be one of: implementation, uatTester \(got "review"\)/);
  });

  it('refuses a duplicate role', () => {
    expect(() =>
      validateSkillPacks({ 'karst-fake': { roles: ['implementation', 'implementation'] } }, KNOWN),
    ).toThrow(/names "implementation" twice/);
  });

  it('refuses empty or missing roles', () => {
    expect(() => validateSkillPacks({ 'karst-fake': { roles: [] } }, KNOWN)).toThrow(
      /roles must be a non-empty array of: implementation, uatTester/,
    );
    expect(() => validateSkillPacks({ 'karst-fake': {} }, KNOWN)).toThrow(/roles must be a non-empty/);
  });

  it('refuses an unknown key beside roles', () => {
    expect(() =>
      validateSkillPacks({ 'karst-fake': { roles: ['implementation'], extra: true } }, KNOWN),
    ).toThrow(/skillPacks\.karst-fake has unknown key "extra"/);
  });

  it('refuses a non-mapping block', () => {
    expect(() => validateSkillPacks([], KNOWN)).toThrow(ManifestError);
    expect(() => validateSkillPacks('nope', KNOWN)).toThrow(/must be a mapping/);
  });

  it('accepts 50 packs and refuses 51', () => {
    const packs = (n: number) =>
      Object.fromEntries(
        Array.from({ length: n }, (_, i) => [`karst-p${i}`, { roles: ['implementation'] }]),
      );
    const fifty = packs(50);
    expect(Object.keys(validateSkillPacks(fifty, Object.keys(fifty)) ?? {})).toHaveLength(50);
    expect(() => validateSkillPacks(packs(51), Object.keys(packs(51)))).toThrow(
      /skillPacks accepts at most 50 packs/,
    );
  });
});
