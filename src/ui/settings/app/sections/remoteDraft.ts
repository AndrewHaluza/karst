/**
 * Draft edits for `manifest.remotes` (T1387, D825).
 *
 * The Settings tab is one draft, so every remote edit is a pure manifest
 * transform: Add, Change and Remove all land through the Agents tab's Save
 * (D553). Two rules keep that Save valid:
 *
 * - an edit REPLACES the whole `RemoteDef`, built from the row it came from, so
 *   a field the panel does not render is never dropped;
 * - a rename or a remove also repoints (or clears) every `agentBackends`
 *   `ssh:<old>` choice, because `validateManifest` refuses a choice that names
 *   a remote the map no longer declares.
 */
import type { AgentBackends, CoreBackend } from '../../../../agent/backendChoices.js';
import type { Manifest, RemoteDef } from '../../../../manifest/types.js';
import { remoteFieldError } from '../../../../manifest/remoteFields.js';

/** A fresh row: every value passes the D553 validator, so Save is not blocked on Add. */
export const NEW_REMOTE: RemoteDef = {
  host: '127.0.0.1',
  user: 'dev',
  mode: 'direct',
  remoteDir: '/srv/karst',
};

/** A blank `RemoteDef`, ready for the table's field editors. */
export function newRemote(): RemoteDef {
  return { ...NEW_REMOTE };
}

/** `user@host:port`, the row's target as the operator reads it. */
export function remoteTarget(def: RemoteDef): string {
  return `${def.user}@${def.host}:${String(def.port ?? 22)}`;
}

/** Every declared remote name, in manifest order. */
export function remoteNames(manifest: Manifest): readonly string[] {
  return Object.keys(manifest.remotes ?? {});
}

/** A free name for Add: `devbox`, then `devbox-2`, … (the D553 name grammar). */
export function nextRemoteName(manifest: Manifest): string {
  const taken = manifest.remotes ?? {};
  for (let n = 1; ; n += 1) {
    const name = n === 1 ? 'devbox' : `devbox-${String(n)}`;
    if (taken[name] === undefined) return name;
  }
}

function withBackends(manifest: Manifest, backends: AgentBackends | undefined): Manifest {
  const next: Manifest = { ...manifest };
  delete next.agentBackends;
  return backends === undefined || Object.keys(backends).length === 0
    ? next
    : { ...next, agentBackends: backends };
}

/** A copy of the remote without one optional field; the other fields stay. */
export function withoutField(def: RemoteDef, field: 'port' | 'keyPath' | 'allowHostServices'): RemoteDef {
  return Object.fromEntries(Object.entries(def).filter(([key]) => key !== field)) as RemoteDef;
}

/** Replace one remote; an absent map gains the entry. */
export function writeRemote(manifest: Manifest, name: string, def: RemoteDef): Manifest {
  return { ...manifest, remotes: { ...(manifest.remotes ?? {}), [name]: def } };
}

/** Remove one remote AND every core choice that names it. */
export function removeRemote(manifest: Manifest, name: string): Manifest {
  const remotes: Record<string, RemoteDef> = { ...(manifest.remotes ?? {}) };
  delete remotes[name];
  const next: Manifest = { ...manifest };
  delete next.remotes;
  if (Object.keys(remotes).length > 0) next.remotes = remotes;
  const backends = manifest.agentBackends;
  if (backends === undefined) return next;
  const kept = Object.entries(backends).filter(([, value]) => value !== `ssh:${name}`);
  return withBackends(next, Object.fromEntries(kept) as AgentBackends);
}

/**
 * Move one remote to a new name and repoint its core choices. `null` when the
 * name is invalid or already taken, so the caller keeps the old row.
 */
export function renameRemote(manifest: Manifest, from: string, to: string): Manifest | null {
  if (from === to) return manifest;
  if (remoteFieldError('name', to) !== undefined) return null;
  const remotes = manifest.remotes ?? {};
  if (remotes[to] !== undefined) return null;
  const moved: Record<string, RemoteDef> = {};
  for (const [name, def] of Object.entries(remotes)) moved[name === from ? to : name] = def;
  const next: Manifest = { ...manifest, remotes: moved };
  const backends = manifest.agentBackends;
  if (backends === undefined) return next;
  const repointed = Object.entries(backends).map(([core, value]): [string, CoreBackend] =>
    value === `ssh:${from}` ? [core, `ssh:${to}`] : [core, value],
  );
  return withBackends(next, Object.fromEntries(repointed) as AgentBackends);
}

/**
 * The port as the draft stores it: `undefined` for a blank field, `NaN` for
 * anything that is not decimal digits (the validator rejects it, so `1e3` and
 * `0x10` never become 1000 and 16 behind the operator's back).
 */
export function portFromText(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
}
