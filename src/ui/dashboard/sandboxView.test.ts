import { describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { buildSandboxView } from './sandboxView.js';
import { buildSandbox } from './stateAgent.js';
import { effectiveTicketBackend } from '../../agent/effectiveBackend.js';

describe('buildSandboxView', () => {
  it('a host project (or none) still gets a host view, protected by the core OS sandbox only when opted in and supported', () => {
    for (const project of [undefined, 'host'] as const) {
      expect(buildSandboxView({ project, ticketOverride: null, core: 'claude' })).toEqual({
        backend: 'host', core: 'claude', workspace: 'worktree', network: 'none (host)', actions: false, carry: false, hostProtection: 'prompted', shell: { available: false, why: 'No sandbox yet' },
      });
    }
    expect(buildSandboxView({ project: 'host', ticketOverride: null, core: 'codex', agentSandbox: true })).toMatchObject({ hostProtection: 'core-native' });
    expect(buildSandboxView({ project: undefined, ticketOverride: null, core: 'claude', agentSandbox: true })).toMatchObject({ hostProtection: 'core-native' });
    expect(buildSandboxView({ project: 'host', ticketOverride: null, core: 'opencode2', agentSandbox: true })).toMatchObject({ hostProtection: 'prompted' });
    expect(buildSandboxView({ project: 'host', ticketOverride: null, core: 'claude', agentSandbox: false })).toMatchObject({ hostProtection: 'prompted' });
  });

  it('host fallbacks from a sandbox project carry hostProtection too, and sandboxed views do not', () => {
    expect(buildSandboxView({ project: 'sbx', ticketOverride: 'host', core: 'claude', agentSandbox: true })).toMatchObject({ backend: 'host', hostProtection: 'core-native' });
    expect(buildSandboxView({ project: 'docker', ticketOverride: null, core: 'claude' })).toMatchObject({ hostProtection: 'prompted' });
    expect(buildSandboxView({ project: 'sbx', ticketOverride: null, core: 'claude', agentSandbox: true })).not.toHaveProperty('hostProtection');
  });

  it('sbx for claude and codex: clone workspace, sbx policy network, actions available', () => {
    for (const core of ['claude', 'codex']) {
      expect(buildSandboxView({ project: 'sbx', ticketOverride: null, core })).toEqual({
        backend: 'sbx', core, workspace: 'clone', network: 'sbx network policy (allowlist)', actions: true, carry: false, shell: { available: false, why: 'No sandbox yet' },
      });
    }
  });

  it('docker for the opencode cores', () => {
    expect(buildSandboxView({ project: 'docker', ticketOverride: null, core: 'opencode2' })).toEqual({
      backend: 'docker', core: 'opencode2', workspace: 'clone', network: 'allowlist proxy on an internal network', actions: true, carry: false, shell: { available: false, why: 'No sandbox yet' },
    });
  });

  it('a core the backend cannot host runs prompted on host, with the reason and no actions', () => {
    expect(buildSandboxView({ project: 'sbx', ticketOverride: null, core: 'antigravity' })).toEqual({
      backend: 'host', core: 'antigravity', workspace: 'worktree', network: 'none (host)', actions: false, carry: false, hostProtection: 'prompted', shell: { available: false, why: 'No sandbox yet' },
      note: 'antigravity: sbx backend unsupported',
    });
    expect(buildSandboxView({ project: 'docker', ticketOverride: null, core: 'claude' })).toMatchObject({ backend: 'host', note: 'claude: docker backend unsupported' });
  });

  it('a ticket opt-out shows host with that reason, but keeps actions for a sandbox it already has', () => {
    expect(buildSandboxView({ project: 'sbx', ticketOverride: 'host', core: 'claude' })).toEqual({
      backend: 'host', core: 'claude', workspace: 'worktree', network: 'none (host)', actions: true, carry: false, hostProtection: 'prompted', shell: { available: false, why: 'No sandbox yet' }, note: 'ticket opted out of the sandbox backend',
    });
  });

  it('offers the carry only for a sandboxed ticket whose host branch was rewritten', () => {
    expect(buildSandboxView({ project: 'docker', ticketOverride: null, core: 'opencode2', rewritten: true })).toMatchObject({ carry: true });
    expect(buildSandboxView({ project: 'docker', ticketOverride: null, core: 'opencode2', rewritten: false })).toMatchObject({ carry: false });
    expect(buildSandboxView({ project: 'sbx', ticketOverride: 'host', core: 'claude', rewritten: true })).toMatchObject({ carry: false });
    expect(buildSandboxView({ project: 'sbx', ticketOverride: null, core: 'antigravity', rewritten: true })).toMatchObject({ carry: false });
  });

  it('builds strip from recorded placement directly, ignoring project', () => {
    // Host placement with core claude, project configured as docker
    expect(buildSandboxView({
      project: 'docker',
      ticketOverride: null,
      core: 'opencode2',
      placement: { backend: 'host', core: 'claude', sandboxName: null, reason: 'agentBackends.claude: host' },
    })).toEqual({
      backend: 'host',
      core: 'claude',
      workspace: 'worktree',
      network: 'none (host)',
      actions: false,
      carry: false,
      hostProtection: 'prompted',
      shell: { available: false, why: 'No sandbox yet' },
    });

    // Host placement with no core: falls back to input.core
    expect(buildSandboxView({
      project: 'docker',
      ticketOverride: null,
      core: 'claude',
      placement: { backend: 'host', core: null, sandboxName: null, reason: 'host' },
    })).toMatchObject({
      backend: 'host',
      core: 'claude',
      workspace: 'worktree',
      actions: false,
    });

    // Docker placement with core opencode2, project configured as host/undefined
    expect(buildSandboxView({
      project: 'host',
      ticketOverride: null,
      core: 'claude',
      placement: { backend: 'docker', core: 'opencode2', sandboxName: 'karst-1', reason: null },
    })).toEqual({
      backend: 'docker',
      core: 'opencode2',
      workspace: 'clone',
      network: 'allowlist proxy on an internal network',
      actions: true,
      carry: false,
      shell: { available: false, why: 'No sandbox yet' },
    });

    // Host placement with ticket override 'host': keeps actions and opt-out note
    expect(buildSandboxView({
      project: 'host',
      ticketOverride: 'host',
      core: 'claude',
      placement: { backend: 'host', core: 'claude', sandboxName: null, reason: 'opted out' },
    })).toMatchObject({
      backend: 'host',
      actions: true,
      note: 'ticket opted out of the sandbox backend',
    });
  });

  it('carries the host shell probe on a sandbox view and on an opted-out host that keeps its sandbox, never on a plain host', () => {
    const shell = { available: true, why: null };
    expect(buildSandboxView({ project: 'sbx', ticketOverride: null, core: 'claude', shell })).toMatchObject({ shell });
    expect(buildSandboxView({ project: 'sbx', ticketOverride: 'host', core: 'claude', shell })).toMatchObject({ shell });
    expect(buildSandboxView({ project: 'host', ticketOverride: null, core: 'claude', shell })).toMatchObject({ shell: { available: false, why: 'No sandbox yet' } });
    expect(buildSandboxView({ project: 'docker', ticketOverride: null, core: 'opencode2', shell: { available: false, why: 'Sandbox is stopped' } }))
      .toMatchObject({ shell: { available: false, why: 'Sandbox is stopped' } });
  });
});

describe('buildSandbox shell probe', () => {
  const ok = { available: true, why: null };
  it('probes only for a ticket that resolves to a sandbox backend', () => {
    const sandboxShell = vi.fn().mockReturnValue(ok);
    const ctx = { agentBackends: { claude: 'sbx' } as never, sandboxShell };
    expect(buildSandbox(ctx, { id: 1 }, 'claude')).toMatchObject({ backend: 'sbx', shell: ok });
    expect(sandboxShell).toHaveBeenCalledWith(1);
  });
  it('never probes for a host project, a ticket opt-out or a host placement', () => {
    const sandboxShell = vi.fn().mockReturnValue(ok);
    const sbxCtx = { agentBackends: { claude: 'sbx' } as never, sandboxShell };
    expect(buildSandbox({ sandboxShell }, { id: 1 }, 'claude')).toMatchObject({ backend: 'host', shell: { available: false } });
    buildSandbox(sbxCtx, { id: 2, agentBackend: 'host' }, 'claude');
    buildSandbox(sbxCtx, { id: 3 }, 'claude', { backend: 'host' } as never);
    expect(sandboxShell).not.toHaveBeenCalled();
  });
});

const DIRECT = { host: 'devbox.local', user: 'dev', mode: 'direct', remoteDir: '/home/dev/karst' } as const;
const DOCKER = { host: '10.0.0.12', user: 'ubuntu', mode: 'docker', remoteDir: '/srv/karst' } as const;

describe('buildSandboxView ssh project (D825)', () => {
  it('a direct remote runs prompted on its clone, with no network profile and every sandbox action', () => {
    expect(buildSandboxView({ project: 'ssh:devbox', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT } })).toEqual({
      backend: 'ssh', core: 'claude', workspace: 'clone', network: 'none enforced', actions: true, carry: false,
      ssh: { remote: 'devbox', mode: 'direct' }, shell: { available: false, why: 'No sandbox yet' },
    });
  });

  it('a docker remote runs sandboxed with the docker proxy profile', () => {
    expect(buildSandboxView({ project: 'ssh:build', ticketOverride: null, core: 'opencode2', remotes: { build: DOCKER } })).toMatchObject({
      backend: 'ssh', workspace: 'clone', network: 'allowlist proxy on an internal network', actions: true,
      ssh: { remote: 'build', mode: 'docker' },
    });
  });

  it('falls back to host with the reason when the remote is missing or the mode refuses the core', () => {
    expect(buildSandboxView({ project: 'ssh:devbox', ticketOverride: null, core: 'claude' })).toMatchObject({
      backend: 'host', actions: false, note: "ssh: remote 'devbox' is not in remotes",
    });
    expect(buildSandboxView({ project: 'ssh:devbox', ticketOverride: null, core: 'agy', remotes: { devbox: DIRECT } })).toMatchObject({
      backend: 'host', actions: false, note: 'agy: ssh backend unsupported',
    });
    expect(buildSandboxView({ project: 'ssh:build', ticketOverride: null, core: 'claude', remotes: { build: DOCKER } })).toMatchObject({
      backend: 'host', actions: false, note: 'claude: ssh docker mode supports only opencode, opencode2',
    });
    expect(buildSandboxView({ project: 'ssh', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT } })).toMatchObject({
      backend: 'host', actions: false, note: 'ssh: no remote name',
    });
  });

  it('a recorded ssh placement keeps its ssh kind, even when the remote is gone', () => {
    expect(buildSandboxView({
      project: 'host',
      ticketOverride: null,
      core: 'claude',
      remotes: { devbox: DOCKER },
      placement: { backend: 'ssh', core: 'claude', sandboxName: 'devbox/karst-abcd1234-1-claude', reason: null },
    })).toMatchObject({ backend: 'ssh', workspace: 'clone', network: 'allowlist proxy on an internal network', actions: true, ssh: { remote: 'devbox', mode: 'docker' } });

    expect(buildSandboxView({
      project: 'host',
      ticketOverride: null,
      core: 'claude',
      placement: { backend: 'ssh', core: 'claude', sandboxName: 'gone/karst-abcd1234-1-claude', reason: null },
    })).toMatchObject({ backend: 'ssh', network: 'unknown', actions: true, note: "ssh: remote 'gone' is not in remotes" });
  });

  it('a ssh:<name> project from agentBackends reaches the card as the remote', () => {
    const view = buildSandbox({ agentBackends: { claude: 'ssh:devbox' }, remotes: { devbox: DIRECT } } as never, { id: 1 }, 'claude');
    expect(view).toMatchObject({ backend: 'ssh', ssh: { remote: 'devbox', mode: 'direct' } });
    expect(view).not.toHaveProperty('note');
  });
});

