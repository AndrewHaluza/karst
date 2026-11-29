// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { cleanup, fireEvent } from '@testing-library/react';
import type { DashboardSandboxView } from '../sandboxView.js';
import { $, headerState, installHeaderDoubles, mountRuntime } from './fixtures/headerKit.js';

installHeaderDoubles();

const SHELL_OK = { available: true, why: null };
const view = (over: Partial<DashboardSandboxView> = {}): DashboardSandboxView => ({
  backend: 'docker',
  core: 'claude',
  workspace: 'clone',
  network: 'allowlist proxy',
  actions: true,
  carry: false,
  shell: SHELL_OK,
  ...over,
});
const strip = (sandbox: DashboardSandboxView | null, over: Record<string, unknown> = {}) => mountRuntime(headerState({ sandbox, ...over }));
const q = (sel: string): HTMLElement | null => document.querySelector<HTMLElement>(sel);
const open = (sel: string): boolean => $(sel).classList.contains('open');
const sandboxBtn = (): HTMLElement => document.querySelectorAll<HTMLElement>('.rs-dd')[1]!;

describe('RuntimeStrip — layout', () => {
  it('renders nothing without an agent and without a sandbox', () => {
    mountRuntime(headerState({ agentSession: null, agentSwitch: null, sandbox: null }));
    expect(q('[data-testid="runtime-strip"]')).toBeNull();
  });

  it('shows the agent state word, the model and no effort when the session has none', () => {
    strip(view());
    expect($('#agentButton').textContent).toContain('Claude Code');
    expect($('#agentButton .rs-state').textContent).toBe('idle');
    expect($('#agentButton .rs-sub').textContent).toBe('Model One');
    expect($('#agentButton .rs-sub').getAttribute('title')).toBe('m1');
    expect($('#agentButton .rs-dot').getAttribute('aria-hidden')).toBe('true');
  });

  it('adds the effort and the running word when set', () => {
    strip(view(), { agentState: 'running', agentSession: { ...headerState().agentSession, effort: 'high' } });
    expect($('#agentButton .rs-state').textContent).toBe('running');
    expect($('#agentButton .rs-sub').textContent).toBe('Model One · high');
  });

  const ROUND = (roundActive: boolean) => ({ override: 'inherit' as const, projectDefault: true, effective: true, banner: null, log: [], roundActive });

  it('says "running · auto-fix" while an auto-fix round runs the agent', () => {
    strip(view(), { agentState: 'running', autopilot: ROUND(true) });
    expect($('#agentButton .rs-state').textContent).toBe('running · auto-fix');
    expect($('#agentButton .rs-state').className).toContain('running');
    expect($('#agentButton .rs-dot').className).toContain('running');
  });

  it('says "running · auto-fix" while an auto-fix round is active even with an idle agent', () => {
    strip(view(), { agentState: 'idle', autopilot: ROUND(true) });
    expect($('#agentButton .rs-state').textContent).toBe('running · auto-fix');
    expect($('#agentButton .rs-state').className).toContain('running');
    expect($('#agentButton .rs-dot').className).toContain('running');
  });

  it('keeps a waiting agent waiting during an auto-fix round: the suffix does not turn it into running', () => {
    strip(view(), { agentState: 'waiting', autopilot: ROUND(true) });
    expect($('#agentButton .rs-state').textContent).toBe('waiting · auto-fix');
    expect($('#agentButton .rs-state').className).not.toContain('running');
    expect($('#agentButton .rs-dot').className).not.toContain('running');
  });

  it('adds no suffix when no round is active', () => {
    strip(view(), { agentState: 'running', autopilot: ROUND(false) });
    expect($('#agentButton .rs-state').textContent).toBe('running');
  });

  it('draws an interrupted agent with its own word and the attention classes', () => {
    strip(view(), { agentState: 'interrupted', autopilot: ROUND(false) });
    expect($('#agentButton .rs-state').textContent).toBe('interrupted');
    expect($('#agentButton .rs-state').className).toBe('rs-state interrupted');
    expect($('#agentButton .rs-dot').className).toBe('rs-dot interrupted');
  });

  it('keeps the interrupted word over a live auto-fix round, so the round stays a suffix', () => {
    strip(view(), { agentState: 'interrupted', autopilot: ROUND(true) });
    expect($('#agentButton .rs-state').textContent).toBe('interrupted · auto-fix');
    expect($('#agentButton .rs-state').className).toBe('rs-state interrupted');
    expect($('#agentButton .rs-dot').className).toBe('rs-dot interrupted');
  });

  it('leaves the classes of idle, running and a waiting round untouched', () => {
    strip(view(), { agentState: 'idle', autopilot: ROUND(false) });
    expect($('#agentButton .rs-state').className).toBe('rs-state');
    expect($('#agentButton .rs-dot').className).toBe('rs-dot idle');
    cleanup();
    strip(view(), { agentState: 'running', autopilot: ROUND(false) });
    expect($('#agentButton .rs-state').className).toBe('rs-state running');
    expect($('#agentButton .rs-dot').className).toBe('rs-dot running');
    cleanup();
    strip(view(), { agentState: 'waiting', autopilot: ROUND(true) });
    expect($('#agentButton .rs-state').className).toBe('rs-state');
    expect($('#agentButton .rs-dot').className).toBe('rs-dot idle');
  });

  it('still reads idle for a waiting agent without a round (current behavior)', () => {
    strip(view(), { agentState: 'waiting', autopilot: ROUND(false) });
    expect($('#agentButton .rs-state').textContent).toBe('idle');
  });

  it('locks the agent dropdown during a fix recovery', () => {
    strip(view(), { agentSession: { ...headerState().agentSession, canSwitch: false } });
    expect(($('#agentButton') as HTMLButtonElement).disabled).toBe(true);
    expect($('#agentButton').getAttribute('title')).toBe('Cannot switch while a fix recovery is running');
    expect($('.rs-lock').textContent).toBe('fix recovery running');
    expect($('#agentButton [data-icon="lock"]')).toBeTruthy();
  });

  it('shows the docker backend with workspace and network in lower case', () => {
    strip(view());
    expect(sandboxBtn().textContent).toContain('Docker');
    expect(sandboxBtn().textContent).toContain('isolated git clone · allowlist proxy');
    expect(sandboxBtn().querySelector('[data-icon="box"]')).toBeTruthy();
  });

  it('shows host protection in the ok and warn tones', () => {
    strip(view({ backend: 'host', workspace: 'worktree', network: 'none (host)', hostProtection: 'core-native' }));
    expect(sandboxBtn().textContent).toContain('protected · worktree');
    expect(sandboxBtn().querySelector('.rs-sub--ok')).toBeTruthy();
    expect(sandboxBtn().querySelector('[data-icon="device-desktop"]')).toBeTruthy();
  });

  it('flags an unprotected host run', () => {
    strip(view({ backend: 'host', workspace: 'worktree', network: 'none (host)', hostProtection: 'prompted' }));
    expect(sandboxBtn().textContent).toContain('unprotected · worktree');
    expect(sandboxBtn().querySelector('.rs-sub--warn')).toBeTruthy();
  });

  it('titles the sandbox detail with its full text, so the ellipsis stays reachable (DB-6, UI-R44)', () => {
    strip(view({ backend: 'host', workspace: 'worktree', network: 'none (host)', hostProtection: 'prompted' }));
    const sub = sandboxBtn().querySelector<HTMLElement>('.rs-sub--sandbox')!;
    expect(sub.textContent).toBe('unprotected · worktree');
    expect(sub.title).toBe('unprotected · worktree');
  });

  it('hides the actions when the sandbox has none', () => {
    strip(view({ actions: false }));
    expect(q('[data-act="sandbox-sync"]')).toBeNull();
    expect(q('[aria-label="More sandbox actions"]')).toBeNull();
  });

  it('draws the carry note with its action, and the info note otherwise', () => {
    const h = strip(view({ carry: true }));
    expect($('.rs-note--warn').textContent).toContain('Host branch was rewritten — sync refused. Sandbox commits are safe.');
    fireEvent.click($('[data-act="sandbox-carry"]'));
    expect(h.send.sandboxCarry).toHaveBeenCalledTimes(1);
  });

  it('draws the fallback note', () => {
    strip(view({ backend: 'host', workspace: 'worktree', network: 'none (host)', note: 'Docker is not running' }));
    expect($('.rs-note--info').textContent).toContain('Docker is not running');
  });
});

