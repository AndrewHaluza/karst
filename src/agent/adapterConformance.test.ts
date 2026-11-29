/**
 * The cross-adapter conformance suite (869ej1zpv R2).
 *
 * Every rule here is universal — it belongs to the SEAM, not to a core's flag
 * vocabulary — and every one of them had drifted, because each was pinned four
 * times in four files by convention. A fix landed in whichever adapter the
 * reporter happened to be running: `--model` was pinned on three cores and
 * missing on the fourth, the endpoint rebind existed for codex alone, the
 * readable console stream for two of four.
 *
 * The suite loops `IMPLEMENTED_PROVIDERS` through `resolveAdapter`, so a fifth
 * core is under test the moment it is added to `FACTORIES` — it cannot be
 * copied from an existing adapter minus a rule.
 */
import { describe, it, expect } from 'vitest';
import { resolveAdapter } from './registry.js';
import { IMPLEMENTED_PROVIDERS } from './provider.js';
import { consoleLineRendererFor } from './consoleFormat.js';
import { KARST_EXCLUDE_RULES } from '../runtime/karstExcludes.js';
import type { AgentAdapter, MaterializeOpts, RunHeadlessOpts } from './adapter.js';
import type { HeadlessSpawnOptions } from './headlessSpawn.js';
import type { AgentProvider } from '../manifest/types.js';
import type { AdapterSurfaces, SurfaceSupport } from './surfaces.js';
import { INSTRUCTIONS_POINTER_MARKER } from './instructions.js';
import { autonomousLaunch } from './autonomousLaunch.js';
import { SSH_CORES } from './sandboxCores.js';
import { createDockerSessionRunner } from './docker/dockerRunner.js';
import { fakeDockerProcess } from './docker/fakeDockerProcess.js';
import { dockerNames } from './docker/dockerNames.js';
import { createSshDockerSessionRunner } from './ssh/sshDockerRunner.js';
import { createSshSessionRunner } from './ssh/sshRunner.js';
import { fakeSshProcess } from './ssh/fakeSshProcess.js';
import { fakeSbxProcess } from './sbx/fakeSbxProcess.js';
import type { RemoteDef } from '../manifest/types.js';
import { UsageLimitError } from './cliFailure.js';
import { PROCESS_WIDE_KILL_COMMANDS, claudeProcessKillDeny } from './processKillGuard.js';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, sep } from 'node:path';

/** Replace the adapter's spawn with one that records argv and answers `stdout`. */
type SpawnCall = {
  command: string;
  args: string[];
  cwd: string;
  opts?: HeadlessSpawnOptions;
  /** claude's `--mcp-config` document, read while the run held the temp file. */
  mcpConfig?: unknown;
};

function withRecordedSpawn(
  adapter: AgentAdapter,
  result: { stdout: string; stderr?: string; exitCode: number },
): SpawnCall[] {
  const calls: SpawnCall[] = [];
  // Every adapter holds its spawn on the same private field; the seam is what
  // is under test, so reaching it here is deliberate and kept in one helper.
  (adapter as unknown as { spawnHeadless: unknown }).spawnHeadless = async (
    command: string,
    args: string[],
    cwd: string,
    opts?: HeadlessSpawnOptions,
  ) => {
    // codex reads its configured MCP servers before the run. That discovery is
    // not the RUN argv this suite asserts on, so it is answered with an empty
    // list and kept out of `calls` (codex.integration.test.ts pins it).
    if (args.at(-1) === '--json' && args.at(-2) === 'list' && args.at(-3) === 'mcp') {
      return { stdout: '[]', stderr: '', exitCode: 0 };
    }
    // Read a run-scoped MCP config BEFORE the adapter's `finally` removes it.
    const mcpAt = args.indexOf('--mcp-config');
    const mcpConfig =
      mcpAt >= 0 && args[mcpAt + 1] !== undefined
        ? (JSON.parse(readFileSync(args[mcpAt + 1]!, 'utf8')) as unknown)
        : undefined;
    calls.push({ command, args, cwd, opts, ...(mcpConfig !== undefined ? { mcpConfig } : {}) });
    return { stdout: result.stdout, stderr: result.stderr ?? '', exitCode: result.exitCode };
  };
  return calls;
}

/**
 * A stdout each core parses as its own successful run. The output SHAPE is
 * provider-specific by definition (it is the one thing an adapter exists to
 * translate), so it is the only per-provider value in this suite.
 */
