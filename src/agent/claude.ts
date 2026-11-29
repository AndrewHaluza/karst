import { createHostSessionRunner } from './sessionRunner.js';
import { accountForLaunch, accountLaunchFor, accountReaderEnv, accountSpawnEnv } from './accounts/registry.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, cpSync, readFileSync } from 'node:fs';
import { join, dirname, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import type {
  AgentAdapter,
  AgentCapabilities,
  InteractiveCommand,
  InteractiveCommandOpts,
  InstructionDelivery,
  MaterializeOpts,
  Materialized,
  RunHeadlessOpts,
  HeadlessResult,
} from './adapter.js';
import {
  renderWorkflowCommand,
  renderStartTaskCommand,
  renderResumeCommand,
  renderFixCommand,
  renderResolveConflictCommand,
  KARST_PLUGIN_NAME,
  orchestratorCommandBasename,
  START_TASK_BASENAME,
  START_TASK_DESCRIPTION,
  START_TASK_ARGUMENT_HINT,
  RESUME_BASENAME,
  RESUME_DESCRIPTION,
  RESUME_ARGUMENT_HINT,
  FIX_BASENAME,
  FIX_DESCRIPTION,
  FIX_ARGUMENT_HINT,
  RESOLVE_CONFLICT_BASENAME,
  RESOLVE_CONFLICT_DESCRIPTION,
  RESOLVE_CONFLICT_ARGUMENT_HINT,
  RESERVED_BASENAMES,
} from './workflowCommand.js';
import { withStamp, writeGeneratedArtifact } from './generatedArtifact.js';
import { writeSkillPackSkills } from './skillPackMaterialize.js';
import { renderTestSkill } from './testSkill.js';
import { writeHookSettings } from './settings.js';
import { claudeSandboxSettings } from './claudeSandbox.js';
import { headlessFailureError } from './cliFailure.js';
import { spawnHeadlessCli, headlessPreview, type HeadlessSpawnOptions } from './headlessSpawn.js';
import { sanitizeSessionName } from './sessionName.js';
import { writeBridgeScripts, hookCommandDir, hookNodeCommand } from './hookBridgeFiles.js';
import { writeFileHookSettings } from './fileHookSettings.js';
import { claudeConfigDir } from './quota/claude.js';
import {
  buildStatuslineEntry,
  readChainedStatuslineCommand,
  writeStatuslineWrapper,
  CLAUDE_STATUSLINE_WRAPPER_BASENAME,
} from './quota/claudeStatusline.js';
import { SUPPORTED, unsupported, type AdapterSurfaces } from './surfaces.js';
import { refuseUnsandboxedBypass } from './sandbox.js';
import { claudeAttendedDeny, claudeGateDeny, isGatePolicy, type HeadlessPolicy } from './gatePolicy.js';
import { claudeShellEnv } from './claudeShell.js';
import { claudeProcessKillDeny } from './processKillGuard.js';
import { attachUsage, extractTokenUsage } from './tokenUsage.js';
import { spillOversizedKickoff } from './kickoffSpill.js';
import { claudeConsoleLine } from './consoleFormat.js';
import { ensureClaudeWorkspaceTrusted } from './workspaceTrust.js';
import { resolveClaudeProjectsDir, transcriptPathFor } from './claudeTranscriptWatch.js';
import { stat } from 'node:fs/promises';

/** The Claude Code CLI binary; auth inherits the user's login (M0/T0.1). */
const CLAUDE_BIN = 'claude';
const CLAUDE_CONSOLE_CHUNK_BYTES = 64 * 1024;

/** Emit UTF-8 byte-bounded console messages without splitting a code point. */
function emitConsoleText(
  onOutput: NonNullable<RunHeadlessOpts['onOutput']>,
  stream: 'stdout' | 'stderr',
  text: string,
): void {
  const encoded = Buffer.from(text, 'utf8');
  let start = 0;
  while (start < encoded.byteLength) {
    let end = Math.min(start + CLAUDE_CONSOLE_CHUNK_BYTES, encoded.byteLength);
    // When the byte cut lands inside a multi-byte sequence, walk back to the
    // leading byte. `start` is always a boundary, and UTF-8 code points are at
    // most four bytes, so a 64 KiB chunk can never walk all the way to start.
    while (end < encoded.byteLength && (encoded[end]! & 0xc0) === 0x80) end -= 1;
    onOutput({ stream, text: encoded.subarray(start, end).toString('utf8') });
    start = end;
  }
}

/**
 * Reject a `soloAgent.name` that could escape the plugin's `agents/` dir when
 * joined into a path: separators, `..` segments, or an absolute path. Kept
 * local (not imported from `approaches/sanitize.ts` or `agents/pkg.ts`) so
 * this agent-adapter seam stays free of the approaches module — the name
 * arrives from `PoolAgent.name` (already guarded on write), but a defensive
 * check here means a plugin-dir escape can never happen even if that
 * invariant is ever violated upstream.
 */
function assertSafeAgentName(name: string): void {
  if (
    name.length === 0 ||
    name.includes('/') ||
    name.includes('\\') ||
    name === '..' ||
    name.split(/[/\\]/).includes('..') ||
    isAbsolute(name)
  ) {
    throw new Error(`materializeApproach: unsafe soloAgent.name "${name}"`);
  }
}

/** Result of a headless CLI invocation (stdout captured, exit code checked). */
export interface HeadlessSpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * The headless-spawn seam: runs the CLI and captures stdout. Injected so
 * `runHeadless` is unit-testable without spawning a real process; the default
 * shells out to `claude`.
 */
export type SpawnHeadless = (
  command: string,
  args: string[],
  cwd: string,
  opts?: HeadlessSpawnOptions,
) => Promise<HeadlessSpawnResult>;

/** The real `child_process.spawn` signature, injected so the default spawner
 * is unit-testable without spawning a real process. */
export type SpawnImpl = typeof spawn;

/**
 * Build the default headless spawner from an injectable `spawn` implementation.
 * The spawn closes the child's stdin (`stdio: ['ignore', 'pipe', 'pipe']`),
 * enforced inside `spawnHeadlessCli` — without it, Node defaults stdin to an
 * open, never-written, never-ended pipe, and `claude -p` (headless) on a non-TTY
 * stdin hangs waiting on it before erroring "no stdin data received". With stdin
 * ignored, `child.stdin` is `null`, so it is never referenced below.
 */
export function makeDefaultSpawn(spawnImpl: SpawnImpl): SpawnHeadless {
  return (command, args, cwd, opts) =>
    spawnHeadlessCli(command, args, cwd, opts, spawnImpl);
}

/** Default spawner: run `claude` in `cwd`, buffering stdout/stderr. */
const defaultSpawn: SpawnHeadless = createHostSessionRunner(makeDefaultSpawn(spawn)).runHeadless;

/**
 * Claude Code implementation of the agent boundary (MVP's one adapter, §2.6).
 * Keeps every Claude-specific flag here so nothing leaks past `AgentAdapter`.
 */
/** Flags of `RunHeadlessOpts.minimalContext`: no slash commands/skills, no tool definitions. */
export const CLAUDE_MINIMAL_CONTEXT_ARGS: readonly string[] = ['--disable-slash-commands', '--tools', ''];

/** Flags of `minimalContext: 'skills-and-subagents'`: no skills/slash commands, no Agent tool; every other tool stays. */
export const CLAUDE_MINIMAL_SKILLS_ARGS: readonly string[] = ['--disable-slash-commands', '--disallowedTools', 'Agent'];

/** True when the CLI output names one of the minimal-context flags as an unknown option. */
export function rejectsMinimalContextFlag(stdout: string, stderr: string): boolean {
  const text = `${stderr}\n${stdout}`;
  return (
    /unknown (option|argument)|unrecognized (option|argument)/i.test(text) &&
    /--disable-slash-commands|--tools|--disallowedTools/.test(text)
  );
}

/**
 * A UUID as claude accepts it for `--session-id`. A strict shape on purpose:
 * the CLI refuses anything else and exits, which would turn a karst mistake
 * into a launch failure — so an invalid id is DROPPED (a fresh default-id
 * session), never forwarded.
 */
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True when `value` is a UUID claude's `--session-id` accepts. */
export function isSessionIdUuid(value: string | undefined): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

export class ClaudeAdapter implements AgentAdapter {
  // Interactive usage for claude is measured by reading Claude Code's session
  // transcript (claudeTranscriptWatch.ts) — the hooks remain lifecycle-only
  // (settings.ts registers no UsageUpdate hook), the transcript is the channel.
  readonly capabilities: AgentCapabilities = {
    lifecycleEvents: true,
    resume: true,
    interactiveUsage: true,
    // Measured on the local Claude TUI: a typed burst is read as a paste, and
    // its paste heuristic needs a wider gap before the separate `\r` submits.
    submitDelayMs: 120,
  };
  readonly requiredBinary = CLAUDE_BIN;

  /** Declared seam positions (869ej1zpv R1) — pinned against argv by the conformance suite. */
  readonly surfaces: AdapterSurfaces = {
    exactModel: SUPPORTED,
    model: SUPPORTED,
    effortHeadless: SUPPORTED,
    effortInteractive: SUPPORTED,
    allowedTools: SUPPORTED,
    permissionMode: SUPPORTED,
    resume: SUPPORTED,
    sessionName: SUPPORTED,
    consoleStream: SUPPORTED,
    structuredOutput: SUPPORTED,
    structuredOutputForm: 'tool',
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
    processKillDeny: SUPPORTED,
    headlessPolicy: SUPPORTED,
    minimalHeadlessContext: SUPPORTED,
    interactiveGatePolicy: SUPPORTED,
    interactiveAttendedPolicy: SUPPORTED,
  };

  /**
   * Claude reads the instruction layer natively from the file via
   * `--append-system-prompt-file` — the body never rides argv. Headless/ACP are
   * declared and not yet wired (headless runs get their rules from the prompt
   * today; ACP has no claude client).
   */
  readonly instructions: InstructionDelivery = {
    interactive: 'native-file',
    headless: 'n/a',
    acp: 'n/a',
  };

  constructor(private readonly spawnHeadless: SpawnHeadless = defaultSpawn) {}

  /**
   * Interactive session command for a VS Code terminal (T3.3). No `-p` — this is
   * a live session, not a headless run. When a `settingsPath` is supplied it is
   * threaded as `--settings <path>` so the HTTP hook channel is registered and
   * liveness/needs-you actually fire for interactive sessions (closes T0.2).
   */
  buildInteractiveCommand(opts: InteractiveCommandOpts): InteractiveCommand {
    const args: string[] = [];
    if (opts.hookChannel) {
      // Write the shared hook bridge to the claude provider dir so lifecycle
      // events are routed through it (PROMPT-16). The bridge re-reads
      // `current-endpoint` when the launch-time URL dies, logs failures to
      // `hook-failures.jsonl`, and carries the generation onto every candidate.
      const claudeDir = join(opts.hookChannel.configDir, 'claude');
      writeBridgeScripts(claudeDir);
      // The quota PRODUCER (`arch:AC-29`): register the statusline wrapper so
      // Claude pushes its rate-limit windows to the cache `quota/claude.ts`
      // reads. The operator's own statusline is chained so the rendered line is
      // unchanged; with none, the wrapper prints nothing.
      const claudeConfig = claudeConfigDir({ ...process.env, ...accountLaunchFor('claude', CLAUDE_BIN, opts.account).env });
      writeStatuslineWrapper(claudeDir);
      const extraSettings = {
        // claude's DENY rules: a `Bash(...)` deny blocks the matching call in
        // EVERY permission mode, including `bypassPermissions`
        // (docs.claude.com/en/docs/claude-code/permissions). The process
        // kill deny rides the session's own settings file, so an ordinary
        // ticket session (which always has this channel) cannot `pkill` a
        // sibling agent. `--disallowedTools` carries the same rules on the
        // read-only and headless paths, which take no settings file.
        permissions: { deny: claudeProcessKillDeny() },
        statusLine: buildStatuslineEntry({
          node: hookNodeCommand(opts.hookChannel),
          wrapperPath: join(
            hookCommandDir(opts.hookChannel),
            'claude',
            CLAUDE_STATUSLINE_WRAPPER_BASENAME,
          ),
          cachePath: join(claudeConfig, 'cache', 'quota.json'),
          chainedCommand: readChainedStatuslineCommand(claudeConfig),
        }),
      };
      const hookSettingsPath = opts.hookChannel.runDir !== undefined
        ? writeFileHookSettings(opts.hookChannel, 'claude', extraSettings)
        : writeHookSettings(opts.hookChannel.endpointUrl, opts.hookChannel.configDir, 'claude', extraSettings, opts.hookChannel.projectKey);
      // A file channel runs inside a runner sandbox that cannot see the host
      // settings path: its settings ride argv inline (arch:AC-34).
      if (opts.sandbox) args.push('--settings', claudeSandboxSettings(opts.sandbox, readFileSync(hookSettingsPath, 'utf8')));
      else if (opts.hookChannel.runDir !== undefined) args.push('--settings', readFileSync(hookSettingsPath, 'utf8'));
      else args.push('--settings', hookSettingsPath);
    } else if (opts.sandbox) {
      args.push(
        '--settings',
        claudeSandboxSettings(opts.sandbox, JSON.stringify({ permissions: { deny: claudeProcessKillDeny() } })),
      );
    }
    if (opts.resume && opts.resume.length > 0) {
      // Continue a previously-captured session instead of a cold start (§5.3).
      args.push('--resume', opts.resume);
    } else if (isSessionIdUuid(opts.sessionId)) {
      // T1370: pin a NEW session to the id karst chose, so its transcript is
      // locatable while it runs (the graph planner/node usage sweep). Only
      // alongside no `--resume` and only for a valid UUID: the CLI refuses an
      // id already in use or malformed, and that refusal would be a launch
      // failure rather than a lost measurement.
      args.push('--session-id', opts.sessionId);
    }
    // The terminal's rendered display name, threaded as claude's `-n/--name` so
    // the session shows the ticket in the `/resume` picker instead of a summary
    // of its first message. Passed on a resume too: the ticket may have been
    // renamed since, and a stale label is the thing this is meant to fix.
    const sessionName = sanitizeSessionName(opts.sessionName);
    if (sessionName) args.push('--name', sessionName);
    if (opts.model && opts.model.length > 0) {
      // Per-ticket (or manifest-default) launch model. Absent → the CLI picks
      // its own default. An option, so it goes before the `--`/positional seed.
      args.push('--model', opts.model);
    }
    if (opts.effort && opts.effort.length > 0) {
      args.push('--effort', opts.effort);
    }
    if (opts.extraArgs && opts.extraArgs.length > 0) {
      // Agent-specific launch additions from materializeApproach (e.g. a plugin
      // dir). Appended before the `--`/positional so they parse as options.
      args.push(...opts.extraArgs);
    }
    if (opts.mcpConfigPath) {
      // Register the karst MCP server for THIS session from a scratch file karst
      // wrote (never a repo `.mcp.json`). The launch is therefore interactive-
      // only: headless runs stay isolated (`--strict-mcp-config` alone), since a
      // one-shot automation call has no use for the karst tools.
      args.push('--mcp-config', opts.mcpConfigPath);
    }
    if (opts.readOnly) {
      // Not `plan`: plan mode refuses the `draft propose` shell command, and
      // leaving it makes the session writable. `default` overrides a user's
      // saved acceptEdits/bypass mode; the edit tools are denied outright and
      // every other shell command asks — filing is one approval. The process
      // kill deny rides along (`processKillGuard`).
      args.push('--permission-mode', 'default');
      if (opts.writableDir) {
        // The artifacts dir is the one path the file tools may write. Deny beats
        // allow, so the repos, the outbox and the instruction file stay closed
        // (`//` anchors a rule at the filesystem root); any other path asks.
        // Edit rules only: the CLI applies an Edit(path) rule to every file-write
        // tool (Write, Edit, MultiEdit) and warns on a Write(path) rule.
        const rule = (tool: string, path: string): string => `${tool}(/${path})`;
        const closed = [
          ...(opts.addDirs ?? []).map((d) => `${d}/**`),
          `${opts.cwd}/outbox/**`,
          `${opts.cwd}/karst-instructions.md`,
        ].map((path) => rule('Edit', path));
        args.push(
          '--allowedTools',
          rule('Edit', `${opts.writableDir}/**`),
          '--disallowedTools',
          'NotebookEdit', ...closed, ...claudeProcessKillDeny(),
        );
      } else {
        args.push('--disallowedTools', 'Edit', 'Write', 'NotebookEdit', ...claudeProcessKillDeny());
      }
    } else if (!opts.hookChannel) {
      // A WRITABLE launch with no hook channel — a graph node/planner session
      // (`supervisedCliTransport`) or any bare `buildInteractiveCommand` — has
      // no `--settings` file to carry the deny, so it rides argv here. With a
      // hook channel the deny is in that settings file; without one this is the
      // only channel, and a writable session must still be unable to `pkill`.
      args.push('--disallowedTools', ...claudeProcessKillDeny());
    }
    // Karst-owned launch profile. DENY rules ride `--disallowedTools` (deny beats
    // the project `.claude/settings.json` allow rules T661 pre-trust activates,
    // and holds in every permission mode). No second `--settings` layer: the hook
    // channel already owns that flag, and a deny list needs no more.
    if (opts.policy === 'gate') args.push('--disallowedTools', ...claudeGateDeny());
    else if (opts.policy === 'attended') args.push('--disallowedTools', ...claudeAttendedDeny());
    // `--add-dir` is variadic in claude; one flag per dir keeps each value
    // unambiguous, and the `--` below stops it swallowing the prompt.
    for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
    if (opts.instructions) {
      // The instruction layer rides claude's own system-prompt channel from the
      // file karst wrote — never inline (the body is untrusted-length prose and
      // must not ride argv). An option, so it goes before the `--` positional.
      args.push('--append-system-prompt-file', opts.instructions.path);
      if (opts.resume) {
        // On RESUME, opt out of the system-prompt SNAPSHOT. Its default (`on`)
        // records the prompt on the conversation's first request and replays
        // that record verbatim on every later request and resume, so a resume
        // would silently ignore the instruction file karst regenerated for this
        // launch (ticket item 7). `off` renders the prompt fresh every request
        // (and overrides an already-recorded snapshot), so the CURRENT file is
        // what the agent receives. A fresh launch keeps the default `on` — it
        // records the current file as the stable, cache-friendly prompt.
        args.push('--system-prompt-snapshot', 'off');
      }
    }
    // An oversized kickoff cannot ride one argv entry (`E2BIG`): spill it to a
    // file and pass the short pointer instead. A kickoff under the threshold is
    // returned unchanged, so the common prompt and its cache stay identical.
    const kickoff = spillOversizedKickoff({
      cwd: opts.cwd,
      prompt: opts.initialPrompt,
      ...(opts.runtimeDir !== undefined ? { runtimeDir: opts.runtimeDir } : {}),
      ...(opts.hookChannel ? { hookChannel: opts.hookChannel } : {}),
      ...(opts.hookChannel?.launchId !== undefined
        ? { launchId: opts.hookChannel.launchId }
        : {}),
    });
    if (kickoff.prompt && kickoff.prompt.length > 0) {
      // `--` ends option parsing so the prompt is always a positional, even when
      // it starts with dashes (e.g. a doc's `---` YAML frontmatter) — otherwise
      // commander reads `---…` as an unknown option and `claude` exits 1.
      args.push('--', kickoff.prompt);
    }
    const acct = accountLaunchFor('claude', CLAUDE_BIN, opts.account);
    return {
      command: acct.binary,
      args: [...acct.args, ...args],
      env: { ...claudeShellEnv(), ...acct.env },
      ...(acct.account !== 'default' ? { account: acct.account } : {}),
      ...(kickoff.ownedPaths.length > 0 ? { ownedPaths: kickoff.ownedPaths } : {}),
      ...(opts.instructions ? { instructionsChannel: 'native-file' as const } : {}),
    };
  }

  /**
   * Claude shows a per-directory folder-trust dialog on first launch and
   * defaults to "No, exit"; a fresh graph workspace therefore killed the
   * session ~1.5s in (T661). Record the acceptance for the realpath of `cwd`
   * before the launch — see `workspaceTrust.ts` for the merge rules.
   */
  ensureWorkspaceTrusted(
    cwd: string,
    opts?: { debug?: (message: string) => void; account?: string },
  ): void | Promise<void> {
    return ensureClaudeWorkspaceTrusted(cwd, opts);
  }

  /**
   * `claude --resume <id>` exits nonzero when `<id>.jsonl` was never written
   * (a session that died before its first transcript write). Drop the id up
   * front so the launch is fresh instead of failing visibly first. Only a
   * definite ENOENT drops it; any other check failure keeps the resume (the
   * onResumeFailed fallback still covers it) and is logged.
   */
  async resolveResume(
    sessionId: string,
    opts: { cwd: string; debug?: (message: string) => void; account?: string },
  ): Promise<string | undefined> {
    const file = transcriptPathFor(resolveClaudeProjectsDir(accountReaderEnv(process.env, (() => { const a = accountForLaunch('claude', sessionId, opts.account); return a ? { claude: a } : {}; })())), opts.cwd, sessionId);
    try {
      await stat(file);
      return sessionId;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        opts.debug?.(`[agent:claude] resume-transcript-missing: ${file} → fresh launch`);
        return undefined;
      }
      opts.debug?.(`[agent:claude] transcript check failed for ${file}: ${String(error)} → keeping resume`);
      return sessionId;
    }
  }

  /**
   * Translate a neutral approach package into Claude Code **plugin** director(y/ies)
   * and return one `--plugin-dir <dir>` per plugin. This is the ONLY place the
   * plugin format exists (§ agent-agnostic seam). The `<id>` plugin dir, built
   * under `sessionDir/.karst-plugin/<id>/`, holds `.claude-plugin/plugin.json` +
   * the neutral `agents/ skills/ commands/` copied verbatim (structure preserved
   * — a skill IS its folder) plus the chosen single-subagent (when present).
   * When the manifest has a `workflow`, the generated orchestrator is written
   * instead into a SIBLING `karst` plugin (`sessionDir/.karst-plugin/karst/`,
   * `commands/<id>.md`) via `renderWorkflowCommand` so it registers as
   * `/karst:<id>` rather than colliding with the approach's own namespace
   * (§ Design 2 — two plugins). It is trusted, karst-authored content, so it
   * does NOT go through the untrusted-source `sanitizeFrontmatter` pass. A
   * package with no artifacts AND no workflow yields empty `extraArgs` (bare
   * launch) — UNLESS a `soloAgent` is present (§ single-subagent launch),
   * which is itself a reason to build the `<id>` plugin (it writes into `agents/`).
   */
  materializeApproach(opts: MaterializeOpts): Materialized {
    const artifacts = opts.pkg.artifacts ?? [];
    const hasWorkflow = (opts.pkg.workflow?.length ?? 0) > 0;
    const solo = opts.soloAgent;
    if (solo) assertSafeAgentName(solo.name);
    if (artifacts.length === 0 && !hasWorkflow && !solo && !opts.cliContextPrefix && !opts.skillPacks?.length) {
      return { extraArgs: [], ownedPaths: [] };
    }
    if (opts.pkg.id === KARST_PLUGIN_NAME) {
      throw new Error(
        `materializeApproach: approach id "${KARST_PLUGIN_NAME}" is reserved — it collides ` +
          `with the generated orchestrator plugin (§ Design 2 — two plugins)`,
      );
    }
    for (const reserved of RESERVED_BASENAMES) {
      if (
        orchestratorCommandBasename(opts.pkg.id) === reserved ||
        opts.pkg.id === reserved
      ) {
        throw new Error(
          `materializeApproach: approach id "${opts.pkg.id}" slugs to reserved ` +
            `"${reserved}" — it collides with a generated file`,
        );
      }
    }

    const pluginDirs: string[] = [];
    const owned: string[] = [];

    /** Ensure the shared karst plugin dir exists with plugin.json. */
    const ensureKarstPlugin = (): { dir: string; created: boolean } => {
      const dir = join(opts.sessionDir, '.karst-plugin', KARST_PLUGIN_NAME);
      const created = !existsSync(dir);
      {
        const karstMeta = join(dir, '.claude-plugin');
        const karstCommands = join(dir, 'commands');
        mkdirSync(karstMeta, { recursive: true });
        mkdirSync(karstCommands, { recursive: true });
        const pluginJson = join(karstMeta, 'plugin.json');
        if (!existsSync(pluginJson)) {
          writeFileSync(
            pluginJson,
            JSON.stringify({ name: KARST_PLUGIN_NAME, version: '0.0.0' }, null, 2),
          );
        }
      }
      if (created) owned.push(dir);
      if (!pluginDirs.includes(dir)) pluginDirs.push(dir);
      return { dir, created };
    };

    if (artifacts.length > 0 || hasWorkflow || solo) {
      // The <id> plugin dir holds ONLY the approach's own artifacts + solo agent.
      const idPluginDir = join(opts.sessionDir, '.karst-plugin', opts.pkg.id);
      // A repository may check in its own plugin tree at this exact path (karst's
      // own repo does). That directory belongs to the repository, not this
      // terminal: writing into it corrupts tracked files, and claiming it would
      // make session cleanup delete them. Launch against it, never own it.
      const ownsIdPlugin = !existsSync(idPluginDir);
      if (ownsIdPlugin) {
        const metaDir = join(idPluginDir, '.claude-plugin');
        mkdirSync(metaDir, { recursive: true });
        const manifest = {
          name: opts.pkg.id,
          version: '0.0.0',
          ...(opts.pkg.description !== undefined ? { description: opts.pkg.description } : {}),
        };
        writeFileSync(join(metaDir, 'plugin.json'), JSON.stringify(manifest, null, 2));

        // Copy artifacts into the plugin, structure preserved. A skill IS its folder
        // (SKILL.md + referenced siblings), so copy the whole `skills/<name>/` dir;
        // agents/commands are single files.
        for (const art of artifacts) {
          const src = join(opts.baseDir, opts.pkg.id, art.relPath);
          const dest = join(idPluginDir, art.relPath);
          if (art.kind === 'skill') {
            cpSync(dirname(src), dirname(dest), { recursive: true });
          } else {
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(src, dest);
          }
        }

        // Materialize the chosen single-subagent (§ single-subagent launch) into
        // the plugin's `agents/` dir. Its body was already sanitized when written
        // to disk (agent file / approach artifact) — no second sanitize pass here
        // keeps this seam free of the untrusted-source module.
        if (solo) {
          const agentsPluginDir = join(idPluginDir, 'agents');
          mkdirSync(agentsPluginDir, { recursive: true });
          writeFileSync(join(agentsPluginDir, `${solo.name}.md`), solo.body);
        }
      }

      pluginDirs.push(idPluginDir);
      if (ownsIdPlugin) owned.push(idPluginDir);
    }

    if (hasWorkflow) {
      // Design 2: the generated orchestrator lives in a SIBLING `karst` plugin so
      // it registers as `/karst:<id>` (not `/<id>:karst`). Native commands stay
      // in the <id> plugin as `/<id>:<name>`.
      const { dir: karstDir } = ensureKarstPlugin();
      // The dir is SHARED: it is named for the plugin, not the approach, so a
      // worktree first launched under one approach already holds it when the
      // ticket is re-launched under another. Skipping the whole dir on that
      // second launch wrote no command for the new approach while the seed
      // still invoked it — "Unknown command: /karst:<id>" (UNKNOWN-COMMAND-ISSUE).
      // Ownership is still claimed only when karst created the dir, and the
      // per-FILE guard (`writeGeneratedArtifact`) keeps a repository's own
      // checked-in command safe.
      {
        const body = renderWorkflowCommand({
          id: opts.pkg.id,
          label: opts.pkg.label,
          phases: opts.pkg.workflow!,
          ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
          ...(opts.cliContextPrefix ? { contextCommand: opts.cliContextPrefix } : {}),
          ...(opts.cliStagePrefix ? { stageCommand: opts.cliStagePrefix } : {}),
          ...(opts.cliPhasePrefix ? { phaseCommand: opts.cliPhasePrefix } : {}),
          ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
          ...(opts.mcp ? { mcp: true, deferredMcp: true } : {}),
        });
        writeGeneratedArtifact(
          join(karstDir, 'commands', `${orchestratorCommandBasename(opts.pkg.id)}.md`),
          withStamp(body),
        );
      }
    }

    // The test-family skill carries the resolved CLI prefix so the agent
    // never composes the --db/--manifest boilerplate itself. Written to the
    // shared karst plugin so it is available regardless of whether the
    // approach defines a workflow.
    if (opts.cliTestPrefix) {
      const { dir: karstDir } = ensureKarstPlugin();
      const testSkillDir = join(karstDir, 'skills', 'karst-test');
      writeGeneratedArtifact(
        join(testSkillDir, 'SKILL.md'),
        renderTestSkill(opts.cliTestPrefix),
      );
    }

    // Karst-owned skill packs (§ skill packs): the SKILL.md text of each ACTIVE
    // pack, beside `karst-test` in the same plugin the session loads. A skipped
    // pack never reaches here — the launch reports it as a host event.
    if (opts.skillPacks?.length) {
      const { dir: karstDir } = ensureKarstPlugin();
      owned.push(...writeSkillPackSkills(join(karstDir, 'skills'), opts.skillPacks));
    }

    let entryInvocations: Partial<Record<import('./workflowCommand.js').EntryBasename, string>> | undefined;
    if (opts.cliContextPrefix) {
      const { dir } = ensureKarstPlugin();
      mkdirSync(join(dir, 'commands'), { recursive: true });

      const commandEntries: {
        basename: string;
        body: string;
        description: string;
        argumentHint?: string;
      }[] = [
        {
          basename: START_TASK_BASENAME,
          body: renderStartTaskCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
            ...(opts.mcp ? { mcp: true, deferredMcp: true } : {}),
          }),
          description: START_TASK_DESCRIPTION,
          argumentHint: START_TASK_ARGUMENT_HINT,
        },
        {
          basename: RESUME_BASENAME,
          body: renderResumeCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
            ...(opts.mcp ? { mcp: true, deferredMcp: true } : {}),
          }),
          description: RESUME_DESCRIPTION,
          argumentHint: RESUME_ARGUMENT_HINT,
        },
      ];

      if (opts.cliFixBriefPrefix) {
        commandEntries.push({
          basename: FIX_BASENAME,
          body: renderFixCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            fixBriefCommand: opts.cliFixBriefPrefix,
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
            ...(opts.mcp ? { mcp: true, deferredMcp: true } : {}),
          }),
          description: FIX_DESCRIPTION,
          argumentHint: FIX_ARGUMENT_HINT,
        });
      }

      if (opts.cliConflictBriefPrefix && (!opts.ticketKey || opts.conflictRepo)) {
        commandEntries.push({
          basename: RESOLVE_CONFLICT_BASENAME,
          body: renderResolveConflictCommand({
            contextCommand: opts.cliContextPrefix,
            ...(opts.ticketKey ? { ticketKey: opts.ticketKey } : {}),
            ...(opts.conflictRepo ? { conflictRepo: opts.conflictRepo } : {}),
            conflictBriefCommand: opts.cliConflictBriefPrefix,
            ...(opts.cliGuidePrefix ? { guideCommand: opts.cliGuidePrefix } : {}),
            ...(opts.mcp ? { mcp: true, deferredMcp: true } : {}),
          }),
          description: RESOLVE_CONFLICT_DESCRIPTION,
          argumentHint: RESOLVE_CONFLICT_ARGUMENT_HINT,
        });
      }

      for (const entry of commandEntries) {
        const filePath = join(dir, 'commands', `${entry.basename}.md`);
        const frontmatterLines = [
          '---',
          `description: ${entry.description}`,
        ];
        if (entry.argumentHint) {
          frontmatterLines.push(`argument-hint: "${entry.argumentHint}"`);
        }
        frontmatterLines.push('---', '');
        const fullBody = frontmatterLines.join('\n') + entry.body;
        writeGeneratedArtifact(filePath, withStamp(fullBody));
      }

      entryInvocations = {
        'start-task': `/${KARST_PLUGIN_NAME}:${START_TASK_BASENAME}`,
        'resume': `/${KARST_PLUGIN_NAME}:${RESUME_BASENAME}`,
      };
      if (opts.cliFixBriefPrefix) {
        entryInvocations['fix'] = `/${KARST_PLUGIN_NAME}:${FIX_BASENAME}`;
      }
      if (opts.cliConflictBriefPrefix && (!opts.ticketKey || opts.conflictRepo)) {
        entryInvocations['resolve-conflict'] = `/${KARST_PLUGIN_NAME}:${RESOLVE_CONFLICT_BASENAME}`;
      }
    }

    return {
      extraArgs: pluginDirs.flatMap((d) => ['--plugin-dir', d]),
      ownedPaths: owned,
      ...(hasWorkflow
        ? {
            invocation: `/${KARST_PLUGIN_NAME}:${orchestratorCommandBasename(
              opts.pkg.id,
            )}`,
          }
        : {}),
      ...(entryInvocations ? { entryInvocations } : {}),
    };
  }

  /**
   * Headless, structured run (§5.5). Runs `claude -p <prompt> --output-format
   * json` in `cwd`, capturing stdout and parsing ClickUp-style JSON — the CLI's
   * envelope carries `session_id` and `result`. Rejects on a nonzero exit or
   * unparseable output so a failure is loud (the classify-gate then falls back
   * to manual signal entry). Verdict parsing is a stage-machine concern (M4);
   * here it is left null.
   */
  async runHeadless(opts: RunHeadlessOpts): Promise<HeadlessResult> {
    // Every headless call is ticket-driven automation, never an interactive
    // developer session: it must not depend on whatever MCP servers or
    // plugins happen to be enabled on the machine that launched it.
    // `--strict-mcp-config` ALONE is the documented way to run with zero MCP
    // servers (869ekt1 — a locally-installed plugin's malformed tool schema
    // made the API reject the whole tool list on every UAT Tester call).
    // It must NOT be paired with `--mcp-config '{}'`: the CLI validates that
    // value against a schema requiring an `mcpServers` key and exits with
    // "Invalid MCP configuration: mcpServers: Invalid input", which turned
    // every headless run into `execution-failed`.
    // Unconditional — never threaded through an opts field, because no
    // headless caller should ever want this omitted.
    const args = ['-p', '--output-format', 'json', '--strict-mcp-config'];
    // § skill packs: the run keeps its isolation (`--strict-mcp-config` above)
    // and registers ONLY the role's karst-owned pack servers, from a temp file
    // of this run. `-p` mode never prompts, so each pack server's tools must
    // also be explicitly allowed (`--allowedTools mcp__<id>`) or the agent
    // cannot call them. Absent → no flag, exactly the old argv.
    let packDir: string | undefined;
    const packIds = Object.keys(opts.mcpServers ?? {});
    if (packIds.length > 0 && opts.mcpServers) {
      packDir = mkdtempSync(join(tmpdir(), 'karst-mcp-'));
      const configFile = join(packDir, 'mcp.json');
      writeFileSync(configFile, JSON.stringify({ mcpServers: opts.mcpServers }));
      args.push('--mcp-config', configFile);
      args.push('--allowedTools', packIds.map((id) => `mcp__${id}`).join(','));
    }
    const removePackConfig = (): void => {
      if (packDir) rmSync(packDir, { recursive: true, force: true });
    };
    if (opts.resume) args.push('--resume', opts.resume);
    // A resolved launch model must pin the run: without `--model` the CLI falls
    // back to its own default (settings.json `"model"`, or the alias), which was
    // measured at opus pricing on a PR-description call (869ef1e6x). The ticket's
    // resolved model is a deliberate, visible choice; the CLI default is not.
    if (opts.model) args.push('--model', opts.model);
    if (opts.effort) args.push('--effort', opts.effort);
    // AC-31: a headless claude run has no enforced sandbox, so `bypassPermissions`
    // is refused (logged); every other mode passes through.
    const permissionMode = refuseUnsandboxedBypass('claude', opts.permissionMode, opts.debug);
    if (permissionMode) args.push('--permission-mode', permissionMode);
    if (opts.allowedTools && opts.allowedTools.length > 0) {
      args.push('--allowedTools', opts.allowedTools.join(','));
    }
    // The process kill deny is a DENY rule (`--disallowedTools`), so it holds
    // even when a caller asks for `bypassPermissions`. Every headless lane
    // (review, UAT Tester, fix, classify) carries it — never a caller opt.
    args.push('--disallowedTools', ...claudeProcessKillDeny());
    // Gate roles add the karst sandbox profile: the same deny rules ride a
    // `--settings` layer too, so the sandbox is karst-owned rather than
    // inherited from a project `.claude/settings.json` (T661 pre-trust makes
    // those project allow rules live for headless runs). Deny beats allow.
    if (isGatePolicy(opts.policy)) {
      const deny = claudeGateDeny(undefined, undefined, opts.policy as HeadlessPolicy, opts.gateScripts);
      args.push('--disallowedTools', ...deny);
      args.push('--settings', JSON.stringify({ permissions: { deny } }));
    }
    // Native structured output (Prompt 09): when a caller (the findings / UAT
    // tester lane) supplies a JSON Schema, hand it to `--json-schema` so the CLI
    // constrains its FINAL response to that shape — the salvage parser then
    // reads a clean whole-document array instead of coaxing one out of prose.
    // The JSON text is a single argv entry, never shell-interpolated.
    if (opts.outputSchema) {
      args.push('--json-schema', JSON.stringify(opts.outputSchema));
      opts.debug?.(
        `[agent:claude] structured output: enforcing the supplied JSON Schema on the final response`,
      );
    }
    // Minimal context (per call, never a default): drops the user's skill list,
    // agent list and every tool definition for a lane whose karst-owned prompt
    // calls no working tool. `--tools ""` still allows `--json-schema` output.
    const minimalFlags =
      opts.minimalContext === true
        ? CLAUDE_MINIMAL_CONTEXT_ARGS
        : opts.minimalContext === 'skills-and-subagents'
          ? CLAUDE_MINIMAL_SKILLS_ARGS
          : [];
    const minimal = minimalFlags.length > 0;
    const baseArgs = args.slice();
    // A NEW run names its own session, so its transcript path is known while the
    // call runs (@arch:AC-14 live reading). A `--resume` lane keeps its id: that
    // transcript holds earlier turns, so no live reading is offered for it.
    const buildArgs = (withMinimal: boolean, sessionId?: string): string[] => [
      ...baseArgs,
      ...(sessionId ? ['--session-id', sessionId] : []),
      ...(withMinimal ? minimalFlags : []),
      // `--` ends option parsing so the prompt is always a positional, even when
      // it starts with dashes (e.g. a reviewer prompt's `---` YAML frontmatter) —
      // otherwise the CLI reads `---…` as an unknown option and exits 1 (same fix
      // as buildInteractiveCommand above).
      '--',
      opts.prompt,
    ];
    const acct = accountLaunchFor('claude', CLAUDE_BIN, accountForLaunch('claude', opts.resume, opts.account));
    // Each attempt takes a FRESH id: the CLI refuses an id already in use, and
    // the retry below may follow an attempt that already created its session.
    let releaseLive: (() => void) | void;
    const startAttempt = (): string | undefined => {
      releaseLive?.();
      releaseLive = undefined;
      if (opts.resume) return undefined;
      const sessionId = randomUUID();
      try {
        const projects = resolveClaudeProjectsDir(
          accountReaderEnv(process.env, (() => { const a = accountForLaunch('claude', undefined, opts.account); return a ? { claude: a } : {}; })()),
        );
        releaseLive = opts.onLiveSession?.({ sessionId, transcriptPath: transcriptPathFor(projects, opts.cwd, sessionId) });
      } catch (error) {
        // A live-reading fault never fails the run.
        opts.debug?.(`[agent:claude] live usage: not registered (${String(error)})`);
      }
      return sessionId;
    };
    let args2 = buildArgs(minimal, startAttempt());

    // The prompt is ticket prose — never logged in full. The debug line names
    // the invocation and redacts the prompt to its length (§ debug logging).
    const logSpawn = (a: string[]): void =>
      opts.debug?.(
        `[agent:claude] spawn: ${a
          .map((x) => (x === opts.prompt ? `<prompt:${opts.prompt.length} chars>` : x))
          .join(' ')} (cwd ${opts.cwd})`,
      );
    logSpawn(args2);
    // Claude emits one newline-free JSON document rather than JSONL. Do NOT
    // pass the live chunks to a document buffer: HeadlessSpawnOptions.onOutput
    // sees bytes before the spawner's BoundedOutput cap. Format only the
    // already-bounded settle-time stdout so a runaway core cannot grow a
    // second, unbounded copy in the extension host.
    opts.debug?.(
      opts.onOutput
        ? `[agent:claude] console output: rendering the bounded JSON result as readable text`
        : `[agent:claude] console stream: none — no onOutput hook`,
    );
    // stdout is intentionally ignored here; only the spawner's bounded final
    // stdout is formatted below. stderr is unstructured diagnostics, so stream
    // it immediately: AgentConsole bounds/persists it as it arrives, including
    // before an abort, timeout or extension-host restart.
    const consoleOutput = opts.onOutput;
    let streamedStderr = false;
    const spawn = (a: string[]) =>
      this.spawnHeadless(acct.binary, [...acct.args, ...a], opts.cwd, {
        isolationEnv: { ...claudeShellEnv(), ...accountSpawnEnv(acct).isolationEnv },
        signal: opts.signal,
        timeoutMs: opts.timeoutMs,
        onDebug: opts.debug,
        onSpawned: opts.onSpawned,
        env: opts.env,
        onOutput: consoleOutput
          ? (chunk) => {
              if (chunk.stream !== 'stderr' || chunk.text.length === 0) return;
              streamedStderr = true;
              emitConsoleText(consoleOutput, 'stderr', chunk.text);
            }
          : undefined,
      });
    let r: Awaited<ReturnType<typeof spawn>>;
    try {
      r = await spawn(args2);
      // An older CLI can reject the minimal-context flags as unknown options.
      // Run the call once more without them: these lanes must not turn into
      // `execution-failed` because of an optimisation.
      if (minimal && r.exitCode !== 0 && rejectsMinimalContextFlag(r.stdout, r.stderr)) {
        opts.debug?.(
          `[agent:claude] minimal context: the CLI rejected ${minimalFlags.join(' ')} as an unknown option — retrying once without them`,
        );
        args2 = buildArgs(false, startAttempt());
        logSpawn(args2);
        r = await spawn(args2);
      }
    } catch (error) {
      // The pack config file was needed only for the CLI run's lifetime; drop it
      // on an abort/timeout rejection too, so no temp file outlives its call.
      removePackConfig();
      throw error;
    }
    removePackConfig();
    if (consoleOutput) {
      if (r.stdout.length > 0) {
        emitConsoleText(consoleOutput, 'stdout', claudeConsoleLine(r.stdout));
      }
      if (!streamedStderr && r.stderr.length > 0) {
        emitConsoleText(consoleOutput, 'stderr', r.stderr);
      }
    }
    if (r.exitCode !== 0) {
      opts.debug?.(
        `[agent:claude] exit ${r.exitCode} — stdout: ${headlessPreview(r.stdout)}; stderr: ${headlessPreview(r.stderr)}`,
      );
      // The whole `--output-format json` envelope used to land on the stage
      // verdict; a 429 read as an internal crash. `describeHeadlessFailure`
      // unwraps it (shared by every agent core) — see cliFailure.ts.
      // The counts ride out on the rejection: a 429 is reported AFTER the
      // provider has already billed the input (§ token consumption stats).
      throw attachUsage(
        headlessFailureError({
          tool: 'Claude',
          provider: 'claude',
          model: opts.model,
          exitCode: r.exitCode,
          stdout: r.stdout,
          stderr: r.stderr,
        }),
        extractTokenUsage(r.stdout),
      );
    }

    let parsed: { session_id?: string; result?: string; structured_output?: unknown };
    try {
      parsed = JSON.parse(r.stdout) as { session_id?: string; result?: string; structured_output?: unknown };
    } catch (e) {
      opts.debug?.(
        `[agent:claude] unparseable output — first 500 chars: ${headlessPreview(r.stdout)}`,
      );
      throw new Error(`claude output was not valid JSON: ${(e as Error).message}`);
    }

    // Read from the SAME stdout the answer came out of — the `usage` block is
    // part of the `--output-format json` envelope, so this costs no extra call.
    const usage = extractTokenUsage(r.stdout);

    return {
      sessionId: parsed.session_id ?? '',
      verdict: null,
      raw: structuredAnswer(parsed.structured_output) ?? parsed.result ?? '',
      ...(usage ? { usage } : {}),
    };
  }
}

/**
 * A `--json-schema` run answers through the StructuredOutput tool: the document
 * sits in the envelope's `structured_output`, and `result` may be prose such as
 * "Done." (the output rule says to write no findings as text). Return that
 * document as the run's raw answer so the findings parser sees it; anything that
 * is not a JSON object (absent, null, a scalar) leaves `result` in charge.
 */
function structuredAnswer(value: unknown): string | undefined {
  return typeof value === 'object' && value !== null ? JSON.stringify(value) : undefined;
}
