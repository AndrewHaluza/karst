import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { ClaudeAdapter, makeDefaultSpawn, type SpawnHeadless, type SpawnImpl } from './claude.js';
import { HOOK_BRIDGE } from './hookBridge.js';
import { claudeProcessKillDeny } from './processKillGuard.js';
import { claudeConfigDir } from './quota/claude.js';
import { CLAUDE_STATUSLINE_WRAPPER } from './quota/claudeStatusline.js';

/** The `--disallowedTools` kill-deny tokens a hook-channel-less interactive launch carries. */
const KILL_DENY_ARGS = ['--disallowedTools', ...claudeProcessKillDeny()];

/** A fake headless spawner returning canned stdout/exit for runHeadless tests. */
function fakeSpawn(result: { stdout: string; exitCode: number; stderr?: string }): SpawnHeadless {
  return async () => ({ stdout: result.stdout, stderr: result.stderr ?? '', exitCode: result.exitCode });
}

describe('makeDefaultSpawn', () => {
  /** A fake child_process.ChildProcess: stdout/stderr are real EventEmitters
   * (so `.on('data', ...)` works), stdin is a stub with a spyable `.end`, and
   * the child itself emits `error`/`close` like the real ChildProcess does. */
  function fakeChild(): EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { end: ReturnType<typeof vi.fn> };
  } {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { end: ReturnType<typeof vi.fn> };
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end: vi.fn() };
    return child;
  }

  it('spawns with stdin closed so `claude -p` never waits on an open stdin pipe', async () => {
    let seenOptions: unknown;
    const child = fakeChild();
    const spawnImpl = vi.fn((_command: string, _args: readonly string[], options: unknown) => {
      seenOptions = options;
      queueMicrotask(() => child.emit('close', 0));
      return child;
    }) as unknown as SpawnImpl;

    const spawnHeadless = makeDefaultSpawn(spawnImpl);
    const result = await spawnHeadless('claude', ['-p', 'hi'], '/wt/a');

    expect(result).toEqual({ stdout: '', stderr: '', exitCode: 0 });

    const stdio = (seenOptions as { stdio?: unknown[] } | undefined)?.stdio;
    const stdioClosesStdin = Array.isArray(stdio) && stdio[0] === 'ignore';
    const stdinExplicitlyEnded = child.stdin.end.mock.calls.length > 0;
    expect(stdioClosesStdin || stdinExplicitlyEnded).toBe(true);

    // The child is spawned detached so an abort/timeout can kill its whole
    // process group (killTree), like workflow/gates/run.ts.
    const detached = (seenOptions as { detached?: boolean } | undefined)?.detached;
    expect(detached).toBe(true);
  });

  it('still accumulates stdout/stderr and resolves on close', async () => {
    const child = fakeChild();
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('out'));
        child.stderr.emit('data', Buffer.from('err'));
        child.emit('close', 0);
      });
      return child;
    }) as unknown as SpawnImpl;

    const spawnHeadless = makeDefaultSpawn(spawnImpl);
    const result = await spawnHeadless('claude', [], '/wt/a');
    expect(result).toEqual({ stdout: 'out', stderr: 'err', exitCode: 0 });
  });

  it('rejects when the child emits an error', async () => {
    const child = fakeChild();
    const boom = new Error('boom');
    const spawnImpl = vi.fn(() => {
      queueMicrotask(() => child.emit('error', boom));
      return child;
    }) as unknown as SpawnImpl;

    const spawnHeadless = makeDefaultSpawn(spawnImpl);
    await expect(spawnHeadless('claude', [], '/wt/a')).rejects.toThrow('boom');
  });
});