const OK_STDOUT: Record<AgentProvider, string> = {
  claude: JSON.stringify({ session_id: 'ses_1', result: 'ok' }),
  antigravity: JSON.stringify({ session_id: 'ses_1', result: 'ok' }),
  codex: [
    JSON.stringify({ type: 'thread.started', thread_id: 'ses_1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }),
  ].join('\n'),
  opencode: [
    JSON.stringify({ type: 'session', sessionID: 'ses_1' }),
    JSON.stringify({ type: 'text', part: { type: 'text', text: 'ok' } }),
  ].join('\n'),
  opencode2: [
    JSON.stringify({ type: 'step_start', sessionID: 'ses_1', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'text', sessionID: 'ses_1', part: { type: 'text', text: 'ok' } }),
  ].join('\n'),
};

function baseOpts(): RunHeadlessOpts {
  return { prompt: 'go', cwd: '/wt' };
}

function surfacesOf(provider: AgentProvider): AdapterSurfaces {
  const declared = resolveAdapter(provider).surfaces;
  if (!declared) throw new Error(`${provider} declares no surfaces`);
  return declared;
}

/** Flags that drop a core's prompts without a sandbox (AC-31). */
const SANDBOX_BYPASS_FLAGS = [
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--full-auto',
  '--yolo',
  '--auto',
];

function reasonOf(support: SurfaceSupport): string {
  return support.supported ? '' : support.reason;
}

// A direct ssh launch is PROMPTED on a machine the user owns: the runner does
// not enforce a sandbox, so no core may get a bypass flag or an allow-all env
// (D555, @arch:AC-31). Pinned across the SSH cores here because the runner is
// built from data, not from a per-core adapter rule.
describe('direct ssh launch keeps prompts (D555)', () => {
  it.each(SSH_CORES)('%s gets no bypass flag and no relaxed permission env', (core) => {
    const launch = autonomousLaunch(core, { enforcesSandbox: false });
    expect(launch.autonomous).toBe(false);
    expect(launch.args).toEqual([]);
    for (const flag of SANDBOX_BYPASS_FLAGS) expect(launch.args, `${core} ${flag}`).not.toContain(flag);
    const env = { OPENCODE_CONFIG_CONTENT: '{"permission":{"edit":"ask"}}', OPENCODE_PERMISSION: '{"edit":"ask"}' };
    expect(launch.env(env)).toEqual(env);
  });
});

// `mode: docker` on an SSH remote is a REAL container boundary, so it must grant
// the exact autonomy local docker does — and nothing else (D822, @arch:AC-31).
// The runner object is built, not described: the allow-all config is read from
// the env file the launch actually writes and compared with the local launch.
describe('ssh docker mode is as autonomous as local docker, and only then (D822)', () => {
  const REMOTE: RemoteDef = { host: 'vm.example.com', user: 'karst', mode: 'docker', remoteDir: '/srv/karst' };
  const APPROVAL_ENV = {
    OPENCODE_CONFIG_CONTENT: '{"permission":{"edit":"ask"}}',
    OPENCODE_PERMISSION: '{"edit":"ask"}',
  };
  const SPEC = { ticketId: 7, hostWorktreePath: '/wt', command: 'opencode', args: [] as string[], env: APPROVAL_ENV };

  function parseEnvFile(body: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const line of body.split('\n')) {
      if (line === '') continue;
      const at = line.indexOf('=');
      env[line.slice(0, at)] = line.slice(at + 1);
    }
    return env;
  }

  it.each(['opencode', 'opencode2'] as const)(
    '%s: the ssh docker runner writes the same allow-all config local docker places, and no check is skipped',
    async (core) => {
      const names = dockerNames({ projectRoot: '/p', ticketId: 7, core });
      const local = createDockerSessionRunner({ proc: fakeDockerProcess(), core, names, user: undefined });
      const ssh = fakeSshProcess();
      const runner = createSshDockerSessionRunner({
        ssh, sshBin: 'ssh', host: fakeSbxProcess(), remote: REMOTE, remoteName: 'devbox', controlDir: '/tmp/karst-ssh-0/',
        core, ticketId: 7, names: dockerNames({ projectRoot: '/p', ticketId: 7, core, installId: 'install1' }),
        user: { uid: 1000, gid: 1000 }, hostWorktreePath: '/wt', projectPrefix: 'karst-abcdef12',
        newRunId: () => 'abcd1234',
      });
      expect(runner.enforcesSandbox).toBe(local.enforcesSandbox);
      expect(runner.enforcesSandbox).toBe(true);
      expect(runner.autonomous).toBe(local.autonomous);
      expect(runner.autonomous).toBe(true);

      const spec = { ...SPEC, command: core };
      const placedLocal = local.placeInteractive(spec);
      const placedSsh = runner.placeInteractive(spec);
      await runner.prepareInteractive!(spec);
      const env = parseEnvFile(ssh.stdinCalls[0]!.stdin.toString('utf8'));
      // The one thing that matters: the SAME relaxed permission blob, so the
      // remote agent is neither prompted more nor less than the local one.
      expect(env.OPENCODE_CONFIG_CONTENT).toBe(placedLocal.env.OPENCODE_CONFIG_CONTENT);
      expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).permission.edit).toBe('allow');
      // No bypass flag can be smuggled by either placement.
      for (const flag of SANDBOX_BYPASS_FLAGS) {
        expect(placedLocal.shellArgs, `local ${core} ${flag}`).not.toContain(flag);
        expect(placedSsh.shellArgs.join(' '), `ssh docker ${core} ${flag}`).not.toContain(flag);
      }
    },
  );

  it('the direct ssh runner (enforcesSandbox: false) grants nothing (D555)', () => {
    const direct = createSshSessionRunner({
      ssh: fakeSshProcess(), sshBin: 'ssh', host: fakeSbxProcess(),
      remote: { ...REMOTE, mode: 'direct' }, remoteName: 'devbox',
      sandboxName: 'karst-abcdef12-7-opencode', projectPrefix: 'karst-abcdef12', controlDir: '/tmp/karst-ssh-0/',
      core: 'opencode', ticketId: 7, hostWorktreePath: '/wt', tmux: true,
    });
    expect(direct.enforcesSandbox).toBe(false);
    expect(direct.autonomous).toBe(false);
    const placed = direct.placeInteractive(SPEC);
    // The remote env file (not the launch) carries the env; the launch has none.
    expect(placed.env).toEqual({});
    expect(JSON.stringify(placed)).not.toContain('"edit":"allow"');
    for (const flag of SANDBOX_BYPASS_FLAGS) expect(JSON.stringify(placed)).not.toContain(flag);
  });
});

