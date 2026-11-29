/**
 * What each agent core DOES with every optional field of the agent seam
 * (869ej1zpv, rule R1).
 *
 * `RunHeadlessOpts` / `InteractiveCommandOpts` are optional-heavy: an adapter
 * that ignores a field compiles clean, so "this core's CLI has no such flag"
 * and "this adapter forgot the flag" were the same absence. They are not the
 * same fact, and the difference was expensive: `--model` was pinned on three
 * cores and silently missing on antigravity's headless path, so every agy
 * headless call billed at the CLI's default model — the exact defect 869ef1e6x
 * fixed for claude alone.
 *
 * So each adapter DECLARES a position on every surface. `supported` means the
 * adapter translates the field to the core's own flag; `unsupported` carries a
 * one-line reason that is the drop-site comment. The declaration is what the
 * cross-adapter conformance suite checks against real argv
 * (`adapterConformance.test.ts`) — a claim is never taken on trust, and a new
 * core cannot pass the suite without stating every position.
 *
 * Declared on the adapter as an optional member so the many test fakes that
 * implement `AgentAdapter` keep compiling; the conformance suite REQUIRES it of
 * every adapter `registry.ts` can resolve, which is the population that matters.
 */

/** One surface's position: translated, or deliberately dropped with a reason. */
export type SurfaceSupport =
  | { readonly supported: true }
  | { readonly supported: false; readonly reason: string };

/**
 * HOW a core with native structured output hands the schema-conforming result
 * back: `tool` = the agent calls a StructuredOutput tool (claude
 * `--json-schema`); `final-document` = the agent's final message is the
 * document (codex `--output-schema`). A core without native structured output
 * declares neither. Prompt builders read this, never the core's name.
 */
export type StructuredOutputForm = 'tool' | 'final-document';

export const SUPPORTED: SurfaceSupport = { supported: true };

/** Declare a dropped surface. The reason is required — an unexplained drop is the bug. */
export function unsupported(reason: string): SurfaceSupport {
  return { supported: false, reason };
}

/**
 * Every optional surface of the agent seam that an adapter may translate.
 *
 * Adding a field here is deliberately a compile error in all four adapters:
 * that is the point — a new seam surface must be answered by every core, not
 * by whichever one the author had open.
 */
