import { describe, it, expect, vi } from 'vitest';
import { parseSettingsMessage, routeSettingsAction, type SettingsActions } from './messages.js';
import type { AccountsWebviewMessage } from './accountsMessages.js';

const draft = { host: 'x', portRange: [1, 2], baselineBranch: 'b', services: {} };

describe('parseSettingsMessage', () => {
  it('accepts save/validate with an object manifest', () => {
    expect(parseSettingsMessage({ type: 'save', manifest: draft })).toEqual({
      type: 'save', manifest: draft,
    });
    expect(parseSettingsMessage({ type: 'validate', manifest: draft })).toEqual({
      type: 'validate', manifest: draft,
    });
  });

  it('carries a valid save section through', () => {
    expect(parseSettingsMessage({ type: 'save', manifest: draft, section: 'git' })).toEqual({
      type: 'save', manifest: draft, section: 'git',
    });
  });

  it('rejects a save whose section is not a known tab', () => {
    // Dropped, never downgraded to a whole-manifest save: a bad section name must
    // not widen the write back to every tab.
    expect(parseSettingsMessage({ type: 'save', manifest: draft, section: 'nope' })).toBeNull();
    expect(parseSettingsMessage({ type: 'save', manifest: draft, section: 'constructor' })).toBeNull();
    expect(parseSettingsMessage({ type: 'save', manifest: draft, section: 7 })).toBeNull();
  });

  it('accepts request-state', () => {
    expect(parseSettingsMessage({ type: 'request-state' })).toEqual({ type: 'request-state' });
  });

  it('accepts install-approach / uninstall-approach with non-empty string id', () => {
    expect(parseSettingsMessage({ type: 'install-approach', id: 'my-approach' })).toEqual({
      type: 'install-approach', id: 'my-approach',
    });
    expect(parseSettingsMessage({ type: 'uninstall-approach', id: 'my-approach' })).toEqual({
      type: 'uninstall-approach', id: 'my-approach',
    });
  });

  it('rejects save/validate without an object manifest', () => {
    expect(parseSettingsMessage({ type: 'save' })).toBeNull();
    expect(parseSettingsMessage({ type: 'save', manifest: 'nope' })).toBeNull();
    expect(parseSettingsMessage({ type: 'validate', manifest: null })).toBeNull();
  });

  it('rejects install-approach / uninstall-approach with missing or empty id', () => {
    expect(parseSettingsMessage({ type: 'install-approach' })).toBeNull();
    expect(parseSettingsMessage({ type: 'install-approach', id: '' })).toBeNull();
    expect(parseSettingsMessage({ type: 'install-approach', id: 123 })).toBeNull();
    expect(parseSettingsMessage({ type: 'uninstall-approach' })).toBeNull();
    expect(parseSettingsMessage({ type: 'uninstall-approach', id: '' })).toBeNull();
    expect(parseSettingsMessage({ type: 'uninstall-approach', id: null })).toBeNull();
  });

  it('accepts set-token / clear-token (no payload)', () => {
    expect(parseSettingsMessage({ type: 'set-token' })).toEqual({ type: 'set-token' });
    expect(parseSettingsMessage({ type: 'clear-token' })).toEqual({ type: 'clear-token' });
  });

  it('accepts set-approach-enabled / set-agent-enabled with non-empty id/name + boolean enabled', () => {
    expect(parseSettingsMessage({ type: 'set-approach-enabled', id: 'a', enabled: false })).toEqual({
      type: 'set-approach-enabled', id: 'a', enabled: false,
    });
    expect(parseSettingsMessage({ type: 'set-agent-enabled', name: 'reviewer', enabled: true })).toEqual({
      type: 'set-agent-enabled', name: 'reviewer', enabled: true,
    });
  });

  it('rejects set-approach-enabled / set-agent-enabled with missing/empty id-name or non-boolean enabled', () => {
    expect(parseSettingsMessage({ type: 'set-approach-enabled', id: '', enabled: false })).toBeNull();
    expect(parseSettingsMessage({ type: 'set-approach-enabled', id: 'a', enabled: 'false' })).toBeNull();
    expect(parseSettingsMessage({ type: 'set-approach-enabled', enabled: false })).toBeNull();
    expect(parseSettingsMessage({ type: 'set-agent-enabled', name: '', enabled: true })).toBeNull();
    expect(parseSettingsMessage({ type: 'set-agent-enabled', name: 'x', enabled: 1 })).toBeNull();
  });

  it('accepts save-agent-file with non-empty name + string body (may be empty)', () => {
    expect(parseSettingsMessage({ type: 'save-agent-file', name: 'r', body: '# body' })).toEqual({
      type: 'save-agent-file', name: 'r', body: '# body',
    });
    expect(parseSettingsMessage({ type: 'save-agent-file', name: 'r', body: '' })).toEqual({
      type: 'save-agent-file', name: 'r', body: '',
    });
  });

  it('rejects save-agent-file with missing/empty name or non-string body', () => {
    expect(parseSettingsMessage({ type: 'save-agent-file', name: '', body: 'x' })).toBeNull();
    expect(parseSettingsMessage({ type: 'save-agent-file', name: 'r', body: 42 })).toBeNull();
    expect(parseSettingsMessage({ type: 'save-agent-file', body: 'x' })).toBeNull();
  });

  it('accepts / rejects create-agent and delete-agent by name', () => {
    expect(parseSettingsMessage({ type: 'create-agent', name: 'r' })).toEqual({
      type: 'create-agent', name: 'r',
    });
    expect(parseSettingsMessage({ type: 'delete-agent', name: 'r' })).toEqual({
      type: 'delete-agent', name: 'r',
    });
    expect(parseSettingsMessage({ type: 'create-agent', name: '' })).toBeNull();
    expect(parseSettingsMessage({ type: 'delete-agent' })).toBeNull();
  });

  it('rejects unknown / malformed shapes', () => {
    expect(parseSettingsMessage(null)).toBeNull();
    expect(parseSettingsMessage({ type: 'bogus' })).toBeNull();
    expect(parseSettingsMessage(42)).toBeNull();
  });

  it('parses get-approach-command-body', () => {
    expect(parseSettingsMessage({ type: 'get-approach-command-body', approachId: 'rpi', command: '/karst:rpi' }))
      .toEqual({ type: 'get-approach-command-body', approachId: 'rpi', command: '/karst:rpi' });
  });

  it('drops get-approach-command-body with a missing field', () => {
    expect(parseSettingsMessage({ type: 'get-approach-command-body', approachId: 'rpi' })).toBeNull();
  });
});

