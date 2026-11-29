import { HOST_SESSION_RUNNER } from './sessionRunner.js';
import { accountForLaunch, accountLaunchFor, accountSpawnEnv } from './accounts/registry.js';
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
} from 'node:path';
import { tmpdir } from 'node:os';
import { gitCommonDirRoots, isGatePolicy, type HeadlessPolicy } from './gatePolicy.js';
import { toStrictSchema } from './strictSchema.js';
import type {
  AgentAdapter,
  AgentCapabilities,
  HeadlessResult,
  HookChannel,
  InstructionDelivery,
  InteractiveCommand,
  InteractiveCommandOpts,
  MaterializeOpts,
  Materialized,
  RunHeadlessOpts,
} from './adapter.js';
import type { AccountLaunch } from './accounts/resolve.js';
import {
  RESERVED_BASENAMES,
  START_TASK_DESCRIPTION,
  RESUME_DESCRIPTION,
  FIX_DESCRIPTION,
  RESOLVE_CONFLICT_DESCRIPTION,
  renderStartTaskCommand,
  renderResumeCommand,
  renderFixCommand,
  renderResolveConflictCommand,
  renderWorkflowCommand,
  slugCommandName,
} from './workflowCommand.js';
import { withStamp, writeGeneratedArtifact } from './generatedArtifact.js';
import { writeSkillPackSkills } from './skillPackMaterialize.js';
import { renderTestSkill } from './testSkill.js';
import { headlessFailureError } from './cliFailure.js';
import { renderConsoleStream } from './consoleFormat.js';
import { headlessPreview, type HeadlessSpawnOptions } from './headlessSpawn.js';
import { hookFailureLogPath } from './hookFailureLog.js';
import { resolveNodeExecutable } from './nodeExecutable.js';
import { hookCommandDir, hookNodeCommand, writeBridgeScripts } from './hookBridgeFiles.js';
import { codexMcpConfigArgs, readMcpServersConfig, tomlKey } from './mcpConfig.js';
import { SUPPORTED, unsupported, type AdapterSurfaces } from './surfaces.js';
import { attachUsage, extractTokenUsage } from './tokenUsage.js';
import { renderInstructionsPointer } from './instructions.js';
import { spillOversizedKickoff } from './kickoffSpill.js';
import { codexSandboxArgs } from './codexSandbox.js';
import { ensureCodexWorkspaceTrusted } from './workspaceTrust.js';

const CODEX_BIN = 'codex';
const MAX_DIAGNOSTIC_CHARS = 8_000;
const CODEX_HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PostToolUse',
  'PermissionRequest',
  'Stop',
  'SessionEnd',
] as const;

type CodexHookInput = Record<string, unknown>;
export type NormalizedHook = {
  hook_event_name: string;
  cwd: string;
  session_id: string;
  message?: string;
  /** Task 5: provider-supplied cumulative counts, when the payload carried them. */
  usage?: {
    event_id: string;
    input: number;
    output: number;
    cache_read?: number;
    cache_write?: number;
    total?: number;
  };
};
type PostHook = (payload: NormalizedHook) => Promise<void>;

/** The TS mirror of the bridge's `usagePayload` — same drop rules. */
function usageFromInput(raw: CodexHookInput): NormalizedHook['usage'] | null {
  const usage =
    raw['usage'] !== null && typeof raw['usage'] === 'object' && !Array.isArray(raw['usage'])
      ? (raw['usage'] as Record<string, unknown>)
      : null;
  if (usage === null) return null;
  const count = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  const eventId =
    typeof usage['event_id'] === 'string' && usage['event_id'].length > 0
      ? usage['event_id']
      : typeof raw['turn_id'] === 'string' && raw['turn_id'].length > 0
        ? raw['turn_id']
        : null;
  if (eventId === null) return null;
  const input = count(usage['input']);
  const output = count(usage['output']);
  if (input === null || output === null) return null;
  const cacheRead = count(usage['cache_read']);
  const cacheWrite = count(usage['cache_write']);
  const total = count(usage['total']);
  return {
    event_id: eventId,
    input,
    output,
    ...(cacheRead !== null ? { cache_read: cacheRead } : {}),
    ...(cacheWrite !== null ? { cache_write: cacheWrite } : {}),
    ...(total !== null ? { total } : {}),
  };
}

