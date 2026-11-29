import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { routeAction, parseWebviewMessage, parseInsideProgress, type DashboardActions } from './messages.js';

const MESSAGES_SOURCE = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), 'messages.ts'),
  'utf8',
);

function actions(): DashboardActions {
  return {
    stopServer: vi.fn(),
    saveEnvOverrides: vi.fn(),
    pauseExecution: vi.fn(),
    unpauseExecution: vi.fn(),
    cancelReload: vi.fn(),
    restartServer: vi.fn(),
    startServer: vi.fn(),
    openServer: vi.fn(),
    copyServerUrl: vi.fn(),
    spinServers: vi.fn(),
    restartServers: vi.fn(),
    stopServers: vi.fn(),
    sandboxSync: vi.fn(),
    sandboxShell: vi.fn(),
    openSettings: vi.fn(),
    sandboxDiff: vi.fn(),
    sandboxStop: vi.fn(),
    sandboxForget: vi.fn(),
    sandboxRemove: vi.fn(),
    sandboxCarry: vi.fn(),
    sandboxStashUpdate: vi.fn(),
    showChanges: vi.fn(),
    openWorktreeTerminal: vi.fn(),
    openWorktreeFolder: vi.fn(),
    copyWorktreeBranch: vi.fn(),
    launchWorktreeExtension: vi.fn(),
    openPr: vi.fn(),
    copyPrUrl: vi.fn(),
    openTicketLink: vi.fn(),
    editTicket: vi.fn(),
    openDependency: vi.fn(),
    stopDriver: vi.fn(),
    shipTicket: vi.fn(),
    retryShip: vi.fn(),
    resumeTicket: vi.fn(),
    sendBackToImplement: vi.fn(),
    resetStage: vi.fn(),
    stallApply: vi.fn(),
    stallRetry: vi.fn(),
    stallPlanning: vi.fn(),
    addressPrFeedback: vi.fn(),
    sendCiFailure: vi.fn(),
    sendGateFailure: vi.fn(),
    autopilotOverride: vi.fn(),
    autopilotApproveOne: vi.fn(),
    autopilotStop: vi.fn(),
    autopilotRetry: vi.fn(),
    rebaseOnBase: vi.fn(),
    mergeAllPrs: vi.fn(),
    deliverToPr: vi.fn(),
    dismissDeliverFailures: vi.fn(),
    rerunGate: vi.fn(),
    createFollowUpTicket: vi.fn(),
    createSubtask: vi.fn(),
    detachSubtask: vi.fn(),
    closeTicket: vi.fn(),
    reopenTicket: vi.fn(),
    archiveTicket: vi.fn(),
    openStageLog: vi.fn(),
    resolveConflicts: vi.fn(),
    resolveAllConflicts: vi.fn(),
    mergePr: vi.fn(),
    dismissPr: vi.fn(),
    undismissPr: vi.fn(),
    refreshPrs: vi.fn(),
    refreshShipPreview: vi.fn(),
    toggleBind: vi.fn(),
    setLayout: vi.fn(),
    switchAgent: vi.fn(),
    copyTicketKey: vi.fn(),
    copyTicketMarkdown: vi.fn(),
    openTicketMarkdown: vi.fn(),
    resumeStage: vi.fn(),
    replanStage: vi.fn(),
    usageLimitPick: vi.fn(),
    usageLimitRetry: vi.fn(),
    runGateOnHost: vi.fn(),
    usageLimitDismiss: vi.fn(),
    setDisabledGate: vi.fn(),
    insideAction: vi.fn(),
    openArtifactResource: vi.fn(),
    baselineApprove: vi.fn(),
    baselineApproveAll: vi.fn(),
    baselineSendRejections: vi.fn(),
    openStoredRevision: vi.fn(),
    diffStoredRevisions: vi.fn(),
    openStoredLive: vi.fn(),
    revealStoredFolder: vi.fn(),
    purgeStoredArtifacts: vi.fn(),
    baselineReject: vi.fn(),
    testerSkippedRerun: vi.fn(),
    testerSkippedAccept: vi.fn(),
    fixParkedRetry: vi.fn(),
    fixParkedAccept: vi.fn(),
    pushDivergedOverwrite: vi.fn(),
    pushDivergedIntegrate: vi.fn(),
    requestStageLog: vi.fn(),
    requestAgentLog: vi.fn(),
    changeBaseRef: vi.fn(),
    requestServerLogs: vi.fn(),
    closeServerLogs: vi.fn(),
    serverLogsMatchCount: vi.fn(),
    serverLogsNewCount: vi.fn(),
    copyServerLogs: vi.fn(),
    openResources: vi.fn(),
    planOpen: vi.fn(),
    planArtifacts: vi.fn(),
  };
}

describe('server-logs-match-count', () => {
  it('parses a non-negative safe count and seq, and drops anything else', () => {
    expect(parseWebviewMessage({ type: 'server-logs-match-count', count: 0, seq: 2 })).toEqual({
      type: 'server-logs-match-count',
      count: 0,
      seq: 2,
    });
    expect(parseWebviewMessage({ type: 'server-logs-match-count', count: 4, seq: 1 })).toEqual({
      type: 'server-logs-match-count',
      count: 4,
      seq: 1,
    });
    for (const bad of [
      { count: -1, seq: 1 },
      { count: 1.5, seq: 1 },
      { count: '1', seq: 1 },
      { seq: 1 },
      { count: 1, seq: -1 },
      { count: 1, seq: 1.5 },
      { count: 1 },
    ]) {
      expect(parseWebviewMessage({ type: 'server-logs-match-count', ...bad })).toBeNull();
    }
  });

  it('routes the count to the host action', () => {
    const a = actions();
    routeAction({ type: 'server-logs-match-count', count: 3, seq: 1 }, a);
    expect(a.serverLogsMatchCount).toHaveBeenCalledWith(3, 1, undefined);
    routeAction({ type: 'server-logs-match-count', count: 3, seq: 1, current: 2 }, a);
    expect(a.serverLogsMatchCount).toHaveBeenLastCalledWith(3, 1, 2);
  });

  it('carries the 1-based current match and drops 0, a fraction or a string', () => {
    expect(
      parseWebviewMessage({ type: 'server-logs-match-count', count: 12, seq: 4, current: 3 }),
    ).toEqual({ type: 'server-logs-match-count', count: 12, seq: 4, current: 3 });
    for (const current of [0, -1, 1.5, '3']) {
      expect(
        parseWebviewMessage({ type: 'server-logs-match-count', count: 12, seq: 4, current }),
      ).toBeNull();
    }
  });
});

describe('server-logs-new-count and server-logs-copy', () => {
  it('parses the new-line count and bounds the copy text', () => {
    expect(parseWebviewMessage({ type: 'server-logs-new-count', count: 12, seq: 2 })).toEqual({
      type: 'server-logs-new-count',
      count: 12,
      seq: 2,
    });
    for (const bad of [{ count: -1, seq: 1 }, { count: 1.5, seq: 1 }, { count: 1 }, { count: 1, seq: -1 }]) {
      expect(parseWebviewMessage({ type: 'server-logs-new-count', ...bad })).toBeNull();
    }
    expect(parseWebviewMessage({ type: 'server-logs-copy', text: 'a\nb' })).toEqual({
      type: 'server-logs-copy',
      text: 'a\nb',
    });
    expect(parseWebviewMessage({ type: 'server-logs-copy' })).toBeNull();
    expect(parseWebviewMessage({ type: 'server-logs-copy', text: 7 })).toBeNull();
    expect(parseWebviewMessage({ type: 'server-logs-copy', text: 'x'.repeat(8_000_001) })).toBeNull();
  });

  it('routes the new-line count and the copy text to the host', () => {
    const a = actions();
    routeAction({ type: 'server-logs-new-count', count: 4, seq: 2 }, a);
    expect(a.serverLogsNewCount).toHaveBeenCalledWith(4, 2);
    routeAction({ type: 'server-logs-copy', text: 'shown' }, a);
    expect(a.copyServerLogs).toHaveBeenCalledWith('shown');
  });
});

