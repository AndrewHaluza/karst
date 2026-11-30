/**
 * The Skills tab's host-built state (T1430, D844).
 *
 * `BUNDLED_SKILL_PACKS` ships EMPTY in this version, so `state.test.ts` can only
 * prove the projection agrees with an empty registry. This file mocks the
 * registry to prove the two facts that matter when a pack lands: the view is a
 * serializable projection of the pack, and `available()` is asked exactly once
 * per build (it probes the host, so a tab render must not re-ask it).
 */
import { describe, expect, it, vi } from 'vitest';

const registry = vi.hoisted(() => {
  const available = vi.fn<() => { ok: true } | { ok: false; reason: string }>(() => ({ ok: true }));
  const packs = [
    {
      id: 'karst-browser',
      label: 'Browser control',
      description: 'Opens the running app in an isolated Chrome.',
      roles: ['implementation', 'uatTester'] as const,
      skillMd: () => '# Browser control\n',
      promptNote: 'Use the browser tools.',
      server: () => ({ command: 'npx', args: ['chrome-devtools-mcp'] }),
      available: () => available(),
    },
    {
      id: 'karst-second',
      label: 'Second pack',
      description: 'A second bundled pack.',
      roles: ['uatTester'] as const,
      skillMd: () => '# Second\n',
      promptNote: 'Use the second pack.',
      server: () => ({ command: 'npx', args: ['second'] }),
      available: () => ({ ok: true }),
    },
  ];
  return { available, packs };
});

vi.mock('../../skillPacks/registry.js', () => ({
  BUNDLED_SKILL_PACKS: registry.packs,
  bundledSkillPackIds: () => registry.packs.map((pack) => pack.id),
}));

const { buildSettingsState } = await import('./state.js');
const { manifest } = await import('../../manifest/fixtures.js');

describe('buildSettingsState — skill packs (T1430)', () => {
  it('projects the bundled registry into serializable views, in registry order', () => {
    registry.available.mockReturnValue({ ok: false, reason: 'Chrome not found' });
    const state = buildSettingsState(manifest({}, {}));

    expect(state.skillPacks).toEqual([
      {
        id: 'karst-browser',
        label: 'Browser control',
        description: 'Opens the running app in an isolated Chrome.',
        roles: ['implementation', 'uatTester'],
        available: { ok: false, reason: 'Chrome not found' },
      },
      {
        id: 'karst-second',
        label: 'Second pack',
        description: 'A second bundled pack.',
        roles: ['uatTester'],
        available: { ok: true },
      },
    ]);
  });

  it('asks each pack’s available() once per build', () => {
    registry.available.mockClear();
    registry.available.mockReturnValue({ ok: true });
    buildSettingsState(manifest({}, {}));
    expect(registry.available).toHaveBeenCalledTimes(1);
  });

  it('carries the ok answer verbatim so the tab can show Available', () => {
    registry.available.mockReturnValue({ ok: true });
    expect(buildSettingsState(manifest({}, {})).skillPacks[0]!.available).toEqual({ ok: true });
  });
});
