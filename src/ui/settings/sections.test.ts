import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import {
  SETTINGS_SECTIONS,
  SECTION_FIELDS,
  SECTION_LABELS,
  isSettingsSection,
  mergeSection,
  normalizeSection,
} from './sections.js';
import type { Manifest } from '../../manifest/types.js';
import { fullPreset, manifest as buildManifest, runnableRepo, slot } from '../../manifest/fixtures.js';

const BASE: Manifest = buildManifest(
  { api: runnableRepo({ ports: [slot('port', 'PORT', 3000)] }, { repoPath: '../api', signals: [] }) },
  {
    host: 'localhost',
    portRange: [4000, 4999],
    baselineBranch: 'main',
    approaches: [{ id: 'a', label: 'A' }],
    agents: {},
    worktreePathDisplay: 'relative',
    ticketing: { provider: 'manual' },
    conventions: { branchName: 'karst/{slug}' },
  },
);

describe('settings copy — Karst is capitalised (SET-11)', () => {
  it('writes Karst, never lowercase karst, in the section JSX prose', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), 'app', 'sections');
    const offenders: string[] = [];
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.tsx') && !f.endsWith('.test.tsx'))) {
      const source = readFileSync(join(dir, file), 'utf8')
        // Comments and module specifiers are not user-facing prose.
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/\bfrom\s+['"][^'"]+['"]/g, '')
        .replace(/\bimport\s+['"][^'"]+['"]/g, '')
        .replace(/https?:\/\/\S+/g, '')
        // The file names, paths and identifier fragments SET-11 keeps lowercase.
        .replace(/\.?karst\//g, '')
        .replace(/karst\.yml/g, '')
        .replace(/karst-/g, '');
      source.split('\n').forEach((line, index) => {
        if (/\bkarst\b/.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('settings sections — vocabulary', () => {
  it('gives every section a label', () => {
    for (const section of SETTINGS_SECTIONS) {
      expect(SECTION_LABELS[section]).toBeTruthy();
    }
  });

  it('assigns every editable manifest field to exactly one section', () => {
    const seen = new Set<string>();
    for (const section of SETTINGS_SECTIONS) {
      for (const field of SECTION_FIELDS[section]) {
        expect(seen.has(field), `${field} claimed twice`).toBe(false);
        seen.add(field);
      }
    }
    // Every field the settings page can edit must be owned, or a tab-scoped Save
    // would silently drop it.
    expect([...seen].sort()).toEqual(
      [
        'activeAgentPreset',
        'agentBackends',
        'agentPresets',
        'agentProvider',
        'agents',
        'approaches',
        'archiveDoneAfterDays',
        'archivePlanningAfterDays',
        'autopilot',
        'baselineBranch',
        'closeDoneTerminalsWithTicket',
        'conventions',
        'debug',
        'defaultAgentPreset',
        'defaultEffort',
        'defaultModel',
        'diffsInSourceControl',
        'host',
        'portRange',
        'processes',
        'remotes',
        'repositories',
        'review',
        'skillPacks',
        'stopServersOnDone',
        'subtasks',
        'terminalNameTemplate',
        'ticketLabelTemplate',
        'ticketing',
        'uat',
        'worktreePathDisplay',
      ].sort(),
    );
  });

  it('owns the agent identity fields on the one Agents page, not General', () => {
    expect(SECTION_FIELDS.agents).toEqual(
      expect.arrayContaining(['agentProvider', 'defaultModel', 'defaultEffort', 'processes', 'agentPresets', 'activeAgentPreset', 'defaultAgentPreset', 'agents', 'remotes']),
    );
    expect(SECTION_FIELDS.general).not.toContain('agentProvider');
    expect((SETTINGS_SECTIONS as readonly string[]).includes('presets')).toBe(false);
  });

  it('claims `quota` in no section: it is written out of band (Q4-SAVE)', () => {
    // If a section claimed quota, its tab-scoped Save would overlay the stale
    // draft block and could revert a just-written set-quota value on disk.
    for (const section of SETTINGS_SECTIONS) expect(SECTION_FIELDS[section]).not.toContain('quota');
  });

  it('redirects the retired presets section to agents', () => {
    expect(normalizeSection('presets')).toBe('agents');
    expect(normalizeSection('agents')).toBe('agents');
    expect(normalizeSection('constructor')).toBeUndefined();
    expect(normalizeSection(undefined)).toBeUndefined();
  });

  it('narrows an untrusted section name', () => {
    expect(isSettingsSection('general')).toBe(true);
    expect(isSettingsSection('constructor')).toBe(false);
    expect(isSettingsSection(undefined)).toBe(false);
    expect(isSettingsSection(7)).toBe(false);
  });
});

describe('settings sections — mergeSection', () => {
  it('takes only the named section from the incoming draft', () => {
    const incoming: Manifest = {
      ...BASE,
      host: '0.0.0.0', // general — kept
      baselineBranch: 'develop', // general — kept
      repositories: {}, // services — must NOT be taken
      conventions: { branchName: 'other/{slug}' }, // git — must NOT be taken
    };
    const merged = mergeSection(BASE, incoming, 'general');

    expect(merged.host).toBe('0.0.0.0');
    expect(merged.baselineBranch).toBe('develop');
    expect(merged.repositories).toEqual(BASE.repositories);
    expect(merged.conventions).toEqual(BASE.conventions);
  });

  it('removes a section field the draft cleared', () => {
    const withTemplate: Manifest = { ...BASE, ticketLabelTemplate: '{key}' };
    const { ticketLabelTemplate: _dropped, ...cleared } = withTemplate;
    const merged = mergeSection(withTemplate, cleared as Manifest, 'general');

    expect('ticketLabelTemplate' in merged).toBe(false);
  });

  it('preserves fields the general tab does not own (uat, id)', () => {
    const base: Manifest = {
      ...BASE,
      id: 'karst',
      uat: {
        maxFixAttempts: 2,
        stallTimeoutMinutes: 60,
        env: {},
        secrets: [],
        passthrough: [],
        origins: [],
        repositories: {},
      },
    };
    const merged = mergeSection(base, { ...BASE, host: '0.0.0.0' }, 'general');

    expect(merged.id).toBe('karst');
    expect(merged.uat).toEqual(base.uat);
  });

  it('a presets save takes the draft agentPresets and the active selection', () => {
    const base: Manifest = {
      ...BASE,
      agentPresets: { fast: fullPreset('opencode', 'opencode-go/deepseek-v4-flash') },
      defaultAgentPreset: 'fast',
    };
    const incoming: Manifest = {
      ...base,
      agentPresets: { deep: fullPreset('claude', 'claude-sonnet-5') },
      activeAgentPreset: 'deep',
    };
    const merged = mergeSection(base, incoming, 'agents');

    // agentPresets is CLAIMED by the presets tab (the editor writes it), so a
    // Presets Save writes the draft's map — not the baseline's — and the
    // selection travels with it, still under the legacy `defaultAgentPreset`
    // the file already carried until this tab renames it on write.
    expect(merged.agentPresets).toEqual(incoming.agentPresets);
    expect(merged.activeAgentPreset).toBe('deep');
    expect(merged.defaultAgentPreset).toBe('fast');
    // The Agents page owns no General field, so a General field is untouched.
    expect(merged.host).toBe(BASE.host);

    // The editor deletes the key when the last preset goes, and an absent field
    // means "cleared" — the baseline's map must not be carried forward.
    const { agentPresets: _cleared, ...without } = incoming;
    expect(mergeSection(base, without as Manifest, 'agents').agentPresets).toBeUndefined();
  });

  it('a quality save leaves every other section untouched', () => {
    const incoming: Manifest = {
      ...BASE,
      uat: {
        maxFixAttempts: 9,
        stallTimeoutMinutes: 60,
        env: {},
        secrets: [],
        passthrough: [],
        origins: [],
        repositories: {},
      },
      host: 'evil',
    };
    const merged = mergeSection(BASE, incoming, 'quality');

    expect(merged.uat?.maxFixAttempts).toBe(9);
    expect(merged.host).toBe(BASE.host);
  });

  it('an agents save carries processes and leaves quality untouched', () => {
    const incoming: Manifest = {
      ...BASE,
      agents: {},
      processes: { uatTester: { provider: 'codex', enabled: true } },
      uat: {
        maxFixAttempts: 9,
        stallTimeoutMinutes: 60,
        env: {},
        secrets: [],
        passthrough: [],
        origins: [],
        repositories: {},
      },
    };
    const merged = mergeSection(BASE, incoming, 'agents');

    expect(merged.processes).toEqual(incoming.processes);
    // Quality is not the agents tab's business: a stale draft must not drag it in.
    expect(merged.uat).toBeUndefined();
    expect(merged.host).toBe(BASE.host);
  });

  it('an agents save keeps an edited remotes map (D825, D553)', () => {
    const remotes: Manifest['remotes'] = {
      devbox: {
        host: 'devbox.internal',
        user: 'dev',
        port: 2222,
        keyPath: '~/.ssh/id_ed25519',
        mode: 'direct',
        remoteDir: '/home/dev/karst',
        allowHostServices: false,
      },
    };
    const incoming: Manifest = { ...BASE, remotes };
    expect(mergeSection(BASE, incoming, 'agents').remotes).toEqual(remotes);
  });

  it('never mutates either input', () => {
    const baseCopy = JSON.parse(JSON.stringify(BASE));
    const incoming: Manifest = { ...BASE, host: '0.0.0.0' };
    const incomingCopy = JSON.parse(JSON.stringify(incoming));
    mergeSection(BASE, incoming, 'general');

    expect(BASE).toEqual(baseCopy);
    expect(incoming).toEqual(incomingCopy);
  });
});