describe('routeAction', () => {
  it('dispatches stop-server to the supervisor action with the server id', () => {
    const a = actions();
    routeAction({ type: 'stop-server', serverId: 7 }, a);
    expect(a.stopServer).toHaveBeenCalledWith(7);
  });

  it('dispatches restart-server / open-server', () => {
    const a = actions();
    routeAction({ type: 'restart-server', serverId: 3 }, a);
    routeAction({ type: 'open-server', serverId: 3 }, a);
    expect(a.restartServer).toHaveBeenCalledWith(3);
    expect(a.openServer).toHaveBeenCalledWith(3);
  });

  it('parses start-server with a numeric server id, rejecting a missing or non-numeric one', () => {
    expect(parseWebviewMessage({ type: 'start-server', serverId: 7 })).toEqual({
      type: 'start-server',
      serverId: 7,
    });
    expect(parseWebviewMessage({ type: 'start-server' })).toBeNull();
    expect(parseWebviewMessage({ type: 'start-server', serverId: '7' })).toBeNull();
  });

  it('dispatches start-server to the row-scoped start action, and nothing else', () => {
    const a = actions();
    routeAction({ type: 'start-server', serverId: 7 }, a);
    expect(a.startServer).toHaveBeenCalledTimes(1);
    expect(a.startServer).toHaveBeenCalledWith(7);
    // Not the whole-ticket re-spin: that is `spin-servers`, and it must never
    // be what a single row's Start resolves to.
    expect(a.spinServers).not.toHaveBeenCalled();
    expect(a.restartServer).not.toHaveBeenCalled();
  });

  it('dispatches ticket changes without trusting a companion path', () => {
    const a = actions();
    routeAction({ type: 'show-changes', path: '/forged' }, a);
    expect(a.showChanges).toHaveBeenCalledOnce();
  });

  it('dispatches open-folder by path', () => {
    const a = actions();
    routeAction({ type: 'open-worktree-folder', path: '/wt/a' }, a);
    expect(a.openWorktreeFolder).toHaveBeenCalledWith('/wt/a');
  });

  it('validates and dispatches worktree terminal and branch-copy actions', () => {
    const a = actions();
    routeAction({ type: 'open-worktree-terminal', path: '/wt/a' }, a);
    routeAction({ type: 'copy-worktree-branch', branch: 'karst/A' }, a);
    expect(a.openWorktreeTerminal).toHaveBeenCalledWith('/wt/a');
    expect(a.copyWorktreeBranch).toHaveBeenCalledWith('karst/A');
  });

  it('rejects empty or non-string worktree action payloads', () => {
    expect(parseWebviewMessage({ type: 'open-worktree-terminal', path: '' })).toBeNull();
    expect(parseWebviewMessage({ type: 'copy-worktree-branch', branch: '' })).toBeNull();
    expect(parseWebviewMessage({ type: 'copy-worktree-branch', branch: 4 })).toBeNull();
  });

  it('validates and dispatches launch-worktree-extension by path', () => {
    const a = actions();
    routeAction({ type: 'launch-worktree-extension', path: '/wt/a' }, a);
    expect(a.launchWorktreeExtension).toHaveBeenCalledWith('/wt/a');
    expect(parseWebviewMessage({ type: 'launch-worktree-extension', path: '' })).toBeNull();
    expect(parseWebviewMessage({ type: 'launch-worktree-extension' })).toBeNull();
  });

  it('dispatches open-pr by url', () => {
    const a = actions();
    routeAction({ type: 'open-pr', url: 'http://pr/1' }, a);
    expect(a.openPr).toHaveBeenCalledWith('http://pr/1');
  });

  it('dispatches copy-pr-url by url, and refuses a non-http scheme like open-pr', () => {
    const a = actions();
    routeAction({ type: 'copy-pr-url', url: 'https://github.com/o/r/pull/1' }, a);
    expect(a.copyPrUrl).toHaveBeenCalledWith('https://github.com/o/r/pull/1');
    expect(parseWebviewMessage({ type: 'copy-pr-url', url: 'https://github.com/o/r/pull/1' })).toEqual({
      type: 'copy-pr-url',
      url: 'https://github.com/o/r/pull/1',
    });
    expect(parseWebviewMessage({ type: 'copy-pr-url', url: 'file:///etc/passwd' })).toBeNull();
    expect(parseWebviewMessage({ type: 'copy-pr-url' })).toBeNull();
  });

  it('dispatches copy-server-url by server id', () => {
    const a = actions();
    routeAction({ type: 'copy-server-url', serverId: 9 }, a);
    expect(a.copyServerUrl).toHaveBeenCalledWith(9);
  });

  it('dispatches spin-servers (no payload)', () => {
    const a = actions();
    routeAction({ type: 'spin-servers' }, a);
    expect(a.spinServers).toHaveBeenCalledTimes(1);
  });

  it('parses the panel-level server actions (no payload)', () => {
    expect(parseWebviewMessage({ type: 'restart-servers' })).toEqual({ type: 'restart-servers' });
    expect(parseWebviewMessage({ type: 'stop-servers' })).toEqual({ type: 'stop-servers' });
  });

  it('parses and dispatches the sandbox actions, which carry no payload', () => {
    const a = actions();
    for (const [type, fn] of [
      ['sandbox-sync', 'sandboxSync'], ['sandbox-shell', 'sandboxShell'], ['open-settings', 'openSettings'], ['sandbox-diff', 'sandboxDiff'], ['sandbox-stop', 'sandboxStop'], ['sandbox-remove', 'sandboxRemove'], ['sandbox-forget', 'sandboxForget'],
      ['sandbox-carry', 'sandboxCarry'],
      ['sandbox-stash-update', 'sandboxStashUpdate'],
    ] as const) {
      // A crafted ticket id / name must be dropped: the host acts on the panel's own ticket only.
      expect(parseWebviewMessage({ type, ticketId: 99, name: 'x' })).toEqual({ type });
      routeAction({ type }, a);
      expect(a[fn]).toHaveBeenCalledTimes(1);
    }
  });

  it('dispatches restart-servers / stop-servers, which act on the whole ticket', () => {
    const a = actions();
    routeAction({ type: 'restart-servers' }, a);
    routeAction({ type: 'stop-servers' }, a);
    expect(a.restartServers).toHaveBeenCalledTimes(1);
    expect(a.stopServers).toHaveBeenCalledTimes(1);
    // They are NOT the per-row actions — a panel control that silently fell
    // through to the single-server handler would stop one server and look like
    // it had stopped them all.
    expect(a.stopServer).not.toHaveBeenCalled();
    expect(a.restartServer).not.toHaveBeenCalled();
  });

  it('parses and dispatches open-resources, which carries no payload', () => {
    const a = actions();
    const parsed = parseWebviewMessage({ type: 'open-resources' });
    expect(parsed).toEqual({ type: 'open-resources' });
    // A forged companion field is dropped: this action names no target of its own.
    expect(parseWebviewMessage({ type: 'open-resources', serverId: 9 })).toEqual({
      type: 'open-resources',
    });
    if (parsed) routeAction(parsed, a);
    expect(a.openResources).toHaveBeenCalledTimes(1);
  });

  it('ignores a stray serverId on a panel-level server action', () => {
    // The webview never sends one (the header buttons carry no data-id), so a
    // message that does is malformed — it must not be reshaped into a per-row
    // action by the parser.
    expect(parseWebviewMessage({ type: 'stop-servers', serverId: 4 })).toEqual({
      type: 'stop-servers',
    });
  });

  it('dispatches open-ticket-link only for http(s) urls', () => {
    const a = actions();
    routeAction({ type: 'open-ticket-link', url: 'https://app.clickup.com/t/x' }, a);
    routeAction({ type: 'open-ticket-link', url: 'file:///etc/passwd' }, a);
    expect(a.openTicketLink).toHaveBeenCalledTimes(1);
    expect(a.openTicketLink).toHaveBeenCalledWith('https://app.clickup.com/t/x');
  });

  it('rejects copy-server-url whose serverId is not a number', () => {
    const a = actions();
    routeAction({ type: 'copy-server-url', serverId: '9' }, a);
    expect(a.copyServerUrl).not.toHaveBeenCalled();
  });

  it('ignores an unknown message shape without throwing', () => {
    const a = actions();
    expect(() => routeAction({ type: 'nonsense' } as never, a)).not.toThrow();
  });

  it('rejects a server action whose serverId is not a number', () => {
    const a = actions();
    routeAction({ type: 'stop-server', serverId: '7' }, a);
    routeAction({ type: 'stop-server' }, a);
    expect(a.stopServer).not.toHaveBeenCalled();
  });

  it('rejects the removed path-bearing worktree diff action', () => {
    expect(parseWebviewMessage({ type: 'diff-worktree', path: '/wt/a' })).toBeNull();
  });

  it('rejects an open-pr url that is not http(s) — no file:// or other scheme', () => {
    const a = actions();
    routeAction({ type: 'open-pr', url: 'file:///etc/passwd' }, a);
    routeAction({ type: 'open-pr', url: 'javascript:alert(1)' }, a);
    routeAction({ type: 'open-pr', url: 42 }, a);
    expect(a.openPr).not.toHaveBeenCalled();
    routeAction({ type: 'open-pr', url: 'https://github.com/o/r/pull/1' }, a);
    expect(a.openPr).toHaveBeenCalledWith('https://github.com/o/r/pull/1');
  });

  it('ignores a non-object message (null / string / array)', () => {
    const a = actions();
    expect(() => routeAction(null, a)).not.toThrow();
    expect(() => routeAction('stop-server', a)).not.toThrow();
    expect(() => routeAction([], a)).not.toThrow();
    expect(a.stopServer).not.toHaveBeenCalled();
  });

  it('dispatches edit-ticket to the editTicket action', () => {
    const a = actions();
    routeAction({ type: 'edit-ticket' }, a);
    expect(a.editTicket).toHaveBeenCalled();
  });

  it('parses the driver/ship/resume actions', () => {
    expect(parseWebviewMessage({ type: 'stop-driver' })).toEqual({ type: 'stop-driver' });
    expect(parseWebviewMessage({ type: 'ship-ticket' })).toEqual({ type: 'ship-ticket' });
    expect(parseWebviewMessage({ type: 'resume-ticket' })).toEqual({ type: 'resume-ticket' });
    expect(parseWebviewMessage({ type: 'send-back-to-implement' })).toEqual({
      type: 'send-back-to-implement',
    });
  });

  it('parses cancel-reload and dispatches it to the cancel action (no payload)', () => {
    expect(parseWebviewMessage({ type: 'cancel-reload' })).toEqual({ type: 'cancel-reload' });
    const a = actions();
    routeAction({ type: 'cancel-reload' }, a);
    expect(a.cancelReload).toHaveBeenCalledTimes(1);
    expect(a.shipTicket).not.toHaveBeenCalled();
  });

  it('dispatches stop-driver/ship-ticket/resume-ticket (no payload)', () => {
    const a = actions();
    routeAction({ type: 'stop-driver' }, a);
    routeAction({ type: 'ship-ticket' }, a);
    routeAction({ type: 'resume-ticket' }, a);
    routeAction({ type: 'retry-ship' }, a);
    expect(a.retryShip).toHaveBeenCalledTimes(1);
    expect(a.stopDriver).toHaveBeenCalledTimes(1);
    expect(a.shipTicket).toHaveBeenCalledTimes(1);
    expect(a.resumeTicket).toHaveBeenCalledTimes(1);
  });

  it('dispatches reset-stage payload-free', () => {
    const a = actions();
    routeAction({ type: 'reset-stage', stage: 'review' }, a);
    expect(a.resetStage).toHaveBeenCalledOnce();
  });

  it('dispatches the review-stall Apply with its edits, and Retry and planning payload-free', () => {
    const a = actions();
    routeAction({ type: 'stall-apply', kind: 'agent', label: 'Split', note: 'n', description: 'd' }, a);
    routeAction({ type: 'stall-retry' }, a);
    routeAction({ type: 'stall-planning' }, a);
    expect(a.stallApply).toHaveBeenCalledWith({ kind: 'agent', label: 'Split', note: 'n', description: 'd' });
    expect(a.stallRetry).toHaveBeenCalledOnce();
    expect(a.stallPlanning).toHaveBeenCalledOnce();
  });

  it('the old review-stall messages are gone', () => {
    for (const type of ['review-stall-hint', 'review-stall-continue', 'review-stall-rescope']) {
      expect(parseWebviewMessage({ type })).toBeNull();
    }
  });

  it('validates the stall-apply payload at the boundary', () => {
    const ok = { type: 'stall-apply', kind: 'accept-docs', label: 'L', note: '' };
    expect(parseWebviewMessage(ok)).toEqual(ok);
    expect(parseWebviewMessage({ ...ok, kind: 'other' })).toBeNull();
    expect(parseWebviewMessage({ ...ok, label: '' })).toBeNull();
    expect(parseWebviewMessage({ ...ok, note: 5 })).toBeNull();
    expect(parseWebviewMessage({ ...ok, description: 5 })).toBeNull();
    expect(parseWebviewMessage({ ...ok, acceptanceCheck: 'x'.repeat(20_001) })).toBeNull();
    expect(parseWebviewMessage({ ...ok, acceptanceCheck: 'x' })).toEqual({ ...ok, acceptanceCheck: 'x' });
  });

  it('dispatches send-back-to-implement and drops a forged companion stage', () => {
    const a = actions();
    // The recovery is payload-free: a crafted `stage` field must not reach the
    // host action (which derives availability + the current stage itself).
    routeAction({ type: 'send-back-to-implement', stage: 'ship' }, a);
    expect(a.sendBackToImplement).toHaveBeenCalledOnce();
  });

  it('parses and dispatches send-gate-failure', () => {
    expect(parseWebviewMessage({ type: 'send-gate-failure', repo: 'x' })).toEqual({ type: 'send-gate-failure' });
    const a = actions();
    routeAction({ type: 'send-gate-failure' }, a);
    expect(a.sendGateFailure).toHaveBeenCalledOnce();
  });

  it('parses and dispatches the ship CI actions, dropping forged companions', () => {
    expect(parseWebviewMessage({ type: 'send-ci-failure', repo: 'x' })).toEqual({ type: 'send-ci-failure' });
    expect(parseWebviewMessage({ type: 'rebase-on-base', branch: 'x' })).toEqual({ type: 'rebase-on-base' });
    const a = actions();
    routeAction({ type: 'send-ci-failure' }, a);
    routeAction({ type: 'rebase-on-base' }, a);
    expect(a.sendCiFailure).toHaveBeenCalledOnce();
    expect(a.rebaseOnBase).toHaveBeenCalledOnce();
  });

  it('parses and dispatches deliver-to-pr, dropping forged companions', () => {
    expect(parseWebviewMessage({ type: 'deliver-to-pr', branch: 'x' })).toEqual({ type: 'deliver-to-pr' });
    const a = actions();
    routeAction({ type: 'deliver-to-pr' }, a);
    expect(a.deliverToPr).toHaveBeenCalledOnce();
  });

  it('parses and dispatches dismiss-deliver-failures with an optional gate', () => {
    expect(parseWebviewMessage({ type: 'dismiss-deliver-failures', x: 1 })).toEqual({ type: 'dismiss-deliver-failures' });
    expect(parseWebviewMessage({ type: 'dismiss-deliver-failures', gate: 'unit' })).toEqual({ type: 'dismiss-deliver-failures', gate: 'unit' });
    expect(parseWebviewMessage({ type: 'dismiss-deliver-failures', gate: '' })).toBeNull();
    expect(parseWebviewMessage({ type: 'dismiss-deliver-failures', gate: 5 })).toBeNull();
    const a = actions();
    routeAction({ type: 'dismiss-deliver-failures', gate: 'unit' }, a);
    expect(a.dismissDeliverFailures).toHaveBeenCalledWith('unit');
    routeAction({ type: 'dismiss-deliver-failures' }, a);
    expect(a.dismissDeliverFailures).toHaveBeenLastCalledWith(null);
  });

  it('parses and dispatches create-follow-up-ticket', () => {
    expect(parseWebviewMessage({ type: 'create-follow-up-ticket' })).toEqual({
      type: 'create-follow-up-ticket',
    });
    const a = actions();
    routeAction({ type: 'create-follow-up-ticket' }, a);
    expect(a.createFollowUpTicket).toHaveBeenCalledTimes(1);
  });

  it('parses and dispatches the payload-free close-ticket and reopen-ticket', () => {
    expect(parseWebviewMessage({ type: 'close-ticket', ticketId: 9, reason: 'x' })).toEqual({
      type: 'close-ticket',
    });
    expect(parseWebviewMessage({ type: 'reopen-ticket', ticketId: 9 })).toEqual({
      type: 'reopen-ticket',
    });
    const a = actions();
    routeAction({ type: 'close-ticket' }, a);
    expect(a.closeTicket).toHaveBeenCalledTimes(1);
    expect(a.reopenTicket).not.toHaveBeenCalled();
    routeAction({ type: 'reopen-ticket' }, a);
    expect(a.reopenTicket).toHaveBeenCalledTimes(1);
  });

  it('parses and dispatches the payload-free archive-ticket', () => {
    expect(parseWebviewMessage({ type: 'archive-ticket', ticketId: 9 })).toEqual({ type: 'archive-ticket' });
    const a = actions();
    routeAction({ type: 'archive-ticket' }, a);
    expect(a.archiveTicket).toHaveBeenCalledTimes(1);
    expect(a.reopenTicket).not.toHaveBeenCalled();
  });

  it('parses and dispatches create-subtask', () => {
    expect(parseWebviewMessage({ type: 'create-subtask' })).toEqual({ type: 'create-subtask' });
    const a = actions();
    routeAction({ type: 'create-subtask' }, a);
    expect(a.createSubtask).toHaveBeenCalledTimes(1);
  });

  it('dispatches open-stage-log with the stage key', () => {
    const a = actions();
    routeAction({ type: 'open-stage-log', stageKey: 'review' }, a);
    expect(a.openStageLog).toHaveBeenCalledWith('review');
  });

  /**
   * P2-05 regression: the webview cannot name a path for a stage log. It may
   * only name a stage key; the host re-derives the artifact path from the
   * ticket it owns, so a crafted message cannot aim `Uri.file` at a local file.
   */
  it('refuses an open-stage-log that carries a path or an unknown stage', () => {
    expect(parseWebviewMessage({ type: 'open-stage-log', path: '/etc/passwd' })).toBeNull();
    expect(parseWebviewMessage({ type: 'open-stage-log', path: 42 })).toBeNull();
    expect(parseWebviewMessage({ type: 'open-stage-log' })).toBeNull();
    expect(parseWebviewMessage({ type: 'open-stage-log', stageKey: 'not-a-stage' })).toBeNull();
    expect(parseWebviewMessage({ type: 'open-stage-log', stageKey: 'review' })).toEqual({
      type: 'open-stage-log',
      stageKey: 'review',
    });
  });

  it('dispatches resolve-conflicts with the repo the conflict is in', () => {
    const a = actions();
    routeAction({ type: 'resolve-conflicts', repo: 'api' }, a);
    expect(a.resolveConflicts).toHaveBeenCalledWith('api');
  });

  // The repo name selects which worktree a session is opened against, so it is
  // exactly the field a crafted message would want to bend.
  it('ignores a resolve-conflicts with a missing or non-string repo', () => {
    const a = actions();
    routeAction({ type: 'resolve-conflicts' }, a);
    routeAction({ type: 'resolve-conflicts', repo: 7 }, a);
    routeAction({ type: 'resolve-conflicts', repo: '' }, a);
    expect(a.resolveConflicts).not.toHaveBeenCalled();
  });

  it('dispatches merge-pr with the repo whose PR is being merged', () => {
    const a = actions();
    routeAction({ type: 'merge-pr', repo: '/repo/api' }, a);
    expect(a.mergePr).toHaveBeenCalledWith('/repo/api');
  });

  // Merging is irreversible, so this is the message a crafted one would most want
  // to bend — and it carries NO method: the host asks the user how to merge, so a
  // webview message can never choose the strategy for them.
  it('ignores a merge-pr with a missing or non-string repo, and drops any method', () => {
    const a = actions();
    routeAction({ type: 'merge-pr' }, a);
    routeAction({ type: 'merge-pr', repo: 7 }, a);
    routeAction({ type: 'merge-pr', repo: '' }, a);
    expect(a.mergePr).not.toHaveBeenCalled();
    expect(parseWebviewMessage({ type: 'merge-pr', repo: 'api', method: 'rebase' })).toEqual({
      type: 'merge-pr',
      repo: 'api',
    });
  });

  it('dispatches resolve-all-conflicts with no payload: the store, not the webview, names the repos', () => {
    expect(parseWebviewMessage({ type: 'resolve-all-conflicts', repo: '/etc' })).toEqual({ type: 'resolve-all-conflicts' });
    const a = actions();
    routeAction({ type: 'resolve-all-conflicts' }, a);
    expect(a.resolveAllConflicts).toHaveBeenCalledWith();
    expect(a.resolveConflicts).not.toHaveBeenCalled();
  });

  it('dispatches merge-all-prs with no payload: the webview cannot choose which PRs merge', () => {
    expect(parseWebviewMessage({ type: 'merge-all-prs', repo: 'api', method: 'rebase' })).toEqual({ type: 'merge-all-prs' });
    const a = actions();
    routeAction({ type: 'merge-all-prs' }, a);
    expect(a.mergeAllPrs).toHaveBeenCalledTimes(1);
    expect(a.mergeAllPrs).toHaveBeenCalledWith();
  });

  it('dispatches dismiss-pr and undismiss-pr with the repo they act on', () => {
    const a = actions();
    routeAction({ type: 'dismiss-pr', repo: '/repo/api' }, a);
    routeAction({ type: 'undismiss-pr', repo: '/repo/api' }, a);
    expect(a.dismissPr).toHaveBeenCalledWith('/repo/api');
    expect(a.undismissPr).toHaveBeenCalledWith('/repo/api');
  });

  // Same narrowing as merge-pr: the repo is the whole payload, and the host
  // resolves the PR from the store, so a crafted message cannot name one.
  it('ignores a dismiss-pr with a missing or non-string repo', () => {
    const a = actions();
    routeAction({ type: 'dismiss-pr' }, a);
    routeAction({ type: 'dismiss-pr', repo: 7 }, a);
    routeAction({ type: 'dismiss-pr', repo: '' }, a);
    routeAction({ type: 'undismiss-pr', repo: '' }, a);
    expect(a.dismissPr).not.toHaveBeenCalled();
    expect(a.undismissPr).not.toHaveBeenCalled();
  });

  it('parses change-base-ref', () => {
    expect(
      parseWebviewMessage({ type: 'change-base-ref', repo: '/repo', baseRef: 'epic/x', rebase: true }),
    ).toEqual({ type: 'change-base-ref', repo: '/repo', baseRef: 'epic/x', rebase: true });
  });

  // A missing switch reads as ON — a base change without a rebase would leave
  // the branch sitting on the old base, which is the unsafe reading.
  it('defaults rebase ON when the flag is absent — the safe read of a missing switch', () => {
    expect(
      parseWebviewMessage({ type: 'change-base-ref', repo: '/repo', baseRef: 'epic/x' }),
    ).toMatchObject({ rebase: true });
    expect(
      parseWebviewMessage({ type: 'change-base-ref', repo: '/repo', baseRef: 'epic/x', rebase: false }),
    ).toMatchObject({ rebase: false });
  });

  it('rejects change-base-ref with a blank base, or a missing/non-string repo', () => {
    expect(parseWebviewMessage({ type: 'change-base-ref', repo: '/repo', baseRef: '  ' })).toBeNull();
    expect(parseWebviewMessage({ type: 'change-base-ref', repo: '/repo' })).toBeNull();
    expect(parseWebviewMessage({ type: 'change-base-ref', baseRef: 'epic/x' })).toBeNull();
    expect(parseWebviewMessage({ type: 'change-base-ref', repo: '', baseRef: 'epic/x' })).toBeNull();
    expect(parseWebviewMessage({ type: 'change-base-ref', repo: 7, baseRef: 'epic/x' })).toBeNull();
  });

  it('dispatches change-base-ref to the injected action with the trimmed base', async () => {
    const a = actions();
    (a.changeBaseRef as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true });
    await routeAction({ type: 'change-base-ref', repo: '/repo', baseRef: '  epic/x  ', rebase: false }, a);
    expect(a.changeBaseRef).toHaveBeenCalledWith('/repo', 'epic/x', false);
  });

  // The panel's refresh icon. Payload-free like the other panel-level controls:
  // WHICH ticket's PRs get re-probed is the host's to know, so a companion
  // `repo`/`projectId` is dropped rather than honoured.
  it('dispatches refresh-prs, carrying no target of its own', () => {
    expect(parseWebviewMessage({ type: 'refresh-prs', repo: 'api' })).toEqual({
      type: 'refresh-prs',
    });
    const a = actions();
    routeAction({ type: 'refresh-prs' }, a);
    expect(a.refreshPrs).toHaveBeenCalledOnce();
  });

  // The Ship preview's Refresh (D142). Payload-free for the same reason: the
  // host re-reads the ticket it already owns, so a companion `repo`/`ticketId`
  // is dropped rather than honoured.
  it('dispatches refresh-ship-preview, carrying no target of its own', () => {
    expect(parseWebviewMessage({ type: 'refresh-ship-preview', repo: 'api' })).toEqual({
      type: 'refresh-ship-preview',
    });
    const a = actions();
    routeAction({ type: 'refresh-ship-preview' }, a);
    expect(a.refreshShipPreview).toHaveBeenCalledOnce();
  });

  it('dispatches toggle-bind, carrying no state of its own', () => {
    // The host owns the binding and flips it. A message that carried the desired
    // value could disagree with the host — two panels racing, or a stale webview
    // after a reload — and the pref is window-wide, so the two must not desync.
    expect(parseWebviewMessage({ type: 'toggle-bind', enabled: false })).toEqual({
      type: 'toggle-bind',
    });
    const a = actions();
    routeAction({ type: 'toggle-bind' }, a);
    expect(a.toggleBind).toHaveBeenCalledTimes(1);
  });

  it('set-layout carries a closed set of modes and routes to setLayout', () => {
    expect(parseWebviewMessage({ type: 'set-layout', layout: 'full' })).toEqual({ type: 'set-layout', layout: 'full' });
    expect(parseWebviewMessage({ type: 'set-layout', layout: 'centered' })).toEqual({ type: 'set-layout', layout: 'centered' });
    for (const layout of ['wide', '', 3, null, undefined]) {
      expect(parseWebviewMessage({ type: 'set-layout', layout })).toBeNull();
    }
    const a = actions();
    routeAction({ type: 'set-layout', layout: 'full' }, a);
    expect(a.setLayout).toHaveBeenCalledWith('full');
    routeAction({ type: 'set-layout', layout: 'bogus' }, a);
    expect(a.setLayout).toHaveBeenCalledTimes(1);
  });

  it('parses a switch-agent selection and dispatches it with all three fields', () => {
    const a = actions();
    expect(parseWebviewMessage({
      type: 'switch-agent', provider: 'codex', model: 'gpt-5.2-codex', effort: 'high', ticketId: 999,
    })).toEqual({ type: 'switch-agent', provider: 'codex', model: 'gpt-5.2-codex', effort: 'high' });
    routeAction({ type: 'switch-agent', provider: 'codex', model: 'gpt-5.2-codex', effort: 'high' }, a);
    expect(a.switchAgent).toHaveBeenCalledWith('codex', 'gpt-5.2-codex', 'high');
  });

  it('coerces a blank model and effort to inherit (null)', () => {
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'claude' })).toEqual({
      type: 'switch-agent', provider: 'claude', model: null, effort: null,
    });
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'claude', model: '', effort: '' })).toEqual({
      type: 'switch-agent', provider: 'claude', model: null, effort: null,
    });
  });

  it('rejects a switch-agent to an unknown provider or a non-string model/effort', () => {
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'evil', model: 'x', effort: 'high' })).toBeNull();
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'codex', model: 42, effort: 'high' })).toBeNull();
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'codex', model: 'x'.repeat(300), effort: 'high' })).toBeNull();
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'codex', model: 'x', effort: 42 })).toBeNull();
    expect(parseWebviewMessage({ type: 'switch-agent', provider: 'codex', model: 'x', effort: 'x'.repeat(300) })).toBeNull();
  });

  it('parses and dispatches copy-ticket-key with no payload', () => {
    const a = actions();
    expect(parseWebviewMessage({ type: 'copy-ticket-key' })).toEqual({ type: 'copy-ticket-key' });
    routeAction({ type: 'copy-ticket-key' }, a);
    expect(a.copyTicketKey).toHaveBeenCalledOnce();
  });

  it('parses and dispatches the ticket Markdown copy and open messages with their text', () => {
    const a = actions();
    for (const type of ['copy-ticket-markdown', 'open-ticket-markdown'] as const) {
      expect(parseWebviewMessage({ type, text: '# T1\n\nbody' })).toEqual({ type, text: '# T1\n\nbody' });
      expect(parseWebviewMessage({ type, text: 5 })).toBeNull();
      expect(parseWebviewMessage({ type })).toBeNull();
      expect(parseWebviewMessage({ type, text: 'x'.repeat(2_000_001) })).toBeNull();
    }
    routeAction({ type: 'copy-ticket-markdown', text: 'a' }, a);
    routeAction({ type: 'open-ticket-markdown', text: 'b' }, a);
    expect(a.copyTicketMarkdown).toHaveBeenCalledWith('a');
    expect(a.openTicketMarkdown).toHaveBeenCalledWith('b');
  });

  it('parses a well-formed stage-resume and dispatches it with both fields', () => {
    const a = actions();
    expect(parseWebviewMessage({ type: 'stage-resume', ticketId: 7, stageKey: 'review' })).toEqual({
      type: 'stage-resume',
      ticketId: 7,
      stageKey: 'review',
    });
    routeAction({ type: 'stage-resume', ticketId: 7, stageKey: 'review' }, a);
    expect(a.resumeStage).toHaveBeenCalledWith(7, 'review');
  });

  it('parses well-formed usage-limit messages and dispatches them', () => {
    const a = actions();
    expect(parseWebviewMessage({ type: 'usage-limit-pick', ticketId: 7, stageKey: 'review' })).toEqual({
      type: 'usage-limit-pick',
      ticketId: 7,
      stageKey: 'review',
    });
    routeAction({ type: 'usage-limit-pick', ticketId: 7, stageKey: 'review' }, a);
    expect(a.usageLimitPick).toHaveBeenCalledWith(7, 'review');

    expect(parseWebviewMessage({ type: 'run-gate-on-host', ticketId: 7, stageKey: 'uat' })).toEqual({
      type: 'run-gate-on-host',
      ticketId: 7,
      stageKey: 'uat',
    });
    expect(parseWebviewMessage({ type: 'run-gate-on-host', ticketId: 'x', stageKey: 'uat' })).toBeNull();
    routeAction({ type: 'run-gate-on-host', ticketId: 7, stageKey: 'uat' }, a);
    expect(a.runGateOnHost).toHaveBeenCalledWith(7, 'uat');

    expect(parseWebviewMessage({ type: 'usage-limit-retry', ticketId: 7, stageKey: 'uat' })).toEqual({
      type: 'usage-limit-retry',
      ticketId: 7,
      stageKey: 'uat',
    });
    routeAction({ type: 'usage-limit-retry', ticketId: 7, stageKey: 'uat' }, a);
    expect(a.usageLimitRetry).toHaveBeenCalledWith(7, 'uat');

    expect(parseWebviewMessage({ type: 'usage-limit-dismiss', ticketId: 7, stageKey: 'review' })).toEqual({
      type: 'usage-limit-dismiss',
      ticketId: 7,
      stageKey: 'review',
    });
    routeAction({ type: 'usage-limit-dismiss', ticketId: 7, stageKey: 'review' }, a);
    expect(a.usageLimitDismiss).toHaveBeenCalledWith(7, 'review');
  });

  it('drops usage-limit messages with invalid ticketId or stageKey', () => {
    expect(parseWebviewMessage({ type: 'usage-limit-pick', ticketId: '7', stageKey: 'review' })).toBeNull();
    expect(parseWebviewMessage({ type: 'usage-limit-retry', ticketId: 7, stageKey: 'invalid' })).toBeNull();
    expect(parseWebviewMessage({ type: 'usage-limit-dismiss', ticketId: 7 })).toBeNull();
  });

  it('drops stage-resume with a non-numeric ticketId', () => {
    expect(
      parseWebviewMessage({ type: 'stage-resume', ticketId: '7', stageKey: 'review' }),
    ).toBeNull();
  });

  it('drops stage-resume with an unrecognized stage key', () => {
    expect(
      parseWebviewMessage({ type: 'stage-resume', ticketId: 7, stageKey: 'nonsense' }),
    ).toBeNull();
    expect(
      parseWebviewMessage({ type: 'stage-resume', ticketId: 7 }),
    ).toBeNull();
  });

  it('parses a well-formed stage-replan and dispatches it with both fields', () => {
    const a = actions();
    expect(parseWebviewMessage({ type: 'stage-replan', ticketId: 7, stageKey: 'impl' })).toEqual({
      type: 'stage-replan',
      ticketId: 7,
      stageKey: 'impl',
    });
    routeAction({ type: 'stage-replan', ticketId: 7, stageKey: 'impl' }, a);
    expect(a.replanStage).toHaveBeenCalledWith(7, 'impl');
    // The two controls are distinct actions: a Replan click never resumes.
    expect(a.resumeStage).not.toHaveBeenCalled();
  });

  it('drops stage-replan with a malformed ticketId, an unrecognized stage key, or a missing field', () => {
    expect(parseWebviewMessage({ type: 'stage-replan', ticketId: '7', stageKey: 'impl' })).toBeNull();
    expect(parseWebviewMessage({ type: 'stage-replan', ticketId: 7, stageKey: 'nonsense' })).toBeNull();
    expect(parseWebviewMessage({ type: 'stage-replan', ticketId: 7 })).toBeNull();
  });

  it('parses a well-formed set-disabled-gates message', () => {
    expect(parseWebviewMessage({ type: 'set-disabled-gates', stage: 'uat', name: 'e2e', disabled: true }))
      .toEqual({ type: 'set-disabled-gates', stage: 'uat', name: 'e2e', disabled: true });
  });

  it('drops a set-disabled-gates message naming a stage that resolves no gates', () => {
    for (const stage of ['ship', 'impl', 'merge', '', 'UAT']) {
      expect(parseWebviewMessage({ type: 'set-disabled-gates', stage, name: 'e2e', disabled: true }))
        .toBeNull();
    }
  });

  it('drops a set-disabled-gates message with a missing, blank or non-string name', () => {
    for (const name of [undefined, '', '   ', 7, { toString: () => 'e2e' }]) {
      expect(parseWebviewMessage({ type: 'set-disabled-gates', stage: 'uat', name, disabled: true }))
        .toBeNull();
    }
  });

  it('drops a set-disabled-gates message whose disabled flag is not a boolean', () => {
    expect(parseWebviewMessage({ type: 'set-disabled-gates', stage: 'uat', name: 'e2e', disabled: 'yes' }))
      .toBeNull();
  });

  it('caps an absurdly long gate name rather than routing it', () => {
    expect(parseWebviewMessage({
      type: 'set-disabled-gates', stage: 'uat', name: 'x'.repeat(300), disabled: true,
    })).toBeNull();
  });

  it('routes set-disabled-gates to setDisabledGate with all three fields', () => {
    const a = actions();
    routeAction({ type: 'set-disabled-gates', stage: 'review', name: 'lint', disabled: false }, a);
    expect(a.setDisabledGate).toHaveBeenCalledWith('review', 'lint', false);
  });
});

