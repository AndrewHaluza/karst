import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeSbxProcess } from '../../agent/sbx/fakeSbxProcess.js';
import { fakeSshProcess } from '../../agent/ssh/fakeSshProcess.js';
import { REMOTE_TRUST_FILE, remoteTrustKey } from '../../agent/ssh/remoteTrust.js';
import { sshProjectPrefix } from '../../agent/ssh/sshNames.js';
import { sshArgv } from '../../agent/ssh/sshProcess.js';
import { sshQuote } from '../../agent/ssh/sshQuote.js';
import { HARDENED_FETCH_FLAGS, HOST_GIT_ENV, SANDBOX_BUNDLE_FILE, SSH_BUNDLE_STDOUT_MAX_BYTES } from '../../agent/ssh/sshCloneShared.js';
import type { SessionRunner } from '../../agent/sessionRunner.js';
import { readSshStrays, SSH_STRAYS_FILE, type SshStrayRecord } from '../../agent/ssh/sshStrays.js';
import { FAKE_INSTALL_ID, FAKE_REMOTE, fakeSshRunnerDeps } from './fakeSshRunnerDeps.js';
import { CANCEL } from './sandboxLifecycleOps.js';
import { blockedSshRunner } from './sshPlacementOps.js';
import { sshRunnerFor } from './sshRunnerFor.js';
import {
  DELETE_REMOTE, DELETE_REMOTE_WORKSPACE, forgottenBranch, forgottenRef, KEEP, returningStraysOp, strayName, strayPath, SYNC_TO_BRANCH,
  type StrayReturnDeps,
} from './sshStrayReturnOps.js';

vi.mock('./sshRunnerFor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sshRunnerFor.js')>();
  return { ...actual, sshRunnerFor: vi.fn(actual.sshRunnerFor) };
});

afterEach(() => {
  vi.mocked(sshRunnerFor).mockClear();
});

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

describe('the pure helpers (D830)', () => {
  it('strayName strips every trailing slash and refuses a name that is not a sandbox name', () => {
    expect(strayName({ path: `${PATH}//` })).toBe(NAME);
    expect(strayName({ path: NAME })).toBe(NAME);
    expect(strayName({ path: '/srv/karst/not-a-sandbox' })).toBeUndefined();
  });

  it('strayPath keeps a recorded dir and joins a bare name to the declared remoteDir', () => {
    expect(strayPath({ ...FAKE_REMOTE, remoteDir: '/srv/karst//' }, { path: NAME }, NAME)).toBe(`/srv/karst/${NAME}`);
    expect(strayPath(FAKE_REMOTE, { path: '/elsewhere/x' }, NAME)).toBe('/elsewhere/x');
  });

  it('forgottenRef carries the UTC date only, and forgottenBranch the ticket id', () => {
    expect(forgottenRef(7, Date.parse('2026-03-04T05:06:07.000Z'))).toBe('refs/karst/forgotten/7-2026-03-04');
    expect(forgottenBranch(12)).toBe('karst/forgotten/12');
  });
});

const CTL = '/ctl';
const REPO = `${PATH}/repo`;
const NOT_SYNCED = 'The remote workspace of ticket 7 was not synced: ';