describe('RuntimeStrip — ssh remote (D825)', () => {
  const ssh = (mode: 'direct' | 'docker') => view({
    backend: 'ssh',
    workspace: 'clone',
    network: mode === 'docker' ? 'allowlist proxy on an internal network' : 'none enforced',
    ssh: { remote: 'devbox', mode },
  });

  it('shows ssh · <remote> and the mode in the sandbox dropdown', () => {
    strip(ssh('direct'));
    expect(sandboxBtn().textContent).toContain('ssh · devbox');
    // The strip row reads mode and workspace, like a host row; the network fact is in the details (fits at 480 px).
    expect(sandboxBtn().querySelector('.rs-sub--sandbox')!.textContent).toBe('prompted · isolated git clone');
    expect(document.querySelector('.rs-pop--sandbox')!.textContent).toContain('None enforced');
    expect(sandboxBtn().querySelector('.rs-sub--warn')).toBeTruthy();
    expect(sandboxBtn().querySelector('[data-icon="device-desktop"]')).toBeTruthy();
  });

  it('reads sandboxed for a docker remote', () => {
    strip(ssh('docker'));
    expect(sandboxBtn().querySelector('.rs-sub--sandbox')!.textContent).toBe('sandboxed · isolated git clone');
    expect(document.querySelector('.rs-pop--sandbox')!.textContent).toContain('Allowlist proxy');
    expect(sandboxBtn().querySelector('.rs-sub--ok')).toBeTruthy();
    expect(sandboxBtn().querySelector('[data-icon="box"]')).toBeTruthy();
  });

  it('shows the remote and the mode in the details popover', () => {
    strip(ssh('direct'));
    fireEvent.click(sandboxBtn());
    const text = $('.rs-pop--sandbox').textContent ?? '';
    expect(text).toContain('ssh · devbox');
    expect(text).toContain('prompted');
    expect(text).toContain('None enforced');
    expect(text).toContain('None — tool use is prompted');
    fireEvent.click(sandboxBtn());
    strip(ssh('docker'));
    fireEvent.click(sandboxBtn());
    expect($('.rs-pop--sandbox').textContent).toContain('sandboxed');
    expect($('.rs-pop--sandbox').textContent).toContain('Docker on the remote');
  });

  it('keeps every sandbox action enabled for an ssh remote', () => {
    const h = strip(ssh('direct'));
    expect(q('[data-act="sandbox-sync"]')).toBeTruthy();
    expect(q('[data-act="sandbox-diff"]')).toBeTruthy();
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    const items = Array.from(document.querySelectorAll<HTMLElement>('.rs-pop--menu [role="menuitem"]'));
    expect(items.map((i) => i.dataset.act)).toEqual(['sandbox-stash-update', 'sandbox-shell', 'sandbox-stop', 'sandbox-remove']);
    expect(items.every((i) => i.getAttribute('aria-disabled') !== 'true')).toBe(true);
    fireEvent.click($('[data-act="sandbox-stop"]'));
    expect(h.send.sandboxStop).toHaveBeenCalledTimes(1);
  });
});

