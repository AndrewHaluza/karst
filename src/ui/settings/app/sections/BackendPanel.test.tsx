/**
 * COMPONENT-mode tests for the Sandbox tab (SET-46..48).
 *
 * The rows name the core by its display name and mark, the segments read
 * Host / sbx / Docker, the readiness of the SELECTED backend sits in its own
 * row, and arrow keys move both the choice and the focus through the shared
 * segmented-control primitive.
 */
// @vitest-environment jsdom
import { act } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Manifest, RemoteDef } from '../../../../manifest/types.js';
import { AnnouncerProvider } from '../primitives/LiveRegion.js';
import { SettingsAppProvider, useSettingsApp } from '../SettingsAppContext.js';
import { createTestBridge, type TestBridge } from '../testBridge.js';
import { FIXTURE_MANIFEST } from '../testFixtures.js';
import { buildSettingsState } from '../../state.js';
import { BackendPanel } from './BackendPanel.js';

afterEach(() => {
  cleanup();
  delete (globalThis as unknown as Record<string, unknown>).agentIconInto;
});

const BASE = { ...FIXTURE_MANIFEST } as unknown as Manifest;

function DraftReader() {
  const { state } = useSettingsApp();
  return <span data-testid="draft-backends">{JSON.stringify(state.draft.agentBackends ?? null)}</span>;
}

function mount(manifest: Manifest = BASE): TestBridge {
  const bridge = createTestBridge();
  render(
    <AnnouncerProvider>
      <SettingsAppProvider bridge={bridge} initialSection="agents">
        <BackendPanel />
        <DraftReader />
      </SettingsAppProvider>
    </AnnouncerProvider>,
  );
  act(() =>
    bridge.push({
      type: 'state',
      state: buildSettingsState(manifest, null, [], true, ['claude'], [], {}, undefined, '/repo/karst.yml'),
    }),
  );
  return bridge;
}

const row = (core: string): HTMLElement => screen.getByTestId(`backend-row-${core}`);
const radio = (core: string, name: string): HTMLButtonElement =>
  within(row(core)).getByRole('radio', { name }) as HTMLButtonElement;
const draft = (): unknown => JSON.parse(screen.getByTestId('draft-backends').textContent ?? 'null');

