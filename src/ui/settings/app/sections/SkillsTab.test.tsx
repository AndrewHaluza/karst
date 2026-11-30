/**
 * COMPONENT-mode tests for the Agents › Skills tab (T1430, D844).
 *
 * Proves the prototype's region order (`@ui:UI-R39`), the per-role chip edit in
 * the draft (add, remove, last-role delete), the unavailable state that keeps
 * the chips usable, the read-only built-ins, and the Approaches switch.
 *
 * `BUNDLED_SKILL_PACKS` is empty in this version, so the tab is seeded with
 * `SkillPackView`s directly — exactly what the host will push once a pack lands.
 */
// @vitest-environment jsdom
import { act } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Manifest } from '../../../../manifest/types.js';
import { AnnouncerProvider } from '../primitives/LiveRegion.js';
import { SettingsAppProvider, useSettingsApp } from '../SettingsAppContext.js';
import { createTestBridge } from '../testBridge.js';
import { FIXTURE_MANIFEST } from '../testFixtures.js';
import { buildSettingsState, type SettingsState, type SkillPackView } from '../../state.js';
import { AppProbe, readProbe } from './AppProbe.js';
import { SkillsTab } from './SkillsTab.js';
import { AgentsSection } from './AgentsSection.js';
import { AppShell } from './AppShell.js';

afterEach(cleanup);

const BROWSER: SkillPackView = {
  id: 'karst-browser',
  label: 'Browser control',
  description: 'Opens the ticket’s running app in an isolated Chrome.',
  roles: ['implementation', 'uatTester'],
  available: { ok: true },
};

const BROWSER_UNAVAILABLE: SkillPackView = {
  ...BROWSER,
  available: { ok: false, reason: 'Chrome not found. Install Google Chrome or Chromium.' },
};

const SECOND: SkillPackView = {
  id: 'karst-second',
  label: 'Second pack',
  description: 'A second bundled pack.',
  roles: ['uatTester'],
  available: { ok: true },
};

/** The host push with the given views; `undefined` omits the field (a hand-written fixture). */
function stateWith(
  packs: readonly SkillPackView[] | undefined,
  manifest: Manifest = FIXTURE_MANIFEST as unknown as Manifest,
): SettingsState {
  const base = buildSettingsState(
    manifest,
    null,
    [],
    true,
    ['claude'],
    [],
    {},
    undefined,
    '/repo/karst.yml',
  );
  if (packs !== undefined) return { ...base, skillPacks: packs };
  const absent = { ...base } as Record<string, unknown>;
  delete absent.skillPacks;
  return absent as unknown as SettingsState;
}

function SectionProbe() {
  const { section } = useSettingsApp();
  return <span data-probe="section" data-section={section} />;
}

function mount(packs: readonly SkillPackView[] | undefined, manifest?: Manifest) {
  const bridge = createTestBridge();
  const view = render(
    <AnnouncerProvider>
      <SettingsAppProvider bridge={bridge} initialSection="agents">
        <SkillsTab />
        <AppProbe />
        <SectionProbe />
      </SettingsAppProvider>
    </AnnouncerProvider>,
  );
  act(() => bridge.push({ type: 'state', state: stateWith(packs, manifest) }));
  return {
    bridge,
    probe: () => readProbe(view.baseElement),
    section: () => document.querySelector('[data-probe="section"]')?.getAttribute('data-section'),
  };
}

const rolesGroup = (label: string): HTMLElement => screen.getByRole('group', { name: `Roles for ${label}` });
const roleChip = (label: string, role: string): HTMLElement =>
  within(rolesGroup(label)).getByRole('button', { name: role });

describe('SkillsTab — regions and copy', () => {
  it('renders the prototype regions in order', () => {
    mount([BROWSER]);
    const regions = Array.from(document.querySelectorAll('[data-region]')).map((el) => el.getAttribute('data-region'));
    expect(regions).toEqual(['skills-packs', 'skills-builtin', 'skills-approaches']);
  });

  it('shows a row per pack with its label, id, description and availability', () => {
    mount([BROWSER, SECOND]);
    expect(document.querySelectorAll('[data-skill-pack]')).toHaveLength(2);
    expect(screen.getByText('Browser control')).toBeTruthy();
    expect(screen.getByText('karst-browser')).toBeTruthy();
    expect(screen.getByText('Opens the ticket’s running app in an isolated Chrome.')).toBeTruthy();
    expect(screen.getAllByText('Available')).toHaveLength(2);
    // One chip per role, UAT tester first as the prototype orders them, all off on a clean manifest.
    expect(
      within(rolesGroup('Browser control')).getAllByRole('button').map((button) => button.textContent),
    ).toEqual(['UAT tester', 'Ticket session']);
    expect(roleChip('Browser control', 'UAT tester').getAttribute('aria-pressed')).toBe('false');
  });

  it('lists no packs as a muted line', () => {
    mount([]);
    expect(screen.getByText('No skill packs in this version.')).toBeTruthy();
    expect(document.querySelectorAll('[data-skill-pack]')).toHaveLength(0);
  });

  it('treats an absent skillPacks field as an empty list', () => {
    mount(undefined);
    expect(screen.getByText('No skill packs in this version.')).toBeTruthy();
    expect(document.querySelectorAll('[data-region="skills-packs"]')).toHaveLength(1);
  });

  it('lists the built-ins read-only, each marked Always on', () => {
    mount([BROWSER]);
    expect(screen.getByText('Dynamic Graph engineering')).toBeTruthy();
    expect(screen.getByText('Session commands')).toBeTruthy();
    expect(screen.getAllByText('Always on')).toHaveLength(2);
    expect(screen.getByText(/graph-planner, graph-node/)).toBeTruthy();
    expect(screen.getByText(/karst-test, karst-start-task, karst-resume, karst-fix, karst-resolve-conflict/)).toBeTruthy();
  });
});

