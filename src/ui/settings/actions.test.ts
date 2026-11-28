import { describe, it, expect, vi } from 'vitest';
import { buildSettingsActions, type SettingsActionsDeps } from './actions.js';
import type { SettingsHostMessage } from './messages.js';
import type { Manifest, ApproachDef } from '../../manifest/types.js';
import { manifest as buildManifest, runnableRepo, slot } from '../../manifest/fixtures.js';
import type { TicketingProvider } from '../../integrations/ticketing.js';
import type { TicketingConfig } from '../../manifest/types.js';
import type { ModelCatalog } from '../../agent/modelCatalog.js';
import { BUILT_IN_APPROACHES } from '../../approaches/builtIn.js';

const APPROACH_A: ApproachDef = { id: 'a', label: 'Approach A' };
/** A sourced (git) approach: enabling it requires an installed package. */
const APPROACH_SOURCED: ApproachDef = {
  id: 'rpi',
  label: 'RPI',
  source: { type: 'git', repo: 'owner/rpi', ref: 'main', include: ['prompts/'] },
};

/** An npm-source approach: installing it shells out `source.command`. */
const APPROACH_NPM: ApproachDef = {
  id: 'gsd',
  label: 'Get Shit Done',
  source: {
    type: 'npm',
    package: 'get-shit-done',
    command: 'npx get-shit-done init',
    collect: ['.claude/commands'],
  },
};

const VALID: Manifest = buildManifest(
  {
    api: runnableRepo(
      { ports: [slot('port', 'PORT', 3000)] },
      { repoPath: '../api', signals: [] },
    ),
  },
  {
    portRange: [4000, 4999],
    approaches: [APPROACH_A],
    agents: {},
    worktreePathDisplay: 'relative',
  },
);

const NPM_MANIFEST: Manifest = { ...VALID, approaches: [APPROACH_NPM] };

const REMOTE_MODELS: ModelCatalog = {
  claude: [{ id: 'claude-remote', label: 'Claude Remote', providers: ['claude'] }],
  codex: [{ id: 'codex-remote', label: 'Codex Remote', providers: ['codex'] }],
  antigravity: [{ id: 'agy-remote', label: 'Antigravity Remote', providers: ['antigravity'] }],
  opencode: [],
  opencode2: [],
};

type ModelCatalogDependencyIsRequired =
  {} extends Pick<SettingsActionsDeps, 'modelCatalog'> ? false : true;
const MODEL_CATALOG_DEPENDENCY_IS_REQUIRED: ModelCatalogDependencyIsRequired = true;

function harness(overrides: Partial<SettingsActionsDeps> = {}) {
  const posted: SettingsHostMessage[] = [];
  const order: string[] = [];
  let current = VALID;
  const deps: SettingsActionsDeps = {
    writeManifest: (_p, m) => { order.push('write'); current = m; },
    reloadManifest: () => order.push('reload'),
    onChange: () => order.push('change'),
    loadState: () => ({ manifest: current, error: null }),
    installApproach: async () => { order.push('install'); return undefined; },
    confirmInstallCommand: async () => true,
    uninstallApproach: () => { order.push('uninstall'); return true; },
    clearApproachFromTickets: () => 0,
    listInstalledIds: () => ['a'],
    readPendingOutputs: () => ({}),
    clearPendingOutputs: (id) => { order.push(`clearPending:${id}`); },
    setToken: async () => { order.push('setToken'); return true; },
    clearToken: async () => { order.push('clearToken'); },
    hasToken: async () => false,
    saveAgentFile: () => order.push('saveAgentFile'),
    deleteAgent: () => order.push('deleteAgent'),
    createAgent: () => order.push('createAgent'),
    listAgentRows: () => [],
    listApproachCommands: () => ({}),
    readApproachCommandBody: () => '',
    makeProvider: () => ({ async updateStatus() { }, async listStatuses() { return []; } }),
    modelCatalog: () => REMOTE_MODELS,
    browseForFolder: async () => undefined,
    openManifest: () => { order.push('openManifest'); },
    openQuota: () => { order.push('openQuota'); },
    revealGraphPrompt: async () => { order.push('revealGraphPrompt'); },
    ...overrides,
  };
  const factory = buildSettingsActions(deps);
  const actions = factory({
    post: (m) => posted.push(m),
    manifestPath: '/tmp/karst.yml',
    projectSlug: { value: 'proj', derived: false },
    version: '1.0.0',
  });
  return { actions, posted, order };
}

describe('settings actions — browseRepoPath', () => {
  it('posts repo-path-picked when a folder is chosen', async () => {
    const { actions, posted } = harness({
      browseForFolder: async () => '/Users/nd/code/backend',
    });
    await actions.browseRepoPath('backend');
    expect(posted).toContainEqual({
      type: 'repo-path-picked',
      name: 'backend',
      path: '/Users/nd/code/backend',
    });
  });

  it('posts nothing when the dialog is cancelled', async () => {
    const { actions, posted } = harness({
      browseForFolder: async () => undefined,
    });
    await actions.browseRepoPath('backend');
    expect(posted).toEqual([]);
  });
});

