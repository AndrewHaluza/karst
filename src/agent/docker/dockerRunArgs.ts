import { join } from 'node:path';
import { SANDBOX_BRIDGE_MOUNT_ROOT } from '../bridge/bridgeDir.js';
import { KARST_OPENCODE2_MODEL_STATE_ENV } from '../opencode2ModelState.js';
import { containerBinary, type DockerCore, type DockerRunnerCore, OPENCODE_IMAGE } from './dockerImage.js';
import type { DockerMemoryLimits } from './dockerMemory.js';
import type { DockerNames } from './dockerNames.js';
import { PROXY_URL } from './proxySidecar.js';

/** The ticket clone inside the container (the placed cwd of every command). */
export const CONTAINER_REPO = '/work/repo';
export const CONTAINER_WORK = '/work';
/** opencode's data dir: v1 sessions + `auth.json`, and (under `xdg/`) the v2 store. */
export const CONTAINER_DATA = '/home/node/.local/share/opencode';
const CONTAINER_HOME = '/home/node';

/** Linux only: bind/volume writes keep the host uid (ST2B blocker 5). */
export interface LinuxUser {
  readonly uid: number;
  readonly gid: number;
}

const XDG_DIRS: Readonly<Record<string, string>> = {
  XDG_DATA_HOME: 'data',
  XDG_CONFIG_HOME: 'config',
  XDG_CACHE_HOME: 'cache',
  XDG_STATE_HOME: 'state',
};

/**
 * The XDG remap of ONE core, inside the container.
 *
 * opencode v2 keeps every dir under `${CONTAINER_DATA}/xdg/…` (its isolated
 * store, whose values persist on the data volume). opencode V1's own data dir
 * IS `${CONTAINER_DATA}`: the app appends `/opencode` to `XDG_DATA_HOME`, and
 * that is exactly where `seedOpencode1Credentials` writes `auth.json`. A v1
 * launch under a folder/managed account (whose adapter env carries the HOST
 * `XDG_DATA_HOME`) must therefore resolve to `${CONTAINER_HOME}/.local/share`,
 * never to the v2 `xdg/data` subtree — that would launch it signed out.
 */
export function containerXdgEnv(core: DockerRunnerCore): Record<string, string> {
  if (core === 'opencode') {
    return {
      XDG_DATA_HOME: `${CONTAINER_HOME}/.local/share`,
      XDG_CONFIG_HOME: `${CONTAINER_HOME}/.config`,
      XDG_CACHE_HOME: `${CONTAINER_HOME}/.cache`,
      XDG_STATE_HOME: `${CONTAINER_HOME}/.local/state`,
    };
  }
  return Object.fromEntries(Object.entries(XDG_DIRS).map(([key, dir]) => [key, `${CONTAINER_DATA}/xdg/${dir}`]));
}

/**
 * `--user` + a private tmpfs HOME for the container's user.
 *
 * `--env HOME` is not optional: a uid that is not in the image's `/etc/passwd`
 * (the normal case for a remote login uid, e.g. 1001) makes runc fall back to
 * `HOME=/`, where opencode v1 would look for `/.local/share/opencode/auth.json`
 * instead of the seeded `/home/node/.local/share/opencode/auth.json`, and every
 * cache/config write under `/` fails closed. The image's own `node` user already
 * has this home; naming it makes the two cases identical.
 */
export function userArgs(user: LinuxUser | undefined): string[] {
  if (!user) return [];
  return [
    '--user', `${user.uid}:${user.gid}`,
    '--env', `HOME=${CONTAINER_HOME}`,
    '--tmpfs', `${CONTAINER_HOME}:uid=${user.uid},gid=${user.gid},mode=0700`,
  ];
}

export const HARDENING = ['--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];

/**
 * Docker's own init as PID 1 (tini). Without it PID 1 is the agent, the gate or
 * `sleep infinity` — none of which reap. A descendant that outlives its
 * process-group kill then reparents to PID 1 and sits there as a ZOMBIE:
 * `process.kill(pid, 0)` keeps answering "alive", so `killTree`'s contract and
 * every "is that process gone?" check in the repo's own suites read a corpse as
 * a survivor (the sandbox gate suite fails on the process-tree, port and
 * supervisor cases). `--init` reaps them.
 *
 * Liveness, not hardening, so it is deliberately NOT part of `HARDENING`: only
 * containers that HOST repo processes need it (the interactive session, the
 * one-shot gate, the UAT service container). The throwaway `git`/`chown`
 * one-shots do not.
 */
export const REAPER = ['--init'];

/**
 * A `--mount type=bind` value. `--mount` is comma-separated, so a host path
 * holding `,` (or a newline) could inject mount options: refused, the caller
 * fails closed with the reason.
 */
export function bindMount(source: string, target: string, readonly: boolean): string {
  if (/[,\n]/.test(source)) throw new Error(`docker: unsafe bind path ${JSON.stringify(source)}`);
  return `type=bind,source=${source},target=${target}${readonly ? ',readonly' : ''}`;
}

const PROXY_ENV = [
  `HTTPS_PROXY=${PROXY_URL}`, `HTTP_PROXY=${PROXY_URL}`,
  `https_proxy=${PROXY_URL}`, `http_proxy=${PROXY_URL}`,
  'NO_PROXY=localhost,127.0.0.1', 'no_proxy=localhost,127.0.0.1',
];

/** Account folder variables (arch:AC-55): their values are HOST paths. */
const HOST_ACCOUNT_DIR_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR'];

/** `env` without the account folder variables: a host path means nothing in the container. */
export function withoutHostAccountDirs(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !HOST_ACCOUNT_DIR_ENV.includes(key)));
}