describe('returningStraysOp: the commit count', () => {
  it('runs the exact count script with a bounded call, and names ONE commit in the singular', async () => {
    const trustDir = dirOf([{ ...RECORD, path: `${PATH}//` }]);
    const { deps, ssh, infoActions } = harness({ trustDir, controlDir: CTL }, { '# karst-forget-return-count': { stdout: ' 1\n' } });
    await returningStraysOp(deps);
    const script = `# karst-forget-return-count\ngit -C ${sshQuote(REPO)} rev-list --count HEAD --not ${sshQuote('--glob=refs/karst/base/*')} 2>/dev/null`;
    expect(ssh.calls[0]).toEqual({ args: sshArgv(FAKE_REMOTE, CTL, script), opts: { maxStdoutBytes: 1024, signal: expect.any(AbortSignal) } });
    expect(infoActions.mock.calls[0]![0]).toBe(`The remote workspace of ticket 7 is back on 'devbox': ${PATH}// — 1 commit not on the host.`);
  });

  it('a count of 0 still asks', async () => {
    const { deps, infoActions } = harness({}, { '# karst-forget-return-count': { stdout: '0' } });
    await returningStraysOp(deps);
    expect(infoActions.mock.calls[0]![0]).toBe(`The remote workspace of ticket 7 is back on 'devbox': ${PATH} — 0 commits not on the host.`);
  });

  it.each([
    ['a transport failure with exit 0', { transport: true as const, stdout: '3' }],
    ['a non-zero exit', { code: 1, stdout: '3' }],
    ['a negative count', { stdout: '-1' }],
    ['a fractional count', { stdout: '1.5' }],
    ['a non-number', { stdout: 'abc' }],
  ])('%s keeps the record and asks nothing', async (_label, answer) => {
    const { deps, infoActions, trustDir } = harness({}, { '# karst-forget-return-count': answer });
    await expect(returningStraysOp(deps)).resolves.toBe(0);
    expect(infoActions).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('an ssh call that throws keeps the record', async () => {
    const { deps, ssh, infoActions } = harness();
    const throwing = { ...ssh, run: vi.fn(async () => { throw new Error('spawn failed'); }) };
    await expect(returningStraysOp({ ...deps, ssh: throwing })).resolves.toBe(0);
    expect(infoActions).not.toHaveBeenCalled();
  });
});

describe('returningStraysOp: which records it asks about', () => {
  it('reads no install id when there is no record', async () => {
    const installId = vi.fn(() => FAKE_INSTALL_ID);
    const { deps } = harness({ trustDir: dirOf([]), installId });
    await expect(returningStraysOp(deps)).resolves.toBe(0);
    expect(installId).not.toHaveBeenCalled();
  });

  it('makes no ssh call while the install id is not loaded', async () => {
    // The name an undefined install id would hash to: only the early return keeps it out.
    const name = `${sshProjectPrefix('/p', 'undefined')}-7-claude`;
    const { deps, ssh } = harness({ trustDir: dirOf([{ ...RECORD, path: `${FAKE_REMOTE.remoteDir}/${name}` }]), installId: () => undefined });
    await expect(returningStraysOp(deps)).resolves.toBe(0);
    expect(ssh.calls).toEqual([]);
  });

  it.each([
    ['a name of another install', '/srv/karst/karst-deadbeef-7-claude'],
    ['a path that is not a sandbox name', '/srv/karst/bogus'],
  ])('skips %s with no ssh call', async (_label, path) => {
    const { deps, ssh } = harness({ trustDir: dirOf([{ ...RECORD, path }]) });
    await returningStraysOp(deps);
    expect(ssh.calls).toEqual([]);
  });

  it('does not rewrite a record whose path is already resolved', async () => {
    const { deps, trustDir } = harness();
    const before = readFileSync(join(trustDir, SSH_STRAYS_FILE), 'utf8');
    await returningStraysOp(deps);
    expect(readFileSync(join(trustDir, SSH_STRAYS_FILE), 'utf8')).toBe(before);
  });

  it('Keep never opens the Delete modal', async () => {
    const { deps, choose } = harness();
    await expect(returningStraysOp(deps)).resolves.toBe(0);
    expect(choose).not.toHaveBeenCalled();
  });

  it('falls back to the modal seam when the notify has no infoActions', async () => {
    const { deps, choose } = harness();
    await returningStraysOp({ ...deps, notify: { info: vi.fn(), warn: vi.fn(), error: vi.fn(async () => {}) } });
    expect(choose).toHaveBeenCalledWith(
      `The remote workspace of ticket 7 is back on 'devbox': ${PATH} — 3 commits not on the host.`,
      [SYNC_TO_BRANCH, DELETE_REMOTE, KEEP],
    );
  });
});

describe('returningStraysOp: Sync to a branch', () => {
  it('runs the exact bundle call, the exact fetch and branch, and says where the branch is', async () => {
    const trustDir = dirOf([{ ...RECORD, path: `${PATH}//` }]);
    const { deps, ssh, host, infoActions, notify } = harness({ trustDir, controlDir: CTL });
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH).mockResolvedValueOnce(KEEP);
    await returningStraysOp(deps);
    const script = `# karst-forget-return-bundle\ngit -C ${sshQuote(REPO)} bundle create -q - HEAD`;
    expect(ssh.calls[1]).toEqual({ args: sshArgv(FAKE_REMOTE, CTL, script), opts: { maxStdoutBytes: SSH_BUNDLE_STDOUT_MAX_BYTES, signal: expect.any(AbortSignal) } });
    expect(host.calls).toEqual([
      {
        command: 'git',
        args: ['-C', '/wt', ...HARDENED_FETCH_FLAGS, 'fetch', '--no-tags', expect.stringContaining(SANDBOX_BUNDLE_FILE), 'HEAD:refs/karst/forgotten/7-2026-03-04'],
        opts: HOST_GIT_ENV,
      },
      { command: 'git', args: ['-C', '/wt', 'branch', '-f', 'karst/forgotten/7', 'refs/karst/forgotten/7-2026-03-04'] },
    ]);
    expect(notify.warn).not.toHaveBeenCalled();
    expect(notify.info).toHaveBeenCalledWith('Synced the remote workspace of ticket 7 to karst/forgotten/7.');
    expect(infoActions.mock.calls[1]).toEqual([
      'The remote workspace of ticket 7 is in karst/forgotten/7. You can delete the remote workspace now.', [DELETE_REMOTE, KEEP], 7,
    ]);
  });

  it('warns the exact reason when the ticket has no host worktree', async () => {
    const { deps, infoActions, notify } = harness({ hostWorktreeOf: () => undefined });
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp(deps);
    expect(notify.warn).toHaveBeenCalledWith(`${NOT_SYNCED}the ticket has no host worktree to fetch the branch into`);
  });

  it.each([
    ['a transport failure with exit 0 and no stderr', { transport: true as const }, 'ssh devbox: bundle failed (transport)'],
    ['a transport failure with stderr', { code: 255, transport: true as const, stderr: 'conn refused\n' }, 'ssh devbox: bundle failed (transport): conn refused'],
    ['a non-zero exit', { code: 2, stderr: 'first\nsecond\nlast line  \n' }, 'ssh devbox: bundle failed (exit 2): last line'],
  ])('warns the exact reason for %s and makes no host call', async (_label, answer, reason) => {
    const { deps, host, infoActions, notify, trustDir } = harness({}, { '# karst-forget-return-bundle': answer });
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp(deps);
    expect(notify.warn).toHaveBeenCalledWith(`${NOT_SYNCED}${reason}`);
    expect(host.calls).toEqual([]);
    expect(infoActions).toHaveBeenCalledTimes(1);
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('warns a failed fetch with its stderr, and does not create the branch', async () => {
    const { deps, host, infoActions, notify } = harness();
    const failing = fakeSbxProcess({ 'git -C /wt': { code: 1, stderr: 'fatal: bad bundle\n', stdout: 'out' } });
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp({ ...deps, host: failing });
    expect(notify.warn).toHaveBeenCalledWith(`${NOT_SYNCED}git fetch failed: fatal: bad bundle`);
    expect(failing.calls).toHaveLength(1);
    expect(host.calls).toEqual([]);
  });

  it('warns a failed fetch with its stdout when stderr is empty', async () => {
    const { deps, infoActions, notify } = harness();
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp({ ...deps, host: fakeSbxProcess({ 'git -C /wt': { code: 1, stdout: 'only stdout' } }) });
    expect(notify.warn).toHaveBeenCalledWith(`${NOT_SYNCED}git fetch failed: only stdout`);
  });

  it('warns a failed branch with the last 300 characters of its stderr line', async () => {
    const { deps, infoActions, notify } = harness();
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp({ ...deps, host: fakeSbxProcess({ 'git -C /wt branch': { code: 128, stderr: `a\n${'x'.repeat(400)}`, stdout: 'o' } }) });
    expect(notify.warn).toHaveBeenCalledWith(`${NOT_SYNCED}git branch failed: ${'x'.repeat(300)}`);
    expect(notify.info).not.toHaveBeenCalled();
  });

  it('warns a failed branch with its stdout when stderr is empty', async () => {
    const { deps, infoActions, notify } = harness();
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH);
    await returningStraysOp({ ...deps, host: fakeSbxProcess({ 'git -C /wt branch': { code: 128, stdout: 'branch out' } }) });
    expect(notify.warn).toHaveBeenCalledWith(`${NOT_SYNCED}git branch failed: branch out`);
  });

  it('Delete after a sync runs the guarded delete', async () => {
    const { deps, infoActions, choose, trustDir } = harness();
    infoActions.mockResolvedValueOnce(SYNC_TO_BRANCH).mockResolvedValueOnce(DELETE_REMOTE);
    choose.mockResolvedValueOnce(DELETE_REMOTE_WORKSPACE);
    await expect(returningStraysOp(deps)).resolves.toBe(1);
    expect(readSshStrays(trustDir)).toEqual([]);
  });
});

function runnerWith(dispose: SessionRunner['dispose']): SessionRunner {
  const real = blockedSshRunner('test');
  const { dispose: _drop, ...rest } = real;
  return dispose === undefined ? rest : { ...rest, dispose };
}

describe('returningStraysOp: Delete', () => {
  function deleting(over: Partial<StrayReturnDeps> = {}) {
    const h = harness(over);
    h.infoActions.mockResolvedValueOnce(DELETE_REMOTE);
    h.choose.mockResolvedValueOnce(DELETE_REMOTE_WORKSPACE);
    return h;
  }

  it('builds the runner of the recorded workspace and disposes it, then says so', async () => {
    const { deps, notify, choose } = deleting();
    await expect(returningStraysOp(deps)).resolves.toBe(1);
    expect(choose).toHaveBeenCalledWith(
      `Delete the remote workspace ${PATH} on 'devbox'?\nThis ends its tmux session and deletes the folder. Commits not on the host are lost.`,
      [DELETE_REMOTE_WORKSPACE, CANCEL],
    );
    expect(vi.mocked(sshRunnerFor)).toHaveBeenCalledWith(
      deps.sshRunnerDeps,
      { backend: 'ssh', core: 'claude', sandboxName: `devbox/${NAME}`, reason: null },
      { ticketId: 7, projectRoot: '/p', hostWorktreePath: '/wt' },
    );
    expect(notify.info).toHaveBeenCalledWith(`Deleted the remote workspace ${PATH} on 'devbox'.`);
  });

  it('passes the ticket worktree to dispose, and the project root to the runner when there is none', async () => {
    const dispose = vi.fn(async () => ({ ok: true, steps: [] }));
    vi.mocked(sshRunnerFor).mockImplementationOnce(() => runnerWith(dispose)).mockImplementationOnce(() => runnerWith(dispose));
    await returningStraysOp(deleting().deps);
    expect(dispose).toHaveBeenLastCalledWith({ hostWorktreePath: '/wt', branch: '' });
    await returningStraysOp(deleting({ hostWorktreeOf: () => undefined }).deps);
    expect(dispose).toHaveBeenLastCalledWith({ hostWorktreePath: '', branch: '' });
    expect(vi.mocked(sshRunnerFor).mock.calls.at(-1)![2]).toEqual({ ticketId: 7, projectRoot: '/p', hostWorktreePath: '/p' });
  });

  it.each([
    ['a runner without dispose', undefined, `ssh remote devbox: no dispose for ${PATH}`],
    [
      'a dispose with failed steps',
      async () => ({ ok: false, steps: [{ step: 'a', status: 'removed' as const }, { step: 'b', status: 'failed' as const, stderr: 'boom' }, { step: 'c', status: 'failed' as const }] }),
      'boom; c',
    ],
    ['a dispose that fails with no failed step', async () => ({ ok: false, steps: [{ step: 'a', status: 'removed' as const }] }), 'the guarded delete failed'],
  ])('warns and keeps the record for %s', async (_label, dispose, reason) => {
    vi.mocked(sshRunnerFor).mockImplementationOnce(() => runnerWith(dispose));
    const { deps, notify, trustDir } = deleting();
    await expect(returningStraysOp(deps)).resolves.toBe(0);
    expect(notify.warn).toHaveBeenCalledWith(`The remote workspace ${PATH} was not deleted: ${reason}`);
    expect(notify.info).not.toHaveBeenCalled();
    expect(readSshStrays(trustDir)).toHaveLength(1);
  });

  it('counts nothing when the modal is dismissed or a placement names the workspace', async () => {
    const dismissed = harness();
    dismissed.infoActions.mockResolvedValueOnce(DELETE_REMOTE);
    dismissed.choose.mockResolvedValueOnce(CANCEL);
    await expect(returningStraysOp(dismissed.deps)).resolves.toBe(0);
    const named = deleting({ liveWorkspaceNames: () => [`devbox/${NAME}`] });
    await expect(returningStraysOp(named.deps)).resolves.toBe(0);
    expect(named.notify.warn).toHaveBeenCalledWith(
      `The remote workspace ${PATH} is named by a ticket's ssh placement, so it was not deleted. Remove that placement first.`,
    );
  });
});
