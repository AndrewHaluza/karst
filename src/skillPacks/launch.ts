/**
 * Resolve a launch's skill packs into what the launch actually needs: MCP
 * server entries, SKILL.md documents, and the packs it had to skip.
 *
 * `mcpInLaunch` is the ONE "this launch has the karst MCP server" signal the
 * host already computes (`hasMcp`). When it is false — a sandbox, an off-host
 * runner, or a core with no launch-time MCP flag — every pack granted to the
 * role is skipped with the same reason, so no SKILL.md is materialized for a
 * tool the agent cannot call. A skipped pack never fails a launch.
 */

import type { McpServerEntry } from '../agent/mcpConfig.js';
import type { Manifest, SkillPackRole } from '../manifest/types.js';
import { BUNDLED_SKILL_PACKS, resolveSkillPacks, type SkillPack } from './registry.js';

/** Why every pack is skipped on a launch with no karst MCP server. */
export const NO_MCP_REASON = 'no MCP in this launch';

export interface LaunchSkillPacks {
  /** The pack servers, merged after the karst entry by the launch's MCP config. */
  readonly servers: Record<string, McpServerEntry>;
  /** The active packs' rendered SKILL.md text, for the materializer. */
  readonly skillPacks: { id: string; skillMd: string }[];
  /** Granted packs that could not run, with the reason shown to the user. */
  readonly skipped: { id: string; reason: string }[];
}

/**
 * Resolve the packs granted to `role` for one launch. Order follows the
 * manifest's `skillPacks` map, so the servers file is deterministic.
 */
export function launchSkillPacks(input: {
  manifest: Pick<Manifest, 'skillPacks'> | undefined;
  role: SkillPackRole;
  headless: boolean;
  mcpInLaunch: boolean;
  registry?: readonly SkillPack[];
}): LaunchSkillPacks {
  const registry = input.registry ?? BUNDLED_SKILL_PACKS;
  if (!input.mcpInLaunch) {
    const skipped = Object.entries(input.manifest?.skillPacks ?? {})
      .filter(([, config]) => config.roles.includes(input.role))
      .map(([id]) => ({ id, reason: NO_MCP_REASON }));
    return { servers: {}, skillPacks: [], skipped };
  }

  const { active, skipped } = resolveSkillPacks(
    input.manifest,
    input.role,
    { headless: input.headless },
    registry,
  );
  const servers: Record<string, McpServerEntry> = {};
  const skillPacks: { id: string; skillMd: string }[] = [];
  for (const pack of active) {
    servers[pack.id] = pack.server({ headless: input.headless });
    skillPacks.push({ id: pack.id, skillMd: pack.skillMd() });
  }
  return { servers, skillPacks, skipped: [...skipped] };
}

/** The ticket host-event text for one skipped pack (§ skill packs). */
export function skillPackSkipMessage(id: string, reason: string): string {
  return `skill pack ${id} skipped: ${reason}`;
}
