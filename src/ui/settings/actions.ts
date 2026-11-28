import { presetSlotCatalogWarnings, validatePresetSlotEfforts } from '../../agent/presetSlotEfforts.js';
import { wantedBackends, type AgentBackends, type BackendWant } from '../../agent/backendChoices.js';
import type { ApproachDef, Manifest, OutputDef, RemoteDef } from '../../manifest/types.js';
import { withAcceptedOutputs } from '../../approaches/pendingOutputs.js';
import { validateManifest, ManifestError } from '../../manifest/schema.js';
import { installCommandFor } from '../../approaches/fetch.js';
import {
  approachDelta,
  builtInEnableEntry,
  isBuiltInApproachId,
  withBuiltInApproaches,
} from '../../approaches/withBuiltInApproaches.js';
import type { QuotaPatch, SettingsActions, SettingsHostMessage } from './messages.js';
import { buildSettingsState, type BackendStatuses, type SettingsState } from './state.js';
import { buildProcessAssignmentViews } from './processAssignmentViews.js';
import type { LoadedManifest } from './panel.js';
import type { TicketingProvider } from '../../integrations/ticketing.js';
import type { TicketingConfig } from '../../manifest/types.js';
import type { ModelCatalog } from '../../agent/modelCatalog.js';
import { assertProfileEffort, EffortError } from '../../agent/effort.js';
import type { AccountsWebviewMessage } from './accountsMessages.js';
import type { AccountsHost } from './accountsHost.js';
import { mergeSection, type SettingsSection } from './sections.js';
import { validateQuota } from '../../manifest/validate/quota.js';

/**
 * The refusal every agent-initiated manifest write shares when karst.yml did not
 * load: `loadState` falls back to the last good in-memory copy (or an empty
 * manifest), so writing it would overwrite the user's hand-edited file.
 */
const LOAD_ERROR_REFUSAL = 'karst.yml has errors on disk — fix them or reload before saving';

/** Per-panel context: how to post to this webview + which file it edits. */
export interface SettingsActionsCtx {
  post(message: SettingsHostMessage): void;
  manifestPath: string;
  /** The project identity this window resolved (§ state.ts `projectSlug`). */
  projectSlug: { value: string; derived: boolean };
  /** Extension version from package.json. */
  version: string;
}

