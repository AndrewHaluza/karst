/**
 * The bundled skill-pack registry (§ skill packs). A pack is a karst-OWNED
 * bundle of a SKILL.md and ONE MCP server entry, given to an agent role:
 * `implementation` (the interactive ticket session) or `uatTester` (the
 * headless UAT tester). Users cannot register servers here — that would reopen
 * `@arch:APP-06`; the ids are the packs karst ships.
 *
 * vscode-free and host-agnostic: it imports TYPES only (the manifest's
 * `skillPacks` block and the shared MCP entry shape), so the CLI, the launch
 * host and the adapters can all read it. A pack id IS its MCP server name.
 */

import type { McpServerEntry } from '../agent/mcpConfig.js';
import type { Manifest, SkillPackRole } from '../manifest/types.js';
import { BROWSER_PACK } from './packs/browser.js';

/** The roles a pack may be granted to. The manifest validator names this list. */
export const SKILL_PACK_ROLES: readonly SkillPackRole[] = ['implementation', 'uatTester'];

/**
 * A pack id is also its MCP server name: `karst-<slug>`. The grammar excludes
 * the karst server itself (`KARST_MCP_NAME` = `karst`), so a pack can never
 * replace the entry every launch registers (`@arch:AC-52`).
 */
export const SKILL_PACK_ID_PATTERN = /^karst-[a-z0-9-]+$/;

/** Where a pack is being resolved: the headless lanes have strict MCP isolation. */
export interface SkillPackContext {
  readonly headless: boolean;
}

/**
 * One bundle. `skillMd()` renders the SKILL.md body (plain markdown: the
 * materializer stamps it as a generated artifact); `server()` renders the
 * single MCP server entry, which may differ between an interactive launch and
 * a headless run; `available()` reports whether this machine can run it.
 */
export interface SkillPack {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly roles: readonly SkillPackRole[];
  skillMd(): string;
  /** One line appended to a headless role's prompt (the interactive session reads the SKILL.md). */
  readonly promptNote: string;
  server(ctx: SkillPackContext): McpServerEntry;
  available(): { ok: true } | { ok: false; reason: string };
}

/**
 * The packs karst ships. `karst-browser` is the first with a real pack
 * (`packs/browser.ts`); every one is OFF until a manifest grants it a role, so
 * a manifest with no `skillPacks` block behaves exactly as before.
 */
export const BUNDLED_SKILL_PACKS: readonly SkillPack[] = [BROWSER_PACK];

/** The ids a manifest may name. The validator's known-id set. */
export function bundledSkillPackIds(): readonly string[] {
  return BUNDLED_SKILL_PACKS.map((pack) => pack.id);
}

/** A pack the manifest granted to this role, or one skipped with a visible reason. */
export interface ResolvedSkillPacks {
  readonly active: readonly SkillPack[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
}

/** True for a legal pack id (also an MCP server name). */
export function isSkillPackId(id: string): boolean {
  return SKILL_PACK_ID_PATTERN.test(id);
}

/**
 * The packs this manifest grants to `role`, split into active and skipped.
 *
 * A pack configured for a DIFFERENT role is not skipped — it was never asked
 * for, so no host event is written for it. A pack that IS granted is skipped
 * only when it cannot run here (unknown id, or `available()` says no; the
 * reason is carried verbatim to the host event).
 */
export function resolveSkillPacks(
  manifest: Pick<Manifest, 'skillPacks'> | undefined,
  role: SkillPackRole,
  _ctx: SkillPackContext,
  registry: readonly SkillPack[] = BUNDLED_SKILL_PACKS,
): ResolvedSkillPacks {
  const active: SkillPack[] = [];
  const skipped: { id: string; reason: string }[] = [];
  for (const [id, config] of Object.entries(manifest?.skillPacks ?? {})) {
    if (!config.roles.includes(role)) continue;
    const pack = registry.find((candidate) => candidate.id === id);
    if (!pack) {
      skipped.push({ id, reason: `unknown skill pack '${id}'` });
      continue;
    }
    const availability = pack.available();
    if (!availability.ok) {
      skipped.push({ id, reason: availability.reason });
      continue;
    }
    active.push(pack);
  }
  return { active, skipped };
}