describe('ClaudeAdapter.buildInteractiveCommand', () => {
  const adapter = new ClaudeAdapter();

  it('sets CLAUDE_CODE_SHELL to a bash on darwin with a zsh login shell, unless the user set it', () => {
    const plat = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      vi.stubEnv('SHELL', '/bin/zsh');
      vi.stubEnv('CLAUDE_CODE_SHELL', '');
      vi.stubEnv('KARST_CLAUDE_SHELL', '');
      expect(adapter.buildInteractiveCommand({ cwd: '/wt/a' }).env?.CLAUDE_CODE_SHELL).toMatch(/bash$/);
      vi.stubEnv('KARST_CLAUDE_SHELL', 'off');
      expect(adapter.buildInteractiveCommand({ cwd: '/wt/a' }).env?.CLAUDE_CODE_SHELL).toBeUndefined();
      vi.stubEnv('KARST_CLAUDE_SHELL', '');
      vi.stubEnv('CLAUDE_CODE_SHELL', '/bin/zsh');
      expect(adapter.buildInteractiveCommand({ cwd: '/wt/a' }).env?.CLAUDE_CODE_SHELL).toBeUndefined();
    } finally {
      Object.defineProperty(process, 'platform', plat);
      vi.unstubAllEnvs();
    }
  });

  it('returns the claude bin with no -p (interactive, not headless)', () => {
    const { command, args } = adapter.buildInteractiveCommand({ cwd: '/wt/a' });
    expect(command).toBe('claude');
    expect(args).not.toContain('-p');
  });

  it('pins a fresh interactive session to the karst-chosen id with --session-id', () => {
    const id = '0b9d1d0e-3f6c-4c0f-9d55-2b1f2a7c4e11';
    const { args } = adapter.buildInteractiveCommand({ cwd: '/wt/a', sessionId: id });
    expect(args[args.indexOf('--session-id') + 1]).toBe(id);
  });

  it('ignores sessionId on a resume — the resumed session keeps its own id', () => {
    const { args } = adapter.buildInteractiveCommand({
      cwd: '/wt/a',
      resume: 'existing-session',
      sessionId: '0b9d1d0e-3f6c-4c0f-9d55-2b1f2a7c4e11',
    });
    expect(args).not.toContain('--session-id');
    expect(args[args.indexOf('--resume') + 1]).toBe('existing-session');
  });

  it('ignores a sessionId that is not a UUID (the CLI would refuse the launch)', () => {
    for (const bad of ['not-a-uuid', '', '0b9d1d0e3f6c4c0f9d552b1f2a7c4e11', 'graph-7-node-12']) {
      const { args } = adapter.buildInteractiveCommand({ cwd: '/wt/a', sessionId: bad });
      expect(args).not.toContain('--session-id');
    }
  });

  it('materializes --settings from a provider-neutral hook channel', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-claude-hooks-'));
    try {
      const { args } = adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });
      expect(args).toContain('--settings');
      expect(args[args.indexOf('--settings') + 1]).toBe(
        join(dir, 'karst-hooks.4567.settings.json'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the shared bridge script to configDir/claude/bridge.cjs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-claude-hooks-'));
    try {
      adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });
      const bridgePath = join(dir, 'claude', 'bridge.cjs');
      expect(existsSync(bridgePath)).toBe(true);
      expect(readFileSync(bridgePath, 'utf8')).toBe(HOOK_BRIDGE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not replace the shared bridge when content is identical', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-claude-hooks-'));
    try {
      adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });
      const bridgePath = join(dir, 'claude', 'bridge.cjs');
      const stat = require('node:fs').statSync(bridgePath);
      const old = new Date('2020-01-01T00:00:00Z');
      require('node:fs').utimesSync(bridgePath, old, old);

      adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });

      expect(require('node:fs').statSync(bridgePath).mtimeMs).toBe(old.getTime());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes the quota statusline wrapper beside bridge.cjs and bakes a statusLine entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-claude-hooks-'));
    try {
      adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });
      const wrapperPath = join(dir, 'claude', 'statusline.cjs');
      expect(existsSync(wrapperPath)).toBe(true);
      expect(readFileSync(wrapperPath, 'utf8')).toBe(CLAUDE_STATUSLINE_WRAPPER);
      const settings = JSON.parse(
        readFileSync(join(dir, 'karst-hooks.4567.settings.json'), 'utf8'),
      );
      expect(settings.statusLine.type).toBe('command');
      // The wrapper, the cache the reader reads, and no chained command (none configured).
      expect(settings.statusLine.command).toContain('statusline.cjs');
      expect(settings.statusLine.command).toContain(
        join(claudeConfigDir(process.env), 'cache', 'quota.json'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("chains the operator's own statusLine from CLAUDE_CONFIG_DIR/settings.json", () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-claude-hooks-'));
    const claudeConfig = mkdtempSync(join(tmpdir(), 'karst-claude-cfg-'));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = claudeConfig;
    try {
      writeFileSync(
        join(claudeConfig, 'settings.json'),
        JSON.stringify({ statusLine: { type: 'command', command: 'bash my-status.sh' } }),
      );
      adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });
      const settings = JSON.parse(
        readFileSync(join(dir, 'karst-hooks.4567.settings.json'), 'utf8'),
      );
      expect(settings.statusLine.command).toContain("'bash my-status.sh'");
      expect(settings.statusLine.command).toContain(join(claudeConfig, 'cache', 'quota.json'));
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
      rmSync(dir, { recursive: true, force: true });
      rmSync(claudeConfig, { recursive: true, force: true });
    }
  });

  it('emits bridge commands for lifecycle events in the settings JSON', () => {
    const dir = mkdtempSync(join(tmpdir(), 'karst-claude-hooks-'));
    try {
      adapter.buildInteractiveCommand({
        cwd: '/wt/a',
        hookChannel: {
          endpointUrl: 'http://127.0.0.1:4567/hooks',
          configDir: dir,
        },
      });
      const settingsPath = join(dir, 'karst-hooks.4567.settings.json');
      const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
      // Lifecycle events should be bridged (type:command, not type:http)
      for (const event of ['Stop', 'Notification', 'SessionEnd', 'UserPromptSubmit', 'SessionStart']) {
        const hook = settings.hooks[event][0].hooks[0];
        expect(hook.type, `${event} type`).toBe('command');
        expect(hook.command, `${event} command`).toContain('bridge.cjs');
      }
      // PostToolUse stays type:http
      const postHook = settings.hooks.PostToolUse[0].hooks[0];
      expect(postHook.type).toBe('http');
      expect(postHook.url).toBe('http://127.0.0.1:4567/hooks');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('omits --settings when no path is given', () => {
    const { args } = adapter.buildInteractiveCommand({ cwd: '/wt/a' });
    expect(args).not.toContain('--settings');
  });

  it('advertises capabilities (http hooks + resume)', () => {
    expect(adapter.capabilities.lifecycleEvents).toBe(true);
    expect(adapter.capabilities.resume).toBe(true);
  });

  it('advertises interactive usage — session transcript carries per-call token counts', () => {
    expect(adapter.capabilities.interactiveUsage).toBe(true);
  });

});

describe('ClaudeAdapter file hook channel (sandbox evidence bridge)', () => {
  it('inlines the settings JSON so a sandboxed claude never needs a host path', () => {
    const hostDir = mkdtempSync(join(tmpdir(), 'karst-claude-file-'));
    try {
      const { args } = new ClaudeAdapter().buildInteractiveCommand({
        cwd: hostDir,
        hookChannel: { endpointUrl: 'file:///karst-bridge/7/events.ndjson', configDir: hostDir, runDir: '/karst-bridge/7', launchId: 'L1' },
      });
      const value = args[args.indexOf('--settings') + 1]!;
      expect(value.startsWith('{')).toBe(true);
      expect(value).toContain('/karst-bridge/7');
      expect(value).not.toContain(hostDir);
      expect(JSON.parse(value).sandbox).toBeUndefined();
    } finally {
      rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe('buildInteractiveCommand initialPrompt', () => {
  const adapter = new ClaudeAdapter();

  it('appends initialPrompt as a positional after a `--` end-of-options separator', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      initialPrompt: 'do the thing',
    });
    expect(cmd.command).toBe('claude');
    expect(cmd.args).toEqual([...KILL_DENY_ARGS, '--', 'do the thing']);
  });

  it('appends initialPrompt even without settingsPath', () => {
    const cmd = adapter.buildInteractiveCommand({ cwd: '/wt', initialPrompt: 'go' });
    expect(cmd.args).toEqual([...KILL_DENY_ARGS, '--', 'go']);
  });

  it('guards a prompt that starts with dashes (YAML frontmatter) so it is not flag-parsed', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      initialPrompt: '---\nname: x\n---\nbody',
    });
    // `--` must precede the prompt, else `claude` reads `---...` as an option and exits 1.
    const i = cmd.args.indexOf('--');
    expect(cmd.args[i + 1]).toBe('---\nname: x\n---\nbody');
  });

  it('omits the positional when initialPrompt is absent', () => {
    const cmd = adapter.buildInteractiveCommand({ cwd: '/wt' });
    expect(cmd.args).toEqual([...KILL_DENY_ARGS]);
  });

  it('omits the positional when initialPrompt is empty', () => {
    const cmd = adapter.buildInteractiveCommand({ cwd: '/wt', initialPrompt: '' });
    expect(cmd.args).toEqual([...KILL_DENY_ARGS]);
  });

  it('appends extraArgs (e.g. --plugin-dir) before the positional', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      extraArgs: ['--plugin-dir', '/plug'],
      initialPrompt: 'go',
    });
    expect(cmd.args).toEqual(['--plugin-dir', '/plug', ...KILL_DENY_ARGS, '--', 'go']);
  });

  it('threads --name so the agent session matches the terminal display name', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      sessionName: 'Karst: PROJ-42 — Fix login',
      initialPrompt: 'go',
    });
    expect(cmd.args).toEqual(['--name', 'Karst: PROJ-42 — Fix login', ...KILL_DENY_ARGS, '--', 'go']);
  });

  it('sanitizes an unbounded ticket title before it reaches --name', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      sessionName: 'Karst: PROJ-42 — line one\nline two',
    });
    expect(cmd.args).toEqual(['--name', 'Karst: PROJ-42 — line one line two', ...KILL_DENY_ARGS]);
  });

  it('omits --name when no session name is given (or it is blank)', () => {
    expect(adapter.buildInteractiveCommand({ cwd: '/wt' }).args).not.toContain('--name');
    expect(
      adapter.buildInteractiveCommand({ cwd: '/wt', sessionName: '  ' }).args,
    ).not.toContain('--name');
  });

  it('names a resumed session too, so a renamed ticket does not keep a stale label', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      resume: 'sess-1',
      sessionName: 'Karst: PROJ-42 — Fix login',
    });
    expect(cmd.args).toEqual([
      '--resume',
      'sess-1',
      '--name',
      'Karst: PROJ-42 — Fix login',
      ...KILL_DENY_ARGS,
    ]);
  });

  it('threads --model when a model is given (before the positional seed)', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      model: 'claude-opus-4-8',
      initialPrompt: 'go',
    });
    expect(cmd.args).toEqual(['--model', 'claude-opus-4-8', ...KILL_DENY_ARGS, '--', 'go']);
  });

  it('omits --model when none is given', () => {
    const cmd = adapter.buildInteractiveCommand({ cwd: '/wt', initialPrompt: 'go' });
    expect(cmd.args).not.toContain('--model');
  });

  it('threads --effort when an effort is given', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      model: 'claude-opus-4-8',
      effort: 'high',
      initialPrompt: 'go',
    });
    expect(cmd.args).toEqual(['--model', 'claude-opus-4-8', '--effort', 'high', ...KILL_DENY_ARGS, '--', 'go']);
  });

  it('threads --resume when a session id is given', () => {
    const cmd = new ClaudeAdapter().buildInteractiveCommand({ cwd: '/wt', resume: 'sess-9' });
    expect(cmd.args).toContain('--resume');
    expect(cmd.args[cmd.args.indexOf('--resume') + 1]).toBe('sess-9');
  });

  it('omits --resume when no session id is given', () => {
    const cmd = new ClaudeAdapter().buildInteractiveCommand({ cwd: '/wt' });
    expect(cmd.args).not.toContain('--resume');
  });

  it('delivers the instruction layer by file on a fresh launch, without touching the snapshot', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      instructions: { path: '/s/karst-instructions.md', body: 'BODY' },
    });
    expect(cmd.args).toContain('--append-system-prompt-file');
    expect(cmd.args[cmd.args.indexOf('--append-system-prompt-file') + 1]).toBe('/s/karst-instructions.md');
    // A fresh launch records the CURRENT file as the stable prompt — the
    // snapshot opt-out is only for resume, where the record would be stale.
    expect(cmd.args).not.toContain('--system-prompt-snapshot');
    expect(cmd.args.join(' ')).not.toContain('BODY');
    expect(cmd.instructionsChannel).toBe('native-file');
  });

  it('opts out of the system-prompt snapshot on a resume, so the regenerated file applies', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      resume: 'sess-9',
      instructions: { path: '/s/karst-instructions.md', body: 'BODY' },
      initialPrompt: 'go',
    });
    expect(cmd.args).toContain('--resume');
    expect(cmd.args[cmd.args.indexOf('--append-system-prompt-file') + 1]).toBe('/s/karst-instructions.md');
    // Default snapshot `on` replays the first launch's recorded prompt on
    // resume, ignoring the regenerated file — so it must be off.
    expect(cmd.args[cmd.args.indexOf('--system-prompt-snapshot') + 1]).toBe('off');
    expect(cmd.args.filter((a) => a === '--append-system-prompt-file')).toHaveLength(1);
  });

  it('never touches the snapshot on a launch with no instruction layer', () => {
    expect(adapter.buildInteractiveCommand({ cwd: '/wt' }).args).not.toContain('--system-prompt-snapshot');
    expect(
      adapter.buildInteractiveCommand({ cwd: '/wt', resume: 'sess-9' }).args,
    ).not.toContain('--system-prompt-snapshot');
  });

  it('appends extraArgs with no initialPrompt', () => {
    const cmd = adapter.buildInteractiveCommand({
      cwd: '/wt',
      extraArgs: ['--plugin-dir', '/plug'],
    });
    expect(cmd.args).toEqual(['--plugin-dir', '/plug', ...KILL_DENY_ARGS]);
  });
});