/** Injected host dependencies (real ones bound in extension.ts). */
export interface SettingsActionsDeps {
  writeManifest(path: string, manifest: Manifest): void;
  /** Re-read the manifest from disk into the host's live copy. */
  reloadManifest(): void;
  /** Refresh sidebar + open dashboard/ticket form after a save. */
  onChange(): void;
  /**
   * T1258: a Settings Save wrote `next` over the file's `prev`, after the host
   * reloaded its live manifest. The host asks Keep or Switch for live graph runs
   * when the agent presets or approach profiles changed.
   */
  onAgentSettingsSaved?(prev: Manifest, next: Manifest): void;
  /** Shows a non-blocking Save finding, such as a preset slot model the catalog does not list. */
  warn?(message: string): void;
  /**
   * Re-read the manifest FILE for a state push — the same source `open` uses,
   * so `request-state` (the webview's recovery for the dropped initial push)
   * and the post-save push carry the file's typed values AND any validation
   * error, not a possibly-empty in-memory copy.
   */
  loadState(): LoadedManifest;
  /** Install a resolved approach package (real installer bound in extension.ts). */
  installApproach(def: ApproachDef): Promise<unknown>;
  /**
   * Confirm (host-side, modal) that `command` may run before an npm-source
   * install shells it out. Resolves true to proceed, false if the user declined.
   *
   * The command string comes from the workspace's `karst.yml` and runs through a
   * shell, so a cloned or shared repo would otherwise execute arbitrary shell on
   * install with nothing prompting the user. This is the gate; the caller shows
   * the command verbatim so the user can see what they are agreeing to.
   */
  confirmInstallCommand(command: string): Promise<boolean>;
  /** Remove an installed approach package by id. */
  uninstallApproach(id: string): boolean;
  /**
   * Clear `approach` from every ticket in THIS project bound to `id`, returning
   * how many were cleared. The ticket half of an uninstall — a reference to a
   * package that no longer exists is the approach's leftover state, not the
   * ticket's own (869eckp0x).
   */
  clearApproachFromTickets(id: string): number;
  /** Ids of approach packages currently present on disk. */
  listInstalledIds(): string[];
  /** Pending (unconfirmed) install-time output suggestions, by installed approach id. */
  readPendingOutputs(): Record<string, OutputDef[]>;
  /** Drop an installed package's pending output suggestions (decision made). */
  clearPendingOutputs(id: string): void;
  /**
   * Prompt (host-side) for and store the ClickUp token; resolves true if a token
   * was set, false if the user cancelled. The raw token never crosses back here.
   */
  setToken(): Promise<boolean>;
  /** Clear the stored ClickUp token. */
  clearToken(): Promise<void>;
  /**
   * Probe sbx/docker/ssh readiness for the Agents backend selector
   * (arch:AC-32): the manifest's declared `remotes` and its `agentBackends` map
   * select what the ssh half checks (D825).
   */
  probeBackends?(want: BackendWant, remotes: Readonly<Record<string, RemoteDef>>, backends: AgentBackends | undefined): Promise<BackendStatuses>;
  /**
   * Ask (host-side, modal) and store the trust record for one declared remote
   * (D553). Resolves true only on an explicit allow; the caller then re-probes.
   * Absent when the host has no trust store (tests, a headless panel).
   */
  confirmRemoteTrust?(name: string): Promise<boolean>;
  /** Whether a ClickUp token is currently stored (drives the state flag). */
  hasToken(): Promise<boolean>;
  /** Write an agent file's full body under agentsDir (create or overwrite). */
  saveAgentFile(name: string, body: string): void;
  /** Create a new agent file from a starter template. */
  createAgent(name: string): void;
  /** Remove an agent file under agentsDir. */
  deleteAgent(name: string): void;
  /** Full selectable agent pool as rows for the Agents tab (state.ts stays fs-free). */
  listAgentRows(): SettingsState['agents'];
  /** Command names each installed approach exposes, for the Commands tab. */
  listApproachCommands(): Record<string, string[]>;
  /** Read a command's markdown body: a native `commands/<name>.md` file, or the
   *  generated `/karst:<id>` orchestrator rendered from the package's workflow. */
  readApproachCommandBody(approachId: string, command: string): string;
  /**
   * Build a ticketing provider for an ad-hoc config (the settings DRAFT), so the
   * status list can be fetched before the config is saved. Injected to keep this
   * module free of `fetch` and of `vscode`.
   */
  makeProvider(config: TicketingConfig): TicketingProvider;
  /** Current launch-model catalog for state refreshes after the panel opens. */
  modelCatalog(): ModelCatalog;
  /**
   * Open a native folder picker (host-side) for a repository's repoPath.
   * Resolves the chosen absolute path, or undefined if the user cancelled.
   */
  browseForFolder(): Promise<string | undefined>;
  /** Open this window's karst.yml in an editor (runs `karst.openManifest`). */
  openManifest(): void | Promise<void>;
  /** Open the Token & usage panel on its Quota tab (US-30-QC). */
  openQuota(): void | Promise<void>;
  /**
   * Reveal the effective prompt file for a graph prompt identity (project
   * override wins over the packaged bytes).
   */
  revealGraphPrompt(identity: string): Promise<void>;
  /**
   * Accounts tab (D505) host: absent when the accounts seam is not wired. Built per
   * panel from `post`, so replies reach the panel that asked.
   */
  accountsHost?(post: (message: SettingsHostMessage) => void): AccountsHost;
}

export type SettingsActionsFactory = (ctx: SettingsActionsCtx) => SettingsActions;

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Immutable overlay of one approach's `enabled` flag (every other entry as-is). */
function withApproachEnabled(manifest: Manifest, id: string, enabled: boolean): Manifest {
  return {
    ...manifest,
    approaches: (manifest.approaches ?? []).map((a) => (a.id === id ? { ...a, enabled } : a)),
  };
}

