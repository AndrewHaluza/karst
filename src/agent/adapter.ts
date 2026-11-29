/**
 * The agent-execution boundary (§2.6, §5.5) — the load-bearing seam.
 *
 * Every agent call — headless stage runs (M4), interactive session launch (M3)
 * — goes through this contract. Agent-specific details (Claude Code flags, auth,
 * output shape) must NOT leak past it, so a second agent is a config swap, not a
 * rewrite. MVP ships one implementation (ClaudeAdapter).
 */

import type { HeadlessPolicy, InteractivePolicy } from './gatePolicy.js';
import type { McpServerEntry } from './mcpConfig.js';
import type { AiCallSite } from './aiCallSites.js';
import type { HeadlessOutputChunk } from './headlessSpawn.js';
import type { TokenUsage } from './tokenUsage.js';
import type { AdapterSurfaces } from './surfaces.js';
import type { EntryBasename } from './workflowCommand.js';
import type { SessionInstructions } from './instructions.js';
import type { SandboxPolicy } from './sandbox.js';
import type { LiveHeadlessSession } from './liveHeadlessUsage.js';

/**
 * A JSON Schema document describing the shape a core's FINAL response is asked
 * to conform to (draft-07 subset). Passed to `RunHeadlessOpts.outputSchema` and
 * translated by each supporting adapter into its own structured-output flag
 * (claude `--json-schema`, codex `--output-schema`). A scalar type union is all
 * a builder here emits; adapters serialize it with `JSON.stringify`. `supported`
 * is declared per adapter on `AdapterSurfaces.structuredOutput` — a caller
 * requests it only when that surface says the core can enforce it.
 */
export type JsonSchemaDocument = Record<string, unknown>;

/**
 * What a call site declares so its spend can be attributed (§ token consumption
 * stats). This is the ENTIRE cost of covering a new AI integration: the
 * recording happens in `instrumentedAdapter.ts`, never at the call site. Absent
 * → the call is filed under `unknown` rather than dropped.
 */
export interface UsageTracking {
  callSite: AiCallSite;
  /** The ticket the spend belongs to; absent for a not-yet-saved draft. */
  ticketId?: number | null;
  /**
   * The inside process run making the call (v27, § task 3): gates, commit,
   * delivery-receipt, recovery. Absent → the call is filed unattributed to a
   * process — an interactive session, a draft, or a caller that has not
   * threaded its run through yet.
   */
  processRunId?: number | null;
  /**
   * The graph planner run the call was made inside (Slice-3 T10). Node
   * identity travels in these FK columns, never in the call site — the set
   * is closed and must stay bounded.
   */
  approachPlannerRunId?: number | null;
  /** The graph node run the call was made inside (Slice-3 T10). */
  approachNodeRunId?: number | null;
}

export type { LiveHeadlessSession } from './liveHeadlessUsage.js';

