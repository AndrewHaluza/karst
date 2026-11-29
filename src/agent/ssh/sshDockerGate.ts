import type { RemoteDef } from '../../manifest/types.js';
import type { GateOutputChunk, GateProcessRunner, ProcessOutcome, RunProcessOptions } from '../../workflow/gates/run.js';
import { DOCKER_BIN } from '../docker/dockerPreflight.js';
import { headlessExecRunId } from '../docker/dockerRunArgs.js';
import { dockerRemoteCommand } from './sshDockerProcess.js';
import { assertRunId, GATE_RUN_ID_RE, readExitScript, verdictFromExitFile, verdictFromStderr } from './sshGateScript.js';
import type { SshGateRegistry } from './sshGateRegistry.js';
import { dropKillPending, hasKillPending, readSshPending } from './sshPending.js';
import { sshArgv, type SshProcess } from './sshProcess.js';
import { confirmRecord } from './sshRunGate.js';
import { sshQuote } from './sshQuote.js';

/**
 * `runGate` of the ssh docker runner (D822, edit 10; `@arch:STAGEMACH`).
 *
 * `createDockerSessionRunner` calls its `gateProcess` with `docker exec …` (or a
 * one-shot `docker run …`) and expects the verdict as a process exit. In this
 * mode that docker client runs on the REMOTE, so the gate is one ssh command
 * whose remote script is:
 *
 * 1. run the docker argv (the container work happens on the remote daemon);
 * 2. record `<runId>:<rc>` in `<ws>/gates/<runId>.exit` (mode 0600, OUTSIDE the
 *    container: no `<ws>/gates` bind mount ever reaches it);
 * 3. print `KARST_GATE_EXIT=<runId>:<rc>` on stderr as the fallback;
 * 4. exit with the docker client's rc.
 *
 * The verdict is read back with a second ssh call — exactly the D555 rule
 * (`sshGateScript.ts`): only a record that the local ssh exit confirms counts
 * (`confirmRecord`), so a process the gate leaves behind cannot forge one, and
 * a transport drop (255 with no record) is no verdict at all.
 *
 * For a genuine exit 255 WITH more than 1 MiB of gate output, the bounded
 * `output` keeps only the head, so the stderr marker is captured from a
 * bounded 64 KiB tail of the live stream instead (`onOutput`).
 */

/** The stderr tail kept for the marker fallback (the bounded `output` keeps only the head). */
const STDERR_TAIL_BYTES = 64 * 1024;

/** The bound for the small remote reads (the exit file). */
const SMALL_STDOUT_BYTES = 4 * 1024;

/** The bound of the exit-file read; it is one short remote command. */
const READ_TIMEOUT_MS = 60_000;

export interface SshDockerGateContext {
  readonly ssh: SshProcess;
  /** The ssh executable the host gate boundary spawns; `SSH_BIN` in production. */
  readonly sshBin: string;
  readonly remote: RemoteDef;
  /** The manifest name of the remote; every reason names it (`ssh <name>: …`). */
  readonly remoteName: string;
  readonly controlDir: string;
  /** `<remoteDir>/<name>`: the gate records live in `<workspace>/gates`. */
  readonly workspace: string;
  /** The host worktree the ssh client runs in (a cwd for the local process only). */
  readonly hostWorktreePath: string;
  /** The ticket's container: the retry kill of a pending abort runs INSIDE it (D830, part C). */
  readonly container?: string;
  /** The per-window gate registry: the retry never kills a live run id (D830, part C). */
  readonly registry?: SshGateRegistry;
  /** `<remote>/<name>` (`sshGateKey`): the kill-pending mark's key. */
  readonly registryKey?: string;
  /** `<globalStorage>`: the dir of `ssh-pending.json`; absent = no kill-pending record. */
  readonly pendingDir?: string;
  /** Host-made hex run id; also the exit-file name. */
  readonly newRunId: () => string;
  /** The host gate boundary (default `runProcess`). */
  readonly gateProcess: GateProcessRunner;
  readonly warn?: (message: string) => void;
  readonly debug?: (message: string) => void;
}

/** The remote script of one docker gate: the docker argv, then the two records. */
export function sshDockerGateScript(workspace: string, runId: string, dockerArgs: readonly string[]): string {
  const gates = `${workspace}/gates`;
  const exitFile = `${gates}/${runId}.exit`;
  return [
    '# karst-ssh-docker-gate',
    `mkdir -p -m 700 ${sshQuote(gates)}`,
    dockerRemoteCommand(dockerArgs),
    'rc=$?',
    `(umask 077; printf '%s:%s\\n' ${sshQuote(runId)} "$rc" > ${sshQuote(exitFile)})`,
    `printf '\\nKARST_GATE_EXIT=%s:%s\\n' ${sshQuote(runId)} "$rc" >&2`,
    'exit $rc',
  ].join('\n');
}

