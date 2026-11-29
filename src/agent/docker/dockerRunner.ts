import { randomBytes } from 'node:crypto';
import { autonomousLaunch } from '../autonomousLaunch.js';
import { runProcess } from '../../workflow/gates/run.js';
import { SHELL_NO_SANDBOX, SHELL_STOPPED } from '../sandboxShell.js';
import type { GateProcessRunner, PlacedInteractiveLaunch, RefreshOptions, SandboxProbe, SandboxTicketRef, SessionRunner } from '../sessionRunner.js';
import { EVIDENCE_DIR_ENV, SANDBOX_ENV } from '../sbx/sbxRunner.js';
import { disposeResult, disposeStep, type DisposeResult } from '../disposeResult.js';
import { listRelayPorts, publishRelay, removeAllRelays, unpublishRelay } from './dockerPorts.js';
import { withoutHostOnlyEnv } from '../cliEnv.js';
import { chownVolumes, ensureClone, ensureVolume, diffFromClone, fetchFromClone, OS_TEMP_DIRS, refreshClone, syncFromClone, type CloneContext, type StepResult, type TempDirs } from './dockerClone.js';
import { seedAgyAutonomousState, seedAgyCredentials, seedOpencode1Credentials, seedOpencode2Credentials } from './dockerCredentials.js';
import type { DockerCore, DockerRunnerCore } from './dockerImage.js';
import type { DockerNames } from './dockerNames.js';
import { detail, DOCKER_BIN } from './dockerPreflight.js';
import type { DockerProcess } from './dockerProcess.js';
import type { ProcessResult } from '../sbx/sbxProcess.js';
import {
  gateRunArgs,
  serviceRunArgs,
  serviceContainerName,
  headlessExecArgs,
  headlessKillArgs,
  shellExecArgs,
  interactiveRunArgs,
  type LinuxUser,
  rewritePaths,
} from './dockerRunArgs.js';
import type { DockerMemoryLimits } from './dockerMemory.js';
import { SETUP_BOUND_MS } from '../sandboxSetup.js';
import { deniedHostsFromLog, DOCKER_ALLOWLIST, haltProxySidecar, startProxySidecar, stopProxySidecar, type SidecarSpec } from './proxySidecar.js';

export interface DockerRunnerOptions {
  readonly proc: DockerProcess;
  readonly core: DockerRunnerCore;
  readonly names: DockerNames;
  readonly user: LinuxUser | undefined;
  /** opencode v1 only: the host `auth.json`, mounted read-only. */
  readonly authFile?: string;
  readonly temp?: TempDirs;
  readonly newRunId?: () => string;
  readonly now?: () => number;
  /** The host gate boundary `runGate` wraps (default `runProcess`). */
  readonly gateProcess?: GateProcessRunner;
  /** Agent-visible evidence dir (the bridge mount), exported to gates as `KARST_EVIDENCE_DIR`. */
  readonly evidenceDir?: string;
  /** What a setup window needs to recreate the proxy: its bundled script and the baseline host ports. */
  /** Resolved container memory limits; absent = no memory flags. */
  readonly memory?: DockerMemoryLimits;
  readonly proxy?: { readonly script: string; readonly hostPorts?: readonly number[] };
  /** Remote (`mode: docker`): where the proxy bundle and the bridge dir live on that host. Absent = local docker. */
  readonly mountRoot?: DockerMountRoot;
  /** Remote: the env file `interactiveRunArgs` passes as `--env-file` instead of by-name `--env` flags. */
  readonly envFile?: string;
  /**
   * Called with the result of the in-container gate kill (abort and end of run).
   * The ssh backend records a FAILED one as kill-pending (D830, part C): the
   * next gate retries it before it starts. Absent: nothing is recorded.
   */
  readonly onGateKill?: (result: ProcessResult, runId: string) => void | Promise<void>;
}

/**
 * Where a REMOTE docker launch mounts from (`mode: docker`, `@arch:AC-39`).
 * Both values are paths on the remote host, never on this one: a local path
 * would silently point at a directory that does not exist there. Absent on the
 * local backend, whose argv stays byte-identical.
 */
export interface DockerMountRoot {
  /** Remote assets dir: `allowlist-proxy.mjs` lives here (uploaded once per image revision). */
  readonly assetsDir?: string;
  /** Remote bridge dir: bind-mounted at `/karst-bridge/<ticketId>`, same target as local. */
  readonly bridgeDir?: string;
}