describe('settings actions — checkBackends', () => {
  it('probes the SAVED manifest remotes and posts the status', async () => {
    const status = {
      sbx: { ok: true as const },
      docker: { ok: true as const },
      ssh: { devbox: { ok: false as const, reason: 'ssh remote devbox not confirmed', facts: {} } },
    };
    const probeBackends = vi.fn(async () => status);
    const manifest: Manifest = {
      ...VALID,
      remotes: { devbox: { host: 'devbox.example.com', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' } },
      agentBackends: { claude: 'ssh:devbox' },
    };
    const { actions, posted } = harness({ probeBackends, loadState: () => ({ manifest, error: null }) });
    await actions.checkBackends({ sbx: false, docker: false, ssh: true });
    expect(probeBackends).toHaveBeenCalledWith({ sbx: false, docker: false, ssh: true }, manifest.remotes, manifest.agentBackends);
    expect(posted).toContainEqual({ type: 'backend-status', status });
  });

  it('confirms a remote, then re-probes the SAVED manifest', async () => {
    const status = {
      sbx: { ok: true as const },
      docker: { ok: true as const },
      ssh: { devbox: { ok: true as const, facts: {} } },
    };
    const probeBackends = vi.fn(async () => status);
    const confirmRemoteTrust = vi.fn(async () => true);
    const manifest: Manifest = {
      ...VALID,
      remotes: { devbox: { host: 'devbox.example.com', user: 'karst', mode: 'direct', remoteDir: '/srv/karst' } },
      agentBackends: { claude: 'ssh:devbox' },
    };
    const { actions, posted } = harness({
      probeBackends,
      confirmRemoteTrust,
      loadState: () => ({ manifest, error: null }),
    });
    await actions.confirmRemote('devbox');
    expect(confirmRemoteTrust).toHaveBeenCalledWith('devbox');
    expect(probeBackends).toHaveBeenCalledWith({ sbx: false, docker: false, ssh: true }, manifest.remotes, manifest.agentBackends);
    expect(posted).toContainEqual({ type: 'backend-status', status });
  });

  it('a declined confirm changes nothing and runs no probe', async () => {
    const probeBackends = vi.fn();
    const { actions, posted } = harness({ probeBackends, confirmRemoteTrust: async () => false });
    await actions.confirmRemote('devbox');
    expect(probeBackends).not.toHaveBeenCalled();
    expect(posted).toEqual([]);
  });
});

describe('settings actions — validate', () => {
  it('posts ok:true for a valid draft', () => {
    const { actions, posted } = harness();
    actions.validate(VALID);
    expect(posted).toContainEqual({ type: 'validation', ok: true, error: null });
  });
  it('posts ok:false + message for an invalid draft', () => {
    const { actions, posted } = harness();
    actions.validate({ ...VALID, portRange: [9000, 1000] });
    const v = posted.find((m) => m.type === 'validation');
    expect(v).toMatchObject({ type: 'validation', ok: false });
    expect((v as any).error).toMatch(/portRange/);
  });

  it('mirrors Save: refuses a graph profile effort the model does not advertise (A10)', () => {
    // `validate` must agree with `save`, which delta-reduces approaches and
    // runs the A10 effort checks. A draft carrying a bad graph effort passes
    // plain validateManifest but must be reported invalid here, or the Save
    // button enables over a draft the write would refuse.
    const { actions, posted } = harness();
    const builtin = BUILT_IN_APPROACHES[0]!;
    actions.validate({
      ...VALID,
      approaches: [
        {
          ...builtin,
          enabled: true,
          graph: {
            ...builtin.graph!,
            profiles: { expert: { provider: 'claude', model: 'claude-opus-5', effort: 'extreme' } },
          },
        },
      ],
    });
    const v = posted.find((m) => m.type === 'validation');
    expect(v).toMatchObject({ type: 'validation', ok: false });
    expect((v as any).error).toMatch(/effort/);
  });
});

describe('settings actions — validateProcessAssignments', () => {
  it('posts host-computed per-row views for the draft, using the live agent pool', () => {
    const { actions, posted } = harness({
      listAgentRows: () => [
        { name: 'review-author', source: 'file' as const, enabled: true, body: null },
      ],
    });
    actions.validateProcessAssignments({
      ...VALID,
      processes: { review: { agent: 'ghost' } },
    });
    const reply = posted.find((m) => m.type === 'process-assignment-views');
    expect(reply).toBeDefined();
    const rows = (
      reply as { rows: { key: string; state: string; profileOptions: readonly string[] }[] }
    ).rows;
    expect(rows.map((r) => r.key)).toEqual([
      'uatTester',
      'uatFix',
      'review',
      'reviewFix',
      'prDescription',
      'ticketAnalysis',
      'stallSuggestion',
      'planning',
    ]);
    const review = rows.find((r) => r.key === 'review');
    expect(review?.state).toBe('unknown-profile');
    expect(review?.profileOptions).toEqual(['review-author']);
  });
});

describe('settings actions — save', () => {
  it('writes, reloads, fans out, and re-pushes state + saved (in order)', async () => {
    const { actions, posted, order } = harness();
    await actions.save({ ...VALID, host: '0.0.0.0' });
    expect(order).toEqual(['write', 'reload', 'change']);
    expect(posted.some((m) => m.type === 'state')).toBe(true);
    expect(posted.some((m) => m.type === 'saved')).toBe(true);
  });

  it('does NOT write an invalid draft; posts an error', async () => {
    const { actions, posted, order } = harness();
    await actions.save({ ...VALID, portRange: [9000, 1000] });
    expect(order).toEqual([]); // never wrote
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toMatch(/portRange/);
  });
});

describe('settings actions — preset slot checks at Save', () => {
  const withSlot = (slot: { provider: 'claude'; model: string; effort?: string }): Manifest =>
    ({ ...VALID, agentPresets: { p: { slots: { graphExpert: slot } } } }) as Manifest;

  it('refuses a graph slot with an effort its model lacks', async () => {
    const { actions, posted, order } = harness();
    await actions.save(withSlot({ provider: 'claude', model: 'claude-remote', effort: 'max' }));
    expect(order).toEqual([]);
    expect((posted.find((m) => m.type === 'error') as any).message).toMatch(/graphExpert/);
  });

  it('saves and warns for a slot model the catalog does not list', async () => {
    const warn = vi.fn();
    const { actions, posted } = harness({ warn });
    await actions.save(withSlot({ provider: 'claude', model: 'claude-future-9' }));
    expect(posted.some((m) => m.type === 'saved')).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    const text = warn.mock.calls[0]![0] as string;
    expect(text).toContain('Preset "p"');
    expect(text).toContain('claude-future-9');
    expect(text).not.toContain('agentPresets.');
    expect(text).not.toContain('slots.');
  });

  const SLOTS = ['graphExpert', 'uatFix', 'review'] as const;
  const unknown = (n: number) =>
    Object.fromEntries(SLOTS.slice(0, n).map((k) => [k, { provider: 'claude', model: 'opus-5-5' }]));
  const withPresets = (presets: Record<string, unknown>, extra: Partial<Manifest> = {}): Manifest =>
    ({ ...VALID, ...extra, agentPresets: presets }) as Manifest;

  it('does not warn for unknown-model slots that the Save did not change', async () => {
    const warn = vi.fn();
    const base = withPresets({ opus: { slots: unknown(3) } });
    const { actions, posted } = harness({ warn, loadState: () => ({ manifest: base, error: null }) });
    await actions.save({ ...base, host: '0.0.0.0' });
    expect(posted.some((m) => m.type === 'saved')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns once for a new preset with 3 unknown-model slots, with the role count', async () => {
    const warn = vi.fn();
    const base = withPresets({});
    const { actions } = harness({ warn, loadState: () => ({ manifest: base, error: null }) });
    await actions.save(withPresets({ opus: { slots: unknown(3) } }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('3 roles');
  });
});

describe('settings actions — save notifies the agent-settings listener (T1258)', () => {
  it('passes the file manifest and the saved manifest after the reload', async () => {
    const calls: Array<[Manifest, Manifest]> = [];
    const log: string[] = [];
    const { actions } = harness({
      reloadManifest: () => log.push('reload'),
      onAgentSettingsSaved: (prev, next) => { log.push('agentSettings'); calls.push([prev, next]); },
    });
    await actions.save({ ...VALID, activeAgentPreset: 'p2', agentPresets: { p2: { label: 'Two', slots: {} } } });
    expect(log).toEqual(['reload', 'agentSettings']);
    expect(calls[0]![0].activeAgentPreset).toBeUndefined();
    expect(calls[0]![1].activeAgentPreset).toBe('p2');
  });

  it('does not notify for an invalid draft', async () => {
    const onAgentSettingsSaved = vi.fn();
    const { actions } = harness({ onAgentSettingsSaved });
    await actions.save({ ...VALID, portRange: [9000, 1000] });
    expect(onAgentSettingsSaved).not.toHaveBeenCalled();
  });
});

describe('settings actions — save while karst.yml is unreadable', () => {
  const broken = (error = 'bad yaml') =>
    harness({ loadState: () => ({ manifest: VALID, error }) });

  it('refuses on a schema error too (the stale fallback applies to any load error)', async () => {
    const { actions, posted, order } = broken('portRange min > max');
    await actions.save({ ...VALID, host: '0.0.0.0' });
    expect(order).toEqual([]);
    expect(posted.filter((m) => m.type === 'error')).toHaveLength(1);
  });

  it.each([
    ['whole-manifest', undefined],
    ['section', 'general' as const],
  ])('refuses a %s save: no write, error posted', async (_n, section) => {
    const { actions, posted, order } = broken();
    await actions.save({ ...VALID, host: '0.0.0.0' }, section);
    expect(order).toEqual([]);
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe(
      'karst.yml has errors on disk — fix them or reload before saving',
    );
    expect(posted.some((m) => m.type === 'saved')).toBe(false);
  });
});

/** Capture what actually reached disk, not just that a write happened. */
function writeSpy() {
  const writes: Manifest[] = [];
  return {
    writes,
    harness: (base: Manifest) =>
      harness({
        loadState: () => ({ manifest: base, error: null }),
        writeManifest: (_p, m) => { writes.push(m); },
      }),
  };
}

describe('settings actions — section-scoped save', () => {

  it('writes only the named section, leaving other tabs as the file has them', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions } = h(VALID);
    // A draft dirty on TWO tabs: only General was asked for.
    await actions.save(
      { ...VALID, host: '0.0.0.0', baselineBranch: 'develop', repositories: {} },
      'general',
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]!.host).toBe('0.0.0.0');
    expect(writes[0]!.baselineBranch).toBe('develop');
    expect(writes[0]!.repositories).toEqual(VALID.repositories); // untouched tab kept
  });

  it('merges onto the CURRENT file, so an out-of-band write is not clobbered', async () => {
    // An agent toggle (setAgentEnabled) landed after the webview loaded its draft.
    const onDisk: Manifest = { ...VALID, agents: { reviewer: { role: 'reviewer', enabled: false } } };
    const { writes, harness: h } = writeSpy();
    const { actions } = h(onDisk);
    await actions.save({ ...VALID, host: '0.0.0.0' }, 'general'); // stale draft: agents {}

    expect(writes[0]!.agents).toEqual(onDisk.agents);
  });

  it('acks with the section it saved', async () => {
    const { actions, posted } = harness();
    await actions.save({ ...VALID, host: '0.0.0.0' }, 'general');
    expect(posted).toContainEqual({ type: 'saved', section: 'general' });
  });

  it('still refuses a merged result that does not validate', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h(VALID);
    await actions.save({ ...VALID, portRange: [9000, 1000] }, 'general');

    expect(writes).toEqual([]);
    expect((posted.find((m) => m.type === 'error') as any).message).toMatch(/portRange/);
  });

  it('falls back to a whole-manifest write when no section is named', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions } = h(VALID);
    const whole: Manifest = { ...VALID, host: '0.0.0.0', worktreePathDisplay: 'absolute' };
    await actions.save(whole);

    expect(writes[0]!.host).toBe('0.0.0.0');
    expect(writes[0]!.worktreePathDisplay).toBe('absolute');
  });

  it('Save writes a DELTA for the built-in, never the merged effective object', async () => {
    // The webview draft carries the OVERLAID manifest (built-in present with
    // the full packaged body). Saving it must write only the delta — here an
    // explicit enable — and an untouched built-in must reduce to absence.
    const { writes, harness: h } = writeSpy();
    const { actions } = h({ ...VALID, approaches: [] });
    const overlaid = {
      ...VALID,
      approaches: [
        ...BUILT_IN_APPROACHES, // packaged body, as the state push seeded it
        { id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: true },
      ],
    };
    await actions.save(overlaid, 'approaches');

    expect(writes).toHaveLength(1);
    expect(writes[0]!.approaches).toEqual([
      { id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: true },
    ]);
  });

  it('a Save from a webview loaded before another tab\'s write does not revert it', async () => {
    // Another tab's write (an out-of-band setApproachEnabled enable) landed on
    // disk after this webview loaded its draft. The draft's approaches still
    // carry the packaged body alongside the enable it was seeded with; the
    // save must keep the on-disk override and never resurrect the packaged
    // definition or drop the enable.
    const onDisk: Manifest = {
      ...VALID,
      approaches: [{ id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: true }],
    };
    const { writes, harness: h } = writeSpy();
    const { actions } = h(onDisk);
    const staleDraft = {
      ...VALID,
      approaches: [
        ...BUILT_IN_APPROACHES,
        { id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: true },
      ],
    };
    await actions.save(staleDraft, 'approaches');

    expect(writes).toHaveLength(1);
    expect(writes[0]!.approaches).toEqual([
      { id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: true },
    ]);
  });
});