describe('browse-repo-path', () => {
  it('parses with a name', () => {
    expect(parseSettingsMessage({ type: 'browse-repo-path', name: 'backend' })).toEqual({
      type: 'browse-repo-path',
      name: 'backend',
    });
  });

  it('rejects a missing/blank name', () => {
    expect(parseSettingsMessage({ type: 'browse-repo-path' })).toBeNull();
    expect(parseSettingsMessage({ type: 'browse-repo-path', name: '' })).toBeNull();
  });

  it('parses open-manifest', () => {
    expect(parseSettingsMessage({ type: 'open-manifest' })).toEqual({ type: 'open-manifest' });
  });

  it('parses validate-process-assignments with a manifest', () => {
    expect(
      parseSettingsMessage({ type: 'validate-process-assignments', manifest: { host: 'x' } }),
    ).toEqual({ type: 'validate-process-assignments', manifest: { host: 'x' } });
  });

  it('rejects validate-process-assignments without a manifest', () => {
    expect(parseSettingsMessage({ type: 'validate-process-assignments' })).toBeNull();
    expect(parseSettingsMessage({ type: 'validate-process-assignments', manifest: null })).toBeNull();
  });

  it('carries a non-empty remote name to confirm-remote and drops a blank one', () => {
    expect(parseSettingsMessage({ type: 'confirm-remote', name: 'devbox' })).toEqual({
      type: 'confirm-remote',
      name: 'devbox',
    });
    expect(parseSettingsMessage({ type: 'confirm-remote' })).toBeNull();
    expect(parseSettingsMessage({ type: 'confirm-remote', name: '' })).toBeNull();
    expect(parseSettingsMessage({ type: 'confirm-remote', name: 7 })).toBeNull();
  });
});