/** The proxy bundle's path: the remote assets dir when set, else the host bundle. */
function proxyScriptPath(assetsDir: string | undefined, fallback: string): string {
  return assetsDir ? `${assetsDir.replace(/\/$/, '')}/allowlist-proxy.mjs` : fallback;
}

/**
 * The plain-docker runner (arch:AC-33, opencode + opencode2). Clone mode: the
 * agent works in a clone on a named volume, behind an `--internal` network
 * whose only exit is the allowlist proxy. Interactive = `docker run -it`,
 * headless = `docker exec` into that container. Never `--privileged`, never
 * the docker socket, argv arrays only, async spawns only.
 */
/** Past the setup bound, a setup window that never closed expires: a later one-shot gate resets the proxy (arch:AC-47). */
export const SETUP_WINDOW_GRACE_MS = 60_000;

export function createDockerSessionRunner(opts: DockerRunnerOptions): SessionRunner {
  const now = opts.now ?? Date.now;
  const newRunId = opts.newRunId ?? (() => randomBytes(8).toString('hex'));
  const ctx: CloneContext = { proc: opts.proc, names: opts.names, user: opts.user, temp: opts.temp ?? OS_TEMP_DIRS };
  const gateProcess = opts.gateProcess ?? runProcess;
  const gateEnv: Record<string, string> = { [SANDBOX_ENV]: '1', ...(opts.evidenceDir ? { [EVIDENCE_DIR_ENV]: opts.evidenceDir } : {}) };
  const proxySpec = (proxy: { readonly script: string; readonly hostPorts?: readonly number[] }): SidecarSpec => ({
    proxy: opts.names.proxy, network: opts.names.network,
    scriptPath: proxyScriptPath(opts.mountRoot?.assetsDir, proxy.script),
    ...(proxy.hostPorts ? { hostPorts: proxy.hostPorts } : {}),
  });
  /** Runs `body` with a recorded in-container pid, killed on abort and when the run ends. */
  const execTracked = async <T>(signal: AbortSignal | undefined, body: (runId: string) => Promise<T>): Promise<T> => {
    const runId = newRunId();
    const kill = async (): Promise<void> => {
      const result = await opts.proc.run(DOCKER_BIN, headlessKillArgs(opts.names.container, runId));
      // D830 part C: the caller may have to record a failed kill for the next gate.
      await opts.onGateKill?.(result, runId);
    };
    const onAbort = () => void kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await body(runId);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await kill();
    }
  };
  return {
    kind: 'docker',
    enforcesSandbox: true,
    autonomous: autonomousLaunch(opts.core, { enforcesSandbox: true }).autonomous,
    placeInteractive: (spec): PlacedInteractiveLaunch => {
      // The allow-all opencode config rides the docker client's env (by name),
      // so it reaches only the container (arch:AC-31, arch:AC-33).
      const launch = autonomousLaunch(opts.core, { enforcesSandbox: true });
      const env = launch.env(withoutHostOnlyEnv(spec.env));
      return {
        cwd: spec.hostWorktreePath,
        shellPath: DOCKER_BIN,
        shellArgs: interactiveRunArgs({
          names: opts.names, core: opts.core, user: opts.user, authFile: opts.authFile,
          hostWorktreePath: spec.hostWorktreePath, args: [...launch.args, ...spec.args], env,
          ticketId: spec.ticketId, bridgeDir: opts.mountRoot?.bridgeDir ?? spec.bridgeDir,
          ...(opts.memory ? { memory: opts.memory } : {}),
          ...(opts.envFile !== undefined ? { envFile: opts.envFile } : {}),
        }),
        env,
      };
    },
    bridgeRunDir: (paths) => paths.runDir,
    // Killing the `docker exec` client leaves the process running in the
    // container; an abort also kills it there, by its recorded pid. A timeout
    // inside the spawn kills only the client too, so the kill (a no-op once the
    // process exited; it also drops the pid file) always runs when the run ends.
    runGate: async (command, args, cwd, gateOpts) => {
      const execTarget = (await containerRunning(opts.proc, opts.names.container))
        ? opts.names.container
        : (await containerRunning(opts.proc, serviceContainerName(opts.names))) ? serviceContainerName(opts.names) : null;
      if (execTarget) {
        return execTracked(gateOpts?.signal, (runId) =>
          gateProcess(DOCKER_BIN, headlessExecArgs(execTarget, runId, command, rewritePaths(args, cwd), gateEnv, gateOpts?.envFile), cwd, gateOpts));
      }
      // The interactive container is `--rm`: once its terminal closed, a gate
      // runs in a one-shot container on the same clone, removed by name.
      // The proxy is stopped when the session ends: bring it back for the gate's network.
      if (opts.proxy) {
        // `keepWindow`: a running setup-window proxy (opened by another runner object) stays; only a stopped one restarts.
        await startProxySidecar(opts.proc, proxySpec(opts.proxy), { keepWindow: true, now });
      }
      const runName = `${opts.names.container}-gate-${newRunId()}`;
      const remove = () => opts.proc.run(DOCKER_BIN, ['rm', '--force', runName]);
      const onAbort = () => void remove();
      gateOpts?.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        return await gateProcess(DOCKER_BIN, gateRunArgs(opts.names, opts.user, runName, command, rewritePaths(args, cwd), gateEnv, opts.memory, gateOpts?.envFile), cwd, gateOpts);
      } finally {
        gateOpts?.signal?.removeEventListener('abort', onAbort);
        await remove();
      }
    },
    // ALLOW is a create-time env: opening and closing recreate the proxy (the caller only does so with an idle agent).
    windowNeedsIdle: true,
    setupWindow: async (hosts) => {
      if (!opts.proxy) return { ok: false, reason: 'docker: no proxy script to recreate the allowlist proxy with' };
      const spec = proxySpec(opts.proxy);
      const since = new Date().toISOString();
      const allow = [...DOCKER_ALLOWLIST, ...hosts.map((h) => h.replace(/^\*\./, ''))];
      const opened = await startProxySidecar(opts.proc, { ...spec, allow, windowUntil: now() + SETUP_BOUND_MS + SETUP_WINDOW_GRACE_MS });
      // A failed open may leave a half-built proxy: put the baseline back before reporting.
      if (!opened.ok) { await startProxySidecar(opts.proc, spec); return opened; }
      const deniedHosts = async (): Promise<string[]> => {
        try {
          const logs = await opts.proc.run(DOCKER_BIN, ['logs', '--since', since, opts.names.proxy]);
          return logs.code === 0 ? deniedHostsFromLog(`${logs.stdout}\n${logs.stderr}`) : [];
        } catch {
          return [];
        }
      };
      const close = async (): Promise<void> => {
        const restored = await startProxySidecar(opts.proc, spec);
        // The caller logs a rejected close; the expiry label bounds how long a window that stays open lasts.
        if (!restored.ok) throw new Error(`could not close the setup network window: ${restored.reason}`);
      };
      return { ok: true, close, deniedHosts };
    },
    canHostServices: async () => {
      if (await containerRunning(opts.proc, opts.names.container)) return true;
      if (await containerRunning(opts.proc, serviceContainerName(opts.names))) return true;
      await opts.proc.run(DOCKER_BIN, ['rm', '--force', serviceContainerName(opts.names)]);
      return (await opts.proc.run(DOCKER_BIN, serviceRunArgs(opts.names, opts.user))).code === 0;
    },
    // The clone volume is the sandbox: it outlives the interactive container.
    hasSandbox: async () => (await probeVolume(opts.proc, opts.names.repoVolume)).state === 'present',
    probeSandbox: () => probeVolume(opts.proc, opts.names.repoVolume),
    shellCommand: async () => {
      const probe = await probeVolume(opts.proc, opts.names.repoVolume);
      if (probe.state === 'unknown') return { ok: false, reason: probe.reason };
      if (probe.state === 'absent') return { ok: false, reason: SHELL_NO_SANDBOX };
      if (!(await containerRunning(opts.proc, opts.names.container))) return { ok: false, reason: SHELL_STOPPED };
      return { ok: true, cmd: DOCKER_BIN, args: shellExecArgs(opts.names.container) };
    },
    publishPort: (m) => publishRelay(opts.proc, opts.names, m),
    unpublishPort: (m) => unpublishRelay(opts.proc, opts.names, m),
    listPorts: () => listRelayPorts(opts.proc, opts.names),
    sync: (ticket: SandboxTicketRef) => syncFromClone(ctx, ticket),
    fetchClone: (ticket: SandboxTicketRef) => fetchFromClone(ctx, ticket),
    diff: (ticket: SandboxTicketRef) => diffFromClone(ctx, ticket),
    refresh: (ticket: SandboxTicketRef, opts?: RefreshOptions) => refreshClone(ctx, ticket, opts),
    // Volumes survive a stop; the next open restarts the container.
    stop: async (): Promise<void> => {
      await opts.proc.run(DOCKER_BIN, ['stop', opts.names.container]);
      await haltProxySidecar(opts.proc, opts.names.proxy);
    },
    stopServices: async (): Promise<void> => {
      await opts.proc.run(DOCKER_BIN, ['rm', '--force', serviceContainerName(opts.names)]);
    },
    dispose: async (): Promise<DisposeResult> => {
      const n = opts.names;
      const steps = [
        disposeStep('container', await opts.proc.run(DOCKER_BIN, ['rm', '--force', n.container, serviceContainerName(n)])),
        await removeAllRelays(opts.proc, n),
        await stopProxySidecar(opts.proc, n.proxy),
        // Order matters: the network only goes once its containers are gone.
        disposeStep('network', await opts.proc.run(DOCKER_BIN, ['network', 'rm', n.network])),
        disposeStep('volumes', await opts.proc.run(DOCKER_BIN, ['volume', 'rm', '--force', n.repoVolume, n.dataVolume])),
      ];
      return disposeResult(steps);
    },
    /**
     * A backend result the launch discarded (a timed-out guard) may already have
     * started the proxy: it is the one object with egress, so it never outlives
     * the launch. The agent container does not exist yet (`placeInteractive`).
     */
    abortLaunch: async (): Promise<void> => {
      if (opts.proxy) await stopProxySidecar(opts.proc, opts.names.proxy);
    },
  };
}