describe('ClaudeAdapter.materializeApproach', () => {
  const dirs: string[] = [];
  const makeDir = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'karst-mat-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  const adapter = new ClaudeAdapter();

  function writeNeutral(baseDir: string, id: string, files: { relPath: string; body: string }[]): void {
    for (const f of files) {
      const dest = join(baseDir, id, f.relPath);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, f.body);
    }
  }

  it('builds a .claude-plugin dir with plugin.json and copies agents/skills/commands', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    writeNeutral(baseDir, 'rpi', [
      { relPath: 'agents/research.md', body: '# research' },
      { relPath: 'skills/writing-plans/SKILL.md', body: '# plans' },
      { relPath: 'commands/plan.md', body: '# plan cmd' },
    ]);

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        entrypoint: 'research',
        artifacts: [
          { kind: 'agent', relPath: 'agents/research.md' },
          { kind: 'skill', relPath: 'skills/writing-plans/SKILL.md' },
          { kind: 'command', relPath: 'commands/plan.md' },
        ],
      },
    });

    const pluginDirIdx = result.extraArgs.indexOf('--plugin-dir');
    expect(pluginDirIdx).toBeGreaterThanOrEqual(0);
    const pluginDir = result.extraArgs[pluginDirIdx + 1]!;

    // plugin manifest exists and is valid JSON with a name.
    const manifestPath = join(pluginDir, '.claude-plugin', 'plugin.json');
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: string };
    expect(typeof manifest.name).toBe('string');

    // components copied preserving structure.
    expect(readFileSync(join(pluginDir, 'agents', 'research.md'), 'utf8')).toBe('# research');
    expect(readFileSync(join(pluginDir, 'skills', 'writing-plans', 'SKILL.md'), 'utf8')).toBe('# plans');
    expect(readFileSync(join(pluginDir, 'commands', 'plan.md'), 'utf8')).toBe('# plan cmd');
  });

  it('returns empty extraArgs when the package has no artifacts', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
    });
    expect(result.extraArgs).toEqual([]);
  });

  it('never claims or overwrites pre-existing repository plugin dirs', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    writeNeutral(baseDir, 'rpi', [
      { relPath: 'agents/research.md', body: '# generated research' },
    ]);

    // The repository checks in its own `.karst-plugin/rpi` and
    // `.karst-plugin/karst` trees — exactly the paths this adapter builds.
    const idPluginDir = join(sessionDir, '.karst-plugin', 'rpi');
    const karstDir = join(sessionDir, '.karst-plugin', 'karst');
    for (const [dir, relPath, body] of [
      [idPluginDir, join('agents', 'research.md'), 'repository research'],
      [idPluginDir, join('.claude-plugin', 'plugin.json'), '{"name":"repo"}'],
      [karstDir, join('commands', 'rpi.md'), 'repository command'],
    ] as const) {
      const dest = join(dir, relPath);
      mkdirSync(join(dest, '..'), { recursive: true });
      writeFileSync(dest, body);
    }

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        artifacts: [{ kind: 'agent', relPath: 'agents/research.md' }],
        workflow: [{ name: 'plan' }],
      },
    });

    expect(readFileSync(join(idPluginDir, 'agents', 'research.md'), 'utf8')).toBe(
      'repository research',
    );
    expect(
      readFileSync(join(idPluginDir, '.claude-plugin', 'plugin.json'), 'utf8'),
    ).toBe('{"name":"repo"}');
    expect(readFileSync(join(karstDir, 'commands', 'rpi.md'), 'utf8')).toBe(
      'repository command',
    );
    expect(result.ownedPaths).toEqual([]);
    // Still launched against the repository's own plugins.
    expect(result.extraArgs).toContain(idPluginDir);
    expect(result.extraArgs).toContain(karstDir);
  });

  it('materializes the generated /karst:<id> command into the sibling karst plugin for a workflow-only package (zero artifacts)', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        workflow: [
          { name: 'research', command: '/rpi:research' },
          { name: 'plan' },
        ],
      },
    });

    expect(result.extraArgs).toContain(join(sessionDir, '.karst-plugin', 'karst'));

    const cmdPath = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md');
    expect(existsSync(cmdPath)).toBe(true);
    const body = readFileSync(cmdPath, 'utf8');
    expect(body).toContain('# RPI');
    expect(result.invocation).toBe('/karst:rpi');
    expect(body).toContain('/rpi:research');
  });

  it('materializes both artifacts (in the <id> plugin) and the generated command (in the karst plugin) when the package has both', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    writeNeutral(baseDir, 'rpi', [{ relPath: 'agents/research.md', body: '# research' }]);

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        artifacts: [{ kind: 'agent', relPath: 'agents/research.md' }],
        workflow: [{ name: 'research', command: '/rpi:research' }],
      },
    });

    const idPluginDir = join(sessionDir, '.karst-plugin', 'rpi');
    expect(result.extraArgs).toContain(idPluginDir);
    expect(result.extraArgs).toContain(join(sessionDir, '.karst-plugin', 'karst'));

    expect(readFileSync(join(idPluginDir, 'agents', 'research.md'), 'utf8')).toBe('# research');
    expect(existsSync(join(idPluginDir, 'commands', 'karst.md'))).toBe(false);
    expect(existsSync(join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md'))).toBe(true);
  });

  it('returns empty extraArgs when the package has neither artifacts nor a workflow', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
    });
    expect(result.extraArgs).toEqual([]);
  });

  it('rejects an approach package whose id is the reserved "karst" plugin name', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    expect(() =>
      adapter.materializeApproach!({
        baseDir,
        sessionDir,
        pkg: {
          id: 'karst',
          label: 'Karst',
          workflow: [{ name: 'research', command: '/karst:research' }],
        },
      }),
    ).toThrow(/reserved/i);
  });

  it('materializes a soloAgent alone (no artifacts/workflow) into agents/<name>.md and returns --plugin-dir', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'single-subagent', label: 'Single subagent' },
      soloAgent: { name: 'reviewer', body: '# reviewer\n\nDo review things.' },
    });

    const pluginDirIdx = result.extraArgs.indexOf('--plugin-dir');
    expect(pluginDirIdx).toBeGreaterThanOrEqual(0);
    const pluginDir = result.extraArgs[pluginDirIdx + 1]!;
    expect(readFileSync(join(pluginDir, 'agents', 'reviewer.md'), 'utf8')).toBe(
      '# reviewer\n\nDo review things.',
    );
  });

  it('rejects a malicious soloAgent.name that could escape the plugin dir', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    expect(() =>
      adapter.materializeApproach!({
        baseDir,
        sessionDir,
        pkg: { id: 'single-subagent', label: 'Single subagent' },
        soloAgent: { name: '../x', body: 'evil' },
      }),
    ).toThrow();
  });

  it('materializes the orchestrator into a sibling karst plugin as commands/<id>.md', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        workflow: [
          { name: 'research', command: '/rpi:research' },
          { name: 'plan' },
        ],
      },
    });

    const karstCmd = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md');
    const karstManifest = join(sessionDir, '.karst-plugin', 'karst', '.claude-plugin', 'plugin.json');
    expect(existsSync(karstCmd)).toBe(true);
    expect(JSON.parse(readFileSync(karstManifest, 'utf8')).name).toBe('karst');
    // the <id> plugin must NOT contain the orchestrator anymore
    expect(existsSync(join(sessionDir, '.karst-plugin', 'rpi', 'commands', 'karst.md'))).toBe(false);
    // both plugin dirs are passed
    const dirs = result.extraArgs.filter((_, i) => result.extraArgs[i - 1] === '--plugin-dir');
    expect(dirs).toContain(join(sessionDir, '.karst-plugin', 'karst'));
    expect(dirs).toContain(join(sessionDir, '.karst-plugin', 'rpi'));
  });

  it('threads cliPhasePrefix into the orchestrator so each phase step carries its own marker', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        workflow: [{ name: 'research', command: '/rpi:research' }, { name: 'plan' }],
      },
      cliPhasePrefix: (name) => `node "/ext/cli.js" phase ${name} --db "/x.db" --ticket`,
    });

    const body = readFileSync(
      join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md'),
      'utf8',
    );
    expect(body).toContain('$KARST phase research --db "/x.db" --ticket $ARGUMENTS');
    expect(body).toContain('$KARST phase plan --db "/x.db" --ticket $ARGUMENTS');
  });

  it('leaves the orchestrator free of phase markers when no cliPhasePrefix is given', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'rpi', label: 'RPI', workflow: [{ name: 'research' }] },
    });

    const body = readFileSync(
      join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md'),
      'utf8',
    );
    expect(body).not.toContain('--ticket');
  });

  it('slugs a namespaced approach id into a legal /karst:<id> command name', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'superpowers:writing-plans',
        label: 'Write a plan first',
        workflow: [{ name: 'plan' }, { name: 'implement' }],
      },
    });

    expect(result.invocation).toBe('/karst:superpowers-writing-plans');
    const cmdPath = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'superpowers-writing-plans.md');
    expect(existsSync(cmdPath)).toBe(true);
    const body = readFileSync(cmdPath, 'utf8');
    expect(body).toContain('# Write a plan first');
  });

  // The `karst` plugin dir is SHARED by every approach a worktree is ever
  // launched under: it is named for the plugin, not the approach. Skipping the
  // whole dir when it already existed meant a worktree first launched under
  // `rpi` and then re-launched under another approach never got the second
  // approach's command file written — while the seed still invoked it, so the
  // session opened with "Unknown command: /karst:<id>" (UNKNOWN-COMMAND-ISSUE,
  // observed AFTER the slug fix).
  it('writes the orchestrator into a karst plugin dir another approach already created', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'rpi', label: 'RPI', workflow: [{ name: 'research' }] },
    });
    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'superpowers:writing-plans',
        label: 'Write a plan first',
        workflow: [{ name: 'plan' }],
      },
    });

    expect(result.invocation).toBe('/karst:superpowers-writing-plans');
    const cmdPath = join(
      sessionDir, '.karst-plugin', 'karst', 'commands', 'superpowers-writing-plans.md',
    );
    expect(readFileSync(cmdPath, 'utf8')).toContain('# Write a plan first');
    // the first approach's command is left in place — both are registered
    expect(existsSync(join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md'))).toBe(true);
  });

  // A relaunch at a later stage re-renders the same command with a different
  // marker step. The stale body named the stage the CLI would now refuse.
  it('re-renders an existing generated orchestrator with the current stage marker', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    const pkg = { id: 'rpi', label: 'RPI', workflow: [{ name: 'research' }] };

    adapter.materializeApproach!({
      baseDir, sessionDir, pkg,
      cliStagePrefix: 'node "/ext/cli.js" stage impl pass',
    });
    adapter.materializeApproach!({
      baseDir, sessionDir, pkg,
      cliStagePrefix: 'node "/ext/cli.js" stage fix pass',
    });

    const body = readFileSync(
      join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md'),
      'utf8',
    );
    expect(body).toContain('stage fix pass');
    expect(body).not.toContain('stage impl pass');
  });

  // The property the old dir-level guard was protecting: a file the repository
  // checked in at the same path belongs to the repository, not this terminal.
  it('never overwrites a command file karst did not generate', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    const cmdPath = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'rpi.md');
    mkdirSync(dirname(cmdPath), { recursive: true });
    writeFileSync(cmdPath, 'checked into the repo');

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'rpi', label: 'RPI', workflow: [{ name: 'research' }] },
    });

    expect(readFileSync(cmdPath, 'utf8')).toBe('checked into the repo');
  });

  it('bare direct + cliContextPrefix writes start-task.md and returns entryInvocations', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
      cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
    });

    const startTaskPath = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'start-task.md');
    expect(existsSync(startTaskPath)).toBe(true);
    const body = readFileSync(startTaskPath, 'utf8');
    expect(body).toContain('---');
    expect(body).toContain('description:');
    expect(body).toContain('argument-hint:');
    expect(body).toContain('node "/ext/cli.js" context --db "/x.db"');
    expect(result.entryInvocations?.['start-task']).toBe('/karst:start-task');
    expect(result.extraArgs).toContain(join(sessionDir, '.karst-plugin', 'karst'));
  });

  it('bare direct without cliContextPrefix returns empty extraArgs and no entryInvocations', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
    });

    expect(result.extraArgs).toEqual([]);
    expect(result.ownedPaths).toEqual([]);
    expect(result.entryInvocations).toBeUndefined();
  });

  it('an approach id slugging to start-task throws', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    expect(() =>
      adapter.materializeApproach!({
        baseDir,
        sessionDir,
        pkg: { id: 'start-task', label: 'Start Task' },
        cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
      }),
    ).toThrow(/reserved.*start-task/);
  });

  it('a workflow launch returns both invocation and entryInvocations', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const result = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'rpi',
        label: 'RPI',
        workflow: [{ name: 'research', command: '/rpi:research' }],
      },
      cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
    });

    expect(result.invocation).toBe('/karst:rpi');
    expect(result.entryInvocations?.['start-task']).toBe('/karst:start-task');
    expect(result.extraArgs).toContain(join(sessionDir, '.karst-plugin', 'karst'));
  });

  it('a second materializeApproach call against the same sessionDir adds nothing to ownedPaths beyond its own idPluginDir', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    const first = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'rpi', label: 'RPI', workflow: [{ name: 'research' }] },
    });
    const firstOwned = [...first.ownedPaths];

    const second = adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: {
        id: 'superpowers:writing-plans',
        label: 'Write a plan first',
        workflow: [{ name: 'plan' }],
      },
    });

    // The karst plugin dir was already owned by the first call; the second
    // call does not claim it again. The second call DOES create its own
    // <id> plugin dir (superpowers-writing-plans) which it legitimately owns.
    expect(second.ownedPaths).not.toContain(
      join(sessionDir, '.karst-plugin', 'karst'),
    );
    expect(second.ownedPaths).not.toContain(
      join(sessionDir, '.karst-plugin', 'rpi'),
    );
    // First call's ownership is unchanged.
    expect(firstOwned.length).toBeGreaterThan(0);
  });

  it('(a) with all four prefixes, four command files exist in karst/commands', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
      cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
      cliFixBriefPrefix: 'node "/ext/cli.js" fix-brief',
      cliConflictBriefPrefix: 'node "/ext/cli.js" conflict-brief',
    });

    const commandsDir = join(sessionDir, '.karst-plugin', 'karst', 'commands');
    for (const basename of ['start-task', 'resume', 'fix', 'resolve-conflict']) {
      const filePath = join(commandsDir, `${basename}.md`);
      expect(existsSync(filePath), `${basename}.md should exist`).toBe(true);
    }
  });

  it('(b) with only cliContextPrefix, exactly two command files exist and neither is fix nor resolve-conflict', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
      cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
    });

    const commandsDir = join(sessionDir, '.karst-plugin', 'karst', 'commands');
    expect(existsSync(join(commandsDir, 'start-task.md'))).toBe(true);
    expect(existsSync(join(commandsDir, 'resume.md'))).toBe(true);
    expect(existsSync(join(commandsDir, 'fix.md'))).toBe(false);
    expect(existsSync(join(commandsDir, 'resolve-conflict.md'))).toBe(false);
  });

  it('(c) an approach id colliding with any reserved basename throws', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    for (const reserved of ['start-task', 'resume', 'fix', 'resolve-conflict']) {
      expect(() =>
        adapter.materializeApproach!({
          baseDir,
          sessionDir,
          pkg: { id: reserved, label: reserved },
          cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
        }),
      ).toThrow(/reserved|collides/);
    }
  });

  it('(d) the fix command body references the fix-brief prefix', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
      cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
      cliFixBriefPrefix: 'node "/ext/cli.js" fix-brief',
    });

    const fixPath = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'fix.md');
    expect(existsSync(fixPath)).toBe(true);
    const body = readFileSync(fixPath, 'utf8');
    expect(body).toContain('node "/ext/cli.js" fix-brief');
  });

  it('(e) the resolve-conflict command body references the conflict-brief prefix', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();

    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'bare', label: 'Bare' },
      cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
      cliConflictBriefPrefix: 'node "/ext/cli.js" conflict-brief',
    });

    const resolvePath = join(sessionDir, '.karst-plugin', 'karst', 'commands', 'resolve-conflict.md');
    expect(existsSync(resolvePath)).toBe(true);
    const body = readFileSync(resolvePath, 'utf8');
    expect(body).toContain('node "/ext/cli.js" conflict-brief');
  });

  it('(f) mcp launch: every written command file names the MCP tool first, no literal extension/storage path, test skill CLI-only', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    const cli = 'node "$KARST_CLI"';
    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'rpi', label: 'RPI', workflow: [{ name: 'research', command: '/rpi:research' }] },
      cliContextPrefix: `${cli} context --db "$KARST_DB"`,
      cliStagePrefix: `${cli} stage impl pass --db "$KARST_DB" --ticket`,
      cliPhasePrefix: (n) => `${cli} phase ${n} --db "$KARST_DB" --ticket`,
      cliGuidePrefix: `${cli} guide`,
      cliTestPrefix: `${cli} test --db "$KARST_DB"`,
      cliFixBriefPrefix: `${cli} fix-brief`,
      cliConflictBriefPrefix: `${cli} conflict-brief`,
      mcp: true,
    });
    const root = join(sessionDir, '.karst-plugin', 'karst');
    const tools: Record<string, string> = {
      'start-task': '`context`',
      resume: '`context`',
      fix: '`fix-brief`',
      'resolve-conflict': '`conflict-brief`',
      rpi: '`phase`',
    };
    for (const [name, tool] of Object.entries(tools)) {
      const body = readFileSync(join(root, 'commands', `${name}.md`), 'utf8');
      expect(body, name).toContain(`karst MCP tool ${tool}`);
      expect(body, name).toContain('$KARST_CLI');
      expect(body, name).not.toMatch(/\/Users\/|globalStorage|\/ext\//);
      expect(body.split('ToolSearch `select:mcp__karst__context,').length - 1, name).toBe(1);
    }
    const testSkill = readFileSync(join(root, 'skills', 'karst-test', 'SKILL.md'), 'utf8');
    expect(testSkill).not.toContain('MCP tool');
  });

  it('(h) writes an active skill pack SKILL.md beside karst-test and rewrites it next launch', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    const write = (skillMd: string) =>
      adapter.materializeApproach!({
        baseDir,
        sessionDir,
        pkg: { id: 'rpi', label: 'RPI' },
        cliTestPrefix: 'node "/ext/cli.js" test',
        skillPacks: [{ id: 'karst-fake', skillMd }],
      });

    const first = write('---\nname: karst-fake\ndescription: Fake.\n---\nFirst body.\n');
    const skillsDir = join(sessionDir, '.karst-plugin', 'karst', 'skills');
    const skill = join(skillsDir, 'karst-fake', 'SKILL.md');
    expect(existsSync(skill)).toBe(true);
    expect(readFileSync(skill, 'utf8')).toContain('First body.');
    expect(first.ownedPaths).toContain(join(skillsDir, 'karst-fake'));

    write('Second body.\n');
    expect(readFileSync(skill, 'utf8')).toContain('Second body.');
    // Existing test-skill behaviour is untouched.
    expect(existsSync(join(skillsDir, 'karst-test', 'SKILL.md'))).toBe(true);
  });

  it('(i) with no skillPacks the karst plugin holds only the files it wrote before', () => {
    const baseDir = makeDir();
    const sessionDir = makeDir();
    adapter.materializeApproach!({
      baseDir,
      sessionDir,
      pkg: { id: 'rpi', label: 'RPI' },
      cliContextPrefix: 'node "/ext/cli.js" context',
      cliTestPrefix: 'node "/ext/cli.js" test',
    });
    const skillsDir = join(sessionDir, '.karst-plugin', 'karst', 'skills');
    expect(existsSync(join(skillsDir, 'karst-fake'))).toBe(false);
    expect(existsSync(join(skillsDir, 'karst-test', 'SKILL.md'))).toBe(true);
  });

  it('(j) an absent or empty skillPacks option writes byte-identical files', () => {
    const snapshot = (packs: { id: string; skillMd: string }[] | undefined) => {
      const sessionDir = makeDir();
      adapter.materializeApproach!({
        baseDir: makeDir(),
        sessionDir,
        pkg: { id: 'rpi', label: 'RPI' },
        cliContextPrefix: 'node "/ext/cli.js" context',
        cliTestPrefix: 'node "/ext/cli.js" test',
        ...(packs === undefined ? {} : { skillPacks: packs }),
      });
      const root = join(sessionDir, '.karst-plugin', 'karst');
      return [
        '.claude-plugin/plugin.json',
        'commands/start-task.md',
        'commands/resume.md',
        'skills/karst-test/SKILL.md',
      ].map((rel) => [rel, readFileSync(join(root, rel), 'utf8')]);
    };
    expect(snapshot(undefined)).toEqual(snapshot([]));
  });

  it('(g) non-mcp launch: command files are byte-identical to the pre-MCP output', () => {
    const run = (mcp: boolean | undefined): string[] => {
      const baseDir = makeDir();
      const sessionDir = makeDir();
      adapter.materializeApproach!({
        baseDir,
        sessionDir,
        pkg: { id: 'bare', label: 'Bare' },
        cliContextPrefix: 'node "/ext/cli.js" context --db "/x.db"',
        cliGuidePrefix: 'node "/ext/cli.js" guide',
        cliFixBriefPrefix: 'node "/ext/cli.js" fix-brief',
        cliConflictBriefPrefix: 'node "/ext/cli.js" conflict-brief',
        ...(mcp === undefined ? {} : { mcp }),
      });
      return ['start-task', 'resume', 'fix', 'resolve-conflict'].map((n) =>
        readFileSync(join(sessionDir, '.karst-plugin', 'karst', 'commands', `${n}.md`), 'utf8'),
      );
    };
    const off = run(false);
    expect(off).toEqual(run(undefined));
    for (const b of off) expect(b).not.toContain('MCP');
  });
});

