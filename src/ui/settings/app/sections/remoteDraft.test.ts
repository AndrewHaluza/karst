/**
 * The pure `remotes` draft rules (D825): a rename or a remove must keep the
 * manifest valid, so it also repoints or clears the core choices that named the
 * remote (D553).
 */
import { describe, expect, it } from 'vitest';
import type { Manifest, RemoteDef } from '../../../../manifest/types.js';
import {
  newRemote,
  nextRemoteName,
  portFromText,
  remoteNames,
  remoteTarget,
  removeRemote,
  renameRemote,
  withoutField,
  writeRemote,
} from './remoteDraft.js';

const DEVBOX: RemoteDef = {
  host: 'devbox.internal',
  user: 'dev',
  port: 2222,
  keyPath: '~/.ssh/id_ed25519',
  mode: 'direct',
  remoteDir: '/home/dev/karst',
};

const BASE: Manifest = {
  host: '127.0.0.1',
  portRange: [4000, 4999],
  baselineBranch: 'main',
  agents: {},
  approaches: [],
  repositories: {},
  worktreePathDisplay: 'relative',
};

const WITH: Manifest = { ...BASE, remotes: { devbox: DEVBOX }, agentBackends: { claude: 'ssh:devbox', codex: 'sbx' } };

describe('remoteDraft', () => {
  it('reads the target as user@host:port and names the declared remotes', () => {
    expect(remoteTarget(DEVBOX)).toBe('dev@devbox.internal:2222');
    expect(remoteTarget({ ...DEVBOX, port: undefined })).toBe('dev@devbox.internal:22');
    expect(remoteNames(WITH)).toEqual(['devbox']);
  });

  it('picks a free name for Add', () => {
    expect(nextRemoteName(BASE)).toBe('devbox');
    expect(nextRemoteName(WITH)).toBe('devbox-2');
    expect(nextRemoteName({ ...BASE, remotes: { devbox: DEVBOX, 'devbox-2': DEVBOX } })).toBe('devbox-3');
    expect(newRemote().host).toBe('127.0.0.1');
  });

  it('writes one whole definition and leaves the others alone', () => {
    const next = writeRemote(WITH, 'gpu', { ...DEVBOX, mode: 'docker', remoteDir: '/srv/karst' });
    expect(next.remotes!.devbox).toEqual(DEVBOX);
    expect(next.remotes!.gpu!.mode).toBe('docker');
  });

  it('removes the remote and every core choice that named it', () => {
    const next = removeRemote(WITH, 'devbox');
    expect(next.remotes).toBeUndefined();
    expect(next.agentBackends).toEqual({ codex: 'sbx' });
  });

  it('renames, keeps the definition and repoints the core choice', () => {
    const next = renameRemote(WITH, 'devbox', 'edge');
    expect(next!.remotes).toEqual({ edge: DEVBOX });
    expect(next!.agentBackends).toEqual({ claude: 'ssh:edge', codex: 'sbx' });
  });

  it('refuses an invalid or taken name', () => {
    expect(renameRemote(WITH, 'devbox', 'Bad Name')).toBeNull();
    expect(renameRemote(WITH, 'devbox', 'a'.repeat(32))).toBeNull();
    expect(renameRemote({ ...WITH, remotes: { devbox: DEVBOX, gpu: DEVBOX } }, 'devbox', 'gpu')).toBeNull();
    expect(renameRemote(WITH, 'devbox', 'devbox')).toBe(WITH);
  });

  it('parses decimal ports only; blank clears and junk is rejected', () => {
    expect(portFromText('')).toBeUndefined();
    expect(portFromText(' 22 ')).toBe(22);
    expect(Number.isNaN(portFromText('1e3') as number)).toBe(true);
    expect(Number.isNaN(portFromText('0x10') as number)).toBe(true);
  });
});

describe('withoutField', () => {
  it('drops only the named field and keeps every other field', () => {
    const def = { ...DEVBOX, port: 2222, keyPath: '~/.ssh/k', allowHostServices: true } as RemoteDef;
    const out = withoutField(def, 'port');
    expect('port' in out).toBe(false);
    expect(out).toEqual({ host: DEVBOX.host, user: DEVBOX.user, mode: DEVBOX.mode, remoteDir: DEVBOX.remoteDir, keyPath: '~/.ssh/k', allowHostServices: true });
    expect(def.port).toBe(2222);
  });
});