describe('Sandbox tab — display names and segments (SET-46)', () => {
  it('names each core by its display name, in the form-grid label track', () => {
    mount();
    expect(document.getElementById('backend-label-claude')!.textContent).toBe('Claude Code');
    expect(document.getElementById('backend-label-agy')!.textContent).toBe('Antigravity CLI');
    expect(document.body.textContent).not.toContain('agy');
  });

  it('labels the segments Host, sbx and Docker', () => {
    mount();
    expect(within(row('claude')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Host', 'sbx']);
    expect(within(row('opencode')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Host', 'Docker']);
  });

  it('mounts the core mark through the injected agentIconInto, never a raw SVG (R-X6)', () => {
    const into = vi.fn();
    (globalThis as unknown as Record<string, unknown>).agentIconInto = into;
    mount();
    expect(into).toHaveBeenCalled();
    expect(into.mock.calls.some((call) => call[1] === 'antigravity')).toBe(true);
    expect(document.querySelector('.backend-core svg')).toBeNull();
  });
});

describe('Sandbox tab — keyboard radio group (SET-48)', () => {
  it('ArrowRight selects the next backend and moves focus with it', () => {
    mount();
    const host = radio('codex', 'Host');
    host.focus();
    fireEvent.keyDown(host, { key: 'ArrowRight' });
    expect(draft()).toEqual({ codex: 'sbx' });
    expect(document.activeElement).toBe(radio('codex', 'sbx'));
    expect(radio('codex', 'sbx').getAttribute('tabindex')).toBe('0');
    expect(radio('codex', 'Host').getAttribute('tabindex')).toBe('-1');
  });

  it('Home and End jump to the first and last option', () => {
    mount();
    const docker = radio('opencode', 'Docker');
    docker.focus();
    fireEvent.keyDown(docker, { key: 'Home' });
    expect(document.activeElement).toBe(radio('opencode', 'Host'));
    expect(draft()).toBeNull();
  });
});

describe('Sandbox tab — the status belongs to its row (SET-47)', () => {
  it('renders ready inside the selecting row only', () => {
    const bridge = mount({ ...BASE, agentBackends: { claude: 'sbx' } } as Manifest);
    act(() => bridge.push({ type: 'backend-status', status: { sbx: { ok: true }, docker: { ok: true } } } as never));
    const status = screen.getByTestId('backend-status-claude');
    expect(status.textContent).toContain('ready');
    expect(status.className).toContain('field-help');
    expect(screen.queryByTestId('backend-status-codex')).toBeNull();
  });

  it('renders the failing reason inside the row, with the command as code', () => {
    const bridge = mount({ ...BASE, agentBackends: { claude: 'sbx' } } as Manifest);
    act(() =>
      bridge.push({
        type: 'backend-status',
        status: { sbx: { ok: false, reason: 'sbx not signed in (run `sbx login`)' }, docker: { ok: true } },
      } as never),
    );
    const status = screen.getByTestId('backend-status-claude');
    expect(status.className).toContain('is-error');
    expect(status.textContent).toContain('sbx not signed in');
    expect(status.querySelector('code')!.textContent).toBe('sbx login');
  });

  it('renders a reason that is only a command without duplicate keys', () => {
    // '`sbx login`' splits into ['', '`sbx login`', '']: the two empty literal
    // segments used to share one React key.
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bridge = mount({ ...BASE, agentBackends: { claude: 'sbx' } } as Manifest);
      act(() =>
        bridge.push({
          type: 'backend-status',
          status: { sbx: { ok: false, reason: '`sbx login`' }, docker: { ok: true } },
        } as never),
      );
      const status = screen.getByTestId('backend-status-claude');
      expect(status.querySelector('code')!.textContent).toBe('sbx login');
      expect(consoleError.mock.calls.flat().join(' ')).not.toMatch(/same key/i);
    } finally {
      consoleError.mockRestore();
    }
  });

  it('says not checked until the host answers', () => {
    mount({ ...BASE, agentBackends: { codex: 'sbx' } } as Manifest);
    expect(screen.getByTestId('backend-status-codex').textContent).toBe('not checked');
  });

  it('asks the host to preflight only what the draft selects', () => {
    const bridge = mount();
    expect(bridge.last('check-backends')).toMatchObject({ want: { sbx: false, docker: false } });
    fireEvent.click(radio('opencode2', 'Docker'));
    expect(bridge.last('check-backends')).toMatchObject({ want: { sbx: false, docker: true } });
  });
});

/** One direct remote and one docker remote: the docker rule makes them different choices per core. */
const REMOTES: Readonly<Record<string, RemoteDef>> = {
  devbox: { host: 'devbox.internal', user: 'dev', mode: 'direct', remoteDir: '/home/dev/karst' },
  gpu: { host: '10.0.0.7', user: 'dev', mode: 'docker', remoteDir: '/srv/karst' },
};
const WITH_REMOTES = { ...BASE, remotes: REMOTES } as Manifest;

describe('Sandbox tab — ssh choices per core (D825)', () => {
  it('offers a direct remote to every ssh core and no ssh to agy', () => {
    mount(WITH_REMOTES);
    expect(within(row('claude')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Host', 'sbx', 'ssh: devbox']);
    expect(within(row('codex')).getAllByRole('radio').map((r) => r.textContent)).toEqual(['Host', 'sbx', 'ssh: devbox']);
    // agy keeps its local Docker choice but never gets an ssh one (@arch:AC-26).
    expect(within(row('agy')).queryAllByRole('radio').map((r) => r.textContent)).toEqual(['Host', 'Docker']);
    expect(within(row('agy')).queryAllByText(/^ssh:/)).toEqual([]);
  });

  it('offers a docker remote only to opencode and opencode2, as a labeled select above three choices', () => {
    mount(WITH_REMOTES);
    const select = screen.getByRole('combobox', { name: 'OpenCode' });
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toEqual([
      'Host',
      'Docker',
      'ssh: devbox',
      'ssh: gpu',
    ]);
    expect(screen.getByRole('combobox', { name: 'OpenCode v2' })).toBeTruthy();
    // claude has no docker-mode choice, so its three choices stay a radio group.
    expect(screen.queryByRole('combobox', { name: 'Claude Code' })).toBeNull();
  });

  it('writes the ssh choice the select changes', () => {
    mount(WITH_REMOTES);
    fireEvent.change(screen.getByRole('combobox', { name: 'OpenCode' }), { target: { value: 'ssh:gpu' } });
    expect(draft()).toEqual({ opencode: 'ssh:gpu' });
  });

  it('probes every declared remote when the declared set changes', () => {
    const bridge = mount(BASE);
    const before = bridge.all('check-backends').length;
    act(() =>
      bridge.push({
        type: 'state',
        state: buildSettingsState(WITH_REMOTES, null, [], true, ['claude'], [], {}, undefined, '/repo/karst.yml'),
      }),
    );
    expect(bridge.all('check-backends').length).toBe(before + 1);
  });

  it('sends ssh: true once a core selects a remote', () => {
    const bridge = mount(WITH_REMOTES);
    fireEvent.click(radio('claude', 'ssh: devbox'));
    expect(bridge.last('check-backends')).toMatchObject({ want: { ssh: true } });
  });
});

describe('Sandbox tab — ssh status, mode and confirm (D825)', () => {
  const mountSsh = (backends: Record<string, string>): TestBridge =>
    mount({ ...WITH_REMOTES, agentBackends: backends } as unknown as Manifest);

  it('names the mode and the preflight reason with its fix hint', () => {
    const bridge = mountSsh({ claude: 'ssh:devbox' });
    act(() =>
      bridge.push({
        type: 'backend-status',
        status: { sbx: { ok: true }, docker: { ok: true }, ssh: { devbox: { ok: false, reason: 'ssh devbox: git 2.30 < 2.42', facts: {} } } },
      } as never),
    );
    const status = screen.getByTestId('backend-status-claude');
    expect(status.className).toContain('is-error');
    expect(status.textContent).toContain('prompted (no sandbox on a direct remote)');
    expect(status.textContent).toContain('git 2.30 < 2.42');
  });

  it('prints a docker remote as sandboxed', () => {
    const bridge = mountSsh({ opencode: 'ssh:gpu' });
    act(() =>
      bridge.push({
        type: 'backend-status',
        status: { sbx: { ok: true }, docker: { ok: true }, ssh: { gpu: { ok: true, facts: {} } } },
      } as never),
    );
    const status = screen.getByTestId('backend-status-opencode');
    expect(status.textContent).toContain('sandboxed');
    expect(status.textContent).toContain('gpu ok');
  });

  it('shows preflight warnings under an ok status', () => {
    const bridge = mountSsh({ claude: 'ssh:devbox' });
    act(() =>
      bridge.push({
        type: 'backend-status',
        status: {
          sbx: { ok: true },
          docker: { ok: true },
          ssh: { devbox: { ok: true, facts: {}, warnings: ['ssh devbox: tmux not found; the agent stops when the connection drops (install tmux)'] } },
        },
      } as never),
    );
    const warning = screen.getByTestId('backend-status-claude-warning');
    expect(warning.className).toContain('backend-status-warning');
    expect(warning.textContent).toContain('tmux not found');
  });

  it('offers the confirm action for an unconfirmed remote and sends it', () => {
    const bridge = mountSsh({ claude: 'ssh:devbox' });
    act(() =>
      bridge.push({
        type: 'backend-status',
        status: { sbx: { ok: true }, docker: { ok: true }, ssh: { devbox: { ok: false, reason: 'ssh remote devbox not confirmed', facts: {} } } },
      } as never),
    );
    const status = screen.getByTestId('backend-status-claude');
    expect(status.textContent).toContain('ssh remote devbox not confirmed');
    fireEvent.click(within(status).getByRole('button', { name: /confirm/i }));
    expect(bridge.last('confirm-remote')).toMatchObject({ type: 'confirm-remote', name: 'devbox' });
  });

  it('says so when the saved choice names a remote that is not declared', () => {
    mountSsh({ claude: 'ssh:gone' });
    const status = screen.getByTestId('backend-status-claude');
    expect(status.textContent).toContain("remote 'gone' is not declared");
    expect(status.className).toContain('is-error');
  });
});