/** `docker volume inspect`: only docker's own "No such volume" is absent; a missing CLI or a down daemon is unknown. */
async function probeVolume(proc: DockerProcess, volume: string): Promise<SandboxProbe> {
  const out = await proc.run(DOCKER_BIN, ['volume', 'inspect', volume]);
  // A transport failure (exit 255 on the ssh client) proves nothing about the
  // volume: its stderr may even echo "no such volume" from an unrelated layer.
  if (out.transport === true) {
    return { state: 'unknown', reason: `\`docker volume inspect\` did not reach the remote daemon: ${out.stderr.trim() || 'transport failed'}` };
  }
  if (out.code === 0) return { state: 'present' };
  if (out.code !== 127 && /no such volume/i.test(out.stderr)) return { state: 'absent' };
  return { state: 'unknown', reason: out.code === 127 ? `\`docker\` was not found on the PATH (${out.stderr.trim()})` : `\`docker volume inspect\` exited ${out.code}: ${out.stderr.trim()}` };
}

async function containerRunning(proc: DockerProcess, container: string): Promise<boolean> {
  const state = await proc.run(DOCKER_BIN, ['container', 'inspect', '--format', '{{.State.Running}}', container]);
  return state.code === 0 && state.stdout.trim() === 'true';
}

export interface PrepareInput {
  readonly proc: DockerProcess;
  readonly core: DockerRunnerCore;
  readonly names: DockerNames;
  readonly user: LinuxUser | undefined;
  readonly ticket: SandboxTicketRef;
  /** Host path of the bundled proxy script. */
  readonly proxyScript: string;
  /** opencode2 only: how to read the host's karst-isolated credential store. */
  readonly opencode2Host?: { readonly command: string; readonly env: Readonly<Record<string, string>> };
  readonly bridgeDir?: string;
  /** Account of the launch, for the antigravity credential seed (@arch:AC-55). */
  readonly account?: string;
  readonly temp?: TempDirs;
  readonly debug?: (message: string) => void;
  /** Baseline host ports the proxy lets the sandbox reach (arch:AC-32). */
  readonly hostPorts?: readonly number[];
  /**
   * Remote (`mode: docker`): the proxy bundle lives on that host, so a local
   * script path would mount nothing. Absent = local docker.
   */
  readonly mountRoot?: DockerMountRoot;
  /**
   * Remote: the clone is seeded by the caller (the D554 bundle transport runs
   * host git locally), because `ensureClone` bind-mounts a host temp dir a
   * remote daemon cannot see. Absent = `ensureClone` (local docker).
   */
  readonly seedClone?: (ticket: SandboxTicketRef) => Promise<StepResult>;
  /**
   * opencode v1 only: stream this host `auth.json` into the data volume instead
   * of expecting a bind mount (a remote container must never bind a host path).
   */
  readonly opencode1HostAuthFile?: string;
}

