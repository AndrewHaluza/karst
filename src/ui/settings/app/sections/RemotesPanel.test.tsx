/**
 * COMPONENT-mode tests for Settings → Agents → Sandbox → SSH remotes (D825).
 *
 * The table lists each declared remote with its target, mode, remote directory,
 * host-services opt-in and preflight status; Add, Change and Remove are DRAFT
 * edits that the Agents tab's Save writes. Every field runs the manifest's own
 * validator, and an unconfirmed remote offers the confirm action (D553 makes
 * zero ssh calls before it).
 */
// @vitest-environment jsdom
import { act } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Manifest, RemoteDef } from '../../../../manifest/types.js';
import { AnnouncerProvider } from '../primitives/LiveRegion.js';
import { SettingsAppProvider, useSettingsApp } from '../SettingsAppContext.js';
import { createTestBridge, type TestBridge } from '../testBridge.js';
import { FIXTURE_MANIFEST } from '../testFixtures.js';
import { buildSettingsState } from '../../state.js';
import { RemotesPanel } from './RemotesPanel.js';

afterEach(cleanup);

const BASE = { ...FIXTURE_MANIFEST } as unknown as Manifest;
const REMOTES: Readonly<Record<string, RemoteDef>> = {
  devbox: {
    host: 'devbox.internal',
    user: 'dev',
    port: 2222,
    keyPath: '~/.ssh/id_ed25519',
    mode: 'direct',
    remoteDir: '/home/dev/karst',
  },
  gpu: {
    host: '10.0.0.7',
    user: 'dev',
    mode: 'docker',
    remoteDir: '/srv/karst',
    allowHostServices: true,
  },
};
const WITH_REMOTES = { ...BASE, remotes: REMOTES, agentBackends: { claude: 'ssh:devbox' } } as unknown as Manifest;

function DraftReader() {
  const { state, localErrors } = useSettingsApp();
  return (
    <>
      <span data-testid="agents-errors">{String(localErrors.agents ?? 0)}</span>
      <span data-testid="draft-remotes">{JSON.stringify(state.draft.remotes ?? null)}</span>
      <span data-testid="draft-backends">{JSON.stringify(state.draft.agentBackends ?? null)}</span>
    </>
  );
}