describe('SkillsTab — the role chips edit the draft', () => {
  it('adds a role, then deletes the key when the last role is removed', () => {
    const { probe } = mount([BROWSER]);
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    expect((probe().draft as Manifest).skillPacks).toEqual({ 'karst-browser': { roles: ['uatTester'] } });
    expect(roleChip('Browser control', 'UAT tester').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    expect('skillPacks' in (probe().draft as Manifest)).toBe(false);
    expect(roleChip('Browser control', 'UAT tester').getAttribute('aria-pressed')).toBe('false');
  });

  it('keeps the canonical role order when both chips are on', () => {
    const { probe } = mount([BROWSER]);
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    fireEvent.click(roleChip('Browser control', 'Ticket session'));
    expect((probe().draft as Manifest).skillPacks).toEqual({
      'karst-browser': { roles: ['implementation', 'uatTester'] },
    });
  });

  it('keeps another pack when one pack’s last role goes', () => {
    const { probe } = mount([BROWSER, SECOND]);
    fireEvent.click(roleChip('Second pack', 'UAT tester'));
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    expect((probe().draft as Manifest).skillPacks).toEqual({
      'karst-browser': { roles: ['uatTester'] },
      'karst-second': { roles: ['uatTester'] },
    });
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    expect((probe().draft as Manifest).skillPacks).toEqual({ 'karst-second': { roles: ['uatTester'] } });
  });

  it('keeps the chips usable on an unavailable pack, and says why', () => {
    const { probe } = mount([BROWSER_UNAVAILABLE]);
    expect(screen.getByText('Unavailable — Chrome not found. Install Google Chrome or Chromium.')).toBeTruthy();
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    expect((probe().draft as Manifest).skillPacks).toEqual({ 'karst-browser': { roles: ['uatTester'] } });
  });
});

describe('SkillsTab — approaches', () => {
  it('names the enabled approach ids and opens the Approaches section', () => {
    const { section } = mount([BROWSER]);
    expect(screen.getByText('tdd')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open Approaches' }));
    expect(section()).toBe('approaches');
  });

  it('lists only enabled approaches and says so when none is', () => {
    const manifest = {
      ...FIXTURE_MANIFEST,
      approaches: [
        { id: 'tdd', label: 'TDD', recommended: true },
        { id: 'off', label: 'Off', enabled: false },
      ],
    } as Manifest;
    mount([BROWSER], manifest);
    const names = (): string | null =>
      document.querySelector('[data-region="skills-approaches"] .skills-name')?.textContent ?? null;
    expect(names()).toBe('tdd');

    cleanup();
    mount([BROWSER], { ...FIXTURE_MANIFEST, approaches: [] } as Manifest);
    expect(names()).toBe('No approaches enabled');
  });
});

describe('SkillsTab — Save through the Agents toolbar', () => {
  function mountShell() {
    window.location.hash = '#agents/skills';
    const bridge = createTestBridge();
    render(
      <AnnouncerProvider>
        <SettingsAppProvider bridge={bridge} initialSection="agents">
          <AppShell>
            <AgentsSection />
          </AppShell>
        </SettingsAppProvider>
      </AnnouncerProvider>,
    );
    act(() => bridge.push({ type: 'state', state: stateWith([BROWSER]) }));
    return { bridge };
  }

  it('writes skillPacks with the Agents section, and Save is on screen here', () => {
    const { bridge } = mountShell();

    const save = document.querySelector('#saveBtn') as HTMLButtonElement | null;
    expect(save, 'Save is visible on Skills').not.toBeNull();
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    expect(save!.disabled).toBe(false);
    fireEvent.click(save!);

    const message = bridge.last('save') as { section?: string; manifest?: Manifest } | undefined;
    expect(message?.section).toBe('agents');
    expect(message?.manifest?.skillPacks).toEqual({ 'karst-browser': { roles: ['uatTester'] } });
    window.location.hash = '';
  });

  it('blocks a Settings-section switch while a Skills edit is unsaved', () => {
    mountShell();
    fireEvent.click(roleChip('Browser control', 'UAT tester'));
    const nav = screen.getByRole('navigation', { name: 'Settings sections' });
    fireEvent.click(within(nav).getByRole('button', { name: 'General' }));
    expect(screen.getByText(/You have unsaved changes on Agents/)).toBeTruthy();
    window.location.hash = '';
  });
});