/**
 * Flip a built-in approach's `enabled` flag as a DELTA, never as the merged
 * effective object. For a built-in id the manifest entry is the small
 * tombstone `{id, label, enabled}` — the packaged label is injected because a
 * labelless tombstone fails manifest load — and any prior project entry's
 * label carries over. Non-built-in ids keep the plain map-and-flip.
 */
function withApproachEnabledDelta(manifest: Manifest, id: string, enabled: boolean): Manifest {
  if (!isBuiltInApproachId(id)) return withApproachEnabled(manifest, id, enabled);
  const prior = (manifest.approaches ?? []).find((a) => a.id === id);
  const entry = builtInEnableEntry(id, enabled, prior?.label);
  return {
    ...manifest,
    approaches: [...(manifest.approaches ?? []).filter((a) => a.id !== id), entry],
  };
}

/**
 * A10: every graph profile's effort must be advertised by its model in the LIVE
 * catalog before a save reaches disk — an explicitly configured effort the
 * selected model does not advertise is a configuration failure, never silently
 * discarded (`assertProfileEffort`, wired here at Save per its own contract).
 * The packaged defaults (Opus high, Sonnet low) validate against the bundled
 * metadata; only project-authored values can trip this.
 */
function validateGraphEfforts(manifest: Manifest, catalog: ModelCatalog): void {
  for (const approach of manifest.approaches ?? []) {
    for (const profile of Object.values(approach.graph?.profiles ?? {})) {
      assertProfileEffort(profile.provider, profile.model, profile.effort, catalog);
    }
  }
  validatePresetSlotEfforts(manifest, catalog);
}

/**
 * A10: the manifest default effort must be advertised by the default model in
 * the LIVE catalog before a save reaches disk — same rule as the graph
 * profiles. An absent effort, or an absent default model, is fine.
 */
function validateDefaultEffort(manifest: Manifest, catalog: ModelCatalog): void {
  if (manifest.defaultEffort === undefined || manifest.defaultEffort === '') return;
  assertProfileEffort(
    manifest.agentProvider ?? 'claude',
    manifest.defaultModel,
    manifest.defaultEffort,
    catalog,
  );
}

