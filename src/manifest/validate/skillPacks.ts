/**
 * Validate the top-level `skillPacks:` block (§ skill packs).
 *
 * A pack is karst-owned and bundled, so the only legal ids are the registry's
 * (`BUNDLED_SKILL_PACKS`); an unknown id, an unknown role or a role named twice
 * is a configuration error, and each message NAMES the known values so a typo
 * is fixable from the error alone. Absent → no packs, and every launch keeps
 * today's behavior byte-for-byte.
 *
 * The known-id set is injectable so a test can register a fake pack without
 * shipping one; `validateManifest` passes the bundled registry.
 */

import { ManifestError } from '../error.js';
import type { Manifest, SkillPackConfig, SkillPackRole } from '../types.js';
import { isObject } from './primitives.js';
import {
  SKILL_PACK_ROLES,
  bundledSkillPackIds,
  isSkillPackId,
} from '../../skillPacks/registry.js';

/** A typo must not turn one method into an unbounded config block. */
export const MAX_SKILL_PACKS = 50;

function knownIdsText(knownIds: readonly string[]): string {
  return knownIds.length > 0 ? knownIds.join(', ') : '(none bundled)';
}

function validateRoles(raw: unknown, where: string): SkillPackRole[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ManifestError(
      `${where}.roles must be a non-empty array of: ${SKILL_PACK_ROLES.join(', ')}`,
    );
  }
  const roles: SkillPackRole[] = [];
  for (let i = 0; i < raw.length; i++) {
    const role = raw[i];
    if (typeof role !== 'string' || !(SKILL_PACK_ROLES as readonly string[]).includes(role)) {
      throw new ManifestError(
        `${where}.roles[${i}] must be one of: ${SKILL_PACK_ROLES.join(', ')} (got ${JSON.stringify(role)})`,
      );
    }
    if (roles.includes(role as SkillPackRole)) {
      throw new ManifestError(`${where}.roles names "${role}" twice — a pack role is set once`);
    }
    roles.push(role as SkillPackRole);
  }
  return roles;
}

/**
 * The validated block, or `undefined` when the file declares none. `knownIds`
 * defaults to the bundled registry; a test registers a fake pack by passing it.
 */
export function validateSkillPacks(
  raw: unknown,
  knownIds: readonly string[] = bundledSkillPackIds(),
): Manifest['skillPacks'] {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) {
    throw new ManifestError('skillPacks must be a mapping of pack id to { roles }');
  }
  const ids = Object.keys(raw);
  if (ids.length > MAX_SKILL_PACKS) {
    throw new ManifestError(`skillPacks accepts at most ${MAX_SKILL_PACKS} packs`);
  }
  const packs: Record<string, SkillPackConfig> = {};
  for (const id of ids) {
    if (!isSkillPackId(id)) {
      throw new ManifestError(
        `skillPacks.${id}: pack id must match ^karst-[a-z0-9-]+$ and must not be "karst"`,
      );
    }
    if (!knownIds.includes(id)) {
      throw new ManifestError(
        `skillPacks.${id}: unknown skill pack id "${id}" — known packs: ${knownIdsText(knownIds)}`,
      );
    }
    const value = raw[id];
    if (!isObject(value)) {
      throw new ManifestError(`skillPacks.${id} must be a mapping of { roles }`);
    }
    for (const key of Object.keys(value)) {
      if (key !== 'roles') throw new ManifestError(`skillPacks.${id} has unknown key "${key}"`);
    }
    packs[id] = { roles: validateRoles(value.roles, `skillPacks.${id}`) };
  }
  return packs;
}
