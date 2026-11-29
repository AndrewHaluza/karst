import { describe, expect, it } from 'vitest';
import type { Manifest } from '../manifest/types.js';
import {
  BUNDLED_SKILL_PACKS,
  isSkillPackId,
  resolveSkillPacks,
  type SkillPack,
} from './registry.js';

/** A pack registered in the TEST only; the shipped registry stays empty. */
function fakePack(over: Partial<SkillPack> = {}): SkillPack {
  return {
    id: 'karst-fake',
    label: 'Fake',
    description: 'A fake pack',
    roles: ['implementation', 'uatTester'],
    skillMd: () => '# Fake pack\n',
    promptNote: 'Use the fake tools.',
    server: () => ({ command: 'node', args: ['/fake/server.js'] }),
    available: () => ({ ok: true }),
    ...over,
  };
}

const manifestWith = (
  packs: NonNullable<Manifest['skillPacks']>,
): Pick<Manifest, 'skillPacks'> => ({ skillPacks: packs });
const ctx = { headless: false };

describe('BUNDLED_SKILL_PACKS', () => {
  it('ships no pack in this ticket, so nothing changes for a user', () => {
    expect(BUNDLED_SKILL_PACKS).toEqual([]);
  });
});

describe('isSkillPackId', () => {
  it('accepts karst-<lowercase slug> and refuses everything else', () => {
    for (const ok of ['karst-fake', 'karst-browser', 'karst-a1']) expect(isSkillPackId(ok)).toBe(true);
    for (const bad of ['karst', 'karst-', 'fake', 'Karst-fake', 'karst-Fake', 'karst_fake', 'karst-fake ']) {
      expect(isSkillPackId(bad), bad).toBe(false);
    }
  });
});

describe('resolveSkillPacks', () => {
  it('returns nothing when the manifest declares none', () => {
    expect(resolveSkillPacks(undefined, 'implementation', ctx, [fakePack()])).toEqual({
      active: [],
      skipped: [],
    });
    expect(resolveSkillPacks({}, 'implementation', ctx, [fakePack()])).toEqual({
      active: [],
      skipped: [],
    });
  });

  it('activates a pack granted to the role', () => {
    const pack = fakePack();
    const { active, skipped } = resolveSkillPacks(
      manifestWith({ 'karst-fake': { roles: ['implementation'] } }),
      'implementation',
      ctx,
      [pack],
    );
    expect(active).toEqual([pack]);
    expect(skipped).toEqual([]);
  });

  it('ignores a pack granted to another role — it was never asked for', () => {
    const { active, skipped } = resolveSkillPacks(
      manifestWith({ 'karst-fake': { roles: ['uatTester'] } }),
      'implementation',
      ctx,
      [fakePack()],
    );
    expect(active).toEqual([]);
    expect(skipped).toEqual([]);
  });

  it('skips an unavailable pack with its reason', () => {
    const pack = fakePack({ available: () => ({ ok: false, reason: 'no chrome installed' }) });
    const { active, skipped } = resolveSkillPacks(
      manifestWith({ 'karst-fake': { roles: ['implementation'] } }),
      'implementation',
      ctx,
      [pack],
    );
    expect(active).toEqual([]);
    expect(skipped).toEqual([{ id: 'karst-fake', reason: 'no chrome installed' }]);
  });

  it('skips an id the registry does not know', () => {
    const { active, skipped } = resolveSkillPacks(
      manifestWith({ 'karst-gone': { roles: ['implementation'] } }),
      'implementation',
      ctx,
      [fakePack()],
    );
    expect(active).toEqual([]);
    expect(skipped).toEqual([{ id: 'karst-gone', reason: "unknown skill pack 'karst-gone'" }]);
  });

  it('defaults to the shipped registry (empty today)', () => {
    const { active, skipped } = resolveSkillPacks(
      manifestWith({ 'karst-fake': { roles: ['implementation'] } }),
      'implementation',
      ctx,
    );
    expect(active).toEqual([]);
    expect(skipped).toHaveLength(1);
  });
});