describe.each(IMPLEMENTED_PROVIDERS)('adapter conformance: %s', (provider) => {
  it('declares a position on every seam surface, with a reason for each drop', () => {
    const surfaces = surfacesOf(provider);
    const keys: Exclude<keyof AdapterSurfaces, 'structuredOutputForm'>[] = [
      'exactModel',
      'model',
      'effortHeadless',
      'effortInteractive',
      'allowedTools',
      'permissionMode',
      'resume',
      'sessionName',
      'consoleStream',
      'structuredOutput',
      'hookChannel',
      'endpointRebind',
      'mcpIsolationHeadless',
      'mcpServersHeadless',
      'toolActivity',
      'skillDiscovery',
      'entryOrchestrators',
      'readOnlyInteractive',
      'addDirsInteractive',
      'mcpConfigInteractive',
      'sandboxInteractive',
      'processKillDeny',
      'headlessPolicy',
      'minimalHeadlessContext',
      'interactiveGatePolicy',
      'interactiveAttendedPolicy',
      'accounts',
    ];
    for (const key of keys) {
      const support = surfaces[key];
      expect(support, `${provider}.surfaces.${key}`).toBeDefined();
      if (!support.supported) {
        // An unexplained drop is the bug this rule exists to prevent: the
        // reason IS the drop-site comment a future fixer reads.
        expect(reasonOf(support).length, `${provider}.surfaces.${key} reason`).toBeGreaterThan(20);
      }
    }
  });

  // Folder trust (T661): every core answers the launch-time trust hook, so a
  // fresh graph workspace / worktree never opens on a trust dialog. A core with
  // no prompt is an explicit no-op (its own comment says why) — never an
  // adapter that forgot the method and silently kept the bug.
  it('implements the launch-time folder-trust hook', () => {
    expect(typeof resolveAdapter(provider).ensureWorkspaceTrusted, `${provider}.ensureWorkspaceTrusted`).toBe(
      'function',
    );
  });

  // MAILBOX-DELIVERY-RELIABLE-SUBMIT: typed nudges type the text, wait this
  // per-core window, then send the submit `\r`. A core that forgets to declare
  // it would fall back to a shared default and submit mid-paste on exactly the
  // core whose TUI needed the longer window — so every resolved adapter MUST
  // state its own measured delay.
  it('declares a positive submit delay for typed nudges', () => {
    const delay = resolveAdapter(provider).capabilities.submitDelayMs;
    expect(typeof delay, `${provider}.capabilities.submitDelayMs`).toBe('number');
    expect(Number.isSafeInteger(delay), `${provider}.capabilities.submitDelayMs integer`).toBe(true);
    expect(delay, `${provider}.capabilities.submitDelayMs`).toBeGreaterThan(0);
  });

  it('pins the resolved model on a headless run when it declares model support', async () => {
    const surfaces = surfacesOf(provider);
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless({ ...baseOpts(), model: 'a-model-id' });
    const args = calls[0]!.args;
    if (surfaces.model.supported) {
      // Without this the CLI falls back to its own default, which was measured
      // at opus pricing on a PR-description call (869ef1e6x) and was still
      // missing from the agy path a release later (869ej1zpv G1).
      expect(args, `${provider} headless argv`).toContain('a-model-id');
    } else {
      expect(args).not.toContain('a-model-id');
    }
  });

  it('pins the resolved effort on a headless run when it declares effort support', async () => {
    const surfaces = surfacesOf(provider);
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    // Effort is meaningless without a model to attach it to (opencode2 encodes
    // it as a `#<effort>` suffix on the model id), so the probe always
    // resolves a model first — exactly as karst's launch resolution does.
    await adapter.runHeadless({ ...baseOpts(), model: 'a-model-id', effort: 'high' });
    const argv = calls[0]!.args.join(' ');
    expect(argv.includes('high'), `${provider} headless effort`).toBe(
      surfaces.effortHeadless.supported,
    );
  });

  it('offers a live usage session only where the core can name its transcript (@arch:AC-14)', async () => {
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    const sessions: Array<{ sessionId: string; transcriptPath: string }> = [];
    await adapter.runHeadless({ ...baseOpts(), onLiveSession: (s) => void sessions.push(s) });
    if (provider === 'claude') {
      // A new run names its own session, keeps the single-envelope output, and reports the same id.
      const args = calls[0]!.args;
      expect(args).toContain('--session-id');
      expect(args[args.indexOf('--output-format') + 1]).toBe('json');
      expect(sessions).toHaveLength(1);
      expect(args[args.indexOf('--session-id') + 1]).toBe(sessions[0]!.sessionId);
      expect(sessions[0]!.transcriptPath.endsWith(`${sessions[0]!.sessionId}.jsonl`)).toBe(true);
    } else {
      expect(calls[0]!.args, `${provider} has no live reader`).not.toContain('--session-id');
      expect(sessions, `${provider} has no live reader`).toHaveLength(0);
    }
  });

  it('carries the resume id into a headless run', async () => {
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless({ ...baseOpts(), resume: 'ses_prev' });
    expect(calls[0]!.args, `${provider} headless resume`).toContain('ses_prev');
  });

  /**
   * The read-only planning launch, per core. Each mechanism was verified
   * against the installed CLI (claude/codex by live probe, opencode by its
   * effective `agent list` rules, agy by `agy --help`): edits must be blocked
   * or approval-gated, the stack repos readable, and the karst CLI's
   * `draft propose` (which writes only the cwd's outbox) must still be possible.
   * No planning launch may make the registry writable or name it.
   *
   * Native "plan" modes are deliberately NOT used: claude's refuses the filing
   * command outright (leaving the mode makes the session writable), and
   * opencode's plan agent is overridden by a project `opencode.json`. agy is
   * the exception: `plan` is its only non-editing mode, so it is used and
   * readOnlyInteractive is DECLARED unsupported.
   */
  type Launch = { args: string[]; env: Record<string, string> };
  const opencodePermission = (l: Launch): Record<string, unknown> =>
    JSON.parse(l.env.OPENCODE_PERMISSION ?? '{}') as Record<string, unknown>;
  // v2 carries the same object nested under CONFIG_CONTENT's singular
  // `permission` key; the ordered `permissions` array is the RESOLVED internal
  // shape, never an input. `?? {}` keeps the absent case assertable.
  const opencode2Permission = (l: Launch): Record<string, unknown> => {
    const parsed = JSON.parse(l.env.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      permission?: Record<string, unknown>;
    };
    return parsed.permission ?? {};
  };
  const after = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

  const READ_ONLY: Record<AgentProvider, (l: Launch) => void> = {
    claude: ({ args }) => {
      expect(after(args, '--permission-mode')).toBe('default');
      const i = args.indexOf('--disallowedTools');
      expect(args.slice(i + 1, i + 4)).toEqual(['Edit', 'Write', 'NotebookEdit']);
    },
    codex: ({ args }) => {
      expect(after(args, '--sandbox')).toBe('workspace-write');
      // Only the cwd (the scratch dir holding the outbox) is writable.
      expect(args).toContain('sandbox_workspace_write.writable_roots=[]');
      // An --add-dir is WRITABLE under workspace-write; the sandbox reads the whole disk anyway.
      expect(args).not.toContain('/repos/api');
    },
    opencode: (l) => {
      const permission = opencodePermission(l);
      expect(permission).toMatchObject({ edit: 'deny' });
      // The bash catch-all asks; the kill deny follows it (last-match-wins).
      expect(permission.bash).toMatchObject({ '*': 'ask' });
    },
    // agy 1.2.17 accepts only `accept-edits` | `plan` (anything else falls back
    // to the SAVED mode). `plan` is the only non-editing one; nothing verifies it
    // enforces read-only, so agy DECLARES readOnlyInteractive unsupported.
    antigravity: ({ args }) => {
      expect(after(args, '--mode')).toBe('plan');
    },
    // opencode2's read-only mechanism is a singular `permission` object in
    // `OPENCODE_CONFIG_CONTENT`: `edit` deny blocks a file edit (live-verified on
    // 2.0.24) and `bash` ask gates shell, so the core CAN block edits and a
    // planning launch needs no acknowledgement.
    opencode2: (l) => {
      const permission = opencode2Permission(l);
      expect(permission).toMatchObject({ edit: 'deny' });
      expect(permission.bash).toMatchObject({ '*': 'ask' });
    },
  };

  const READS_DIR: Record<AgentProvider, (l: Launch, dir: string) => void> = {
    claude: ({ args }, dir) => expect(args[args.indexOf(dir) - 1]).toBe('--add-dir'),
    codex: ({ args }, dir) => expect(args[args.indexOf(dir) - 1]).toBe('--add-dir'),
    opencode: (l, dir) =>
      expect(opencodePermission(l).external_directory).toMatchObject({ '*': 'ask', [`${dir}/**`]: 'allow' }),
    antigravity: ({ args }, dir) => expect(args[args.indexOf(dir) - 1]).toBe('--add-dir'),
    opencode2: (l, dir) =>
      expect(opencode2Permission(l).external_directory).toMatchObject({
        '*': 'ask',
        [`${dir}/**`]: 'allow',
      }),
  };

  it('launches a read-only planning session by its verified mechanism', () => {
    const supported = surfacesOf(provider).readOnlyInteractive.supported;
    expect(supported).toBe(provider !== 'antigravity');
    const launch = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/karst/scratch',
      readOnly: true,
      addDirs: ['/repos/api'],
      initialPrompt: 'plan it',
    });
    if (supported) READ_ONLY[provider](launch);
    expect(JSON.stringify(launch), `${provider} planning launch names no registry`).not.toMatch(/karst\.db|KARST_DB/);
    expect(launch.args.at(-1), `${provider} prompt stays last`).toBe('plan it');
  });

  it('opens only the artifacts dir to the file tools on a read-only planning launch', () => {
    const supported = surfacesOf(provider).readOnlyInteractive.supported;
    const { args, env } = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/karst/scratch',
      readOnly: true,
      writableDir: '/karst/scratch/artifacts',
      addDirs: ['/repos/api'],
      initialPrompt: 'plan it',
    });
    const l = { args, env };
    if (provider === 'claude') {
      // The CLI applies an Edit(path) rule to every file-write tool and warns
      // "never matches" on a Write(path) rule, so only Edit rules are written.
      const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'));
      expect(allowed).toEqual(['Edit(//karst/scratch/artifacts/**)']);
      expect(args.filter((a) => a.startsWith('Write('))).toEqual([]);
      const denied = args.slice(args.indexOf('--disallowedTools') + 1);
      expect(denied).toContain('NotebookEdit');
      expect(denied).not.toContain('Edit');
      expect(denied).not.toContain('Write');
      for (const path of ['/repos/api/**', '/karst/scratch/outbox/**', '/karst/scratch/karst-instructions.md']) {
        expect(denied).toContain(`Edit(/${path})`);
        expect(denied).not.toContain(`Write(/${path})`);
      }
    } else if (provider === 'codex') {
      // workspace-write with no extra roots: cwd (so artifacts) is writable, the repos are not.
      expect(after(args, '--sandbox')).toBe('workspace-write');
      expect(args).toContain('sandbox_workspace_write.writable_roots=[]');
      expect(args).not.toContain('/repos/api');
    } else if (provider === 'opencode' || provider === 'opencode2') {
      const permission = provider === 'opencode' ? opencodePermission(l) : opencode2Permission(l);
      // Last match wins: the catch-all deny comes first, the artifacts allow
      // after it. The cwd-relative form is required too: the CLI rewrites a
      // path inside cwd to a relative resource string.
      expect(Object.entries(permission.edit as Record<string, string>)).toEqual([
        ['*', 'deny'],
        ['/karst/scratch/artifacts/**', 'allow'],
        ['artifacts/**', 'allow'],
      ]);
      expect(permission.bash).toMatchObject({ '*': 'ask' });
    } else {
      // agy: `--mode plan` stays; a write to the artifacts dir is not verified.
      expect(supported).toBe(false);
      expect(after(args, '--mode')).toBe('plan');
    }
  });

  it('never applies the read-only policy to an ordinary launch (the kill deny is not one)', () => {
    const { args, env } = resolveAdapter(provider).buildInteractiveCommand({ cwd: '/wt', initialPrompt: 'go' });
    // The read-only POLICY tokens are absent from an ordinary launch.
    for (const token of ['workspace-write', '--mode', '--permission-mode']) {
      expect(args, `${provider} ordinary launch must not carry ${token}`).not.toContain(token);
    }
    // claude's kill deny rides argv when there is no hook channel (and the
    // settings file when there is), so `--disallowedTools` is present — but
    // never the read-only edit tools. opencode/2 carry the deny in their
    // permission blob below, never the read-only ask.
    if (provider === 'claude') {
      const i = args.indexOf('--disallowedTools');
      expect(i).toBeGreaterThan(-1);
      expect(args.slice(i + 1)).not.toContain('Edit');
    } else {
      expect(args).not.toContain('--disallowedTools');
    }
    // The opencode blobs carry the kill deny, never an edit-deny or a bash-ask catch-all.
    for (const blob of [env.OPENCODE_PERMISSION, env.OPENCODE_CONFIG_CONTENT]) {
      if (!blob) continue;
      const parsed = JSON.parse(blob) as {
        permission?: { edit?: unknown; bash?: Record<string, string> };
        edit?: unknown;
        bash?: Record<string, string>;
      };
      const permission = parsed.permission ?? parsed;
      expect(permission.edit, `${provider} ordinary launch must deny no edits`).toBeUndefined();
      if (permission.bash) {
        expect(permission.bash['*'], `${provider} ordinary launch must ask for no catch-all`).toBeUndefined();
      }
    }
  });

  /**
   * The process kill deny (incident 2026-10-12) lands on EVERY core in the
   * core's own channel, or the core declares a reason. `processKillGuard.ts` is
   * the single list; a claim is checked against real argv/env here.
   */
  it('denies the process-wide kill commands in its own channel when declared supported', () => {
    const support = surfacesOf(provider).processKillDeny;
    if (!support.supported) {
      expect(reasonOf(support).length, `${provider}.processKillDeny reason`).toBeGreaterThan(20);
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), 'karst-kill-conf-'));
    try {
      // A ticket session always carries a hook channel; claude's deny rides the
      // `--settings` file that channel writes, opencode/2's rides the permission
      // blob they carry without one. Either way the six commands must be present.
      const launch = resolveAdapter(provider).buildInteractiveCommand({
        cwd: '/wt',
        ...(provider === 'claude'
          ? { hookChannel: { endpointUrl: 'http://127.0.0.1:4567/hooks', configDir: dir } }
          : {}),
        initialPrompt: 'go',
      });
      let text = JSON.stringify({ args: launch.args, env: launch.env });
      if (provider === 'claude') {
        const path = launch.args[launch.args.indexOf('--settings') + 1]!;
        text += readFileSync(path, 'utf8');
      }
      for (const command of PROCESS_WIDE_KILL_COMMANDS) {
        expect(text, `${provider} interactive launch must deny ${command}`).toContain(command);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Sandbox evidence bridge: a FILE hook channel writes its scripts to the
   * host bridge dir but every command the agent runs names the dir as the
   * agent sees it (`runDir`). The settings path claude reads is host-side by
   * design, so its CONTENT is checked in place of the path.
   */
  it('composes file-channel hook commands from runDir and writes scripts to configDir', () => {
    const support = surfacesOf(provider).hookChannel;
    if (!support.supported) {
      expect(reasonOf(support).length, `${provider}.hookChannel reason`).toBeGreaterThan(20);
      return;
    }
    const hostBridgeDir = mkdtempSync(join(tmpdir(), 'karst-filechan-'));
    const cwd = mkdtempSync(join(tmpdir(), 'karst-filechan-wt-'));
    try {
      const launch = resolveAdapter(provider).buildInteractiveCommand({
        cwd,
        hookChannel: {
          endpointUrl: 'file:///karst-bridge/7/events.ndjson',
          configDir: hostBridgeDir,
          runDir: '/karst-bridge/7',
        },
        initialPrompt: 'go',
      });
      const args = launch.args.map((arg, i) =>
        launch.args[i - 1] === '--settings' && existsSync(arg) ? readFileSync(arg, 'utf8') : arg,
      );
      let text = JSON.stringify({ args, env: launch.env });
      for (const owned of launch.ownedPaths ?? []) text += readFileSync(owned, 'utf8');
      expect(text).toContain('/karst-bridge/7');
      expect(text).not.toContain(hostBridgeDir);
      expect(existsSync(join(hostBridgeDir, provider, 'bridge.cjs'))).toBe(true);
      expect(existsSync(join(hostBridgeDir, provider, 'emit-marker.cjs'))).toBe(true);
    } finally {
      rmSync(hostBridgeDir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('denies the process-wide kill commands on a headless run when declared supported', async () => {
    const support = surfacesOf(provider).processKillDeny;
    if (!support.supported) return;
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless(baseOpts());
    const text = JSON.stringify({ args: calls[0]!.args, env: calls[0]!.opts?.isolationEnv });
    for (const command of PROCESS_WIDE_KILL_COMMANDS) {
      expect(text, `${provider} headless run must deny ${command}`).toContain(command);
    }
  });

  it('translates policy "gate" into its own sandbox channel, or declares why not', async () => {
    const support = surfacesOf(provider).headlessPolicy;
    if (!support.supported) {
      expect(reasonOf(support).length, `${provider}.headlessPolicy reason`).toBeGreaterThan(20);
      return;
    }
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless(baseOpts());
    await adapter.runHeadless({ ...baseOpts(), policy: 'gate' });
    // opencode2 follows a run with a `session export` read; only the runs count.
    const [plain, gated] = calls.filter((c) => c.args[0] !== 'session');
    const text = JSON.stringify({ args: gated!.args, env: gated!.opts?.isolationEnv });
    const base = JSON.stringify({ args: plain!.args, env: plain!.opts?.isolationEnv });
    expect(text, `${provider} gate run must differ from an ordinary run`).not.toBe(base);
    if (provider === 'codex') {
      expect(text).toContain('workspace-write');
      expect(text).toContain('approval_policy');
    } else {
      expect(text).toContain('npm rebuild*');
      expect(text).toContain('.claude.json');
    }
  });

  it.each([
    ['gate', 'interactiveGatePolicy'],
    ['attended', 'interactiveAttendedPolicy'],
  ] as const)(
    'translates interactive policy %s into its own channel, or declares why not',
    (policy, key) => {
      const support = surfacesOf(provider)[key];
      if (!support.supported) {
        expect(reasonOf(support).length, `${provider}.${key} reason`).toBeGreaterThan(20);
        return;
      }
      const adapter = resolveAdapter(provider);
      const plain = adapter.buildInteractiveCommand({ cwd: '/ws', initialPrompt: 'go' });
      const scoped = adapter.buildInteractiveCommand({ cwd: '/ws', initialPrompt: 'go', policy });
      const text = (c: typeof plain): string => JSON.stringify({ args: c.args, env: c.env });
      expect(text(scoped), `${provider} ${policy} launch must differ from a bare one`).not.toBe(
        text(plain),
      );
      if (provider === 'codex') {
        expect(text(scoped)).toContain('workspace-write');
      } else {
        expect(text(scoped)).toContain('.claude.json');
        expect(text(scoped)).toMatch(/pkill/);
      }
      if (policy === 'gate' && provider !== 'codex') expect(text(scoped)).toContain('npm rebuild*');
      if (policy === 'attended') expect(text(scoped)).not.toContain('npm rebuild*');
    },
  );

  it('a read-only planning/setup launch already blocks home-config writes', () => {
    const launch = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/scratch',
      readOnly: true,
    });
    const text = JSON.stringify({ args: launch.args, env: launch.env });
    if (provider === 'claude') expect(text).toContain('"Edit","Write"');
    else if (provider === 'codex') expect(text).toContain('workspace-write');
    else if (provider === 'antigravity') expect(text).toContain('plan');
    else expect(text).toMatch(/"edit\\*":\\*"deny/);
  });

  it('makes every extra directory readable', () => {
    const supported = surfacesOf(provider).addDirsInteractive.supported;
    expect(supported).toBe(true);
    const launch = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/stack',
      addDirs: ['/repos/api', '/repos/web'],
      initialPrompt: 'plan it',
    });
    if (supported) {
      for (const dir of ['/repos/api', '/repos/web']) READS_DIR[provider](launch, dir);
    }
    expect(launch.args.at(-1)).toBe('plan it');
  });

  // AC-31: the core's OWN sandbox, or nothing. A core that cannot enforce one
  // never relaxes its prompts, and no launch ever carries a bypass flag.
  it('translates a sandbox policy into the core sandbox, or ignores it when unsupported', () => {
    const supported = surfacesOf(provider).sandboxInteractive.supported;
    const policy = { writableRoots: ['/wt', '/repo/.git'], allowedDomains: ['api.example.com'] };
    const adapter = resolveAdapter(provider);
    const plain = adapter.buildInteractiveCommand({ cwd: '/wt' });
    const boxed = adapter.buildInteractiveCommand({ cwd: '/wt', sandbox: policy });
    for (const launch of [plain, boxed]) {
      for (const flag of SANDBOX_BYPASS_FLAGS) expect(launch.args, `${provider} ${flag}`).not.toContain(flag);
    }
    if (!supported) {
      expect(boxed.args).toEqual(plain.args);
      expect(boxed.env).toEqual(plain.env);
      return;
    }
    if (provider === 'claude') {
      const settings = JSON.parse(boxed.args[boxed.args.indexOf('--settings') + 1]!);
      expect(settings.sandbox).toEqual({
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        filesystem: { allowWrite: ['/wt', '/repo/.git'] },
        network: { allowedDomains: ['api.example.com'] },
      });
      // The sandbox keeps the process-kill deny: only the mode is added.
      expect(settings.permissions).toEqual({ defaultMode: 'acceptEdits', deny: claudeProcessKillDeny() });
    } else if (provider === 'codex') {
      expect(boxed.args).toEqual(
        expect.arrayContaining([
          '--sandbox',
          'workspace-write',
          '--ask-for-approval',
          'on-request',
          'sandbox_workspace_write.writable_roots=["/repo/.git"]',
          'sandbox_workspace_write.network_access=false',
        ]),
      );
    } else {
      throw new Error(`${provider} declares sandboxInteractive with no pinned mechanism`);
    }
  });

  // Gate and sandbox are exclusive: a launch carrying both must not emit two
  // contradictory sandbox / approval / network / writable-roots settings.
  it('never emits contradictory sandbox settings for policy "gate" plus a sandbox', () => {
    const policy = { writableRoots: ['/wt', '/repo/.git'], allowedDomains: ['api.example.com'] };
    const { args } = resolveAdapter(provider).buildInteractiveCommand({ cwd: '/wt', policy: 'gate', sandbox: policy });
    const count = (match: (arg: string) => boolean) => args.filter(match).length;
    expect(count((a) => a === '--sandbox'), provider).toBeLessThanOrEqual(1);
    expect(count((a) => a.startsWith('sandbox_workspace_write.network_access=')), provider).toBeLessThanOrEqual(1);
    expect(count((a) => a.startsWith('sandbox_workspace_write.writable_roots=')), provider).toBeLessThanOrEqual(1);
    expect(count((a) => a === '--ask-for-approval') + count((a) => a.startsWith('approval_policy=')), provider)
      .toBeLessThanOrEqual(1);
    for (const flag of SANDBOX_BYPASS_FLAGS) expect(args, `${provider} ${flag}`).not.toContain(flag);
  });

  it('registers a launch-time MCP config on the cores that declare support', () => {
    const supported = surfacesOf(provider).mcpConfigInteractive.supported;
    const dir = mkdtempSync(join(tmpdir(), 'karst-mcp-conf-'));
    const configPath = join(dir, 'mcp.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: { karst: { command: 'node', args: ['/cli/main.js', 'mcp', 'serve', '--db', '/db'] } },
      }),
    );
    try {
      const launch = resolveAdapter(provider).buildInteractiveCommand({ cwd: '/wt', mcpConfigPath: configPath });
      if (!supported) {
        expect(launch.args, `${provider} must not pass --mcp-config`).not.toContain('--mcp-config');
        const blob = launch.env.OPENCODE_CONFIG_CONTENT;
        if (blob) expect(JSON.parse(blob).mcp, `${provider} config blob`).toBeUndefined();
        return;
      }
      if (provider === 'claude') {
        expect(launch.args).toContain('--mcp-config');
        expect(launch.args).toContain(configPath);
      } else if (provider === 'opencode2') {
        const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!) as {
          mcp?: { karst?: { command?: string[] } };
        };
        expect(config.mcp?.karst?.command).toEqual(['node', '/cli/main.js', 'mcp', 'serve', '--db', '/db']);
      } else if (provider === 'opencode') {
        const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!) as {
          mcp?: { karst?: { type?: string; command?: string[]; enabled?: boolean } };
        };
        expect(config.mcp?.karst).toEqual({
          type: 'local',
          command: ['node', '/cli/main.js', 'mcp', 'serve', '--db', '/db'],
          enabled: true,
        });
      } else if (provider === 'codex') {
        const pairs = launch.args.flatMap((a, i) => (launch.args[i - 1] === '--config' ? [a] : []));
        expect(pairs).toContain('mcp_servers.karst.command="node"');
        expect(pairs).toContain('mcp_servers.karst.args=["/cli/main.js","mcp","serve","--db","/db"]');
        expect(launch.args).not.toContain('mcp_servers={}');
      } else {
        throw new Error(`provider ${provider} declares mcp support with no assertion`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encodes opencode2 permissions as the singular object, never a permissions array', () => {
    if (provider !== 'opencode2') return;
    const launch = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/karst/scratch',
      readOnly: true,
      addDirs: ['/repos/api'],
      initialPrompt: 'plan it',
    });
    const config = JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>;
    expect(config.permission, 'the config uses the singular `permission` key').toBeDefined();
    expect(config.permissions, 'the ordered `permissions` array is never an input').toBeUndefined();
    expect(Array.isArray(config.permission)).toBe(false);
  });

  const MCP_ISOLATION_FLAG: Record<AgentProvider, string | null> = {
    claude: '--strict-mcp-config',
    codex: 'mcp_servers={}',
    opencode: null,
    opencode2: null,
    antigravity: null,
  };

  /**
   * Arguments a core's CLI REJECTS, per provider. A presence-only assertion
   * cannot catch an extra argument: claude's `--strict-mcp-config` shipped
   * paired with `--mcp-config '{}'`, whose value fails the CLI's schema
   * ("Invalid MCP configuration: mcpServers: Invalid input"), so every
   * headless run exited before doing work while conformance stayed green.
   * Exhaustive over AgentProvider — a fifth core is a compile error.
   */
  const FORBIDDEN_HEADLESS_ARGS: Record<AgentProvider, readonly string[]> = {
    claude: ['--mcp-config'],
    codex: [],
    opencode: [],
    // v2 `run` rejects all three: `--pure` suppresses the plugin the bridge
    // needs, `--dir` is not a `run` flag, and `--variant` was replaced by the
    // `#<effort>` model suffix.
    opencode2: ['--pure', '--dir', '--variant'],
    antigravity: [],
  };

  it('isolates a headless run from the operator\'s personal MCP/plugin config when declared supported', async () => {
    const surfaces = surfacesOf(provider);
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless(baseOpts());
    const args = calls[0]!.args;
    const flag = MCP_ISOLATION_FLAG[provider];
    if (surfaces.mcpIsolationHeadless.supported) {
      expect(flag, `${provider} must have an isolation flag mapped when declared supported`).not.toBeNull();
      expect(args, `${provider} headless argv`).toContain(flag);
    } else {
      expect(flag, `${provider} declared unsupported must map to null`).toBeNull();
    }
  });

  // § skill packs (D842): a headless role's karst-owned pack servers are the
  // ONLY servers such a run registers, and they ride each core's own per-run
  // channel ON TOP of the proven isolation. A core that cannot registers the
  // surface as unsupported and its argv is unchanged.
  it('registers the role\'s pack servers only on a core that declares mcpServersHeadless', async () => {
    const surfaces = surfacesOf(provider);
    expect(surfaces.mcpServersHeadless, `${provider} declares no mcpServersHeadless`).toBeDefined();
    const adapter = resolveAdapter(provider);
    const FAKE = 'karst-fake';
    const servers = { [FAKE]: { command: 'node', args: ['/fake/server.js'] } };

    // The no-pack baseline is the old argv: it can never carry a pack marker.
    const plain = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless(baseOpts());
    const plainArgs = plain[0]!.args;
    expect(plainArgs.join('\u0000'), `${provider} no-pack argv`).not.toContain(FAKE);

    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless({ ...baseOpts(), mcpServers: servers });
    const args = calls[0]!.args;

    if (!surfaces.mcpServersHeadless.supported) {
      // Declared unsupported: the option is dropped, and the argv is exactly the
      // no-pack argv (agy manages MCP only persistently).
      expect(args, `${provider} must not invent an MCP flag`).toEqual(plainArgs);
      return;
    }

    if (provider === 'claude') {
      // `--strict-mcp-config` alone isolates; the pack config rides its OWN file
      // (never `{}`, which the CLI rejects) and `-p` needs each server's tools
      // explicitly allowed or the agent cannot call them.
      const isolation = args.indexOf('--strict-mcp-config');
      const config = args.indexOf('--mcp-config');
      expect(isolation).toBeGreaterThanOrEqual(0);
      expect(config).toBe(isolation + 1);
      const file = args[config + 1]!;
      expect(file).not.toBe('{}');
      expect(calls[0]!.mcpConfig).toEqual({ mcpServers: servers });
      expect(args).toContain('--allowedTools');
      expect(args[args.indexOf('--allowedTools') + 1]).toContain(`mcp__${FAKE}`);
      // Per-run temp file: removed when the run ends.
      expect(existsSync(file), 'the temp MCP config is removed when the run ends').toBe(false);
      return;
    }
    if (provider === 'codex') {
      // The reset/disables come first; the pack pair follows and is MERGED.
      const reset = args.indexOf('mcp_servers={}');
      const pairs = args.flatMap((a, i) => (args[i - 1] === '--config' ? [a] : []));
      expect(reset).toBeGreaterThanOrEqual(0);
      expect(pairs).toContain(`mcp_servers.${FAKE}.command="node"`);
      expect(pairs).toContain(`mcp_servers.${FAKE}.args=["/fake/server.js"]`);
      const pairAt = args.indexOf(`mcp_servers.${FAKE}.command="node"`);
      expect(pairAt).toBeGreaterThan(reset);
      return;
    }
    // opencode and opencode2 carry the mcp section in the per-run config blob.
    const blob = calls[0]!.opts?.isolationEnv?.OPENCODE_CONFIG_CONTENT;
    expect(blob, `${provider} OPENCODE_CONFIG_CONTENT`).toBeTruthy();
    const config = JSON.parse(blob!) as {
      mcp?: Record<string, { type?: string; command?: string[]; enabled?: boolean }>;
    };
    expect(config.mcp?.[FAKE]).toEqual({
      type: 'local',
      command: ['node', '/fake/server.js'],
      enabled: true,
    });
  });

  it('leaves every argv and env byte-identical when no pack server is asked for', async () => {
    const adapter = resolveAdapter(provider);
    const without = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless(baseOpts());
    const explicitEmpty = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless({ ...baseOpts(), mcpServers: {} });
    // A fresh session id is generated per run; every OTHER argv entry (and the
    // env) must match exactly.
    const normalize = (args: string[]): string[] =>
      args.map((a, i) => (args[i - 1] === '--session-id' ? '<session-id>' : a));
    expect(normalize(explicitEmpty[0]!.args)).toEqual(normalize(without[0]!.args));
    expect(explicitEmpty[0]!.opts?.isolationEnv).toEqual(without[0]!.opts?.isolationEnv);
    expect(without[0]!.args).not.toContain('--mcp-config');
    expect(without[0]!.args.some((a) => a.startsWith('mcp__'))).toBe(false);
    expect(without[0]!.mcpConfig).toBeUndefined();
  });

  it('never passes an argument the core\'s CLI rejects', async () => {
    const adapter = resolveAdapter(provider);
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless({
      ...baseOpts(),
      resume: 'ses_prev',
      effort: 'high',
      outputSchema: { type: 'array', items: { type: 'object' } },
    });
    const args = calls[0]!.args;
    for (const forbidden of FORBIDDEN_HEADLESS_ARGS[provider]) {
      expect(args, `${provider} headless argv must not contain ${forbidden}`).not.toContain(
        forbidden,
      );
    }
  });

  it('translates an outputSchema into the core\'s structured-output flag when declared supported', async () => {
    const surfaces = surfacesOf(provider);
    const adapter = resolveAdapter(provider);
    const schema = { type: 'array', items: { type: 'object' } };
    const calls = withRecordedSpawn(adapter, { stdout: OK_STDOUT[provider], exitCode: 0 });
    await adapter.runHeadless({ ...baseOpts(), outputSchema: schema });
    const args = calls[0]!.args;
    if (surfaces.structuredOutput.supported) {
      // A supported core must actually hand the schema to its CLI — claude
      // inlines it (`--json-schema <json>`), codex points at a materialized file
      // (`--output-schema <file>`). The request must reach argv, never be
      // dropped on the floor.
      expect(
        args.some((a) => a === '--json-schema' || a === '--output-schema'),
        `${provider} structured-output flag`,
      ).toBe(true);
      // The serialized schema text (claude inline) or its file path (codex) must
      // appear in argv so the CLI can actually read it.
      expect(args.some((a) => a.includes('array') || a.includes('output-schema'))).toBe(true);
    } else {
      // An unsupported core must not fabricate a structured-output flag it cannot
      // honor — the prose contract stays the only path.
      expect(args.some((a) => a === '--json-schema' || a === '--output-schema')).toBe(false);
    }
  });

  it('rejects a nonzero exit with a bounded, single-line diagnostic', async () => {
    const adapter = resolveAdapter(provider);
    withRecordedSpawn(adapter, {
      stdout: 'x'.repeat(50_000),
      stderr: 'boom\nsecond line\n',
      exitCode: 1,
    });
    await expect(adapter.runHeadless(baseOpts())).rejects.toThrow();
    const error = await adapter
      .runHeadless(baseOpts())
      .then(() => new Error('expected a rejection'), (e: unknown) => e as Error);
    // `describeHeadlessFailure` is the ONE description of a failed headless run
    // (untrusted CLI prose: collapsed to one line and capped before it can
    // reach a verdict, a log or a toast).
    expect(error.message.includes('\n'), `${provider} failure is one line`).toBe(false);
    expect(error.message.length, `${provider} failure is bounded`).toBeLessThan(4_000);
  });

  // K11: a quota exhaustion is TYPED by every core, so the resilience layer
  // never has to guess from prose and the park can name the provider. All four
  // cores share one failure path shape — an exit code plus stdout/stderr — so a
  // core that forgot `headlessFailureError` would regress alone here.
  it('throws a typed UsageLimitError when the account is out of quota', async () => {
    const adapter = resolveAdapter(provider);
    withRecordedSpawn(adapter, {
      stdout: '',
      stderr: 'Error: insufficient_quota — you have run out of credits\n',
      exitCode: 1,
    });
    const error = await adapter
      .runHeadless(baseOpts())
      .then(() => new Error('expected a rejection'), (e: unknown) => e as Error);
    expect(error, `${provider} quota rejection`).toBeInstanceOf(UsageLimitError);
    expect((error as UsageLimitError).provider, `${provider} provider`).toBe(provider);
    expect((error as UsageLimitError).tool.length, `${provider} tool`).toBeGreaterThan(0);
  });

  it('aborts through the shared bounded spawner', async () => {
    // Not a spawn stub: this asserts the adapter delegates to `spawnHeadlessCli`,
    // which is what makes Stop reach a hung core and bounds it at 15 minutes.
    const adapter = resolveAdapter(provider);
    const controller = new AbortController();
    controller.abort();
    const error = await adapter
      .runHeadless({ ...baseOpts(), cwd: process.cwd(), signal: controller.signal })
      .then(() => new Error('expected a rejection'), (e: unknown) => e as Error);
    expect(error, `${provider} aborted run`).toBeInstanceOf(Error);
    expect(error.name, `${provider} abort rejection`).toBe('AbortError');
  });

  it('agrees with consoleFormat about whether it has a structured stream', () => {
    const surfaces = surfacesOf(provider);
    expect(consoleLineRendererFor(provider) !== null, `${provider} console renderer`).toBe(
      surfaces.consoleStream.supported,
    );
  });

  it('never claims or overwrites a pre-existing repository directory', () => {
    const adapter = resolveAdapter(provider);
    if (!adapter.materializeApproach) return;
    const root = mkdtempSync(join(tmpdir(), `karst-conformance-${provider}-`));
    const baseDir = join(root, 'approaches');
    const sessionDir = join(root, 'session');
    mkdirSync(join(baseDir, 'rpi', 'skills', 'planning'), { recursive: true });
    writeFileSync(
      join(baseDir, 'rpi', 'skills', 'planning', 'SKILL.md'),
      '---\nname: planning\ndescription: Plan.\n---\nPlan.',
    );
    const opts: MaterializeOpts = {
      pkg: {
        id: 'rpi',
        label: 'RPI',
        artifacts: [{ kind: 'skill', relPath: 'skills/planning/SKILL.md' }],
        workflow: [{ name: 'research' }],
      },
      baseDir,
      sessionDir,
      soloAgent: { name: 'planner', body: '# planner' },
    };

    const first = adapter.materializeApproach(opts);
    // Every owned path was created by THIS call and is inside the session dir.
    for (const owned of first.ownedPaths) {
      expect(existsSync(owned), `${provider} owned path exists`).toBe(true);
      expect(owned.startsWith(sessionDir), `${provider} owned path is session-local`).toBe(true);
    }

    // A repository that checks in its own tree at those paths keeps it: the
    // second call must neither rewrite the contents nor re-claim the path.
    // An owned path may be a directory (a plugin dir) or a single file (the
    // opencode bridge), so the sentinel is placed accordingly.
    const sentinelTargets = first.ownedPaths.map((owned) =>
      statSync(owned).isDirectory() ? join(owned, 'REPO-OWNED.md') : owned,
    );
    for (const sentinel of sentinelTargets) writeFileSync(sentinel, 'repo content');
    const second = adapter.materializeApproach(opts);
    expect(second.ownedPaths, `${provider} re-claims a pre-existing dir`).toEqual([]);
    for (const sentinel of sentinelTargets) {
      expect(readFileSync(sentinel, 'utf8'), `${provider} overwrote repository content`).toBe(
        'repo content',
      );
    }
  });

  it('has every materialized path covered by a karst exclude rule', () => {
    const adapter = resolveAdapter(provider);
    if (!adapter.materializeApproach) return;
    const root = mkdtempSync(join(tmpdir(), `karst-exclude-${provider}-`));
    const baseDir = join(root, 'approaches');
    mkdirSync(join(baseDir, 'rpi', 'skills', 'planning'), { recursive: true });
    writeFileSync(join(baseDir, 'rpi', 'skills', 'planning', 'SKILL.md'), '# s');
    const materialized = adapter.materializeApproach({
      pkg: {
        id: 'rpi',
        label: 'RPI',
        artifacts: [{ kind: 'skill', relPath: 'skills/planning/SKILL.md' }],
        workflow: [{ name: 'research' }],
      },
      baseDir,
      sessionDir: root,
    });
    // Ship's `prepareCommitInQuarantine` is a plain `git add -A`: an unexcluded
    // materialized path becomes a commit, a push, and a PR whose whole diff is
    // karst's own scaffolding (869eck3gv). Cleanup fires on session CLOSE and
    // ship usually runs before that, so exclusion is the invariant.
    for (const owned of materialized.ownedPaths) {
      const rel = relative(root, owned).split(sep).join('/');
      const covered = KARST_EXCLUDE_RULES.some((rule) => matchesExcludeRule(rule, rel));
      expect(covered, `${provider}: no KARST_EXCLUDE_RULES pattern covers /${rel}`).toBe(true);
    }
  });

  /**
   * The agent-instructions layer, per core (AGENT-INSTRUCTIONS-LAYER-PER). Each
   * adapter DECLARES how it delivers karst's own rules on every launch path; the
   * interactive path is wired today, headless/ACP are declared so a later
   * wiring cannot drift silently. The instruction BODY must never ride argv —
   * only a file path (native-file) or a pointer (pointer).
   */
  const INSTRUCTIONS = {
    path: '/karst/scratch/karst-instructions.md',
    body: '# Karst rules\nNEVER-INLINE-THIS-BODY',
  };

  it('declares an instruction-delivery channel for every launch path', () => {
    const delivery = resolveAdapter(provider).instructions;
    expect(delivery, `${provider}.instructions`).toBeDefined();
    for (const path of ['interactive', 'headless', 'acp'] as const) {
      expect(
        ['native-file', 'pointer', 'fallback', 'n/a'],
        `${provider}.instructions.${path}`,
      ).toContain(delivery![path]);
    }
    // Interactive is wired for every core today; headless/ACP are declared only.
    expect(delivery!.interactive, `${provider} interactive channel`).not.toBe('n/a');
    // A solo-agent launch reports `fallback` on exactly the cores that declare
    // `soloFallback` (the native channel cannot coexist with the persona).
    expect(
      Boolean(delivery!.soloFallback),
      `${provider} soloFallback declaration`,
    ).toBe(provider === 'codex' || provider === 'opencode' || provider === 'opencode2');
  });

  it('delivers the instruction layer through its declared interactive channel, never inline', () => {
    const delivery = resolveAdapter(provider).instructions!;
    const launched = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/karst/scratch',
      instructions: INSTRUCTIONS,
      initialPrompt: 'go',
    });
    expect(launched.instructionsChannel, `${provider} actual channel`).toBe(delivery.interactive);
    const argv = launched.args.join(' ');
    expect(argv, `${provider} must never inline the instruction body`).not.toContain(
      'NEVER-INLINE-THIS-BODY',
    );
    // The body must not leak into the launch env either — opencode2's
    // `OPENCODE_CONFIG_CONTENT` blob is the one place it could be smuggled in.
    expect(
      JSON.stringify(launched.env),
      `${provider} must never inline the instruction body in the env/config blob`,
    ).not.toContain('NEVER-INLINE-THIS-BODY');
    if (delivery.interactive === 'native-file') {
      expect(launched.args, `${provider} native-file flag`).toContain('--append-system-prompt-file');
      expect(launched.args, `${provider} native-file path`).toContain(INSTRUCTIONS.path);
      // A fresh launch records the CURRENT file as the stable prompt; the
      // snapshot opt-out is only for resume, where the record would be stale.
      expect(
        launched.args,
        `${provider} leaves the snapshot default on a fresh launch`,
      ).not.toContain('--system-prompt-snapshot');
    } else if (delivery.interactive === 'pointer') {
      expect(argv, `${provider} pointer marker`).toContain(INSTRUCTIONS_POINTER_MARKER);
      expect(argv, `${provider} pointer env name`).toContain('KARST_INSTRUCTIONS');
      if (provider === 'antigravity') {
        expect(argv, `${provider} pointer resolved path`).toContain(`(${INSTRUCTIONS.path})`);
      }
    }
  });

  it('re-attaches instructions on resume without duplicating the kickoff', () => {
    const delivery = resolveAdapter(provider).instructions!;
    const launched = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/wt',
      resume: 'ses_prev',
      instructions: INSTRUCTIONS,
      initialPrompt: 'KICKOFF-TOKEN',
    });
    const kickoffs = launched.args.filter((a) => a.includes('KICKOFF-TOKEN'));
    expect(kickoffs, `${provider} kickoff appears once`).toHaveLength(1);
    const argv = launched.args.join(' ');
    expect(argv, `${provider} resume must not inline the body`).not.toContain(
      'NEVER-INLINE-THIS-BODY',
    );
    if (delivery.interactive === 'native-file') {
      expect(
        launched.args.filter((a) => a === '--append-system-prompt-file'),
        `${provider} resume re-attaches the file once`,
      ).toHaveLength(1);
      // Without snapshot `off`, the resume would replay the first launch's
      // recorded prompt and ignore this regenerated file.
      expect(
        launched.args.slice(launched.args.indexOf('--system-prompt-snapshot') + 1)[0],
        `${provider} resume opts out of the system-prompt snapshot`,
      ).toBe('off');
    } else {
      const pointerCount = (argv.match(new RegExp(INSTRUCTIONS_POINTER_MARKER, 'g')) ?? []).length;
      expect(pointerCount, `${provider} resume re-attaches the pointer once`).toBe(1);
    }
  });

  it('reports fallback and leaves the rules in the kickoff for a solo-agent launch (codex/opencode)', () => {
    if (provider !== 'codex' && provider !== 'opencode' && provider !== 'opencode2') return;
    const launched = resolveAdapter(provider).buildInteractiveCommand({
      cwd: '/wt',
      instructions: INSTRUCTIONS,
      soloAgent: true,
      initialPrompt: 'PERSONA-KICKOFF',
    });
    expect(launched.instructionsChannel, `${provider} solo channel`).toBe('fallback');
    const argv = launched.args.join(' ');
    expect(argv, `${provider} solo launch adds no pointer`).not.toContain(INSTRUCTIONS_POINTER_MARKER);
    expect(argv, `${provider} solo launch inlines no body`).not.toContain('NEVER-INLINE-THIS-BODY');
    expect(argv, `${provider} solo persona stays in the kickoff`).toContain('PERSONA-KICKOFF');
  });
});