function spies(): SettingsActions & { calls: Record<string, unknown[]> } {
  const calls: Record<string, unknown[]> = {
    browseRepoPath: [],
    openManifest: [],
    setQuota: [],
    openQuota: [],
    save: [],
    validate: [],
    validateProcessAssignments: [],
    requestState: [],
    installApproach: [],
    uninstallApproach: [],
    resolvePendingOutputs: [],
    setToken: [],
    clearToken: [],
    checkBackends: [],
    confirmRemote: [],
    setApproachEnabled: [],
    setAgentEnabled: [],
    saveAgentFile: [],
    createAgent: [],
    deleteAgent: [],
    getApproachCommandBody: [],
    fetchTicketStatuses: [],
    fetchTicketLists: [],
    openGraphPrompt: [],
    accounts: [],
  };
  return {
    calls,
    save: (m, section) => { calls['save']!.push({ manifest: m, section }); },
    validate: (m) => { calls['validate']!.push(m); },
    validateProcessAssignments: (m) => { calls['validateProcessAssignments']!.push(m); },
    requestState: () => { calls['requestState']!.push(true); },
    installApproach: (id) => { calls['installApproach']!.push(id); },
    uninstallApproach: (id) => { calls['uninstallApproach']!.push(id); },
    resolvePendingOutputs: (id, accepted) => { calls['resolvePendingOutputs']!.push({ id, accepted }); },
    setToken: () => { calls['setToken']!.push(true); },
    clearToken: () => { calls['clearToken']!.push(true); },
    checkBackends: (want) => { calls['checkBackends']!.push(want); },
    confirmRemote: (name) => { calls['confirmRemote']!.push(name); },
    setApproachEnabled: (id, enabled) => { calls['setApproachEnabled']!.push({ id, enabled }); },
    setAgentEnabled: (name, enabled) => { calls['setAgentEnabled']!.push({ name, enabled }); },
    saveAgentFile: (name, body) => { calls['saveAgentFile']!.push({ name, body }); },
    createAgent: (name) => { calls['createAgent']!.push(name); },
    deleteAgent: (name) => { calls['deleteAgent']!.push(name); },
    getApproachCommandBody: (approachId, command) => { calls['getApproachCommandBody']!.push({ approachId, command }); },
    fetchTicketStatuses: (listId, teamId) => { calls['fetchTicketStatuses']!.push({ listId, teamId }); },
    fetchTicketLists: (teamId) => { calls['fetchTicketLists']!.push(teamId); },
    openGraphPrompt: (identity) => { calls['openGraphPrompt']!.push(identity); },
    accounts: (m) => { calls['accounts']!.push(m); },
    browseRepoPath: (name) => { calls['browseRepoPath']!.push(name); },
    openManifest: () => { calls['openManifest']!.push(true); },
    setQuota: (patch) => { calls['setQuota']!.push(patch); },
    openQuota: () => { calls['openQuota']!.push(true); },
  };
}

