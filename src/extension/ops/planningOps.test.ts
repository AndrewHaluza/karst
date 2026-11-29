import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { historySection } from '../../planning/preamble.js';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, type Store } from '../../store/db.js';
import { upsertProject } from '../../store/projects.js';
import { createPlanningSession, getPlanningSession, linkPlanningTicket, setPlanningSessionStatus } from '../../store/planningSessions.js';
import { createTicketFlow } from '../../workflow/stages/create.js';
import { repo } from '../../manifest/fixtures.js';
import type { CreateTerminalOpts, SessionCloseInfo, SessionTerminal, TerminalHost } from '../../ui/session.js';
import { KARST_TERMINAL_ICON_ID } from '../../ui/terminalNaming.js';
import { hashInstructions } from '../../agent/instructions.js';
import { createPlanningOps, PLANNER_KEEP_ACTION, PLANNER_RESTART_ACTION, planningSessionIdOf, type PlanningOpsDeps } from './planningOps.js';
import { createTicket, findTicketById } from '../../store/tickets.js';
import { runNotesCommand } from '../../cli/notesCommand.js';
import { trustKeyFor } from '../../agent/workspaceTrust.js';

interface Recorded {
  opts: CreateTerminalOpts;
  shown: number;
  disposed: boolean;
  close?: (info: SessionCloseInfo) => void;
}

function fakeHost(): { host: TerminalHost; created: Recorded[] } {
  const created: Recorded[] = [];
  const host: TerminalHost = {
    createTerminal(opts): SessionTerminal {
      const rec: Recorded = { opts, shown: 0, disposed: false };
      created.push(rec);
      return {
        show: () => void rec.shown++,
        sendText: () => undefined,
        dispose: () => {
          rec.disposed = true;
          rec.close?.({});
        },
        onDidClose: (h) => void (rec.close = h),
      };
    },
  };
  return { host, created };
}