describe('buildSandboxView per-ticket backend (T1417)', () => {
  const devbox = { host: 'vm', user: 'karst', mode: 'direct' as const, remoteDir: '/srv/karst' };

  it('a ticket-only ssh override with project host and no placement is a sandbox, not the host strip', () => {
    expect(buildSandboxView({ project: 'host', ticketOverride: 'ssh:devbox', remotes: { devbox }, core: 'claude' })).toEqual({
      backend: 'ssh', core: 'claude', workspace: 'clone', network: 'none enforced', actions: true, carry: false,
      ssh: { remote: 'devbox', mode: 'direct' }, shell: { available: false, why: 'No sandbox yet' },
    });
  });

  it('a ticket-only sbx override turns the card on for a project with no sandbox', () => {
    expect(buildSandboxView({ project: undefined, ticketOverride: 'sbx', core: 'claude' })).toMatchObject({ backend: 'sbx', actions: true });
  });

  it('an unusable override shows the fail-closed host run with its refusal, never the project sandbox', () => {
    // removed remote + host project: host
    expect(buildSandboxView({ project: 'host', ticketOverride: 'ssh:gone', remotes: {}, core: 'claude' })).toMatchObject({
      backend: 'host', actions: false, note: "ticket backend ssh:gone not usable for claude: ssh: remote 'gone' is not in remotes",
    });
    // removed remote + sbx project: the launch runs on the host (effectiveTicketBackend), so the card does too
    expect(buildSandboxView({ project: 'sbx', ticketOverride: 'ssh:gone', remotes: {}, core: 'claude', shell: { available: true, why: null } })).toEqual({
      backend: 'host', core: 'claude', workspace: 'worktree', network: 'none (host)', actions: false, carry: false, hostProtection: 'prompted',
      shell: { available: false, why: 'No sandbox yet' }, note: "ticket backend ssh:gone not usable for claude: ssh: remote 'gone' is not in remotes",
    });
    // agy can never ssh
    expect(buildSandboxView({ project: 'host', ticketOverride: 'ssh:devbox', remotes: { devbox }, core: 'antigravity' })).toMatchObject({
      backend: 'host', actions: false, note: 'ticket backend ssh:devbox not usable for antigravity: ssh backend unsupported',
    });
  });

  it('the card and the launch agree on every override (effectiveTicketBackend)', () => {
    const cases = [
      { project: 'sbx' as const, override: 'ssh:gone' as const },
      { project: 'sbx' as const, override: 'docker' as const },
      { project: 'host' as const, override: 'ssh:devbox' as const },
      { project: 'host' as const, override: 'sbx' as const },
      { project: 'sbx' as const, override: 'host' as const },
    ];
    for (const { project, override } of cases) {
      const launch = effectiveTicketBackend('claude', project, override, { devbox }).backend.replace(/^ssh:.*$/, 'ssh');
      expect(buildSandboxView({ project, ticketOverride: override, remotes: { devbox }, core: 'claude' }).backend, `${project}/${override}`).toBe(launch);
    }
  });

  it('a ticket opt-out keeps the actions of a sandbox the ticket still has', () => {
    expect(buildSandboxView({ project: 'sbx', ticketOverride: 'host', core: 'claude', shell: { available: true, why: null } })).toEqual({
      backend: 'host', core: 'claude', workspace: 'worktree', network: 'none (host)', actions: true, carry: false, hostProtection: 'prompted',
      shell: { available: true, why: null }, note: 'ticket opted out of the sandbox backend',
    });
  });
});

