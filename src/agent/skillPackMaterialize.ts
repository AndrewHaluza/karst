/**
 * Write karst-owned skill-pack SKILL.md files into an adapter's skills folder.
 *
 * ONE implementation for every adapter that has MCP (`@arch:AC-08`): claude,
 * codex and opencode each name their folder, and this writes `<id>/SKILL.md`
 * as a generated artifact — rewritten every launch (`@arch:AC-18`), never
 * overwriting a repository's own checked-in skill. agy has no per-run MCP, so
 * it writes nothing.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { withSkillStamp, writeGeneratedArtifact } from './generatedArtifact.js';
import { isSkillPackId } from '../skillPacks/registry.js';

/** One active pack's rendered skill text. */
export interface SkillPackDocument {
  readonly id: string;
  readonly skillMd: string;
}

/**
 * Write every pack's `SKILL.md` under `skillsDir` and return the pack dirs this
 * call CREATED (cleanup owns only what karst made). The id is validated here as
 * a path-safety guard: a pack id is the MCP server name grammar, so it cannot
 * leave the folder even if a caller bypasses manifest validation.
 */
export function writeSkillPackSkills(
  skillsDir: string,
  packs: readonly SkillPackDocument[] | undefined,
): string[] {
  const owned: string[] = [];
  for (const pack of packs ?? []) {
    if (!isSkillPackId(pack.id)) {
      throw new Error(`skill pack id "${pack.id}" does not match ^karst-[a-z0-9-]+$`);
    }
    const dir = join(skillsDir, pack.id);
    const isNew = !existsSync(dir);
    const wrote = writeGeneratedArtifact(join(dir, 'SKILL.md'), withSkillStamp(pack.skillMd));
    if (wrote && isNew) owned.push(dir);
  }
  return owned;
}
