import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fakeSbxProcess } from '../../agent/sbx/fakeSbxProcess.js';
import { fakeSshProcess } from '../../agent/ssh/fakeSshProcess.js';
import { REMOTE_TRUST_FILE, remoteTrustKey } from '../../agent/ssh/remoteTrust.js';
import { sshProjectPrefix } from '../../agent/ssh/sshNames.js';
import { readSshStrays, SSH_STRAYS_FILE, type SshStrayRecord } from '../../agent/ssh/sshStrays.js';
import { FAKE_INSTALL_ID, FAKE_REMOTE, fakeSshRunnerDeps } from './fakeSshRunnerDeps.js';
import { CANCEL } from './sandboxLifecycleOps.js';
import { DELETE_REMOTE, DELETE_REMOTE_WORKSPACE, KEEP, returningStraysOp, SYNC_TO_BRANCH, type StrayReturnDeps } from './sshStrayReturnOps.js';

const NAME = `${sshProjectPrefix('/p', FAKE_INSTALL_ID)}-7-claude`;
const PATH = `${FAKE_REMOTE.remoteDir}/${NAME}`;
const RECORD: SshStrayRecord = {
  remote: 'devbox', userHost: 'karst@vm.example.com:22', path: PATH, ticketId: 7, forgottenAt: '2026-02-03T04:05:06.000Z',
};

function dirOf(records: readonly SshStrayRecord[] = [RECORD]): string {
  const dir = mkdtempSync(join(tmpdir(), 'karst-stray-return-'));
  writeFileSync(join(dir, REMOTE_TRUST_FILE), JSON.stringify({ devbox: remoteTrustKey('devbox', FAKE_REMOTE) }));
  writeFileSync(join(dir, SSH_STRAYS_FILE), JSON.stringify(records));
  return dir;
}

type Answers = Record<string, { code?: number; stdout?: string; stderr?: string; transport?: true }>;

function harness(over: Partial<StrayReturnDeps> = {}, answers: Answers = {}) {
  const trustDir = over.trustDir ?? dirOf();
  const ssh = fakeSshProcess({ '# karst-forget-return-count': { stdout: '3\n' }, ...answers });
  const host = fakeSbxProcess();
  const choose = vi.fn(async (_message: string, _choices: readonly string[]): Promise<string | undefined> => KEEP);
  const infoActions = vi.fn(async (_message: string, _actions: readonly string[], _ticketId?: number): Promise<string | undefined> => KEEP);
  const notify = { info: vi.fn(), warn: vi.fn(), error: vi.fn(async () => {}), infoActions };
  const deps: StrayReturnDeps = {
    projectRoot: '/p', trustDir, remotes: () => ({ devbox: FAKE_REMOTE }), installId: () => FAKE_INSTALL_ID,
    ssh, host, sshRunnerDeps: fakeSshRunnerDeps(ssh, { globalStorageDir: trustDir }),
    choose, notify, liveWorkspaceNames: () => [], hostWorktreeOf: () => '/wt', now: () => Date.parse('2026-03-04T05:06:07.000Z'),
    ...over,
  };
  return { deps, ssh, host, choose, notify, infoActions, trustDir };
}

