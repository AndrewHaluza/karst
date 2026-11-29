import { DefaultedSessionManager } from './testing/launchDefaults.js';
import { describe, expect, it, vi } from 'vitest';
import {
  type RestoredSession,
  type SessionCloseInfo,
  type SessionTerminal,
  type TerminalHost,
} from './session.js';
import {
  recoverSession,
  recoveryOutcomeDisposition,
  SessionRecoveryLifecycle,
} from './sessionRecovery.js';
import type { AgentAdapter } from '../agent/adapter.js';

interface RecordedTerminal extends SessionTerminal {
  shown: number;
  disposed: boolean;
  closeHandler?: (info: SessionCloseInfo) => void;
}

function recordedTerminal(): RecordedTerminal {
  const terminal: RecordedTerminal = {
    shown: 0,
    disposed: false,
    show: () => {
      terminal.shown++;
    },
    sendText: () => {},
    dispose: () => {
      terminal.disposed = true;
      terminal.closeHandler?.({});
    },
    onDidClose: (handler) => {
      terminal.closeHandler = handler;
    },
  };
  return terminal;
}

function restoredSession(
  ticketId: number,
  launchId?: string,
  exited?: boolean,
): RestoredSession & { terminal: RecordedTerminal } {
  return {
    ticketId,
    ...(launchId ? { launchId } : {}),
    ...(exited ? { exited } : {}),
    terminal: recordedTerminal(),
  };
}

/** A host whose restored list is the source of late-revived terminals. */
function hostWith(restored: RestoredSession[]): {
  host: TerminalHost;
  created: RecordedTerminal[];
} {
  const created: RecordedTerminal[] = [];
  return {
    created,
    host: {
      createTerminal: () => {
        const terminal = recordedTerminal();
        created.push(terminal);
        return terminal;
      },
      restoredSessions: () => restored,
    },
  };
}

const adapter: AgentAdapter = {
  buildInteractiveCommand: () => ({ command: 'agent', args: [], env: {} }),
  runHeadless: () => Promise.reject(new Error('not used')),
  requiredBinary: 'agent',
  capabilities: { lifecycleEvents: true, resume: true },
};

const channelFor = () => ({
  endpointUrl: 'http://127.0.0.1:4567/hooks',
  configDir: '/runtime',
  launchId: 'fresh-launch',
});