/**
 * `--env` flags for the adapter's env. Host XDG paths (an account's isolated
 * store, or the opencode2 one) are remapped onto the container's store for
 * THIS core, with their value in the argv: a container path is no secret.
 * Every other key is passed BY NAME, so its value comes from the docker
 * client's own env and never lands in the argv (`ps`, `docker inspect` of the
 * client). Terminal type keys ride along.
 */
export function envArgs(env: Readonly<Record<string, string>>, core: DockerRunnerCore): string[] {
  const xdg = containerXdgEnv(core);
  const flags: string[] = [];
  for (const key of Object.keys(withoutHostAccountDirs(env)).sort()) {
    flags.push('--env', key in xdg ? `${key}=${xdg[key]!}` : key);
  }
  for (const entry of [...PROXY_ENV, 'TERM', 'COLORTERM']) flags.push('--env', entry);
  return flags;
}

/** `--env-file` is read by the docker CLIENT, so its path can inject nothing but must still be one argv token. */
function checkEnvFile(envFile: string): string {
  if (/[\n\r]/.test(envFile)) throw new Error(`docker: unsafe env file path ${JSON.stringify(envFile)}`);
  return envFile;
}

/**
 * `--env` flags for a REMOTE daemon (`mode: docker`): the docker client there
 * reads `<remote>/env/docker.env`, so values live in that file (0600, written
 * over stdin) and the argv carries only:
 *
 * - the XDG remaps in value form (a container path is no secret), and
 * - `PROXY_ENV` (fixed literals that must exist before the agent's own env
 *   does; today the proxy URL and NO_PROXY).
 *
 * ZERO by-name flags: a name has nothing to resolve when the client's env is
 * not the agent's env — the file is the one channel. TERM/COLORTERM ride there too.
 */
function envFileArgs(env: Readonly<Record<string, string>>, envFile: string, core: DockerRunnerCore): string[] {
  const xdg = containerXdgEnv(core);
  const flags: string[] = ['--env-file', checkEnvFile(envFile)];
  for (const key of Object.keys(withoutHostAccountDirs(env)).sort()) {
    if (key in xdg) flags.push('--env', `${key}=${xdg[key]!}`);
  }
  for (const entry of PROXY_ENV) flags.push('--env', entry);
  return flags;
}

/** Host worktree path (exact, or as a path prefix) → the container clone. */
export function rewritePaths(args: readonly string[], hostWorktreePath: string): string[] {
  const prefix = hostWorktreePath.endsWith('/') ? hostWorktreePath : `${hostWorktreePath}/`;
  return args.map((arg) => {
    if (arg === hostWorktreePath) return CONTAINER_REPO;
    if (arg.startsWith(prefix)) return `${CONTAINER_REPO}/${arg.slice(prefix.length)}`;
    return arg;
  });
}

export function volumeMounts(names: DockerNames, opts: { readonly repoReadonly?: boolean } = {}): string[] {
  return [
    '--mount', `type=volume,source=${names.repoVolume},target=${CONTAINER_WORK}${opts.repoReadonly ? ',readonly' : ''}`,
    '--mount', `type=volume,source=${names.dataVolume},target=${CONTAINER_DATA}`,
  ];
}

/** `--memory` + `--memory-reservation`; absent limits add no flags (the daemon default). */
export function memoryArgs(limit: string | undefined, reservation: string | undefined): string[] {
  return [...(limit ? ['--memory', limit] : []), ...(reservation ? ['--memory-reservation', reservation] : [])];
}

export interface InteractiveArgsInput {
  readonly names: DockerNames;
  readonly core: DockerRunnerCore;
  readonly user: LinuxUser | undefined;
  /** Host opencode v1 `auth.json`, mounted read-only over the data volume. */
  readonly authFile: string | undefined;
  readonly hostWorktreePath: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly ticketId?: number;
  /** Host evidence-bridge dir, mounted read-write (arch:AC-34). */
  readonly bridgeDir?: string;
  /** Resolved memory limits (arch:AC-33); absent = no memory flags. */
  readonly memory?: DockerMemoryLimits;
  /**
   * Remote (`mode: docker`): the env file on the remote host that carries the
   * launch env, mounted with `--env-file`. Absent on the local backend, whose
   * argv stays byte-identical (`envArgs`).
   */
  readonly envFile?: string;
}

