import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';
import { validateManifest, DEFAULT_ARCHIVE_DONE_AFTER_DAYS, DEFAULT_ARCHIVE_PLANNING_AFTER_DAYS } from './schema.js';
import { ManifestError } from './error.js';
import { migrateLegacyManifest } from './migrate.js';
import { loadManifestWithDiagnostics, type LoadedManifestResult } from './load.js';
import type { Manifest, ServiceDef } from './types.js';

/**
 * Write repo-classifier signal words back into `.karst/karst.yml` for one
 * repository (§ ticket-form classify-gate). Read → migrate → copy → validate →
 * serialize → write. Re-validating before write guarantees we never persist a
 * manifest the loader would reject.
 *
 * TRADEOFF: `js-yaml.dump` does not preserve comments, so the file may be
 * reformatted (comments dropped) on write. This is gated behind an explicit user
 * "approve" in the UI and touches only the edited repository's `signals`; the
 * behavior is documented for authors.
 */
export function writeRepoSignals(path: string, repository: string, signals: string[]): void {
  // Validate the incoming signals up front so a bad write never touches the file.
  for (const [i, s] of signals.entries()) {
    if (typeof s !== 'string' || s.length === 0) {
      throw new ManifestError(`signal[${i}] must be a non-empty string`);
    }
  }

  const text = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = yamlLoad(text);
  } catch (e) {
    throw new ManifestError(`YAML parse failed: ${(e as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ManifestError('top level must be a mapping');
  }

  // Upgrade a legacy file in passing, so signals can be written to it without
  // leaving a `services:` key the loader would then reject alongside the new one.
  const migrated = migrateLegacyManifest(parsed as Record<string, unknown>).raw;
  const root = isRecord(migrated) ? migrated : {};
  const repositories = root.repositories;
  if (typeof repositories !== 'object' || repositories === null || Array.isArray(repositories)) {
    throw new ManifestError('repositories must be a mapping');
  }
  const repo = (repositories as Record<string, unknown>)[repository];
  if (typeof repo !== 'object' || repo === null || Array.isArray(repo)) {
    throw new ManifestError(`repository "${repository}" not found`);
  }

  // Copy, never mutate the parsed tree in place (immutable-update discipline).
  const nextRepos = {
    ...(repositories as Record<string, unknown>),
    [repository]: { ...(repo as Record<string, unknown>), signals: [...signals] },
  };
  const next = { ...root, repositories: nextRepos };

  // Re-validate the whole manifest before persisting — never write a file the
  // loader would later reject.
  validateManifest(next);

  writeFileSync(path, yamlDump(next));
}

/**
 * Persist an edited `Manifest` to `karst.yml` using MERGE-OVER-RAW: read the
 * raw YAML tree, overlay only the modeled sections, and keep every other
 * top-level key + unmodeled service sub-key intact. Re-validate the merged tree
 * before writing so we never persist a manifest the loader would reject.
 *
 * TRADEOFF: `js-yaml.dump` drops comments; the file may be reformatted on write.
 * This is gated behind an explicit "Save" in the settings UI.
 */
export function writeManifest(path: string, manifest: Manifest): void {
  writeFileSync(path, renderManifest(path, manifest));
}

/**
 * `writeManifest` after copying the existing file to `<path>.bak`. One backup,
 * overwritten each time, so `.karst/` does not grow; the copy is the only
 * earlier version because `.karst/` is not in git.
 */
export function writeManifestWithBackup(path: string, manifest: Manifest): void {
  if (existsSync(path)) copyFileSync(path, `${path}.bak`);
  writeManifest(path, manifest);
}

/**
 * Top-level sections whose YAML `writeManifest` would change in the file at
 * `path`, defaults the writer adds included. Reads only; writes nothing.
 */
export function manifestWriteSections(path: string, manifest: Manifest): string[] {
  const before = yamlLoad(readFileSync(path, 'utf8'));
  const after = yamlLoad(renderManifest(path, manifest));
  const a = isRecord(before) ? before : {};
  const b = isRecord(after) ? after : {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !isDeepStrictEqual(a[k], b[k])).sort();
}

/**
 * Key paths (`a.b[0].c`) that the file at `path` has and that `writeManifest`
 * would drop: the retired and legacy keys that the migration removes. Reads only; writes nothing.
 */
export function manifestRemovedKeys(path: string, manifest: Manifest): string[] {
  const raw = yamlLoad(readFileSync(path, 'utf8'));
  const before = keyPaths(raw, '');
  // Only keys that the legacy migration drops count: the writer also normalizes other keys away.
  const migrated = new Set(keyPaths(migrateLegacyManifest(isRecord(raw) ? raw : {}).raw, ''));
  const after = new Set(keyPaths(yamlLoad(renderManifest(path, manifest)), ''));
  return before.filter((k) => !migrated.has(k) && !after.has(k)).sort();
}

function keyPaths(value: unknown, prefix: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => keyPaths(item, `${prefix}[${i}]`));
  if (!isRecord(value)) return [];
  return Object.entries(value).flatMap(([k, v]) => {
    const here = prefix === '' ? k : `${prefix}.${k}`;
    return [here, ...keyPaths(v, here)];
  });
}

/** The YAML text `writeManifest` writes for `manifest` over the file at `path`. */
function renderManifest(path: string, manifest: Manifest): string {
  return renderManifestText(readFileSync(path, 'utf8'), manifest);
}

/**
 * The YAML `writeManifest` would write for `manifest` over the file text `text`
 * (an empty string for a file that does not exist yet). Pure: the setup verifier
 * renders a proposal with it before anything is written.
 */
export function renderManifestText(text: string, manifest: Manifest): string {
  let parsed: unknown;
  try {
    parsed = yamlLoad(text);
  } catch (e) {
    throw new ManifestError(`YAML parse failed: ${(e as Error).message}`);
  }
  const root = isRecord(parsed) ? parsed : {};

  // A legacy file is upgraded on write: migrating the raw tree first means the
  // overlay lines up with `repositories`, and the stale `services:` key is gone
  // rather than left behind to make the file fail its own validation on reload.
  const migratedRaw = migrateLegacyManifest(root).raw;
  const migrated = isRecord(migratedRaw) ? migratedRaw : {};
  const rawRepos = isRecord(migrated.repositories) ? migrated.repositories : {};
  const rawConventions = isRecord(migrated.conventions) ? migrated.conventions : {};

  // Overlay each edited repository onto its raw counterpart so unmodeled
  // sub-keys (author comments-as-values, future fields) survive.
  const nextRepos: Record<string, unknown> = {};
  for (const [name, repo] of Object.entries(manifest.repositories)) {
    const rawRepo = isRecord(rawRepos[name]) ? rawRepos[name] : {};
    const rawService = isRecord(rawRepo.service) ? rawRepo.service : {};
    const rawServices = isRecord(rawRepo.services) ? rawRepo.services : {};
    nextRepos[name] = {
      ...rawRepo,
      repoPath: repo.repoPath,
      baselineBranch: repo.baselineBranch,
      hasMigrations: repo.hasMigrations,
      signals: repo.signals ?? [],
      // Write enabled only when false (draft mode); true is the default and
      // omitting it keeps the file cleaner. Undefined→omitted so stale enabled:true
      // (if it existed) gets dropped.
      enabled: repo.enabled === false ? false : undefined,
      // Optional: written when set, dropped when cleared (→ falls back to name).
      scope: repo.scope,
      // Optional: written when set, dropped (undefined → omitted by the dumper,
      // overriding any stale raw value) when cleared, so a repo that never had a
      // ship block does not gain one on Save. Without this line Save silently
      // drops `ship.exclude` — the failure mode the round-trip test catches.
      ship: repo.ship,
      // Written when set, dropped when cleared (undefined → omitted by the dumper).
      sandbox: repo.sandbox
        ? { ...(isRecord(rawRepo.sandbox) ? rawRepo.sandbox : {}), setup: repo.sandbox.setup, setupHosts: repo.sandbox.setupHosts }
        : undefined,
      // Written when set, dropped when cleared (undefined → omitted by the dumper).
      graphWorkspace: repo.graphWorkspace
        ? {
            ...(isRecord(rawRepo.graphWorkspace) ? rawRepo.graphWorkspace : {}),
            link: repo.graphWorkspace.link,
            setup: repo.graphWorkspace.setup,
            setupWhen: repo.graphWorkspace.setupWhen,
          }
        : undefined,
      // Per-repo convention overrides. Overlay each modeled key onto the raw
      // block (like the global `conventions`) so an unmodeled nested key
      // survives; assign every modeled child even when absent so clearing one
      // drops its stale raw value, and write `undefined` for an empty/cleared
      // block so the dumper omits it (→ falls back to the global conventions).
      conventions: repo.conventions
        ? {
            ...(isRecord(rawRepo.conventions) ? rawRepo.conventions : {}),
            commitMessage: repo.conventions.commitMessage,
            pullRequestTitle: repo.conventions.pullRequestTitle,
            pullRequestDescription: repo.conventions.pullRequestDescription,
          }
        : undefined,
      // Undefined (not omitted) so the dumper DROPS a `service:` block the user
      // just turned off — leaving the raw one would silently keep the repo
      // runnable after they said it wasn't.
      service: repo.service ? overlayService(rawService, repo.service) : undefined,
      // The multi-service shape: each entry overlays its own raw counterpart so
      // unmodeled sub-keys survive per service. Undefined drops a map the user
      // just emptied (or switched back to the `service:` shorthand).
      services: repo.services
        ? Object.fromEntries(
            Object.entries(repo.services).map(([svcName, def]) => [
              svcName,
              overlayService(isRecord(rawServices[svcName]) ? rawServices[svcName] : {}, def),
            ]),
          )
        : undefined,
    };
  }

  const next = {
    ...migrated, // preserve unknown top-level keys (and drop the legacy `services:`)
    // Optional: written when set, dropped (→ omitted by the dumper) when cleared,
    // so the host falls back to the path-derived slug.
    id: manifest.id,
    host: manifest.host,
    portRange: manifest.portRange,
    baselineBranch: manifest.baselineBranch,
    worktreePathDisplay: manifest.worktreePathDisplay ?? 'relative',
    // Optional: written when set, dropped (undefined → omitted by the dumper, and
    // overrides any stale root value) when cleared, so it falls back to default.
    ticketLabelTemplate: manifest.ticketLabelTemplate,
    // Optional: written when set, dropped when cleared, falls back to default.
    terminalNameTemplate: manifest.terminalNameTemplate,
    // Optional: written when set, dropped (→ omitted by the dumper) when cleared,
    // so it falls back to "no default".
    defaultModel: manifest.defaultModel,
    // Optional: written when set, dropped (undefined → omitted by the dumper)
    // when cleared, so it falls back to "no default effort".
    resilience: manifest.resilience,
    defaultEffort: manifest.defaultEffort,
    // Always written (validated manifests carry the default), like
    // `worktreePathDisplay` — without this line Save silently drops the key and
    // the next reload falls back to the default.
    archiveDoneAfterDays:
      manifest.archiveDoneAfterDays ?? DEFAULT_ARCHIVE_DONE_AFTER_DAYS,
    archivePlanningAfterDays:
      manifest.archivePlanningAfterDays ?? DEFAULT_ARCHIVE_PLANNING_AFTER_DAYS,
    // Optional: written when the manifest carries it, omitted (undefined →
    // dropped by the dumper, overriding any stale raw value) when it does not,
    // so a manifest that never had the block does not gain one on Save.
    artifacts: manifest.artifacts,
    subtasks: manifest.subtasks,
    // Optional: written when set, dropped (undefined → omitted by the dumper,
    // overriding any stale raw value) when cleared, so it falls back to "debug
    // logging off".
    debug: manifest.debug,
    // Optional: written when set, dropped when cleared, so it falls back to
    // "sessions stay prompted" (AC-31 opt-in).
    agentSandbox: manifest.agentSandbox,
    // Optional: written when set, dropped when cleared, so it falls back to
    // "sessions run on the host" (AC-32). The legacy scalar `agentBackend` is
    // never written back (it is folded into this map on load).
    agentBackends: manifest.agentBackends,
    // Optional: named SSH targets (T1387), written when set and dropped when
    // cleared. An empty map is the same as absent.
    remotes: manifest.remotes !== undefined && Object.keys(manifest.remotes).length > 0 ? manifest.remotes : undefined,
    // Optional: written when set, dropped when cleared (VM-scaled defaults).
    sandboxMemory: manifest.sandboxMemory,
    sandboxLimits: manifest.sandboxLimits,
    autopilot: manifest.autopilot,
    // undefined overrides the stale raw scalar, so it cannot resurrect a
    // sandbox for a core the user switched back to host.
    agentBackend: undefined,
    // Optional: written when set, dropped when cleared, so it falls back to
    // "closing a ticket leaves its done terminals alone".
    closeDoneTerminalsWithTicket: manifest.closeDoneTerminalsWithTicket,
    // Optional: written when set, dropped when cleared, so it falls back to
    // "diffs open in the changes webview panel".
    diffsInSourceControl: manifest.diffsInSourceControl,
    // Optional: written when set, dropped when cleared, falls back to 'ask'.
    stopServersOnDone: manifest.stopServersOnDone,
    // Merge modeled convention fields over the raw block so future/unmodeled
    // nested keys survive Settings saves. Each modeled child is assigned even
    // when absent so clearing one field drops its stale raw value. Clearing the
    // parent removes the entire block, including unknown nested keys, because
    // that is the user's explicit "no conventions" state.
    conventions: manifest.conventions
      ? {
          ...rawConventions,
          branchName: manifest.conventions.branchName,
          defaultType: manifest.conventions.defaultType,
          commitMessage: manifest.conventions.commitMessage,
          pullRequestTitle: manifest.conventions.pullRequestTitle,
          pullRequestDescription: manifest.conventions.pullRequestDescription,
        }
      : undefined,
    repositories: nextRepos,
    approaches: manifest.approaches ?? [],
    agents: manifest.agents ?? {},
    ticketing: manifest.ticketing ?? { provider: 'manual' },
    agentProvider: manifest.agentProvider ?? 'claude',
    // Agent presets: written when set, dropped (undefined → omitted by the
    // dumper) when cleared. Emits the per-capability slots shape (§7.4).
    // Without this line Save silently drops the whole block — the failure mode
    // the round-trip test exists to catch.
    agentPresets: manifest.agentPresets,
    // Bundled skill packs: one line, or Save silently drops the block
    // (@arch:FIELDCHK). Absent stays absent — no pack changes nothing.
    skillPacks: manifest.skillPacks,
    // The active preset has TWO spellings (activeAgentPreset canonical,
    // defaultAgentPreset legacy), and only one may reach the file. The Presets
    // tab write path renames defaultAgentPreset → activeAgentPreset; legacy files
    // keep their legacy key until renamed by a Presets-tab Save.
    activeAgentPreset: manifest.activeAgentPreset,
    defaultAgentPreset: manifest.defaultAgentPreset,
    // Without this line Save silently drops the whole block — the failure mode
    // the writeManifest round-trip test exists to catch.
    uat: manifest.uat,
    // Same seam: Save must not drop the opt-in analysis block.
    analysis: manifest.analysis,
    // Same seam, same failure mode: the Agents tab owns `quota` (warn threshold
    // and the opt-in Claude statusline install / usage-API fallback), and an
    // explicit save must never drop the block. Always written (the validator
    // defaults it), like `archiveDoneAfterDays`.
    quota: manifest.quota,
    review: manifest.review,
    // Same seam, same failure mode: the Agents tab owns `processes`, and an
    // explicit save must never drop the block. Deprecated process.<key>.preset
    // is dropped (§7.4) — replaced by activeAgentPreset + per-capability slots.
    processes: manifest.processes
      ? Object.entries(manifest.processes).reduce(
          (acc, [key, config]) => ({
            ...acc,
            [key]: config !== undefined ? { ...config, preset: undefined } : config,
          }),
          {} as typeof manifest.processes,
        )
      : manifest.processes,
  };

  // Re-validate before persisting — never write a file the loader would reject.
  validateManifest(next);
  return yamlDump(next);
}

/** One service overlaid onto its raw counterpart (shared by `service:` and each `services:` entry). */
function overlayService(rawService: Record<string, unknown>, svc: ServiceDef): Record<string, unknown> {
  return {
    ...rawService,
    // A container service owns no start command, and vice versa: write the one
    // this service has and DROP the other (undefined → omitted), or a repository
    // switched from a command to an image would be written with both — the one
    // shape validation rejects outright.
    start: svc.docker ? undefined : svc.start,
    docker: svc.docker,
    // Written when set, dropped when cleared → the service runs at the worktree root.
    cwd: svc.cwd,
    health: svc.health,
    healthIdentity: svc.healthIdentity,
    // Written when set, dropped when cleared → the 30-second default.
    healthTimeoutSeconds: svc.healthTimeoutSeconds,
    // Written when set, dropped when cleared → inside the sandbox.
    sandbox: svc.sandbox,
    // Written when set, dropped when cleared → UAT runs no build step. Manifest-only: Settings keeps it.
    build: svc.build,
    // Written when set, dropped when cleared → no reset between UATs.
    reset: svc.reset,
    ports: svc.ports,
    // Written when set, dropped (undefined → omitted by the dumper) when cleared,
    // so the service falls back to the global range.
    portRange: svc.portRange,
    dependsOn: svc.dependsOn,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Load the manifest for Settings and, when the load migrated `processes.<role>`
 * core fields into presets/pins (`foldProcessRows`), persist the migrated shape.
 * Opening Settings is the explicit write; every other load stays read-only.
 * A failed write never blocks the page — the in-memory manifest is already
 * migrated and the next Save writes it — so it is reported via `warn`.
 */
export function loadAndPersistMigration(
  path: string,
  warn: (message: string) => void,
  write: (path: string, manifest: Manifest) => void = writeManifest,
): LoadedManifestResult {
  const loaded = loadManifestWithDiagnostics(path);
  if (loaded.migrated) {
    try {
      write(path, loaded.manifest);
    } catch (e) {
      warn(`karst.yml: could not persist the agent migration: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return loaded;
}