describe('settings actions — graph configuration saves (Slice-1 T6)', () => {
  /** The packaged built-in overlaid with a graph edit, as the webview draft holds it. */
  function overlaidWithLimits(limits: Record<string, number>): Manifest {
    const builtin = BUILT_IN_APPROACHES[0]!;
    return {
      ...VALID,
      approaches: [
        {
          ...builtin,
          enabled: true,
          graph: {
            ...builtin.graph!,
            limits: { ...(builtin.graph!.limits ?? {}), ...limits },
          },
        },
      ],
    };
  }

  it('refuses a Save whose graph wall-time budget exceeds a hard ceiling and writes nothing', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h({ ...VALID, approaches: [] });
    await actions.save(overlaidWithLimits({ maxAgentWallSeconds: 99999 }), 'approaches');

    expect(writes).toEqual([]); // never wrote
    expect((posted.find((m) => m.type === 'error') as any).message).toMatch(/28800/);
  });

  it('accepts a budget at the hard ceiling and writes it as the delta', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h({ ...VALID, approaches: [] });
    await actions.save(overlaidWithLimits({ maxAgentWallSeconds: 28800 }), 'approaches');

    expect(writes).toHaveLength(1);
    expect(writes[0]!.approaches).toEqual([
      {
        id: 'karst-graph-engineering',
        label: 'Dynamic Graph',
        enabled: true,
        graph: {
          limits: { ...(BUILT_IN_APPROACHES[0]!.graph?.limits ?? {}), maxAgentWallSeconds: 28800 },
        },
      },
    ]);
    expect(posted.some((m) => m.type === 'saved')).toBe(true);
  });

  it('a per-tab approaches Save writes only the approaches fields and validates the merged candidate', async () => {
    // Disk carries a general-field edit the webview never saw (an out-of-band
    // write); the draft's approaches hold a graph edit. Saving approaches must
    // keep the disk's general fields and validate exactly the merged candidate.
    const onDisk: Manifest = { ...VALID, host: '0.0.0.0' };
    const { writes, harness: h } = writeSpy();
    const { actions } = h(onDisk);
    await actions.save(overlaidWithLimits({ maxParallel: 2 }), 'approaches');

    expect(writes).toHaveLength(1);
    expect(writes[0]!.host).toBe('0.0.0.0'); // from DISK, not the draft
    expect(writes[0]!.approaches).toEqual([
      {
        id: 'karst-graph-engineering',
        label: 'Dynamic Graph',
        enabled: true,
        graph: { limits: { ...(BUILT_IN_APPROACHES[0]!.graph?.limits ?? {}), maxParallel: 2 } },
      },
    ]);
  });

  it('reports a named error when the merged candidate carries a bad profile effort', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h({ ...VALID, approaches: [] });
    const builtin = BUILT_IN_APPROACHES[0]!;
    await actions.save(
      {
        ...VALID,
        approaches: [
          {
            ...builtin,
            enabled: true,
            graph: {
              ...builtin.graph!,
              profiles: { expert: { provider: 'claude', model: 'claude-opus-5', effort: 'extreme' } },
            },
          },
        ],
      },
      'approaches',
    );

    expect(writes).toEqual([]);
    // The host refuses an effort the selected model does not advertise (A10).
    expect((posted.find((m) => m.type === 'error') as any).message).toMatch(/effort/);
  });

  it('reports a named error when the default effort is not advertised by the default model', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h({ ...VALID, approaches: [] });
    await actions.save(
      {
        ...VALID,
        agentProvider: 'claude',
        defaultModel: 'claude-sonnet-5',
        defaultEffort: 'ultracode', // Sonnet 5 advertises low/medium/high only
        approaches: [],
      },
      'agents',
    );

    expect(writes).toEqual([]);
    expect((posted.find((m) => m.type === 'error') as any).message).toMatch(/effort/);
  });

  it('accepts a default effort the default model advertises', async () => {
    const catalog: ModelCatalog = {
      claude: [{ id: 'claude-opus-5', label: 'Opus 5', providers: ['claude'], efforts: ['max'] }],
      codex: [],
      antigravity: [],
      opencode: [],
      opencode2: [],
    };
    const writes: Manifest[] = [];
    const { actions, posted } = harness({
      modelCatalog: () => catalog,
      writeManifest: (_p, m) => { writes.push(m); },
    });
    await actions.save(
      {
        ...VALID,
        agentProvider: 'claude',
        defaultModel: 'claude-opus-5',
        defaultEffort: 'max',
        approaches: [],
      },
      'agents',
    );

    expect(writes).toHaveLength(1);
    expect(writes[0]!.defaultEffort).toBe('max');
    expect(posted.some((m) => m.type === 'saved')).toBe(true);
  });
});