describe('routeSettingsAction', () => {

  it('routes resolve-pending-outputs with the accepted entries', () => {
    const a = spies();
    const accepted = [{ glob: 'docs/x/**', kind: 'plan' }];
    routeSettingsAction({ type: 'resolve-pending-outputs', id: 'g', accepted }, a);
    expect(a.calls.resolvePendingOutputs).toEqual([{ id: 'g', accepted }]);
  });

  it('parses resolve-pending-outputs only with a string id and an array', () => {
    expect(parseSettingsMessage({ type: 'resolve-pending-outputs', id: 'g', accepted: [] })).toEqual({
      type: 'resolve-pending-outputs', id: 'g', accepted: [],
    });
    expect(parseSettingsMessage({ type: 'resolve-pending-outputs', id: '', accepted: [] })).toBeNull();
    expect(parseSettingsMessage({ type: 'resolve-pending-outputs', id: 'g' })).toBeNull();
    expect(parseSettingsMessage({ type: 'resolve-pending-outputs', id: 'g', accepted: 'x' })).toBeNull();
  });

  it('routes a section-scoped save with its section', () => {
    const a = spies();
    routeSettingsAction({ type: 'save', manifest: draft, section: 'services' }, a);
    expect(a.calls.save).toEqual([{ manifest: draft, section: 'services' }]);
  });

  it('routes each valid message to its action', () => {
    const a = spies();
    routeSettingsAction({ type: 'save', manifest: draft }, a);
    routeSettingsAction({ type: 'validate', manifest: draft }, a);
    routeSettingsAction({ type: 'validate-process-assignments', manifest: draft }, a);
    routeSettingsAction({ type: 'request-state' }, a);
    routeSettingsAction({ type: 'install-approach', id: 'my-id' }, a);
    routeSettingsAction({ type: 'uninstall-approach', id: 'my-id' }, a);
    routeSettingsAction({ type: 'set-token' }, a);
    routeSettingsAction({ type: 'clear-token' }, a);
    routeSettingsAction({ type: 'set-approach-enabled', id: 'a', enabled: false }, a);
    routeSettingsAction({ type: 'set-agent-enabled', name: 'reviewer', enabled: false }, a);
    routeSettingsAction({ type: 'save-agent-file', name: 'r', body: '# body' }, a);
    routeSettingsAction({ type: 'create-agent', name: 'r' }, a);
    routeSettingsAction({ type: 'delete-agent', name: 'r' }, a);
    routeSettingsAction({ type: 'get-approach-command-body', approachId: 'rpi', command: '/rpi:research' }, a);
    routeSettingsAction({ type: 'browse-repo-path', name: 'backend' }, a);
    routeSettingsAction({ type: 'open-manifest' }, a);
    routeSettingsAction({ type: 'set-quota', patch: { warnThresholdPct: 90 } }, a);
    routeSettingsAction({ type: 'open-quota' }, a);
    routeSettingsAction({ type: 'open-graph-prompt', identity: 'karst-graph-planner' }, a);
    expect(a.calls.save).toEqual([{ manifest: draft, section: undefined }]);
    expect(a.calls.validate).toEqual([draft]);
    expect(a.calls.validateProcessAssignments).toEqual([draft]);
    expect(a.calls.requestState).toEqual([true]);
    expect(a.calls.installApproach).toEqual(['my-id']);
    expect(a.calls.uninstallApproach).toEqual(['my-id']);
    expect(a.calls.setToken).toEqual([true]);
    expect(a.calls.clearToken).toEqual([true]);
    routeSettingsAction({ type: 'check-backends', want: { sbx: true, docker: false } }, a);
    expect(a.calls.checkBackends).toEqual([{ sbx: true, docker: false, ssh: false }]);
    routeSettingsAction({ type: 'confirm-remote', name: 'devbox' }, a);
    expect(a.calls.confirmRemote).toEqual(['devbox']);
    expect(a.calls.setApproachEnabled).toEqual([{ id: 'a', enabled: false }]);
    expect(a.calls.setAgentEnabled).toEqual([{ name: 'reviewer', enabled: false }]);
    expect(a.calls.saveAgentFile).toEqual([{ name: 'r', body: '# body' }]);
    expect(a.calls.createAgent).toEqual(['r']);
    expect(a.calls.deleteAgent).toEqual(['r']);
    expect(a.calls.getApproachCommandBody).toEqual([{ approachId: 'rpi', command: '/rpi:research' }]);
    expect(a.calls.browseRepoPath).toEqual(['backend']);
    expect(a.calls.openManifest).toEqual([true]);
    expect(a.calls.setQuota).toEqual([{ warnThresholdPct: 90 }]);
    expect(a.calls.openQuota).toEqual([true]);
    expect(a.calls.openGraphPrompt).toEqual(['karst-graph-planner']);
  });

  it('ignores malformed messages (no throw, no action)', () => {
    const a = spies();
    expect(() => routeSettingsAction({ type: 'bogus' }, a)).not.toThrow();
    expect(a.calls.save).toEqual([]);
    expect(a.calls.installApproach).toEqual([]);
  });

  it('returns undefined without dispatching for an unparsed message (UI-R13)', () => {
    const a = spies();
    expect(routeSettingsAction({ type: 'bogus' }, a)).toBeUndefined();
  });

  it('returns the matched action’s return value so a caller can await it', async () => {
    const a: SettingsActions = {
      ...spies(),
      requestState: () => Promise.resolve(),
    };
    const returned = routeSettingsAction({ type: 'request-state' }, a);
    expect(returned).toBeInstanceOf(Promise);
    await returned;
  });
});