export interface RunHeadlessOpts {
  prompt: string;
  cwd: string;
  /** Account name to run under (a resume passes the RECORDED one); absent → the active account (@arch:AC-55). */
  account?: string;
  /**
   * `false` skips the pre-launch folder-trust record for `cwd`. Set by callers
   * that run in a throwaway directory (`withEmptyCwd`): trusting it would leave
   * a permanent dead entry in the CLI's config. Absent → trust as usual.
   */
  trustCwd?: boolean;
  allowedTools?: string[];
  permissionMode?: string;
  /**
   * Karst-owned sandbox profile for a headless GATE role (tester, review, fix):
   * read anywhere, write only in `cwd` + OS tmp, no process-wide kills, no
   * rebuild/clean scripts, no writes to the operator's agent home config. Each
   * adapter translates it into its own channel so it overrides on-disk config
   * (`gatePolicy.ts`); a core that cannot declares
   * `AdapterSurfaces.headlessPolicy` unsupported with a reason. Absent → no
   * extra profile (classify / PR-description calls).
   */
  policy?: HeadlessPolicy;
  /**
   * A minimal context for a run whose prompt karst owns and that calls no
   * working tool: the core drops the user's skills, agent list and tool
   * definitions (claude: `--disable-slash-commands --tools ""`). Per call,
   * never a default. `'skills-and-subagents'` is the narrower form for a lane
   * whose profile declared `context: minimal` and may use any tool: it drops
   * only skills/slash commands and the Agent tool (claude:
   * `--disable-slash-commands --disallowedTools Agent`), never other tools. A core without an equivalent declares
   * `AdapterSurfaces.minimalHeadlessContext` unsupported and ignores it.
   */
  minimalContext?: boolean | 'skills-and-subagents';
  /** The target's declared gate scripts; the `reviewer` profile denies `npm run <script>*` for each. */
  gateScripts?: string[];
  resume?: string; // session_id to continue
  model?: string;
  /**
   * A resolved effort value for this run (design § Execution policy
   * resolution). Validated against the live model catalog by `effort.ts`
   * BEFORE it reaches an adapter, so the adapter never sees an unsupported
   * value — its job is provider-specific flag translation only. Absent → the
   * CLI's own default applies. Always passed as its own argv entry, never
   * shell-interpolated.
   */
  effort?: string;
  tracking?: UsageTracking;
  /**
   * Aborts this call: the headless spawn kills the child's whole process group
   * and the adapter rejects with `name === 'AbortError'` (see
   * `agent/headlessSpawn.ts`). Optional so a caller without a signal (a draft
   * classify, a ship description) still gets the timeout bound. Callers that
   * check `opts.signal?.aborted` after the call (tester, findings lane) keep
   * working unchanged.
   */
  signal?: AbortSignal;
  /**
   * The hard deadline for THIS call, in milliseconds — forwarded into the
   * headless spawn (`HeadlessSpawnOptions.timeoutMs`). Absent → the spawner's
   * 15-minute quick-call default (classify, PR description). The gate lanes
   * whose agent is asked to DO WORK in the worktree (the UAT tester runs the
   * repo's tests) pass their own generous bound — see
   * `GATE_LANE_HEADLESS_TIMEOUT_MS` — so a slow-but-progressing run is never
   * cut off at a bound sized for a single-turn call.
   */
  timeoutMs?: number;
  /**
   * Verbose decision-point logging (§ debug logging), prefixed `[agent:<name>]`.
   * Absent → no debug lines. The host binds it to `Logger.debug` (a no-op
   * unless the manifest's `debug` flag is on); `instrumentAdapter` injects it
   * into every headless call, so a new adapter gets debug logging by
   * construction.
   */
  debug?: (message: string) => void;
  /**
   * Live-pid registry hook (the resource monitor). Forwarded verbatim to the
   * headless spawn's `HeadlessSpawnOptions.onSpawned`: called once with the
   * child's pid the moment it exists, and the returned disposer runs wherever
   * the run settles. Absent → the spawner never calls it.
   */
  onSpawned?: (pid: number) => (() => void) | void;
  /**
   * Live-usage hook (@arch:AC-14). A core whose headless call writes usage to a
   * file while it runs reports where, once per spawn (a retry reports a new
   * one). The returned release drops that reading: the adapter calls it when it
   * abandons an attempt, and `instrumentAdapter` calls it after it records the
   * call's single ledger row. Absent, or a core that never calls it → the row
   * keeps its "counted at end" placeholder.
   */
  onLiveSession?: (session: LiveHeadlessSession) => (() => void) | void;
  /**
   * Live-output hook, forwarded verbatim to the headless spawn's
   * `HeadlessSpawnOptions.onOutput`: called with each decoded stdout/stderr
   * chunk as it streams in, before the run settles. RAW untrusted CLI prose —
   * the caller that surfaces it (the tester/findings console tail) must bound
   * and sanitize it. Absent → no live chunks; the full output still arrives
   * in `HeadlessResult.raw` on settle, exactly as before.
   */
   onOutput?: (chunk: HeadlessOutputChunk) => void;
  /**
   * A JSON Schema the core's FINAL response should be made to conform to. Only
   * meaningful on a core that declares `AdapterSurfaces.structuredOutput`
   * supported — the findings/review and UAT-tester lanes request it only there,
   * and the core's headless CLI enforces it so the salvage parse in
   * `review/findings.ts` reads a clean whole-document JSON array instead of
   * coaxing one out of prose. Absent → the call runs against the plain prose
   * prompt, exactly as a non-structured core needs.
   */
  outputSchema?: JsonSchemaDocument;
  /**
   * Extra environment for the headless child (e.g. the karst CLI refs from
   * `cliEnv.ts`), forwarded verbatim to `HeadlessSpawnOptions.env` and merged
   * over the host env there. Absent → the child inherits the host env.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * The role's karst-OWNED skill-pack MCP servers (§ skill packs) — one entry
   * per active pack, keyed by pack id (also the server name). The run keeps the
   * strict isolation of `mcpIsolationHeadless` and registers ONLY these, never
   * the operator's own servers. A core that cannot declares
   * `AdapterSurfaces.mcpServersHeadless` unsupported and ignores the field;
   * absent → the argv is byte-identical to a run without packs.
   */
  mcpServers?: Readonly<Record<string, McpServerEntry>>;
}

