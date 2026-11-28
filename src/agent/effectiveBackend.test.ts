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

/** A declared `remotes.<name>` target; only `mode` matters to the usability rule. */
const remote = (mode: 'direct' | 'docker'): RemoteDef => ({ host: 'vm.example', user: 'dev', mode, remoteDir: '/srv/karst' });
const REMOTES: Readonly<Record<string, RemoteDef>> = { devbox: remote('direct'), dockervm: remote('docker') };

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

describe('formatEffectiveBackends', () => {
  it('joins with middle dot and marks unsandboxed host', () => {
    const rows = deriveEffectiveBackends({ backends: { claude: 'sbx' }, cores: ['claude', 'agy'], sbx: DOWN, docker: OK });
    expect(formatEffectiveBackends(rows)).toBe('claude: host (down) · agy: host');
  });
  it('plain host row has no suffix when setting is host', () => {
    const rows = deriveEffectiveBackends({ backends: undefined, cores: ['claude'], sbx: OK, docker: OK });
    expect(formatEffectiveBackends(rows)).toBe('claude: host');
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