/**
 * The node program the prelude runs inside the container. It MERGES the seed
 * over the container's existing store: the configured model moves to
 * `recent[0]`, what the user picked in the TUI stays after it, and `favorite` /
 * the other models' `variant` entries survive. It never touches anything
 * outside `$XDG_STATE_HOME/opencode/model.json`, and a failure is swallowed so
 * a broken store cannot block the launch.
 */
const OPENCODE2_MODEL_STATE_MERGE_JS = [
  'const fs=require("node:fs")',
  'const path=require("node:path")',
  'const f=path.join(process.env.XDG_STATE_HOME||"","opencode","model.json")',
  'let e={}',
  'try{e=JSON.parse(fs.readFileSync(f,"utf8"))}catch{}',
  `const s=JSON.parse(process.env.${KARST_OPENCODE2_MODEL_STATE_ENV}||"{}")`,
  'const t=Array.isArray(s.recent)?s.recent[0]:null',
  'const keep=(Array.isArray(e.recent)?e.recent:[]).filter(r=>r&&r.providerID&&r.modelID&&(!t||r.providerID!==t.providerID||r.modelID!==t.modelID))',
  'const recent=(t?[t,...keep]:keep).slice(0,10)',
  'const favorite=Array.isArray(e.favorite)?e.favorite:[]',
  'const variant=Object.assign({},e.variant,s.variant)',
  'const key=t?t.providerID+"/"+t.modelID:null',
  // A launch with no effort clears a stale variant for that model, exactly like
  // the host writer: the TUI must not reuse last launch effort.
  'if(key&&(!s.variant||s.variant[key]===undefined))delete variant[key]',
  'fs.mkdirSync(path.dirname(f),{recursive:true})',
  'fs.writeFileSync(f,JSON.stringify({recent,favorite,variant}))',
].join(';');

/**
 * Runs before an opencode2 TUI launch when the adapter supplied a seed: merges
 * it into the container's own `model.json`, then execs the TUI. The seed is
 * CONTENT from the container env (never a host file in the agent-writable
 * bridge mount), so there is no host path for a sandbox to redirect.
 */
export const OPENCODE2_MODEL_STATE_PRELUDE =
  'if [ -n "$' + KARST_OPENCODE2_MODEL_STATE_ENV + '" ]; then ' +
  `node -e '${OPENCODE2_MODEL_STATE_MERGE_JS}' >/dev/null 2>&1 || :; fi; exec "$@"`;

/**
 * The interactive `docker run`. Only the ticket network (internal, the proxy
 * its one way out), the two named volumes and the optional read-only auth
 * file. Never `--privileged`, never the docker socket, never a host worktree
 * or `.git` mount (clone mode removes ST2B blocker 1).
 */
export function interactiveRunArgs(input: InteractiveArgsInput): string[] {
  const auth = input.authFile
    ? ['--mount', bindMount(input.authFile, `${CONTAINER_DATA}/auth.json`, true)]
    : [];
  if (input.bridgeDir !== undefined && input.ticketId === undefined) {
    throw new Error('karst: a bridge mount needs a ticketId');
  }
  const bridge =
    input.bridgeDir !== undefined
      ? ['--mount', bindMount(input.bridgeDir, `${SANDBOX_BRIDGE_MOUNT_ROOT}/${input.ticketId}`, false)]
      : [];
  const gemini =
    (input.core === 'antigravity' || input.core === 'agy') && input.bridgeDir !== undefined
      ? ['--mount', bindMount(join(input.bridgeDir, 'antigravity', 'gemini'), `${CONTAINER_HOME}/.gemini`, false)]
      : [];
  const command = rewritePaths(input.args, input.hostWorktreePath);
  // T1005: opencode2's TUI has no `--model`; merge the configured model into
  // its recent-model store first when the adapter supplied one (only present
  // for a sandbox with a model).
  const launch =
    input.core === 'opencode2' && input.env[KARST_OPENCODE2_MODEL_STATE_ENV] !== undefined
      ? ['sh', '-c', OPENCODE2_MODEL_STATE_PRELUDE, 'karst-opencode2', containerBinary(input.core), ...command]
      : [containerBinary(input.core), ...command];
  return [
    'run', '--interactive', '--tty', '--rm', ...REAPER, '--name', input.names.container,
    '--network', input.names.network, ...HARDENING,
    ...memoryArgs(input.memory?.interactiveMemory, input.memory?.interactiveReservation),
    ...volumeMounts(input.names), ...auth, ...bridge, ...gemini, ...userArgs(input.user),
    ...(input.envFile !== undefined ? envFileArgs(input.env, input.envFile, input.core) : envArgs(input.env, input.core)),
    '--workdir', CONTAINER_REPO,
    OPENCODE_IMAGE, ...launch,
  ];
}