export function codexHookNormalizer(post: PostHook) {
  return async (input: CodexHookInput): Promise<void> => {
    const event = input.hook_event_name;
    const cwd = input.cwd;
    const sessionId = input.session_id;
    if (
      typeof event !== 'string' ||
      typeof cwd !== 'string' ||
      typeof sessionId !== 'string'
    ) {
      return;
    }
    const mapped =
      event === 'PermissionRequest'
        ? {
            hook_event_name: 'Notification',
            message: 'permission_prompt',
          }
        : event === 'Stop' &&
            typeof input.last_assistant_message === 'string' &&
            /\?\s*$/.test(input.last_assistant_message)
          ? {
              hook_event_name: 'Notification',
              message: 'idle_prompt',
            }
        : CODEX_HOOK_EVENTS.includes(
              event as (typeof CODEX_HOOK_EVENTS)[number],
            ) && event !== 'PermissionRequest'
          ? { hook_event_name: event }
          : null;
    if (mapped) {
      // PROMPT-15: forward tool_name on PostToolUse (same as the JS bridge).
      const toolName =
        event === 'PostToolUse' && typeof input.tool_name === 'string'
          ? { tool_name: input.tool_name }
          : {};
      await post({ ...mapped, ...toolName, cwd, session_id: sessionId });
    }
    const usage = usageFromInput(input);
    if (usage !== null) {
      await post({
        hook_event_name: 'UsageUpdate',
        cwd,
        session_id: sessionId,
        usage,
      });
    }
  };
}

function appendHookArgs(args: string[], channel: HookChannel): void {
  const { configDir, endpointUrl } = channel;
  const target = new URL(endpointUrl);
  const isFile = channel.runDir !== undefined && target.protocol === 'file:';
  if (
    !isFile &&
    (target.protocol !== 'http:' ||
      target.hostname !== '127.0.0.1' ||
      target.port === '' ||
      target.port === '0')
  ) {
    throw new Error(`karst: refusing non-loopback hook endpoint ${endpointUrl}`);
  }
  // Scripts are written under the HOST configDir; the command names the dir as
  // the agent sees it (identical unless a sandbox remaps it).
  writeBridgeScripts(dirname(hookFailureLogPath(configDir)));
  const commandDir = hookCommandDir(channel);
  const diagnosticsPath = hookFailureLogPath(commandDir);
  const bridgePath = join(dirname(diagnosticsPath), 'bridge.cjs');
  const command = [
    JSON.stringify(isFile ? hookNodeCommand(channel) : resolveNodeExecutable()),
    JSON.stringify(bridgePath),
    JSON.stringify(endpointUrl),
    JSON.stringify(diagnosticsPath),
    ...(channel.projectKey && !isFile ? [JSON.stringify('codex'), JSON.stringify(channel.projectKey)] : []),
  ].join(' ');
  // Remove every inherited hook before installing the complete event set
  // below. This makes the trust bypass authorize only Karst-authored commands,
  // never repository- or user-configured hooks.
  args.push('-c', 'hooks={}');
  for (const event of CODEX_HOOK_EVENTS) {
    const value =
      `[{ hooks = [{ type = "command", command = ${JSON.stringify(command)}, ` +
      'timeout = 3 }] }]';
    args.push('-c', `hooks.${event}=${value}`);
  }
}

export interface HeadlessSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SpawnHeadless = (
  command: string,
  args: string[],
  cwd: string,
  opts?: HeadlessSpawnOptions,
) => Promise<HeadlessSpawnResult>;

// Every headless launch goes through the session runner seam (host today).
const defaultSpawn: SpawnHeadless = (command, args, cwd, opts) =>
  HOST_SESSION_RUNNER.runHeadless(command, args, cwd, opts);

export const CODEX_MCP_LIST_TIMEOUT_MS = 10_000;

/**
 * `features.plugins=false` keeps plugin-provided servers out of the list. A
 * plugin server has no entry in the config `mcp_servers` table, so an
 * `enabled=false` override for it creates a server with no transport, and
 * codex-cli 0.166.0 refuses the whole config ("invalid transport").
 */
const CODEX_MCP_LIST_ARGS = ['--config', 'features.plugins=false', 'mcp', 'list', '--json'];

/**
 * One `mcp_servers={<name>={enabled=false},...}` override for all names. The
 * names are on the VALUE side, where codex reads TOML quoted keys. On the KEY
 * side codex splits at each `.` and ignores quotes, so
 * `mcp_servers."a.b".enabled=false` makes a server named `"a` and codex-cli
 * 0.166.0 refuses the config. Returns undefined for an empty list.
 */
export function codexMcpDisableOverride(names: readonly string[]): string | undefined {
  if (names.length === 0) return undefined;
  return `mcp_servers={${names.map((name) => `${tomlKey(name)}={enabled=false}`).join(',')}}`;
}

type ConfiguredMcpNames = { names: string[] } | { reason: string };

function diagnostic(text: string): string {
  return text.length <= MAX_DIAGNOSTIC_CHARS
    ? text
    : `${text.slice(0, MAX_DIAGNOSTIC_CHARS)}…`;
}

