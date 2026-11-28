/**
 * The Settings → Agents ssh bindings (D825): the backend probe with its ssh half
 * and the per-remote confirm. Host-agnostic: the caller injects the modal, the
 * manifest read and the logger (@arch:DBG-01), so `extension.ts` keeps one line.
 */
import type { AgentBackends, BackendWant } from '../../agent/backendChoices.js';
import { probeBackends, type BackendProbes } from '../../agent/backendProbe.js';
import { sshControlDir } from '../../agent/ssh/sshControlDir.js';
import type { RemoteDef } from '../../manifest/types.js';
import { confirmRemoteTrust, type ConfirmRemoteDeps } from './sshTrustOps.js';

export interface SettingsSshDeps extends ConfirmRemoteDeps {
  /** The current manifest's `remotes`; read on each confirm, so a Save is seen. */
  readonly remotes: () => Readonly<Record<string, RemoteDef>> | undefined;
  readonly debug: (message: string) => void;
  /** Test seams; production uses `probeBackends` and `sshControlDir`. */
  readonly probe?: typeof probeBackends;
  readonly controlDir?: () => string;
  readonly confirmTrust?: typeof confirmRemoteTrust;
}

export interface SettingsSshBindings {
  probeBackends(want: BackendWant, remotes: Readonly<Record<string, RemoteDef>>, backends: AgentBackends | undefined): Promise<BackendProbes>;
  confirmRemoteTrust(name: string): Promise<boolean>;
}

export function settingsSshBindings(deps: SettingsSshDeps): SettingsSshBindings {
  const probe = deps.probe ?? probeBackends;
  const controlDir = deps.controlDir ?? (() => sshControlDir());
  const confirmTrust = deps.confirmTrust ?? confirmRemoteTrust;
  return {
    // The ssh half runs trust first: only a declared, confirmed remote gets
    // an ssh connection; the control dir is the one every ssh step uses.
    probeBackends: (want, remotes, backends) =>
      probe(want, deps.debug, {
        remotes,
        trustDir: deps.storageDir,
        controlDir: controlDir(),
        ...(backends ? { backends } : {}),
      }),
    // The SAME trust record and the SAME modal as a launch (D553): a remote is
    // confirmed once, not per surface. An undeclared name confirms nothing.
    confirmRemoteTrust: async (name) => {
      const def = deps.remotes()?.[name];
      if (def === undefined) return false;
      return confirmTrust(deps, { name, def });
    },
  };
}
