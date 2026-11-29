import { DefaultedSessionManager } from './testing/launchDefaults.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeAdapter } from '../agent/claude.js';
import { CodexAdapter } from '../agent/codex.js';
import { OpencodeAdapter } from '../agent/opencode.js';
import {
  continueSessionInBackground,
  KARST_LAUNCH_ENV,
  KARST_TICKET_ENV,
  SessionManager,
  ticketIdFromTerminalEnv,
  type TerminalHost,
  type FakeTerminal,
  type SessionCloseInfo,
  sessionCloseReasonOf,
  type LaunchPreparedInfo,
  type RestoredSession,
} from './session.js';
import type { AgentAdapter, InteractiveCommandOpts } from '../agent/adapter.js';
import { KARST_INSTRUCTIONS_ENV } from '../agent/cliEnv.js';
import { hashInstructions } from '../agent/instructions.js';
import { HOST_SESSION_RUNNER, type InteractiveLaunchSpec, type SessionRunner } from '../agent/sessionRunner.js';
import { createSbxSessionRunner } from '../agent/sbx/sbxRunner.js';
import { fakeSbxProcess } from '../agent/sbx/fakeSbxProcess.js';
import { createDockerSessionRunner } from '../agent/docker/dockerRunner.js';
import { dockerNames } from '../agent/docker/dockerNames.js';
import { fakeDockerProcess } from '../agent/docker/fakeDockerProcess.js';
import { bridgePaths } from '../agent/bridge/bridgeDir.js';