describe('RuntimeStrip — popovers', () => {
  it('opens the sandbox details with the rows and the settings button', () => {
    const h = strip(view());
    expect(sandboxBtn().getAttribute('aria-haspopup')).toBe('dialog');
    fireEvent.click(sandboxBtn());
    expect(open('.rs-pop--sandbox')).toBe(true);
    expect(sandboxBtn().getAttribute('aria-expanded')).toBe('true');
    const text = $('.rs-pop--sandbox').textContent ?? '';
    for (const t of ['Workspace', 'Isolated git clone', 'Network', 'Allowlist proxy', 'Core', 'Claude Code', 'Backend is set per project']) expect(text).toContain(t);
    expect(text).not.toContain('Protection');
    fireEvent.click($('[data-act="open-settings"]'));
    expect(h.send.openSettings).toHaveBeenCalledTimes(1);
    expect(open('.rs-pop--sandbox')).toBe(false);
  });

  it('shows the protection row for a host run', () => {
    strip(view({ backend: 'host', workspace: 'worktree', network: 'none (host)', hostProtection: 'prompted' }));
    fireEvent.click(sandboxBtn());
    expect($('.rs-pop--sandbox').textContent).toContain('None — tool use is prompted');
  });

  it('keeps one popover open at a time', () => {
    strip(view());
    fireEvent.click($('#agentButton'));
    fireEvent.click(sandboxBtn());
    expect(open('#agentPopover')).toBe(false);
    expect(open('.rs-pop--sandbox')).toBe(true);
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    expect(open('.rs-pop--sandbox')).toBe(false);
    expect(open('.rs-pop--menu')).toBe(true);
  });

  it('closes on an outside click and on Escape, returning focus to the trigger', () => {
    strip(view());
    fireEvent.click(sandboxBtn());
    fireEvent.click(document.body);
    expect(open('.rs-pop--sandbox')).toBe(false);
    fireEvent.click(sandboxBtn());
    fireEvent.keyDown($('.rs-pop--sandbox'), { key: 'Escape' });
    expect(open('.rs-pop--sandbox')).toBe(false);
    expect(document.activeElement).toBe(sandboxBtn());
  });
});