describe('set-quota (Q4-SAVE)', () => {
  it('accepts a whole threshold at either bound and null', () => {
    expect(parseSettingsMessage({ type: 'set-quota', patch: { warnThresholdPct: 1 } })).toEqual({
      type: 'set-quota',
      patch: { warnThresholdPct: 1 },
    });
    expect(parseSettingsMessage({ type: 'set-quota', patch: { warnThresholdPct: 100 } })).toEqual({
      type: 'set-quota',
      patch: { warnThresholdPct: 100 },
    });
    expect(parseSettingsMessage({ type: 'set-quota', patch: { warnThresholdPct: null } })).toEqual({
      type: 'set-quota',
      patch: { warnThresholdPct: null },
    });
  });

  it('accepts the two opt-in booleans', () => {
    expect(
      parseSettingsMessage({
        type: 'set-quota',
        patch: { claudeGlobalStatusline: true, claudeOauthUsageApi: false },
      }),
    ).toEqual({
      type: 'set-quota',
      patch: { claudeGlobalStatusline: true, claudeOauthUsageApi: false },
    });
  });

  it('drops 0, 101, 1.5, "90" and NaN', () => {
    for (const warnThresholdPct of [0, 101, 1.5, '90', Number.NaN]) {
      expect(
        parseSettingsMessage({ type: 'set-quota', patch: { warnThresholdPct } }),
        String(warnThresholdPct),
      ).toBeNull();
    }
  });

  it('drops a non-boolean opt-in', () => {
    expect(
      parseSettingsMessage({ type: 'set-quota', patch: { claudeOauthUsageApi: 'yes' } }),
    ).toBeNull();
  });

  it('drops unknown keys, an empty patch and a non-record patch', () => {
    expect(
      parseSettingsMessage({ type: 'set-quota', patch: { warnThreshold: 90 } }),
    ).toBeNull();
    expect(
      parseSettingsMessage({ type: 'set-quota', patch: { warnThresholdPct: 90, extra: 1 } }),
    ).toBeNull();
    expect(parseSettingsMessage({ type: 'set-quota', patch: {} })).toBeNull();
    expect(parseSettingsMessage({ type: 'set-quota' })).toBeNull();
    expect(parseSettingsMessage({ type: 'set-quota', patch: [] })).toBeNull();
  });

  it('routes the patch to setQuota', () => {
    const a = spies();
    routeSettingsAction({ type: 'set-quota', patch: { warnThresholdPct: 90 } }, a);
    expect(a.calls.setQuota).toEqual([{ warnThresholdPct: 90 }]);
  });
});

describe('open-quota (US-30-QC)', () => {
  it('parses and routes open-quota', () => {
    expect(parseSettingsMessage({ type: 'open-quota' })).toEqual({ type: 'open-quota' });
    const a = spies();
    routeSettingsAction({ type: 'open-quota' }, a);
    expect(a.calls.openQuota).toEqual([true]);
  });
});

describe('open-graph-prompt', () => {
  it('parses a message with a non-empty identity', () => {
    expect(
      parseSettingsMessage({ type: 'open-graph-prompt', identity: 'karst-graph-planner' }),
    ).toEqual({ type: 'open-graph-prompt', identity: 'karst-graph-planner' });
  });

  it('drops a message with a missing or blank identity', () => {
    expect(parseSettingsMessage({ type: 'open-graph-prompt' })).toBeNull();
    expect(parseSettingsMessage({ type: 'open-graph-prompt', identity: '' })).toBeNull();
  });

  it('routes to openGraphPrompt', () => {
    const calls: string[] = [];
    const actions = { openGraphPrompt: (id: string) => calls.push(id) } as unknown as SettingsActions;
    routeSettingsAction({ type: 'open-graph-prompt', identity: 'karst-graph-node' }, actions);
    expect(calls).toEqual(['karst-graph-node']);
  });
});

