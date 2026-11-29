/**
 * Resolve the interactive ticket launch's karst-owned skill packs and record
 * every skip as ONE ticket host event (§ skill packs).
 *
 * Extracted from `extension.ts` so the launch handler stays a binding: the
 * decision itself is `launchSkillPacks` (`skillPacks/launch.ts`), and this
 * module only adds the ticket-event seam. A skipped pack NEVER fails a launch —
 * a store refusal is reported through `warn` and the launch continues.
 *
 * Reads the store; imports no `vscode`.
 */

import type { Manifest, SkillPackRole } from '../../manifest/types.js';
import {
  launchSkillPacks,
  skillPackSkipMessage,
  type LaunchSkillPacks,
} from '../../skillPacks/launch.js';
import type { SkillPack } from '../../skillPacks/registry.js';
import type { Store } from '../../store/db.js';
import { postMessage } from '../../store/ticketMessages.js';

export interface LaunchSkillPacksInput {
  readonly store: Store;
  readonly ticketId: number;
  readonly projectId: number | null;
  readonly manifest: Pick<Manifest, 'skillPacks'> | undefined;
  /** The ticket launch's ONE "MCP exists here" signal (`hasMcp`). */
  readonly mcpInLaunch: boolean;
  readonly role?: SkillPackRole;
  /** Test seam; absent → the bundled registry. */
  readonly registry?: readonly SkillPack[];
  /** A store failure while recording a skip is reported here, never thrown. */
  readonly warn?: (message: string) => void;
}

/** The launch's active packs, plus one host event per skipped pack. */
export function launchSkillPacksForTicket(input: LaunchSkillPacksInput): LaunchSkillPacks {
  const packs = launchSkillPacks({
    manifest: input.manifest,
    role: input.role ?? 'implementation',
    headless: false,
    mcpInLaunch: input.mcpInLaunch,
    ...(input.registry !== undefined ? { registry: input.registry } : {}),
  });
  for (const pack of packs.skipped) {
    try {
      postMessage(input.store, {
        projectId: input.projectId,
        fromTicketId: null,
        toTicketId: input.ticketId,
        kind: 'event',
        body: skillPackSkipMessage(pack.id, pack.reason),
      });
    } catch (error) {
      input.warn?.(
        `[skillPacks] ticket ${input.ticketId}: skip event for ${pack.id} not recorded: ${String(error)}`,
      );
    }
  }
  return packs;
}