describe('RuntimeStrip — actions and menu', () => {
  it('posts Sync and Diff with the accessible names', () => {
    const h = strip(view());
    expect($('[data-act="sandbox-sync"]').getAttribute('aria-label')).toBe('Sync sandbox and host branches');
    expect($('[data-act="sandbox-diff"]').getAttribute('aria-label')).toBe('Show sandbox changes');
    fireEvent.click($('[data-act="sandbox-sync"]'));
    fireEvent.click($('[data-act="sandbox-diff"]'));
    expect(h.send.sandboxSync).toHaveBeenCalledTimes(1);
    expect(h.send.sandboxDiff).toHaveBeenCalledTimes(1);
  });

  it('orders the menu and posts each act at once, with no "…" in a label', () => {
    const h = strip(view());
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    const items = Array.from(document.querySelectorAll<HTMLElement>('.rs-pop--menu [role="menuitem"]'));
    expect(items.map((i) => i.dataset.act)).toEqual(['sandbox-stash-update', 'sandbox-shell', 'sandbox-stop', 'sandbox-remove']);
    expect(items.map((i) => i.textContent).join('')).not.toContain('…');
    expect(document.activeElement).toBe(items[0]);
    fireEvent.click(items[3]!);
    expect(h.send.sandboxRemove).toHaveBeenCalledTimes(1);
    expect(open('.rs-pop--menu')).toBe(false);
    expect(document.activeElement).toBe($('[aria-label="More sandbox actions"]'));
  });

  it('posts Open shell when it is available', () => {
    const h = strip(view());
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    fireEvent.click($('[data-act="sandbox-shell"]'));
    expect(h.send.sandboxShell).toHaveBeenCalledTimes(1);
  });

  it('disables Open shell with the reason, and posts nothing', () => {
    const h = strip(view({ shell: { available: false, why: 'Sandbox is stopped' } }));
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    const item = $('[data-act="sandbox-shell"]');
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('Sandbox is stopped');
    fireEvent.click(item);
    expect(h.send.sandboxShell).not.toHaveBeenCalled();
    expect(open('.rs-pop--menu')).toBe(true);
  });

  it('moves focus with the arrow, Home and End keys', () => {
    strip(view());
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    const items = Array.from(document.querySelectorAll<HTMLElement>('.rs-pop--menu [role="menuitem"]'));
    const menu = $('.rs-pop--menu');
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(menu, { key: 'End' });
    expect(document.activeElement).toBe(items[3]);
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(menu, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(items[3]);
    fireEvent.keyDown(menu, { key: 'Home' });
    expect(document.activeElement).toBe(items[0]);
  });
});

describe('RuntimeStrip — Forget remote workspace (D830)', () => {
  it('shows the danger item only when the view offers it, with the reason, and posts at once', () => {
    const h = strip(view({ backend: 'ssh', forget: { reason: "ssh: remote 'devbox' is not in remotes" } }));
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    const items = Array.from(document.querySelectorAll<HTMLElement>('.rs-pop--menu [role="menuitem"]'));
    expect(items.map((i) => i.dataset.act)).toContain('sandbox-forget');
    const forget = $('[data-act="sandbox-forget"]');
    expect(forget.textContent).toContain('Forget remote workspace');
    expect(forget.textContent).toContain("ssh: remote 'devbox' is not in remotes");
    expect(forget.className).toContain('danger');
    fireEvent.click(forget);
    expect(h.send.sandboxForget).toHaveBeenCalledTimes(1);
    expect(open('.rs-pop--menu')).toBe(false);
  });

  it('is absent for a usable remote', () => {
    strip(view({ backend: 'ssh' }));
    fireEvent.click($('[aria-label="More sandbox actions"]'));
    expect(q('[data-act="sandbox-forget"]')).toBeNull();
  });
});