describe('fetch-ticket-statuses', () => {
  it('parses a message with a listId', () => {
    expect(parseSettingsMessage({ type: 'fetch-ticket-statuses', listId: '42' })).toEqual({
      type: 'fetch-ticket-statuses',
      listId: '42',
    });
  });

  it('carries an optional teamId', () => {
    expect(
      parseSettingsMessage({ type: 'fetch-ticket-statuses', listId: '42', teamId: '9001' }),
    ).toEqual({ type: 'fetch-ticket-statuses', listId: '42', teamId: '9001' });
  });

  it('drops a message with a missing or blank listId', () => {
    expect(parseSettingsMessage({ type: 'fetch-ticket-statuses' })).toBeNull();
    expect(parseSettingsMessage({ type: 'fetch-ticket-statuses', listId: '' })).toBeNull();
  });

  it('drops a message with a non-string teamId', () => {
    expect(
      parseSettingsMessage({ type: 'fetch-ticket-statuses', listId: '42', teamId: 9001 }),
    ).toBeNull();
  });

  it('routes to fetchTicketStatuses', () => {
    const calls: { listId: string; teamId?: string }[] = [];
    const actions = {
      fetchTicketStatuses: (listId: string, teamId?: string) => calls.push({ listId, teamId }),
    } as unknown as SettingsActions;

    routeSettingsAction(
      { type: 'fetch-ticket-statuses', listId: '42', teamId: '9001' },
      actions,
    );

    expect(calls).toEqual([{ listId: '42', teamId: '9001' }]);
  });
});

describe('fetch-ticket-lists', () => {
  it('parses a message with a teamId', () => {
    expect(parseSettingsMessage({ type: 'fetch-ticket-lists', teamId: '9001' })).toEqual({
      type: 'fetch-ticket-lists', teamId: '9001',
    });
  });
  it('drops a missing/blank teamId', () => {
    expect(parseSettingsMessage({ type: 'fetch-ticket-lists' })).toBeNull();
    expect(parseSettingsMessage({ type: 'fetch-ticket-lists', teamId: '' })).toBeNull();
  });
  it('routes to fetchTicketLists', () => {
    const calls: string[] = [];
    const actions = { fetchTicketLists: (t: string) => calls.push(t) } as unknown as SettingsActions;
    routeSettingsAction({ type: 'fetch-ticket-lists', teamId: '9001' }, actions);
    expect(calls).toEqual(['9001']);
  });
});

