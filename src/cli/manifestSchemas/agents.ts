import type { JsonSchema } from '../jsonSchema.js';
import { BACKEND_CORES, allowedBackends } from '../../agent/backendChoices.js';
import { SSH_CORES } from '../../agent/sandboxCores.js';
import { PRESET_CAPABILITIES, type PresetCapability } from '../../manifest/types.js';
import { PROCESS_KEYS } from '../../manifest/validate/processAssignments.js';
import { MAX_SKILL_PACKS } from '../../manifest/validate/skillPacks.js';
import { SKILL_PACK_ID_PATTERN, SKILL_PACK_ROLES } from '../../skillPacks/registry.js';
import {
  BOOLEAN,
  NON_EMPTY_STRING,
  PORT,
  STRING,
  enumOf,
  lenientObject,
  strictObject,
} from './shared.js';

export const AGENT_PROVIDER_VALUES = ['claude', 'codex', 'antigravity', 'opencode', 'opencode2'] as const;
export const MODEL_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:/~-]{0,127}$';
export const MAX_AGENT_PRESETS = 50;

const PROVIDER = enumOf(AGENT_PROVIDER_VALUES);
const SHORT_STRING: JsonSchema = { type: 'string', minLength: 1, maxLength: 512, pattern: '\\S' };
const BLANK: JsonSchema = { type: 'string', pattern: '^\\s*$' };

const SLOT = strictObject(
  { provider: PROVIDER, model: { type: 'string', maxLength: 512, pattern: MODEL_ID_PATTERN }, effort: SHORT_STRING },
  ['provider', 'model'],
);

/** What each preset capability drives, so an agent can pick the right slot. */
export const CAPABILITY_DESCRIPTIONS: Record<PresetCapability, string> = {
  uatTester: 'UAT tester process',
  uatFix: 'UAT fix process',
  review: 'review process',
  reviewFix: 'review fix process',
  stallSuggestion: 'stall suggestion process',
  prDescription: 'pull request description process',
  ticketAnalysis: 'ticket analysis process',
  implementation: 'ticket implementation session',
  planning: 'planning process',
  graphExpert: 'expert profile: graph planner and expert nodes',
  graphWorker: 'worker profile: graph worker nodes',
  graphFast: 'fast profile: graph fast nodes',
};

const PRESET: JsonSchema = {
  anyOf: [
    SLOT,
    strictObject(
      {
        label: STRING,
        slots: strictObject(
          Object.fromEntries(PRESET_CAPABILITIES.map((c) => [c, { ...SLOT, description: CAPABILITY_DESCRIPTIONS[c] }])),
        ),
      },
      ['slots'],
    ),
  ],
};

const COMMON_PROCESS: Record<string, JsonSchema> = {
  agentName: STRING,
  agent: STRING,
  preset: STRING,
  enabled: BOOLEAN,
};

/** An unpinned row carries no provider/model/effort; a pinned row needs a provider. */
const PROCESS: JsonSchema = {
  anyOf: [
    lenientObject({ ...COMMON_PROCESS, pinned: { const: false }, provider: BLANK, model: BLANK, effort: BLANK }),
    lenientObject({ ...COMMON_PROCESS, pinned: { const: true }, provider: PROVIDER, model: STRING, effort: STRING }, [
      'pinned',
      'provider',
    ]),
  ],
};

const BACKEND_PROPERTIES: Record<string, JsonSchema> = Object.fromEntries(
  BACKEND_CORES.map((core) => {
    const allowed = enumOf(allowedBackends(core));
    // `ssh:<name>` names a `remotes` entry (T1387). The schema cannot check that
    // the name is declared — the validator does (VALIDATOR_ONLY_RULES) — but the
    // shape is pinned here so a typo never reaches the resolver.
    const ssh: JsonSchema = { type: 'string', pattern: '^ssh:[a-z0-9][a-z0-9-]{0,30}$' };
    return [core, (SSH_CORES as readonly string[]).includes(core) ? { anyOf: [allowed, ssh] } : allowed];
  }),
);

export const REMOTE_NAME_PATTERN = '^[a-z0-9][a-z0-9-]{0,30}$';
export const REMOTE_HOST_PATTERN = '^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,252}|\\[[0-9A-Fa-f:.]+\\])$';
export const REMOTE_USER_PATTERN = '^[a-z_][a-z0-9_-]{0,31}$';
export const REMOTE_DIR_PATTERN = '^(?!.*\\/\\.{1,2}(?:\\/|$))\\/[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)+$';
export const REMOTE_KEY_PATH_PATTERN =
  '^(?!.*\\/\\.\\.(?:\\/|$))(?:~|\\/[A-Za-z0-9._-]+(?:\\/[A-Za-z0-9._-]+)*)\\/\\.ssh\\/[A-Za-z0-9._\\/-]+$';

/** One named SSH target (T1387); the validator's patterns are the security boundary. */
const REMOTE: JsonSchema = strictObject(
  {
    host: { type: 'string', pattern: REMOTE_HOST_PATTERN },
    user: { type: 'string', pattern: REMOTE_USER_PATTERN },
    port: PORT,
    keyPath: { type: 'string', pattern: REMOTE_KEY_PATH_PATTERN },
    mode: enumOf(['direct', 'docker']),
    remoteDir: { type: 'string', pattern: REMOTE_DIR_PATTERN },
    allowHostServices: BOOLEAN,
  },
  ['host', 'user', 'mode', 'remoteDir'],
);

/** A pack id is an MCP server name (`karst-<slug>`), never the karst server. */
const SKILL_PACK_ID = `^${SKILL_PACK_ID_PATTERN.source}$`;

/** Agents tab: the Default row, per-role pins, presets, agent profiles and backends. `quota` is out of band (project schema). */
export const AGENTS_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    agentProvider: PROVIDER,
    defaultModel: STRING,
    defaultEffort: STRING,
    agents: {
      type: 'object',
      additionalProperties: lenientObject(
        { role: NON_EMPTY_STRING, command: NON_EMPTY_STRING, promptPath: NON_EMPTY_STRING, enabled: BOOLEAN },
        ['role'],
      ),
    },
    processes: strictObject(Object.fromEntries(PROCESS_KEYS.map((k) => [k, PROCESS]))),
    agentPresets: {
      type: 'object',
      maxProperties: MAX_AGENT_PRESETS,
      propertyNames: { type: 'string', pattern: '\\S' },
      additionalProperties: PRESET,
    },
    activeAgentPreset: STRING,
    defaultAgentPreset: STRING,
    skillPacks: {
      type: 'object',
      maxProperties: MAX_SKILL_PACKS,
      propertyNames: { type: 'string', pattern: SKILL_PACK_ID },
      // Each role named once is a validator rule (`uniqueItems` is not in the
      // CLI subset), so the schema pins the vocabulary and non-empty shape.
      additionalProperties: strictObject(
        { roles: { type: 'array', items: enumOf(SKILL_PACK_ROLES), minItems: 1 } },
        ['roles'],
      ),
    },
    agentBackends: strictObject(BACKEND_PROPERTIES),
    remotes: {
      type: 'object',
      propertyNames: { type: 'string', pattern: REMOTE_NAME_PATTERN },
      additionalProperties: REMOTE,
    },
  },
};