describe('adopting terminals VS Code revives after the activation scan', () => {
  it('adopts a late-revived terminal instead of launching a second agent', () => {
    const restored = restoredSession(7, 'old-launch');
    const { host, created } = hostWith([restored]);
    const adopted: Array<[number, string | undefined]> = [];
    const mgr = new DefaultedSessionManager(
      host,
      () => {
        throw new Error('adoption must not allocate a launch generation');
      },
      undefined,
      undefined,
      undefined,
      (ticketId, launchId) => adopted.push([ticketId, launchId]),
    );

    mgr.openSession(adapter, 7, '/wt/a');

    expect(created).toHaveLength(0);
    expect(mgr.isOpen(7)).toBe(true);
    expect(restored.terminal.shown).toBe(1);
    expect(restored.terminal.disposed).toBe(false);
    expect(adopted).toEqual([[7, 'old-launch']]);
  });

  it('launches fresh when the only restored terminal is a dead process', () => {
    const restored = restoredSession(7, 'old-launch', true);
    const { host, created } = hostWith([restored]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');

    expect(created).toHaveLength(1);
    expect(restored.terminal.shown).toBe(0);
  });

  it('leaves other tickets alone when adopting for one', () => {
    const other = restoredSession(9, 'other-launch');
    const { host, created } = hostWith([other]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');

    expect(created).toHaveLength(1);
    expect(other.terminal.shown).toBe(0);
    expect(mgr.isOpen(9)).toBe(false);
  });

  it('disposes and retires a late arrival for a ticket already running here', () => {
    const { host } = hostWith([]);
    const closed: Array<[number, string | undefined]> = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      (ticketId, launchId) => closed.push([ticketId, launchId]),
    );
    mgr.openSession(adapter, 7, '/wt/a');
    const late = restoredSession(7, 'old-launch');

    expect(mgr.adoptLateSession(late, () => 'resume')).toEqual({
      kind: 'duplicate',
    });
    expect(late.terminal.disposed).toBe(true);
    expect(closed).toEqual([[7, 'old-launch']]);
    expect(mgr.isOpen(7)).toBe(true);
  });

  it('ignores the open event for the terminal it just created', () => {
    const { host } = hostWith([]);
    const closed: Array<[number, string | undefined]> = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      (ticketId, launchId) => closed.push([ticketId, launchId]),
    );
    mgr.openSession(adapter, 7, '/wt/a');
    const own = restoredSession(7, 'fresh-launch');

    expect(mgr.adoptLateSession(own, () => 'resume')).toEqual({ kind: 'known' });
    expect(own.terminal.disposed).toBe(false);
    expect(closed).toEqual([]);
  });

  it('adopts a late arrival for an untracked ticket with its disposition', () => {
    const { host } = hostWith([]);
    const adopted: Array<[number, string | undefined]> = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      (ticketId, launchId) => adopted.push([ticketId, launchId]),
    );
    const late = restoredSession(7, 'old-launch');

    expect(mgr.adoptLateSession(late, () => 'idle')).toEqual({
      kind: 'adopted',
      disposition: 'idle',
    });
    expect(mgr.isOpen(7)).toBe(true);
    expect(adopted).toEqual([[7, 'old-launch']]);
  });

  it('never touches a terminal belonging to another project', () => {
    const { host } = hostWith([]);
    const mgr = new DefaultedSessionManager(host, channelFor);
    const late = restoredSession(7, 'old-launch');

    expect(mgr.adoptLateSession(late, () => 'ignore')).toEqual({
      kind: 'ignored',
    });
    expect(late.terminal.disposed).toBe(false);
    expect(mgr.isOpen(7)).toBe(false);
  });

  it('does not adopt a late arrival whose process already exited', () => {
    const { host } = hostWith([]);
    const mgr = new DefaultedSessionManager(host, channelFor);
    const late = restoredSession(7, 'old-launch', true);

    expect(mgr.adoptLateSession(late, () => 'resume')).toEqual({
      kind: 'ignored',
    });
    expect(mgr.isOpen(7)).toBe(false);
  });
});

describe('reload whose terminal tab is revived after the activation scan', () => {
  it('recovers onto the revived terminal instead of a second agent', async () => {
    // The scan finds nothing: VS Code has not revived the tab yet.
    const revived: RestoredSession[] = [];
    const created: RecordedTerminal[] = [];
    const host: TerminalHost = {
      createTerminal: () => {
        const terminal = recordedTerminal();
        created.push(terminal);
        return terminal;
      },
      restoredSessions: () => revived,
    };
    const lifecycle = new SessionRecoveryLifecycle(50);
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      (ticketId, launchId) => lifecycle.sessionClosed(ticketId, launchId),
      (ticketId, launchId) => lifecycle.adoptLaunch(ticketId, launchId),
    );
    expect(mgr.reconcileRestoredSessions(() => 'resume')).toEqual({
      resume: [],
      idle: [],
    });

    const late = restoredSession(7, 'old-launch');
    const outcome = await recoverSession(mgr, lifecycle, 7, (ticketId) => {
      // The tab lands between the scan and the replacement launch.
      revived.push(late);
      mgr.openSession(adapter, ticketId, '/wt/a');
      return Promise.resolve();
    });

    expect(outcome).toEqual({ kind: 'adopted' });
    expect(recoveryOutcomeDisposition(outcome)).toBe('ready');
    expect(created).toHaveLength(0);
    expect(late.terminal.disposed).toBe(false);
    expect(mgr.isOpen(7)).toBe(true);
  });
});

describe('recovery superseded by an adopted terminal', () => {
  it('reports adopted and keeps the adopted terminal alive', async () => {
    const lifecycle = new SessionRecoveryLifecycle(50);
    let disposed = false;
    const sessions = {
      isOpen: () => true,
      disposeSession: () => {
        disposed = true;
      },
    };

    const outcome = await recoverSession(sessions, lifecycle, 7, () => {
      // The revived terminal reaches the manager while the replacement is
      // still being opened; adoption supersedes this recovery attempt.
      lifecycle.adoptLaunch(7, 'old-launch');
      return Promise.resolve();
    });

    expect(outcome).toEqual({ kind: 'adopted' });
    expect(disposed).toBe(false);
    expect(recoveryOutcomeDisposition(outcome)).toBe('ready');
  });
});