function mount(manifest: Manifest = WITH_REMOTES): TestBridge {
  const bridge = createTestBridge();
  render(
    <AnnouncerProvider>
      <SettingsAppProvider bridge={bridge} initialSection="agents">
        <RemotesPanel />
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

const row = (name: string): HTMLElement => screen.getByTestId(`remote-row-${name}`);
const draftRemotes = (): Record<string, RemoteDef> =>
  JSON.parse(screen.getByTestId('draft-remotes').textContent ?? 'null') as Record<string, RemoteDef>;
const draftBackends = (): Record<string, string> | null =>
  JSON.parse(screen.getByTestId('draft-backends').textContent ?? 'null') as Record<string, string> | null;
const field = (name: string, label: string): HTMLInputElement =>
  within(row(name)).getByLabelText(label) as HTMLInputElement;

describe('Remotes table — rows and status (D825)', () => {
  it('renders a remotes region with one row per declared remote', () => {
    mount();
    const region = document.querySelector('[data-region="remotes"]');
    expect(region).not.toBeNull();
    expect(within(region as HTMLElement).getAllByTestId(/^remote-row-/)).toHaveLength(2);
    expect(row('devbox').textContent).toContain('dev@devbox.internal:2222');
    expect(field('devbox', 'Remote directory').value).toBe('/home/dev/karst');
    expect(row('gpu').textContent).toContain('dev@10.0.0.7:22');
    // The host-services opt-in carries the warning in the row that shows it.
    expect(row('devbox').textContent).toContain('Every user of this machine can reach the baseline host services');
  });

  it('shows the preflight status of a trusted remote and its warnings', () => {
    const bridge = mount();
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
    const status = screen.getByTestId('remote-status-devbox');
    expect(status.textContent).toContain('prompted (no sandbox on a direct remote)');
    expect(status.textContent).toContain('devbox ok');
    expect(within(status).getByText(/tmux not found/).className).toContain('backend-status-warning');
  });

  it('offers the confirm action for an unconfirmed remote and sends it', () => {
    const bridge = mount();
    act(() =>
      bridge.push({
        type: 'backend-status',
        status: {
          sbx: { ok: true },
          docker: { ok: true },
          ssh: {
            devbox: { ok: false, reason: 'ssh remote devbox not confirmed', facts: {} },
            gpu: { ok: false, reason: 'ssh remote gpu not confirmed', facts: {} },
          },
        },
      } as never),
    );
    const status = screen.getByTestId('remote-status-gpu');
    expect(status.textContent).toContain('ssh remote gpu not confirmed');
    fireEvent.click(within(status).getByRole('button', { name: /confirm/i }));
    expect(bridge.last('confirm-remote')).toMatchObject({ type: 'confirm-remote', name: 'gpu' });
  });

  it('Re-check sends the same probe message as the per-core panel', () => {
    const bridge = mount();
    fireEvent.click(within(row('devbox')).getByRole('button', { name: 'Re-check' }));
    expect(bridge.last('check-backends')).toMatchObject({ type: 'check-backends' });
  });
});

describe('Remotes table — field validation uses the manifest rule (D553, UI-R25)', () => {
  it('shows the host error next to the host field and marks it invalid', () => {
    mount();
    const host = field('devbox', 'Host');
    fireEvent.change(host, { target: { value: '-oProxyCommand=evil' } });
    expect(within(row('devbox')).getByText('must be a hostname or an address, and must not start with -')).toBeTruthy();
    expect(host.getAttribute('aria-invalid')).toBe('true');
  });

  it('rejects a key path that is the key CONTENT, and accepts a path under ~/.ssh/', () => {
    mount();
    const keyPath = field('devbox', 'Key path');
    fireEvent.change(keyPath, { target: { value: '-----BEGIN OPENSSH PRIVATE KEY-----' } });
    expect(within(row('devbox')).getByText(/must be a key path under ~\/.ssh\//)).toBeTruthy();
    fireEvent.change(keyPath, { target: { value: '~/.ssh/id_ed25519' } });
    expect(within(row('devbox')).queryByText(/must be a key path under ~\/.ssh\//)).toBeNull();
  });

  it('writes a rejected port into the draft, so its error blocks the Agents Save (T1415)', () => {
    mount();
    const port = field('devbox', 'Port');
    fireEvent.change(port, { target: { value: '99999' } });
    expect(within(row('devbox')).getByText('must be a whole number from 1 to 65535')).toBeTruthy();
    expect(draftRemotes().devbox!.port).toBe(99999);
    expect(within(row('devbox')).getByText('dev@devbox.internal:99999')).toBeTruthy();
    expect(screen.getByTestId('agents-errors').textContent).toBe('1');
    fireEvent.change(port, { target: { value: '2223' } });
    expect(draftRemotes().devbox!.port).toBe(2223);
    expect(screen.getByTestId('agents-errors').textContent).toBe('0');
  });

  it('rejects an invalid name, keeps the row under its committed key and blocks the Agents Save', () => {
    mount();
    const name = field('devbox', 'Name');
    fireEvent.change(name, { target: { value: 'Bad Name' } });
    fireEvent.blur(name);
    expect(within(row('devbox')).getByText(/invalid remote name/)).toBeTruthy();
    expect(Object.keys(draftRemotes())).toEqual(['devbox', 'gpu']);
    expect(screen.getByTestId('agents-errors').textContent).toBe('1');
    fireEvent.change(name, { target: { value: 'gpu' } });
    expect(screen.getByTestId('agents-errors').textContent).toBe('1');
    fireEvent.change(name, { target: { value: 'devbox' } });
    expect(screen.getByTestId('agents-errors').textContent).toBe('0');
  });
});

describe('Remotes table — Add, Change and Remove write the draft (D825)', () => {
  it('a field edit writes the WHOLE RemoteDef and keeps every field the edit did not touch', () => {
    mount();
    fireEvent.change(field('devbox', 'Remote directory'), { target: { value: '/srv/devbox' } });
    expect(draftRemotes().devbox).toEqual({
      host: 'devbox.internal',
      user: 'dev',
      port: 2222,
      keyPath: '~/.ssh/id_ed25519',
      mode: 'direct',
      remoteDir: '/srv/devbox',
    });
  });

  it('Add appends a valid new remote under a free name', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: '+ Add remote' }));
    expect(draftRemotes()['devbox-2']).toEqual({ host: '127.0.0.1', user: 'dev', mode: 'direct', remoteDir: '/srv/karst' });
    expect(screen.getByTestId('remote-row-devbox-2')).toBeTruthy();
  });

  it('Remove drops the remote AND the core choice that named it', () => {
    mount();
    fireEvent.click(within(row('devbox')).getByRole('button', { name: 'Remove' }));
    expect(draftRemotes().devbox).toBeUndefined();
    expect(draftBackends()?.claude).toBeUndefined();
  });

  it('renaming re-keys on commit and repoints the core choice', () => {
    mount();
    const name = field('devbox', 'Name');
    fireEvent.change(name, { target: { value: 'edge' } });
    // A keystroke does not re-key the row (the caret would jump out of it).
    expect(Object.keys(draftRemotes())).toEqual(['devbox', 'gpu']);
    fireEvent.blur(name);
    expect(draftRemotes().edge).toEqual(REMOTES.devbox);
    expect(draftRemotes().devbox).toBeUndefined();
    expect(draftBackends()?.claude).toBe('ssh:edge');
  });

  it('Allow host services writes the boolean and shows the warning', () => {
    mount();
    const checkbox = field('devbox', 'Allow baseline host services');
    expect(checkbox.checked).toBe(false);
    fireEvent.click(checkbox);
    expect(draftRemotes().devbox!.allowHostServices).toBe(true);
    expect(row('devbox').textContent).toContain('Every user of this machine can reach the baseline host services');
  });
});
