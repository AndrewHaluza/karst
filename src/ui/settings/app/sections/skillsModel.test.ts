/**
 * The Skills tab's draft arithmetic (T1430, D844): role toggles, the last-role
 * delete and the empty-block delete that keeps an unchanged manifest
 * byte-identical.
 */
import { describe, it, expect } from 'vitest';
import type { Manifest } from '../../../../manifest/types.js';
import { manifest as buildManifest } from '../../../../manifest/fixtures.js';
import {
  hasSkillPackRole,
  setSkillPackRoles,
  skillPackRoles,
  toggleSkillPackRole,
} from './skillsModel.js';

const BASE: Manifest = buildManifest({}, {});

const manifestWith = (packs: Manifest['skillPacks']): Manifest => ({ ...BASE, skillPacks: packs });

describe('skillsModel — role chips edit the draft', () => {
  it('adds a role to an absent pack and keeps the canonical role order', () => {
    const next = toggleSkillPackRole(BASE, 'karst-browser', 'uatTester');
    expect(next.skillPacks).toEqual({ 'karst-browser': { roles: ['uatTester'] } });
    expect(hasSkillPackRole(next, 'karst-browser', 'uatTester')).toBe(true);
    expect(hasSkillPackRole(next, 'karst-browser', 'implementation')).toBe(false);
  });

  it('adds implementation before uatTester whatever the click order', () => {
    const afterUat = toggleSkillPackRole(BASE, 'karst-browser', 'uatTester');
    const both = toggleSkillPackRole(afterUat, 'karst-browser', 'implementation');
    expect(skillPackRoles(both, 'karst-browser')).toEqual(['implementation', 'uatTester']);
  });

  it('removes a role and keeps the other', () => {
    const both = manifestWith({ 'karst-browser': { roles: ['implementation', 'uatTester'] } });
    const next = toggleSkillPackRole(both, 'karst-browser', 'uatTester');
    expect(next.skillPacks).toEqual({ 'karst-browser': { roles: ['implementation'] } });
  });

  it('deletes the pack key when the last role is removed', () => {
    const only = manifestWith({ 'karst-browser': { roles: ['uatTester'] } });
    const next = toggleSkillPackRole(only, 'karst-browser', 'uatTester');
    expect('skillPacks' in next).toBe(false);
    expect(next).toEqual(BASE);
  });

  it('keeps the other pack when one pack’s last role is removed', () => {
    const two = manifestWith({
      'karst-browser': { roles: ['uatTester'] },
      'karst-other': { roles: ['implementation'] },
    });
    const next = toggleSkillPackRole(two, 'karst-browser', 'uatTester');
    expect(next.skillPacks).toEqual({ 'karst-other': { roles: ['implementation'] } });
  });

  it('deletes an emptied skillPacks block, so the manifest is unchanged', () => {
    const next = setSkillPackRoles(manifestWith({ 'karst-browser': { roles: ['uatTester'] } }), 'karst-browser', []);
    expect('skillPacks' in next).toBe(false);
    expect(JSON.stringify(next)).toBe(JSON.stringify(BASE));
  });

  it('canonicalizes an out-of-order roles list', () => {
    const messy = manifestWith({ 'karst-browser': { roles: ['uatTester', 'implementation'] } });
    expect(skillPackRoles(messy, 'karst-browser')).toEqual(['implementation', 'uatTester']);
  });
});