export interface AdapterSurfaces {
  /**
   * The adapter pins the requested model exactly for interactive launches, so
   * a graph agent node can prove which model ran and avoid core-level
   * fallback.
   */
  readonly exactModel: SurfaceSupport;
  /** `RunHeadlessOpts.model` / `InteractiveCommandOpts.model` → the core's model flag. */
  readonly model: SurfaceSupport;
  /** `effort` → the core's reasoning-effort flag, headless. */
  readonly effortHeadless: SurfaceSupport;
  /** `effort` → the core's reasoning-effort flag, interactive. */
  readonly effortInteractive: SurfaceSupport;
  /** `allowedTools` → the core's tool-narrowing flag. */
  readonly allowedTools: SurfaceSupport;
  /** `permissionMode` → the core's permission/sandbox policy flags. */
  readonly permissionMode: SurfaceSupport;
  /** `resume` → the core's session-continuation flag. */
  readonly resume: SurfaceSupport;
  /** `sessionName` → the core's launch-time session-naming flag. */
  readonly sessionName: SurfaceSupport;
  /**
   * Structured stdout that `consoleFormat.ts` can render into readable console
   * text. This may be an event stream or a buffered final document. `unsupported`
   * means the core emits plain prose, so the raw text is forwarded unchanged.
   */
  readonly consoleStream: SurfaceSupport;
  /**
   * `RunHeadlessOpts.outputSchema` → the core's native structured-output request:
   * the CLI itself enforces that the FINAL response conforms to a JSON Schema,
   * so karst does not have to coax the shape out of prose. `supported` means the
   * core's headless CLI accepts a JSON Schema and returns a schema-conforming
   * final document (claude `--json-schema`, codex `--output-schema`).
   * `unsupported` means the CLI only ever returns the final assistant message as
   * prose or an event envelope (opencode `--format json`, agy `-p`), so the
   * prose output contract + `review/findings.ts`'s salvage parse stay the only
   * path — see `promptText.ts`'s output rules.
   */
  readonly structuredOutput: SurfaceSupport;
  /**
   * How the structured result is returned (see `StructuredOutputForm`). Set
   * exactly when `structuredOutput` is supported; absent on an unsupported core,
   * whose prompt keeps the prose "output ONLY a JSON array" rule.
   */
  readonly structuredOutputForm?: StructuredOutputForm;
  /**
   * An executable hook channel the launch can install (a bridge script, a
   * settings file). `unsupported` means lifecycle signals are WATCHED instead
   * (agy's conversation DB) — see `docs/agent-cores/HOOK-CONTRACT.md`.
   */
  readonly hookChannel: SurfaceSupport;
  /**
   * The hook channel re-resolves the extension's CURRENT endpoint when its
   * launch-time URL is gone. A VS Code reload rebinds an ephemeral port, so
   * without this a session that survives the reload posts into a dead port
   * forever. `unsupported` must name why the channel cannot re-read it.
   */
  readonly endpointRebind: SurfaceSupport;
  /**
   * The core's headless CLI run is isolated from whatever MCP servers or
   * plugins are configured on the machine that launches it — the operator's
   * personal `~/.claude.json` servers, enabled plugins with their own MCP
   * server, or an installed opencode/agy plugin. `supported` means karst's
   * headless invocation cannot fail or behave differently because of state
   * that has nothing to do with the ticket (869ekt1: a locally-installed
   * plugin's malformed tool schema made the Anthropic API reject the whole
   * tool list on every UAT Tester run, with no karst code at fault).
   * `unsupported` means the core's CLI has no per-invocation flag to drop
   * that state, so a headless run on that core still inherits it.
   */
  readonly mcpIsolationHeadless: SurfaceSupport;
  /**
   * `RunHeadlessOpts.mcpServers` → the core's per-run MCP registration: the
   * strict isolation of `mcpIsolationHeadless` PLUS only the karst-owned
   * skill-pack servers granted to this role (§ skill packs). `unsupported`
   * means the core has no per-run MCP flag (agy's `agy mcp` is persistent and
   * cross-session), so a headless run on that core gets no pack servers and
   * each granted pack is skipped with that reason.
   */
  readonly mcpServersHeadless: SurfaceSupport;
  /**
   * PROMPT-15: `PostToolUse` events carry a `tool_name` that counts tool
   * activity per turn. `supported` means the hook channel delivers
   * `PostToolUse` with `tool_name`, enabling the marker-miss split
   * (question-at-stop vs no-marker-after-work) and denied-marker detection.
   * `unsupported` means the core's lifecycle path has no `PostToolUse`
   * equivalent — tool activity is unobservable and the marker-miss telemetry
   * degrades to nothing.
   */
  readonly toolActivity: SurfaceSupport;
  /**
   * Whether the core can discover and auto-invoke skills by matching their
   * frontmatter `description` against the current task context. `supported`
   * means the core routes to a skill when its description matches, without
   * the agent having to remember to run it. `unsupported` means skill
   * bodies load on demand but the core does not route to them automatically
   * — the user or agent must invoke them explicitly. This is the compliance
   * property that separates a skill from a guide: the harness does the
   * routing instead of relying on agent initiative.
   */
  readonly skillDiscovery: SurfaceSupport;
  /** The adapter materializes the four entry-point orchestrators (start-task, resume,
   *  fix, resolve-conflict) in its own artifact shape and reports their invocations. */
  readonly entryOrchestrators: SurfaceSupport;
  /** `InteractiveCommandOpts.readOnly` → the core's plan / read-only mode (planning sessions). */
  readonly readOnlyInteractive: SurfaceSupport;
  /** `InteractiveCommandOpts.addDirs` → the core's extra-workspace-directory flag. */
  readonly addDirsInteractive: SurfaceSupport;
  /**
   * The adapter translates the shared process-wide kill deny list
   * (`processKillGuard.ts`) into its own launch permission channel, on every
   * launch path (interactive, headless, planning), so an agent cannot
   * `pkill`/`killall` another session on this machine. `unsupported` names the
   * core's own reason — a core with no deny list, or one whose rules live in a
   * user-global file karst may not own (AC-17).
   */
  readonly processKillDeny: SurfaceSupport;
  /**
   * `RunHeadlessOpts.policy: 'gate'` → the core's own sandbox channel
   * (`gatePolicy.ts`), so a headless gate role cannot write outside its
   * worktree/tmp, run rebuild/clean scripts, or touch the operator's agent
   * home config. `unsupported` names why the core cannot express it.
   */
  readonly headlessPolicy: SurfaceSupport;
  /**
   * `RunHeadlessOpts.minimalContext` → the core's flags that drop the user's
   * skill list, agent list and tool definitions from a headless run whose prompt
   * karst owns and that calls no working tool (PR description, ticket-intent,
   * classify, alignment). `unsupported` names why the core has no equivalent;
   * the option is then ignored.
   */
  readonly minimalHeadlessContext: SurfaceSupport;
  /** `InteractiveCommandOpts.policy: 'gate'` (unattended graph node/planner) → the core's sandbox channel. */
  readonly interactiveGatePolicy: SurfaceSupport;
  /** `InteractiveCommandOpts.policy: 'attended'` (ticket session) → pattern-kill + home-config-write denies. */
  readonly interactiveAttendedPolicy: SurfaceSupport;
  /**
   * `InteractiveCommandOpts.mcpConfigPath` → the core's launch-time MCP config
   * flag (`claude --mcp-config <file>`), so the karst MCP tools are registered
   * for the session from a scratch file and no repo `.mcp.json` is committed.
   * `unsupported` means the core has no per-launch flag; its agent uses
   * `karst mcp install` to register the server at user scope instead.
   */
  readonly mcpConfigInteractive: SurfaceSupport;
  /**
   * `InteractiveCommandOpts.sandbox` → the core's OWN enforced OS-level
   * sandbox (`arch:AC-31`): writes limited to the policy's roots, network to
   * its allowlist, and prompts relaxed only inside it. `unsupported` means the
   * core has no enforced sandbox; the launch fails closed to prompted mode.
   */
  readonly sandboxInteractive: SurfaceSupport;
  /**
   * `account` (@arch:AC-55) → the core's own account env (home folder variable)
   * and the account command in place of the core binary, on every spawn path.
   * `unsupported` names what the core cannot isolate per account.
   */
  readonly accounts: SurfaceSupport;
}

/** The declared structured-output form of an adapter, or `undefined` when the
 *  core has none (or the adapter declares no surfaces). */
export function structuredOutputFormOf(
  adapter: { readonly surfaces?: AdapterSurfaces } | null | undefined,
): StructuredOutputForm | undefined {
  const surfaces = adapter?.surfaces;
  return surfaces?.structuredOutput.supported === true ? surfaces.structuredOutputForm : undefined;
}