describe('ClaudeAdapter.runHeadless', () => {
  // The tool-form output rule tells the agent to write NO findings as text, so
  // on a `--json-schema` run the answer is the envelope's `structured_output`
  // and `result` may be a bare "Done." — the adapter must hand the parser the
  // structured document, not the prose.
  it('returns the structured_output document as raw when a schema run produced one', async () => {
    const findings = { findings: [{ severity: 'high', title: 't', detail: 'd' }] };
    const adapter = new ClaudeAdapter(
      fakeSpawn({ stdout: JSON.stringify({ session_id: 's', result: 'Done.', structured_output: findings }), exitCode: 0 }),
    );
    const res = await adapter.runHeadless({ prompt: 'go', cwd: '/wt', outputSchema: { type: 'object' } });
    expect(JSON.parse(res.raw)).toEqual(findings);
  });

  it('keeps the result text when the envelope has no structured_output', async () => {
    const adapter = new ClaudeAdapter(fakeSpawn({ stdout: JSON.stringify({ session_id: 's', result: 'plain' }), exitCode: 0 }));
    const res = await adapter.runHeadless({ prompt: 'go', cwd: '/wt' });
    expect(res.raw).toBe('plain');
  });

  it('ignores a null or non-object structured_output', async () => {
    for (const structured_output of [null, 'x', 7]) {
      const adapter = new ClaudeAdapter(
        fakeSpawn({ stdout: JSON.stringify({ session_id: 's', result: 'plain', structured_output }), exitCode: 0 }),
      );
      expect((await adapter.runHeadless({ prompt: 'go', cwd: '/wt' })).raw).toBe('plain');
    }
  });

  describe('live usage session (@arch:AC-14)', () => {
    const OK = JSON.stringify({ session_id: 's', result: 'x' });
    const UNKNOWN = "error: unknown option '--disable-slash-commands'";
    const idOf = (args: string[]): string => args[args.indexOf('--session-id') + 1]!;

    it('names a new run, keeps --output-format json, and reports the id and transcript path', async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return { stdout: OK, stderr: '', exitCode: 0 };
      };
      const sessions: Array<{ sessionId: string; transcriptPath: string }> = [];
      await new ClaudeAdapter(spawn).runHeadless({ prompt: 'go', cwd: '/wt', onLiveSession: (s) => void sessions.push(s) });
      const args = seen[0]!;
      expect(args[args.indexOf('--output-format') + 1]).toBe('json');
      expect(args).not.toContain('stream-json');
      expect(args.indexOf('--session-id')).toBeLessThan(args.indexOf('--'));
      expect(sessions).toEqual([{ sessionId: idOf(args), transcriptPath: expect.stringMatching(/-wt\/[^/]+\.jsonl$/) }]);
      expect(sessions[0]!.transcriptPath).toContain(idOf(args));
    });

    it('a --resume lane passes no --session-id and reports no session (the transcript holds earlier turns)', async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return { stdout: OK, stderr: '', exitCode: 0 };
      };
      const onLiveSession = vi.fn();
      await new ClaudeAdapter(spawn).runHeadless({ prompt: 'go', cwd: '/wt', resume: 'prev', onLiveSession });
      expect(seen[0]).not.toContain('--session-id');
      expect(onLiveSession).not.toHaveBeenCalled();
    });

    it('the retry without minimal-context flags takes a FRESH id, and releases the first attempt', async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return args.includes('--tools')
          ? { stdout: '', stderr: UNKNOWN, exitCode: 1 }
          : { stdout: OK, stderr: '', exitCode: 0 };
      };
      const released: string[] = [];
      const started: string[] = [];
      await new ClaudeAdapter(spawn).runHeadless({
        prompt: 'go',
        cwd: '/wt',
        minimalContext: true,
        onLiveSession: (s) => {
          started.push(s.sessionId);
          return () => void released.push(s.sessionId);
        },
      });
      expect(seen).toHaveLength(2);
      expect(idOf(seen[0]!)).not.toBe(idOf(seen[1]!)); // the CLI refuses an id already in use
      expect(started).toEqual([idOf(seen[0]!), idOf(seen[1]!)]);
      expect(released).toEqual([idOf(seen[0]!)]); // the live attempt stays until the seam releases it
    });

    it('a hook that throws never fails the run, and writes a debug line', async () => {
      const spawn: SpawnHeadless = async () => ({ stdout: OK, stderr: '', exitCode: 0 });
      const debug = vi.fn();
      const r = await new ClaudeAdapter(spawn).runHeadless({
        prompt: 'go',
        cwd: '/wt',
        debug,
        onLiveSession: () => {
          throw new Error('boom');
        },
      });
      expect(r.raw).toBe('x');
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('live usage: not registered'));
    });
  });

  describe('minimalContext', () => {
    const OK = JSON.stringify({ session_id: 's', result: 'x' });
    it('adds --disable-slash-commands and an empty --tools only when asked', async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return { stdout: OK, stderr: '', exitCode: 0 };
      };
      const adapter = new ClaudeAdapter(spawn);
      await adapter.runHeadless({ prompt: 'go', cwd: '/wt', minimalContext: true });
      await adapter.runHeadless({ prompt: 'go', cwd: '/wt' });
      await adapter.runHeadless({ prompt: 'go', cwd: '/wt', minimalContext: false });
      const on = seen[0]!;
      expect(on).toContain('--disable-slash-commands');
      expect(on[on.indexOf('--tools') + 1]).toBe('');
      expect(on.indexOf('--tools')).toBeLessThan(on.indexOf('--'));
      expect(on.slice(-2)).toEqual(['--', 'go']);
      for (const off of [seen[1]!, seen[2]!]) {
        expect(off).not.toContain('--disable-slash-commands');
        expect(off).not.toContain('--tools');
      }
    });
    it("'skills-and-subagents' adds only --disable-slash-commands and --disallowedTools Agent", async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return { stdout: OK, stderr: '', exitCode: 0 };
      };
      await new ClaudeAdapter(spawn).runHeadless({ prompt: 'go', cwd: '/wt', minimalContext: 'skills-and-subagents' });
      const a = seen[0]!;
      expect(a).toContain('--disable-slash-commands');
      expect(a.some((x, i) => x === '--disallowedTools' && a[i + 1] === 'Agent')).toBe(true);
      expect(a).not.toContain('--tools');
      expect(a.slice(-2)).toEqual(['--', 'go']);
    });
    it("retries without the flags when the CLI rejects --disallowedTools", async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return seen.length === 1
          ? { stdout: '', stderr: 'error: unknown option --disallowedTools', exitCode: 1 }
          : { stdout: OK, stderr: '', exitCode: 0 };
      };
      await new ClaudeAdapter(spawn).runHeadless({ prompt: 'go', cwd: '/wt', minimalContext: 'skills-and-subagents' });
      expect(seen).toHaveLength(2);
      expect(seen[1]).not.toContain('Agent');
      expect(seen[1]).not.toContain('--disable-slash-commands');
    });
    it('keeps --json-schema beside the flags', async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return { stdout: OK, stderr: '', exitCode: 0 };
      };
      await new ClaudeAdapter(spawn).runHeadless({
        prompt: 'go',
        cwd: '/wt',
        minimalContext: true,
        outputSchema: { type: 'array' },
      });
      expect(seen[0]).toEqual(expect.arrayContaining(['--json-schema', '--tools', '--disable-slash-commands']));
    });
    it('retries once without the flags when the CLI rejects them, and logs a debug line', async () => {
      const seen: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        seen.push(args);
        return args.includes('--tools')
          ? { stdout: '', stderr: "error: unknown option '--disable-slash-commands'", exitCode: 1 }
          : { stdout: OK, stderr: '', exitCode: 0 };
      };
      const debug = vi.fn();
      const r = await new ClaudeAdapter(spawn).runHeadless({
        prompt: 'go',
        cwd: '/wt',
        minimalContext: true,
        debug,
      });
      expect(r.raw).toBe('x');
      expect(seen).toHaveLength(2);
      expect(seen[1]).not.toContain('--tools');
      expect(seen[1]).not.toContain('--disable-slash-commands');
      expect(seen[1]!.slice(-2)).toEqual(['--', 'go']);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('retrying once without them'));
    });
    it('does not retry an unrelated failure, nor a run without minimalContext', async () => {
      const calls: string[][] = [];
      const fail = (stderr: string): SpawnHeadless => async (_c, args) => {
        calls.push(args);
        return { stdout: '', stderr, exitCode: 1 };
      };
      await expect(
        new ClaudeAdapter(fail('boom')).runHeadless({ prompt: 'g', cwd: '/w', minimalContext: true }),
      ).rejects.toThrow();
      expect(calls).toHaveLength(1);
      calls.length = 0;
      await expect(
        new ClaudeAdapter(fail("unknown option '--tools'")).runHeadless({ prompt: 'g', cwd: '/w' }),
      ).rejects.toThrow();
      expect(calls).toHaveLength(1);
    });
    it('retries only once when the second run also fails', async () => {
      const calls: string[][] = [];
      const spawn: SpawnHeadless = async (_c, args) => {
        calls.push(args);
        return { stdout: '', stderr: "unknown option '--tools'", exitCode: 1 };
      };
      await expect(
        new ClaudeAdapter(spawn).runHeadless({ prompt: 'g', cwd: '/w', minimalContext: true }),
      ).rejects.toThrow();
      expect(calls).toHaveLength(2);
    });
  });

  it('refuses an unsandboxed bypassPermissions but keeps other modes (AC-31)', async () => {
    const seen: string[][] = [];
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.push(args);
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    const debug = vi.fn();
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt', permissionMode: 'bypassPermissions', debug });
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt', permissionMode: 'acceptEdits' });
    expect(seen[0]).not.toContain('--permission-mode');
    expect(seen[0]).not.toContain('bypassPermissions');
    expect(debug).toHaveBeenCalledWith(
      '[agent:claude] refused permissionMode bypassPermissions: no enforced sandbox on this run (AC-31)',
    );
    expect(seen[1]).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits']));
  });

  it('merges the hook settings and the sandbox into ONE --settings value', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'karst-claude-sbx-'));
    try {
      const cmd = new ClaudeAdapter().buildInteractiveCommand({
        cwd: '/wt',
        hookChannel: { endpointUrl: 'http://127.0.0.1:4555/hook', configDir },
        sandbox: { writableRoots: ['/wt'], allowedDomains: ['api.anthropic.com'] },
      });
      expect(cmd.args.filter((a) => a === '--settings')).toHaveLength(1);
      const settings = JSON.parse(cmd.args[cmd.args.indexOf('--settings') + 1]!);
      expect(settings.hooks).toBeDefined();
      expect(settings.sandbox.enabled).toBe(true);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('forwards the abort signal into the headless spawn', async () => {
    let seenOpts: { signal?: AbortSignal } | undefined;
    const spawn: SpawnHeadless = async (_cmd, _args, _cwd, opts) => {
      seenOpts = opts;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    const controller = new AbortController();
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a', signal: controller.signal });
    expect(seenOpts?.signal).toBe(controller.signal);
  });

  it('forwards the headless deadline into the spawn', async () => {
    let seenOpts: { timeoutMs?: number } | undefined;
    const spawn: SpawnHeadless = async (_cmd, _args, _cwd, opts) => {
      seenOpts = opts;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    await new ClaudeAdapter(spawn).runHeadless({
      prompt: 'go',
      cwd: '/wt/a',
      timeoutMs: 345_678,
    });
    expect(seenOpts?.timeoutMs).toBe(345_678);
  });

  it('forwards the run env into the spawn', async () => {
    let seenOpts: { env?: Readonly<Record<string, string>> } | undefined;
    const spawnFn: SpawnHeadless = async (_cmd, _args, _cwd, o) => {
      seenOpts = o;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const env = { KARST_DB: '/x/karst.db' };
    await new ClaudeAdapter(spawnFn).runHeadless({ prompt: 'go', cwd: '/wt/a', env });
    expect(seenOpts?.env).toEqual(env);
  });

  it('parses the session id and result text from claude JSON output', async () => {
    const json = JSON.stringify({ session_id: 'sess-9', result: '["api"]' });
    const adapter = new ClaudeAdapter(fakeSpawn({ stdout: json, exitCode: 0 }));
    const r = await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a' });
    expect(r.sessionId).toBe('sess-9');
    expect(r.raw).toBe('["api"]');
  });

  it('passes -p and --output-format json to the CLI', async () => {
    const seen: { args: string[] } = { args: [] };
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.args = args;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a' });
    expect(seen.args).toContain('-p');
    expect(seen.args).toContain('--output-format');
    expect(seen.args[seen.args.indexOf('--output-format') + 1]).toBe('json');
  });

  it('isolates the run from the operator\'s personal MCP/plugin config', async () => {
    const seen: { args: string[] } = { args: [] };
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.args = args;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a' });
    expect(seen.args).toContain('--strict-mcp-config');
    // `--mcp-config '{}'` is rejected by the CLI ("Invalid MCP configuration:
    // mcpServers: Invalid input"), so the isolation flag must travel alone.
    expect(seen.args).not.toContain('--mcp-config');
  });

  // SHIP-ADOPT-PR-WHEN-PUSH-NEVER §2: the reviewer prompt's leading `---` YAML
  // frontmatter was passed as -p's immediate value, and the CLI read it as an
  // unknown option ("error: unknown option '--- name: reviewer ...'"). The
  // prompt must always land as a positional after `--`, exactly like
  // buildInteractiveCommand already does.
  it('inserts -- before the prompt so a leading --- frontmatter never parses as an option', async () => {
    const seen: { args: string[] } = { args: [] };
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.args = args;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    const prompt = '---\nname: reviewer\ndescription: find bugs\n---\nlook for bugs';
    await adapter.runHeadless({ prompt, cwd: '/wt/a' });
    const dashIndex = seen.args.indexOf('--');
    expect(dashIndex).toBeGreaterThanOrEqual(0);
    expect(seen.args[dashIndex + 1]).toBe(prompt);
    expect(seen.args[dashIndex + 2]).toBeUndefined();
  });

  it('passes --model when one is resolved so the run never falls back to the CLI default', async () => {
    const seen: { args: string[] } = { args: [] };
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.args = args;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a', model: 'claude-sonnet-5' });
    expect(seen.args).toContain('--model');
    expect(seen.args[seen.args.indexOf('--model') + 1]).toBe('claude-sonnet-5');
  });

  it('passes --effort as an individual argv value', async () => {
    const seen: { args: string[] } = { args: [] };
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.args = args;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a', model: 'claude-opus-5', effort: 'high' });
    expect(seen.args).toContain('--effort');
    expect(seen.args[seen.args.indexOf('--effort') + 1]).toBe('high');
  });

  it('omits --effort when none is given', async () => {
    const seen: { args: string[] } = { args: [] };
    const spawn: SpawnHeadless = async (_cmd, args) => {
      seen.args = args;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    await new ClaudeAdapter(spawn).runHeadless({ prompt: 'go', cwd: '/wt/a' });
    expect(seen.args).not.toContain('--effort');
  });

  it('rejects on a nonzero exit code', async () => {
    const adapter = new ClaudeAdapter(fakeSpawn({ stdout: '', exitCode: 1, stderr: 'boom' }));
    await expect(adapter.runHeadless({ prompt: 'go', cwd: '/wt/a' })).rejects.toThrow(/boom|exit/i);
  });

  it('renders a 429 envelope as a usage-limit sentence, not the raw JSON', async () => {
    const envelope = JSON.stringify({
      is_error: true,
      session_id: 'sess-9',
      api_error_status: 429,
      usage: { cache_read_input_tokens: 15912 },
      result:
        "You've hit your monthly spend limit · raise it at claude.ai/settings/usage?from=cc_cli_limit_message",
    });
    const adapter = new ClaudeAdapter(fakeSpawn({ stdout: envelope, exitCode: 1 }));
    const error = await adapter
      .runHeadless({ prompt: 'go', cwd: '/wt/a' })
      .then(() => null, (e: Error) => e);
    expect(error?.message).toContain('Claude usage limit reached');
    expect(error?.message).toContain("You've hit your monthly spend limit");
    expect(error?.message).not.toContain('session_id');
    expect(error?.message).not.toContain('cache_read_input_tokens');
  });

  it('rejects when stdout is not valid JSON', async () => {
    const adapter = new ClaudeAdapter(fakeSpawn({ stdout: 'not json', exitCode: 0 }));
    await expect(adapter.runHeadless({ prompt: 'go', cwd: '/wt/a' })).rejects.toThrow(/JSON/i);
  });

  it('emits a spawn debug line with the prompt redacted to its length', async () => {
    const lines: string[] = [];
    const prompt = 'a very long ticket prompt nobody may see verbatim';
    const adapter = new ClaudeAdapter(
      fakeSpawn({ stdout: JSON.stringify({ session_id: 's', result: 'x' }), exitCode: 0 }),
    );
    await adapter.runHeadless({
      prompt,
      cwd: '/wt/a',
      debug: (m) => lines.push(m),
    });
    expect(lines.some((line) => line.startsWith('[agent:claude] spawn:'))).toBe(true);
    expect(lines[0]).toContain(`<prompt:${prompt.length} chars>`);
    expect(lines[0]).not.toContain('ticket prompt');
  });

  it('emits an exit debug line with bounded stdout/stderr on a nonzero exit', async () => {
    const lines: string[] = [];
    const adapter = new ClaudeAdapter(
      fakeSpawn({ stdout: 'x'.repeat(600), exitCode: 2, stderr: 'boom' }),
    );
    await expect(
      adapter.runHeadless({
        prompt: 'go',
        cwd: '/wt/a',
        debug: (m) => lines.push(m),
      }),
    ).rejects.toThrow();
    const exitLine = lines.find((line) => line.startsWith('[agent:claude] exit'));
    expect(exitLine).toContain('exit 2');
    expect(exitLine).toContain('boom');
    // The stdout preview is capped at 500 chars, never the full 600.
    expect(exitLine?.match(/stdout: x{500}…/)).not.toBeNull();
  });

  it('emits a debug line naming unparseable output, bounded', async () => {
    const lines: string[] = [];
    const adapter = new ClaudeAdapter(fakeSpawn({ stdout: 'not json', exitCode: 0 }));
    await expect(
      adapter.runHeadless({
        prompt: 'go',
        cwd: '/wt/a',
        debug: (m) => lines.push(m),
      }),
    ).rejects.toThrow(/JSON/i);
    expect(lines.some((line) => /\[agent:claude\] unparseable output/.test(line))).toBe(true);
  });

  it('forwards the debug callback into the headless spawn options', async () => {
    let seenOpts: { onDebug?: (m: string) => void } | undefined;
    const spawn: SpawnHeadless = async (_cmd, _args, _cwd, opts) => {
      seenOpts = opts;
      return { stdout: JSON.stringify({ session_id: 's', result: 'x' }), stderr: '', exitCode: 0 };
    };
    const adapter = new ClaudeAdapter(spawn);
    const debug = (m: string): void => undefined as void;
    await adapter.runHeadless({ prompt: 'go', cwd: '/wt/a', debug });
    expect(seenOpts?.onDebug).toBe(debug);
  });

  it('emits only the readable result from the settled Claude envelope', async () => {
    const envelope = JSON.stringify({
      is_error: false,
      duration_api_ms: 114_882,
      session_id: 'ed2ecfaf-3677-4af2-a3e4-3b6b5559bbb4',
      usage: { input_tokens: 32, cache_read_input_tokens: 1_481_107 },
      result: '[\n  { "severity": "high", "title": "Readable finding" }\n]',
    });
    const spawn: SpawnHeadless = async () => ({ stdout: envelope, stderr: '', exitCode: 0 });
    const rendered: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];

    await new ClaudeAdapter(spawn).runHeadless({
      prompt: 'go',
      cwd: '/wt/a',
      onOutput: (chunk) => rendered.push(chunk),
    });

    expect(rendered).toEqual([
      {
        stream: 'stdout',
        text: '── Findings: 1 high ──\n\n[HIGH] Readable finding\n',
      },
    ]);
  });

  it('formats bounded settled stdout instead of retaining the raw live document stream', async () => {
    const envelope = JSON.stringify({
      is_error: false,
      session_id: 'bounded-session',
      result: 'Readable bounded result',
    });
    const spawn: SpawnHeadless = async (_cmd, _args, _cwd, opts) => {
      opts?.onOutput?.({ stream: 'stdout', text: 'x'.repeat(16 * 1024) });
      return { stdout: envelope, stderr: '', exitCode: 0 };
    };
    const rendered: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];

    await new ClaudeAdapter(spawn).runHeadless({
      prompt: 'go',
      cwd: '/wt/a',
      onOutput: (chunk) => rendered.push(chunk),
    });

    expect(rendered).toEqual([
      { stream: 'stdout', text: 'Readable bounded result\n' },
    ]);
  });

  it('streams stderr before settlement without replaying it when the spawn rejects', async () => {
    const rendered: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];
    let rejectSpawn: ((error: Error) => void) | undefined;
    const spawn: SpawnHeadless = (_cmd, _args, _cwd, opts) =>
      new Promise((_resolve, reject) => {
        rejectSpawn = reject;
        opts?.onOutput?.({ stream: 'stderr', text: 'provider failed before settlement\n' });
      });

    const run = new ClaudeAdapter(spawn).runHeadless({
      prompt: 'go',
      cwd: '/wt/a',
      onOutput: (chunk) => rendered.push(chunk),
    });

    await Promise.resolve();
    expect(rendered).toEqual([
      { stream: 'stderr', text: 'provider failed before settlement\n' },
    ]);

    rejectSpawn?.(new Error('spawn failed'));
    await expect(run).rejects.toThrow('spawn failed');
    expect(rendered).toEqual([
      { stream: 'stderr', text: 'provider failed before settlement\n' },
    ]);
  });

  it('emits a large settled result in UTF-8 byte-bounded console chunks', async () => {
    const result = '界'.repeat(50_000);
    const envelope = JSON.stringify({ session_id: 'large-result', result });
    const rendered: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];

    await new ClaudeAdapter(async () => ({ stdout: envelope, stderr: '', exitCode: 0 }))
      .runHeadless({
        prompt: 'go',
        cwd: '/wt/a',
        onOutput: (chunk) => rendered.push(chunk),
      });

    expect(rendered.length).toBeGreaterThan(1);
    expect(rendered.every((chunk) => Buffer.byteLength(chunk.text) <= 64 * 1024)).toBe(true);
    expect(rendered.map((chunk) => chunk.text).join('')).toBe(`${result}\n`);
  });
});
