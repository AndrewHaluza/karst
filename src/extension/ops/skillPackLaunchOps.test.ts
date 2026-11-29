import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openStore, type Store } from '../../store/db.js';
import { createTicket } from '../../store/tickets.js';
import { listInbox } from '../../store/ticketMessages.js';
import type { SkillPack } from '../../skillPacks/registry.js';
import { launchSkillPacksForTicket } from './skillPackLaunchOps.js';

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

const manifest = (roles: readonly ('implementation' | 'uatTester')[]) => ({
  skillPacks: { 'karst-fake': { roles: [...roles] } },
});

describe('launchSkillPacksForTicket', () => {
  let store: Store;
  let id: number;
  beforeEach(() => {
    store = openStore(':memory:');
    id = createTicket(store, { key: 'PROJ-1', title: 't' }).id;
  });
  afterEach(() => store.close());

  const events = () => listInbox(store, id, { unreadOnly: false }).filter((m) => m.kind === 'event');

  it('returns the active pack with no host event', () => {
    const packs = launchSkillPacksForTicket({
      store,
      ticketId: id,
      projectId: null,
      manifest: manifest(['implementation']),
      mcpInLaunch: true,
      registry: [fakePack()],
    });
    expect(packs.servers).toEqual({
      'karst-fake': { command: 'node', args: ['/fake/server.js'] },
    });
    expect(packs.skillPacks).toEqual([{ id: 'karst-fake', skillMd: '# Fake pack\n' }]);
    expect(events()).toEqual([]);
  });

  it('writes ONE host event per skipped pack, and still returns the launch result', () => {
    const packs = launchSkillPacksForTicket({
      store,
      ticketId: id,
      projectId: null,
      manifest: manifest(['implementation']),
      mcpInLaunch: false,
      registry: [fakePack()],
    });
    expect(packs.servers).toEqual({});
    expect(events().map((m) => m.body)).toEqual(['skill pack karst-fake skipped: no MCP in this launch']);
  });

  it('writes one event per pack when several are skipped', () => {
    launchSkillPacksForTicket({
      store,
      ticketId: id,
      projectId: null,
      manifest: { skillPacks: { 'karst-a': { roles: ['implementation'] }, 'karst-b': { roles: ['implementation'] } } },
      mcpInLaunch: false,
      registry: [fakePack({ id: 'karst-a' }), fakePack({ id: 'karst-b' })],
    });
    expect(events().map((m) => m.body)).toEqual([
      'skill pack karst-a skipped: no MCP in this launch',
      'skill pack karst-b skipped: no MCP in this launch',
    ]);
  });

  it('resolves the interactive launch: the pack server sees headless false', () => {
    const server = vi.fn(() => ({ command: 'node', args: ['/fake/server.js'] }));
    launchSkillPacksForTicket({
      store,
      ticketId: id,
      projectId: null,
      manifest: manifest(['implementation']),
      mcpInLaunch: true,
      registry: [fakePack({ server })],
    });
    expect(server).toHaveBeenCalledWith({ headless: false });
  });

  it('a store refusal with no warn callback does not throw', () => {
    store.close();
    expect(() =>
      launchSkillPacksForTicket({
        store,
        ticketId: id,
        projectId: null,
        manifest: manifest(['implementation']),
        mcpInLaunch: false,
        registry: [fakePack()],
      }),
    ).not.toThrow();
    store = openStore(':memory:');
  });

  it('a store refusal does not fail the launch; it is reported through warn', () => {
    const warn = vi.fn();
    store.close();
    const packs = launchSkillPacksForTicket({
      store,
      ticketId: id,
      projectId: null,
      manifest: manifest(['implementation']),
      mcpInLaunch: false,
      registry: [fakePack()],
      warn,
    });
    expect(packs.skipped).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('skip event for karst-fake not recorded'));
    // beforeEach's afterEach closes again; a second close is a no-op on this fake.
    store = openStore(':memory:');
  });
});