describe('settings actions — built-in enable/disable', () => {
  it('enables a built-in absent from the manifest (writes the delta, not the body)', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h({ ...VALID, approaches: [] });
    await actions.setApproachEnabled('karst-graph-engineering', true);

    expect(writes).toHaveLength(1);
    expect(writes[0]!.approaches).toEqual([
      { id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: true },
    ]);
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });

  it('disables a built-in as the small tombstone with the packaged label', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions } = h({ ...VALID, approaches: [] });
    await actions.setApproachEnabled('karst-graph-engineering', false);

    expect(writes[0]!.approaches).toEqual([
      { id: 'karst-graph-engineering', label: 'Dynamic Graph', enabled: false },
    ]);
  });

  it('a tombstone for an id with no packaged definition and no prior entry is refused', async () => {
    const { writes, harness: h } = writeSpy();
    const { actions, posted } = h({ ...VALID, approaches: [] });
    await actions.setApproachEnabled('ghost-approach', false);

    expect(writes).toEqual([]);
    expect((posted.find((m) => m.type === 'error') as any).message).toMatch(/Unknown approach "ghost-approach"/);
  });
});

describe('settings actions — requestState', () => {
  it('requires the live model catalog dependency', () => {
    expect(MODEL_CATALOG_DEPENDENCY_IS_REQUIRED).toBe(true);
  });

  it('pushes state from loadState (the file), carrying its error', async () => {
    const { actions, posted } = harness({
      loadState: () => ({ manifest: VALID, error: 'portRange min > max' }),
    });
    await actions.requestState();
    const s = posted.find((m) => m.type === 'state');
    expect(s).toBeDefined();
    expect((s as any).state.manifest).toEqual(VALID);
    expect((s as any).state.error).toBe('portRange min > max');
  });

  it('carries installedIds from listInstalledIds', async () => {
    const { actions, posted } = harness({ listInstalledIds: () => ['a', 'b'] });
    await actions.requestState();
    const s = posted.find((m) => m.type === 'state');
    expect((s as any).state.installedIds).toEqual(['a', 'b']);
  });

  it('carries tokenConfigured from hasToken', async () => {
    const { actions, posted } = harness({ hasToken: async () => true });
    await actions.requestState();
    const s = posted.find((m) => m.type === 'state');
    expect((s as any).state.tokenConfigured).toBe(true);
  });

  it('carries the current host model catalog', async () => {
    const { actions, posted } = harness({ modelCatalog: () => REMOTE_MODELS });
    await actions.requestState();
    const s = posted.find((m) => m.type === 'state');
    expect((s as any).state.models).toEqual(REMOTE_MODELS);
  });

  it('reads the live catalog again for later action-driven state pushes', async () => {
    let catalog = REMOTE_MODELS;
    const { actions, posted } = harness({ modelCatalog: () => catalog });
    await actions.requestState();
    catalog = {
      ...REMOTE_MODELS,
      codex: [{ id: 'codex-later', label: 'Codex Later', providers: ['codex'] }],
    };

    await actions.createAgent('reviewer');

    const states = posted.filter((m) => m.type === 'state');
    expect(states).toHaveLength(2);
    expect((states[1] as any).state.models.codex).toEqual([
      { id: 'codex-later', label: 'Codex Later', providers: ['codex'] },
    ]);
  });
});

describe('settings actions — save carries installedIds', () => {
  it('re-pushed state includes installedIds', async () => {
    const { actions, posted } = harness({ listInstalledIds: () => ['x'] });
    await actions.save({ ...VALID, host: '0.0.0.0' });
    const s = posted.find((m) => m.type === 'state');
    expect((s as any).state.installedIds).toEqual(['x']);
  });
});

describe('settings actions — installApproach', () => {
  it('unknown id: posts error, does NOT call installer, rejects for the receipt', async () => {
    const { actions, posted, order } = harness();
    await expect(actions.installApproach('nope')).rejects.toThrow('Unknown approach "nope".');
    expect(order).not.toContain('install');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toMatch(/Unknown approach "nope"/);
  });

  it('known id: calls installer with resolved def, re-pushes state with installedIds', async () => {
    let calledWith: unknown;
    const { actions, posted, order } = harness({
      installApproach: async (def) => { calledWith = def; order.push('install'); },
      listInstalledIds: () => ['a'],
    });
    await actions.installApproach('a');
    expect(order).toContain('install');
    expect(calledWith).toEqual(APPROACH_A);
    const s = posted.find((m) => m.type === 'state');
    expect((s as any).state.installedIds).toEqual(['a']);
  });

  it('installer rejects: posts error, still re-pushes state, then rejects for the receipt', async () => {
    const { actions, posted } = harness({
      installApproach: async () => { throw new Error('boom'); },
    });
    await expect(actions.installApproach('a')).rejects.toThrow('boom');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('boom');
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });
});