export interface HeadlessResult {
  sessionId: string;
  verdict: unknown;
  raw: string;
  /**
   * The text of the LAST assistant message that has text, for cores whose `raw`
   * joins narration with the answer (opencode, opencode2). Absent → `raw` is
   * the answer. claude, codex and antigravity leave it unset on purpose
   * (@arch:AC-08): codex already keeps only the last agent_message, and claude
   * and antigravity already return the final answer as `raw`. `raw` stays
   * unchanged, since re-asks quote it.
   */
  finalMessage?: string;
  /**
   * Token counts the core reported for this run, parsed by the adapter from the
   * SAME stdout it read the answer out of. Absent means the core said nothing —
   * the instrumented wrapper decides whether that is worth an estimate. It is
   * never a zero: a zero would read as a measured free call.
   */
  usage?: TokenUsage;
}

export interface InteractiveCommandOpts {
  cwd: string;
  /** Account name to run under (a resume passes the RECORDED one); absent → the active account (@arch:AC-55). */
  account?: string;
  hookChannel?: HookChannel;
  /**
   * A karst-owned directory this launch may write adapter scratch into. An
   * oversized kickoff spills here when given; absent → the adapter derives the
   * launch runtime dir (`<cwd>/.karst/kickoff` on the host, the bridge dir in a
   * sandbox). See `kickoffSpill.ts`.
   */
  runtimeDir?: string;
  resume?: string; // session_id to --resume an interrupted interactive session (§5.3)
  /**
   * A provider session id that KARST chose at launch (T1370). A core that
   * supports it pins the NEW session to it, so the transcript of this exact
   * session is locatable while it runs — the graph planner and node sessions
   * need that to report their token use. Ignored with `resume`: the resumed
   * session keeps its own id, and a core that cannot pin one declares
   * `AdapterSurfaces` otherwise and ignores the field.
   */
  sessionId?: string;
  initialPrompt?: string; // seed prompt for the session (e.g. an approach entrypoint)
  model?: string; // resolved launch model id (§ model selection); omitted → agent CLI default
  /**
   * A resolved effort value for this session — provider-specific flag
   * translation only, exactly as `RunHeadlessOpts.effort` (see there).
   */
  effort?: string;
  /**
   * The session's display name — the SAME rendered string the terminal tab
   * shows, so the session is findable by ticket in the agent's resume picker.
   * Untrusted ticket prose: an adapter that forwards it MUST pass it through
   * `sanitizeSessionName`. An agent CLI with no naming flag ignores it.
   */
  sessionName?: string;
  /**
   * Agent-specific launch additions produced by `materializeApproach` (e.g.
   * `--plugin-dir <dir>`). Opaque to the launcher; appended by the adapter.
   */
  extraArgs?: string[];
  /**
   * A read-only planning launch: edits are blocked (or, where a core has no
   * deny mechanism, approval-gated) while the karst CLI's own write still
   * works. Each core's mechanism is pinned in `adapterConformance.test.ts`;
   * native "plan" modes are NOT used — see there for why.
   */
  readOnly?: boolean;
  /**
   * With `readOnly`: the one directory the file tools may write (a planning
   * session's artifacts dir, outside every repo). Cores with a path-scoped
   * permission mechanism open it; the rest are pinned in `adapterConformance.test.ts`.
   */
  writableDir?: string;
  /** Extra directories the session may read beyond `cwd` (a planning session's stack repos). */
  addDirs?: string[];
  /**
   * The karst instruction layer for this launch (`instructions.ts`): the file
   * already written in the session dir, exported to the child as
   * `KARST_INSTRUCTIONS`, plus its body. An adapter translates it into its
   * DECLARED channel (`InteractiveCommand.instructions`) — the body must never
   * ride argv as text. Absent → no instruction layer (a bare launch).
   */
  instructions?: SessionInstructions;
  /**
   * A single-subagent (solo) launch: the ticket's persona is materialized as an
   * agent file and the kickoff carries that persona. On codex/opencode the
   * native instruction channel cannot coexist with it, so an adapter that
   * declares `interactive: 'pointer'` reports `fallback` for this case and
   * leaves the rules in the kickoff alongside the persona (today's behaviour).
   * Absent → a normal launch.
   */
  soloAgent?: boolean;
  /**
   * The launch-time MCP config file karst wrote for this session (a scratch
   * path, never a repo `.mcp.json`). An adapter that supports the core's
   * `--mcp-config`-style flag points the CLI at it so the karst MCP tools
   * appear; a core with no per-launch flag ignores it and its agent runs
   * `karst mcp install` instead (see `AdapterSurfaces.mcpConfigInteractive`).
   */
  mcpConfigPath?: string;
  /**
   * The provider-native sandbox for this launch (`arch:AC-31`). Present ONLY
   * when `resolveSandbox` found it enforceable; an adapter whose
   * `surfaces.sandboxInteractive` is unsupported never receives it.
   */
  sandbox?: SandboxPolicy;
  /**
   * The ticket whose session this is. T1005: adapters that keep per-launch
   * state in a SHARED location (opencode2's XDG state home) key it by this
   * value, so two tickets launched concurrently cannot overwrite each other's
   * preselected model. Absent for non-ticket launches (planning/setup/graph),
   * which keep the shared location.
   */
  ticketId?: number;
  /**
   * Karst-owned sandbox profile for this launch (`gatePolicy.ts`), translated
   * by each adapter into its own channel so it overrides on-disk config.
   * `gate`: unattended graph node/planner — writes only in `cwd` + tmp, no
   * pattern kills, no rebuild/clean scripts, no home-config writes.
   * `attended`: a human-watched ticket session — normal approval prompts stay,
   * pattern kills and home-config writes are always denied. A core that cannot
   * declares `AdapterSurfaces.interactiveGatePolicy` /
   * `interactiveAttendedPolicy` unsupported with a reason. Absent → none.
   */
  policy?: InteractivePolicy;
}