// `openSession` pre-trusts the worktree by writing the core's USER config
// (claude's `~/.claude.json`, codex's `~/.codex/config.toml`). Point HOME at a
// per-file temp dir so no unit test can ever mutate the operator's real config.
let trustHome: string;
beforeEach(() => {
  trustHome = mkdtempSync(join(tmpdir(), 'karst-session-home-'));
  vi.stubEnv('HOME', trustHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(trustHome, { recursive: true, force: true });
});

/** Records the interactive command built, so the test can assert on it. */
function fakeAdapter(
  binary = 'fake-agent',
  submitDelayMs = 100,
): {
  adapter: AgentAdapter;
  calls: InteractiveCommandOpts[];
} {
  const calls: InteractiveCommandOpts[] = [];
  const adapter: AgentAdapter = {
    buildInteractiveCommand: (opts) => {
      calls.push(opts);
      return { command: binary, args: [], env: {} };
    },
    runHeadless: () => Promise.reject(new Error('not used')),
    requiredBinary: binary,
    capabilities: { lifecycleEvents: true, resume: true, submitDelayMs },
  };
  return { adapter, calls };
}

function fakeHost(
  restored: RestoredSession[] = [],
  delayClose = false,
): {
  host: TerminalHost & {
    restoreCreatedTerminals(): void;
    liveTerminals(): FakeTerminal[];
    flushCloseEvents(): void;
  };
  terminals: FakeTerminal[];
} {
  const terminals: FakeTerminal[] = [];
  const pendingCloseEvents: Array<() => void> = [];
  // VS Code keeps a terminal in `window.terminals` until its close event is
  // delivered, not until `dispose()` is called. This tracks delivered closes
  // so the fake's restored-sessions view mirrors that async cleanup gap.
  const closeDelivered = new Set<FakeTerminal>();
  let restoredSessions = restored;
  const host: TerminalHost & {
    restoreCreatedTerminals(): void;
    liveTerminals(): FakeTerminal[];
    flushCloseEvents(): void;
  } = {
    createTerminal: (opts) => {
      const term: FakeTerminal = {
        name: opts.name,
        description: opts.description,
        cwd: opts.cwd,
        shellPath: opts.shellPath,
        shellArgs: opts.shellArgs,
        env: opts.env,
        hideFromUser: opts.hideFromUser,
        iconPath: opts.iconPath,
        color: opts.color,
        shown: 0,
        shownPreserveFocus: [],
        disposed: false,
        sent: [],
        sentNewLine: [],
        show: (preserveFocus) => {
          // A disposed VS Code terminal throws on `.show()` ("Terminal has
          // already been disposed") — the exact failure this module's
          // recently-disposed guard exists to prevent.
          if (term.disposed) throw new Error('Terminal has already been disposed');
          term.shown++;
          term.shownPreserveFocus.push(preserveFocus);
        },
        sendText: (text, addNewLine) => {
          term.sent.push(text);
          term.sentNewLine.push(addNewLine);
        },
        dispose: () => {
          term.disposed = true;
          if (!term.disposeHandler) return;
          if (delayClose) {
            pendingCloseEvents.push(() => {
              closeDelivered.add(term);
              term.disposeHandler?.({});
            });
          } else {
            closeDelivered.add(term);
            term.disposeHandler({});
          }
        },
        onDidClose: (h) => (term.disposeHandler = h),
      };
      terminals.push(term);
      return term;
    },
    restoredSessions: () => restoredSessions,
    restoreCreatedTerminals: () => {
      // Mirrors `vscode.window.terminals`: a terminal stays listed until its
      // close event is delivered, so a disposed-but-not-yet-closed terminal is
      // still visible (that is what makes the agent-core-switch race real).
      restoredSessions = terminals
        .filter((terminal) => !closeDelivered.has(terminal))
        .flatMap((terminal) => {
          const raw = terminal.env[KARST_TICKET_ENV];
          return typeof raw === 'string' && /^[1-9]\d*$/.test(raw)
            ? [{ ticketId: Number(raw), terminal }]
            : [];
        });
    },
    liveTerminals: () => terminals.filter((terminal) => !terminal.disposed),
    flushCloseEvents: () => {
      for (const close of pendingCloseEvents.splice(0)) close();
    },
  };
  return { host, terminals };
}

/** Close a fake terminal as if the underlying process exited with `exitCode`. */
function closeWithExitCode(terminal: FakeTerminal, exitCode: number | undefined): void {
  terminal.disposed = true;
  terminal.disposeHandler?.(exitCode === undefined ? {} : { code: exitCode });
}

function fakeRestored(
  ticketId: number,
): RestoredSession & {
  terminal: {
    shown: number;
    sent: string[];
    sentNewLine: Array<boolean | undefined>;
    disposed: boolean;
    disposeHandler?: (info: SessionCloseInfo) => void;
  };
} {
  const terminal = {
    shown: 0,
    sent: [] as string[],
    sentNewLine: [] as Array<boolean | undefined>,
    disposed: false,
    disposeHandler: undefined as ((info: SessionCloseInfo) => void) | undefined,
    show: () => terminal.shown++,
    sendText: (text: string, addNewLine?: boolean) => {
      terminal.sent.push(text);
      terminal.sentNewLine.push(addNewLine);
    },
    dispose: () => {
      terminal.disposed = true;
      terminal.disposeHandler?.({});
    },
    onDidClose: (handler: (info: SessionCloseInfo) => void) => (terminal.disposeHandler = handler),
  };
  return { ticketId, terminal };
}

describe('SessionManager', () => {
  const launchId = '123e4567-e89b-42d3-a456-426614174000';
  const channel = {
    endpointUrl: 'http://127.0.0.1:4567/hooks',
    configDir: '/runtime',
    launchId,
  };
  const channelFor = () => channel;

  it('tags a new terminal with provider-neutral ticket and launch identity', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(
      adapter,
      7,
      '/wt/a',
      undefined,
      'secret prompt',
      undefined,
      undefined,
      'secret-session',
    );

    expect(terminals[0]!.env).toEqual({
      KARST_CLI: '/ext/dist/cli/main.js',
      KARST_DB: '/g/karst.db',
      [KARST_TICKET_ENV]: '7',
      [KARST_LAUNCH_ENV]: launchId,
    });
    expect(JSON.stringify(terminals[0]!.env)).not.toContain('secret');
  });

  it('routes the launch through the session runner and creates the terminal it places', async () => {
    const { adapter } = fakeAdapter('fake-agent');
    const { host, terminals } = fakeHost();
    const specs: InteractiveLaunchSpec[] = [];
    const runner: SessionRunner = {
      kind: 'host',
      enforcesSandbox: false,
      placeInteractive: (spec) => {
        specs.push(spec);
        return { cwd: '/workspace', shellPath: 'wrapped', shellArgs: ['run', spec.command], env: { W: '1' } };
      },
      runHeadless: () => Promise.reject(new Error('not used')),
    };
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined, undefined, undefined, runner,
    );

    await mgr.openSession(adapter, 7, '/wt/a');
    await mgr.openSession(adapter, 7, '/wt/a');

    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ ticketId: 7, hostWorktreePath: '/wt/a', command: 'fake-agent', args: [] });
    expect(specs[0]!.env[KARST_TICKET_ENV]).toBe('7');
    expect(terminals).toHaveLength(1);
    expect(terminals[0]).toMatchObject({ cwd: '/workspace', shellPath: 'wrapped', shellArgs: ['run', 'fake-agent'], env: { W: '1' } });
  });

  describe('per-launch backend (AC-32)', () => {
    const sbxRunner = () => {
      const dispose = vi.fn().mockResolvedValue(undefined);
      const runner: SessionRunner = {
        ...createSbxSessionRunner({ proc: fakeSbxProcess(), core: 'claude', name: 'karst-ab12cd34-7-claude', existing: [] }),
        dispose,
      };
      return { runner, dispose };
    };
    const cli = { cliEntry: '/cli/main.js', dbPath: '/db' };

    it('takes the runner from the resolver and logs the backend line', async () => {
      const { adapter, calls } = fakeAdapter('claude');
      const { host, terminals } = fakeHost();
      const { runner } = sbxRunner();
      const lines: string[] = [];
      const modes: string[] = [];
      const mgr = new DefaultedSessionManager(host, channelFor);

      await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli,
        sandbox: true,
        resolveRunner: () => Promise.resolve({ runner, line: 'sbx (karst-ab12cd34-7-claude)' }),
        onBackend: (line) => lines.push(line),
        onSandboxMode: (line) => modes.push(line),
      });

      expect(lines).toEqual(['sbx (karst-ab12cd34-7-claude)']);
      expect(modes).toEqual(['sandboxed (runner: sbx, autonomous)']);
      expect(terminals[0]!.shellPath).toBe('sbx');
      expect(terminals[0]!.shellArgs.slice(0, 3)).toEqual(['run', '--clone', '--name']);
      // Host-path channels and the core's own sandbox stay off inside sbx.
      expect(calls[0]!.hookChannel).toBeUndefined();
      expect(calls[0]!.mcpConfigPath).toBeUndefined();
      expect(calls[0]!.sandbox).toBeUndefined();
    });

    describe('evidence bridge (arch:AC-34)', () => {
      let root: string;
      beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'karst-session-bridge-')); });
      afterEach(() => rmSync(root, { recursive: true, force: true }));
      const bridgeRunner = (specs: InteractiveLaunchSpec[], withRunDir: boolean): SessionRunner => ({
        kind: 'docker',
        enforcesSandbox: true,
        placeInteractive: (spec) => {
          specs.push(spec);
          return { cwd: '/workspace', shellPath: 'docker', shellArgs: [], env: {} };
        },
        runHeadless: () => Promise.reject(new Error('not used')),
        ...(withRunDir ? { bridgeRunDir: (p) => p.runDir } : {}),
      });

      it('a launch that holds a secret in its env makes a terminal that VS Code does not keep (transient)', async () => {
        const { adapter } = fakeAdapter('claude');
        const { host } = fakeHost();
        const seen: Array<boolean | undefined> = [];
        const create = host.createTerminal.bind(host);
        host.createTerminal = (opts) => { seen.push(opts.transient); return create(opts); };
        const runner = (transient: boolean): SessionRunner => ({
          kind: 'sbx', enforcesSandbox: true, runHeadless: () => Promise.reject(new Error('not used')),
          placeInteractive: () => ({ cwd: '/w', shellPath: 'sbx', shellArgs: [], env: {}, ...(transient ? { transient } : {}) }),
        });
        for (const transient of [true, false]) {
          await new DefaultedSessionManager(host, channelFor).openSession(adapter, 7 + Number(transient), '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, { ...cli, resolveRunner: () => Promise.resolve({ runner: runner(transient), line: 'sbx' }) });
        }
        expect(seen).toEqual([true, undefined]);
      });

      it('a sandbox launch with a bridge carries the bridge dir and the file hook channel', async () => {
        const { adapter, calls } = fakeAdapter('claude');
        const { host } = fakeHost();
        const specs: InteractiveLaunchSpec[] = [];
        const paths = bridgePaths(root, 7);
        const mgr = new DefaultedSessionManager(host, channelFor);

        await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli,
          resolveRunner: () => Promise.resolve({ runner: bridgeRunner(specs, true), line: 'docker' }),
          bridge: { paths },
        });

        expect(specs[0]!.bridgeDir).toBe(paths.dir);
        expect(existsSync(paths.eventsFile)).toBe(true);
        expect(calls[0]!.hookChannel).toEqual({
          endpointUrl: `file://${paths.runDir}/events.ndjson`,
          configDir: paths.dir,
          runDir: paths.runDir,
          launchId,
        });
      });

      it('a runner without a bridge run dir keeps no hook channel even with a bridge', async () => {
        const { adapter, calls } = fakeAdapter('claude');
        const { host } = fakeHost();
        const specs: InteractiveLaunchSpec[] = [];
        const mgr = new DefaultedSessionManager(host, channelFor);

        await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli,
          resolveRunner: () => Promise.resolve({ runner: bridgeRunner(specs, false), line: 'docker' }),
          bridge: { paths: bridgePaths(root, 7) },
        });

        expect(calls[0]!.hookChannel).toBeUndefined();
        expect(specs[0]!.bridgeDir).toBeUndefined();
      });

      it('a sandbox launch without a bridge keeps today\'s behaviour: no channel, no bridge dir', async () => {
        const { adapter, calls } = fakeAdapter('claude');
        const { host } = fakeHost();
        const specs: InteractiveLaunchSpec[] = [];
        const mgr = new DefaultedSessionManager(host, channelFor);

        await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli,
          resolveRunner: () => Promise.resolve({ runner: bridgeRunner(specs, true), line: 'docker' }),
        });

        expect(calls[0]!.hookChannel).toBeUndefined();
        expect(specs[0]!.bridgeDir).toBeUndefined();
      });

      it('bridgeFor is asked for the ticket\'s bridge only on a sandbox launch', async () => {
        const { adapter, calls } = fakeAdapter('claude');
        const { host } = fakeHost();
        const specs: InteractiveLaunchSpec[] = [];
        const paths = bridgePaths(root, 7);
        const bridgeFor = vi.fn(() => Promise.resolve(paths));
        const mgr = new DefaultedSessionManager(host, channelFor);

        await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli,
          resolveRunner: () => Promise.resolve({ runner: bridgeRunner(specs, true), line: 'docker' }),
          bridgeFor,
        });

        expect(bridgeFor).toHaveBeenCalledWith(7);
        expect(specs[0]!.bridgeDir).toBe(paths.dir);
        expect(calls[0]!.hookChannel?.endpointUrl).toBe(`file://${paths.runDir}/events.ndjson`);
      });

      it('a host launch never calls bridgeFor', async () => {
        const { adapter } = fakeAdapter('claude');
        const { host } = fakeHost();
        const bridgeFor = vi.fn(() => Promise.resolve(bridgePaths(root, 7)));
        const mgr = new DefaultedSessionManager(host, channelFor);

        await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli,
          bridgeFor,
        });

        expect(bridgeFor).not.toHaveBeenCalled();
      });
    });

    it('a docker resolution runs the opencode launch in the container, sandboxed, with no bypass flag', async () => {
      const { adapter, calls } = fakeAdapter('opencode');
      const { host, terminals } = fakeHost();
      const names = dockerNames({ projectRoot: '/p', ticketId: 7, core: 'opencode' });
      const runner = createDockerSessionRunner({ proc: fakeDockerProcess(), core: 'opencode', names, user: undefined });
      const lines: string[] = [];
      const modes: string[] = [];
      const mgr = new DefaultedSessionManager(host, channelFor);

      await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli,
        sandbox: true,
        resolveRunner: () => Promise.resolve({ runner, line: `docker (${names.container})` }),
        onBackend: (line) => lines.push(line),
        onSandboxMode: (line) => modes.push(line),
      });

      expect(lines).toEqual([`docker (${names.container})`]);
      expect(modes).toEqual(['sandboxed (runner: docker, autonomous)']);
      expect(terminals[0]!.shellPath).toBe('docker');
      expect(terminals[0]!.shellArgs.slice(0, 7)).toEqual(['run', '--interactive', '--tty', '--rm', '--init', '--name', names.container]);
      for (const flag of ['--privileged', '--auto', '--yolo', '--dangerously-skip-permissions']) {
        expect(terminals[0]!.shellArgs).not.toContain(flag);
      }
      expect(terminals[0]!.shellArgs.join(' ')).not.toContain('docker.sock');
      expect(calls[0]!.hookChannel).toBeUndefined();
      expect(calls[0]!.mcpConfigPath).toBeUndefined();
      expect(calls[0]!.sandbox).toBeUndefined();
    });

    it('a host resolution keeps the hook channel and never relaxes permissions', async () => {
      const { adapter, calls } = fakeAdapter('claude');
      const { host, terminals } = fakeHost();
      const mgr = new DefaultedSessionManager(host, channelFor);

      await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli,
        resolveRunner: () => Promise.resolve({ runner: HOST_SESSION_RUNNER, line: 'host (agentBackend: host)' }),
      });

      expect(calls[0]!.hookChannel).toBeDefined();
      expect(terminals[0]!.shellPath).toBe('claude');
      expect(terminals[0]!.shellArgs).not.toContain('--dangerously-skip-permissions');
    });

    it('a failed sbx creation (terminal exits) leaves the ticket not live and never disposes', async () => {
      const { adapter } = fakeAdapter('claude');
      const { host, terminals } = fakeHost();
      const { runner, dispose } = sbxRunner();
      const mgr = new DefaultedSessionManager(host, channelFor);

      await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli,
        resolveRunner: () => Promise.resolve({ runner, line: 'sbx (karst-ab12cd34-7-claude)' }),
      });
      terminals[0]!.disposeHandler?.({ code: 1 });

      expect(mgr.isLive(7)).toBe(false);
      expect(dispose).not.toHaveBeenCalled();
    });
  });

  describe('direct ssh runner (D555)', () => {
    const cli = { cliEntry: '/cli/main.js', dbPath: '/db' };
    const sshRunner = (order: string[], specs: InteractiveLaunchSpec[], extra: Record<string, unknown> = {}): SessionRunner => ({
      kind: 'ssh',
      enforcesSandbox: false,
      prepareInteractive: async (spec) => { order.push('prepare'); specs.push(spec); },
      placeInteractive: (spec) => { order.push('place'); specs.push(spec); return { cwd: '/wt/a', shellPath: 'ssh', shellArgs: ['-t'], env: {} }; },
      ...extra,
    });

    it('awaits prepareInteractive before placeInteractive', async () => {
      const { adapter } = fakeAdapter();
      const { host, terminals } = fakeHost();
      const order: string[] = [];
      const specs: InteractiveLaunchSpec[] = [];
      await new DefaultedSessionManager(host, channelFor).openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli,
        resolveRunner: () => Promise.resolve({ runner: sshRunner(order, specs), line: 'ssh (devbox/x)' }),
      });
      expect(order).toEqual(['prepare', 'place']);
      expect(specs[0]).toBe(specs[1]);
      expect(terminals).toHaveLength(1);
    });

    it('a failed prepareInteractive fails the launch closed (no terminal)', async () => {
      const { adapter } = fakeAdapter();
      const { host, terminals } = fakeHost();
      const order: string[] = [];
      const specs: InteractiveLaunchSpec[] = [];
      const runner = { ...sshRunner(order, specs), prepareInteractive: async () => { throw new Error('ssh devbox: launch preparation failed (exit 45)'); } } as SessionRunner;
      const open = new DefaultedSessionManager(host, channelFor).openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli,
        resolveRunner: () => Promise.resolve({ runner, line: 'ssh (devbox/x)' }),
      });
      await expect(open).rejects.toThrow(/launch preparation failed/);
      expect(terminals).toHaveLength(0);
    });

    it('sets reattach only for a recovery launch of an ssh runner', async () => {
      const { adapter } = fakeAdapter();
      const specs = async (recovery: boolean | undefined): Promise<InteractiveLaunchSpec[]> => {
        const { host } = fakeHost();
        const list: InteractiveLaunchSpec[] = [];
        await new DefaultedSessionManager(host, channelFor).openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli, ...(recovery === undefined ? {} : { recovery }),
          resolveRunner: () => Promise.resolve({ runner: sshRunner([], list), line: 'ssh (devbox/x)' }),
        });
        return list;
      };
      expect((await specs(true))[0]!.reattach).toBe(true);
      expect((await specs(false))[0]!.reattach).toBeUndefined();
      expect((await specs(undefined))[0]!.reattach).toBeUndefined();
      // A host recovery never reattaches.
      const { host } = fakeHost();
      const hostSpecs: InteractiveLaunchSpec[] = [];
      const hostRunner: SessionRunner = { ...HOST_SESSION_RUNNER, placeInteractive: (s) => { hostSpecs.push(s); return { cwd: '/wt/a', shellPath: 'claude', shellArgs: [], env: {} }; } };
      await new DefaultedSessionManager(host, channelFor).openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        ...cli, recovery: true, resolveRunner: () => Promise.resolve({ runner: hostRunner, line: 'host (x)' }),
      });
      expect(hostSpecs[0]!.reattach).toBeUndefined();
    });

    it('a direct ssh launch keeps the core OS sandbox request and is not labelled "sandboxed (runner: …)"', async () => {
      const { adapter: fake, calls } = fakeAdapter();
      const adapter = { ...fake, surfaces: { sandboxInteractive: { supported: true } } as never };
      const { host, terminals } = fakeHost();
      const modes: string[] = [];
      const wt = mkdtempSync(join(tmpdir(), 'karst-ssh-wt-'));
      try {
        writeFileSync(join(wt, '.git'), 'gitdir: /repo/.git/worktrees/x\n');
        await new DefaultedSessionManager(host, channelFor).openSession(adapter, 7, wt, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli, sandbox: true, onSandboxMode: (line) => modes.push(line),
          resolveRunner: () => Promise.resolve({ runner: sshRunner([], []), line: 'ssh (devbox/x)' }),
        });
        expect(calls[0]!.sandbox).toBeDefined();
        expect(modes).toHaveLength(1);
        expect(modes[0]).not.toContain('sandboxed (runner:');
        expect(terminals[0]!.shellPath).toBe('ssh');
      } finally {
        rmSync(wt, { recursive: true, force: true });
      }
    });

    it('a direct ssh launch reaches the host through the bridge: no host MCP config, the file channel', async () => {
      const { adapter, calls } = fakeAdapter();
      const { host } = fakeHost();
      const specs: InteractiveLaunchSpec[] = [];
      const root = mkdtempSync(join(tmpdir(), 'karst-ssh-bridge-'));
      try {
        const paths = bridgePaths(root, 7);
        await new DefaultedSessionManager(host, channelFor).openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          ...cli, bridge: { paths },
          resolveRunner: () => Promise.resolve({ runner: sshRunner([], specs, { bridgeRunDir: (p: { runDir: string }) => p.runDir }), line: 'ssh (devbox/x)' }),
        });
        expect(specs[0]!.bridgeDir).toBe(paths.dir);
        expect(calls[0]!.mcpConfigPath).toBeUndefined();
        expect(calls[0]!.hookChannel?.endpointUrl).toBe(`file://${paths.runDir}/events.ndjson`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  it('writes a launch-time MCP config in host storage for a supporting core, never a repo file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-session-mcp-'));
    try {
      const { host, terminals } = fakeHost();
      const mgr = new DefaultedSessionManager(host, () => ({
        endpointUrl: 'http://127.0.0.1:4567/hooks',
        configDir: dir,
        launchId,
      }));
      mgr.openSession(new ClaudeAdapter(), 7, '/wt/a', { key: 'K-1' }, undefined, undefined, undefined, undefined, undefined, undefined, {
        cliEntry: '/cli/main.js',
        dbPath: '/db',
        manifestPath: '/m.yml',
        ticketKey: 'K-1',
      });

      const args = terminals[0]!.shellArgs;
      const at = args.indexOf('--mcp-config');
      expect(at).toBeGreaterThanOrEqual(0);
      const configPath = args[at + 1]!;
      // Host-owned storage, never the worktree — a repo `.mcp.json` would dirty git.
      expect(configPath.startsWith(dir)).toBe(true);
      expect(existsSync(configPath)).toBe(true);
      const written = JSON.parse(readFileSync(configPath, 'utf8')) as {
        mcpServers: { karst: { command: string; args: string[] } };
      };
      expect(written.mcpServers.karst.command).toBe('node');
      expect(written.mcpServers.karst.args).toEqual([
        '/cli/main.js', 'mcp', 'serve', '--db', '/db', '--manifest', '/m.yml', '--ticket', 'K-1',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges skill-pack servers into the launch MCP config after the karst entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-session-mcp-extra-'));
    try {
      const { host, terminals } = fakeHost();
      const mgr = new DefaultedSessionManager(host, () => ({
        endpointUrl: 'http://127.0.0.1:4567/hooks',
        configDir: dir,
        launchId,
      }));
      mgr.openSession(new ClaudeAdapter(), 7, '/wt/a', { key: 'K-1' }, undefined, undefined, undefined, undefined, undefined, undefined, {
        cliEntry: '/cli/main.js',
        dbPath: '/db',
        ticketKey: 'K-1',
        mcpExtraServers: { 'karst-fake': { command: 'node', args: ['/fake/server.js'] } },
      });

      const args = terminals[0]!.shellArgs;
      const configPath = args[args.indexOf('--mcp-config') + 1]!;
      const written = JSON.parse(readFileSync(configPath, 'utf8')) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(Object.keys(written.mcpServers)).toEqual(['karst', 'karst-fake']);
      expect(written.mcpServers['karst-fake']).toEqual({ command: 'node', args: ['/fake/server.js'] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('provider-native sandbox (AC-31)', () => {
    const open = (adapter: AgentAdapter, cwd: string, extra: Record<string, unknown>) => {
      const { host, terminals } = fakeHost();
      const lines: string[] = [];
      const configDir = mkdtempSync(join(tmpdir(), 'karst-sbx-cfg-'));
      try {
        const mgr = new DefaultedSessionManager(host, () => ({ ...channel, configDir }));
        mgr.openSession(adapter, 7, cwd, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
          onSandboxMode: (line: string) => lines.push(line),
          ...extra,
        });
      } finally {
        rmSync(configDir, { recursive: true, force: true });
      }
      return { args: terminals[0]!.shellArgs, lines };
    };

    it.runIf(process.platform !== 'win32')('sandboxes a supporting core with the worktree and its git dir writable', () => {
      const wt = mkdtempSync(join(tmpdir(), 'karst-sbx-wt-'));
      try {
        writeFileSync(join(wt, '.git'), 'gitdir: /repo/.git/worktrees/x\n');
        const { args, lines } = open(new CodexAdapter(), wt, { sandbox: true });
        expect(args).toEqual(expect.arrayContaining(['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request']));
        expect(args).toContain('sandbox_workspace_write.writable_roots=["/repo/.git/worktrees/x"]');
        expect(lines).toEqual([`sandboxed (write: ${wt}, /repo/.git/worktrees/x)`]);
      } finally {
        rmSync(wt, { recursive: true, force: true });
      }
    });

    it('fails closed on a core that cannot sandbox: prompted, reason logged, no policy', () => {
      const wt = mkdtempSync(join(tmpdir(), 'karst-oc-wt-'));
      try {
        const { args, lines } = open(new OpencodeAdapter(), wt, { sandbox: true });
        expect(args.join(' ')).not.toMatch(/sandbox|--auto|dangerously/);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^prompted \(core cannot sandbox: opencode has no OS-level sandbox/);
      } finally {
        rmSync(wt, { recursive: true, force: true });
      }
    });

    it('stays prompted and says so when the manifest did not opt in', () => {
      const { args, lines } = open(new CodexAdapter(), '/wt/a', {});
      expect(args).not.toContain('--sandbox');
      expect(lines).toEqual(['prompted (sandbox not enabled (agentSandbox: false))']);
    });
  });

  it('three reloads retain one provider-neutral restored terminal without relaunching', () => {
    const neverLaunchAdapter: AgentAdapter = {
      buildInteractiveCommand: () => {
        throw new Error('restoration must not build an agent command');
      },
      runHeadless: () => Promise.reject(new Error('not used')),
      requiredBinary: 'any-provider',
      capabilities: { lifecycleEvents: true, resume: true },
    };
    const restored = fakeRestored(7);
    const { host, terminals } = fakeHost([restored]);
    let manager: SessionManager;

    for (let cycle = 1; cycle <= 3; cycle++) {
      manager = new DefaultedSessionManager(host, channelFor);
      expect(manager.reconcileRestoredSessions(() => 'resume')).toEqual({
        resume: [7],
        idle: [],
      });
      manager.openSession(neverLaunchAdapter, 7, '/wt/a');

      expect(manager.nudge(7, `responsive-${cycle}`)).toBe(true);
      expect(manager.isOpen(7)).toBe(true);
      expect(restored.terminal.disposed).toBe(false);
      expect([restored.terminal].filter((terminal) => !terminal.disposed)).toHaveLength(1);
      expect(terminals).toHaveLength(0);
    }

    expect(restored.terminal.sent).toEqual(['responsive-1', 'responsive-2', 'responsive-3']);
  });

  it('adopts one active restored terminal without creating a replacement', () => {
    const restored = fakeRestored(7);
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost([restored]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions(() => 'resume')).toEqual({
      resume: [7],
      idle: [],
    });
    mgr.openSession(adapter, 7, '/wt/a');

    expect(mgr.isOpen(7)).toBe(true);
    expect(restored.terminal.disposed).toBe(false);
    expect(terminals).toHaveLength(0);
  });

  it('adopts an inactive restored terminal and keeps it responsive', () => {
    const restored = fakeRestored(8);
    const { host } = fakeHost([restored]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions(() => 'idle')).toEqual({
      resume: [],
      idle: [8],
    });
    expect(mgr.nudge(8, 'continue')).toBe(true);
    expect(restored.terminal.sent).toEqual(['continue']);
    expect(restored.terminal.disposed).toBe(false);
  });

  it('keeps the first duplicate restored handle and disposes later handles', () => {
    const restored = [fakeRestored(7), fakeRestored(7)];
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost(restored);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions((id) => (id === 7 ? 'resume' : 'ignore'))).toEqual({
      resume: [7],
      idle: [],
    });
    expect(restored[0]!.terminal.disposed).toBe(false);
    expect(restored[1]!.terminal.disposed).toBe(true);
    mgr.openSession(adapter, 7, '/wt/a');
    expect(terminals).toHaveLength(0);
  });

  it('keeps a tagged non-resumable terminal in recoverable idle state', () => {
    const restored = [fakeRestored(8)];
    const { host } = fakeHost(restored);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions(() => 'idle')).toEqual({
      resume: [],
      idle: [8],
    });
    expect(restored[0]!.terminal.disposed).toBe(false);
  });

  it('ignores untagged terminals', () => {
    const unrelated = fakeRestored(9).terminal;
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions(() => 'resume')).toEqual({ resume: [], idle: [] });
    expect(unrelated.disposed).toBe(false);
  });

  it('ignores foreign restored terminals without disposing them', () => {
    const foreign = fakeRestored(8);
    const { host } = fakeHost([foreign]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions(() => 'ignore')).toEqual({ resume: [], idle: [] });
    expect(foreign.terminal.disposed).toBe(false);
  });

  it('ignores restored terminals when this window has no current project', () => {
    const restored = fakeRestored(8);
    const { host } = fakeHost([restored]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.reconcileRestoredSessions(() => 'ignore')).toEqual({ resume: [], idle: [] });
    expect(restored.terminal.disposed).toBe(false);
  });

  it('openSession creates a terminal in the worktree cwd', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a');
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.cwd).toBe('/wt/a');
    expect(terminals[0]!.hideFromUser).toBeUndefined();
  });

  it('names the terminal by ticket key with the title as description', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a', { key: 'PROJ-42', title: 'Fix login' });
    expect(terminals[0]!.name).toBe('Karst: PROJ-42');
    expect(terminals[0]!.description).toBe('Fix login');
  });

  it('adds the account name to the description when the account is not default', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a', { key: 'PROJ-42', title: 'Fix login' }, undefined, undefined, undefined, undefined, undefined, [], { account: 'work' });
    expect(terminals[0]!.description).toBe('Fix login · account: work');
    mgr.openSession(adapter, 2, '/wt/b', { key: 'PROJ-43', title: 'Other' }, undefined, undefined, undefined, undefined, undefined, [], { account: 'default' });
    expect(terminals[1]!.description).toBe('Other');
  });

  it('shows the session quota line for a direct ssh launch instead of the host account (D826)', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a', { key: 'PROJ-42', title: 'Fix login' }, undefined, undefined, undefined, undefined, undefined, [], {
      account: 'work',
      quotaLine: 'claude ssh · devbox quota: unknown (remote login)',
    });
    expect(terminals[0]!.description).toBe('claude ssh · devbox quota: unknown (remote login)');
    expect(terminals[0]!.description).not.toContain('account: work');
  });

  it('uses the naming bag for terminal name, icon and color when provided', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(
      adapter,
      1,
      '/wt/a',
      { key: 'PROJ-42', title: 'Fix login' },
      undefined,
      undefined,
      undefined,
      undefined,
      {
        name: 'Karst: PROJ-42 · impl',
        iconPath: '/store/icons/karst-blue.svg',
        color: 'terminal.ansiBlue',
      },
    );
    expect(terminals[0]!.name).toBe('Karst: PROJ-42 · impl');
    expect(terminals[0]!.iconPath).toBe('/store/icons/karst-blue.svg');
    expect(terminals[0]!.color).toBe('terminal.ansiBlue');
    // The bag carries the whole rendered name — no separate description fold.
    expect(terminals[0]!.description).toBeUndefined();
  });

  it('launches the agent under the terminal display name, so both read alike', () => {
    const { adapter, calls } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(
      adapter,
      1,
      '/wt/a',
      { key: 'PROJ-42', title: 'Fix login' },
      undefined,
      undefined,
      undefined,
      undefined,
      { name: 'Karst: PROJ-42 — Fix login' },
    );
    expect(calls[0]!.sessionName).toBe('Karst: PROJ-42 — Fix login');
    expect(calls[0]!.sessionName).toBe(terminals[0]!.name);
  });

  it('names the agent session from the fallback terminal name when no naming bag is given', () => {
    const { adapter, calls } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a', { key: 'PROJ-42', title: 'Fix login' });
    expect(calls[0]!.sessionName).toBe(terminals[0]!.name);
  });

  it('falls back to T<id> in the name when no key is given', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');
    expect(terminals[0]!.name).toBe('Karst: T7');
  });

  it('passes a provider-neutral hook channel to the selected adapter', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a');
    expect(calls[0]!.hookChannel).toEqual(channel);
  });

  it('uses the adapter supplied for each new session', () => {
    const a = fakeAdapter('claude');
    const b = fakeAdapter('codex');
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(a.adapter, 1, '/wt/a');
    mgr.openSession(b.adapter, 2, '/wt/b');

    expect(terminals.map((terminal) => terminal.shellPath)).toEqual([
      'claude',
      'codex',
    ]);
  });

  it('launches the opencode binary when the opencode adapter is selected', () => {
    const { adapter } = fakeAdapter('opencode');
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a');

    expect(terminals.map((t) => t.shellPath)).toEqual(['opencode']);
  });

  it('keeps the adapter that created an existing ticket session', () => {
    const first = fakeAdapter('codex');
    const second = fakeAdapter('claude');
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(first.adapter, 1, '/wt/a');
    mgr.openSession(second.adapter, 1, '/wt/a');

    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.shellPath).toBe('codex');
  });

  it('the adapter cwd matches the terminal cwd (interactive scoped to worktree)', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 2, '/wt/b');
    expect((calls[0] as { cwd: string }).cwd).toBe('/wt/b');
  });

  it('re-opening the same ticket focuses the existing terminal (no duplicate)', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a');
    mgr.openSession(adapter, 1, '/wt/a');
    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.shown).toBe(2);
  });

  it('separate tickets get separate terminals', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    mgr.openSession(adapter, 2, '/wt/b');
    expect(terminals).toHaveLength(2);
  });

  it('focusSession reveals an open terminal', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    const before = terminals[0]!.shown;
    mgr.focusSession(1);
    expect(terminals[0]!.shown).toBe(before + 1);
  });

  it('focusSession can reveal without stealing focus', () => {
    // The dashboard binding reveals the terminal beside a panel the user just
    // clicked — taking focus there would yank the caret out from under them and
    // put the two bound surfaces into a focus ping-pong.
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    mgr.focusSession(1, true);
    expect(terminals[0]!.shownPreserveFocus.at(-1)).toBe(true);
  });

  it('nudge types a prompt without revealing the IDE terminal', () => {
    // The gate now runs while the session is still open, so a failed gate has to
    // reach the agent that is already sitting at its prompt — openSession would
    // only focus the terminal and drop the brief on the floor.
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    const before = terminals[0]!.shown;

    expect(mgr.nudge(1, 'review failed: lint')).toBe(true);
    expect(terminals[0]!.sent).toEqual(['review failed: lint']);
    expect(terminals[0]!.shown).toBe(before);
  });

  it('can launch an automated continuation without revealing the IDE terminal', () => {
    const { adapter } = fakeAdapter('codex');
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(
      adapter,
      1,
      '/wt/a',
      undefined,
      'continue',
      undefined,
      undefined,
      'session-1',
      undefined,
      [],
      { reveal: false },
    );

    expect(terminals).toHaveLength(1);
    expect(terminals[0]!.shown).toBe(0);
    expect(terminals[0]!.hideFromUser).toBeUndefined();
  });

  it('keeps an automated re-open of an existing terminal in the background', () => {
    const { adapter } = fakeAdapter('codex');
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');

    mgr.openSession(
      adapter,
      1,
      '/wt/a',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
      { reveal: false },
    );

    expect(terminals[0]!.shown).toBe(1);
  });

  it('opens a closed automated continuation with reveal disabled', () => {
    const open = vi.fn();
    const sessions = { nudge: vi.fn(() => false) };

    expect(continueSessionInBackground(sessions, open, 7, 'fix it')).toBe(false);
    expect(open).toHaveBeenCalledWith(7, { reveal: false });
  });

  it('nudges a live automated continuation without opening another session', () => {
    const open = vi.fn();
    const sessions = { nudge: vi.fn(() => true) };

    expect(continueSessionInBackground(sessions, open, 7, 'fix it')).toBe(true);
    expect(sessions.nudge).toHaveBeenCalledWith(7, 'fix it');
    expect(open).not.toHaveBeenCalled();
  });

  // A revived terminal is the live agent; the map is only this host's bookkeeping
  // and is empty after a reload. Nudging had no adoption step, so a failed gate
  // opened a SECOND agent beside the one still sitting at its prompt.
  it('nudges a revived terminal this host has not tracked yet', () => {
    const revived = fakeRestored(7);
    const { host } = fakeHost([revived]);
    const adopted: Array<[number, string | undefined]> = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      (ticketId, id) => adopted.push([ticketId, id]),
    );

    expect(mgr.nudge(7, 'the uat gate failed')).toBe(true);
    expect(revived.terminal.sent).toEqual(['the uat gate failed']);
    // The nudge is automated: it must never yank the user out of what they are doing.
    expect(revived.terminal.shown).toBe(0);
    expect(mgr.isOpen(7)).toBe(true);
    expect(adopted).toEqual([[7, undefined]]);
  });

  it('does not nudge a revived terminal whose agent already exited', () => {
    const revived = { ...fakeRestored(7), exited: true };
    const { host } = fakeHost([revived]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.nudge(7, 'the uat gate failed')).toBe(false);
    expect(revived.terminal.sent).toEqual([]);
    expect(mgr.isOpen(7)).toBe(false);
  });

  it('nudge collapses a multi-line prompt to one typed line', () => {
    vi.useFakeTimers();
    try {
      const { adapter } = fakeAdapter();
      const { host, terminals } = fakeHost();
      const mgr = new DefaultedSessionManager(host, channelFor);
      mgr.openSession(adapter, 1, '/wt/a');

      mgr.nudge(1, 'The review gate failed.\n\nIt reported: gates failed: test\n\nThen: fire the marker');
      expect(terminals[0]!.sent).toEqual([
        'The review gate failed. It reported: gates failed: test Then: fire the marker',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('nudge reports no live session rather than silently dropping the prompt', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    expect(mgr.nudge(99, 'anything')).toBe(false);
  });

  // MAILBOX-DELIVERY-RELIABLE-SUBMIT: a core's TUI reads the typed burst as a
  // paste, so a newline appended to the text never submits. `nudge` types the
  // text with `addNewLine=false`, waits the core's measured window, then sends
  // the submit `\r` as its own keystroke. A per-terminal FIFO serializes nudges
  // so two inside one window cannot merge into `AB`.
  describe('typed nudge delivery (MAILBOX-DELIVERY-RELIABLE-SUBMIT)', () => {
    it('types without a newline, waits the adapter delay, then submits with a bare CR', async () => {
      vi.useFakeTimers();
      try {
        const { adapter } = fakeAdapter('claude', 42);
        const { host, terminals } = fakeHost();
        const mgr = new DefaultedSessionManager(host, channelFor);
        mgr.openSession(adapter, 1, '/wt/a');

        expect(mgr.nudge(1, 'review failed: lint')).toBe(true);
        expect(terminals[0]!.sent).toEqual(['review failed: lint']);
        expect(terminals[0]!.sentNewLine).toEqual([false]);

        await vi.advanceTimersByTimeAsync(41);
        expect(terminals[0]!.sent).toEqual(['review failed: lint']);

        await vi.advanceTimersByTimeAsync(1);
        expect(terminals[0]!.sent).toEqual(['review failed: lint', '\r']);
        expect(terminals[0]!.sentNewLine).toEqual([false, false]);
      } finally {
        vi.useRealTimers();
      }
    });

    it('submits two back-to-back nudges as two separate lines', async () => {
      vi.useFakeTimers();
      try {
        const { adapter } = fakeAdapter('codex', 60);
        const { host, terminals } = fakeHost();
        const mgr = new DefaultedSessionManager(host, channelFor);
        mgr.openSession(adapter, 1, '/wt/a');

        mgr.nudge(1, 'first');
        mgr.nudge(1, 'second');
        // The second line waits — only the first is on screen.
        expect(terminals[0]!.sent).toEqual(['first']);

        await vi.advanceTimersByTimeAsync(60);
        expect(terminals[0]!.sent).toEqual(['first', '\r', 'second']);
        await vi.advanceTimersByTimeAsync(60);
        expect(terminals[0]!.sent).toEqual(['first', '\r', 'second', '\r']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('sends exactly one submit per nudge', async () => {
      vi.useFakeTimers();
      try {
        const { adapter } = fakeAdapter('opencode', 50);
        const { host, terminals } = fakeHost();
        const mgr = new DefaultedSessionManager(host, channelFor);
        mgr.openSession(adapter, 1, '/wt/a');

        mgr.nudge(1, 'a');
        mgr.nudge(1, 'b');
        mgr.nudge(1, 'c');
        await vi.advanceTimersByTimeAsync(150);

        expect(terminals[0]!.sent.filter((line) => line === '\r')).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('carries a long fix brief as a single typed line with one submit', async () => {
      vi.useFakeTimers();
      try {
        const { adapter } = fakeAdapter('claude', 120);
        const { host, terminals } = fakeHost();
        const mgr = new DefaultedSessionManager(host, channelFor);
        mgr.openSession(adapter, 1, '/wt/a');
        const brief = `UAT gate failed.\n\n${'detail '.repeat(800)}`;

        mgr.nudge(1, brief);
        await vi.advanceTimersByTimeAsync(120);

        expect(terminals[0]!.sent[0]).toBe(brief.replace(/\s+/g, ' ').trim());
        expect(terminals[0]!.sent).toHaveLength(2);
        expect(terminals[0]!.sent[1]).toBe('\r');
      } finally {
        vi.useRealTimers();
      }
    });

    it('drops a pending nudge when the terminal closes', async () => {
      vi.useFakeTimers();
      try {
        const { adapter } = fakeAdapter('claude', 120);
        const { host, terminals } = fakeHost();
        const mgr = new DefaultedSessionManager(host, channelFor);
        mgr.openSession(adapter, 1, '/wt/a');

        mgr.nudge(1, 'first');
        mgr.nudge(1, 'second');
        terminals[0]!.dispose();
        await vi.advanceTimersByTimeAsync(500);

        // Neither the in-flight submit nor the queued second line fires.
        expect(terminals[0]!.sent).toEqual(['first']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('uses each core\u2019s measured submit delay for the typed route', async () => {
      const matrix: Array<[string, number]> = [
        ['claude', 120],
        ['codex', 60],
        ['opencode', 60],
        ['opencode2', 60],
        ['antigravity', 250],
      ];
      for (const [core, delay] of matrix) {
        vi.useFakeTimers();
        try {
          const { adapter } = fakeAdapter(core, delay);
          const { host, terminals } = fakeHost();
          const mgr = new DefaultedSessionManager(host, channelFor);
          mgr.openSession(adapter, 1, '/wt/a');

          mgr.nudge(1, `pointer for ${core}`);
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(terminals[0]!.sent, `${core}: submit must wait its delay`).toEqual([
            `pointer for ${core}`,
          ]);
          await vi.advanceTimersByTimeAsync(1);
          expect(terminals[0]!.sent, `${core}: submit at its delay`).toEqual([
            `pointer for ${core}`,
            '\r',
          ]);
        } finally {
          vi.useRealTimers();
        }
      }
    });

    it('a core switch leaves nothing queued on the replacement terminal', async () => {
      vi.useFakeTimers();
      try {
        const first = fakeAdapter('claude', 120);
        const second = fakeAdapter('codex', 60);
        const { host, terminals } = fakeHost();
        const mgr = new DefaultedSessionManager(host, channelFor);

        mgr.openSession(first.adapter, 7, '/wt/a');
        mgr.nudge(7, 'old core line');
        // The switch disposes the claude terminal and launches codex.
        mgr.disposeSession(7);
        mgr.openSession(second.adapter, 7, '/wt/a');
        mgr.nudge(7, 'new core line');

        await vi.advanceTimersByTimeAsync(120);

        // The retired terminal never submitted its queued line; the new one
        // used its own (shorter) window and submitted exactly once.
        expect(terminals[0]!.sent).toEqual(['old core line']);
        expect(terminals[1]!.sent).toEqual(['new core line', '\r']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a revived terminal this window did not launch starts with an empty queue', async () => {
      vi.useFakeTimers();
      try {
        const revived = fakeRestored(7);
        const { host } = fakeHost([revived]);
        const mgr = new DefaultedSessionManager(host, channelFor);

        // Adopted, never launched here: the nudge types immediately (no
        // leftover line from any earlier terminal instance).
        expect(mgr.nudge(7, 'pointer')).toBe(true);
        expect(revived.terminal.sent).toEqual(['pointer']);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('revealSession reveals an open terminal, like focusSession', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    const before = terminals[0]!.shown;
    expect(mgr.revealSession(1)).toBe(true);
    expect(terminals[0]!.shown).toBe(before + 1);
  });

  // The inside panel's "Open session" reveal must adopt a revived terminal
  // exactly like `nudge` does — a reload empties this window's `terminals`
  // map while the agent it forgot is still running, and the dispatch that
  // called this already proved a live implementation run exists.
  it('revealSession adopts a revived terminal this host has not tracked yet', () => {
    const revived = fakeRestored(7);
    const { host } = fakeHost([revived]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.revealSession(7)).toBe(true);
    expect(revived.terminal.shown).toBe(1);
    expect(mgr.isOpen(7)).toBe(true);
  });

  it('revealSession on a ticket with no live or revivable session is a no-op', () => {
    const { host } = fakeHost([]);
    const mgr = new DefaultedSessionManager(host, channelFor);
    expect(mgr.revealSession(99)).toBe(false);
  });

  it('focusSession on an unopened ticket is a no-op', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    expect(() => mgr.focusSession(99)).not.toThrow();
  });

  it('a closed terminal is dropped so re-open creates a new one', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    terminals[0]!.dispose();
    mgr.openSession(adapter, 1, '/wt/a');
    expect(terminals).toHaveLength(2);
  });

  it('passes initialPrompt to buildInteractiveCommand on a fresh launch', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt', { key: 'K-1', title: 't' }, 'seed prompt');

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.objectContaining({ cwd: '/wt', initialPrompt: 'seed prompt' })
    );
  });

  it('launches a ticket session under the attended policy', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt', { key: 'K-1', title: 't' });

    expect(calls[0]).toEqual(expect.objectContaining({ policy: 'attended' }));
  });

  it('threads extraArgs (materialized approach) to buildInteractiveCommand', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt', { key: 'K-1', title: 't' }, 'seed', ['--plugin-dir', '/p']);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(
      expect.objectContaining({ cwd: '/wt', initialPrompt: 'seed', extraArgs: ['--plugin-dir', '/p'] }),
    );
  });

  it('forwards resume to buildInteractiveCommand', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt', { key: 'K-1' }, 'seed', undefined, undefined, 'sess-7');

    expect(calls).toHaveLength(1);
    expect((calls[0] as { resume?: string }).resume).toBe('sess-7');
  });

  it('pre-trusts the worktree before building the launch command', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const order: string[] = [];
    const trusted: string[] = [];
    adapter.ensureWorkspaceTrusted = (cwd) => {
      order.push('trust');
      trusted.push(cwd);
    };
    const build = adapter.buildInteractiveCommand;
    adapter.buildInteractiveCommand = (opts) => {
      order.push('build');
      return build(opts);
    };
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    // A fresh worktree is untrusted; the hook must run for exactly the cwd the
    // terminal spawns in, before the command is built (T661).
    expect(trusted).toEqual(['/wt/a']);
    expect(order).toEqual(['trust', 'build']);
    expect(calls).toHaveLength(1);
  });

  it('defers the terminal until an async trust hook resolves (no blocked host)', async () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    adapter.ensureWorkspaceTrusted = () => gate;
    const mgr = new DefaultedSessionManager(host, channelFor);

    const opened = mgr.openSession(adapter, 1, '/wt/a');
    // The hook returned a promise (a contended lock): the terminal must not be
    // created until the record lands — but the host's event loop never blocked.
    expect(terminals).toHaveLength(0);
    release();
    await opened;
    expect(terminals).toHaveLength(1);
  });

  it('does not re-seed on re-open (focus path skips buildInteractiveCommand)', () => {
    const { adapter, calls } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt', undefined, 'seed prompt');
    mgr.openSession(adapter, 1, '/wt', undefined, 'seed prompt');

    expect(calls).toHaveLength(1);
  });

  it('isOpen reports true only for a ticket with a live terminal', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a');

    expect(mgr.isOpen(1)).toBe(true);
    expect(mgr.isOpen(2)).toBe(false);
  });

  it('isOpen goes false again once the terminal closes', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 1, '/wt/a');
    terminals[0]!.dispose();

    expect(mgr.isOpen(1)).toBe(false);
  });

  it('disposes an unready recovery terminal so a retry can create a replacement', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost([], true);
    const observedCloses: number[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      (ticketId) => observedCloses.push(ticketId),
    );
    mgr.openSession(adapter, 1, '/wt/a');

    mgr.disposeSession(1);
    mgr.openSession(adapter, 1, '/wt/a');
    host.flushCloseEvents();

    expect(terminals).toHaveLength(2);
    expect(terminals[0]!.disposed).toBe(true);
    expect(mgr.isOpen(1)).toBe(true);
    expect(observedCloses).toEqual([1]);
  });

  it('does not adopt a recently-disposed terminal when VS Code still lists it', () => {
    // Simulates the agent core switch race: disposeSession disposes the
    // terminal, but VS Code's async cleanup has not yet delivered its close
    // event, so the disposed terminal is still listed in `window.terminals`
    // with no `exitStatus`. A subsequent openSession must create a fresh
    // terminal instead of adopting the disposed one (whose `.show()` throws
    // "Terminal has already been disposed").
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost([], true);
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');
    expect(terminals).toHaveLength(1);

    // Dispose the session (karst-initiated, not VS Code); the close event is
    // still pending, exactly like the real async gap.
    mgr.disposeSession(7);

    // VS Code still lists the disposed terminal in `window.terminals`.
    host.restoreCreatedTerminals();

    // openSession must NOT adopt the disposed terminal.
    mgr.openSession(adapter, 7, '/wt/a');

    expect(terminals).toHaveLength(2);
    expect(terminals[0]!.disposed).toBe(true);
    expect(terminals[1]!.disposed).toBe(false);
    expect(mgr.isOpen(7)).toBe(true);
  });

  it('holds the disposed-terminal guard until the disposed terminal closes, not a newer session', () => {
    // A newer session closing first must not release the guard: the disposed
    // terminal is still listed in `window.terminals` while its own close is
    // pending, and re-adopting it would throw "Terminal has already been
    // disposed".
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost([], true);
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');
    mgr.disposeSession(7);
    mgr.openSession(adapter, 7, '/wt/a');
    host.restoreCreatedTerminals();

    // The replacement session's close is delivered while the disposed
    // terminal's own close is still pending.
    closeWithExitCode(terminals[1]!, 0);
    host.restoreCreatedTerminals();

    // A third open must still create a fresh terminal, never adopt the corpse.
    mgr.openSession(adapter, 7, '/wt/a');

    expect(terminals).toHaveLength(3);
    expect(terminals[2]!.disposed).toBe(false);
    expect(mgr.isOpen(7)).toBe(true);
  });

  it('cleans owned assets exactly once when deliberately disposed without replacement', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost([], true);
    const cleanup = vi.fn();
    const mgr = new DefaultedSessionManager(host, channelFor, undefined, cleanup);

    mgr.openSession(adapter, 1, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [
      '/wt/a/.codex/karst/retired',
    ]);
    mgr.disposeSession(1);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('/wt/a', ['/wt/a/.codex/karst/retired']);

    host.flushCloseEvents();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('cleans retired assets without letting its delayed close clean different replacement assets', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost([], true);
    const cleanup = vi.fn();
    const mgr = new DefaultedSessionManager(host, channelFor, undefined, cleanup);

    mgr.openSession(adapter, 1, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [
      '/wt/a/.codex/karst/retired',
    ]);
    mgr.disposeSession(1);
    mgr.openSession(adapter, 1, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [
      '/wt/a/.codex/karst/replacement',
    ]);

    expect(cleanup.mock.calls).toEqual([
      ['/wt/a', ['/wt/a/.codex/karst/retired']],
    ]);

    host.flushCloseEvents();
    expect(cleanup.mock.calls).toEqual([
      ['/wt/a', ['/wt/a/.codex/karst/retired']],
    ]);
    expect(mgr.isOpen(1)).toBe(true);

    terminals[1]!.dispose();
    host.flushCloseEvents();
    expect(cleanup.mock.calls).toEqual([
      ['/wt/a', ['/wt/a/.codex/karst/retired']],
      ['/wt/a', ['/wt/a/.codex/karst/replacement']],
    ]);
  });

  it('does not clean replacement assets when the old terminal closes late', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost([], true);
    const cleanup = vi.fn();
    const mgr = new DefaultedSessionManager(host, channelFor, undefined, cleanup);

    mgr.openSession(adapter, 1, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [
      '/wt/a/.codex/active',
    ]);
    mgr.disposeSession(1);
    mgr.openSession(adapter, 1, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [
      '/wt/a/.codex/active',
    ]);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenLastCalledWith('/wt/a', ['/wt/a/.codex/active']);

    host.flushCloseEvents();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(mgr.isOpen(1)).toBe(true);

    terminals[1]!.dispose();
    host.flushCloseEvents();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(cleanup).toHaveBeenLastCalledWith('/wt/a', ['/wt/a/.codex/active']);
  });

  it('invokes onDidCloseSession with the ticket id after the terminal closes (isOpen already false)', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const closed: number[] = [];
    const mgr = new DefaultedSessionManager(host, channelFor, (id) => {
      // the map entry must be gone before the callback runs, so a sweep sees no live session
      expect(mgr.isOpen(id)).toBe(false);
      closed.push(id);
    });

    mgr.openSession(adapter, 7, '/wt/a');
    expect(closed).toEqual([]); // not called on open
    terminals[0]!.dispose();

    expect(closed).toEqual([7]);
  });

  it('cleans adapter-owned paths after the terminal closes', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const cleanup = vi.fn();
    const mgr = new DefaultedSessionManager(host, channelFor, undefined, cleanup);

    mgr.openSession(
      adapter,
      1,
      '/wt/a',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ['/wt/a/.agents/skills/karst-rpi'],
    );
    terminals[0]!.dispose();

    expect(cleanup).toHaveBeenCalledWith('/wt/a', [
      '/wt/a/.agents/skills/karst-rpi',
    ]);
  });

  it('reports a resume launch that dies before starting (e.g. `--resume` on a stale session id)', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const failedResumes: number[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      undefined,
      (ticketId) => failedResumes.push(ticketId),
    );

    mgr.openSession(adapter, 1, '/wt/a', undefined, 'seed', undefined, undefined, 'sess-stale');
    closeWithExitCode(terminals[0]!, 1);

    expect(failedResumes).toEqual([1]);
  });

  it('reports a failed resume only after retiring the failed launch', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const events: string[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      () => events.push('session-closed'),
      undefined,
      () => events.push('terminal-closed'),
      undefined,
      () => {
        events.push('resume-failed');
        mgr.openSession(adapter, 1, '/wt/a', undefined, 'fresh seed');
      },
    );

    mgr.openSession(adapter, 1, '/wt/a', undefined, 'resume seed', undefined, undefined, 'sess-stale');
    closeWithExitCode(terminals[0]!, 1);

    expect(events).toEqual(['session-closed', 'terminal-closed', 'resume-failed']);
    expect(terminals).toHaveLength(2);
    expect(mgr.isOpen(1)).toBe(true);
  });

  it('preserves hidden recovery options when reporting a failed resume', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const failures: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      undefined,
      (_ticketId, options) => failures.push(options),
    );

    mgr.openSession(
      adapter,
      1,
      '/wt/a',
      undefined,
      'seed',
      undefined,
      undefined,
      'sess-stale',
      undefined,
      [],
      { reveal: false, recovery: true },
    );
    closeWithExitCode(terminals[0]!, 1);

    expect(failures).toEqual([expect.objectContaining({ reveal: false, recovery: true })]);
  });

  it('does not report a resume failure when the resumed session exits cleanly', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const failedResumes: number[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      undefined,
      (ticketId) => failedResumes.push(ticketId),
    );

    mgr.openSession(adapter, 1, '/wt/a', undefined, 'seed', undefined, undefined, 'sess-ok');
    closeWithExitCode(terminals[0]!, 0);

    expect(failedResumes).toEqual([]);
  });

  it('does not report a resume failure for a fresh (non-resume) launch', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const failedResumes: number[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      undefined,
      (ticketId) => failedResumes.push(ticketId),
    );

    mgr.openSession(adapter, 1, '/wt/a', undefined, 'seed');
    closeWithExitCode(terminals[0]!, 1);

    expect(failedResumes).toEqual([]);
  });

  it('does not report a resume failure for an adopted restored terminal', () => {
    const restored = fakeRestored(7);
    const { host } = fakeHost([restored]);
    const failedResumes: number[] = [];
    const mgr = new DefaultedSessionManager(
      host,
      channelFor,
      undefined,
      undefined,
      undefined,
      undefined,
      (ticketId) => failedResumes.push(ticketId),
    );

    mgr.reconcileRestoredSessions(() => 'resume');
    restored.terminal.disposeHandler?.({ code: 1 });

    expect(failedResumes).toEqual([]);
  });

  it('also cleans paths generated while building the interactive command', () => {
    const { adapter } = fakeAdapter();
    adapter.buildInteractiveCommand = () => ({
      command: 'codex',
      args: [],
      env: {},
      ownedPaths: ['/wt/a/.codex/karst'],
    });
    const { host, terminals } = fakeHost();
    const cleanup = vi.fn();
    const mgr = new DefaultedSessionManager(host, channelFor, undefined, cleanup);

    mgr.openSession(adapter, 1, '/wt/a');
    terminals[0]!.dispose();

    expect(cleanup).toHaveBeenCalledWith('/wt/a', ['/wt/a/.codex/karst']);
  });

  it('invokes onLaunchPrepared for a fresh launch, carrying the allocated launch id', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a');

    expect(prepared).toEqual([{ ticketId: 7, launchId, resume: false, switchLaunch: false, seedTelemetry: { seedChars: 0, guidePointer: false } }]);
  });

  it('an ordinary resume launch records resume: true', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a', undefined, 'seed', undefined, undefined, 'sess-7');

    expect(prepared).toEqual([{ ticketId: 7, launchId, resume: true, switchLaunch: false, seedTelemetry: { seedChars: 4, guidePointer: false } }]);
  });

  it('an agent switch launch records switchLaunch: true', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined,
      undefined, [], { allowResume: false, providerReady: true });

    expect(prepared).toEqual([{ ticketId: 7, launchId, resume: false, switchLaunch: true, seedTelemetry: { seedChars: 0, guidePointer: false } }]);
  });

  it('focusing an existing terminal invokes no launch callback', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a');
    mgr.openSession(adapter, 7, '/wt/a');

    expect(prepared).toHaveLength(1);
  });

  // Task 3: the host-only Fix assignment rides the prepared launch so the
  // eventual fix launch intent can be recorded with the CONFIGURED identity —
  // never re-resolved from live configuration after the launch is prepared.
  it('forwards the host-only assignment override into the prepared-launch info', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined,
      undefined, [], { assignment: { agentName: 'UAT Fix Agent', provider: 'codex', model: 'sol' } });

    expect(prepared).toEqual([{
      ticketId: 7,
      launchId,
      resume: false,
      switchLaunch: false,
      assignment: { agentName: 'UAT Fix Agent', provider: 'codex', model: 'sol' },
      seedTelemetry: { seedChars: 0, guidePointer: false },
    }]);
  });

  it('carries no assignment when the launch options set none', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a');

    expect(prepared).toEqual([{ ticketId: 7, launchId, resume: false, switchLaunch: false, seedTelemetry: { seedChars: 0, guidePointer: false } }]);
  });

  // AGENT-INSTRUCTIONS-LAYER-PER item 8: the launch seam measures the
  // instruction layer (size + stable digest) alongside the seed, so the host
  // can record both onto the launch's process run.
  it('measures the instruction layer onto the prepared-launch telemetry', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: LaunchPreparedInfo[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );
    const body = '# Karst rules\nDo not edit.';

    mgr.openSession(
      adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined,
      undefined, [], { instructions: { path: '/wt/a/karst-instructions.md', body } },
    );

    const telemetry = prepared[0]!.seedTelemetry!;
    expect(telemetry.instructionsChars).toBe(body.length);
    expect(telemetry.instructionsHash).toBe(hashInstructions(body));
  });

  it('omits instruction telemetry when no instruction layer rides the launch', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const prepared: LaunchPreparedInfo[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(adapter, 7, '/wt/a');

    expect(prepared[0]!.seedTelemetry).not.toHaveProperty('instructionsChars');
    expect(prepared[0]!.seedTelemetry).not.toHaveProperty('instructionsHash');
  });

  it('exports KARST_INSTRUCTIONS only when an instruction layer rides the launch', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');
    expect(terminals[0]!.env).not.toHaveProperty(KARST_INSTRUCTIONS_ENV);

    mgr.openSession(
      adapter, 8, '/wt/b', undefined, undefined, undefined, undefined, undefined,
      undefined, [], {
        instructions: { path: '/wt/b/karst-instructions.md', body: 'rules' },
      },
    );
    expect(terminals[1]!.env[KARST_INSTRUCTIONS_ENV]).toBe('/wt/b/karst-instructions.md');
  });

  it('records the session identity snapshot and returns it on demand', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(
      adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined,
      undefined, [], {}, { provider: 'codex', model: 'sol' },
    );

    expect(mgr.sessionIdentity(7)).toEqual({ provider: 'codex', model: 'sol' });
    expect(mgr.sessionIdentity(99)).toBeNull();
  });

  it('carries the configured agent name in the recorded identity snapshot', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(
      adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined,
      undefined, [], {}, { provider: 'codex', model: 'sol', agentName: 'UAT Fix Agent' },
    );

    expect(mgr.sessionIdentity(7)).toEqual({
      provider: 'codex',
      model: 'sol',
      agentName: 'UAT Fix Agent',
    });
  });

  it('no identity is recorded when none was supplied at launch', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    mgr.openSession(adapter, 7, '/wt/a');

    expect(mgr.sessionIdentity(7)).toBeNull();
  });

  it('reports a ticket live only while its terminal is open', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.isLive(7)).toBe(false);
    mgr.openSession(adapter, 7, '/wt/a');
    expect(mgr.isLive(7)).toBe(true);
  });

  it('reports a revived handle live, adopting it without revealing it', () => {
    const restored = fakeRestored(7);
    const { host } = fakeHost([restored]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.isLive(7)).toBe(true);
    expect(mgr.isOpen(7)).toBe(true);
    // An automated continuation must not yank the user out of what they are doing.
    expect(restored.terminal.shown).toBe(0);
    // The adopted handle carries no recorded identity — the caller falls back.
    expect(mgr.sessionIdentity(7)).toBeNull();
  });

  it('restores a revived terminal\'s durable session identity when the host recovered it', () => {
    const restored = Object.assign(fakeRestored(7), {
      identity: { provider: 'codex', model: 'sol' },
    });
    const { host } = fakeHost([restored]);
    const mgr = new DefaultedSessionManager(host, channelFor);

    expect(mgr.isLive(7)).toBe(true);
    expect(mgr.sessionIdentity(7)).toEqual({ provider: 'codex', model: 'sol' });
  });

  it('adopting a revived terminal invokes no launch callback', () => {
    const restored = fakeRestored(7);
    const { host } = fakeHost([restored]);
    const prepared: unknown[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
    );

    mgr.openSession(fakeAdapter().adapter, 7, '/wt/a');

    expect(prepared).toHaveLength(0);
    expect(mgr.isOpen(7)).toBe(true);
  });

  it('terminal creation failure invokes onLaunchFailed with the launch id and rethrows', async () => {
    const { adapter } = fakeAdapter();
    const failingHost: TerminalHost = {
      createTerminal: () => {
        throw new Error('spawn failed');
      },
    };
    const prepared: unknown[] = [];
    const failed: string[] = [];
    const mgr = new DefaultedSessionManager(
      failingHost, channelFor, undefined, undefined, undefined, undefined, undefined,
      (info) => prepared.push(info),
      (launchId) => failed.push(launchId),
    );

    // `openSession` is async (its trust hook may await a contended lock), so a
    // launch failure surfaces as a rejection.
    await expect(mgr.openSession(adapter, 7, '/wt/a')).rejects.toThrow('spawn failed');
    expect(prepared).toHaveLength(1);
    expect(failed).toEqual([launchId]);
  });
});

