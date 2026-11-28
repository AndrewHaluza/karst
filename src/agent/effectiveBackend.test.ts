import { describe, expect, it } from 'vitest';
import type { RemoteDef } from '../manifest/types.js';
import {
  deriveEffectiveBackends,
  formatEffectiveBackends,
  ticketBackendProblem,
  ticketBackendSetting,
  ticketBackendUsable,
  ticketBackendUnusableReason,
  type BackendStatus,
} from './effectiveBackend.js';

const OK: BackendStatus = { ok: true };
const DOWN: BackendStatus = { ok: false, reason: 'down' };
const cores = ['claude', 'codex', 'opencode', 'opencode2', 'agy'];
const by = (rows: ReturnType<typeof deriveEffectiveBackends>, core: string) => rows.find((r) => r.core === core);

const DIRECT: RemoteDef = { host: 'devbox.example.com', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' };
const DOCKER_REMOTE: RemoteDef = { ...DIRECT, mode: 'docker' };
const REMOTES: Readonly<Record<string, RemoteDef>> = { devbox: DIRECT, box: DOCKER_REMOTE, dockervm: DOCKER_REMOTE };
const SSH_OK: Readonly<Record<string, BackendStatus>> = { devbox: OK, box: OK };

describe('deriveEffectiveBackends', () => {
  it('host setting: every core on host', () => {
    const rows = deriveEffectiveBackends({ backends: undefined, cores, sbx: OK, docker: OK });
    expect(rows.every((r) => r.backend === 'host')).toBe(true);
    expect(by(rows, 'claude')?.reason).toBe('agentBackends: host');
  });
  it('undefined setting behaves as host', () => {
    expect(by(deriveEffectiveBackends({ backends: undefined, cores, sbx: OK, docker: OK }), 'claude')?.backend).toBe('host');
  });
  it('sbx: claude/codex on sbx, others host unsupported', () => {
    const rows = deriveEffectiveBackends({ backends: { claude: 'sbx', codex: 'sbx' }, cores, sbx: OK, docker: OK });
    expect(by(rows, 'claude')?.backend).toBe('sbx');
    expect(by(rows, 'codex')?.backend).toBe('sbx');
    expect(by(rows, 'opencode')).toMatchObject({ backend: 'host', reason: 'agentBackends: host' });
  });
  it('sbx unavailable: fail closed to host with reason', () => {
    expect(by(deriveEffectiveBackends({ backends: { claude: 'sbx', codex: 'sbx' }, cores, sbx: DOWN, docker: OK }), 'claude')).toMatchObject({ backend: 'host', reason: 'down' });
  });
  it('docker: opencode cores on docker, claude host unsupported', () => {
    const rows = deriveEffectiveBackends({ backends: { opencode: 'docker', opencode2: 'docker' }, cores, sbx: OK, docker: OK });
    expect(by(rows, 'opencode')?.backend).toBe('docker');
    expect(by(rows, 'opencode2')?.backend).toBe('docker');
    expect(by(rows, 'claude')).toMatchObject({ backend: 'host', reason: 'agentBackends: host' });
  });
  it('docker unavailable: host with reason', () => {
    expect(by(deriveEffectiveBackends({ backends: { opencode: 'docker', opencode2: 'docker' }, cores, sbx: OK, docker: DOWN }), 'opencode')).toMatchObject({ backend: 'host', reason: 'down' });
  });
  it('agy never sandboxed', () => {
    expect(by(deriveEffectiveBackends({ backends: { claude: 'sbx', codex: 'sbx' }, cores, sbx: OK, docker: OK }), 'agy')?.backend).toBe('host');
  });
  it('mixed: claude on sbx and opencode on docker, each against its own status', () => {
    const rows = deriveEffectiveBackends({ backends: { claude: 'sbx', opencode: 'docker' }, cores, sbx: OK, docker: DOWN });
    expect(by(rows, 'claude')?.backend).toBe('sbx');
    expect(by(rows, 'opencode')).toMatchObject({ backend: 'host', reason: 'down' });
    expect(by(rows, 'codex')?.backend).toBe('host');
  });
  it('a pair the core cannot use resolves to host with a reason', () => {
    const rows = deriveEffectiveBackends({ backends: { claude: 'docker' } as never, cores, sbx: OK, docker: OK });
    expect(by(rows, 'claude')).toMatchObject({ backend: 'host', reason: 'docker backend unsupported' });
  });
});

describe('deriveEffectiveBackends · ssh', () => {
  const ssh = (backends: Record<string, string>, extra: Partial<Parameters<typeof deriveEffectiveBackends>[0]> = {}) =>
    deriveEffectiveBackends({ backends: backends as never, cores, sbx: OK, docker: OK, remotes: REMOTES, ssh: SSH_OK, ...extra });

  it('a trusted direct remote is prompted and names the remote', () => {
    const row = by(ssh({ claude: 'ssh:devbox' }), 'claude');
    expect(row).toMatchObject({ backend: 'ssh:devbox', ssh: { remote: 'devbox', mode: 'direct' } });
    expect(row?.reason).toBeUndefined();
  });

  it('a trusted docker remote is sandboxed for opencode and opencode2', () => {
    const rows = ssh({ opencode: 'ssh:box', opencode2: 'ssh:box' });
    expect(by(rows, 'opencode')).toMatchObject({ backend: 'ssh:box', ssh: { remote: 'box', mode: 'docker' } });
    expect(by(rows, 'opencode2')).toMatchObject({ backend: 'ssh:box', ssh: { remote: 'box', mode: 'docker' } });
  });

  it('a docker remote refuses claude and codex (the image has no such core)', () => {
    const rows = ssh({ claude: 'ssh:box', codex: 'ssh:box' });
    expect(by(rows, 'claude')).toMatchObject({ backend: 'host', reason: 'claude: ssh docker mode supports only opencode, opencode2' });
    expect(by(rows, 'codex')).toMatchObject({ backend: 'host', reason: 'codex: ssh docker mode supports only opencode, opencode2' });
  });

  it('agy has no ssh support, direct or docker', () => {
    expect(by(ssh({ agy: 'ssh:devbox' }), 'agy')).toMatchObject({ backend: 'host', reason: 'agy: ssh backend unsupported' });
    expect(by(ssh({ agy: 'ssh:box' }), 'agy')).toMatchObject({ backend: 'host', reason: 'agy: ssh docker mode supports only opencode, opencode2' });
  });

  it('an unknown remote name resolves to host with the reason', () => {
    expect(by(ssh({ claude: 'ssh:gone' }), 'claude')).toMatchObject({ backend: 'host', reason: "ssh: remote 'gone' is not in remotes" });
  });

  it('an unconfirmed remote resolves to host with the probe reason', () => {
    const rows = ssh({ claude: 'ssh:devbox' }, { ssh: { devbox: { ok: false, reason: 'ssh remote devbox not confirmed' } } });
    expect(by(rows, 'claude')).toMatchObject({ backend: 'host', reason: 'ssh remote devbox not confirmed' });
  });

  it('a remote the probe did not check still fails closed', () => {
    expect(by(ssh({ claude: 'ssh:devbox' }, { ssh: {} }), 'claude')).toMatchObject({ backend: 'host', reason: 'ssh remote devbox not checked' });
  });

  it('a non-default account blocks ssh (the remote has only its own login)', () => {
    const rows = ssh({ claude: 'ssh:devbox' }, { account: 'work' });
    expect(by(rows, 'claude')).toMatchObject({
      backend: 'host',
      reason: "claude account 'work' has its own login, so the ssh remote cannot use it",
    });
  });

  it('the default account does not block ssh', () => {
    expect(by(ssh({ claude: 'ssh:devbox' }, { account: 'default' }), 'claude')?.backend).toBe('ssh:devbox');
  });

  it('a multi-repo ticket never gets a remote', () => {
    expect(by(ssh({ claude: 'ssh:devbox' }, { worktreeCount: 2 }), 'claude')).toMatchObject({
      backend: 'host',
      reason: 'multi-repo ticket: no sandbox in v1',
    });
  });

  it('a single-repo ticket is unaffected by the repo count', () => {
    expect(by(ssh({ claude: 'ssh:devbox' }, { worktreeCount: 1 }), 'claude')?.backend).toBe('ssh:devbox');
  });
});

describe('formatEffectiveBackends', () => {
  it('joins with middle dot and marks unsandboxed host', () => {
    const rows = deriveEffectiveBackends({ backends: { claude: 'sbx' }, cores: ['claude', 'agy'], sbx: DOWN, docker: OK });
    expect(formatEffectiveBackends(rows)).toBe('claude: host (down) · agy: host');
  });
  it('plain host row has no suffix when setting is host', () => {
    const rows = deriveEffectiveBackends({ backends: undefined, cores: ['claude'], sbx: OK, docker: OK });
    expect(formatEffectiveBackends(rows)).toBe('claude: host');
  });
  it('a direct remote reads prompted and a docker remote reads sandboxed', () => {
    const rows = deriveEffectiveBackends({
      backends: { claude: 'ssh:devbox', opencode: 'ssh:box' },
      cores: ['claude', 'opencode'],
      sbx: OK,
      docker: OK,
      remotes: REMOTES,
      ssh: SSH_OK,
    });
    expect(formatEffectiveBackends(rows)).toBe('claude: prompted · opencode: sandboxed');
  });
  it('a failed ssh row keeps the host reason', () => {
    const rows = deriveEffectiveBackends({
      backends: { claude: 'ssh:devbox' },
      cores: ['claude'],
      sbx: OK,
      docker: OK,
      remotes: REMOTES,
      ssh: { devbox: DOWN },
    });
    expect(formatEffectiveBackends(rows)).toBe('claude: host (down)');
  });
});

describe('ticketBackendSetting', () => {
  it.each([
    ['sbx', null, 'sbx'],
    ['docker', undefined, 'docker'],
    ['sbx', 'host', 'host'],
    ['docker', 'host', 'host'],
    [undefined, 'host', 'host'],
    [undefined, null, undefined],
    ['host', null, 'host'],
    // T1417: the override may select ANY backend, including one the project does not.
    ['host', 'sbx', 'sbx'],
    ['sbx', 'ssh:devbox', 'ssh:devbox'],
    ['host', 'docker', 'docker'],
    [undefined, 'ssh:devbox', 'ssh:devbox'],
    [undefined, 'sbx', 'sbx'],
  ] as const)('project %s + ticket %s -> %s', (project, ticket, want) => {
    expect(ticketBackendSetting(project, ticket)).toBe(want);
  });
});

describe('ticketBackendUsable', () => {
  it('host is always usable, whatever the core or the remotes', () => {
    for (const core of [...cores, 'antigravity']) expect(ticketBackendUsable(core, 'host', undefined)).toEqual({ ok: true });
  });

  it('accepts the sandbox backend the core owns and refuses the other one', () => {
    expect(ticketBackendUsable('claude', 'sbx', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('codex', 'sbx', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('opencode', 'sbx', REMOTES)).toEqual({ ok: false, reason: 'sbx backend unsupported' });
    expect(ticketBackendUsable('opencode', 'docker', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('opencode2', 'docker', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('claude', 'docker', REMOTES)).toEqual({ ok: false, reason: 'docker backend unsupported' });
    expect(ticketBackendUsable('antigravity', 'docker', REMOTES)).toEqual({ ok: true });
  });

  it('accepts an ssh remote the core may use (mode: direct)', () => {
    expect(ticketBackendUsable('claude', 'ssh:devbox', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('codex', 'ssh:devbox', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('opencode', 'ssh:devbox', REMOTES)).toEqual({ ok: true });
  });

  it('refuses ssh for a core that cannot leave the host (agy, arch:AC-26)', () => {
    expect(ticketBackendUsable('agy', 'ssh:devbox', REMOTES)).toEqual({ ok: false, reason: 'ssh backend unsupported' });
    expect(ticketBackendUsable('antigravity', 'ssh:devbox', REMOTES)).toEqual({ ok: false, reason: 'ssh backend unsupported' });
    // The core capability is decided before the remote lookup: an unknown remote
    // must not turn an agy override into a "declared remote" question.
    expect(ticketBackendUsable('agy', 'ssh:gone', REMOTES)).toEqual({ ok: false, reason: 'ssh backend unsupported' });
  });

  it('refuses a remote the manifest does not declare, and never reads it as host', () => {
    expect(ticketBackendUsable('claude', 'ssh:gone', REMOTES)).toEqual({ ok: false, reason: "ssh: remote 'gone' is not in remotes" });
    expect(ticketBackendUsable('claude', 'ssh:devbox', undefined)).toEqual({ ok: false, reason: "ssh: remote 'devbox' is not in remotes" });
  });

  it('refuses a bare `ssh:` when an unvalidated caller reaches it directly', () => {
    // The store and the form parse first; this guard is for a direct caller, so
    // an empty remote name can never be read as "host".
    expect(ticketBackendUsable('claude', 'ssh:' as const, REMOTES)).toEqual({ ok: false, reason: 'ssh: no remote named' });
  });

  it('mode: docker hosts only the cores the remote image ships (arch:AC-68)', () => {
    expect(ticketBackendUsable('opencode', 'ssh:dockervm', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('opencode2', 'ssh:dockervm', REMOTES)).toEqual({ ok: true });
    expect(ticketBackendUsable('claude', 'ssh:dockervm', REMOTES)).toEqual({
      ok: false,
      reason: 'claude: ssh docker mode supports only opencode, opencode2',
    });
    expect(ticketBackendUsable('codex', 'ssh:dockervm', REMOTES)).toEqual({
      ok: false,
      reason: 'codex: ssh docker mode supports only opencode, opencode2',
    });
  });
});

describe('ticketBackendUnusableReason / ticketBackendProblem', () => {
  it('builds the one full refusal text the launch and the form show', () => {
    expect(ticketBackendUnusableReason('claude', 'ssh:gone', "ssh: remote 'gone' is not in remotes")).toBe(
      "ticket backend ssh:gone not usable for claude: ssh: remote 'gone' is not in remotes",
    );
  });

  it('is null for a usable backend, the full text otherwise', () => {
    expect(ticketBackendProblem('claude', 'ssh:devbox', REMOTES)).toBeNull();
    expect(ticketBackendProblem('claude', 'host', undefined)).toBeNull();
    expect(ticketBackendProblem('agy', 'ssh:devbox', REMOTES)).toBe('ticket backend ssh:devbox not usable for agy: ssh backend unsupported');
    expect(ticketBackendProblem('claude', 'docker', REMOTES)).toBe('ticket backend docker not usable for claude: docker backend unsupported');
  });
});
