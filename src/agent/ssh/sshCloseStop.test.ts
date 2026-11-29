import { describe, expect, it } from 'vitest';
import type { SessionCloseInfo } from '../../ui/session.js';
import { sshCloseStopsAgent } from './sshCloseStop.js';

/**
 * D830: ONLY an intended close stops the remote agent. tmux keeps it alive on
 * purpose (D555): a dropped connection and a window reload reattach to it.
 */
describe('sshCloseStopsAgent', () => {
  it.each<[string, SessionCloseInfo, boolean]>([
    ['the user closed the tab', { reason: 'user' }, true],
    ['karst closed it (Stop, Autopilot, close ticket)', { reason: 'extension' }, true],
    ['karst closed it with an exit code', { code: 0, reason: 'extension' }, true],
    ['a tmux detach exits 0', { code: 0, reason: 'process' }, false],
    ['a process exit 255', { code: 255, reason: 'process' }, false],
    ['any other process code', { code: 137, reason: 'process' }, false],
    ['the IDE shut down', { code: 1, reason: 'shutdown' }, false],
    ['a replace (a launch follows)', { reason: 'replace' }, false],
    ['a failed recovery restart', { reason: 'recovery' }, false],
    ['an unknown reason', { reason: 'unknown' }, false],
    ['an unknown reason with a code', { code: 0, reason: 'unknown' }, false],
    ['a revived terminal with no exitStatus', {}, false],
  ])('%s → stop=%s', (_label, info, stops) => {
    expect(sshCloseStopsAgent(info)).toBe(stops);
  });

  it('no info at all keeps the agent', () => {
    expect(sshCloseStopsAgent(undefined)).toBe(false);
  });
});