export interface HookChannel {
  endpointUrl: string;
  configDir: string;
  /** Opaque per-terminal generation used only to order lifecycle hooks. */
  launchId?: string;
  /**
   * Key of the launching project (`projectEndpointKey`). The bridge reads the
   * `current-endpoint.<key>` file of this project only. Absent → legacy shared file.
   */
  projectKey?: string;
  /**
   * Set → the FILE channel (sandbox evidence bridge): `endpointUrl` is
   * `file://<runDir>/events.ndjson`, `configDir` is the HOST bridge dir that
   * scripts are written to, and `runDir` is that same dir as the agent sees it.
   * Hook commands name `runDir` (`hookCommandDir`).
   */
  readonly runDir?: string;
}

/**
 * How a core delivers the karst instruction layer on one launch path.
 *
 * - `native-file` — the core's own system/developer channel reads the written
 *   file directly (claude `--append-system-prompt-file`), so the body never
 *   rides argv.
 * - `pointer` — the core has no safe system-prompt flag: a one-line pointer in
 *   its kickoff (or developer message) tells the agent to read
 *   `$KARST_INSTRUCTIONS` itself. The body still never rides argv.
 * - `fallback` — today's behaviour: the rules ride the kickoff alongside the
 *   persona, because the native channel cannot coexist with a single-subagent
 *   launch (solo-agent on codex/opencode).
 * - `n/a` — this path is not wired for the instruction layer yet.
 */
export type InstructionChannel = 'native-file' | 'pointer' | 'fallback' | 'n/a';