describe('adopted ssh session close stop (D830)', () => {
  const managerWithWarn = (host: TerminalHost, warnings: string[]) =>
    new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      (m) => warnings.push(m),
    );

  it('a late-adopted terminal stops the remote agent on an intended close only', async () => {
    const { host } = hostWith([]);
    const warnings: string[] = [];
    const debug: string[] = [];
    const mgr = managerWithWarn(host, warnings);
    const stop = vi.fn(async () => 'stopped' as const);
    const stopFor = vi.fn((id: number) => (id === 7 ? stop : undefined));
    mgr.setAdoptedRemoteStop(stopFor, (m) => debug.push(m));
    const late = restoredSession(7, 'old-launch');

    expect(mgr.adoptLateSession(late, () => 'resume')).toEqual({ kind: 'adopted', disposition: 'resume' });
    expect(stopFor).toHaveBeenCalledWith(7);

    late.terminal.closeHandler?.({ code: 0, reason: 'user' });
    await vi.waitFor(() => expect(debug).toEqual(['[ssh] ticket 7: remote stop on close: stopped']));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(warnings).toEqual([]);
  });

  it('a late-adopted terminal keeps the agent on a process close and warns on an unknown one', () => {
    const warnings: string[] = [];
    const stop = vi.fn(async () => 'stopped' as const);
    for (const reason of ['process', 'unknown'] as const) {
      const { host } = hostWith([]);
      const mgr = managerWithWarn(host, warnings);
      mgr.setAdoptedRemoteStop(() => stop);
      const late = restoredSession(7, 'old-launch');
      mgr.adoptLateSession(late, () => 'resume');
      late.terminal.closeHandler?.({ reason });
    }
    expect(stop).not.toHaveBeenCalled();
    expect(warnings).toEqual(['[ssh] ticket 7 closed for an unknown reason; the remote agent keeps running']);
  });

  it('a revived terminal adopted on reconcile stops the remote agent on an intended close', async () => {
    const revived = restoredSession(8, 'launch-8');
    const { host } = hostWith([revived]);
    const warnings: string[] = [];
    const mgr = managerWithWarn(host, warnings);
    const stop = vi.fn(async () => {
      throw new Error('ssh down');
    });
    mgr.setAdoptedRemoteStop((id) => (id === 8 ? stop : undefined));

    expect(mgr.reconcileRestoredSessions(() => 'resume')).toEqual({ resume: [8], idle: [] });
    revived.terminal.closeHandler?.({ reason: 'extension' });

    await vi.waitFor(() => expect(warnings).toEqual(['[ssh] ticket 8: remote stop on close failed: ssh down']));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('no resolver, no stop, or a throwing resolver never blocks the adoption', () => {
    const warnings: string[] = [];
    // No resolver bound at all.
    const plain = hostWith([]);
    const none = managerWithWarn(plain.host, warnings);
    const first = restoredSession(7, 'a');
    expect(none.adoptLateSession(first, () => 'resume')).toEqual({ kind: 'adopted', disposition: 'resume' });
    first.terminal.closeHandler?.({ reason: 'user' });

    // A resolver that throws: a WARN, and the terminal is still adopted.
    const throwing = managerWithWarn(hostWith([]).host, warnings);
    throwing.setAdoptedRemoteStop(() => {
      throw new Error('no placement');
    });
    const second = restoredSession(9, 'b');
    expect(throwing.adoptLateSession(second, () => 'resume')).toEqual({ kind: 'adopted', disposition: 'resume' });
    expect(throwing.isOpen(9)).toBe(true);
    second.terminal.closeHandler?.({ reason: 'user' });

    expect(warnings).toEqual(['[ssh] ticket 9: no remote stop for the adopted session: no placement']);
  });
});