/**
 * The MCP servers the operator's codex config would start in a headless run,
 * read from `codex mcp list --json`.
 *
 * `-c` overrides are DEEP-MERGED into codex's config layers, so the
 * `mcp_servers={}` reset changes nothing on codex-cli 0.166.0; one
 * `enabled=false` per config-defined server does (codexMcpDisableOverride). The list runs
 * with the SAME account (binary, args, account env), caller env and cwd as the
 * run, so `CODEX_HOME` and the project layer match exactly what the run reads.
 *
 * Never throws: a spawn error, a timeout, a non-zero exit or an unexpected
 * shape returns the reason (one debug line). The caller warns and continues —
 * one broken personal config must not stop karst automation.
 */
async function codexConfiguredMcpNames(
  spawn: SpawnHeadless,
  acct: AccountLaunch,
  cwd: string,
  env: Readonly<Record<string, string>> | undefined,
  debug: ((message: string) => void) | undefined,
): Promise<ConfiguredMcpNames> {
  const reason = (why: string): ConfiguredMcpNames => {
    debug?.(`[agent:codex] MCP discovery: ${why}`);
    return { reason: why };
  };
  let result: HeadlessSpawnResult;
  try {
    result = await spawn(acct.binary, [...acct.args, ...CODEX_MCP_LIST_ARGS], cwd, {
      ...accountSpawnEnv(acct),
      timeoutMs: CODEX_MCP_LIST_TIMEOUT_MS,
      onDebug: debug,
      env,
    });
  } catch (error) {
    return reason(`codex mcp list failed to run: ${(error as Error).message}`);
  }
  if (result.exitCode !== 0) {
    return reason(
      `codex mcp list exited ${result.exitCode}: ${headlessPreview(result.stderr || result.stdout)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    return reason(`codex mcp list --json was not JSON: ${(error as Error).message}`);
  }
  if (!Array.isArray(parsed)) {
    return reason('codex mcp list --json did not return an array');
  }
  const names: string[] = [];
  for (const entry of parsed) {
    const name = (entry as { name?: unknown } | null)?.name;
    if (typeof name !== 'string') {
      return reason('codex mcp list --json had an entry without a string name');
    }
    names.push(name);
  }
  return { names };
}

export function parseCodexJsonl(
  stdout: string,
): { sessionId: string; raw: string } {
  let sessionId = '';
  let raw = '';
  for (const [index, line] of stdout.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(
        `codex JSONL line ${index + 1} was invalid: ${
          (error as Error).message
        }`,
      );
    }
    if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
      if (sessionId && sessionId !== event.thread_id) {
        throw new Error('codex JSONL contained multiple thread ids');
      }
      sessionId = event.thread_id;
    }
    if (event.type === 'turn.failed' || event.type === 'error') {
      throw new Error(
        `codex reported ${String(event.type)}: ${diagnostic(line)}`,
      );
    }
    if (event.type === 'item.completed') {
      const item = event.item;
      if (
        typeof item === 'object' &&
        item !== null &&
        !Array.isArray(item) &&
        (item as Record<string, unknown>).type === 'agent_message' &&
        typeof (item as Record<string, unknown>).text === 'string'
      ) {
        raw = (item as Record<string, unknown>).text as string;
      }
    }
  }
  if (!sessionId) throw new Error('codex JSONL did not contain thread.started');
  // A turn that completed without an `agent_message` is an EMPTY ANSWER, not a
  // failure — the same seam rule opencode carries (869ekt): claude and agy
  // already answer '' for a silent run, and the caller decides what silence
  // means. A stream with no `thread.started` is still a broken stream.
  return { sessionId, raw };
}

function appendPolicyArgs(
  args: string[],
  permissionMode?: string,
  policy?: HeadlessPolicy,
  cwd?: string,
): void {
  if (isGatePolicy(policy)) {
    // workspace-write confines writes to cwd + tmp (the operator's ~/.codex and
    // ~/.claude are read-only); approval never so a denied write fails instead
    // of waiting on a prompt nobody answers. Overrides ~/.codex/config.toml.
    args.push('--sandbox', 'workspace-write', '--config', 'approval_policy="never"');
    // The tester/fix roles need the network (the app under test, package
    // fetches) and git in a LINKED worktree, whose index and refs live in the
    // main checkout's `.git` — outside workspace-write's default writable set.
    args.push('--config', 'sandbox_workspace_write.network_access=true');
    const roots = cwd ? gitCommonDirRoots(cwd) : [];
    if (roots.length > 0) {
      args.push('--config', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
    }
    return;
  }
  if (permissionMode === 'bypassPermissions') {
    args.push(
      '--ask-for-approval',
      'never',
      '--sandbox',
      'workspace-write',
    );
  }
}

function assertSafeName(kind: string, name: string): void {
  if (
    name.length === 0 ||
    name === 'karst' ||
    name.includes('/') ||
    name.includes('\\') ||
    name === '..' ||
    isAbsolute(name)
  ) {
    throw new Error(
      `materializeApproach: unsafe or reserved ${kind} "${name}"`,
    );
  }
}

function skillDocument(
  name: string,
  description: string,
  body: string,
): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    '',
    body,
  ].join('\n');
}

function writeSkill(
  worktree: string,
  name: string,
  description: string,
  body: string,
): string | undefined {
  assertSafeName('skill name', name);
  const dir = join(worktree, '.agents', 'skills', name);
  // A repository may intentionally check in a skill with the same stable name
  // as an approach artifact. That directory belongs to the repository, not this
  // terminal: overwriting it and later treating it as adapter-owned would make
  // session cleanup delete tracked project files.
  if (existsSync(dir)) return undefined;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillDocument(name, description, body));
  return dir;
}

export class CodexAdapter implements AgentAdapter {
  readonly requiredBinary = CODEX_BIN;
  readonly capabilities: AgentCapabilities = {
    lifecycleEvents: true,
    resume: true,
    interactiveUsage: true,
    // Measured on the local codex TUI: a short gap is enough for the typed
    // line to be consumed before the separate `\r` submits it.
    submitDelayMs: 60,
  };

  /** Declared seam positions (869ej1zpv R1) — pinned against argv by the conformance suite. */
  readonly surfaces: AdapterSurfaces = {
    exactModel: SUPPORTED,
    model: SUPPORTED,
    effortHeadless: SUPPORTED,
    effortInteractive: SUPPORTED,
    allowedTools: unsupported(
      'codex has no per-run tool allowlist flag; its execution policy is the sandbox ' +
        'mode (`--dangerously-bypass-approvals-and-sandbox`), carried by permissionMode',
    ),
    permissionMode: SUPPORTED,
    resume: SUPPORTED,
    sessionName: unsupported(
      'codex names sessions only after the fact (`codex archive <name>`) — no launch-time flag',
    ),
    consoleStream: SUPPORTED,
    structuredOutput: SUPPORTED,
    structuredOutputForm: 'final-document',
    hookChannel: SUPPORTED,
    endpointRebind: SUPPORTED,
    mcpIsolationHeadless: SUPPORTED,
    mcpServersHeadless: SUPPORTED,
    toolActivity: SUPPORTED,
    skillDiscovery: SUPPORTED,
    entryOrchestrators: SUPPORTED,
    readOnlyInteractive: SUPPORTED,
    addDirsInteractive: SUPPORTED,
    mcpConfigInteractive: SUPPORTED,
    accounts: SUPPORTED,
    sandboxInteractive: SUPPORTED,
    minimalHeadlessContext: unsupported(
      'codex exec has no flag that drops skills or tool definitions; its tools come from the sandbox and config, so a minimal context cannot be requested per run',
    ),
    headlessPolicy: SUPPORTED,
    interactiveGatePolicy: SUPPORTED,
    interactiveAttendedPolicy: unsupported(
      'codex has no deny list and its only per-launch guard is the sandbox: `attended` keeps the ' +
        'core\'s normal approvals and a writable session, which no sandbox mode expresses while ' +
        'also denying ~/.codex writes (workspace-write would also change what the human may do)',
    ),
    processKillDeny: unsupported(
      'codex has no per-invocation command deny: its execpolicy rules live in ' +
        '`rules/` files next to a config layer that karst may not own (AC-17), ' +
        'and a headless `exec` has no approval channel to gate a shell command on',
    ),
  };

  /**
   * codex is a POINTER core. `developer_instructions` is inserted as a
   * `developer` role message (an append channel), but it is a config string, not
   * a file path, so the body cannot ride it without landing in argv. The only
   * file-based key (`model_instructions_file`) OVERRIDES the model's sanctioned
   * base instructions ("STRONGLY DISCOURAGED" per codex config docs), so it is
   * not used. Instead `-c developer_instructions=<pointer>` names
   * `$KARST_INSTRUCTIONS` and the body stays on disk.
   */
  readonly instructions: InstructionDelivery = {
    interactive: 'pointer',
    headless: 'n/a',
    acp: 'n/a',
    // A solo-agent launch materializes the persona as a developer-role message;
    // the pointer cannot ride beside it, so the composer inlines the rules.
    soloFallback: true,
  };

  constructor(private readonly spawnHeadless: SpawnHeadless = defaultSpawn) {}

  // `opts.sessionName` is deliberately dropped: codex names sessions only after
  // the fact (`codex archive <name>`), with no launch-time flag to set one.
  buildInteractiveCommand(
    opts: InteractiveCommandOpts,
  ): InteractiveCommand {
    const args: string[] = [];
    if (opts.resume) args.push('resume');
    if (opts.model) args.push('--model', opts.model);
    if (opts.effort) args.push('--config', `model_reasoning_effort=${opts.effort}`);
    if (opts.extraArgs?.length) args.push(...opts.extraArgs);
    if (opts.readOnly) {
      // Not `read-only`: that sandbox EPERMs `draft propose`'s outbox write.
      // Under `workspace-write` with NO extra roots only cwd (a karst scratch
      // dir, a tree apart from the registry) is writable; the sandbox reads
      // the whole disk, so the stack repos need no `--add-dir` — which would
      // make them WRITABLE here.
      args.push(
        '--sandbox',
        'workspace-write',
        '--config',
        'sandbox_workspace_write.writable_roots=[]',
      );
    } else {
      // Unattended graph node/planner: the headless gate sandbox, verbatim.
      // Gate and sandbox are exclusive: each sets --sandbox, approval, network
      // and writable_roots, and codex would take whichever came last. An
      // unattended gate run must never wait on an `on-request` prompt, so the
      // gate policy wins and the interactive sandbox is not added.
      if (opts.policy === 'gate') appendPolicyArgs(args, undefined, 'gate', opts.cwd);
      for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
      if (opts.sandbox && opts.policy !== 'gate') args.push(...codexSandboxArgs(opts.cwd, opts.sandbox));
    }
    // The karst server rides as per-launch `--config mcp_servers.karst.*` keys
    // (the interactive counterpart of headless `mcp_servers={}` isolation).
    if (opts.mcpConfigPath) args.push(...codexMcpConfigArgs(readMcpServersConfig(opts.mcpConfigPath)));
    if (opts.hookChannel) args.push('--dangerously-bypass-hook-trust');
    if (opts.hookChannel) {
      appendHookArgs(args, opts.hookChannel);
    }
    if (opts.instructions && opts.soloAgent !== true) {
      // The instruction layer is a POINTER through codex's developer-role
      // channel. `JSON.stringify` produces a TOML basic string (the pointer has
      // no newlines), so `-c` parses it as a literal, never as more TOML. It is
      // an option, so it must precede the positional resume id / prompt below.
      // A solo launch leaves the rules in the kickoff alongside the persona.
      args.push('-c', `developer_instructions=${JSON.stringify(renderInstructionsPointer())}`);
    }
    // An oversized kickoff cannot ride one argv entry (`E2BIG`): spill it to a
    // file and pass the short pointer instead. Small kickoffs are returned
    // unchanged, keeping the positional identical to today.
    const kickoff = spillOversizedKickoff({
      cwd: opts.cwd,
      prompt: opts.initialPrompt,
      ...(opts.runtimeDir !== undefined ? { runtimeDir: opts.runtimeDir } : {}),
      ...(opts.hookChannel ? { hookChannel: opts.hookChannel } : {}),
      ...(opts.hookChannel?.launchId !== undefined
        ? { launchId: opts.hookChannel.launchId }
        : {}),
    });
    if (opts.resume) {
      args.push(opts.resume);
      if (kickoff.prompt) args.push(kickoff.prompt);
    } else if (kickoff.prompt) {
      args.push('--', kickoff.prompt);
    }
    const acct = accountLaunchFor('codex', CODEX_BIN, opts.account);
    return {
      command: acct.binary,
      args: [...acct.args, ...args],
      env: { ...acct.env },
      ...(acct.account !== 'default' ? { account: acct.account } : {}),
      ...(kickoff.ownedPaths.length > 0 ? { ownedPaths: kickoff.ownedPaths } : {}),
      ...(opts.instructions
        ? { instructionsChannel: opts.soloAgent === true ? ('fallback' as const) : ('pointer' as const) }
        : {}),
    };
  }

  /**
   * codex prompts on an untrusted directory and records the answer as
   * `[projects."<cwd>"] trust_level` in `~/.codex/config.toml`; pre-trusting the
   * realpath of `cwd` avoids the same launch-exit class as claude (T661).
   */
  ensureWorkspaceTrusted(
    cwd: string,
    opts?: { debug?: (message: string) => void; account?: string },
  ): void | Promise<void> {
    return ensureCodexWorkspaceTrusted(cwd, opts);
  }

  materializeApproach(opts: MaterializeOpts): Materialized {
    assertSafeName('approach id', opts.pkg.id);
    const owned = new Set<string>();
    // The approach id is legal as a manifest/package id, but a `:` (or other
    // non-word punctuation) would break the generated skill name and its
    // `$`-invocation on codex — slug it into kebab (UNKNOWN-COMMAND-ISSUE).
    const idSlug = slugCommandName(opts.pkg.id);
    const prefix = `karst-${idSlug}`;

    for (const base of RESERVED_BASENAMES) {
      if (idSlug === base || prefix === `karst-${base}`) {
        throw new Error(
          `materializeApproach: approach id "${opts.pkg.id}" slugs to reserved ` +
            `"${base}" — it collides with the generated ${base} orchestrator`,
        );
      }
    }

    for (const artifact of opts.pkg.artifacts ?? []) {
      const source = join(opts.baseDir, opts.pkg.id, artifact.relPath);
      const base =
        artifact.kind === 'skill'
          ? basename(dirname(artifact.relPath))
          : basename(artifact.relPath, extname(artifact.relPath));
      assertSafeName('artifact name', base);
      const skillName = `${prefix}-${base}`;
      const destination = join(
        opts.sessionDir,
        '.agents',
        'skills',
        skillName,
      );
      if (existsSync(destination)) continue;

      if (artifact.kind === 'skill') {
        cpSync(dirname(source), destination, { recursive: true });
        const skillPath = join(destination, 'SKILL.md');
        const original = readFileSync(skillPath, 'utf8');
        writeFileSync(
          skillPath,
          skillDocument(
            skillName,
            `Use the ${base} workflow from ${opts.pkg.label}.`,
            original.replace(/^---[\s\S]*?---\s*/u, ''),
          ),
        );
      } else {
        const body = readFileSync(source, 'utf8');
        writeSkill(
          opts.sessionDir,
          skillName,
          artifact.kind === 'agent'
            ? `Delegate work using the ${base} role from ${opts.pkg.label}.`
            : `Run the ${base} command from ${opts.pkg.label}.`,
          artifact.kind === 'agent'
            ? `Delegate the requested work to a subagent following these instructions:\n\n${body}`
            : body,
        );
      }
      owned.add(destination);
    }

    if (opts.soloAgent) {
      assertSafeName('solo agent name', opts.soloAgent.name);
      const name = `karst-agent-${opts.soloAgent.name}`;
      const destination = writeSkill(
        opts.sessionDir,
        name,
        `Delegate the ticket to the ${opts.soloAgent.name} role.`,
        `Delegate this ticket to a subagent following these instructions:\n\n${opts.soloAgent.body}`,
      );
      if (destination) owned.add(destination);
    }

    const hasWorkflow = (opts.pkg.workflow?.length ?? 0) > 0;
    if (hasWorkflow) {
      const body = renderWorkflowCommand({
        id: opts.pkg.id,
        label: opts.pkg.label,
        phases: opts.pkg.workflow!,
        ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
        ...(opts.cliContextPrefix
          ? { contextCommand: opts.cliContextPrefix }
          : {}),
        ...(opts.cliStagePrefix
          ? { stageCommand: opts.cliStagePrefix }
          : {}),
        ...(opts.cliPhasePrefix
          ? { phaseCommand: opts.cliPhasePrefix }
          : {}),
        ...(opts.cliGuidePrefix
          ? { guideCommand: opts.cliGuidePrefix }
          : {}),
      });
      // NOT `writeSkill`: its "path exists → leave it" rule is right for a
      // copied artifact (the repository may have checked one in) but wrong for
      // the skill karst GENERATES — its inputs (stage marker, phases, label)
      // change between launches, so a stale body outliving them names a stage
      // the CLI now refuses. The per-file stamp separates "karst wrote this
      // earlier" (replace) from "the repository owns this" (leave alone).
      assertSafeName('skill name', prefix);
      const destination = join(opts.sessionDir, '.agents', 'skills', prefix);
      // Ownership stays "created by THIS call" (the conformance rule): a dir a
      // previous launch left behind is re-rendered, not re-claimed.
      const isNew = !existsSync(destination);
      const wrote = writeGeneratedArtifact(
        join(destination, 'SKILL.md'),
        skillDocument(
          prefix,
          `Run the ${opts.pkg.label} workflow for a Karst ticket.`,
          withStamp(body),
        ),
      );
      if (wrote && isNew) owned.add(destination);
    }

    // The test-family skill carries the resolved CLI prefix so the agent
    // never composes the --db/--manifest boilerplate itself.
    if (opts.cliTestPrefix) {
      const testSkillDir = join(opts.sessionDir, '.agents', 'skills', 'karst-test');
      const isNew = !existsSync(testSkillDir);
      const wrote = writeGeneratedArtifact(
        join(testSkillDir, 'SKILL.md'),
        renderTestSkill(opts.cliTestPrefix),
      );
      if (wrote && isNew) owned.add(testSkillDir);
    }

    // Karst-owned skill packs (§ skill packs): SKILL.md text beside `karst-test`
    // in the same `.agents/skills` folder the core discovers.
    if (opts.skillPacks?.length) {
      for (const dir of writeSkillPackSkills(join(opts.sessionDir, '.agents', 'skills'), opts.skillPacks)) {
        owned.add(dir);
      }
    }

    let entryInvocations: Partial<Record<import('./workflowCommand.js').EntryBasename, string>> | undefined;
    if (opts.cliContextPrefix) {
      const commandEntries: {
        basename: string;
        body: string;
        description: string;
      }[] = [
        {
          basename: 'karst-start-task',
          body: renderStartTaskCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
          }),
          description: START_TASK_DESCRIPTION,
        },
        {
          basename: 'karst-resume',
          body: renderResumeCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
          }),
          description: RESUME_DESCRIPTION,
        },
      ];

      if (opts.cliFixBriefPrefix) {
        commandEntries.push({
          basename: 'karst-fix',
          body: renderFixCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            fixBriefCommand: opts.cliFixBriefPrefix,
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
          }),
          description: FIX_DESCRIPTION,
        });
      }

      if (opts.cliConflictBriefPrefix && (!opts.ticketKey || opts.conflictRepo)) {
        commandEntries.push({
          basename: 'karst-resolve-conflict',
          body: renderResolveConflictCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            ...(opts.conflictRepo ? { conflictRepo: opts.conflictRepo } : {}),
            conflictBriefCommand: opts.cliConflictBriefPrefix,
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
          }),
          description: RESOLVE_CONFLICT_DESCRIPTION,
        });
      }

      for (const entry of commandEntries) {
        assertSafeName('skill name', entry.basename);
        const skillDir = join(opts.sessionDir, '.agents', 'skills', entry.basename);
        const isNew = !existsSync(skillDir);
        const wrote = writeGeneratedArtifact(
          join(skillDir, 'SKILL.md'),
          skillDocument(
            entry.basename,
            entry.description,
            withStamp(entry.body),
          ),
        );
        if (wrote && isNew) owned.add(skillDir);
      }

      entryInvocations = {
        'start-task': '$karst-start-task',
        'resume': '$karst-resume',
      };
      if (opts.cliFixBriefPrefix) {
        entryInvocations['fix'] = '$karst-fix';
      }
      if (opts.cliConflictBriefPrefix && (!opts.ticketKey || opts.conflictRepo)) {
        entryInvocations['resolve-conflict'] = '$karst-resolve-conflict';
      }
    }

    return {
      extraArgs: [],
      ownedPaths: [...owned],
      ...(hasWorkflow ? { invocation: `$${prefix}` } : {}),
      ...(entryInvocations ? { entryInvocations } : {}),
    };
  }

  async runHeadless(opts: RunHeadlessOpts): Promise<HeadlessResult> {
    // Resolved BEFORE the MCP discovery spawn so both invocations see the same
    // account (a different CODEX_HOME would list a different config).
    const acct = accountLaunchFor('codex', CODEX_BIN, accountForLaunch('codex', opts.resume, opts.account));
    const args = opts.resume
      ? ['exec', 'resume', '--json']
      : ['exec', '--json'];
    // Karst creates and owns the selected worktree. Headless Codex still
    // requires this opt-out before it will consume the supplied prompt.
    args.push('--skip-git-repo-check');
    // Every headless call is ticket-driven automation, never an interactive
    // developer session: it must not depend on whatever MCP servers happen to
    // be configured in ~/.codex/config.toml on the machine that launched it
    // (869ekt1 — the claude-adapter twin of this fix; the concrete incident was
    // a claude-side plugin, but the property this closes is per-core).
    // `-c`/`--config` is documented repeatable (already used below for
    // `--model` and, on an effort, `model_reasoning_effort`). This empty inline
    // table is kept for older CLIs, but it is MERGED into the config layers, not
    // a replacement: on codex-cli 0.166.0 it changes nothing. Isolation is one
    // `enabled=false` per server the operator's config defines, read from
    // `codex mcp list --json` under the same account (see
    // codexMcpDisableOverride). Plugin-provided servers are not disabled: an
    // override for them is refused, and to turn off plugins also removes
    // plugin skills.
    args.push('--config', 'mcp_servers={}');
    // A Stop that already landed has nothing to isolate: skip the extra spawn
    // (and its warning) and let the run's own abort path answer.
    if (!opts.signal?.aborted) {
      const configured = await codexConfiguredMcpNames(
        this.spawnHeadless,
        acct,
        opts.cwd,
        opts.env,
        opts.debug,
      );
      if ('names' in configured) {
        // Every config-defined server is disabled. A server the RUN itself
        // registers (D842's pack servers) must be excluded here before it is
        // pushed, because disabling it would silently drop it from the run.
        const packNames = new Set(Object.keys(opts.mcpServers ?? {}));
        const disable = codexMcpDisableOverride(
          configured.names.filter((name) => !packNames.has(name)),
        );
        if (disable) args.push('--config', disable);
      } else {
        console.warn(`[agent:codex] headless MCP isolation incomplete: ${configured.reason}`);
      }
    }
    // § skill packs: the isolation above disabled the operator's servers, and a
    // `--config` override is MERGED (never a reset) on codex-cli 0.166.0, so the
    // role's pack servers ride AFTER it and stay enabled. Absent → no pair.
    if (opts.mcpServers && Object.keys(opts.mcpServers).length > 0) {
      args.push(...codexMcpConfigArgs(opts.mcpServers));
    }
    if (opts.model) args.push('--model', opts.model);
    if (opts.effort) args.push('--config', `model_reasoning_effort=${opts.effort}`);
    appendPolicyArgs(args, opts.permissionMode, opts.policy, opts.cwd);
    // Native structured output (Prompt 09): codex reads its JSON Schema from a
    // FILE (`--output-schema <FILE>`), so when a caller supplies one, materialize
    // it to a temp dir this adapter created and clean it up the moment the run
    // settles. The schema constrains the CLI's FINAL response to that shape, so
    // the salvage parser reads a clean whole-document array from the last
    // assistant message instead of coaxing one out of prose.
    let schemaFile: string | undefined;
    if (opts.outputSchema) {
      const dir = mkdtempSync(join(tmpdir(), 'karst-schema-'));
      schemaFile = join(dir, 'output-schema.json');
      writeFileSync(schemaFile, JSON.stringify(toStrictSchema(opts.outputSchema)));
      args.push('--output-schema', schemaFile);
      opts.debug?.(
        `[agent:codex] structured output: enforcing --output-schema ${schemaFile} on the final response`,
      );
    }
    if (opts.resume) {
      args.push(opts.resume, opts.prompt);
    } else {
      args.push('--', opts.prompt);
    }

    // The prompt is ticket prose — never logged in full. The debug line names
    // the invocation and redacts the prompt to its length (§ debug logging).
    opts.debug?.(
      `[agent:codex] spawn: ${args
        .map((a) => (a === opts.prompt ? `<prompt:${opts.prompt.length} chars>` : a))
        .join(' ')} (cwd ${opts.cwd})`,
    );
    // The console tail streams RAW JSONL (`exec --json`): render each event as
    // a readable line before it reaches the console. The stream is only for the
    // console — the settle-time `stdout` still carries the raw bytes the parser
    // reads, so rendering here never touches what `parseCodexJsonl` sees.
    const consoleStream = opts.onOutput ? renderConsoleStream('codex', opts.onOutput) : undefined;
    opts.debug?.(
      consoleStream
        ? `[agent:codex] console stream: rendering JSONL events as readable lines`
        : `[agent:codex] console stream: none — no onOutput hook`,
    );
    let result: HeadlessSpawnResult;
    try {
      result = await this.spawnHeadless(acct.binary, [...acct.args, ...args], opts.cwd, {
        ...accountSpawnEnv(acct),
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        onDebug: opts.debug,
        onSpawned: opts.onSpawned,
        env: opts.env,
        onOutput: consoleStream ? consoleStream.append : opts.onOutput,
      });
    } finally {
      consoleStream?.flush();
      // The schema file was only needed for the duration of the CLI run; remove
      // it on every exit path (clean, abort, timeout) so no temp file outlives
      // its call.
      if (schemaFile) rmSync(dirname(schemaFile), { recursive: true, force: true });
    }
    if (result.exitCode !== 0) {
      opts.debug?.(
        `[agent:codex] exit ${result.exitCode} — stdout: ${headlessPreview(result.stdout)}; stderr: ${headlessPreview(result.stderr)}`,
      );
      // The counts ride out on the rejection — a run that died mid-stream still
      // burned everything up to the cut (§ token consumption stats).
      throw attachUsage(
        headlessFailureError({
          tool: 'Codex',
          provider: 'codex',
          model: opts.model,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        }),
        extractTokenUsage(result.stdout),
      );
    }
    let parsed: { sessionId: string; raw: string };
    try {
      parsed = parseCodexJsonl(result.stdout);
    } catch (error) {
      opts.debug?.(
        `[agent:codex] unparseable output — first 500 chars: ${headlessPreview(result.stdout)}`,
      );
      throw error;
    }
    if (parsed.raw === '') {
      opts.debug?.(
        `[agent:codex] clean exit with no agent message — empty answer (${result.stdout.length} byte(s) of events)`,
      );
    }
    const usage = extractTokenUsage(result.stdout);
    return { ...parsed, verdict: null, ...(usage ? { usage } : {}) };
  }
}