/** A core's declared instruction-delivery channel, per launch path. */
export interface InstructionDelivery {
  /** `buildInteractiveCommand` — an interactive session terminal. */
  readonly interactive: InstructionChannel;
  /** `runHeadless` — a structured headless run. Declared, not yet wired. */
  readonly headless: InstructionChannel;
  /** The graph ACP transport. Declared, not yet wired (no core ships an ACP client). */
  readonly acp: InstructionChannel;
  /**
   * True when a SOLO-agent interactive launch on this core cannot use the
   * interactive channel and reports `fallback`, so the instruction body must be
   * inlined into the kickoff by the composer (codex/opencode: the native
   * channel cannot coexist with the materialized persona). Absent/false means a
   * solo launch still delivers the layer through `interactive`.
   */
  readonly soloFallback?: boolean;
}

/**
 * Inputs for materializing a neutral approach package into an agent's on-disk
 * format at launch. `pkg`/`baseDir` locate the installed neutral package;
 * `sessionDir` is a per-session scratch the adapter may write into.
 */
export interface MaterializeOpts {
  pkg: MaterializablePackage;
  baseDir: string;
  sessionDir: string;
  /**
   * A resolved single-subagent to materialize alongside (or instead of) the
   * package's own artifacts — the chosen agent for a `single-subagent`
   * ticket. `body` is the already-sanitized markdown source (written to disk
   * by the agent-file / approach-artifact writer). Present is itself a reason
   * to build the plugin, even when `pkg` has no artifacts/workflow of its own.
   */
  soloAgent?: { name: string; body: string };
  /**
   * Shell command prefix the generated `/karst:<id>` command runs (with the
   * ticket key appended) to re-pull live ticket context (§ context loader),
   * e.g. `node "$KARST_CLI" context --db "$KARST_DB" --manifest "$KARST_MANIFEST"`
   * (env refs the karst-launched terminal exports; literal paths only where
   * that env lacks them — see `cliTokensFor`).
   * Absent → the command falls back to a generic "read the ticket" instruction.
   */
  cliContextPrefix?: string;
  /**
   * The ticket's concrete key, baked into the generated commands where the agent
   * CLI's `$ARGUMENTS` would stand (it expands to the whole kickoff, ticket
   * narrative included, at every occurrence). Absent → `$ARGUMENTS` is kept.
   */
  ticketKey?: string;
  /**
   * The conflicted repo of a resolve-conflict launch, baked into the
   * `resolve-conflict` command beside `ticketKey`. With a `ticketKey` set, that
   * command is only written when this is present too.
   */
  conflictRepo?: string;
  /**
   * Shell command prefix the generated `/karst:<id>` command runs (with the
   * ticket key appended) to fire the impl→uat marker when implementation is
   * done (§5.4), e.g. `node "$KARST_CLI" stage impl pass --db "$KARST_DB"
   * --manifest "$KARST_MANIFEST" --ticket`. Absent → no marker step (the impl boundary stays manual).
   */
  cliStagePrefix?: string;
  /**
   * Builds, for one phase name, the shell command prefix a workflow step runs
   * (with the ticket key appended) to report that the agent has ENTERED that
   * phase, e.g. `node "$KARST_CLI" phase research --db "$KARST_DB"
   * --manifest "$KARST_MANIFEST" --ticket`. A function rather than a fixed prefix because
   * the name is baked into the command, one per phase. Absent → no phase
   * markers (karst records no per-phase state, exactly as before).
   */
  cliPhasePrefix?: (phaseName: string) => string;
  /**
   * Shell command the generated `/karst:<id>` command runs to read the
   * agent-facing manual (how Karst works, the flow, the verbs), e.g.
   * `node "$KARST_CLI" guide`. Absent → the command does not point
   * at the guide (a host too old to serve it must not hand out a dead verb).
   */
  cliGuidePrefix?: string;
  /**
   * Shell command prefix for `karst test` subcommands, e.g.
   * `node "$KARST_CLI" test --db "$KARST_DB" --manifest "$KARST_MANIFEST"`.
   * Embedded in the test-family skill body so the agent never composes the
   * `--db`/`--manifest` boilerplate itself. Absent → the test skill is not
   * injected (a host too old to serve it must not hand out a dead verb).
   */
  cliTestPrefix?: string;
  /**
   * Active karst-owned skill packs for this role (§ skill packs): each one's
   * rendered SKILL.md is written beside the generated `karst-test` skill. Only
   * an ACTIVE pack is passed; a skipped pack is a host event, never a file.
   * Absent → no pack file, and every materialized file is byte-identical.
   */
  skillPacks?: { id: string; skillMd: string }[];
  /**
   * Shell command prefix for `karst fix-brief` (the ticket key is appended by
   * the generated command). Absent → the `fix` command is not materialized.
   */
  cliFixBriefPrefix?: string;
  /**
   * Shell command prefix for `karst conflict-brief` (key and repo appended).
   * Absent → the `resolve-conflict` command is not materialized.
   */
  cliConflictBriefPrefix?: string;
  /**
   * The launch registers the karst MCP server (the shared `launchHasMcp`
   * predicate). The written command files then name the MCP tools first and
   * keep the CLI line as fallback; absent/false → CLI-only, unchanged. The
   * `test` skill is CLI-only either way (`test` is never an MCP tool).
   */
  mcp?: boolean;
}