describe('env-overrides-save', () => {
  it('parses a well-formed env-overrides-save message', () => {
    expect(parseWebviewMessage({ type: 'env-overrides-save', scope: 'api', text: 'A=1\nB=2' }))
      .toEqual({ type: 'env-overrides-save', scope: 'api', text: 'A=1\nB=2' });
  });

  it('keeps an empty body — that is how a scope is cleared', () => {
    expect(parseWebviewMessage({ type: 'env-overrides-save', scope: '*', text: '' }))
      .toEqual({ type: 'env-overrides-save', scope: '*', text: '' });
  });

  it('drops a message with a missing or non-string scope', () => {
    for (const scope of [undefined, '', 7, { toString: () => 'api' }]) {
      expect(parseWebviewMessage({ type: 'env-overrides-save', scope, text: 'A=1' })).toBeNull();
    }
  });

  it('caps an absurdly long scope or body rather than routing it', () => {
    expect(parseWebviewMessage({ type: 'env-overrides-save', scope: 'x'.repeat(300), text: '' }))
      .toBeNull();
    expect(parseWebviewMessage({ type: 'env-overrides-save', scope: 'api', text: 'x'.repeat(20000) }))
      .toBeNull();
  });

  it('routes env-overrides-save to saveEnvOverrides with both fields', () => {
    const a = actions();
    routeAction({ type: 'env-overrides-save', scope: 'api', text: 'A=1' }, a);
    expect(a.saveEnvOverrides).toHaveBeenCalledWith('api', 'A=1');
  });
});