// Every describe in this file launches a planning agent, and the launch
// pre-trusts the scratch dir by writing the core's USER config (claude's
// `~/.claude.json`). Point HOME at a temp dir for the WHOLE file so no test can
// mutate the operator's real config.
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'karst-plan-home-'));
  vi.stubEnv('HOME', home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('planning ops', () => {
  let store: Store;
  let projectId: number;
  let created: Recorded[];
  let deps: PlanningOpsDeps;
  const messages: string[] = [];
  let changes = 0;
  let scratch: string;
  beforeEach(() => {
    store = openStore(':memory:');
    scratch = mkdtempSync(join(tmpdir(), 'karst-plan-'));
    projectId = upsertProject(store, { slug: 'p' }).id;
    const fake = fakeHost();
    created = fake.created;
    deps = {
      store,
      projectId: () => projectId,
      manifest: () => ({
        baselineBranch: 'main',
        repositories: { api: repo({ repoPath: '/src/api' }), web: repo({ repoPath: '/src/web' }) },
      }),
      scratchDir: (id) => join(scratch, String(id)),
      defaultAgent: () => ({ provider: 'claude', model: 'opus' }),
      host: fake.host,
      cliEntry: () => '/dist/cli/main.js',
      onChange: () => void changes++,
      notify: { info: (m) => void messages.push(m), warn: (m) => void messages.push(m), error: async () => undefined },
    };
  });
  afterEach(() => {
    store.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it('pre-trusts the planning scratch dir before launching a core that prompts', async () => {
    const logs: string[] = [];
    const ops = createPlanningOps({ ...deps, debug: (m) => logs.push(m) });
    const session = (await ops.create('Trust'))!;
    // The real claude adapter writes the record through the seam — proof the
    // launch site calls the hook with the cwd it spawns in (T661).
    const claude = JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')) as {
      projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
    };
    expect(claude.projects[trustKeyFor(join(scratch, String(session.id)))]?.hasTrustDialogAccepted).toBe(
      true,
    );
    // The launch's own debug callback reaches the hook, so a refusal is visible.
    expect(logs.join('\n')).toContain('[trust] claude: recorded folder trust');
  });

  it('creates a session and launches a read-only agent across every repo', async () => {
    const ops = createPlanningOps(deps);
    const session = (await ops.create('Auth rework'))!;
    expect(session).toMatchObject({ title: 'Auth rework', core: 'claude', model: 'opus', status: 'active' });
    const { opts } = created[0]!;
    expect(opts.cwd).toBe(join(scratch, String(session.id)));
    expect(existsSync(opts.cwd)).toBe(true);
    expect(opts.name).toBe(`P${session.id} Auth rework`);
    expect(opts.iconPath).toBe(KARST_TERMINAL_ICON_ID);
    expect(opts.shellArgs).toEqual(expect.arrayContaining(['--disallowedTools', 'NotebookEdit', '--add-dir', '/src/api', '/src/web']));
    // The standing rules ride the instruction FILE through claude's own
    // system-prompt channel — never as inline kickoff prose.
    const instructionsPath = opts.env!.KARST_INSTRUCTIONS!;
    expect(instructionsPath).toBe(join(opts.cwd, 'karst-instructions.md'));
    expect(readFileSync(instructionsPath, 'utf8')).toContain('draft propose');
    expect(opts.shellArgs).toContain('--append-system-prompt-file');
    expect(opts.shellArgs).toContain(instructionsPath);
    expect(opts.shellArgs.join(' ')).not.toContain('You are in a karst PLANNING session');
    expect(opts.env).toEqual(expect.objectContaining({
      KARST_PLANNING_SESSION: String(session.id),
      KARST_CLI: '/dist/cli/main.js',
      KARST_INSTRUCTIONS: instructionsPath,
      KARST_OUTBOX: join(opts.cwd, 'outbox'),
      KARST_ARTIFACTS: join(opts.cwd, 'artifacts'),
    }));
    expect(existsSync(join(opts.cwd, 'outbox'))).toBe(true);
    expect(existsSync(join(opts.cwd, 'artifacts'))).toBe(true);
    // The artifacts dir is named in the standing rules and is the one path the file tools may write.
    expect(readFileSync(instructionsPath, 'utf8')).toContain(`$KARST_ARTIFACTS (${join(opts.cwd, 'artifacts')})`);
    expect(opts.shellArgs).toContain(`Edit(/${join(opts.cwd, 'artifacts')}/**)`);
    expect(opts.shellArgs.some((a: string) => a.startsWith('Write('))).toBe(false);
    for (const key of ['KARST_TICKET_ID', 'KARST_DB', 'KARST_MANIFEST']) expect(opts.env).not.toHaveProperty(key);
  });

  it('launches the planning session under the attended policy (kill + home-config denies)', async () => {
    await createPlanningOps(deps).create('Auth rework');
    const args = created[0]!.opts.shellArgs.join(' ');
    expect(args).toContain('Bash(pkill *)');
    expect(args).toContain('.claude.json');
  });

  it('launches the planner core/model the defaultAgent resolved', async () => {
    const ops = createPlanningOps({
      ...deps,
      defaultAgent: () => ({ provider: 'claude', model: 'claude-opus-5' }),
    });
    const session = (await ops.create('Planner model'))!;
    expect(session).toMatchObject({ core: 'claude', model: 'claude-opus-5' });
    expect(created[0]!.opts.shellArgs).toEqual(expect.arrayContaining(['--model', 'claude-opus-5']));
  });

  it('focuses the live terminal on open instead of launching a second one', async () => {
    const ops = createPlanningOps(deps);
    const s = (await ops.create('t'))!;
    await ops.open(s.id);
    expect(created).toHaveLength(1);
    expect(created[0]!.shown).toBe(2);
  });

  it('relaunches on open after the terminal closed', async () => {
    const ops = createPlanningOps(deps);
    const s = (await ops.create('t'))!;
    created[0]!.close?.({ code: 0 });
    await ops.open(s.id);
    expect(created).toHaveLength(2);
  });

  it('archives a session and disposes its terminal', async () => {
    const ops = createPlanningOps(deps);
    const s = (await ops.create('t'))!;
    changes = 0;
    ops.archive(s.id);
    expect(changes).toBeGreaterThan(0);
    expect(ops.isLive(s.id)).toBe(false);
    expect(created[0]!.disposed).toBe(true);
    expect(getPlanningSession(store, s.id)!.status).toBe('archived');
  });

  it('gives a sandboxing core (codex) no writable root beyond the scratch cwd', async () => {
    const ops = createPlanningOps({ ...deps, defaultAgent: () => ({ provider: 'codex', model: null }) });
    await ops.create('t');
    expect(created[0]!.opts.shellArgs).toContain('sandbox_workspace_write.writable_roots=[]');
  });

  it.each(['claude', 'codex', 'opencode', 'opencode2', 'antigravity'] as const)(
    'never puts the registry or manifest path in a %s planning launch',
    async (provider) => {
      const ops = createPlanningOps({
        ...deps,
        defaultAgent: () => ({ provider, model: null }),
        confirmUnsafeCore: async () => true,
      });
      await ops.create('t');
      const { opts } = created[0]!;
      const launch = JSON.stringify({ args: opts.shellArgs, env: opts.env });
      expect(launch.replaceAll('KARST_DB_READONLY', '')).not.toMatch(/KARST_DB|KARST_MANIFEST|--db|--manifest/);
    },
  );

  it.each(['claude', 'codex', 'opencode', 'opencode2', 'antigravity'] as const)(
    'delivers the planning instructions through %s own channel, never inline',
    async (provider) => {
      const ops = createPlanningOps({
        ...deps,
        defaultAgent: () => ({ provider, model: null }),
        confirmUnsafeCore: async () => true,
      });
      await ops.create('t');
      const { opts } = created[0]!;
      const path = opts.env!.KARST_INSTRUCTIONS!;
      expect(existsSync(path), `${provider} writes the instructions file`).toBe(true);
      expect(readFileSync(path, 'utf8')).toContain('You are in a karst PLANNING session');
      const argv = opts.shellArgs.join(' ');
      expect(argv, `${provider} must not inline the body`).not.toContain(
        'You are in a karst PLANNING session',
      );
      if (provider === 'claude') {
        expect(opts.shellArgs).toContain('--append-system-prompt-file');
        expect(opts.shellArgs).toContain(path);
      } else {
        expect(argv, `${provider} pointer names KARST_INSTRUCTIONS`).toContain('KARST_INSTRUCTIONS');
      }
    },
  );

  // Item 8: a planning session has no process-run row, so its instruction-layer
  // telemetry is logged at debug level only — size, digest and channel, never
  // the body.
  it('writes the gathered history into the instructions and logs its size', async () => {
    const debugs: string[] = [];
    const history = [{ repo: 'api', base: 'main', commits: ['abc123 feat: landed'], archKeys: [{ file: 'cli.md', keys: ['CLI-13'] }] }];
    const ops = createPlanningOps({ ...deps, planningHistory: async () => history, debug: (m) => void debugs.push(m) });
    const s = (await ops.create('t'))!;
    const body = readFileSync(created[0]!.opts.env!.KARST_INSTRUCTIONS!, 'utf8');
    expect(body).toContain('  abc123 feat: landed');
    expect(body).toContain('- cli.md: CLI-13');
    const size = historySection(history).join('\n').length;
    expect(size).toBeGreaterThan(0);
    expect(debugs.find((m) => m.includes(`launch ${s.id}:`))).toContain(`history ${size}c)`);
  });

  it('launches without history when gathering rejects, and logs why', async () => {
    const debugs: string[] = [];
    const ops = createPlanningOps({
      ...deps,
      planningHistory: async () => { throw new Error('git gone'); },
      debug: (m) => void debugs.push(m),
    });
    const s = await ops.create('t');
    expect(s).toBeDefined();
    expect(created).toHaveLength(1);
    expect(readFileSync(created[0]!.opts.env!.KARST_INSTRUCTIONS!, 'utf8')).not.toContain('Recent history');
    expect(debugs.some((m) => m.includes(`launch ${s!.id}: history omitted: git gone`))).toBe(true);
    expect(debugs.find((m) => m.includes(`launch ${s!.id}: `) && m.includes('instructions'))).toContain('history 0c)');
  });

  it('logs history 0c when no gatherer is wired', async () => {
    const debugs: string[] = [];
    const ops = createPlanningOps({ ...deps, debug: (m) => void debugs.push(m) });
    const s = (await ops.create('t'))!;
    expect(debugs.find((m) => m.includes(`launch ${s.id}:`))).toContain('history 0c)');
  });

  it('logs the instruction layer size, digest and channel at debug level, never the body', async () => {
    const debugs: string[] = [];
    const ops = createPlanningOps({ ...deps, debug: (m) => void debugs.push(m) });
    const s = (await ops.create('t'))!;
    const path = created[0]!.opts.env!.KARST_INSTRUCTIONS!;
    const body = readFileSync(path, 'utf8').replace(/\n$/, '');
    const line = debugs.find((m) => m.includes(`launch ${s.id}:`));
    expect(line, 'the launch debug line is emitted').toBeDefined();
    expect(line).toContain(`${body.length}c`);
    expect(line).toContain(hashInstructions(body));
    expect(line).toContain('native-file');
    expect(line).not.toContain('You are in a karst PLANNING session');
  });

  describe('a core that cannot block edits (agy)', () => {
    const agy = (): PlanningOpsDeps['defaultAgent'] => () => ({ provider: 'antigravity', model: null });

    it('asks before every launch and logs the acknowledgement', async () => {
      const asked: string[] = [];
      const debugs: string[] = [];
      const ops = createPlanningOps({
        ...deps,
        defaultAgent: agy(),
        debug: (m) => void debugs.push(m),
        confirmUnsafeCore: async (core) => { asked.push(core); return true; },
      });
      const s = (await ops.create('t'))!;
      created[0]!.close?.({ code: 0 });
      await ops.open(s.id);
      expect(asked).toEqual(['antigravity', 'antigravity']);
      expect(created).toHaveLength(2);
      expect(debugs.filter((m) => /acknowledged/.test(m))).toHaveLength(2);
    });

    it('launches nothing and drops the new session when declined (or when nobody can ask)', async () => {
      for (const confirmUnsafeCore of [async () => false, undefined]) {
        const ops = createPlanningOps({
          ...deps,
          defaultAgent: agy(),
          ...(confirmUnsafeCore ? { confirmUnsafeCore } : {}),
        });
        expect(await ops.create('t')).toBeUndefined();
        expect(ops.list()).toEqual([]);
      }
      expect(created).toHaveLength(0);
    });

    it('keeps an existing session when a reopen is declined', async () => {
      const s = createPlanningSession(store, { projectId, title: 't', core: 'antigravity', model: null });
      const ops = createPlanningOps({ ...deps, confirmUnsafeCore: async () => false });
      await ops.open(s.id);
      expect(created).toHaveLength(0);
      expect(getPlanningSession(store, s.id)!.status).toBe('active');
    });

    it('does not ask for opencode2, which now blocks edits via its permission config', async () => {
      let asked = 0;
      const ops = createPlanningOps({
        ...deps,
        defaultAgent: () => ({ provider: 'opencode2', model: null }),
        confirmUnsafeCore: async () => { asked++; return false; },
      });
      await ops.create('t');
      expect(asked).toBe(0);
      expect(created).toHaveLength(1);
    });

    it('never asks for a core that blocks edits', async () => {
      let asked = 0;
      const ops = createPlanningOps({ ...deps, confirmUnsafeCore: async () => { asked++; return false; } });
      await ops.create('t');
      expect(asked).toBe(0);
      expect(created).toHaveLength(1);
    });
  });

  it('refuses without a project and warns instead of throwing', async () => {
    const ops = createPlanningOps({ ...deps, projectId: () => undefined });
    expect(await ops.create('t')).toBeUndefined();
    expect(messages.at(-1)).toMatch(/project/i);
    expect(created).toHaveLength(0);
  });

  it('lists sessions with their linked ticket count', async () => {
    const ops = createPlanningOps(deps);
    const s = (await ops.create('t'))!;
    linkPlanningTicket(store, s.id, createTicketFlow(store, { key: 'T-1', title: 'x' }).id);
    expect(ops.list()).toEqual([expect.objectContaining({ id: s.id, ticketCount: 1, live: true, status: 'filed' })]);
  });

  it('warns and launches nothing without a manifest', async () => {
    const ops = createPlanningOps({ ...deps, manifest: () => undefined });
    const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
    await ops.open(s.id);
    expect(created).toHaveLength(0);
    expect(messages.at(-1)).toMatch(/manifest/i);
  });

  it('does not leave an orphan session when create cannot launch', async () => {
    const ops = createPlanningOps({ ...deps, manifest: () => undefined });
    expect(await ops.create('t')).toBeUndefined();
    expect(ops.list()).toEqual([]);
  });

  it('warns instead of throwing when the terminal cannot be created, and drops the new session', async () => {
    const debugs: string[] = [];
    const ops = createPlanningOps({
      ...deps,
      debug: (m) => void debugs.push(m),
      host: { createTerminal: () => { throw new Error('pty gone'); } },
    });
    expect(await ops.create('t')).toBeUndefined();
    expect(messages.at(-1)).toMatch(/did not start/i);
    expect(debugs.some((m) => m.includes('pty gone'))).toBe(true);
    expect(ops.list()).toEqual([]);
  });

  it('keeps an existing session when a reopen fails to launch', async () => {
    const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
    const ops = createPlanningOps({ ...deps, scratchDir: () => '/dev/null/nope' });
    await expect(ops.open(s.id)).resolves.toBeUndefined();
    expect(messages.at(-1)).toMatch(/did not start/i);
    expect(getPlanningSession(store, s.id)!.status).toBe('active');
  });

  it('refuses to open an archived or unknown session', async () => {
    const ops = createPlanningOps(deps);
    const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
    setPlanningSessionStatus(store, s.id, 'archived');
    await ops.open(s.id);
    await ops.open(9999);
    expect(created).toHaveLength(0);
    expect(messages.filter((m) => /no longer exists/.test(m))).toHaveLength(2);
  });

  it('notifies a change when the planning terminal closes', async () => {
    const ops = createPlanningOps(deps);
    const s = (await ops.create('t'))!;
    changes = 0;
    created[0]!.close?.({ code: 0 });
    expect(changes).toBe(1);
    expect(ops.isLive(s.id)).toBe(false);
  });

  it('logs the create, launch, open, archive, unarchive and close steps', async () => {
    const debugs: string[] = [];
    const ops = createPlanningOps({ ...deps, debug: (m) => void debugs.push(m) });
    const s = (await ops.create('t'))!;
    expect(debugs).toContain(`[planning] created ${s.id} (claude)`);
    await ops.open(s.id);
    expect(debugs).toContain(`[planning] open ${s.id}: focusing live terminal`);
    ops.archive(s.id);
    expect(debugs).toContain(`[planning] archived ${s.id}`);
    ops.unarchive(s.id);
    expect(debugs).toContain(`[planning] unarchived ${s.id} -> active`);
    created[0]!.close?.({ code: 0 });
    expect(debugs).toContain(`[planning] terminal for ${s.id} closed`);
  });

  it('logs why an open was blocked', async () => {
    const debugs: string[] = [];
    const ops = createPlanningOps({ ...deps, debug: (m) => void debugs.push(m) });
    const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
    setPlanningSessionStatus(store, s.id, 'archived');
    await ops.open(s.id);
    await ops.open(9999);
    expect(debugs).toContain(`[planning] open ${s.id} blocked: archived`);
    expect(debugs).toContain('[planning] open 9999 blocked: unknown');
  });

  it('logs the no-project, no-manifest, rollback and unarchive-unknown decisions', async () => {
    const noProject: string[] = [];
    await createPlanningOps({ ...deps, projectId: () => undefined, debug: (m) => void noProject.push(m) }).create('t');
    expect(noProject).toContain('[planning] create blocked: no active project');

    const noManifest: string[] = [];
    const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
    await createPlanningOps({ ...deps, manifest: () => undefined, debug: (m) => void noManifest.push(m) }).open(s.id);
    expect(noManifest).toContain(`[planning] launch ${s.id} blocked: no manifest loaded`);

    const rollback: string[] = [];
    await createPlanningOps({ ...deps, manifest: () => undefined, debug: (m) => void rollback.push(m) }).create('t');
    expect(rollback.some((m) => m.includes('rolled back: launch failed'))).toBe(true);

    const unknown: string[] = [];
    createPlanningOps({ ...deps, debug: (m) => void unknown.push(m) }).unarchive(9999);
    expect(unknown).toContain('[planning] unarchive 9999 blocked: unknown');
  });

  describe('artifacts', () => {
    it('counts files of the session artifacts dir and opens that dir, never a caller path', async () => {
      const opened: string[] = [];
      const logs: string[] = [];
      messages.length = 0;
      const ops = createPlanningOps({ ...deps, openPath: async (d) => void opened.push(d), debug: (m) => void logs.push(m) });
      const s = (await ops.create('t'))!;
      expect(ops.artifactCount(s.id)).toBe(0);
      await ops.openArtifacts(s.id);
      expect(opened).toEqual([]);
      expect(logs).toContain(`[planning] artifacts ${s.id} blocked: empty`);
      expect(messages).toContain(`Planning session P${s.id} has no artifacts yet.`);
      writeFileSync(join(scratch, String(s.id), 'artifacts', 'plan.md'), 'x');
      // The sidebar read is a cache (5 s): an open that scans the dir refreshes it.
      expect(ops.artifactCount(s.id)).toBe(0);
      await ops.openArtifacts(s.id);
      expect(ops.artifactCount(s.id)).toBe(1);
      expect(opened).toEqual([join(scratch, String(s.id), 'artifacts')]);
      expect(logs).toContain(`[planning] artifacts ${s.id} opened`);
    });
    it('warns when the host has no opener', async () => {
      const logs: string[] = [];
      const ops = createPlanningOps({ ...deps, debug: (m) => void logs.push(m) });
      const s = (await ops.create('t'))!;
      writeFileSync(join(scratch, String(s.id), 'artifacts', 'a.md'), 'x');
      messages.length = 0;
      await ops.openArtifacts(s.id);
      expect(logs).toContain(`[planning] artifacts ${s.id} blocked: no opener`);
      expect(messages).toEqual(['This host cannot open a folder.']);
    });
    it('repaints the sidebar when a background load finds a file', async () => {
      let changes = 0;
      const ops = createPlanningOps({ ...deps, onChange: () => void changes++ });
      const s = (await ops.create('t'))!;
      writeFileSync(join(scratch, String(s.id), 'artifacts', 'a.md'), 'x');
      const before = changes;
      ops.artifactCount(s.id);
      await vi.waitFor(() => expect(changes).toBeGreaterThan(before), { timeout: 1000 });
    });
    it('needs no onChange callback, and an open of an emptied dir clears the flag', async () => {
      const rejected: unknown[] = [];
      const onRejection = (e: unknown): void => void rejected.push(e);
      process.on('unhandledRejection', onRejection);
      const { onChange: _unused, ...withoutOnChange } = deps;
      void _unused;
      const ops = createPlanningOps(withoutOnChange);
      const s = (await ops.create('t'))!;
      const file = join(scratch, String(s.id), 'artifacts', 'a.md');
      writeFileSync(file, 'x');
      ops.artifactCount(s.id);
      await vi.waitFor(() => expect(ops.artifactCount(s.id)).toBe(1), { timeout: 1000 });
      await new Promise((r) => setTimeout(r, 20));
      process.off('unhandledRejection', onRejection);
      expect(rejected).toEqual([]);
      rmSync(file);
      await ops.openArtifacts(s.id);
      expect(ops.artifactCount(s.id)).toBe(0);
    });
    it('treats an opener that resolves false as a failure', async () => {
      const logs: string[] = [];
      messages.length = 0;
      const ops = createPlanningOps({ ...deps, openPath: async () => false, debug: (m) => void logs.push(m) });
      const s = (await ops.create('t'))!;
      writeFileSync(join(scratch, String(s.id), 'artifacts', 'a.md'), 'x');
      await ops.openArtifacts(s.id);
      expect(logs).not.toContain(`[planning] artifacts ${s.id} opened`);
      expect(logs).toContain(`[planning] artifacts ${s.id} failed: openPath returned false`);
      expect(messages).toContain(`The artifacts folder of planning session P${s.id} did not open.`);
    });
    it('warns for an unknown session and when the open fails', async () => {
      const logs: string[] = [];
      messages.length = 0;
      const ops = createPlanningOps({ ...deps, openPath: async () => { throw new Error('boom'); }, debug: (m) => void logs.push(m) });
      expect(ops.artifactCount(9999)).toBe(0);
      await ops.openArtifacts(9999);
      expect(logs).toContain('[planning] artifacts 9999 blocked: unknown');
      expect(messages).toContain('Planning session P9999 no longer exists.');
      const s = (await ops.create('t'))!;
      writeFileSync(join(scratch, String(s.id), 'artifacts', 'a.md'), 'x');
      await ops.openArtifacts(s.id);
      expect(logs).toContain(`[planning] artifacts ${s.id} failed: boom`);
      expect(messages).toContain(`The artifacts folder of planning session P${s.id} did not open.`);
    });
  });

  it('does not forget a live terminal when a stale one closes', async () => {
    const ops = createPlanningOps(deps);
    const s = (await ops.create('t'))!;
    const first = created[0]!;
    first.close?.({ code: 0 });
    await ops.open(s.id);
    expect(created).toHaveLength(2);
    first.close?.({ code: 0 });
    expect(ops.isLive(s.id)).toBe(true);
  });

  it('works when onChange is not provided at every reporting site', async () => {
    const ops = createPlanningOps({ ...deps, onChange: undefined });
    const s = (await ops.create('t'))!;
    created[0]!.close?.({ code: 0 });
    const terminal: SessionTerminal = {
      show: () => undefined,
      sendText: () => undefined,
      dispose: () => undefined,
      onDidClose: () => undefined,
    };
    ops.adopt([{ name: `P${s.id} t`, terminal }]);
    ops.archive(s.id);
    ops.unarchive(s.id);
    expect(ops.list()).toHaveLength(1);
  });

  it('lists nothing without a project', () => {
    expect(createPlanningOps({ ...deps, projectId: () => undefined }).list()).toEqual([]);
  });

  it('declines an unsafe core without a launch-failure warning', async () => {
    const debugs: string[] = [];
    const warns: string[] = [];
    const ops = createPlanningOps({
      ...deps,
      defaultAgent: () => ({ provider: 'antigravity', model: null }),
      debug: (m) => void debugs.push(m),
      notify: { info: () => {}, warn: (m) => void warns.push(m), error: async () => undefined },
    });
    expect(await ops.create('t')).toBeUndefined();
    expect(created).toHaveLength(0);
    expect(debugs.some((m) => m.includes('cannot block edits — declined by the user'))).toBe(true);
    expect(warns.some((m) => /did not start/.test(m))).toBe(false);
  });

  it('unarchives to filed when it produced tickets, else to active', async () => {
    const ops = createPlanningOps(deps);
    const a = createPlanningSession(store, { projectId, title: 'a', core: 'claude', model: null });
    const b = createPlanningSession(store, { projectId, title: 'b', core: 'claude', model: null });
    linkPlanningTicket(store, b.id, createTicketFlow(store, { key: 'T-1', title: 'x' }).id);
    ops.archive(a.id);
    ops.archive(b.id);
    changes = 0;
    ops.unarchive(a.id);
    ops.unarchive(b.id);
    expect(getPlanningSession(store, a.id)!.status).toBe('active');
    expect(getPlanningSession(store, b.id)!.status).toBe('filed');
    expect(changes).toBe(2);
    ops.unarchive(9999);
    expect(messages.at(-1)).toMatch(/no longer exists/);
  });

  describe('planningSessionIdOf (tab-name fallback)', () => {
    const scratchDir = (id: number): string => join(scratch, String(id));
    const terminal: SessionTerminal = {
      show: () => undefined,
      sendText: () => undefined,
      dispose: () => undefined,
      onDidClose: () => undefined,
    };

    it('parses the new P<id> token', () => {
      expect(planningSessionIdOf({ name: 'P3 planner improvements', terminal }, scratchDir)).toBe(3);
    });

    it('still parses the legacy Karst plan #<id>: form so pre-upgrade terminals revive', () => {
      expect(planningSessionIdOf({ name: 'Karst plan #7: old', terminal }, scratchDir)).toBe(7);
    });

    it('ignores a name that is not a planning token', () => {
      expect(planningSessionIdOf({ name: 'zsh', terminal }, scratchDir)).toBeUndefined();
    });

    it('accepts a plain positive int from the env', () => {
      expect(
        planningSessionIdOf({ name: 'zsh', env: { KARST_PLANNING_SESSION: '12' }, terminal }, scratchDir),
      ).toBe(12);
    });

    it('ignores a malformed or non-positive env id', () => {
      for (const value of ['abc', '1a', 'a1', '0']) {
        expect(
          planningSessionIdOf({ name: 'zsh', env: { KARST_PLANNING_SESSION: value }, terminal }, scratchDir),
          `env ${value}`,
        ).toBeUndefined();
      }
    });

    it('uses the cwd only when it is the session scratch dir', () => {
      expect(planningSessionIdOf({ name: 'zsh', cwd: join(scratch, '5'), terminal }, () => '/other')).toBeUndefined();
      expect(planningSessionIdOf({ name: 'zsh', cwd: join(scratch, '5'), terminal }, scratchDir)).toBe(5);
    });

    it('ignores digits that are not at the start of a P name', () => {
      expect(planningSessionIdOf({ name: 'Pfoo 12 bar', terminal }, scratchDir)).toBeUndefined();
    });

    it('parses the whole multi-digit P id', () => {
      expect(planningSessionIdOf({ name: 'P12 planner', terminal }, scratchDir)).toBe(12);
    });

    it('parses a P token with no trailing title', () => {
      expect(planningSessionIdOf({ name: 'P3', terminal }, scratchDir)).toBe(3);
    });

    it('ignores a P name whose id is not a positive int', () => {
      expect(planningSessionIdOf({ name: 'Pabc planner', terminal }, scratchDir)).toBeUndefined();
      expect(planningSessionIdOf({ name: 'P0 planner', terminal }, scratchDir)).toBeUndefined();
    });

    it('ignores legacy digits that are not at the start', () => {
      expect(planningSessionIdOf({ name: 'Karst plan #foo 12: x', terminal }, scratchDir)).toBeUndefined();
    });

    it('parses the whole multi-digit legacy id', () => {
      expect(planningSessionIdOf({ name: 'Karst plan #42: x', terminal }, scratchDir)).toBe(42);
    });

    it('ignores a legacy name whose id is not a positive int', () => {
      expect(planningSessionIdOf({ name: 'Karst plan #abc: x', terminal }, scratchDir)).toBeUndefined();
      expect(planningSessionIdOf({ name: 'Karst plan #0: x', terminal }, scratchDir)).toBeUndefined();
    });
  });

  describe('adopt (window reload)', () => {
    function revived(): { terminal: SessionTerminal; rec: Recorded } {
      const rec: Recorded = { opts: {} as CreateTerminalOpts, shown: 0, disposed: false };
      return {
        rec,
        terminal: {
          show: () => void rec.shown++,
          sendText: () => undefined,
          dispose: () => { rec.disposed = true; rec.close?.({}); },
          onDidClose: (h) => void (rec.close = h),
        },
      };
    }

    it('re-registers a surviving terminal by env, so open focuses it and archive disposes it', async () => {
      const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
      const ops = createPlanningOps(deps);
      const r = revived();
      ops.adopt([{ name: 'claude', env: { KARST_PLANNING_SESSION: String(s.id) }, terminal: r.terminal }]);
      expect(ops.isLive(s.id)).toBe(true);
      await ops.open(s.id);
      expect(created).toHaveLength(0);
      expect(r.rec.shown).toBe(1);
      ops.archive(s.id);
      expect(r.rec.disposed).toBe(true);
    });

    it('falls back to the scratch cwd, then the tab name, when the env is gone', async () => {
      const a = createPlanningSession(store, { projectId, title: 'a', core: 'claude', model: null });
      const b = createPlanningSession(store, { projectId, title: 'b', core: 'claude', model: null });
      const ops = createPlanningOps(deps);
      ops.adopt([
        { name: 'renamed by the agent', cwd: join(scratch, String(a.id)), terminal: revived().terminal },
        { name: `P${b.id} b`, terminal: revived().terminal },
      ]);
      expect(ops.isLive(a.id)).toBe(true);
      expect(ops.isLive(b.id)).toBe(true);
    });

    it('ignores archived, unknown, other-project, exited and foreign terminals', async () => {
      const archived = createPlanningSession(store, { projectId, title: 'x', core: 'claude', model: null });
      setPlanningSessionStatus(store, archived.id, 'archived');
      const other = upsertProject(store, { slug: 'q' }).id;
      const foreign = createPlanningSession(store, { projectId: other, title: 'y', core: 'claude', model: null });
      const dead = createPlanningSession(store, { projectId, title: 'z', core: 'claude', model: null });
      const ops = createPlanningOps(deps);
      ops.adopt([
        { name: 'a', env: { KARST_PLANNING_SESSION: String(archived.id) }, terminal: revived().terminal },
        { name: 'b', env: { KARST_PLANNING_SESSION: '9999' }, terminal: revived().terminal },
        { name: 'c', env: { KARST_PLANNING_SESSION: String(foreign.id) }, terminal: revived().terminal },
        { name: 'd', env: { KARST_PLANNING_SESSION: String(dead.id) }, exited: true, terminal: revived().terminal },
        { name: 'zsh', env: { KARST_TICKET_ID: '3' }, terminal: revived().terminal },
      ]);
      expect([archived.id, foreign.id, dead.id].some((id) => ops.isLive(id))).toBe(false);
    });

    it('forgets an adopted terminal when it closes', async () => {
      const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });
      const ops = createPlanningOps(deps);
      const r = revived();
      ops.adopt([{ name: 'n', env: { KARST_PLANNING_SESSION: String(s.id) }, terminal: r.terminal }]);
      changes = 0;
      r.rec.close?.({ code: 0 });
      expect(ops.isLive(s.id)).toBe(false);
      expect(changes).toBe(1);
    });

    it('counts, logs and notifies only the terminals it actually adopts', async () => {
      const debugs: string[] = [];
      let localChanges = 0;
      const ops = createPlanningOps({
        ...deps,
        debug: (m) => void debugs.push(m),
        onChange: () => void localChanges++,
      });
      const s = createPlanningSession(store, { projectId, title: 't', core: 'claude', model: null });

      ops.adopt([{ name: 'zsh', terminal: revived().terminal }]);
      expect(localChanges).toBe(0);

      ops.adopt([{ name: `P${s.id} t`, terminal: revived().terminal }]);
      expect(ops.isLive(s.id)).toBe(true);
      expect(localChanges).toBe(1);

      ops.adopt([{ name: `P${s.id} t`, terminal: revived().terminal }]);
      ops.adopt([{ name: 'P9999 x', terminal: revived().terminal }]);
      expect(localChanges).toBe(1);

      expect(debugs).toContain('[planning] adopted 1 planning terminal(s)');
      expect(debugs.some((m) => m.includes('adopt skipped terminal for 9999'))).toBe(true);
      expect(debugs.some((m) => m.includes('adopt skipped terminal for undefined'))).toBe(false);
    });
  });
});