/**
 * The minimal neutral package shape `materializeApproach` needs — kept local to
 * the adapter seam so the agent boundary does not import the approaches module
 * (agent-agnostic: no leak in either direction). `src/approaches/pkg.ts`'s
 * `ApproachPackage` is structurally assignable to this.
 */
export interface MaterializablePackage {
  id: string;
  label: string;
  description?: string;
  entrypoint?: string;
  artifacts?: { kind: 'agent' | 'skill' | 'command'; relPath: string }[];
  workflow?: { name: string; command?: string; description?: string }[];
}

/** What an adapter contributes to a launch after materializing a package. */
export interface Materialized {
  /** Extra CLI args to append (e.g. `--plugin-dir <dir>`). */
  extraArgs: string[];
  /** Native agent invocation for the generated workflow, when one exists. */
  invocation?: string;
  /**
   * The invocation each generated entry orchestrator registered, in this core's OWN
   *  namespace — `/karst:<basename>` on claude, `/karst-<basename>` on opencode,
   *  `$<slug>` on antigravity and codex. A basename is absent when that orchestrator
   *  was not materialized. Absent entirely when the core declares
   *  `entryOrchestrators` unsupported. */
  readonly entryInvocations?: Readonly<Partial<Record<EntryBasename, string>>>;
  /** Exact runtime paths created by the adapter and safe to remove on close. */
  ownedPaths: string[];
}

export interface InteractiveCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** The account the launch runs under; the caller records it on the session row (@arch:AC-55). */
  account?: string;
  /** Exact runtime paths generated while building this command. */
  ownedPaths?: string[];
  /**
   * The instruction channel actually used for THIS launch, when an
   * `instructions` layer was supplied. Normally equals the declared
   * `instructions.interactive`; a solo-agent launch reports `fallback`. The
   * conformance suite asserts declared vs actual so drift is visible.
   */
  instructionsChannel?: InstructionChannel;
}

/**
 * The last-resort typed-submit delay when a session's core is unknown (a
 * revived handle whose provider cannot be resolved, or a test fake). Real
 * launches carry the adapter's MEASURED `submitDelayMs`; this shared value is
 * never the per-core answer.
 */
export const DEFAULT_SUBMIT_DELAY_MS = 100;

export interface AgentCapabilities {
  lifecycleEvents: boolean;
  resume: boolean;
  /**
   * Task 5: whether the adapter's bridge can emit measured `UsageUpdate`
   * events. Optional so pre-Task-5 constructors (tests, launcher fakes) keep
   * compiling; the adapters themselves declare it explicitly, and reducers
   * that need a definite answer read `providerInteractiveUsage` from
   * `provider.ts`, never an adapter's absence.
   */
  interactiveUsage?: boolean;
  /**
   * MAILBOX-DELIVERY-RELIABLE-SUBMIT: how long a typed nudge must wait between
   * the text and the separate `\r` that submits it, in milliseconds. A core's
   * TUI reads a burst of bytes as a paste, so a newline appended to the text
   * does NOT submit — the submit must be its own keystroke after the paste has
   * been consumed. The window differs per core (Claude's paste heuristic is
   * wider than a plain shell), so it is a MEASURED per-core fact, not one
   * shared constant. Optional here only so the many test fakes that implement
   * `AgentAdapter` keep compiling; every adapter `registry.ts` resolves
   * declares it, which `adapterConformance.test.ts` enforces. See
   * `docs/agent-cores/PARITY.md` for the per-core measurements.
   */
  submitDelayMs?: number;
}

