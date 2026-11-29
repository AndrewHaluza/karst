import { describe, expect, it } from 'vitest';
import type { SkillPack } from './registry.js';
import { NO_MCP_REASON, launchSkillPacks, skillPackSkipMessage } from './launch.js';

function fakePack(over: Partial<SkillPack> = {}): SkillPack {
  return {
    id: 'karst-fake',
    label: 'Fake',
    description: 'A fake pack',
    roles: ['implementation', 'uatTester'],
    skillMd: () => '# Fake pack\n',
    promptNote: 'Use the fake tools.',
    server: ({ headless }) => ({ command: 'node', args: ['/fake/server.js', headless ? '--headless' : '--interactive'] }),
    available: () => ({ ok: true }),
    ...over,
  };
}

const manifest = (roles: readonly ('implementation' | 'uatTester')[]) => ({
  skillPacks: { 'karst-fake': { roles: [...roles] } },
});

describe('launchSkillPacks', () => {
  it('returns nothing when the manifest declares no packs', () => {
    expect(
      launchSkillPacks({ manifest: undefined, role: 'implementation', headless: false, mcpInLaunch: true, registry: [fakePack()] }),
    ).toEqual({ servers: {}, skillPacks: [], skipped: [] });
  });

  it('returns the active pack server (for this launch mode) and its SKILL.md', () => {
    const result = launchSkillPacks({
      manifest: manifest(['implementation']),
      role: 'implementation',
      headless: false,
      mcpInLaunch: true,
      registry: [fakePack()],
    });
    expect(result.servers).toEqual({
      'karst-fake': { command: 'node', args: ['/fake/server.js', '--interactive'] },
    });
    expect(result.skillPacks).toEqual([{ id: 'karst-fake', skillMd: '# Fake pack\n' }]);
    expect(result.skipped).toEqual([]);
  });

  it('passes headless through to the pack server', () => {
    const result = launchSkillPacks({
      manifest: manifest(['uatTester']),
      role: 'uatTester',
      headless: true,
      mcpInLaunch: true,
      registry: [fakePack()],
    });
    expect(result.servers['karst-fake']!.args).toContain('--headless');
  });

  it('skips EVERY granted pack when the launch has no MCP, with one shared reason', () => {
    const result = launchSkillPacks({
      manifest: manifest(['implementation']),
      role: 'implementation',
      headless: false,
      mcpInLaunch: false,
      registry: [fakePack()],
    });
    expect(result).toEqual({
      servers: {},
      skillPacks: [],
      skipped: [{ id: 'karst-fake', reason: NO_MCP_REASON }],
    });
    expect(NO_MCP_REASON).toBe('no MCP in this launch');
  });

  it('does not skip a pack granted to another role when the launch has no MCP', () => {
    const result = launchSkillPacks({
      manifest: manifest(['uatTester']),
      role: 'implementation',
      headless: false,
      mcpInLaunch: false,
      registry: [fakePack()],
    });
    expect(result.skipped).toEqual([]);
  });

  it('carries an unavailable pack as a skip and no server', () => {
    const result = launchSkillPacks({
      manifest: manifest(['implementation']),
      role: 'implementation',
      headless: false,
      mcpInLaunch: true,
      registry: [fakePack({ available: () => ({ ok: false, reason: 'no browser' }) })],
    });
    expect(result.servers).toEqual({});
    expect(result.skillPacks).toEqual([]);
    expect(result.skipped).toEqual([{ id: 'karst-fake', reason: 'no browser' }]);
  });
});

describe('skillPackSkipMessage', () => {
  it('names the pack and the reason for the ticket host event', () => {
    expect(skillPackSkipMessage('karst-fake', 'no browser')).toBe(
      'skill pack karst-fake skipped: no browser',
    );
  });
});