describe('plan-open and plan-artifacts (T1400)', () => {
  it('parses both with a finite session id', () => {
    expect(parseWebviewMessage({ type: 'plan-open', sessionId: 28 })).toEqual({ type: 'plan-open', sessionId: 28 });
    expect(parseWebviewMessage({ type: 'plan-artifacts', sessionId: 0 })).toEqual({ type: 'plan-artifacts', sessionId: 0 });
  });

  it('drops a string, NaN, Infinity or a missing session id rather than coercing it', () => {
    for (const sessionId of ['28', Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, {}]) {
      expect(parseWebviewMessage({ type: 'plan-open', sessionId })).toBeNull();
      expect(parseWebviewMessage({ type: 'plan-artifacts', sessionId })).toBeNull();
    }
  });

  it('routes each message to the action of the same name', () => {
    const a = actions();
    routeAction({ type: 'plan-open', sessionId: 28 }, a);
    routeAction({ type: 'plan-artifacts', sessionId: 29 }, a);
    expect(a.planOpen).toHaveBeenCalledWith(28);
    expect(a.planArtifacts).toHaveBeenCalledWith(29);
  });
});

describe('select-gate-attempt', () => {
  it('parses a well-formed select-gate-attempt message', () => {
    expect(parseWebviewMessage({ type: 'select-gate-attempt', stage: 'uat', key: 'round-2' }))
      .toEqual({ type: 'select-gate-attempt', stage: 'uat', key: 'round-2' });
  });

  it('accepts the Ship stage, whose auto-fix rounds carry tabs too (T1410)', () => {
    expect(parseWebviewMessage({ type: 'select-gate-attempt', stage: 'ship', key: 'ship:2026-11-09T09:01:00.000Z' }))
      .toEqual({ type: 'select-gate-attempt', stage: 'ship', key: 'ship:2026-11-09T09:01:00.000Z' });
  });

  it('drops a select-gate-attempt message naming a stage that resolves no gates', () => {
    for (const stage of ['impl', 'merge', '', 'UAT']) {
      expect(parseWebviewMessage({ type: 'select-gate-attempt', stage, key: 'round-2' }))
        .toBeNull();
    }
  });

  it('drops a select-gate-attempt message with a missing, blank or non-string key', () => {
    for (const key of [undefined, '', 7, { toString: () => 'round-2' }]) {
      expect(parseWebviewMessage({ type: 'select-gate-attempt', stage: 'uat', key }))
        .toBeNull();
    }
  });

  it('caps an absurdly long key rather than routing it', () => {
    expect(parseWebviewMessage({
      type: 'select-gate-attempt', stage: 'uat', key: 'x'.repeat(65),
    })).toBeNull();
  });

  it('accepts a key at the 64-char boundary', () => {
    const key = 'x'.repeat(64);
    expect(parseWebviewMessage({ type: 'select-gate-attempt', stage: 'review', key }))
      .toEqual({ type: 'select-gate-attempt', stage: 'review', key });
  });
});