export interface AgentAdapter {
  /**
   * The CLI binary this adapter invokes (e.g. `'claude'`). Advertised so the
   * startup dependency check can verify it's installed without knowing the
   * agent's flag details.
   */
  readonly requiredBinary: string;

  /** Headless, structured run — scope/uat/review/ship stages (M4). */
  runHeadless(opts: RunHeadlessOpts): Promise<HeadlessResult>;

  /** Build the command to run in a VS Code terminal for an interactive session. */
  buildInteractiveCommand(opts: InteractiveCommandOpts): InteractiveCommand;

  /**
   * Ensure this core's folder-trust state ACCEPTS `cwd` before a launch, so an
   * interactive session cannot open on its folder-trust dialog (claude defaults
   * to "No, exit") and die seconds in with no transcript — T661's graph-node
   * launch failure. Each core merges its OWN record for the REALPATH-normalised
   * absolute `cwd` (`workspaceTrust.ts`); a core with no trust prompt is an
   * explicit no-op naming why (AC-08: every adapter answers, none is silently
   * missing).
   *
   * Called at each launch path that spawns an agent in a karst-owned cwd —
   * graph node workspace and planner (the supervised CLI transport), planning
   * scratch, the setup session, the ticket worktree, and every headless run
   * (the instrumented seam) — BEFORE the spawn.
   *
   * Returns `void` when the trust record is written (or already present): the
   * common launch stays fully synchronous. Returns a `Promise<void>` ONLY when
   * another process holds the config lock, so the caller awaits instead of
   * blocking the extension host's event loop (T661 review). A caller that cannot
   * await may ignore the promise — the write still completes — but should await
   * when it must know the record landed before the spawn.
   *
   * Optional on the interface only so the many test fakes keep compiling; every
   * adapter `registry.ts` can resolve MUST implement it, which
   * `adapterConformance.test.ts` enforces.
   */
  ensureWorkspaceTrusted?(
    cwd: string,
    opts?: { debug?: (message: string) => void; account?: string },
  ): void | Promise<void>;

  /**
   * Translate a neutral approach package into this agent's on-disk format and
   * return the launch additions (e.g. Claude's `--plugin-dir`). Optional: an
   * adapter that has no notion of loadable approaches omits it → bare launch.
   * The ONLY place an agent-specific package format (plugin, etc.) may exist.
   */
  materializeApproach?(opts: MaterializeOpts): Materialized;

  /**
   * Optional async validation of a resume id BEFORE an interactive launch.
   * Returns the id to resume, or `undefined` to launch fresh. A core whose
   * resume id can go stale (opencode2: a deleted session) implements this so a
   * dangling `--session`/`--resume` is dropped with a logged reason instead of
   * being handed to the CLI. Adapters with no such failure mode omit it.
   */
  resolveResume?(
    sessionId: string,
    opts: { cwd: string; debug?: (message: string) => void; account?: string },
  ): Promise<string | undefined>;

  capabilities: AgentCapabilities;

  /**
   * This core's declared instruction-delivery channel per launch path
   * (`InstructionDelivery`). Optional here only so the many test fakes that
   * implement `AgentAdapter` keep compiling — every adapter `registry.ts` can
   * resolve MUST declare it, which `adapterConformance.test.ts` enforces.
   */
  instructions?: InstructionDelivery;

  /**
   * This core's declared position on every optional surface of this seam
   * (869ej1zpv rule R1, `surfaces.ts`). Optional here only so the many test
   * fakes that implement `AgentAdapter` keep compiling — every adapter
   * `registry.ts` can resolve MUST declare it, which
   * `adapterConformance.test.ts` enforces against real argv.
   */
  surfaces?: AdapterSurfaces;
}