// An npm-source install shells out `source.command` from the workspace's
// karst.yml (extension.ts's realRunCommand, shell:true). A cloned or shared repo
// therefore runs arbitrary shell on install — the confirm is the only thing
// between the manifest and the shell.
describe('settings actions — installApproach npm-source confirm', () => {
  const npmHarness = (overrides: Partial<SettingsActionsDeps> = {}) =>
    harness({ loadState: () => ({ manifest: NPM_MANIFEST, error: null }), ...overrides });

  it('prompts with the exact command string before installing', async () => {
    const seen: string[] = [];
    const { actions } = npmHarness({
      confirmInstallCommand: async (cmd) => { seen.push(cmd); return true; },
    });
    await actions.installApproach('gsd');
    expect(seen).toEqual(['npx get-shit-done init']);
  });

  it('declined: never reaches the installer', async () => {
    const { actions, order } = npmHarness({ confirmInstallCommand: async () => false });
    await actions.installApproach('gsd');
    expect(order).not.toContain('install');
  });

  it('declined: posts no error — a decline is a choice, not a failure', async () => {
    const { actions, posted } = npmHarness({ confirmInstallCommand: async () => false });
    await actions.installApproach('gsd');
    expect(posted.find((m) => m.type === 'error')).toBeUndefined();
  });

  it('confirmed: installs', async () => {
    const { actions, order } = npmHarness({ confirmInstallCommand: async () => true });
    await actions.installApproach('gsd');
    expect(order).toContain('install');
  });

  it('asks BEFORE running anything', async () => {
    const { actions, order } = npmHarness({
      confirmInstallCommand: async () => { order.push('confirm'); return true; },
    });
    await actions.installApproach('gsd');
    // Not just relative order: assert both ran. `indexOf` on an absent entry is
    // -1, which would satisfy a bare `toBeLessThan` while never prompting at all.
    expect(order).toContain('confirm');
    expect(order).toContain('install');
    expect(order.indexOf('confirm')).toBeLessThan(order.indexOf('install'));
  });

  it('non-npm source: installs with no prompt (nothing shells out)', async () => {
    let asked = false;
    const { actions, order } = harness({
      loadState: () => ({ manifest: { ...VALID, approaches: [APPROACH_SOURCED] }, error: null }),
      confirmInstallCommand: async () => { asked = true; return true; },
    });
    await actions.installApproach('rpi');
    expect(asked).toBe(false);
    expect(order).toContain('install');
  });

  /**
   * The mirror of uninstall's disable: `enabled` is slaved to installedness for
   * a SOURCED approach (`setApproachEnabled` already refuses to enable one that
   * is not installed), so a reinstall has to restore an entry that is actually
   * offerable again — otherwise uninstall→install does not converge and the
   * approach stays invisible in the picker (869eckp0x).
   */
  it('re-enables a sourced approach the previous uninstall disabled', async () => {
    let written: Manifest | undefined;
    const { actions, order } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [{ ...APPROACH_SOURCED, enabled: false }] },
        error: null,
      }),
      writeManifest: (_p, m) => { order.push('write'); written = m; },
      listInstalledIds: () => ['rpi'],
    });
    await actions.installApproach('rpi');
    expect(order).toEqual(['install', 'write', 'reload', 'change']);
    expect(written?.approaches?.find((a) => a.id === 'rpi')?.enabled).toBe(true);
  });

  it('an already-enabled approach is not rewritten on reinstall', async () => {
    const { actions, order } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [{ ...APPROACH_SOURCED, enabled: true }] },
        error: null,
      }),
      listInstalledIds: () => ['rpi'],
    });
    await actions.installApproach('rpi');
    expect(order).not.toContain('write');
  });

  /**
   * The permanent-warning case: a source that can NEVER produce a package (an
   * npm `collect: []`) fails identically on every attempt, so an entry left
   * enabled keeps being offered, keeps being picked, and keeps warning at
   * launch through any number of uninstall→install cycles (869eckp0x). Nothing
   * is on disk after the failure, so the flag follows disk down.
   */
  it('a failed install that left nothing on disk retires the entry', async () => {
    let written: Manifest | undefined;
    const { actions, posted } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [{ ...APPROACH_SOURCED, enabled: true }] },
        error: null,
      }),
      writeManifest: (_p, m) => { written = m; },
      installApproach: async () => { throw new Error('collected nothing installable'); },
      listInstalledIds: () => [],
    });
    await expect(actions.installApproach('rpi')).rejects.toThrow('collected nothing installable');
    expect((posted.find((m) => m.type === 'error') as any).message).toBe(
      'collected nothing installable',
    );
    expect(written?.approaches?.find((a) => a.id === 'rpi')?.enabled).toBe(false);
  });

  /**
   * A transient failure (an unreachable remote) leaves the previously installed
   * package untouched, so the entry is still legitimately enabled — the flag
   * follows DISK, never the attempt's outcome.
   */
  it('a failed install that left the package intact changes nothing', async () => {
    const { actions, order } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [{ ...APPROACH_SOURCED, enabled: true }] },
        error: null,
      }),
      installApproach: async () => { throw new Error('fetch failed'); },
      listInstalledIds: () => ['rpi'],
    });
    await expect(actions.installApproach('rpi')).rejects.toThrow('fetch failed');
    expect(order).not.toContain('write');
  });
});