async function ensureNetwork(proc: DockerProcess, network: string): Promise<StepResult> {
  if ((await proc.run(DOCKER_BIN, ['network', 'inspect', network])).code === 0) return { ok: true };
  const made = await proc.run(DOCKER_BIN, ['network', 'create', '--internal', network]);
  return made.code === 0 ? { ok: true } : { ok: false, reason: `docker network create ${network} failed: ${detail(made)}` };
}

/**
 * Everything a launch needs before its terminal exists, idempotent per ticket:
 * internal network, both volumes (handed to the linux uid when new), proxy
 * sidecar, the branch clone, and — opencode2 — credentials. The first failure
 * is the reason; the caller then fails closed to the host (arch:AC-31).
 */
export async function prepareDockerSandbox(input: PrepareInput): Promise<StepResult> {
  const { proc, names } = input;
  const ctx: CloneContext = { proc, names, user: input.user, temp: input.temp ?? OS_TEMP_DIRS };
  const network = await ensureNetwork(proc, names.network);
  if (!network.ok) return network;
  const repo = await ensureVolume(proc, names.repoVolume);
  if (!repo.ok) return repo;
  const data = await ensureVolume(proc, names.dataVolume);
  if (!data.ok) return data;
  // Every launch, not only on create: an interrupted first chown must be retried (idempotent).
  const owned = await chownVolumes(ctx);
  if (!owned.ok) return owned;
  // A session start during an open setup window keeps it (arch:AC-47); the window's expiry still bounds it.
  const proxy = await startProxySidecar(proc, {
    proxy: names.proxy, network: names.network,
    scriptPath: proxyScriptPath(input.mountRoot?.assetsDir, input.proxyScript),
    ...(input.hostPorts ? { hostPorts: input.hostPorts } : {}),
  }, { keepWindow: true });
  if (!proxy.ok) return proxy;
  const rest = await cloneAndSeed(input, ctx);
  // The proxy is the one object with egress: never leave it up for a ticket
  // that falls back to the host. Volumes stay, so a retry keeps sessions.
  if (!rest.ok) await stopProxySidecar(proc, names.proxy);
  return rest;
}

