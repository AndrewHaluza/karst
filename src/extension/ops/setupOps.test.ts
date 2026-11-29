import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repo } from '../../manifest/fixtures.js';
import type { CreateTerminalOpts, SessionCloseInfo, SessionTerminal, TerminalHost } from '../../ui/session.js';
import { KARST_TERMINAL_ICON_ID } from '../../ui/terminalNaming.js';
import { hashInstructions } from '../../agent/instructions.js';
import { FIRST_SETUP_KICKOFF, RERUN_SETUP_KICKOFF } from '../../setup/instructions.js';
import { configureOpencode2, resetOpencode2Config } from '../../agent/opencode2Binary.js';
import { createSetupOps, type SetupOpsDeps } from './setupOps.js';
import { trustKeyFor } from '../../agent/workspaceTrust.js';

interface Recorded {
  opts: CreateTerminalOpts;
  shown: number;
  close?: (info: SessionCloseInfo) => void;
}

function fakeHost(): { host: TerminalHost; created: Recorded[] } {
  const created: Recorded[] = [];
  const host: TerminalHost = {
    createTerminal(opts): SessionTerminal {
      const rec: Recorded = { opts, shown: 0 };
      created.push(rec);
      return {
        show: () => void rec.shown++,
        sendText: () => undefined,
        dispose: () => rec.close?.({}),
        onDidClose: (h) => void (rec.close = h),
      };
    },
  };
  return { host, created };
}