describe('returningStraysOp (D830 part B)', () => {
  it('shows ONE notification per ticket with the count of commits not on the host', async () => {
    const second = { ...RECORD, path: `${FAKE_REMOTE.remoteDir}/${sshProjectPrefix('/p', FAKE_INSTALL_ID)}-7-codex` };
    const trustDir = dirOf([RECORD, second]);
    const { deps, infoActions } = harness({ trustDir });
    await returningStraysOp(deps);
    expect(infoActions).toHaveBeenCalledTimes(1);
    const [message, actions, ticketId] = infoActions.mock.calls[0]!;
    expect(message).toContain(PATH);
    expect(message).toContain('3 commits not on the host');
    expect(actions).toEqual([SYNC_TO_BRANCH, DELETE_REMOTE, KEEP]);
    expect(ticketId).toBe(7);
  });

  it('an undeclared remote keeps the record and makes no ssh call', async () => {
    const trustDir = dirOf([{ ...RECORD, remote: 'gone' }]);
    const { deps, ssh, infoActions } = harness({ trustDir });
    await returningStraysOp(deps);
    expect(ssh.calls).toEqual([]);
    expect(infoActions).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('an unconfirmed remote keeps the record and makes no ssh call', async () => {
    const trustDir = mkdtempSync(join(tmpdir(), 'karst-stray-return-'));
    writeFileSync(join(trustDir, REMOTE_TRUST_FILE), JSON.stringify({ devbox: 'a-different-hash' }));
    writeFileSync(join(trustDir, SSH_STRAYS_FILE), JSON.stringify([RECORD]));
    const { deps, ssh, infoActions } = harness({ trustDir });
    await returningStraysOp(deps);
    expect(ssh.calls).toEqual([]);
    expect(infoActions).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('an unreachable remote keeps the record', async () => {
    const { deps, infoActions, trustDir } = harness({}, { '# karst-forget-return-count': { code: 255, transport: true } });
    await returningStraysOp(deps);
    expect(infoActions).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('Keep leaves the record so the next window open asks again', async () => {
    const { deps, trustDir, infoActions } = harness();
    await returningStraysOp(deps);
    expect(infoActions.mock.calls[0]![1]).toContain(KEEP);
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('Delete asks the modal and does nothing when it is dismissed', async () => {
    const { deps, choose, trustDir, infoActions } = harness();
    infoActions.mockResolvedValueOnce(DELETE_REMOTE);
    choose.mockResolvedValueOnce(undefined);
    await returningStraysOp(deps);
    expect(choose).toHaveBeenCalledWith(expect.stringContaining(PATH), [DELETE_REMOTE_WORKSPACE, CANCEL]);
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('Delete refuses while a ticket placement names the same workspace', async () => {
    const { deps, choose, trustDir, infoActions } = harness({ liveWorkspaceNames: () => [`devbox/${NAME}`] });
    infoActions.mockResolvedValueOnce(DELETE_REMOTE);
    await returningStraysOp(deps);
    expect(choose).not.toHaveBeenCalled();
    expect(deps.notify.warn).toHaveBeenCalledWith(expect.stringContaining('named by a ticket'));
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('Delete runs the guarded delete and drops the record', async () => {
    const { deps, choose, trustDir, infoActions } = harness();
    infoActions.mockResolvedValueOnce(DELETE_REMOTE);
    choose.mockResolvedValueOnce(DELETE_REMOTE_WORKSPACE);
    await expect(returningStraysOp(deps)).resolves.toBe(1);
    expect(readSshStrays(trustDir)).toEqual([]);
  });

  it('Sync to a branch fetches the forgotten ref, creates the branch, then offers Delete', async () => {
    const { deps, host, infoActions, trustDir } = harness();
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH).mockResolvedValueOnce(KEEP);
    await returningStraysOp(deps);
    const calls = host.calls.map((c) => [c.command, ...c.args].join(' '));
    expect(calls.some((l) => l.includes('HEAD:refs/karst/forgotten/7-2026-03-04'))).toBe(true);
    expect(calls.some((l) => l.includes('branch -f karst/forgotten/7'))).toBe(true);
    expect(infoActions.mock.calls[1]![1]).toEqual([DELETE_REMOTE, KEEP]);
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('a failed Sync to a branch warns and keeps the record', async () => {
    const { deps, infoActions, trustDir } = harness({ hostWorktreeOf: () => undefined });
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp(deps);
    expect(deps.notify.warn).toHaveBeenCalledWith(expect.stringContaining('was not synced'));
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });
});

describe('a record written for an undeclared remote (D830)', () => {
  it('resolves the path from the declaration when the remote is back, and rewrites the record', async () => {
    const trustDir = (() => {
      const dir = mkdtempSync(join(tmpdir(), 'karst-stray-return-'));
      writeFileSync(join(dir, REMOTE_TRUST_FILE), JSON.stringify({ devbox: remoteTrustKey('devbox', FAKE_REMOTE) }));
      writeFileSync(join(dir, SSH_STRAYS_FILE), JSON.stringify([{ ...RECORD, path: NAME }]));
      return dir;
    })();
    const ssh = fakeSshProcess({ '# karst-forget-return-count': { stdout: '1\n' } });
    const infoActions = vi.fn(async (_m: string, _a: readonly string[], _t?: number): Promise<string | undefined> => KEEP);
    const deps: StrayReturnDeps = {
      projectRoot: '/p', trustDir, remotes: () => ({ devbox: FAKE_REMOTE }), installId: () => FAKE_INSTALL_ID,
      ssh, host: fakeSbxProcess(), sshRunnerDeps: fakeSshRunnerDeps(ssh, { globalStorageDir: trustDir }),
      choose: vi.fn(async () => KEEP), notify: { info: vi.fn(), warn: vi.fn(), error: vi.fn(async () => {}), infoActions },
      liveWorkspaceNames: () => [], hostWorktreeOf: () => '/wt',
    };
    await returningStraysOp(deps);
    expect(infoActions.mock.calls[0]![0]).toContain(PATH);
    expect(readSshStrays(trustDir)[0]!.path).toBe(PATH);
    expect(ssh.calls.some((c) => (c.args.at(-1) ?? '').includes(`${PATH}/repo`))).toBe(true);
  });
});