describe('ticketIdFromTerminalEnv', () => {
  it('reads the ticket a terminal was launched for', () => {
    expect(ticketIdFromTerminalEnv({ [KARST_TICKET_ENV]: '42' })).toBe(42);
  });

  it('has no answer for a terminal karst did not launch', () => {
    // Every terminal in the window — the user's own shells included — reaches
    // this helper. Anything but a Karst launch must resolve to nothing.
    expect(ticketIdFromTerminalEnv(undefined)).toBeUndefined();
    expect(ticketIdFromTerminalEnv({})).toBeUndefined();
    expect(ticketIdFromTerminalEnv({ [KARST_TICKET_ENV]: undefined })).toBeUndefined();
  });

  it('refuses anything that is not a positive integer id', () => {
    // The value comes back out of the host's own environment record, so it is
    // typed as a string but never validated. `Number('')` is 0 and `Number(' 1')`
    // is 1 — both would silently address the wrong ticket, or none.
    for (const raw of ['', '0', '-1', '1.5', ' 1', '1abc', 'abc']) {
      expect(ticketIdFromTerminalEnv({ [KARST_TICKET_ENV]: raw })).toBeUndefined();
    }
  });
});

describe('sessionCloseReasonOf', () => {
  it.each<[number | undefined, string]>([
    [0, 'unknown'],
    [1, 'shutdown'],
    [2, 'process'],
    [3, 'user'],
    [4, 'extension'],
    [undefined, 'unknown'],
    [99, 'unknown'],
  ])('maps %s to %s', (reason, expected) => {
    expect(sessionCloseReasonOf(reason)).toBe(expected);
  });
});