describe('select-findings-repo', () => {
  it('parses a valid string repo', () => {
    expect(parseWebviewMessage({ type: 'select-findings-repo', stage: 'uat', repo: '/wt/web' }))
      .toEqual({ type: 'select-findings-repo', stage: 'uat', repo: '/wt/web' });
  });

  it('parses null repo as "all"', () => {
    expect(parseWebviewMessage({ type: 'select-findings-repo', stage: 'review', repo: null }))
      .toEqual({ type: 'select-findings-repo', stage: 'review', repo: null });
  });

  it('drops a non-gate stage', () => {
    for (const stage of ['ship', 'impl', 'merge', '', 'UAT']) {
      expect(parseWebviewMessage({ type: 'select-findings-repo', stage, repo: '/a' }))
        .toBeNull();
    }
  });

  it('drops an empty repo string', () => {
    expect(parseWebviewMessage({ type: 'select-findings-repo', stage: 'uat', repo: '' }))
      .toBeNull();
  });

  it('drops a non-string non-null repo', () => {
    expect(parseWebviewMessage({ type: 'select-findings-repo', stage: 'uat', repo: 42 }))
      .toBeNull();
  });

  it('drops an over-long repo path', () => {
    expect(parseWebviewMessage({
      type: 'select-findings-repo', stage: 'review', repo: '/x'.repeat(600),
    })).toBeNull();
  });

  it('accepts a repo at the 1024-char boundary', () => {
    const repo = '/r' + 'e'.repeat(1022);
    expect(parseWebviewMessage({ type: 'select-findings-repo', stage: 'uat', repo }))
      .toEqual({ type: 'select-findings-repo', stage: 'uat', repo });
  });
});