function lastLine(text: string): string {
  const line = text.trim().split('\n').filter((l) => l.trim() !== '').at(-1);
  return line === undefined ? '' : line.slice(0, 300);
}

/** Keeps the end of the stderr stream; a line split across chunks stays whole. */
function stderrTail(): { readonly push: (chunk: GateOutputChunk) => void; readonly text: () => string } {
  let tail = '';
  return {
    push: (chunk) => {
      if (chunk.stream !== 'stderr') return;
      tail += chunk.text;
      if (tail.length > STDERR_TAIL_BYTES) tail = tail.slice(tail.length - STDERR_TAIL_BYTES);
    },
    text: () => tail,
  };
}

/** The 60 s bound of the kill-pending retry (it is one `docker exec` inside the container). */
const KILL_RETRY_TIMEOUT_MS = 60_000;

/** Seconds the retry waits for a KILLed gate pid to go before it reports a failure. */
const KILL_RETRY_SETTLE_SECONDS = 5;

/**
 * D830, part C: the in-container retry of a gate kill that failed during a
 * pause/stop. The abort kill is `docker exec … karst-kill` on the pid file of
 * ONE run; that pid file stays when the kill never reached the container, so
 * the retry walks every recorded gate pid file of the container and KILLs the
 * ones this window does not know are live (the other lane of the same ticket).
 * It is the same kill the abort would have run, by the pid the gate recorded,
 * and it exits 1 when a pid is still alive, so the caller refuses the gate.
 * Known risk: the script has no owner check. If a stale pid file names a pid
 * that the container later gave to another process, the retry KILLs that
 * process. This needs the container pid counter to wrap, so the chance is low.
 */
export function dockerKillRetryScript(liveRunIds: readonly string[], settleSeconds = KILL_RETRY_SETTLE_SECONDS): string {
  const live = liveRunIds.map(assertRunId);
  if (!Number.isInteger(settleSeconds) || settleSeconds < 0) throw new Error(`ssh docker gate: invalid settle ${String(settleSeconds)}`);
  return [
    '# karst-ssh-docker-kill-retry',
    live.length === 0 ? 'set --' : `set -- ${live.map(sshQuote).join(' ')}`,
    'alive() { [ -f "$f" ] && kill -0 "$p" 2>/dev/null; }',
    "failed=''",
    'for f in /tmp/karst-run-*.pid; do',
    '  [ -f "$f" ] || continue',
    '  id=${f##*/karst-run-}; id=${id%.pid}',
    `  case "$id" in ''|*[!0-9a-z]*) continue ;; esac`,
    '  skip=0; for l in "$@"; do [ "$l" = "$id" ] && skip=1; done',
    '  [ "$skip" = 1 ] && continue',
    '  p=$(cat -- "$f" 2>/dev/null)',
    `  case "$p" in ''|*[!0-9]*) p='' ;; esac`,
    '  if [ -n "$p" ] && [ "$p" -le 1 ]; then p=\'\'; fi',
    '  if [ -n "$p" ]; then',
    '    kill -KILL "$p" 2>/dev/null',
    `    i=0; while alive && [ "$i" -lt ${String(settleSeconds)} ]; do sleep 1; i=$((i+1)); done`,
    '    if alive; then failed="$id"; continue; fi',
    '  fi',
    '  rm -f -- "$f"',
    'done',
    `if [ -n "$failed" ]; then echo ${sshQuote('ssh docker gate: an earlier gate process is still alive after KILL')} >&2; exit 1; fi`,
    'exit 0',
  ].join('\n');
}

/** The remote's words for "the container that held the gate is gone": nothing of it survives. */
const CONTAINER_GONE = /no such container|is not running|no such object/i;

/**
 * D830, part C: before a docker gate starts, retry the kill a failed abort left
 * pending for this `<remote>/<name>`. A transport failure, or a retry that
 * cannot kill, refuses the gate with `earlier gate may still run`; a container
 * that is gone, or a retry that killed everything, drops the mark and the gate
 * runs. Trust is upstream (the runner only exists after `isRemoteTrusted`).
 */
async function retryKillPending(ctx: SshDockerGateContext): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const dir = ctx.pendingDir;
  const key = ctx.registryKey;
  if (dir === undefined || key === undefined || ctx.container === undefined) return { ok: true };
  if (!hasKillPending(readSshPending(dir, ctx.warn), key)) return { ok: true };
  const live = [...(ctx.registry?.live(key) ?? [])];
  const script = dockerKillRetryScript(live);
  ctx.debug?.(`[ssh ${ctx.remoteName}] retrying the pending gate kill of ${key}`);
  const out = await ctx.ssh
    .run(sshArgv(ctx.remote, ctx.controlDir, dockerRemoteCommand(['exec', ctx.container, 'sh', '-c', script, 'karst-kill-retry', ...live])), {
      maxStdoutBytes: SMALL_STDOUT_BYTES,
      signal: AbortSignal.timeout(KILL_RETRY_TIMEOUT_MS),
    })
    .catch((err: unknown) => ({ code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err), transport: true as const }));
  if (out.transport === true) return { ok: false, reason: `ssh remote ${ctx.remoteName}: earlier gate may still run` };
  if (out.code !== 0 && !CONTAINER_GONE.test(out.stderr)) {
    ctx.debug?.(`[ssh ${ctx.remoteName}] pending gate kill retry failed (exit ${String(out.code)}): ${lastLine(out.stderr)}`);
    return { ok: false, reason: `ssh remote ${ctx.remoteName}: earlier gate may still run` };
  }
  await dropKillPending(dir, key, ctx.warn);
  return { ok: true };
}

