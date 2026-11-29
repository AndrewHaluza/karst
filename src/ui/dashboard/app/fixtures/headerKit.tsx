/** Shared fixtures and harness for the header tests: a complete-enough state, the static roots, and the runtime doubles. */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import type { HostMessage } from '../../messages.js';
import type { DashboardState } from '../../state.js';
import type { DashboardOriginView } from '../../stateTypes.js';
import type { DashboardHostBridge, DashboardSender } from '../hostBridge.js';
import { DashboardAppProvider, useOverlays, usePendingOps } from '../DashboardAppContext.js';
import type { OverlayStack } from '../overlayStack.js';
import type { PendingOps } from '../pendingOps.js';
import { Header } from '../Header.js';
import { BodyLayout } from '../BodyLayout.js';
import { RuntimeStrip } from '../RuntimeStrip.js';

export const headerState = (over: Record<string, unknown> = {}): DashboardState =>
  ({
    ticketId: 1,
    idLabel: 'T7',
    key: 'FEAT-7',
    title: 'Add the thing',
    provider: null,
    priority: null,
    ticketUrl: null,
    origin: null,
    parent: null,
    subtaskParent: null,
    briefSource: { kind: 'manual' },
    approach: null,
    worktrees: [],
    blockers: [],
    canDetachSubtask: false,
    canClose: false,
    canReopen: false,
    canArchive: true,
    paused: false,
    stageCurrent: 'impl',
    currentStage: null,
    ship: { kind: 'none' },
    agentState: 'idle',
    agentSession: { provider: 'claude', providerLabel: 'Claude Code', modelId: 'm1', modelLabel: 'Model One', effort: null, canSwitch: true },
    agentSwitch: {
      cores: [{ id: 'claude', label: 'Claude Code' }],
      models: {},
      modelsByCore: { claude: [{ id: 'm1', label: 'Model One' }, { id: 'm2', label: 'Model Two' }] },
      recentByCore: {},
      effort: null,
      modelInheritLabel: 'M',
      effortInheritLabel: 'E',
      inheritCore: 'claude',
    },
    capabilityIdentity: { implementation: { provider: 'claude', model: 'm1' }, uatTester: null, review: null },
    ...over,
  }) as unknown as DashboardState;

/** The structured planning origin a ticket filed from a draft carries (T1400), for row-1/row-2 assertions. */
export const originView = (): DashboardOriginView => ({
  draftRef: 'D88',
  session: {
    id: 17,
    ref: 'P17',
    title: 'Per-repo base branch override',
    status: 'filed',
    core: 'claude',
    model: 'm2',
    drafts: { accepted: 3, pending: 1, discarded: 0 },
    createdAt: '2026-08-10T14:02:00.000Z',
  },
});

export interface HeaderHarness {
  readonly send: Record<string, ReturnType<typeof vi.fn>>;
  readonly emit: (message: HostMessage) => void;
  /** The in-flight operations the header shares with the stage rail (ship). */
  readonly ops: () => PendingOps;
  /** The overlay stack the ticket-data button opens the drawer in. */
  readonly overlays: () => OverlayStack;
}

function OpsProbe({ onOps, onOverlays }: { readonly onOps: (ops: PendingOps) => void; readonly onOverlays: (overlays: OverlayStack) => void }) {
  onOps(usePendingOps());
  onOverlays(useOverlays());
  return null;
}

const SENDERS = [
  'copyTicketKey', 'copyTicketMarkdown', 'openTicketMarkdown', 'openTicketLink', 'openDependency', 'detachSubtask', 'closeTicket', 'reopenTicket', 'archiveTicket', 'editTicket',
  'pauseExecution', 'unpauseExecution', 'createFollowUpTicket', 'setDisabledGates', 'toggleBind', 'setLayout', 'switchAgent', 'shipTicket',
  'sandboxSync', 'sandboxDiff', 'sandboxStashUpdate', 'sandboxShell', 'sandboxStop', 'sandboxRemove', 'sandboxForget', 'sandboxCarry', 'openSettings',
  'planOpen', 'planArtifacts',
] as const;

export function mountHeader(initial: DashboardState | null): HeaderHarness {
  resetBody('<div class="dhead"></div><div id="headerMeta" class="headerMeta" hidden></div>');
  return mountInto(initial, <Header />);
}

/** Mounts the runtime strip (it draws in place: the strip tests do not need the static roots). */
export function mountRuntime(initial: DashboardState | null): HeaderHarness {
  resetBody('');
  return mountInto(initial, <RuntimeStrip />);
}

/** Mounts the body-layout mirror alone (it renders nothing; the harness reads `document.body`). */
export function mountBodyLayout(initial: DashboardState | null): HeaderHarness {
  resetBody('');
  return mountInto(initial, <BodyLayout />);
}

/**
 * Unmounts whatever a previous `mount*` left before replacing the page. Without it a test that mounts twice
 * (once per stage) rewrites `document.body` under a live React root, and its body-level portals (`#menuPopover`,
 * the attention ring) leave React reconciling nodes that are no longer in their container.
 */
function resetBody(html: string): void {
  cleanup();
  document.body.innerHTML = html;
}

function mountInto(initial: DashboardState | null, ui: ReactNode): HeaderHarness {
  let listener: ((message: HostMessage) => void) | null = null;
  const send = Object.fromEntries(SENDERS.map((name) => [name, vi.fn()])) as HeaderHarness['send'];
  const bridge: DashboardHostBridge = {
    send: send as unknown as DashboardSender,
    getState: () => (initial ? { state: initial } : null),
    setState: vi.fn(),
    subscribe: (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
  let ops: PendingOps | null = null;
  let overlays: OverlayStack | null = null;
  render(
    <DashboardAppProvider bridge={bridge}>
      <OpsProbe onOps={(o) => (ops = o)} onOverlays={(o) => (overlays = o)} />
      {ui}
    </DashboardAppProvider>,
  );
  return { send, ops: () => ops!, overlays: () => overlays!, emit: (message) => act(() => listener?.(message)) };
}

const pending = new Set<Element>();
/** Installs the design-system runtime doubles; call once at the top of a test file. */
export function installHeaderDoubles(): void {
  beforeEach(() => {
    pending.clear();
    let n = 0;
    Object.assign(globalThis, {
      karstRequestId: () => `req-${++n}`,
      karstIsPending: (el: Element) => pending.has(el),
      karstSettle: vi.fn(),
      karstBeginPending: (el: Element) => {
        pending.add(el);
        el.classList.add('is-pending');
      },
      karstIcon: (name: string) =>
        `<svg class="k-icon" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path data-icon="${name}"/></svg>`,
      agentIconHtml: (p: string) => `<span class="agenticon" aria-hidden="true"><svg data-p="${p}"></svg></span>`,
      providerIconHtml: (p: string) => (p === 'clickup' ? '<span class="provicon" aria-hidden="true"><svg></svg></span>' : ''),
      agentLabel: (p: string) => (p === 'claude' ? 'Claude Code' : p === 'opencode' ? 'OpenCode' : p),
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (globalThis as { mountAgentPicker?: unknown }).mountAgentPicker;
  });
}

export const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector<T>(sel);
  if (!el) throw new Error(`no ${sel}`);
  return el;
};
export const has = (sel: string, cls: string): boolean => $(sel).classList.contains(cls);
