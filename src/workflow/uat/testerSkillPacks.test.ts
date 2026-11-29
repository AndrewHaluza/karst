import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openStore, type Store } from '../../store/db.js';
import { createTicketFlow } from '../stages/create.js';
import { transition } from '../machine.js';
import { SUPPORTED, unsupported, type AdapterSurfaces } from '../../agent/surfaces.js';
import { runUatTester, type RunUatTesterOpts, type TesterTarget } from './tester.js';
import type { AgentAdapter, HeadlessResult, RunHeadlessOpts } from '../../agent/adapter.js';
import type { GitRunner } from '../../integrations/git.js';
import type { SkillPack } from '../../skillPacks/registry.js';

const now = () => '2026-08-08T10:00:00.000Z';
const neverGit: GitRunner = async () => ({ exitCode: 1, stdout: '', stderr: '' });

/** A clean answer: no observation, a PASS coverage row. */
const PASS_COVERAGE_ANSWER = JSON.stringify([
  { severity: 'info', title: 'COVERAGE (reported): PASS — checked the change', detail: '' },
]);

const TARGET: TesterTarget = {
  repo: '/web',
  worktreePath: '/wt/web',
  baseRef: 'develop',
  runningServices: [],
};

/** A pack registered in the TEST only; the shipped registry stays empty. */
function fakePack(over: Partial<SkillPack> = {}): SkillPack {
  return {
    id: 'karst-fake',
    label: 'Fake',
    description: 'A fake pack',
    roles: ['implementation', 'uatTester'],
    skillMd: () => '# Fake pack\n',
    promptNote: 'The fake pack tools are available as the karst-fake MCP server.',
    server: () => ({ command: 'node', args: ['/fake/server.js'] }),
    available: () => ({ ok: true }),
    ...over,
  };
}

function fakeAdapter(
  supportsHeadlessMcp: boolean,
  answer: string = PASS_COVERAGE_ANSWER,
): { adapter: AgentAdapter; calls: RunHeadlessOpts[] } {
  const calls: RunHeadlessOpts[] = [];
  const adapter: AgentAdapter = {
    requiredBinary: 'fake',
    capabilities: { lifecycleEvents: false, resume: false },
    buildInteractiveCommand: () => {
      throw new Error('not used by the tester');
    },
    surfaces: {
      structuredOutput: unsupported('prose only'),
      mcpServersHeadless: supportsHeadlessMcp
        ? SUPPORTED
        : unsupported('this core has no per-run MCP flag'),
    } as unknown as AdapterSurfaces,
    runHeadless: async (opts): Promise<HeadlessResult> => {
      calls.push(opts);
      return { sessionId: '', verdict: null, raw: answer };
    },
  };
  return { adapter, calls };
}

/** Captures the host-event bodies the tester writes through its injected writer. */
function collector(): { bodies: string[]; onHostEvent: (body: string) => void } {
  const bodies: string[] = [];
  return { bodies, onHostEvent: (body: string) => bodies.push(body) };
}

describe('runUatTester — karst-owned skill packs', () => {
  let store: Store;
  let ticketId: number;
  beforeEach(() => {
    store = openStore(':memory:');
    ticketId = createTicketFlow(store, { key: 'T-1', title: 't' }).id;
    transition(store, ticketId, 'scope', { kind: 'passed' });
    transition(store, ticketId, 'impl', { kind: 'passed' });
  });
  afterEach(() => store.close());

  const opts = (over: Partial<RunUatTesterOpts> = {}): RunUatTesterOpts => ({
    ticketId,
    targets: [TARGET],
    assignment: { agentName: 'UAT Agent', provider: 'claude', model: 'm' },
    adapter: fakeAdapter(true).adapter,
    git: neverGit,
    ...over,
  });

  it('gives the headless tester the role pack server and its prompt note', async () => {
    const { adapter, calls } = fakeAdapter(true);
    const host = collector();
    await runUatTester(
      store,
      opts({
        adapter,
        skillPacks: { 'karst-fake': { roles: ['uatTester'] } },
        skillPackRegistry: [fakePack()],
        onHostEvent: host.onHostEvent,
      }),
      { now },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.mcpServers).toEqual({
      'karst-fake': { command: 'node', args: ['/fake/server.js'] },
    });
    expect(calls[0]!.prompt).toContain(
      'The fake pack tools are available as the karst-fake MCP server.',
    );
    expect(host.bodies).toEqual([]);
  });

  it('is byte-identical when the manifest declares no skillPacks', async () => {
    const { adapter, calls } = fakeAdapter(true);
    const host = collector();
    await runUatTester(
      store,
      opts({ adapter, skillPackRegistry: [fakePack()], onHostEvent: host.onHostEvent }),
      { now },
    );
    expect(calls).toHaveLength(1);
    expect('mcpServers' in calls[0]!).toBe(false);
    expect(calls[0]!.prompt).not.toContain('karst-fake MCP server');
    expect(host.bodies).toEqual([]);
  });

  it('proceeds with no servers when the pack is unavailable, and records ONE host event', async () => {
    const { adapter, calls } = fakeAdapter(true);
    const host = collector();
    await runUatTester(
      store,
      opts({
        adapter,
        skillPacks: { 'karst-fake': { roles: ['uatTester'] } },
        skillPackRegistry: [fakePack({ available: () => ({ ok: false, reason: 'no chrome installed' }) })],
        onHostEvent: host.onHostEvent,
      }),
      { now },
    );
    expect(calls).toHaveLength(1);
    expect('mcpServers' in calls[0]!).toBe(false);
    expect(calls[0]!.prompt).not.toContain('karst-fake MCP server');
    expect(host.bodies).toEqual(['skill pack karst-fake skipped: no chrome installed']);
  });

  it('skips a pack on a core with no per-run MCP channel, naming that core', async () => {
    const { adapter, calls } = fakeAdapter(false);
    const host = collector();
    await runUatTester(
      store,
      opts({
        adapter,
        skillPacks: { 'karst-fake': { roles: ['uatTester'] } },
        skillPackRegistry: [fakePack()],
        onHostEvent: host.onHostEvent,
      }),
      { now },
    );
    expect(calls).toHaveLength(1);
    expect('mcpServers' in calls[0]!).toBe(false);
    expect(host.bodies).toEqual([
      'skill pack karst-fake skipped: core claude does not support MCP servers in headless runs',
    ]);
  });

  it('writes ONE event for the whole run even when the tester re-asks', async () => {
    // A run that observed nothing re-asks once (`onSkip: 'reask'`); the skip of
    // a pack is a per-RUN fact, so no second event may be written.
    const { adapter, calls } = fakeAdapter(true, '[]');
    const host = collector();
    await runUatTester(
      store,
      opts({
        adapter,
        onSkip: 'reask',
        skillPacks: { 'karst-fake': { roles: ['uatTester'] } },
        skillPackRegistry: [fakePack({ available: () => ({ ok: false, reason: 'no chrome installed' }) })],
        onHostEvent: host.onHostEvent,
      }),
      { now },
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(host.bodies).toEqual(['skill pack karst-fake skipped: no chrome installed']);
  });
});