describe('settings actions — uninstallApproach', () => {
  it('calls uninstaller with id, re-pushes state', async () => {
    let calledWith: string | undefined;
    const { actions, posted, order } = harness({
      uninstallApproach: (id) => { calledWith = id; order.push('uninstall'); return true; },
      listInstalledIds: () => [],
    });
    await actions.uninstallApproach('a');
    expect(order).toContain('uninstall');
    expect(calledWith).toBe('a');
    const s = posted.find((m) => m.type === 'state');
    expect((s as any).state.installedIds).toEqual([]);
  });

  /**
   * Uninstall owns three things, not one: the package directory, the manifest's
   * `enabled` flag for that approach, and every ticket reference to it. Leaving
   * the flag true reproduces exactly the state `setApproachEnabled` refuses to
   * create (enabled + not installed), and leaving the ticket references dangling
   * is what makes the launch warning outlive the uninstall (869eckp0x).
   */
  it('disables the approach in the manifest and clears its ticket references', async () => {
    let written: Manifest | undefined;
    let clearedId: string | undefined;
    const { actions, order } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [{ ...APPROACH_SOURCED, enabled: true }] },
        error: null,
      }),
      writeManifest: (_p, m) => { order.push('write'); written = m; },
      uninstallApproach: () => { order.push('uninstall'); return true; },
      clearApproachFromTickets: (id) => { clearedId = id; order.push('clearTickets'); return 3; },
      listInstalledIds: () => [],
    });
    await actions.uninstallApproach('rpi');
    expect(order).toEqual(['uninstall', 'clearTickets', 'write', 'reload', 'change']);
    expect(clearedId).toBe('rpi');
    expect(written?.approaches?.find((a) => a.id === 'rpi')?.enabled).toBe(false);
  });

  it('leaves every other approach entry untouched', async () => {
    let written: Manifest | undefined;
    const { actions } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [APPROACH_A, { ...APPROACH_SOURCED, enabled: true }] },
        error: null,
      }),
      writeManifest: (_p, m) => { written = m; },
      clearApproachFromTickets: () => 0,
    });
    await actions.uninstallApproach('rpi');
    expect(written?.approaches?.find((a) => a.id === 'a')).toEqual(APPROACH_A);
  });

  it('is idempotent — a repeat uninstall rewrites nothing', async () => {
    const { actions, order } = harness({
      loadState: () => ({
        manifest: { ...VALID, approaches: [{ ...APPROACH_SOURCED, enabled: false }] },
        error: null,
      }),
      uninstallApproach: () => { order.push('uninstall'); return false; },
      clearApproachFromTickets: () => 0,
      listInstalledIds: () => [],
    });
    await actions.uninstallApproach('rpi');
    expect(order).not.toContain('write');
  });

  /**
   * A manifest that does not parse is not ours to rewrite: overlaying an
   * `enabled` flag onto the empty fallback would erase the file. Files and
   * ticket references are still cleaned — those do not depend on the manifest.
   */
  it('never rewrites a manifest that failed to load', async () => {
    const { actions, order } = harness({
      loadState: () => ({ manifest: VALID, error: 'Invalid karst.yml: bad indent' }),
      uninstallApproach: () => { order.push('uninstall'); return true; },
      clearApproachFromTickets: () => { order.push('clearTickets'); return 1; },
    });
    await actions.uninstallApproach('rpi');
    expect(order).toContain('uninstall');
    expect(order).toContain('clearTickets');
    expect(order).not.toContain('write');
  });

  it('uninstaller throws: posts error and rejects for the receipt', async () => {
    const { actions, posted } = harness({
      uninstallApproach: () => { throw new Error('cannot remove'); },
    });
    await expect(actions.uninstallApproach('a')).rejects.toThrow('cannot remove');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('cannot remove');
  });
});

describe('settings actions — setToken', () => {
  it('calls setToken, reports the token flag alone', async () => {
    let hasTok = false;
    const { actions, posted, order } = harness({
      setToken: async () => { hasTok = true; order.push('setToken'); return true; },
      hasToken: async () => hasTok,
    });
    await actions.setToken();
    expect(order).toContain('setToken');
    expect(posted).toContainEqual({ type: 'token-state', configured: true });
  });

  // A full `state` push replaces the webview's draft with the manifest on disk.
  // Setting a token is the FIRST thing a user does while configuring ticketing,
  // long before Save — pushing state there silently reverted the provider they
  // had just picked (and any team id they had typed) to the saved manifest.
  it('does NOT push manifest state, so an unsaved draft survives', async () => {
    const { actions, posted } = harness({
      setToken: async () => true,
      hasToken: async () => true,
    });
    await actions.setToken();
    expect(posted.some((m) => m.type === 'state')).toBe(false);
  });

  it('setToken throws: posts error', async () => {
    const { actions, posted } = harness({
      setToken: async () => { throw new Error('keychain locked'); },
    });
    await actions.setToken();
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('keychain locked');
  });
});

describe('settings actions — setApproachEnabled', () => {
  it('writes a manifest whose approach has enabled:false, re-pushes state', async () => {
    const { actions, posted, order } = harness();
    await actions.setApproachEnabled('a', false);
    expect(order).toEqual(['write', 'reload', 'change']);
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });

  it('unknown id: posts error, does NOT write', async () => {
    const { actions, posted, order } = harness();
    await actions.setApproachEnabled('nope', false);
    expect(order).not.toContain('write');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toMatch(/Unknown approach "nope"/);
  });

  it('write throwing posts an error', async () => {
    const { actions, posted } = harness({
      writeManifest: () => { throw new Error('disk full'); },
    });
    await actions.setApproachEnabled('a', false);
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('disk full');
  });

  it('rejects enabling a SOURCED approach that is not installed', async () => {
    const { actions, posted, order } = harness({
      loadState: () => ({ manifest: { ...VALID, approaches: [APPROACH_SOURCED] }, error: null }),
      listInstalledIds: () => [],
    });
    await actions.setApproachEnabled('rpi', true);
    expect(order).not.toContain('write');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toMatch(/Install "rpi" before enabling it/);
  });

  it('allows enabling a BUILT-IN (sourceless) approach even when not installed', async () => {
    let written: Manifest | undefined;
    const { actions, order } = harness({
      writeManifest: (_p, m) => { written = m; order.push('write'); },
      listInstalledIds: () => [],
    });
    await actions.setApproachEnabled('a', true);
    expect(order).toEqual(['write', 'reload', 'change']);
    expect(written?.approaches?.find((a) => a.id === 'a')?.enabled).toBe(true);
  });

  it('still allows disabling a not-installed approach (cleanup path)', async () => {
    const { actions, order } = harness({ listInstalledIds: () => [] });
    await actions.setApproachEnabled('a', false);
    expect(order).toEqual(['write', 'reload', 'change']);
  });
});

describe('settings actions — setAgentEnabled', () => {
  it('writes agents.reviewer.enabled===false, re-pushes state', async () => {
    let written: Manifest | undefined;
    const { actions, posted, order } = harness({
      writeManifest: (_p, m) => { written = m; order.push('write'); },
    });
    await actions.setAgentEnabled('reviewer', false);
    expect(order).toEqual(['write', 'reload', 'change']);
    expect(written?.agents?.reviewer).toEqual({ role: 'reviewer', enabled: false });
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });

  it('preserves an existing agent def while flipping enabled', async () => {
    let current: Manifest = { ...VALID, agents: { reviewer: { role: 'reviewer', command: 'claude' } } };
    let written: Manifest | undefined;
    const { actions } = harness({
      loadState: () => ({ manifest: current, error: null }),
      writeManifest: (_p, m) => { written = m; current = m; },
    });
    await actions.setAgentEnabled('reviewer', true);
    expect(written?.agents?.reviewer).toEqual({ role: 'reviewer', command: 'claude', enabled: true });
  });

  it('write throwing posts an error', async () => {
    const { actions, posted } = harness({
      writeManifest: () => { throw new Error('disk full'); },
    });
    await actions.setAgentEnabled('reviewer', false);
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('disk full');
  });
});

describe('settings actions — saveAgentFile', () => {
  it('calls the dep with name and body, re-pushes state', async () => {
    let calledWith: [string, string] | undefined;
    const { actions, posted, order } = harness({
      saveAgentFile: (name, body) => { calledWith = [name, body]; order.push('saveAgentFile'); },
    });
    await actions.saveAgentFile('r', '# body');
    expect(order).toContain('saveAgentFile');
    expect(calledWith).toEqual(['r', '# body']);
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });

  it('dep throwing posts an error instead of crashing', async () => {
    const { actions, posted } = harness({
      saveAgentFile: () => { throw new Error('traversal rejected'); },
    });
    await actions.saveAgentFile('../evil', 'body');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('traversal rejected');
  });
});

