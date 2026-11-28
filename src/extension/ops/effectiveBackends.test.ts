import { describe, expect, it } from 'vitest';
import type { Manifest } from '../../manifest/types.js';
import { openStore } from '../../store/db.js';
import { createTicket, updateTicketFields } from '../../store/tickets.js';
import { effectiveSelectedBackends, mergeSelectedBackends } from './effectiveBackends.js';

function project(backends?: Manifest['agentBackends']): Manifest {
  return { repositories: {}, ...(backends ? { agentBackends: backends } : {}) } as unknown as Manifest;
}

describe('effectiveSelectedBackends (T1417)', () => {
  it('is the project selection when no open ticket has an override', () => {
    const store = openStore(':memory:');
    expect(effectiveSelectedBackends(project({ claude: 'sbx', opencode: 'docker' }), store)).toEqual(['sbx', 'docker']);
    expect(effectiveSelectedBackends(project(), store)).toEqual([]);
    expect(effectiveSelectedBackends(undefined, store)).toEqual([]);
  });

  it('a ticket-only override turns the feature on: project plus open tickets', () => {
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-1', title: 'one' });
    updateTicketFields(store, 1, { agentBackend: 'ssh:devbox' });
    createTicket(store, { key: 'T-2', title: 'two' });
    updateTicketFields(store, 2, { agentBackend: 'sbx' });
    expect(effectiveSelectedBackends(project(), store)).toEqual(['sbx', 'ssh']);
  });

  it('a host override and a stray/archived ticket select nothing', () => {
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-1', title: 'one' });
    updateTicketFields(store, 1, { agentBackend: 'host' });
    createTicket(store, { key: 'T-2', title: 'two' });
    updateTicketFields(store, 2, { agentBackend: 'sbx' });
    store.db.prepare('UPDATE tickets SET archived_at = ? WHERE id = 2').run(new Date().toISOString());
    expect(effectiveSelectedBackends(project(), store)).toEqual([]);
  });

  it('scopes the ticket read to one project when asked', () => {
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-1', title: 'one', projectId: 1 });
    updateTicketFields(store, 1, { agentBackend: 'sbx' });
    createTicket(store, { key: 'T-2', title: 'two', projectId: 2 });
    updateTicketFields(store, 2, { agentBackend: 'ssh:devbox' });
    expect(effectiveSelectedBackends(project(), store, 1)).toEqual(['sbx']);
    expect(effectiveSelectedBackends(project(), store, 2)).toEqual(['ssh']);
  });

  it('a project host entry adds nothing to a ticket selection', () => {
    const store = openStore(':memory:');
    createTicket(store, { key: 'T-1', title: 'one' });
    updateTicketFields(store, 1, { agentBackend: 'docker' });
    expect(effectiveSelectedBackends(project({ claude: 'host' }), store)).toEqual(['docker']);
  });
});

describe('mergeSelectedBackends', () => {
  it('unions in the stable sbx, docker, ssh order and drops duplicates', () => {
    expect(mergeSelectedBackends(['ssh'], ['sbx', 'ssh'])).toEqual(['sbx', 'ssh']);
    expect(mergeSelectedBackends([], [])).toEqual([]);
  });
});
