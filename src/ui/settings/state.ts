import { buildBuiltInPrompts, type BuiltInPrompts } from './builtInPrompts.js';
import { buildChannelMap, type ChannelMapView } from './channelMap.js';
import type { AgentProvider, ApproachDef, Manifest, OutputDef, SkillPackRole } from '../../manifest/types.js';
import { BUNDLED_SKILL_PACKS } from '../../skillPacks/registry.js';
import { IMPLEMENTED_PROVIDERS } from '../../agent/provider.js';
import { pendingOutputViews, type PendingOutputsView } from '../../approaches/pendingOutputs.js';
import type { BackendStatus, SshBackendStatus } from '../../agent/effectiveBackend.js';
import { sortAgentRowsByProvenance } from './agentGrouping.js';
import {
  bundledModelCatalog,
  type ModelCatalog,
} from '../../agent/modelCatalog.js';
import { compatibilityModelCatalog } from '../../agent/models.js';
import {
  buildProcessAssignmentViews,
  type SettingsProcessAssignmentView,
} from './processAssignmentViews.js';
import {
  buildPresetCapabilityGroups,
  buildPresetInheritanceViews,
  type PresetCapabilityGroupView,
  type PresetInheritance,
} from './presetMatrix.js';

/**
 * A row for the Agents tab: one selectable single-subagent (local file or
 * approach artifact), whether it's enabled (manifest `agents[name].enabled`,
 * default true), and its editable body — the file contents for a local file,
 * the approach artifact's text for an approach agent (read-only here; managed in the approach).
 */
export interface SettingsAgentRow {
  name: string;
  source: 'file' | 'approach';
  approachId?: string;
  enabled: boolean;
  body: string | null;
}

/**
 * One bundled skill pack as the Agents › Skills tab renders it (T1430, D844).
 * The registry's `SkillPack` carries functions (`skillMd`, `server`,
 * `available`), so it cannot cross the webview boundary; this is the serializable
 * projection. `available` is the host's answer from `available()` for THIS
 * machine — a tab on another machine may show the same manifest as available.
 */
export interface SkillPackView {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly roles: readonly SkillPackRole[];
  readonly available: { readonly ok: true } | { readonly ok: false; readonly reason: string };
}

/**
 * Fully serializable settings state pushed to the webview. `manifest` is the
 * editable draft source; `error` is the current validation message (null when
 * the draft is valid) so the webview can disable Save + show the message;
 * `installedIds` is the list of approach package ids present on disk;
 * `tokenConfigured` is whether a ClickUp API token is stored (never the token
 * itself — the secret never crosses the webview boundary); `implementedProviders`
 * gates which `agentProvider` options the provider select renders enabled (the
 * rest show as disabled "coming soon" — see `agent/registry.ts`); `agents` is
 * the full selectable agent pool (unfiltered by enable state, so a disabled
 * agent can still be re-enabled from the Agents tab); `approachCommands` maps
 * each INSTALLED approach id to the command names it exposes (a `karst-<id>`
 * command when it has a workflow, plus any `command`-kind artifact basenames).
 * `models` is the host's current model catalog for all agent providers.
 *
 * `state.ts` stays pure/host-agnostic (no fs) — `agents` and `approachCommands`
 * are computed by the host (extension.ts) and injected here, mirroring how
 * `installedIds` is injected.
 */