export function buildSettingsActions(deps: SettingsActionsDeps): SettingsActionsFactory {
  return (ctx: SettingsActionsCtx): SettingsActions => {
    let accountsHost: AccountsHost | undefined;
    /**
     * THE Settings write seam: every manifest write routes through here, and
     * the approaches list is reduced to the DELTA against the packaged built-in
     * definition before it reaches the file. `loadState` returns the OVERLAID
     * manifest (the roster must render the built-in), so without this reduction
     * ANY write — an agent toggle, an install reconcile, a section save — would
     * resurrect the whole packaged built-in into the manifest (A7).
     *
     * On Agents-page save (section==='agents'): renames defaultAgentPreset →
     * activeAgentPreset so the file carries the canonical spelling. On any
     * tab-scoped save: drops the deprecated processes.<key>.preset field.
     */
    function writeManifestDelta(next: Manifest, section?: SettingsSection): void {
      let toWrite = {
        ...next,
        approaches:
          next.approaches !== undefined ? approachDelta(next.approaches) : next.approaches,
      };

      if (section === 'agents') {
        // Rename defaultAgentPreset → activeAgentPreset on Agents-page save.
        // The active selector on this tab writes the canonical key, so a legacy
        // alias still in the draft is dropped rather than left to collide with
        // it — the loader refuses a file carrying BOTH spellings.
        if (next.defaultAgentPreset !== undefined) {
          toWrite = {
            ...toWrite,
            activeAgentPreset: next.activeAgentPreset ?? next.defaultAgentPreset,
            defaultAgentPreset: undefined,
          };
        }
      }

      if (section !== undefined) {
        // Drop deprecated processes.<key>.preset on any tab-scoped save
        if (toWrite.processes !== undefined) {
          toWrite = {
            ...toWrite,
            processes: Object.entries(toWrite.processes).reduce(
              (acc, [key, config]) => ({
                ...acc,
                [key]: config !== undefined ? { ...config, preset: undefined } : config,
              }),
              {} as typeof toWrite.processes,
            ),
          };
        }
      }

      deps.writeManifest(ctx.manifestPath, toWrite);
    }

    /**
     * Re-read the manifest file and push state carrying fresh installedIds +
     * token-configured flag. Async because the token flag is read from
     * SecretStorage via `deps.hasToken`.
     */
    async function pushStateWithInstalled(): Promise<void> {
      // Read the manifest AFTER the await: overlapping out-of-band writes (the
      // three quota controls save independently) each push state, and a
      // snapshot taken before the await lets the slower, OLDER push land last
      // and visually revert the newer write.
      const tokenConfigured = await deps.hasToken();
      const loaded = deps.loadState();
      ctx.post({
        type: 'state',
        state: buildSettingsState(
          loaded.manifest,
          loaded.error,
          deps.listInstalledIds(),
          tokenConfigured,
          undefined,
          deps.listAgentRows(),
          deps.listApproachCommands(),
          deps.modelCatalog(),
          ctx.manifestPath,
          ctx.projectSlug,
          ctx.version,
          undefined,
          undefined,
          deps.readPendingOutputs(),
        ),
      });
    }

    /** Report only the keychain flag, leaving the webview's draft untouched. */
    async function pushTokenState(): Promise<void> {
      ctx.post({ type: 'token-state', configured: await deps.hasToken() });
    }

    /**
     * Bring one approach's manifest `enabled` flag in line with what install /
     * uninstall just did to disk, and report whether anything was written.
     *
     * For a SOURCED approach `enabled` is slaved to installedness — that rule
     * already exists as a guard (`setApproachEnabled` refuses to enable a
     * package that is not installed), but only on the enable path, so install
     * and uninstall used to drift the manifest away from disk in both
     * directions. An uninstall left `enabled: true` with nothing on disk — the
     * exact state that guard forbids — and the approach kept being launchable,
     * which is what made the "produced no method prompt or loadable artifacts"
     * warning outlive the uninstall AND survive a reinstall that never
     * re-offered it (869eckp0x).
     *
     * Two no-ops keep repeat cycles convergent: an approach whose flag already
     * matches is not rewritten, and a manifest that FAILED to load is never
     * rewritten at all — `loadState` falls back to an in-memory copy on a parse
     * error, and overlaying a flag onto that would write the fallback over the
     * user's file.
     */
    /**
     * Point one approach's `enabled` flag at the ground truth — whether its
     * package is on disk RIGHT NOW — after an install or uninstall attempt.
     *
     * Reading disk rather than assuming the operation's outcome is what makes a
     * FAILED install self-correcting: a source that can never produce a package
     * (an npm `collect: []`) leaves the entry enabled forever otherwise, so the
     * approach stays offerable, keeps getting picked, and every launch from it
     * warns — through any number of uninstall→install cycles, since the install
     * fails identically each time. A failure that leaves the previously
     * installed package intact (a transient fetch error) reads as installed
     * here and correctly changes nothing.
     */
    function reconcileApproachEnabled(id: string): void {
      syncApproachEnabled(id, deps.listInstalledIds().includes(id));
    }

    function syncApproachEnabled(id: string, enabled: boolean): boolean {
      const loaded = deps.loadState();
      if (loaded.error) return false;
      // Resolve through the built-in seam: an id absent from the raw manifest
      // may still be a packaged built-in (absence = packaged defaults), which
      // is exactly the case that used to return early and silently no-op.
      const def = (withBuiltInApproaches(loaded.manifest).approaches ?? []).find(
        (a) => a.id === id,
      );
      if (def === undefined) return false;
      // `enabled` is optional and defaults to on, so compare against that.
      if ((def.enabled ?? true) === enabled) return false;
      writeManifestDelta(withApproachEnabledDelta(loaded.manifest, id, enabled));
      deps.reloadManifest();
      deps.onChange();
      return true;
    }

    return {
      validate(manifest: Manifest): void {
        // The live validation must mirror `save`'s guard exactly: reduce
        // approaches to the DELTA against the packaged built-in (the webview
        // posts the overlaid effective list) and run the A10 effort checks. A
        // validate that only called validateManifest would enable the Save
        // button over a draft the write itself refuses (a graph profile effort
        // the selected model does not advertise), so the two verdicts never
        // diverge.
        const delta = {
          ...manifest,
          approaches:
            manifest.approaches !== undefined ? approachDelta(manifest.approaches) : manifest.approaches,
        };
        try {
          validateManifest(delta);
          validateGraphEfforts(delta, deps.modelCatalog());
          validateDefaultEffort(delta, deps.modelCatalog());
          ctx.post({ type: 'validation', ok: true, error: null });
        } catch (e) {
          if (!(e instanceof ManifestError) && !(e instanceof EffortError)) throw e;
          ctx.post({ type: 'validation', ok: false, error: errorMessage(e) });
        }
      },

      /**
       * Compute the inside-process-assignment row views (handoff §7) from the
       * DRAFT the webview just edited. The four validation states are host-side
       * facts — the webview renders them verbatim and derives nothing. The
       * profile pool is the live agent pool, exactly what the Agents card
       * renders, so a profile deleted from the card reads as unknown here.
       */
      validateProcessAssignments(manifest: Manifest): void {
        ctx.post({
          type: 'process-assignment-views',
          rows: buildProcessAssignmentViews(
            manifest,
            deps.listAgentRows().map((a) => a.name),
            deps.modelCatalog(),
          ),
        });
      },

      /**
       * A named `section` writes ONLY that tab's fields, overlaid on the manifest
       * as it is on disk RIGHT NOW — not on the webview's baseline. Two things
       * follow, and both are the point: an in-progress edit on another tab is not
       * committed by a Save the user aimed at this one, and an out-of-band write
       * (setAgentEnabled, setApproachEnabled, an approach drawer save) that landed
       * after the draft was loaded is not reverted by a stale copy of it.
       *
       * The merged result — never the raw draft — is what validation guards, so
       * validity is judged on exactly what would reach the file.
       */
      async save(manifest: Manifest, section?: SettingsSection): Promise<void> {
        // On a parse failure `loadState` returns the last good in-memory copy,
        // not the file. Merging onto it and writing would silently discard the
        // user's hand edits, so refuse (same as `syncApproachEnabled`). Any load
        // error counts — a schema-invalid file also falls back to the stale copy,
        // so a Save would overwrite the on-disk file just the same (T638 ruling).
        const loaded = deps.loadState();
        if (loaded.error) {
          ctx.post({ type: 'error', message: LOAD_ERROR_REFUSAL });
          return;
        }
        const next = section
          ? mergeSection(loaded.manifest, manifest, section)
          : manifest;
        // Settings Save serializes only the DELTA against the packaged built-in
        // definition — never the merged effective object. The webview draft is
        // seeded from the overlaid manifest, so without this reduction a Save
        // resurrects the whole packaged built-in into the manifest (the
        // stale-baseline/clobber class). The reduction happens here, BEFORE
        // validation, so validity is judged on exactly what would reach the
        // file; `writeManifestDelta` re-applies it at the write seam for the
        // other write paths (an idempotent belt-and-braces).
        const delta = {
          ...next,
          approaches:
            next.approaches !== undefined ? approachDelta(next.approaches) : next.approaches,
        };
        try {
          validateManifest(delta); // guard before touching disk
          validateGraphEfforts(delta, deps.modelCatalog()); // A10: effort vs live catalog
          validateDefaultEffort(delta, deps.modelCatalog()); // A10: default effort vs live catalog
        } catch (e) {
          if (!(e instanceof ManifestError) && !(e instanceof EffortError)) throw e;
          ctx.post({ type: 'error', message: errorMessage(e) });
          return;
        }
        try {
          writeManifestDelta(next, section);
          deps.reloadManifest(); // refresh host's live copy BEFORE state push
          deps.onAgentSettingsSaved?.(loaded.manifest, next);
          deps.onChange();
          await pushStateWithInstalled();
          ctx.post({ type: 'saved', ...(section ? { section } : {}) });
          for (const warning of presetSlotCatalogWarnings(delta, deps.modelCatalog(), loaded.manifest)) deps.warn?.(warning);
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async installApproach(id: string): Promise<void> {
        const loaded = deps.loadState();
        const def = loaded.manifest.approaches?.find((a) => a.id === id);
        // Every failure below posts `error` AND rethrows: the throw is what makes
        // `reportAction` send an `ok:false` receipt, so the row can settle failed.
        if (!def) {
          const message = `Unknown approach "${id}".`;
          ctx.post({ type: 'error', message });
          throw new Error(message);
        }
        // An npm source shells out `source.command`; everything else only reads
        // files. Gate the shell-out on an explicit confirm — a decline is a
        // choice, not a failure, so it returns quietly rather than posting an
        // error.
        const command = installCommandFor(def);
        if (command !== null && !(await deps.confirmInstallCommand(command))) return;

        let failure: unknown;
        try {
          await deps.installApproach(def);
        } catch (e) {
          failure = e;
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
        // Runs on BOTH outcomes: a success makes the entry legally enable-able
        // again (the mirror of uninstall's disable), and a failure that left
        // nothing on disk retires an entry that would otherwise keep being
        // offered and keep warning at launch.
        try {
          reconcileApproachEnabled(id);
          await pushStateWithInstalled();
        } catch (e) {
          failure ??= e;
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
        if (failure !== undefined) throw failure;
      },

      /**
       * Uninstall owns three things and removes all three, in this order: the
       * package directory, every ticket reference to it, and the manifest's
       * `enabled` flag. Removing only the first is what left the stale launch
       * warning behind (869eckp0x) — the manifest kept offering an approach with
       * no package, and tickets kept pointing at one.
       *
       * Deleting the manifest ENTRY is a separate, deliberate act (the drawer's
       * Delete, which requires an uninstall first), so it is not done here.
       */
      async uninstallApproach(id: string): Promise<void> {
        try {
          deps.uninstallApproach(id);
          deps.clearApproachFromTickets(id);
          reconcileApproachEnabled(id);
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
          throw e;
        }
      },

      /**
       * The ONLY path from a scan suggestion to karst.yml: the user's accepted
       * (possibly edited) entries are merged into the approach's `outputs:`.
       * Rejected entries are simply not listed. The pending list is cleared only
       * after the manifest write succeeded, so a failed write leaves the
       * suggestions to be decided again.
       */
      async resolvePendingOutputs(id: string, accepted: OutputDef[]): Promise<void> {
        try {
          const loaded = deps.loadState();
          if (loaded.error) throw new Error(loaded.error);
          if (accepted.length > 0) {
            writeManifestDelta(withAcceptedOutputs(loaded.manifest, id, accepted));
            deps.reloadManifest();
            deps.onChange();
          }
          deps.clearPendingOutputs(id);
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      /**
       * The token lives in the keychain, not the manifest, so its change is
       * reported with `token-state` alone. A full state push would carry the
       * manifest FROM DISK and reset the webview's draft — and "Set token" is
       * pressed mid-setup, before the provider has ever been saved.
       */
      async setToken(): Promise<void> {
        try {
          await deps.setToken();
          await pushTokenState();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async checkBackends(want: BackendWant): Promise<void> {
        if (!deps.probeBackends) return;
        try {
          // The ssh half reads the SAVED manifest: the probe never opens ssh for
          // a remote the file does not declare, and it runs only on this message.
          const loaded = deps.loadState();
          const status = await deps.probeBackends(want, loaded.manifest.remotes ?? {}, loaded.manifest.agentBackends);
          ctx.post({ type: 'backend-status', status });
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      /**
       * An unconfirmed remote runs ZERO ssh (D553), so the status row offers a
       * confirm instead of a probe. A decline changes nothing; an accept writes
       * the record and then runs the SAME probe as Re-check, against the SAVED
       * manifest, so the row shows the real preflight.
       */
      async confirmRemote(name: string): Promise<void> {
        if (!deps.confirmRemoteTrust) return;
        try {
          if (!(await deps.confirmRemoteTrust(name))) return;
          if (!deps.probeBackends) return;
          const loaded = deps.loadState();
          const status = await deps.probeBackends(
            wantedBackends(loaded.manifest.agentBackends),
            loaded.manifest.remotes ?? {},
            loaded.manifest.agentBackends,
          );
          ctx.post({ type: 'backend-status', status });
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async clearToken(): Promise<void> {
        try {
          await deps.clearToken();
          await pushTokenState();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      /**
       * The typed-path field's second input method. The picked path is just text
       * in the field, exactly as if it had been typed — `validateManifest` stays
       * the only authority on whether it is acceptable.
       */
      async browseRepoPath(name: string): Promise<void> {
        try {
          const path = await deps.browseForFolder();
          if (path === undefined) return; // cancelled — leave the field as-is
          ctx.post({ type: 'repo-path-picked', name, path });
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async setApproachEnabled(id: string, enabled: boolean): Promise<void> {
        const loaded = deps.loadState();
        // A parse/schema failure leaves the stale in-memory copy, not the file:
        // overlaying the flag onto it would write that fallback over the user's
        // hand edits. Refuse, and reject so the caller's receipt is a failure.
        if (loaded.error) {
          ctx.post({ type: 'error', message: LOAD_ERROR_REFUSAL });
          throw new Error(LOAD_ERROR_REFUSAL);
        }
        // Resolve through the built-in seam: a packaged built-in absent from
        // the raw manifest (absence = packaged defaults) must be findable, or
        // enabling it errors `Unknown approach` and silently no-ops.
        const approach = (withBuiltInApproaches(loaded.manifest).approaches ?? []).find(
          (a) => a.id === id,
        );
        if (!approach) {
          ctx.post({ type: 'error', message: `Unknown approach "${id}".` });
          return;
        }
        // Guard: a SOURCED approach can only be ENABLED once its package is
        // installed. Built-in (sourceless) approaches have nothing to install, so
        // they are always enable-able. Disabling is always allowed (lets a user
        // turn off an approach that was uninstalled out from under an
        // `enabled: true` flag). Never trust the webview alone.
        if (enabled && approach.source && !deps.listInstalledIds().includes(id)) {
          ctx.post({ type: 'error', message: `Install "${id}" before enabling it.` });
          return;
        }
        try {
          // Write the DELTA for a built-in (tombstone / explicit override),
          // never the merged effective object — a whole-object write would
          // resurrect the packaged definition into the manifest.
          writeManifestDelta(withApproachEnabledDelta(loaded.manifest, id, enabled));
          deps.reloadManifest();
          deps.onChange();
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async setAgentEnabled(name: string, enabled: boolean): Promise<void> {
        const loaded = deps.loadState();
        // Same write-seam rule as `save`/`setApproachEnabled`: never overlay a
        // toggle onto the stale fallback and write it over an unreadable file.
        if (loaded.error) {
          ctx.post({ type: 'error', message: LOAD_ERROR_REFUSAL });
          throw new Error(LOAD_ERROR_REFUSAL);
        }
        try {
          const next: Manifest = {
            ...loaded.manifest,
            agents: {
              ...(loaded.manifest.agents ?? {}),
              [name]: { ...(loaded.manifest.agents?.[name] ?? { role: name }), enabled },
            },
          };
          writeManifestDelta(next);
          deps.reloadManifest();
          deps.onChange();
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      /**
       * Save one partial `quota:` write at once (Q4-SAVE).
       *
       * Built from the manifest ON DISK, not from the draft: the threshold and
       * the two opt-ins live on the Accounts tab, which applies immediately, and
       * merging onto the file is what keeps an unrelated in-progress Agents edit
       * out of the write. `validateQuota` is the same validator Save runs, so an
       * accepted patch can never make the file invalid.
       */
      async setQuota(patch: QuotaPatch): Promise<void> {
        const loaded = deps.loadState();
        // Same write-seam rule as `save`: a load failure means `loaded.manifest`
        // is the stale fallback (or empty), so merging the patch onto it and
        // writing would destroy the user's hand-edited file. Reject as well, so
        // the control's receipt is a failure and it never claims "Saved".
        if (loaded.error) {
          ctx.post({ type: 'error', message: LOAD_ERROR_REFUSAL });
          throw new Error(LOAD_ERROR_REFUSAL);
        }
        try {
          const nextQuota: Record<string, unknown> = { ...(loaded.manifest.quota ?? {}) };
          for (const key of ['warnThresholdPct', 'claudeGlobalStatusline', 'claudeOauthUsageApi'] as const) {
            if (!Object.hasOwn(patch, key)) continue;
            const value = patch[key];
            if (value === null) delete nextQuota[key];
            else nextQuota[key] = value;
          }
          const next: Manifest = { ...loaded.manifest };
          if (Object.keys(nextQuota).length === 0) delete next.quota;
          else next.quota = validateQuota(nextQuota);
          writeManifestDelta(next);
          deps.reloadManifest();
          deps.onChange();
          await pushStateWithInstalled();
          ctx.post({ type: 'quota-saved', patch });
        } catch (e) {
          // No write and no ack. Post the prose for the banner AND rethrow: the
          // rejection is what makes `reportAction` send an `ok:false` receipt,
          // so the control settles failed instead of claiming "Saved" (R15).
          ctx.post({ type: 'error', message: errorMessage(e) });
          throw e;
        }
      },

      async saveAgentFile(name: string, body: string): Promise<void> {
        try {
          deps.saveAgentFile(name, body);
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async createAgent(name: string): Promise<void> {
        try {
          deps.createAgent(name);
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async deleteAgent(name: string): Promise<void> {
        try {
          deps.deleteAgent(name);
          await pushStateWithInstalled();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async requestState(): Promise<void> {
        await pushStateWithInstalled();
      },

      async getApproachCommandBody(approachId: string, command: string): Promise<void> {
        try {
          const body = deps.readApproachCommandBody(approachId, command);
          ctx.post({ type: 'approach-command-body', approachId, command, body });
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async fetchTicketStatuses(listId: string, teamId?: string): Promise<void> {
        const provider = deps.makeProvider({
          provider: 'clickup',
          listId,
          ...(teamId ? { teamId } : {}),
        });
        if (!provider.listStatuses) {
          ctx.post({
            type: 'ticket-statuses-error',
            message: 'This provider cannot list statuses.',
          });
          return;
        }
        try {
          ctx.post({ type: 'ticket-statuses', statuses: await provider.listStatuses() });
        } catch (e) {
          // Status-scoped, not panel-level: this lands on the hint line beside the
          // control that caused it.
          ctx.post({ type: 'ticket-statuses-error', message: errorMessage(e) });
        }
      },

      async fetchTicketLists(teamId: string): Promise<void> {
        const provider = deps.makeProvider({ provider: 'clickup', teamId });
        if (!provider.listLists) {
          ctx.post({ type: 'ticket-lists-error', message: 'This provider cannot list lists.' });
          return;
        }
        try {
          ctx.post({ type: 'ticket-lists', lists: await provider.listLists() });
        } catch (e) {
          ctx.post({ type: 'ticket-lists-error', message: errorMessage(e) });
        }
      },

      async openManifest(): Promise<void> {
        try {
          await deps.openManifest();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async openQuota(): Promise<void> {
        try {
          await deps.openQuota();
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },

      async accounts(message: AccountsWebviewMessage): Promise<void> {
        const host = accountsHost ?? (deps.accountsHost ? (accountsHost = deps.accountsHost(ctx.post)) : undefined);
        if (!host) {
          ctx.post({ type: 'accounts-error', op: message.type, message: 'Agent accounts are not available in this window.' });
          return;
        }
        await host.handle(message);
      },

      async openGraphPrompt(identity: string): Promise<void> {
        try {
          await deps.revealGraphPrompt(identity);
        } catch (e) {
          ctx.post({ type: 'error', message: errorMessage(e) });
        }
      },
    };
  };
}