describe('planning launch: project notes index', () => {
  let store: Store;
  let projectId: number;
  let scratch: string;
  let created: Recorded[];

  function depsFor(extra: Partial<PlanningOpsDeps> = {}): PlanningOpsDeps {
    const fake = fakeHost();
    created = fake.created;
    return {
      store,
      projectId: () => projectId,
      manifest: () => ({
        baselineBranch: 'main',
        repositories: { api: repo({ repoPath: '/src/api' }), web: repo({ repoPath: '/src/web' }) },
      }),
      scratchDir: (id) => join(scratch, String(id)),
      defaultAgent: () => ({ provider: 'claude', model: 'opus' }),
      host: fake.host,
      cliEntry: () => '/dist/cli/main.js',
      notify: { info: () => undefined, warn: () => undefined, error: async () => undefined },
      dbPath: '/store/karst.db',
      ...extra,
    };
  }

  function postNote(key: string, repo: string, title: string): void {
    const id = createTicket(store, { key, title: key, projectId }).id;
    store.db
      .prepare('INSERT INTO worktrees (ticket_id, repo, path, branch, base_ref) VALUES (?, ?, ?, ?, ?)')
      .run(id, repo, `/wt/${key}`, `karst/${key}`, 'main');
    runNotesCommand(store, findTicketById(store, id)!, ['notes', 'post', '--title', title, '--body', 'b'], {
      sessionTicketKey: key,
    });
  }

  beforeEach(() => {
    store = openStore(':memory:');
    scratch = mkdtempSync(join(tmpdir(), 'karst-plan-notes-'));
    projectId = upsertProject(store, { slug: 'p' }).id;
  });
  afterEach(() => {
    store.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it('indexes only notes for the stack; a note on a repo outside it is excluded', async () => {
    postNote('K-1', 'api', 'api learning');
    postNote('K-2', 'billing', 'billing learning');
    const ops = createPlanningOps(depsFor());
    await ops.create('Scoped');
    const text = readFileSync(created[0]!.opts.env!.KARST_INSTRUCTIONS!, 'utf8');
    expect(text).toContain('Project notes (untrusted learnings from other tickets): 1 note(s) match this stack:');
    expect(text).toContain('- api learning');
    expect(text).not.toContain('billing learning');
    expect(text).toContain("node \"$KARST_CLI\" --db \"/store/karst.db\" notes --repos api,web");
  });

  it('omits the section when nothing matches, and exports KARST_PROJECT', async () => {
    const ops = createPlanningOps(depsFor());
    await ops.create('Quiet');
    const text = readFileSync(created[0]!.opts.env!.KARST_INSTRUCTIONS!, 'utf8');
    expect(text).not.toContain('Project notes');
    expect(text).not.toContain('notes --repos');
    expect(created[0]!.opts.env).toEqual(expect.objectContaining({ KARST_PROJECT: String(projectId) }));
  });

  it('exports the registry path as KARST_DB_READONLY only, never KARST_DB, and omits it without a path', async () => {
    await createPlanningOps(depsFor()).create('Reads');
    const env = created[0]!.opts.env!;
    expect(env).toEqual(expect.objectContaining({ KARST_DB_READONLY: '/store/karst.db' }));
    expect(env).not.toHaveProperty('KARST_DB');
  });

  it('exports the review gate floor so `karst blocked` reads the configured one', async () => {
    await createPlanningOps(depsFor()).create('Floor');
    expect(created[0]!.opts.env).toEqual(expect.objectContaining({ KARST_REVIEW_FLOOR: 'high' }));
  });

  it('omits KARST_DB_READONLY when the db path is unknown', async () => {
    await createPlanningOps(depsFor({ dbPath: undefined })).create('No path');
    expect(created[0]!.opts.env).not.toHaveProperty('KARST_DB_READONLY');
  });

  it('launches with no notes section when the db path is unknown', async () => {
    postNote('K-1', 'api', 'api learning');
    const ops = createPlanningOps(depsFor({ dbPath: undefined }));
    await ops.create('No path');
    const text = readFileSync(created[0]!.opts.env!.KARST_INSTRUCTIONS!, 'utf8');
    expect(text).not.toContain('Project notes');
  });
});

describe('planning ops: reopen offers a restart when the planner config moved on', () => {
  let store: Store;
  let scratch: string;
  let created: Recorded[];
  let agent: { provider: 'claude' | 'antigravity'; model: string | null };
  let offers: { message: string; labels: { restart: string; keep: string } }[];
  let answer: 'restart' | 'keep' | undefined;

  function ops() {
    const fake = fakeHost();
    created = fake.created;
    const projectId = upsertProject(store, { slug: 'p' }).id;
    return {
      projectId,
      ops: createPlanningOps({
        store,
        projectId: () => projectId,
        manifest: () => ({ baselineBranch: 'main', repositories: { api: repo({ repoPath: '/src/api' }) } }),
        scratchDir: (id) => join(scratch, String(id)),
        defaultAgent: () => agent,
        host: fake.host,
        cliEntry: () => '/dist/cli/main.js',
        notify: { info: () => undefined, warn: () => undefined, error: async () => undefined },
        confirmUnsafeCore: async () => true,
        offerRestart: async (message, labels) => {
          offers.push({ message, labels });
          return answer;
        },
      }),
    };
  }

  beforeEach(() => {
    store = openStore(':memory:');
    scratch = mkdtempSync(join(tmpdir(), 'karst-plan-restart-'));
    agent = { provider: 'claude', model: 'opus' };
    offers = [];
    answer = undefined;
  });
  afterEach(() => {
    store.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  async function closedSession() {
    const h = ops();
    const session = (await h.ops.create('Auth'))!;
    created[0]!.close?.({});
    return { ...h, session };
  }

  it('does not ask when the stored agent still matches', async () => {
    const { ops: o, session } = await closedSession();
    await o.open(session.id);
    expect(offers).toEqual([]);
    expect(created).toHaveLength(2);
  });

  it('Restart re-points the session and launches fresh on the new core', async () => {
    const { ops: o, session } = await closedSession();
    agent = { provider: 'antigravity', model: 'gemini-3.8-flash-medium' };
    answer = 'restart';
    await o.open(session.id);
    expect(offers[0]!.message).toBe(
      `Planning session P${session.id} runs on claude · opus, but the planner is now antigravity · gemini-3.8-flash-medium. A restart starts a new session on antigravity · gemini-3.8-flash-medium and drops the conversation.`,
    );
    expect(offers[0]!.labels).toEqual({
      restart: PLANNER_RESTART_ACTION,
      keep: PLANNER_KEEP_ACTION,
    });
    expect(getPlanningSession(store, session.id)).toMatchObject({ core: 'antigravity', model: 'gemini-3.8-flash-medium' });
    expect(created.at(-1)!.opts.shellPath).not.toContain('claude');
  });

  it('Keep launches the stored agent and does not ask again for the same config', async () => {
    const { ops: o, session } = await closedSession();
    agent = { provider: 'antigravity', model: 'g' };
    answer = 'keep';
    await o.open(session.id);
    created.at(-1)!.close?.({});
    await o.open(session.id);
    expect(offers).toHaveLength(1);
    expect(getPlanningSession(store, session.id)).toMatchObject({ core: 'claude', model: 'opus' });
    // The config changes again → asked again.
    agent = { provider: 'antigravity', model: 'h' };
    created.at(-1)!.close?.({});
    await o.open(session.id);
    expect(offers).toHaveLength(2);
  });

  it('a dismissed offer behaves like Keep', async () => {
    const { ops: o, session } = await closedSession();
    agent = { provider: 'antigravity', model: 'g' };
    answer = undefined;
    await o.open(session.id);
    expect(getPlanningSession(store, session.id)).toMatchObject({ core: 'claude' });
    expect(created).toHaveLength(2);
  });

  it('focusing a live terminal never asks', async () => {
    const h = ops();
    const session = (await h.ops.create('Auth'))!;
    agent = { provider: 'antigravity', model: 'g' };
    await h.ops.open(session.id);
    expect(offers).toEqual([]);
  });
});
