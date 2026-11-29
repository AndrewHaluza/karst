/**
 * The Agents › Skills tab's draft arithmetic (T1430, D844).
 *
 * A role chip toggles one role of one pack in the draft manifest. The rules are
 * pure and live here so the component and its test share one implementation:
 *
 * - the roles of a pack keep `SKILL_PACK_ROLES` order, whatever order the file
 *   or the clicks wrote them in;
 * - removing the last role deletes the pack key;
 * - an empty `skillPacks` deletes the key itself.
 *
 * The last rule is the byte-identical one: an unchanged manifest carries no
 * `skillPacks` key at all, and `mergeSection` treats an absent field as cleared.
 */
import type { Manifest, SkillPackRole } from '../../../../manifest/types.js';
import { SKILL_PACK_ROLES } from '../../../../skillPacks/registry.js';

/** The roles the manifest grants this pack, in the canonical role order. */
export function skillPackRoles(manifest: Manifest, packId: string): readonly SkillPackRole[] {
  const configured = manifest.skillPacks?.[packId]?.roles ?? [];
  return SKILL_PACK_ROLES.filter((role) => configured.includes(role));
}

/** Whether the manifest grants this pack to this role. */
export function hasSkillPackRole(manifest: Manifest, packId: string, role: SkillPackRole): boolean {
  return skillPackRoles(manifest, packId).includes(role);
}

/**
 * `manifest` with this pack's roles set to `roles` (canonical order). No roles
 * deletes the pack key; no packs left deletes `skillPacks` so an unchanged
 * manifest stays byte-identical.
 */
export function setSkillPackRoles(
  manifest: Manifest,
  packId: string,
  roles: readonly SkillPackRole[],
): Manifest {
  const next: Record<string, { roles: SkillPackRole[] }> = {};
  for (const [id, config] of Object.entries(manifest.skillPacks ?? {})) {
    next[id] = { roles: [...config.roles] };
  }
  const ordered = SKILL_PACK_ROLES.filter((role) => roles.includes(role));
  if (ordered.length === 0) delete next[packId];
  else next[packId] = { roles: ordered };

  if (Object.keys(next).length === 0) {
    const withoutPacks = { ...manifest } as unknown as Record<string, unknown>;
    delete withoutPacks.skillPacks;
    return withoutPacks as unknown as Manifest;
  }
  return { ...manifest, skillPacks: next };
}

/** Add or remove one role for one pack; the chip's whole behavior. */
export function toggleSkillPackRole(
  manifest: Manifest,
  packId: string,
  role: SkillPackRole,
): Manifest {
  const current = skillPackRoles(manifest, packId);
  const roles = current.includes(role)
    ? current.filter((candidate) => candidate !== role)
    : [...current, role];
  return setSkillPackRoles(manifest, packId, roles);
}
