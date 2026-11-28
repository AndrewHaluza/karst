import { describe, expect, it, vi } from 'vitest';
import type { RemoteDef } from '../../manifest/types.js';
import { sshControlDir } from '../../agent/ssh/sshControlDir.js';
import { settingsSshBindings, type SettingsSshDeps } from './settingsSshOps.js';

const DEF = { host: 'vm.example', user: 'dev', mode: 'direct' } as unknown as RemoteDef;
const PROBES = { sbx: { ok: true }, docker: { ok: true }, ssh: {} } as never;

function deps(over: Partial<SettingsSshDeps> = {}): SettingsSshDeps {
  return {
    storageDir: '/store',
    confirm: async () => true,
    remotes: () => ({ vm: DEF }),
    debug: () => {},
    probe: vi.fn(async () => PROBES),
    controlDir: () => '/ctl',
    confirmTrust: vi.fn(async () => true),
    ...over,
  };
}

describe('settingsSshBindings', () => {
  it('probes with the trust dir, the control dir and the selected backends', async () => {
    const d = deps();
    const want = { sbx: false, docker: false, ssh: true };
    const out = await settingsSshBindings(d).probeBackends(want, { vm: DEF }, { claude: 'ssh:vm' } as never);
    expect(out).toBe(PROBES);
    expect(d.probe).toHaveBeenCalledWith(want, d.debug, {
      remotes: { vm: DEF },
      trustDir: '/store',
      controlDir: '/ctl',
      backends: { claude: 'ssh:vm' },
    });
  });

  it('leaves out the backends key when no map is set', async () => {
    const d = deps();
    await settingsSshBindings(d).probeBackends({ sbx: true, docker: false, ssh: false }, {}, undefined);
    const targets = vi.mocked(d.probe!).mock.calls[0]![2]!;
    expect('backends' in targets).toBe(false);
  });

  it('uses the shared ssh control dir when no seam is given', async () => {
    const rest = deps({ controlDir: undefined });
    await settingsSshBindings(rest).probeBackends({ sbx: false, docker: false, ssh: true }, {}, undefined);
    const targets = vi.mocked(rest.probe!).mock.calls[0]![2]!;
    expect(targets.controlDir).toBe(sshControlDir());
  });

  it('confirms a declared remote through the shared trust step', async () => {
    const d = deps();
    expect(await settingsSshBindings(d).confirmRemoteTrust('vm')).toBe(true);
    expect(d.confirmTrust).toHaveBeenCalledWith(d, { name: 'vm', def: DEF });
  });

  it('confirms nothing for a remote that the manifest does not declare', async () => {
    const d = deps({ remotes: () => undefined });
    expect(await settingsSshBindings(d).confirmRemoteTrust('vm')).toBe(false);
    expect(d.confirmTrust).not.toHaveBeenCalled();
  });

  it('returns a declined confirm as false', async () => {
    const d = deps({ confirmTrust: vi.fn(async () => false) });
    expect(await settingsSshBindings(d).confirmRemoteTrust('vm')).toBe(false);
  });
});