export interface SettingsState {
  manifest: Manifest;
  error: string | null;
  installedIds: string[];
  tokenConfigured: boolean;
  implementedProviders: AgentProvider[];
  agents: SettingsAgentRow[];
  approachCommands: Record<string, string[]>;
  models: ModelCatalog;
  modelCompatibility: ModelCatalog;
  /**
   * The models most recently used per provider, newest first, capped at 5 —
   * the shared agent picker's "Last used" group (model/agentPicker.ts `recent`).
   * Read from the append-only `token_usage` ledger by the host, so the group
   * appears identically in Settings, the dashboard switch and the ticket form.
   */
  recentModels: Record<string, string[]>;
  /**
   * Per-row views for the Agents tab's inside-process assignments (handoff
   * §7): role labels, descriptions, the four validation states and their
   * inline messages, the Default hints. Computed host-side from the manifest,
   * the agent pool and the model catalogs — the webview renders these
   * verbatim and derives nothing.
   */
  processAssignments: SettingsProcessAssignmentView[];
  /**
   * The Presets tab's Inherit previews (§5): for every `PRESET_CAPABILITIES`
   * row, the identity that row resolves to when it is `Inherit (default)` —
   * computed by the same resolvers the launch path uses, one rung beneath the
   * preset (presetMatrix.ts). The webview greys these beside an Inherit row and
   * derives nothing.
   */
  presetInheritance: PresetInheritance;
  /**
   * The Presets tab's row groups (§5): Quality / Ticket / Graph roles, each
   * carrying its row ids AND labels. Sent as one structure so the webview
   * cannot render a group whose labels it had to remember itself (UI-R31).
   */
  presetGroups: PresetCapabilityGroupView[];
  /**
   * The real built-in prompt behind each prompt-bearing role (key = process key;
   * null = a fixed-prompt role), rendered read-only on the Agents page.
   */
  builtInPrompts: BuiltInPrompts;
  /** Absolute path of the manifest this window reads. Displayed, never edited. */
  manifestPath: string;
  /**
   * The packaged built-in approach definitions, host-computed at push time.
   * The webview mirrors the Settings-write delta rule against these (UI-R34):
   * Save serializes only the delta vs the packaged definition, never the
   * merged effective object, and the webview cannot import the host's TS.
   */
  packagedApproaches: ApproachDef[];
  /**
   * The project identity tickets are scoped by. `derived: true` means the
   * manifest declares no `id:` and the host fell back to a path-derived slug —
   * which changes if the repo moves, so it is the case worth showing.
   */
  projectSlug: { value: string; derived: boolean };
  /** Extension version from package.json — displayed, never edited. */
  version: string;
  /**
   * Install-time output suggestions awaiting the user's accept/edit/reject, by
   * approach id (only ids with something pending). Read from the installed
   * package, never from karst.yml.
   */
  pendingOutputs: Record<string, PendingOutputsView>;
  /**
   * Settings › Agents › Channels (`@arch:CHANNEL-MAP`): the read-only map of how
   * each session kind talks to karst on each implemented core. Computed here
   * from the real adapters and delivery sources, so the webview derives nothing.
   */
  readonly channels: ChannelMapView;
  /**
   * Settings › Agents › Skills (T1430, D844): one view per bundled skill pack,
   * built from `BUNDLED_SKILL_PACKS` with `available()` asked once per build.
   * Absent in a hand-written fixture (tests/visual/corpora.ts MINIMAL_SETTINGS);
   * the tab reads a missing value as an empty list.
   */
  readonly skillPacks: readonly SkillPackView[];
}

/** Host-probed readiness of the sandbox backends, shown next to the Agents backend selector (arch:AC-32). */
export interface BackendStatuses {
  readonly sbx: BackendStatus;
  readonly docker: BackendStatus;
  /**
   * Readiness of EVERY declared ssh remote, keyed by remote name (D825/D827).
   * Always set by `probeBackends`; optional only because the doctor's probe seam
   * does not need the ssh half.
   */
  readonly ssh?: Readonly<Record<string, SshBackendStatus>>;
}

/** Build the initial settings state from a manifest (valid or last-known). */
export function buildSettingsState(
  manifest: Manifest,
  error: string | null = null,
  installedIds: string[] = [],
  tokenConfigured = false,
  implementedProviders: AgentProvider[] = ['claude', 'codex', 'antigravity', 'opencode'],
  agents: SettingsAgentRow[] = [],
  approachCommands: Record<string, string[]> = {},
  models: ModelCatalog = bundledModelCatalog(),
  manifestPath = '',
  projectSlug: { value: string; derived: boolean } = { value: '', derived: true },
  version = '',
  packagedApproaches: ApproachDef[] = [],
  recentModels: Record<string, string[]> = {},
  pendingOutputs: Readonly<Record<string, readonly OutputDef[]>> = {},
): SettingsState {
  return {
    manifest,
    error,
    installedIds,
    tokenConfigured,
    implementedProviders,
    agents: sortAgentRowsByProvenance(agents),
    approachCommands,
    models,
    modelCompatibility: compatibilityModelCatalog(models),
    recentModels,
    processAssignments: buildProcessAssignmentViews(
      manifest,
      agents.map((a) => a.name),
      models,
    ),
    presetInheritance: buildPresetInheritanceViews(manifest, models),
    presetGroups: buildPresetCapabilityGroups(),
    builtInPrompts: buildBuiltInPrompts(manifest),
    manifestPath,
    projectSlug,
    version,
    packagedApproaches,
    pendingOutputs: pendingOutputViews(pendingOutputs),
    channels: buildChannelMap(IMPLEMENTED_PROVIDERS),
    skillPacks: BUNDLED_SKILL_PACKS.map((pack) => ({
      id: pack.id,
      label: pack.label,
      description: pack.description,
      roles: [...pack.roles],
      available: pack.available(),
    })),
  };
}