describe('close hooks (D830)', () => {
  const channelFor = () => ({ endpointUrl: 'http://127.0.0.1:4567/hooks', configDir: '/runtime' });
  const sshRunner = (stop: () => Promise<'stopped' | 'failed' | 'untrusted'>): SessionRunner => ({
    kind: 'ssh',
    enforcesSandbox: false,
    placeInteractive: () => ({ cwd: '/wt/a', shellPath: 'ssh', shellArgs: [], env: {} }),
    stopRemoteSession: stop,
  });

  it('runs cleanupOwned first, then every hook with the close info', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const order: string[] = [];
    const cleanup = vi.fn(() => order.push('cleanup'));
    const mgr = new DefaultedSessionManager(host, channelFor, undefined, cleanup);
    mgr.openSession(adapter, 1, '/wt/a');
    mgr.addCloseHook(1, (info) => order.push(`first:${String(info.reason)}:${String(info.code)}`));
    mgr.addCloseHook(1, (info) => order.push(`second:${String(info.reason)}:${String(info.code)}`));

    terminals[0]!.disposeHandler?.({ code: 0, reason: 'user' });

    expect(order).toEqual(['cleanup', 'first:user:0', 'second:user:0']);
  });

  it('a throwing hook warns and does not block the next', () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const warnings: string[] = [];
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      (m) => warnings.push(m),
    );
    mgr.openSession(adapter, 1, '/wt/a');
    const ran = vi.fn();
    mgr.addCloseHook(1, () => {
      throw new Error('boom');
    });
    mgr.addCloseHook(1, ran);

    terminals[0]!.disposeHandler?.({ reason: 'user' });

    expect(ran).toHaveBeenCalledTimes(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/close hook failed: boom/);
  });

  it('disposeSession passes extension by default and replace when asked', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost();
    const seen: Array<string | undefined> = [];
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    mgr.openSession(adapter, 2, '/wt/a');
    mgr.addCloseHook(1, (info) => seen.push(info.reason));
    mgr.addCloseHook(2, (info) => seen.push(info.reason));

    mgr.disposeSession(1);
    mgr.disposeSession(2, { reason: 'replace' });

    expect(seen).toEqual(['extension', 'replace']);
  });

  it('a stale close of a replaced terminal does not run its hooks again', () => {
    const { adapter } = fakeAdapter();
    const { host } = fakeHost([], true); // closes are delivered late, like VS Code
    const hook = vi.fn();
    const mgr = new DefaultedSessionManager(host, channelFor);
    mgr.openSession(adapter, 1, '/wt/a');
    mgr.addCloseHook(1, hook);
    mgr.disposeSession(1, { reason: 'replace' });
    mgr.openSession(adapter, 1, '/wt/a');

    host.flushCloseEvents(); // the replaced terminal's delayed close

    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith({ reason: 'replace' });
  });

  it('the ssh launch stops the remote agent on an intended close only', async () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const stop = vi.fn(async () => 'stopped' as const);
    const mgr = new DefaultedSessionManager(host, channelFor);
    await mgr.openSession(adapter, 1, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [], {
      resolveRunner: () => Promise.resolve({ runner: sshRunner(stop), line: 'ssh (devbox)' }),
    });

    // A tmux detach / process exit keeps the remote agent.
    terminals[0]!.disposeHandler?.({ code: 0, reason: 'process' });
    expect(stop).not.toHaveBeenCalled();

    // A replace close keeps it too: the launch that follows kills and recreates it.
    await mgr.openSession(adapter, 2, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [], {
      resolveRunner: () => Promise.resolve({ runner: sshRunner(stop), line: 'ssh (devbox)' }),
    });
    mgr.disposeSession(2, { reason: 'replace' });
    expect(stop).not.toHaveBeenCalled();

    // An intended close stops it.
    await mgr.openSession(adapter, 3, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [], {
      resolveRunner: () => Promise.resolve({ runner: sshRunner(stop), line: 'ssh (devbox)' }),
    });
    terminals[2]!.disposeHandler?.({ reason: 'extension' });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('an unknown close reason warns with the ticket and keeps the agent', async () => {
    const { adapter } = fakeAdapter();
    const { host, terminals } = fakeHost();
    const warnings: string[] = [];
    const stop = vi.fn(async () => 'stopped' as const);
    const mgr = new DefaultedSessionManager(
      host, channelFor, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      (m) => warnings.push(m),
    );
    await mgr.openSession(adapter, 7, '/wt/a', undefined, undefined, undefined, undefined, undefined, undefined, [], {
      cliEntry: '/ext/dist/cli/main.js', dbPath: '/g/karst.db',
      resolveRunner: () => Promise.resolve({ runner: sshRunner(stop), line: 'ssh (devbox)' }),
    });

    terminals[0]!.disposeHandler?.({ reason: 'unknown' });

    expect(stop).not.toHaveBeenCalled();
    expect(warnings.join('\n')).toMatch(/ticket 7.*unknown/);
  });

  it('addCloseHook returns false for a ticket with no live terminal', () => {
    const { host } = fakeHost();
    const mgr = new DefaultedSessionManager(host, channelFor);
    expect(mgr.addCloseHook(9, () => undefined)).toBe(false);
  });
});