describe('parseSettingsMessage — accounts (D505)', () => {
  it('accepts well-formed accounts messages', () => {
    expect(parseSettingsMessage({ type: 'accounts-load' })).toEqual({ type: 'accounts-load' });
    expect(parseSettingsMessage({ type: 'accounts-add', core: 'claude', name: 'w', spec: { source: 'folder', dir: '/h/w' } }))
      .toEqual({ type: 'accounts-add', core: 'claude', name: 'w', spec: { source: 'folder', dir: '/h/w' } });
    expect(parseSettingsMessage({ type: 'accounts-add', core: 'codex', name: 'c', spec: { source: 'command', command: 'codex-w', args: ['-x'] } }))
      .toEqual({ type: 'accounts-add', core: 'codex', name: 'c', spec: { source: 'command', command: 'codex-w', args: ['-x'] } });
    expect(parseSettingsMessage({ type: 'accounts-import-alias', core: 'claude', alias: 'claude-work' }))
      .toEqual({ type: 'accounts-import-alias', core: 'claude', alias: 'claude-work' });
    expect(parseSettingsMessage({ type: 'accounts-delete', core: 'claude', name: 'w', removeFolder: false }))
      .toEqual({ type: 'accounts-delete', core: 'claude', name: 'w', removeFolder: false });
    expect(parseSettingsMessage({ type: 'accounts-copy-seed', core: 'claude', name: 'w', items: ['skills'] }))
      .toEqual({ type: 'accounts-copy-seed', core: 'claude', name: 'w', items: ['skills'] });
    // T1360: the row's Reset and the ⋯ "Make machine default" are accounts messages too;
    // the host drops anything this parser does not name, so both must be accepted.
    expect(parseSettingsMessage({ type: 'accounts-set-machine-default', core: 'claude', name: 'w' }))
      .toEqual({ type: 'accounts-set-machine-default', core: 'claude', name: 'w' });
    expect(parseSettingsMessage({ type: 'accounts-clear-project-choice', core: 'claude' }))
      .toEqual({ type: 'accounts-clear-project-choice', core: 'claude' });
  });

  it('drops an unknown core, a missing name and a bad spec', () => {
    expect(parseSettingsMessage({ type: 'accounts-set-active', core: 'nope', name: 'w' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-set-active', core: 'claude', name: '' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-set-machine-default', core: 'claude', name: '' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-set-machine-default', core: 'nope', name: 'w' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-clear-project-choice', core: 'nope' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-clear-project-choice' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-add', core: 'claude', name: 'w', spec: { source: 'folder' } })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-add', core: 'claude', name: 'w', spec: { source: 'command', command: 'c', args: [1] } })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-delete', core: 'claude', name: 'w' })).toBeNull();
    expect(parseSettingsMessage({ type: 'accounts-copy-seed', core: 'claude', name: 'w', items: [1] })).toBeNull();
    for (const type of ['accounts-set-sbx-token', 'accounts-remove-sbx-token']) {
      expect(parseSettingsMessage({ type, core: 'claude', name: 'w' })).toEqual({ type, core: 'claude', name: 'w' });
      expect(parseSettingsMessage({ type, core: 'claude', name: 'default' })).toBeNull();
      expect(parseSettingsMessage({ type, core: 'codex', name: 'w' })).toBeNull();
      expect(parseSettingsMessage({ type, core: 'claude', name: '' })).toBeNull();
    }
    // A token value in the message is dropped at the boundary.
    expect(parseSettingsMessage({ type: 'accounts-set-sbx-token', core: 'claude', name: 'w', token: 'sk-ant-oat-secret' }))
      .toEqual({ type: 'accounts-set-sbx-token', core: 'claude', name: 'w' });
    expect(parseSettingsMessage({ type: 'accounts-import-alias', core: 'claude', alias: 'a', text: 5 })).toBeNull();
  });

  it('routes an accounts message to actions.accounts', () => {
    const seen: unknown[] = [];
    const actions = { accounts: (m: unknown) => seen.push(m) } as unknown as SettingsActions;
    routeSettingsAction({ type: 'accounts-set-active', core: 'claude', name: 'w' }, actions);
    expect(seen).toEqual([{ type: 'accounts-set-active', core: 'claude', name: 'w' }]);
  });

  it('names every message the accounts tab can send (an unnamed type is dropped)', () => {
    // A new member of the union fails the typecheck until it has a payload here, and
    // a payload that parses to null is exactly the bug this test exists to stop: the
    // host handles the type, but routeSettingsAction drops the webview's message.
    const payloads: { [T in AccountsWebviewMessage['type']]: Record<string, unknown> } = {
      'accounts-load': { type: 'accounts-load' },
      'accounts-add': { type: 'accounts-add', core: 'claude', name: 'w', spec: { source: 'managed' } },
      'accounts-import-alias': { type: 'accounts-import-alias', core: 'claude', alias: 'w' },
      'accounts-set-active': { type: 'accounts-set-active', core: 'claude', name: 'w' },
      'accounts-set-machine-default': { type: 'accounts-set-machine-default', core: 'claude', name: 'w' },
      'accounts-clear-project-choice': { type: 'accounts-clear-project-choice', core: 'claude' },
      'accounts-delete': { type: 'accounts-delete', core: 'claude', name: 'w', removeFolder: false },
      'accounts-seed-items': { type: 'accounts-seed-items', core: 'claude', name: 'w' },
      'accounts-copy-seed': { type: 'accounts-copy-seed', core: 'claude', name: 'w', items: [] },
      'accounts-login': { type: 'accounts-login', core: 'claude', name: 'w' },
      'accounts-pick-folder': { type: 'accounts-pick-folder' },
      'accounts-set-sbx-token': { type: 'accounts-set-sbx-token', core: 'claude', name: 'w' },
      'accounts-remove-sbx-token': { type: 'accounts-remove-sbx-token', core: 'claude', name: 'w' },
    };
    for (const [type, payload] of Object.entries(payloads)) {
      expect(parseSettingsMessage(payload), type).not.toBeNull();
    }
  });
});