describe('setup ops', () => {
  let scratch: string;
  let created: Recorded[];
  let deps: SetupOpsDeps;
  let home: string;
  const messages: string[] = [];
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'karst-setup-'));
    // The launch pre-trusts the scan dir in the core's USER config. Point HOME
    // at a temp dir so no test mutates the operator's real config.
    home = mkdtempSync(join(tmpdir(), 'karst-setup-home-'));
    vi.stubEnv('HOME', home);
    const fake = fakeHost();
    created = fake.created;
    deps = {
      manifest: () => ({
        baselineBranch: 'main',
        repositories: { web: repo({ repoPath: '/src/web' }) },
      }),
      workspaceRoot: () => '/ws',
      defaultAgent: () => ({ provider: 'claude', model: 'opus' }),
      scratchDir: (id) => join(scratch, id),
      host: fake.host,
      cliEntry: () => '/dist/cli/main.js',
      dbPath: '/db/karst.db',
      manifestPath: () => '/ws/.karst/karst.yml',
      nextId: () => 'abc123',
      notify: { info: (m) => void messages.push(m), warn: (m) => void messages.push(m), error: async () => undefined },
    };
  });
  afterEach(() => {
    resetOpencode2Config();
    rmSync(scratch, { recursive: true, force: true });
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('writes an MCP config that carries the setup session and outbox, and passes it to the core', async () => {
    const ops = createSetupOps({ ...deps, nextId: () => 'mcp1' });
    await ops.create();
    const path = join(scratch, 'mcp1', 'mcp-config.json');
    const cfg = JSON.parse(readFileSync(path, 'utf8')) as { mcpServers: { karst: { args: string[]; env: Record<string, string> } } };
    expect(cfg.mcpServers.karst.args).toEqual(['/dist/cli/main.js', 'mcp', 'serve', '--db', '/db/karst.db', '--manifest', '/ws/.karst/karst.yml']);
    expect(cfg.mcpServers.karst.env).toEqual({
      KARST_SETUP_SESSION: 'mcp1',
      KARST_SETUP_OUTBOX: join(scratch, 'mcp1', 'outbox'),
    });
    expect(created[0]!.opts.shellArgs).toContain(path);
  });

  it('writes no MCP config without a CLI entry or a database path', async () => {
    await createSetupOps({ ...deps, nextId: () => 'nc1', cliEntry: () => undefined }).create();
    await createSetupOps({ ...deps, nextId: () => 'nd1', dbPath: '' }).create();
    expect(existsSync(join(scratch, 'nc1', 'mcp-config.json'))).toBe(false);
    expect(existsSync(join(scratch, 'nd1', 'mcp-config.json'))).toBe(false);
  });

  it('writes no MCP config for a core without per-launch MCP', async () => {
    const ops = createSetupOps({ ...deps, nextId: () => 'agy1', defaultAgent: () => ({ provider: 'antigravity', model: null }), confirmUnsafeCore: async () => true });
    await ops.create();
    expect(existsSync(join(scratch, 'agy1', 'mcp-config.json'))).toBe(false);
  });

  it('writes the owner marker into the scratch before the terminal starts', async () => {
    const ops = createSetupOps({ ...deps, nextId: () => 'own1' });
    await ops.create();
    expect(JSON.parse(readFileSync(join(scratch, 'own1', 'owner.json'), 'utf8'))).toEqual({
      workspaceRoot: '/ws',
      manifestPath: '/ws/.karst/karst.yml',
    });
  });

  it('pre-trusts the setup scratch dir before launching a core that prompts', async () => {
    const logs: string[] = [];
    const ops = createSetupOps({ ...deps, debug: (m) => logs.push(m) });
    expect(await ops.create()).toBe(true);
    // The real claude adapter writes the record through the seam — proof the
    // launch site calls the hook with the cwd it spawns in (T661).
    const claude = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    expect(claude.projects[trustKeyFor(join(scratch, 'abc123'))]?.hasTrustDialogAccepted).toBe(true);
    expect(logs.join('\n')).toContain('[trust] claude: recorded folder trust');
  });

  it('launches a read-only agent in the scratch dir with the setup env', async () => {
    const ops = createSetupOps(deps);
    expect(await ops.create()).toBe(true);
    const { opts } = created[0]!;
    expect(opts.cwd).toBe(join(scratch, 'abc123'));
    expect(opts.name).toBe('Sabc123 Workspace setup');
    expect(opts.iconPath).toBe(KARST_TERMINAL_ICON_ID);
    expect(opts.shellArgs).toEqual(expect.arrayContaining(['--disallowedTools', 'Edit']));
    const instructionsPath = opts.env!.KARST_INSTRUCTIONS!;
    expect(readFileSync(instructionsPath, 'utf8')).toContain('karst SETUP session');
    expect(opts.env).toEqual(expect.objectContaining({
      KARST_SETUP_SESSION: 'abc123',
      KARST_CLI: '/dist/cli/main.js',
      KARST_DB: '/db/karst.db',
      KARST_MANIFEST: '/ws/.karst/karst.yml',
      KARST_SETUP_OUTBOX: join(opts.cwd, 'outbox'),
    }));
    expect(existsSync(join(opts.cwd, 'outbox'))).toBe(true);
    expect(ops.isLive('abc123')).toBe(true);
    expect(created[0]!.shown).toBe(1);
  });

  it('exports the configured opencode2 binary and home to the setup session', async () => {
    configureOpencode2({ binaryPath: '/bin/opencode', home: '/gs/opencode2' });
    const ops = createSetupOps(deps);
    expect(await ops.create()).toBe(true);
    expect(created[0]!.opts.env).toEqual(expect.objectContaining({
      KARST_OPENCODE2_BINARY: '/bin/opencode',
      KARST_OPENCODE2_HOME: '/gs/opencode2',
    }));
  });

  it('exports no opencode2 env when the binary path is unset', async () => {
    const ops = createSetupOps(deps);
    expect(await ops.create()).toBe(true);
    expect(created[0]!.opts.env).not.toHaveProperty('KARST_OPENCODE2_BINARY');
    expect(created[0]!.opts.env).not.toHaveProperty('KARST_OPENCODE2_HOME');
  });

  it('does not export the host verify record directory to the agent', async () => {
    await createSetupOps({ ...deps, nextId: () => 'own1' }).create();
    expect(created[0]!.opts.env).not.toHaveProperty('KARST_SETUP_VERIFY_DIR');
  });

  it('launches the setup session under the attended policy (kill + home-config denies)', async () => {
    await createSetupOps(deps).create();
    const args = created[0]!.opts.shellArgs.join(' ');
    expect(args).toContain('Bash(pkill *)');
    expect(args).toContain('.claude.json');
  });

  it('adds the workspace root and every enabled repo as a readable dir', async () => {
    await createSetupOps(deps).create();
    const args = created[0]!.opts.shellArgs;
    expect(args).toEqual(expect.arrayContaining(['--add-dir', '/ws', '/src/web']));
  });

  it('gives a sandboxing core no writable root beyond the scratch cwd', async () => {
    await createSetupOps({ ...deps, defaultAgent: () => ({ provider: 'codex', model: null }) }).create();
    expect(created[0]!.opts.shellArgs).toContain('sandbox_workspace_write.writable_roots=[]');
  });

  it('launches with no manifest (greenfield) and still reads the workspace', async () => {
    const ops = createSetupOps({ ...deps, manifest: () => undefined });
    expect(await ops.create()).toBe(true);
    expect(created[0]!.opts.shellArgs).toEqual(expect.arrayContaining(['--add-dir', '/ws']));
  });

  it('sends the first-setup kickoff for a missing manifest', async () => {
    await createSetupOps({ ...deps, manifest: () => undefined }).create();
    const args = created[0]!.opts.shellArgs ?? [];
    expect(args.some((a) => a.includes(FIRST_SETUP_KICKOFF))).toBe(true);
  });

  it('sends the first-setup kickoff for a scaffold manifest', async () => {
    await createSetupOps({ ...deps, isScaffold: () => true }).create();
    expect((created[0]!.opts.shellArgs ?? []).some((a) => a.includes(FIRST_SETUP_KICKOFF))).toBe(true);
  });

  it('sends the re-run kickoff for a real manifest', async () => {
    await createSetupOps({ ...deps, isScaffold: () => false }).create();
    const args = created[0]!.opts.shellArgs ?? [];
    expect(args.some((a) => a.includes(RERUN_SETUP_KICKOFF))).toBe(true);
    expect(args.some((a) => a.includes(FIRST_SETUP_KICKOFF))).toBe(false);
  });

  it('asks before launching a core that cannot block edits and declines cleanly', async () => {
    const asked: string[] = [];
    const ops = createSetupOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      confirmUnsafeCore: async (core) => { asked.push(core); return false; },
    });
    expect(await ops.create()).toBe(false);
    expect(asked).toEqual(['antigravity']);
    expect(created).toHaveLength(0);
  });

  it('launches an unsafe core once the user acknowledges', async () => {
    const ops = createSetupOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      confirmUnsafeCore: async () => true,
    });
    expect(await ops.create()).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('warns instead of throwing when the terminal cannot be created', async () => {
    const debugs: string[] = [];
    const ops = createSetupOps({
      ...deps,
      debug: (m) => void debugs.push(m),
      host: { createTerminal: () => { throw new Error('pty gone'); } },
    });
    expect(await ops.create()).toBe(false);
    expect(messages.at(-1)).toMatch(/did not start/i);
    expect(debugs.some((m) => m.includes('pty gone'))).toBe(true);
  });

  it('forgets a terminal when it closes', async () => {
    const ops = createSetupOps(deps);
    await ops.create();
    created[0]!.close?.({ code: 0 });
    expect(ops.isLive('abc123')).toBe(false);
  });

  it('generates a random id when no id source is injected', async () => {
    const ops = createSetupOps({ ...deps, nextId: undefined });
    expect(await ops.create()).toBe(true);
    const name = created[0]!.opts.name;
    expect(name).toMatch(/^S[0-9a-f]{8} Workspace setup$/);
    expect(ops.isLive(name.slice(1, 9))).toBe(true);
  });

  it('passes the resolved model to the launch', async () => {
    await createSetupOps(deps).create();
    expect(created[0]!.opts.shellArgs).toEqual(expect.arrayContaining(['--model', 'opus']));
  });

  it('omits the workspace root from add-dirs when there is none', async () => {
    await createSetupOps({ ...deps, workspaceRoot: () => undefined }).create();
    const args = created[0]!.opts.shellArgs;
    expect(args).not.toContain('/ws');
    expect(args).toEqual(expect.arrayContaining(['--add-dir', '/src/web']));
  });

  it('launches a core that cannot block edits once acknowledged', async () => {
    const ops = createSetupOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      confirmUnsafeCore: async () => true,
    });
    expect(await ops.create()).toBe(true);
    expect(created).toHaveLength(1);
  });

  it('logs the launch line with the instruction channel, and the ack decision', async () => {
    const debugs: string[] = [];
    await createSetupOps({ ...deps, debug: (m) => void debugs.push(m) }).create();
    const launch = debugs.find((m) => m.startsWith('[setup] launch abc123: claude'));
    expect(launch).toBeDefined();
    expect(launch).toContain('native-file');
    expect(launch).toContain('instructions');

    const ackDebugs: string[] = [];
    await createSetupOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      confirmUnsafeCore: async () => false,
      debug: (m) => void ackDebugs.push(m),
    }).create();
    expect(ackDebugs).toContain('[setup] launch: antigravity cannot block edits — declined by the user');
  });

  it('logs the terminal-close step', async () => {
    const debugs: string[] = [];
    const ops = createSetupOps({ ...deps, debug: (m) => void debugs.push(m) });
    await ops.create();
    created[0]!.close?.({ code: 0 });
    expect(debugs).toContain('[setup] terminal for abc123 closed');
  });

  it('writes the session title into the instructions and logs the exact metrics', async () => {
    const debugs: string[] = [];
    await createSetupOps({ ...deps, debug: (m) => void debugs.push(m) }).create();
    const path = created[0]!.opts.env!.KARST_INSTRUCTIONS!;
    const body = readFileSync(path, 'utf8').replace(/\n$/, '');
    expect(body).toContain('Workspace setup');
    const line = debugs.find((m) => m.startsWith('[setup] launch abc123:'));
    expect(line).toContain(`${body.length}c`);
    expect(line).toContain(hashInstructions(body));
    expect(line).toContain('native-file');
  });

  it('declines an unsafe core when nobody can ask', async () => {
    const ops = createSetupOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      confirmUnsafeCore: undefined,
    });
    expect(await ops.create()).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('does not forget a live terminal when a stale one for the same id closes', async () => {
    const ops = createSetupOps(deps);
    await ops.create();
    const first = created[0]!;
    await ops.create();
    expect(created).toHaveLength(2);
    first.close?.({ code: 0 });
    expect(ops.isLive('abc123')).toBe(true);
  });

  it('logs an acknowledged unsafe core', async () => {
    const debugs: string[] = [];
    await createSetupOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      confirmUnsafeCore: async () => true,
      debug: (m) => void debugs.push(m),
    }).create();
    expect(debugs).toContain('[setup] launch: antigravity cannot block edits — acknowledged by the user');
  });
});