describe('buildSandbox for a ticket-only sandbox (T1417)', () => {
  it('shows the runtime strip and probes the sandbox shell', () => {
    const sandboxShell = vi.fn().mockReturnValue({ available: true, why: null });
    const view = buildSandbox(
      { agentBackends: { claude: 'host' }, remotes: { devbox: { host: 'vm', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' } }, sandboxShell },
      { id: 1, agentBackend: 'ssh:devbox' },
      'claude',
    );
    expect(view).toMatchObject({ backend: 'ssh', actions: true, shell: { available: true } });
    expect(sandboxShell).toHaveBeenCalledWith(1);
  });

  it('an unusable override follows the project: no shell probe for a host ticket', () => {
    const sandboxShell = vi.fn();
    const view = buildSandbox({ agentBackends: { claude: 'host' }, remotes: {}, sandboxShell }, { id: 1, agentBackend: 'ssh:gone' }, 'claude');
    expect(view).toMatchObject({ backend: 'host' });
    expect(sandboxShell).not.toHaveBeenCalled();
  });
});

describe('the Forget remote workspace affordance (D830)', () => {
  const placement = { backend: 'ssh' as const, core: 'claude', sandboxName: 'devbox/karst-abcd1234-1-claude', reason: null };
  const DIRECT = { host: 'vm', user: 'karst', mode: 'direct' as const, remoteDir: '/srv/karst' };

  it('shows for a recorded placement whose remote is no longer declared', () => {
    const view = buildSandboxView({ project: 'host', ticketOverride: null, core: 'claude', remotes: {}, placement });
    expect(view).toMatchObject({ backend: 'ssh', forget: { reason: "ssh: remote 'devbox' is not in remotes" } });
  });

  it('shows for a declared but unconfirmed remote, with the reason', () => {
    const view = buildSandboxView({
      project: 'host', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT }, placement,
      remoteTrusted: () => false,
    });
    expect(view).toMatchObject({ forget: { reason: "ssh remote 'devbox' is not confirmed" } });
  });

  it('shows the host-computed two-probe answer and hides it when the host says usable', () => {
    const shown = buildSandboxView({
      project: 'host', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT }, placement,
      forget: { available: true, reason: 'ssh remote devbox did not answer twice' },
    });
    expect(shown).toMatchObject({ forget: { reason: 'ssh remote devbox did not answer twice' } });
    const hidden = buildSandboxView({
      project: 'host', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT }, placement,
      forget: { available: false },
    });
    expect(hidden).not.toHaveProperty('forget');
  });

  it('never shows for a confirmed usable remote, a host placement, or a project ssh:<name> with no placement', () => {
    expect(buildSandboxView({ project: 'host', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT }, placement, remoteTrusted: () => true }))
      .not.toHaveProperty('forget');
    expect(buildSandboxView({
      project: 'host', ticketOverride: null, core: 'claude', remotes: {},
      placement: { backend: 'host', core: 'claude', sandboxName: null, reason: null },
    })).not.toHaveProperty('forget');
    expect(buildSandboxView({ project: 'ssh:devbox', ticketOverride: null, core: 'claude', remotes: { devbox: DIRECT }, remoteTrusted: () => false }))
      .not.toHaveProperty('forget');
  });

  it('a placement that names no remote still offers it, with that reason', () => {
    const view = buildSandboxView({
      project: 'host', ticketOverride: null, core: 'claude', remotes: {},
      placement: { backend: 'ssh', core: 'claude', sandboxName: null, reason: null },
    });
    expect(view).toMatchObject({ forget: { reason: 'ssh: the placement names no remote' } });
  });
});