type Verdict = { readonly ok: true; readonly code: number } | { readonly ok: false; readonly reason: string };

/**
 * The verdict after the local ssh client finished: the exit file first, the
 * stderr marker only when it is missing or unreadable; each checked against the
 * local exit code.
 */
async function readVerdict(ctx: SshDockerGateContext, runId: string, localCode: number, stderr: string): Promise<Verdict> {
  const read = await ctx.ssh
    .run(sshArgv(ctx.remote, ctx.controlDir, readExitScript(ctx.workspace, runId)), {
      maxStdoutBytes: SMALL_STDOUT_BYTES,
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    })
    .catch(() => undefined);
  if (read !== undefined && read.transport !== true && read.code === 0) {
    const fromFile = verdictFromExitFile(read.stdout, runId);
    if (fromFile !== undefined) return confirmRecord(ctx.remoteName, fromFile, localCode);
    ctx.debug?.(`[ssh ${ctx.remoteName}] docker gate ${runId}: exit file unreadable, using the stderr marker`);
  }
  const fromStderr = verdictFromStderr(stderr, runId);
  if (fromStderr !== undefined) return confirmRecord(ctx.remoteName, fromStderr, localCode);
  const tail = lastLine(stderr);
  if (localCode === 255) {
    return { ok: false, reason: `ssh transport failed${tail === '' ? '' : `: ${tail}`}` };
  }
  return {
    ok: false,
    reason: `ssh ${ctx.remoteName}: the docker gate left no exit record (ssh exit ${String(localCode)})${tail === '' ? '' : `: ${tail}`}`,
  };
}

export function sshDockerGateProcess(ctx: SshDockerGateContext): GateProcessRunner {
  return async (command, args, cwd, gateOpts?: RunProcessOptions): Promise<ProcessOutcome> => {
    if (command !== DOCKER_BIN) {
      return { kind: 'spawnFailed', message: `ssh docker gate: refusing non-docker command ${JSON.stringify(command)}`, output: '' };
    }
    const retry = await retryKillPending(ctx);
    if (!retry.ok) return { kind: 'spawnFailed', message: retry.reason, output: '' };
    const runId = assertRunId(ctx.newRunId());
    const script = sshDockerGateScript(ctx.workspace, runId, args);
    const tail = stderrTail();
    const callerOutput = gateOpts?.onOutput;
    const opts: RunProcessOptions = {
      ...gateOpts,
      onOutput: (chunk) => {
        tail.push(chunk);
        callerOutput?.(chunk);
      },
    };
    // The retry skips a pid file by its id: that is the id `headlessExecArgs` recorded
    // (minted by the docker runner), not this gate's own exit-file id. Register both;
    // an id the retry script would refuse (not hex) is left out, so the retry never throws.
    const pidId = headlessExecRunId(args);
    const live = pidId !== undefined && GATE_RUN_ID_RE.test(pidId) ? [runId, pidId] : [runId];
    if (ctx.registry !== undefined && ctx.registryKey !== undefined) for (const id of live) ctx.registry.add(ctx.registryKey, id);
    try {
      const outcome = await ctx.gateProcess(ctx.sshBin, sshArgv(ctx.remote, ctx.controlDir, script), ctx.hostWorktreePath, opts);
      // A timeout or an abort already killed the in-container process through
      // `createDockerSessionRunner` (`opts.proc` is `sshDockerProcess`); there is
      // no verdict to read.
      if (outcome.kind !== 'completed') return outcome;
      const verdict = await readVerdict(ctx, runId, outcome.exitCode, tail.text());
      if (!verdict.ok) {
        return {
          kind: 'spawnFailed',
          message: verdict.reason,
          output: outcome.output,
          ...(outcome.stdout !== undefined ? { stdout: outcome.stdout } : {}),
          ...(outcome.waitMs !== undefined ? { waitMs: outcome.waitMs } : {}),
        };
      }
      return { ...outcome, exitCode: verdict.code };
    } finally {
      if (ctx.registry !== undefined && ctx.registryKey !== undefined) for (const id of live) ctx.registry.remove(ctx.registryKey, id);
    }
  };
}