describe('inside-action', () => {
  it('parses the closed message: type + actionId only', () => {
    expect(parseWebviewMessage({ type: 'inside-action', actionId: 'snapshot-7:action-3' })).toEqual({
      type: 'inside-action',
      actionId: 'snapshot-7:action-3',
    });
  });

  it('rejects every legacy target-bearing payload — the id is the only capability', () => {
    expect(
      parseWebviewMessage({
        type: 'inside-action',
        actionId: 'forged',
        path: '/private/etc/passwd',
      }),
    ).toBeNull();
    expect(
      parseWebviewMessage({ type: 'inside-action', actionId: 'x', repo: '/web', number: 40 }),
    ).toBeNull();
    expect(parseWebviewMessage({ type: 'inside-action', actionId: 'x', sha: 'abc' })).toBeNull();
    expect(parseWebviewMessage({ type: 'inside-action', actionId: 'x', kind: 'open-file' })).toBeNull();
    expect(parseWebviewMessage({ type: 'inside-action', actionId: 'x', stage: 'uat' })).toBeNull();
    expect(parseWebviewMessage({ type: 'inside-action', actionId: 'x', processId: 'gates' })).toBeNull();
  });

  it('accepts a well-formed requestId alongside the id (the panel correlates on it)', () => {
    expect(
      parseWebviewMessage({ type: 'inside-action', actionId: 'snapshot-7:action-3', requestId: 'k1-abc' }),
    ).toEqual({ type: 'inside-action', actionId: 'snapshot-7:action-3' });
  });

  it('rejects malformed and oversized action ids', () => {
    expect(parseWebviewMessage({ type: 'inside-action', actionId: '' })).toBeNull();
    expect(parseWebviewMessage({ type: 'inside-action', actionId: 42 })).toBeNull();
    expect(parseWebviewMessage({ type: 'inside-action' })).toBeNull();
    expect(
      parseWebviewMessage({ type: 'inside-action', actionId: 'x'.repeat(97) }),
    ).toBeNull();
    expect(
      parseWebviewMessage({ type: 'inside-action', actionId: 'snapshot-1:action-0\nPATH' }),
    ).toBeNull();
  });

  it('routes the parsed id verbatim to the action', () => {
    const a = actions();
    routeAction({ type: 'inside-action', actionId: 'snapshot-7:action-3' }, a);
    expect(a.insideAction).toHaveBeenCalledWith('snapshot-7:action-3');
  });

  it('does not route a malformed message', () => {
    const a = actions();
    routeAction({ type: 'inside-action', actionId: 'forged', path: '/etc/passwd' }, a);
    expect(a.insideAction).not.toHaveBeenCalled();
  });

  it('routes a valid artifact-open-resource to the action with id and index', () => {
    const a = actions();
    routeAction({ type: 'artifact-open-resource', artifactId: 'uat-report', index: 0 }, a);
    expect(a.openArtifactResource).toHaveBeenCalledWith('uat-report', 0);
  });

  it('routes valid stored-artifact messages to their actions', () => {
    const a = actions();
    const sha = 'a'.repeat(40);
    const sha2 = 'b'.repeat(64);
    routeAction({ type: 'stored-artifact-open', path: 'app/plans/a.md', sha }, a);
    routeAction({ type: 'stored-artifact-diff', path: 'app/plans/a.md', from: sha, to: sha2 }, a);
    routeAction({ type: 'stored-artifact-live', path: 'app/plans/a.md' }, a);
    routeAction({ type: 'stored-artifact-reveal' }, a);
    routeAction({ type: 'stored-artifact-purge' }, a);
    expect(a.openStoredRevision).toHaveBeenCalledWith('app/plans/a.md', sha);
    expect(a.diffStoredRevisions).toHaveBeenCalledWith('app/plans/a.md', sha, sha2);
    expect(a.openStoredLive).toHaveBeenCalledWith('app/plans/a.md');
    expect(a.revealStoredFolder).toHaveBeenCalledTimes(1);
    expect(a.purgeStoredArtifacts).toHaveBeenCalledTimes(1);
  });

  it('drops stored-artifact messages with unsafe paths or non-sha revisions', () => {
    const a = actions();
    const sha = 'a'.repeat(40);
    const bad = ['/etc/passwd', 'app/../x', '', 'a\\b', `${'x/'.repeat(300)}y`, 7 as unknown as string];
    for (const path of bad) {
      routeAction({ type: 'stored-artifact-open', path, sha }, a);
      routeAction({ type: 'stored-artifact-live', path }, a);
    }
    for (const s of ['HEAD', 'abc', `${sha}; rm`, 'A'.repeat(40), undefined as unknown as string]) {
      routeAction({ type: 'stored-artifact-open', path: 'app/x.md', sha: s }, a);
      routeAction({ type: 'stored-artifact-diff', path: 'app/x.md', from: sha, to: s }, a);
    }
    expect(a.openStoredRevision).not.toHaveBeenCalled();
    expect(a.openStoredLive).not.toHaveBeenCalled();
    expect(a.diffStoredRevisions).not.toHaveBeenCalled();
  });

  it('routes valid baseline-approve and baseline-reject messages', () => {
    const a = actions();
    routeAction({ type: 'baseline-approve', blockId: 'baseline-review', indices: [0, 2] }, a);
    expect(a.baselineApprove).toHaveBeenCalledWith('baseline-review', [0, 2]);
    routeAction({ type: 'baseline-reject', blockId: 'baseline-review', index: 1, reason: 'wrong' }, a);
    expect(a.baselineReject).toHaveBeenCalledWith('baseline-review', 1, 'wrong');
  });

  it('routes the two parked fix round messages', () => {
    const a = actions();
    routeAction({ type: 'fix-parked-retry' }, a);
    expect(a.fixParkedRetry).toHaveBeenCalledTimes(1);
    routeAction({ type: 'fix-parked-accept', note: 'known limit' }, a);
    routeAction({ type: 'fix-parked-accept', note: '' }, a);
    expect(a.fixParkedAccept).toHaveBeenNthCalledWith(1, 'known limit');
    expect(a.fixParkedAccept).toHaveBeenNthCalledWith(2, '');
  });

  it('drops a fix-parked-accept with a non-string or an over-long note', () => {
    const a = actions();
    for (const note of [5, null, undefined, 'x'.repeat(2001)]) routeAction({ type: 'fix-parked-accept', note }, a);
    expect(a.fixParkedAccept).not.toHaveBeenCalled();
    routeAction({ type: 'fix-parked-accept', note: 'x'.repeat(2000) }, a);
    expect(a.fixParkedAccept).toHaveBeenCalledTimes(1);
  });

  it('routes baseline-approve-all with the block id only, and drops a wrong block', () => {
    const a = actions();
    routeAction({ type: 'baseline-approve-all', blockId: 'baseline-review' }, a);
    expect(a.baselineApproveAll).toHaveBeenCalledWith('baseline-review');
    routeAction({ type: 'baseline-approve-all', blockId: '/etc/passwd' }, a);
    routeAction({ type: 'baseline-approve-all' }, a);
    expect(a.baselineApproveAll).toHaveBeenCalledTimes(1);
  });

  it('routes baseline-send-rejections with the block id only, and drops a wrong block', () => {
    const a = actions();
    routeAction({ type: 'baseline-send-rejections', blockId: 'baseline-review' }, a);
    expect(a.baselineSendRejections).toHaveBeenCalledWith('baseline-review');
    routeAction({ type: 'baseline-send-rejections', blockId: '/etc/passwd' }, a);
    routeAction({ type: 'baseline-send-rejections' }, a);
    expect(a.baselineSendRejections).toHaveBeenCalledTimes(1);
  });

  it('rejects crafted baseline messages: paths, wrong block, junk indices, bad reasons', () => {
    const a = actions();
    const bad = [
      { type: 'baseline-approve', blockId: '/etc/passwd', indices: [0] },
      { type: 'baseline-approve', blockId: 'uat-report', indices: [0] },
      { type: 'baseline-approve', blockId: 'baseline-review', indices: [] },
      { type: 'baseline-approve', blockId: 'baseline-review', indices: [-1] },
      { type: 'baseline-approve', blockId: 'baseline-review', indices: [1.5] },
      { type: 'baseline-approve', blockId: 'baseline-review', indices: '0' },
      { type: 'baseline-approve', blockId: 'baseline-review', indices: new Array(501).fill(0) },
      { type: 'baseline-reject', blockId: 'baseline-review', index: -1, reason: 'x' },
      { type: 'baseline-reject', blockId: 'baseline-review', index: 0 },
      { type: 'baseline-reject', blockId: 'baseline-review', index: 0, reason: 'x'.repeat(2001) },
      { type: 'baseline-reject', blockId: 'nope', index: 0, reason: 'x' },
    ];
    for (const m of bad) routeAction(m, a);
    expect(a.baselineApprove).not.toHaveBeenCalled();
    expect(a.baselineReject).not.toHaveBeenCalled();
  });

  it('rejects a crafted artifact-open-resource: paths, negative or fractional indexes, junk ids', () => {
    const a = actions();
    // A path is never a valid artifact id, so a forged file path cannot ride in.
    routeAction({ type: 'artifact-open-resource', artifactId: '/etc/passwd', index: 0 }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
    routeAction({ type: 'artifact-open-resource', artifactId: 'uat-report', index: -1 }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
    routeAction({ type: 'artifact-open-resource', artifactId: 'uat-report', index: 1.5 }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
    routeAction({ type: 'artifact-open-resource', artifactId: 'uat-report', index: '0' }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
    routeAction({ type: 'artifact-open-resource', artifactId: '', index: 0 }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
    routeAction({ type: 'artifact-open-resource', artifactId: 'UAT REPORT', index: 0 }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
    routeAction({ type: 'artifact-open-resource', artifactId: 'a'.repeat(65), index: 0 }, a);
    expect(a.openArtifactResource).not.toHaveBeenCalled();
  });
});

describe('parseInsideProgress', () => {
  it('accepts a closed active event', () => {
    expect(
      parseInsideProgress({
        kind: 'active',
        ticketId: 1,
        stage: 'uat',
        processId: 'gates',
        live: { status: 'run', label: 'test (web)' },
      }),
    ).toEqual({
      kind: 'active',
      ticketId: 1,
      stage: 'uat',
      processId: 'gates',
      live: { status: 'run', label: 'test (web)' },
    });
  });

  it('rejects unknown discriminants and statuses', () => {
    expect(parseInsideProgress({ kind: 'started', ticketId: 1, stage: 'uat' })).toBeNull();
    expect(
      parseInsideProgress({ kind: 'active', ticketId: 1, stage: 'fix', processId: 'gates', live: { status: 'run' } }),
    ).toBeNull();
    expect(
      parseInsideProgress({ kind: 'active', ticketId: 1, stage: 'uat', processId: 'gates', live: { status: 'pass' } }),
    ).toBeNull();
  });

  it('rejects unbounded prose on the live header', () => {
    expect(
      parseInsideProgress({
        kind: 'active',
        ticketId: 1,
        stage: 'uat',
        processId: 'gates',
        live: { status: 'run', detail: 'x'.repeat(500) },
      }),
    ).toBeNull();
  });

  it('accepts completed and cleared events with closed process shapes', () => {
    expect(
      parseInsideProgress({
        kind: 'completed',
        ticketId: 1,
        stage: 'uat',
        process: { id: 'gates', kind: 'gates', label: 'Gates', status: 'pass' },
      }),
    ).toMatchObject({ kind: 'completed', process: { id: 'gates', status: 'pass' } });
    expect(
      parseInsideProgress({ kind: 'cleared', ticketId: 1, stage: 'uat', processId: 'gates' }),
    ).toEqual({ kind: 'cleared', ticketId: 1, stage: 'uat', processId: 'gates' });
  });
});

describe('stage-log-request ship', () => {
  it('accepts the ship console and refuses an unknown stage', () => {
    expect(parseWebviewMessage({ type: 'stage-log-request', stage: 'ship' })).toEqual({ type: 'stage-log-request', stage: 'ship' });
    expect(parseWebviewMessage({ type: 'stage-log-request', stage: 'deploy' })).toBeNull();
  });
});

describe('stage-log-request', () => {
  it('accepts a gate stage (uat/review) only — closed vocabulary (UI-R16)', () => {
    expect(parseWebviewMessage({ type: 'stage-log-request', stage: 'uat' })).toEqual({
      type: 'stage-log-request',
      stage: 'uat',
    });
    expect(parseWebviewMessage({ type: 'stage-log-request', stage: 'review' })).toEqual({
      type: 'stage-log-request',
      stage: 'review',
    });
    // Stages without a console (ship has one since T1018), missing stage, and wrong types all drop the message.
    expect(parseWebviewMessage({ type: 'stage-log-request', stage: 'impl' })).toBeNull();
    expect(parseWebviewMessage({ type: 'stage-log-request' })).toBeNull();
    expect(parseWebviewMessage({ type: 'stage-log-request', stage: 42 })).toBeNull();
  });

  it('routes to requestStageLog with the validated stage', () => {
    const calls: string[] = [];
    routeAction({ type: 'stage-log-request', stage: 'review' }, {
      ...actions(),
      requestStageLog: (stage) => void calls.push(stage),
    });
    expect(calls).toEqual(['review']);
  });

  it('never routes an unparsed stage-log-request (unknown stays silent)', () => {
    let called = false;
    routeAction({ type: 'stage-log-request', stage: 'done' }, {
      ...actions(),
      requestStageLog: () => void (called = true),
    });
    expect(called).toBe(false);
  });
});

describe('agent-log-request', () => {
  it('accepts a gate-lane AI process (tester/review) only — closed vocabulary (UI-R16)', () => {
    expect(parseWebviewMessage({ type: 'agent-log-request', processId: 'tester' })).toEqual({
      type: 'agent-log-request',
      processId: 'tester',
    });
    expect(parseWebviewMessage({ type: 'agent-log-request', processId: 'review' })).toEqual({
      type: 'agent-log-request',
      processId: 'review',
    });
    // Any other process id, a missing id, or a wrong type drops the message.
    expect(parseWebviewMessage({ type: 'agent-log-request', processId: 'gates' })).toBeNull();
    expect(parseWebviewMessage({ type: 'agent-log-request', processId: 'impl' })).toBeNull();
    expect(parseWebviewMessage({ type: 'agent-log-request' })).toBeNull();
    expect(parseWebviewMessage({ type: 'agent-log-request', processId: 42 })).toBeNull();
  });

  it('routes to requestAgentLog with the validated process', () => {
    const calls: string[] = [];
    routeAction({ type: 'agent-log-request', processId: 'tester' }, {
      ...actions(),
      requestAgentLog: (processId) => void calls.push(processId),
    });
    expect(calls).toEqual(['tester']);
  });

  it('never routes an unparsed agent-log-request (unknown stays silent)', () => {
    let called = false;
    routeAction({ type: 'agent-log-request', processId: 'ship' }, {
      ...actions(),
      requestAgentLog: () => void (called = true),
    });
    expect(called).toBe(false);
  });
});

describe('xterm-request', () => {
  it('accepts a payload-free request and drops companion fields', () => {
    expect(parseWebviewMessage({ type: 'xterm-request' })).toEqual({ type: 'xterm-request' });
    expect(parseWebviewMessage({ type: 'xterm-request', js: 'x' })).toEqual({ type: 'xterm-request' });
  });

  it('routes to no action — the panel host answers it with the bundle', () => {
    expect(() => routeAction({ type: 'xterm-request' }, actions())).not.toThrow();
  });
});

describe('server-logs-detach', () => {
  it('accepts a payload-free detach and drops companion fields', () => {
    expect(parseWebviewMessage({ type: 'server-logs-detach' })).toEqual({
      type: 'server-logs-detach',
    });
    expect(parseWebviewMessage({ type: 'server-logs-detach', ticketId: 9 })).toEqual({
      type: 'server-logs-detach',
    });
  });

  it('routes to the optional onServerLogsDetach action', () => {
    const detach = vi.fn();
    routeAction({ type: 'server-logs-detach' }, { ...actions(), onServerLogsDetach: detach });
    expect(detach).toHaveBeenCalledOnce();
  });

  it('is a no-op when no detach action is supplied (existing panels keep working)', () => {
    expect(() => routeAction({ type: 'server-logs-detach' }, actions())).not.toThrow();
  });
});

describe('legacy ship-progress retirement (Finding 12)', () => {
  it('no longer carries the legacy ship-progress host message or its step type', () => {
    // Ship progress flows exclusively through the generic inside-progress
    // union (progress.ts): the per-repo/per-step `ship-progress` member and
    // its ShipStepEvent import must be gone from the messages boundary.
    expect(MESSAGES_SOURCE).not.toMatch(/ship-progress/);
    expect(MESSAGES_SOURCE).not.toMatch(/ShipStepEvent/);
  });
});

describe('autopilot messages (T1004)', () => {
  it('parses a valid override, approve, stop and retry and drops forged companions', () => {
    expect(parseWebviewMessage({ type: 'autopilot-override', mode: 'on', ticketId: 9 })).toEqual({ type: 'autopilot-override', mode: 'on' });
    expect(parseWebviewMessage({ type: 'autopilot-approve-one', repo: 'api', kind: 'ci', x: 1 })).toEqual({ type: 'autopilot-approve-one', repo: 'api', kind: 'ci' });
    expect(parseWebviewMessage({ type: 'autopilot-stop', when: 'now' })).toEqual({ type: 'autopilot-stop', when: 'now' });
    expect(parseWebviewMessage({ type: 'autopilot-retry', repo: 'x' })).toEqual({ type: 'autopilot-retry' });
  });

  it('rejects a bad payload', () => {
    expect(parseWebviewMessage({ type: 'autopilot-override', mode: 'merge' })).toBeNull();
    expect(parseWebviewMessage({ type: 'autopilot-approve-one', repo: '', kind: 'ci' })).toBeNull();
    expect(parseWebviewMessage({ type: 'autopilot-approve-one', repo: 'api', kind: 'push' })).toBeNull();
    expect(parseWebviewMessage({ type: 'autopilot-stop', when: 'later' })).toBeNull();
  });

  it('routes each message to its action', () => {
    const a = actions();
    routeAction({ type: 'autopilot-override', mode: 'off' }, a);
    routeAction({ type: 'autopilot-approve-one', repo: 'api', kind: 'ci' }, a);
    routeAction({ type: 'autopilot-stop', when: 'after-round' }, a);
    routeAction({ type: 'autopilot-retry' }, a);
    expect(a.autopilotOverride).toHaveBeenCalledWith('off');
    expect(a.autopilotApproveOne).toHaveBeenCalledWith('api', 'ci');
    expect(a.autopilotStop).toHaveBeenCalledWith('after-round');
    expect(a.autopilotRetry).toHaveBeenCalledOnce();
  });
});