async function cloneAndSeed(input: PrepareInput, ctx: CloneContext): Promise<StepResult> {
  const { proc, names } = input;
  let clone: StepResult;
  try {
    clone = input.seedClone
      ? await input.seedClone(input.ticket)
      : await ensureClone(ctx, { hostWorktreePath: input.ticket.hostWorktreePath, branch: input.ticket.branch, ...(input.ticket.baseRef ? { baseRef: input.ticket.baseRef } : {}) });
  } catch (err) {
    clone = { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
  if (!clone.ok) return clone;
  if (input.core === 'opencode' && input.opencode1HostAuthFile !== undefined) {
    // The remote replacement for the local read-only `auth.json` bind mount.
    const seeded = await seedOpencode1Credentials({
      proc, names, user: input.user, hostAuthFile: input.opencode1HostAuthFile,
      ...(input.debug ? { debug: input.debug } : {}),
    });
    if (!seeded.ok) return seeded;
  }
  if (input.core === 'opencode2' && input.opencode2Host) {
    return seedOpencode2Credentials({
      proc, names, user: input.user,
      hostCommand: input.opencode2Host.command, hostEnv: input.opencode2Host.env,
      ...(input.debug ? { debug: input.debug } : {}),
    });
  }
  if ((input.core === 'antigravity' || input.core === 'agy') && input.bridgeDir) {
    const seedInput = { bridgeDir: input.bridgeDir, ...(input.account !== undefined ? { account: input.account } : {}), ...(input.debug ? { debug: input.debug } : {}) };
    const creds = await seedAgyCredentials(seedInput);
    if (!creds.ok) return creds;
    return seedAgyAutonomousState(seedInput);
  }
  return { ok: true };
}