/**
 * Does a root-anchored `.git/info/exclude` rule cover this working-tree-relative
 * path? Only the shapes the rule list actually uses: a literal prefix, a
 * trailing `/`, and a single `*` inside one path segment.
 */
function matchesExcludeRule(rule: string, relPath: string): boolean {
  const pattern = rule.replace(/^\//, '').replace(/\/$/, '');
  const patternParts = pattern.split('/');
  const pathParts = relPath.split('/');
  if (pathParts.length < patternParts.length) return false;
  return patternParts.every((part, index) => {
    const segment = pathParts[index]!;
    if (!part.includes('*')) return part === segment;
    const [prefix, suffix] = part.split('*') as [string, string];
    return segment.startsWith(prefix) && segment.endsWith(suffix);
  });
}

describe('the seam itself', () => {
  it('declares surfaces for every provider registry.ts can resolve', () => {
    for (const provider of IMPLEMENTED_PROVIDERS) {
      expect(resolveAdapter(provider).surfaces, `${provider} surfaces`).toBeDefined();
    }
  });

  it('keeps dirname(dirname()) of the failure log equal to the configDir the bridge is given', () => {
    // The codex bridge recovers configDir from its diagnostics path argument by
    // walking two directories up. Parameterizing the provider must not change
    // that arithmetic.
    const configDir = join(tmpdir(), 'cfg');
    for (const provider of ['codex', 'opencode'] as const) {
      const path = join(configDir, provider, 'hook-failures.jsonl');
      expect(dirname(dirname(path))).toBe(configDir);
    }
  });
});

/**
 * The measured typed-submit window is a per-core fact (PARITY.md §6): a wrong
 * value or a stale doc row silently breaks the core whose TUI needed it, and
 * the conformance suite above only asserts the value is a positive integer. Pin
 * every row of the table to the adapter registry resolves, so neither side can
 * drift alone.
 */
describe('submit-delay parity with PARITY.md §6', () => {
  const doc = readFileSync(join(process.cwd(), 'docs/agent-cores/PARITY.md'), 'utf8');
  const section = doc.split(/^## (?:\[@core:PAR-06\]|\b6\.)/m)[1]?.split(/^## |^END_DOC_BLOCK:/m)[0] ?? '';
  const table = new Map<string, number>();
  for (const line of section.split('\n')) {
    const row = /^\|\s*([a-z0-9]+)\s*\|\s*(\d+)\s*\|/.exec(line.trim());
    if (row) table.set(row[1]!, Number(row[2]));
  }

  it('records exactly the providers the registry resolves', () => {
    expect([...table.keys()].sort()).toEqual([...IMPLEMENTED_PROVIDERS].sort());
  });

  it.each(IMPLEMENTED_PROVIDERS)('pins %s to its measured window', (provider) => {
    const measured = resolveAdapter(provider).capabilities.submitDelayMs;
    expect(measured, `${provider}.submitDelayMs`).toBe(table.get(provider));
  });
});