describe('settings actions — deleteAgent', () => {
  it('calls the dep with name, re-pushes state', async () => {
    let calledWith: string | undefined;
    const { actions, posted, order } = harness({
      deleteAgent: (name) => { calledWith = name; order.push('deleteAgent'); },
    });
    await actions.deleteAgent('r');
    expect(order).toContain('deleteAgent');
    expect(calledWith).toBe('r');
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });

  it('dep throwing posts an error instead of crashing', async () => {
    const { actions, posted } = harness({
      deleteAgent: () => { throw new Error('boom'); },
    });
    await actions.deleteAgent('r');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('boom');
  });
});

describe('settings actions — createAgent', () => {
  it('calls writeAgentFile (via createAgent dep) with a non-empty template', async () => {
    let calledWith: string | undefined;
    const { actions, posted, order } = harness({
      createAgent: (name) => { calledWith = name; order.push('createAgent'); },
    });
    await actions.createAgent('r');
    expect(order).toContain('createAgent');
    expect(calledWith).toBe('r');
    expect(posted.some((m) => m.type === 'state')).toBe(true);
  });

  it('dep throwing posts an error instead of crashing', async () => {
    const { actions, posted } = harness({
      createAgent: () => { throw new Error('boom'); },
    });
    await actions.createAgent('r');
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('boom');
  });
});

describe('settings actions — clearToken', () => {
  it('calls clearToken, reports the token flag alone', async () => {
    let hasTok = true;
    const { actions, posted, order } = harness({
      clearToken: async () => { hasTok = false; order.push('clearToken'); },
      hasToken: async () => hasTok,
    });
    await actions.clearToken();
    expect(order).toContain('clearToken');
    expect(posted).toContainEqual({ type: 'token-state', configured: false });
  });

  /** Same draft-preservation rule as setToken. */
  it('does NOT push manifest state, so an unsaved draft survives', async () => {
    const { actions, posted } = harness({
      clearToken: async () => { },
      hasToken: async () => false,
    });
    await actions.clearToken();
    expect(posted.some((m) => m.type === 'state')).toBe(false);
  });

  it('clearToken throws: posts error', async () => {
    const { actions, posted } = harness({
      clearToken: async () => { throw new Error('boom'); },
    });
    await actions.clearToken();
    const e = posted.find((m) => m.type === 'error');
    expect((e as any).message).toBe('boom');
  });
});

describe('settings actions — getApproachCommandBody', () => {
  it('posts a command body for a native command', async () => {
    const { actions, posted } = harness({
      readApproachCommandBody: (id, cmd) => `# ${cmd}\nbody-of-${id}`,
    });
    await actions.getApproachCommandBody('rpi', '/rpi:research');
    expect(posted).toContainEqual({
      type: 'approach-command-body', approachId: 'rpi', command: '/rpi:research', body: '# /rpi:research\nbody-of-rpi',
    });
  });

  it('posts an error (never throws) when a command body cannot be read', async () => {
    const { actions, posted } = harness({
      readApproachCommandBody: () => { throw new Error('no such command'); },
    });
    await actions.getApproachCommandBody('rpi', '/rpi:nope');
    expect(posted.some((m) => m.type === 'error')).toBe(true);
  });
});

describe('fetchTicketStatuses', () => {
  it('posts the provider status names', async () => {
    const { actions, posted } = harness({
      makeProvider: () => ({
        async updateStatus() { },
        async listStatuses() {
          return ['to do', 'in review'];
        },
      }),
    });

    await actions.fetchTicketStatuses('42');

    expect(posted).toContainEqual({
      type: 'ticket-statuses',
      statuses: ['to do', 'in review'],
    });
  });

  it('builds the provider from the draft ids, so Refresh works before Save', async () => {
    const seen: TicketingConfig[] = [];
    const { actions } = harness({
      makeProvider: (config: TicketingConfig): TicketingProvider => {
        seen.push(config);
        return { async updateStatus() { }, async listStatuses() { return []; } };
      },
    });

    await actions.fetchTicketStatuses('99', '9001');

    expect(seen).toEqual([{ provider: 'clickup', listId: '99', teamId: '9001' }]);
  });

  it('posts a status-scoped error, not a panel-level one, when the fetch fails', async () => {
    const { actions, posted } = harness({
      makeProvider: () => ({
        async updateStatus() { },
        async listStatuses(): Promise<string[]> {
          throw new Error('ClickUp: GET /list/42 returned 401');
        },
      }),
    });

    await actions.fetchTicketStatuses('42');

    expect(posted).toContainEqual({
      type: 'ticket-statuses-error',
      message: 'ClickUp: GET /list/42 returned 401',
    });
    expect(posted.some((m) => m.type === 'error')).toBe(false);
  });

  it('reports a provider that cannot list statuses', async () => {
    const { actions, posted } = harness({
      makeProvider: () => ({ async updateStatus() { } }),
    });

    await actions.fetchTicketStatuses('42');

    expect(posted).toContainEqual({
      type: 'ticket-statuses-error',
      message: 'This provider cannot list statuses.',
    });
  });
});

describe('fetchTicketLists', () => {
  it('posts the fetched lists', async () => {
    const { actions, posted } = harness({
      makeProvider: () => ({
        async updateStatus() { },
        async listLists() { return [{ id: '101', name: 'Backlog', space: 'Eng' }]; },
      }),
    });
    await actions.fetchTicketLists('9001');
    expect(posted).toContainEqual({ type: 'ticket-lists', lists: [{ id: '101', name: 'Backlog', space: 'Eng' }] });
  });
  it('posts a list-scoped error on failure, not a panel error', async () => {
    const { actions, posted } = harness({
      makeProvider: () => ({
        async updateStatus() { },
        async listLists(): Promise<never> { throw new Error('ClickUp: GET /team/9001/space returned 401'); },
      }),
    });
    await actions.fetchTicketLists('9001');
    expect(posted).toContainEqual({ type: 'ticket-lists-error', message: 'ClickUp: GET /team/9001/space returned 401' });
    expect(posted.some((m) => m.type === 'error')).toBe(false);
  });
  it('reports a provider that cannot list lists', async () => {
    const { actions, posted } = harness({ makeProvider: () => ({ async updateStatus() { } }) });
    await actions.fetchTicketLists('9001');
    expect(posted).toContainEqual({ type: 'ticket-lists-error', message: 'This provider cannot list lists.' });
  });
});

describe('settings actions — openManifest', () => {
  it('delegates to the injected opener', async () => {
    const { actions, order } = harness();
    await actions.openManifest();
    expect(order).toEqual(['openManifest']);
  });

  it('posts a panel error when the opener rejects', async () => {
    const { actions, posted } = harness({
      openManifest: async () => { throw new Error('no active editor'); },
    });
    await actions.openManifest();
    expect(posted).toContainEqual({ type: 'error', message: 'no active editor' });
  });
});