const RUN_ID = /^[a-z0-9]{1,32}$/;
/** Records the process id so an abort can kill it: a dead `docker exec` client does not. */
const PID_SCRIPT = 'echo $$ > "/tmp/karst-run-$1.pid"; shift; exec "$@"';
const KILL_SCRIPT = 'f="/tmp/karst-run-$1.pid"; [ -f "$f" ] && kill -KILL "$(cat "$f")" 2>/dev/null; rm -f "$f"';

function checkRunId(runId: string): string {
  if (!RUN_ID.test(runId)) throw new Error(`docker exec: unsafe run id ${JSON.stringify(runId)}`);
  return runId;
}

/** Headless: `docker exec` into the ticket's container; the command is argv, the script fixed. */
export function headlessExecArgs(
  container: string,
  runId: string,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  /** Remote: the env file the remote docker client reads (`--env-file`); absent on the local backend. */
  envFile?: string,
): string[] {
  // Only karst-made, non-secret values (a container path) ride here as `K=V`.
  const envFlags = Object.entries(withoutHostAccountDirs(env)).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  if (envFile !== undefined) envFlags.push('--env-file', checkEnvFile(envFile));
  return [
    'exec', '--interactive', ...envFlags, '--workdir', CONTAINER_REPO, container,
    'sh', '-c', PID_SCRIPT, 'karst-run', checkRunId(runId), command, ...args,
  ];
}

/**
 * The run id of the pid file that `headlessExecArgs` records (`/tmp/karst-run-<id>.pid`),
 * read back from its argv; undefined for any other argv (a one-shot gate container).
 */
export function headlessExecRunId(args: readonly string[]): string | undefined {
  const at = args.indexOf(PID_SCRIPT);
  if (args[at - 1] !== '-c' || args[at + 1] !== 'karst-run') return undefined;
  const runId = args[at + 2];
  return runId !== undefined && RUN_ID.test(runId) ? runId : undefined;
}

/** An interactive login shell in the ticket's running container, in the clone; the container's network policy applies. */
export function shellExecArgs(container: string): string[] {
  return ['exec', '--interactive', '--tty', '--workdir', CONTAINER_REPO, container, 'sh', '-l'];
}

export function headlessKillArgs(container: string, runId: string): string[] {
  return ['exec', container, 'sh', '-c', KILL_SCRIPT, 'karst-kill', checkRunId(runId)];
}

/**
 * A one-shot gate container for when the interactive one (`--rm`) is gone: the
 * same internal network, hardening, volumes and uid, so the gate still sees
 * the clone and still has only the proxy as a way out.
 */
export function gateRunArgs(
  names: DockerNames,
  user: LinuxUser | undefined,
  runName: string,
  command: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  memory?: DockerMemoryLimits,
  /** Remote: the env file the remote docker client reads (`--env-file`); absent on the local backend. */
  envFile?: string,
): string[] {
  const envFlags = Object.entries(withoutHostAccountDirs(env)).flatMap(([k, v]) => ['--env', `${k}=${v}`]);
  if (envFile !== undefined) envFlags.push('--env-file', checkEnvFile(envFile));
  return [
    'run', '--rm', ...REAPER, '--name', runName, '--network', names.network, ...HARDENING,
    ...memoryArgs(memory?.gateMemory, memory?.gateReservation),
    ...volumeMounts(names), ...userArgs(user),
    ...envFlags, ...PROXY_ENV.flatMap((e) => ['--env', e]), '--workdir', CONTAINER_REPO,
    OPENCODE_IMAGE, command, ...args,
  ];
}

/** Name of the detached service container; it outlives the interactive `--rm` one. */
export function serviceContainerName(names: DockerNames): string {
  return `${names.container}-svc`;
}

/**
 * A detached, hardened container on the clone volume for UAT services when the
 * interactive container is gone. Same network (aliased as the interactive
 * container, which is what the port relays target), hardening, volumes and uid.
 */
export function serviceRunArgs(names: DockerNames, user: LinuxUser | undefined): string[] {
  return [
    'run', '-d', ...REAPER, '--name', serviceContainerName(names), '--network', names.network,
    '--network-alias', names.container, ...HARDENING,
    ...volumeMounts(names), ...userArgs(user),
    ...PROXY_ENV.flatMap((e) => ['--env', e]), '--workdir', CONTAINER_REPO,
    OPENCODE_IMAGE, 'sleep', 'infinity',
  ];
}