describe('settings actions — setQuota (Q4-SAVE)', () => {
  it('writes the patched threshold at once, then acks with the patch', async () => {
    let written: Manifest | undefined;
    const { actions, order, posted } = harness({
      writeManifest: (_p, m) => { written = m; },
    });
    await actions.setQuota({ warnThresholdPct: 90 });
    expect(written?.quota).toEqual({ warnThresholdPct: 90 });
    // The same write pipeline every out-of-band setting uses: reload, refresh
    // the sidebar/dashboard, and push state so the webview's baseline agrees.
    expect(order).toEqual(['reload', 'change']);
    expect(posted.some((m) => m.type === 'state')).toBe(true);
    expect(posted).toContainEqual({ type: 'quota-saved', patch: { warnThresholdPct: 90 } });
  });

  it('keeps the other quota keys and re-fills the validator default on null', async () => {
    let written: Manifest | undefined;
    const { actions } = harness({
      loadState: () => ({
        manifest: { ...VALID, quota: { warnThresholdPct: 90, claudeGlobalStatusline: true } },
        error: null,
      }),
      writeManifest: (_p, m) => { written = m; },
    });
    await actions.setQuota({ warnThresholdPct: null });
    // `warnThresholdPct` is required by `QuotaConfig`, so deleting it means
    // "back to the validator's default", not "absent from the file".
    expect(written?.quota).toEqual({ warnThresholdPct: 80, claudeGlobalStatusline: true });
  });

  it('patches the two opt-ins without touching the threshold', async () => {
    let written: Manifest | undefined;
    const { actions } = harness({
      loadState: () => ({ manifest: { ...VALID, quota: { warnThresholdPct: 70 } }, error: null }),
      writeManifest: (_p, m) => { written = m; },
    });
    await actions.setQuota({ claudeOauthUsageApi: true });
    expect(written?.quota).toEqual({ warnThresholdPct: 70, claudeOauthUsageApi: true });
  });

  it('pushes the newest manifest when two out-of-band writes overlap', async () => {
    const releases: Array<() => void> = [];
    let current: Manifest = { ...VALID };
    const { actions, posted } = harness({
      loadState: () => ({ manifest: current, error: null }),
      writeManifest: (_p, m) => { current = m; },
      hasToken: () => new Promise<boolean>((resolve) => releases.push(() => resolve(false))),
    });
    const first = actions.setQuota({ warnThresholdPct: 70 });
    const second = actions.setQuota({ claudeOauthUsageApi: true });
    // The SECOND write's token read resolves first; the first (older) push then
    // lands last. It must read the manifest after its await, not the snapshot
    // from before it.
    releases[1]!();
    await second;
    releases[0]!();
    await first;
    const states = posted.filter((m) => m.type === 'state') as Array<{
      state: { manifest: Manifest };
    }>;
    expect(states.at(-1)!.state.manifest.quota).toMatchObject({
      warnThresholdPct: 70,
      claudeOauthUsageApi: true,
    });
  });

  it('posts an error, rejects for the receipt, and writes nothing when the merged block is invalid', async () => {
    let written: Manifest | undefined;
    const { actions, order, posted } = harness({
      writeManifest: (_p, m) => { written = m; },
    });
    // The rejection is what makes reportAction send ok:false, so the control
    // settles failed rather than claiming "Saved" (UI-R15).
    await expect(actions.setQuota({ warnThresholdPct: 150 })).rejects.toThrow();
    expect(written).toBeUndefined();
    expect(order).toEqual([]);
    expect(posted.some((m) => m.type === 'quota-saved')).toBe(false);
    expect(posted.some((m) => m.type === 'error')).toBe(true);
  });
});

describe('settings actions — manifest writers refuse an unreadable karst.yml', () => {
  const broken = (order: string[] = []) => harness({
    loadState: () => ({ manifest: VALID, error: 'Invalid karst.yml: bad indent' }),
    writeManifest: () => { order.push('write'); },
  });

  it('setQuota: no write, one error, rejects so the receipt fails', async () => {
    const order: string[] = [];
    const { actions, posted } = broken(order);
    await expect(actions.setQuota({ claudeGlobalStatusline: true })).rejects.toThrow(/errors on disk/);
    expect(order).not.toContain('write');
    expect(posted.filter((m) => m.type === 'error')).toHaveLength(1);
    expect(posted.some((m) => m.type === 'quota-saved')).toBe(false);
  });

  it('setApproachEnabled: no write, one error, rejects', async () => {
    const order: string[] = [];
    const { actions, posted } = broken(order);
    await expect(actions.setApproachEnabled('a', false)).rejects.toThrow(/errors on disk/);
    expect(order).not.toContain('write');
    expect(posted.filter((m) => m.type === 'error')).toHaveLength(1);
  });

  it('setAgentEnabled: no write, one error, rejects', async () => {
    const order: string[] = [];
    const { actions, posted } = broken(order);
    await expect(actions.setAgentEnabled('reviewer', false)).rejects.toThrow(/errors on disk/);
    expect(order).not.toContain('write');
    expect(posted.filter((m) => m.type === 'error')).toHaveLength(1);
  });
});

describe('settings actions — openQuota (US-30-QC)', () => {
  it('delegates to the injected opener', async () => {
    const { actions, order } = harness();
    await actions.openQuota();
    expect(order).toEqual(['openQuota']);
  });

  it('posts a panel error when the opener rejects', async () => {
    const { actions, posted } = harness({
      openQuota: async () => { throw new Error('usage panel unavailable'); },
    });
    await actions.openQuota();
    expect(posted).toContainEqual({ type: 'error', message: 'usage panel unavailable' });
  });
});

describe('settings actions — resolvePendingOutputs', () => {
  const accepted = [{ glob: 'docs/out/**', kind: 'plan' as const }];

  it('an accept writes outputs to the manifest, then clears the pending list', async () => {
    const { actions, order, posted } = harness({
      readPendingOutputs: () => ({ a: accepted }),
    });
    await actions.resolvePendingOutputs('a', accepted);
    expect(order).toEqual(['write', 'reload', 'change', 'clearPending:a']);
    expect(posted.find((m) => m.type === 'state')).toBeDefined();
  });

  it('writes the accepted outputs onto the approach entry', async () => {
    let written: Manifest | undefined;
    const { actions } = harness({ writeManifest: (_p, m) => { written = m; } });
    await actions.resolvePendingOutputs('a', accepted);
    expect(written?.approaches?.find((x) => x.id === 'a')?.outputs).toEqual(accepted);
  });

  it('a reject (nothing accepted) clears pending and never writes karst.yml', async () => {
    const { actions, order } = harness();
    await actions.resolvePendingOutputs('a', []);
    expect(order).toEqual(['clearPending:a']);
  });

  it('an invalid accepted glob errors and leaves the pending list in place', async () => {
    const { actions, order, posted } = harness();
    await actions.resolvePendingOutputs('a', [{ glob: '../x/**', kind: 'plan' }]);
    expect(order).toEqual([]);
    expect(posted).toContainEqual(expect.objectContaining({ type: 'error' }));
  });

  it('refuses while the manifest on disk is invalid', async () => {
    const { actions, order, posted } = harness({
      loadState: () => ({ manifest: VALID, error: 'broken' }),
    });
    await actions.resolvePendingOutputs('a', accepted);
    expect(order).toEqual([]);
    expect(posted).toContainEqual({ type: 'error', message: 'broken' });
  });
});
