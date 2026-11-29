import type { RemoteDef } from '../../manifest/types.js';
import { isRemoteTrusted, readRemoteTrust } from '../../agent/ssh/remoteTrust.js';
import { sshControlDir } from '../../agent/ssh/sshControlDir.js';
import { SANDBOX_NAME_RE, sshProjectPrefix } from '../../agent/ssh/sshNames.js';
import { sshArgv, type SshProcess } from '../../agent/ssh/sshProcess.js';
import { sshQuote } from '../../agent/ssh/sshQuote.js';
import { HARDENED_FETCH_FLAGS, HOST_GIT_ENV, SANDBOX_BUNDLE_FILE, SSH_BUNDLE_STDOUT_MAX_BYTES } from '../../agent/ssh/sshCloneShared.js';
import { dropSshStray, readSshStrays, addSshStray, type SshStrayRecord } from '../../agent/ssh/sshStrays.js';
import { withXfer } from '../../agent/xfer.js';
import type { SbxProcess } from '../../agent/sbx/sbxProcess.js';
import type { SessionRunner } from '../../agent/sessionRunner.js';
import type { TicketPlacement } from '../../store/placement.js';
import type { SshRunnerDeps } from './sshRunnerFor.js';
import { sshRunnerFor } from './sshRunnerFor.js';
import { CANCEL, type Choose } from './sandboxLifecycleOps.js';
import type { Notify } from './notify.js';

/**
 * The return of a forgotten remote workspace (D830, edit 5d).
 *
 * A forgotten workspace is never deleted automatically (a short outage can hide
 * commits that never synced). When its remote is declared again, confirmed and
 * ANSWERS, karst shows ONE notification per ticket with the number of commits
 * that are not on the host, and the user chooses:
 * - `Sync to a branch`: fetch the clone into `refs/karst/forgotten/<ticketId>-<date>`
 *   and create `karst/forgotten/<ticketId>`; then offer `Delete`.
 * - `Delete`: a modal, the D555 guarded delete (which also ends the tmux session
 *   and removes the remote folder-trust entry), then drop the record.
 * - `Keep`: the record stays and is asked again on the next window open.
 *
 * An unreachable or undeclared remote keeps the record. `Delete` refuses while a
 * ticket placement still names the same `<remote>/<name>`: the name is
 * deterministic and `ensureSshClone` idempotent, so a launch could adopt it.
 */

export const SYNC_TO_BRANCH = 'Sync to a branch';
export const DELETE_REMOTE = 'Delete';
export const KEEP = 'Keep';
/** The modal confirm label (a bare `Delete` is too easy to hit on a warning). */
export const DELETE_REMOTE_WORKSPACE = 'Delete remote workspace';

/** Every remote call here is bounded: a hung VM never holds the window open. */
const STRAY_RETURN_TIMEOUT_MS = 20_000;
/** A bundle is the one call that may take longer (the same 120 s bound as a gate). */
const STRAY_BUNDLE_TIMEOUT_MS = 120_000;

export interface StrayReturnDeps {
  readonly projectRoot: string;
  /** The dir of `ssh-trust.json` and `ssh-strays.json` (globalStorage). */
  readonly trustDir: string;
  readonly remotes: () => Readonly<Record<string, RemoteDef>> | undefined;
  readonly installId: () => string | undefined;
  readonly ssh: SshProcess;
  /** Host git: the bundle fetch and the local branch. */
  readonly host: SbxProcess;
  readonly controlDir?: string;
  /** What `sshRunnerFor` needs for the guarded delete. */
  readonly sshRunnerDeps?: SshRunnerDeps;
  readonly choose: Choose;
  readonly notify: Notify;
  /** `<remote>/<name>` of every recorded ssh placement (`Delete` refuses those). */
  readonly liveWorkspaceNames: () => readonly string[];
  /** The ticket's host worktree, when its record still exists: where `karst/forgotten/<id>` lands. */
  readonly hostWorktreeOf: (ticketId: number) => string | undefined;
  readonly now?: () => number;
  readonly debug?: (message: string) => void;
}

function tail(text: string): string {
  // After the trim, the last line is never blank: no filter is needed.
  const trimmed = text.trim();
  return trimmed.slice(trimmed.lastIndexOf('\n') + 1).slice(0, 300);
}

function plural(n: number, one: string, many: string): string {
  return `${String(n)} ${n === 1 ? one : many}`;
}

function commits(n: number): string {
  return plural(n, 'commit', 'commits');
}

/** The name segment of a `<remoteDir>/<name>` record; undefined when it is not a sandbox name. */
export function strayName(record: Pick<SshStrayRecord, 'path'>): string | undefined {
  const trimmed = record.path.replace(/\/+$/, '');
  const name = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return SANDBOX_NAME_RE.test(name) ? name : undefined;
}

/** The core segment of a sandbox name (`karst-<hash8>-<ticketId>-<core>`); the runner refuses an unknown one. */
function coreOf(name: string): string {
  return name.slice(name.lastIndexOf('-') + 1);
}

/** The remote answer is what gates the notification: `undefined` = unreachable, not "no commits". */
async function remoteCommitCount(deps: StrayReturnDeps, def: RemoteDef, path: string): Promise<number | undefined> {
  const controlDir = deps.controlDir ?? sshControlDir();
  const repo = `${path.replace(/\/+$/, '')}/repo`;
  const script = `# karst-forget-return-count\ngit -C ${sshQuote(repo)} rev-list --count HEAD --not ${sshQuote('--glob=refs/karst/base/*')} 2>/dev/null`;
  try {
    const out = await deps.ssh.run(sshArgv(def, controlDir, script), { maxStdoutBytes: 1024, signal: AbortSignal.timeout(STRAY_RETURN_TIMEOUT_MS) });
    if (out.transport === true || out.code !== 0) return undefined;
    const n = Number(out.stdout); // Number() ignores the surrounding whitespace itself
    return Number.isInteger(n) && n >= 0 ? n : undefined;
  }
  // Stryker disable next-line BlockStatement: equivalent, an empty catch also resolves to undefined
  catch {
    return undefined;
  }
}

/** The recorded path, resolved against the current declaration when the forget could not name a dir (an undeclared remote). */
export function strayPath(def: RemoteDef, record: Pick<SshStrayRecord, 'path'>, name: string): string {
  return record.path.includes('/') ? record.path : `${def.remoteDir.replace(/\/+$/, '')}/${name}`;
}

/** `refs/karst/forgotten/<ticketId>-<date>`: the date makes two returns of one ticket distinct. */
export function forgottenRef(ticketId: number, nowMs: number): string {
  const date = new Date(nowMs).toISOString().slice(0, 10);
  return `refs/karst/forgotten/${String(ticketId)}-${date}`;
}

/** The local branch a `Sync to a branch` creates. */
export function forgottenBranch(ticketId: number): string {
  return `karst/forgotten/${String(ticketId)}`;
}

type Fetched = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Fetch the remote clone's HEAD into the forgotten ref and point the local branch at it. */
async function syncToBranch(deps: StrayReturnDeps, def: RemoteDef, record: SshStrayRecord, path: string): Promise<Fetched> {
  const hostRepo = deps.hostWorktreeOf(record.ticketId);
  if (hostRepo === undefined) return { ok: false, reason: 'the ticket has no host worktree to fetch the branch into' };
  const controlDir = deps.controlDir ?? sshControlDir();
  const repo = `${path.replace(/\/+$/, '')}/repo`;
  const script = `# karst-forget-return-bundle\ngit -C ${sshQuote(repo)} bundle create -q - HEAD`;
  const out = await deps.ssh.run(sshArgv(def, controlDir, script), {
    maxStdoutBytes: SSH_BUNDLE_STDOUT_MAX_BYTES,
    signal: AbortSignal.timeout(STRAY_BUNDLE_TIMEOUT_MS),
  });
  if (out.transport === true || out.code !== 0) {
    return { ok: false, reason: `ssh ${record.remote}: bundle failed${out.transport === true ? ' (transport)' : ` (exit ${String(out.code)})`}${tail(out.stderr) === '' ? '' : `: ${tail(out.stderr)}`}` };
  }
  const ref = forgottenRef(record.ticketId, (deps.now ?? Date.now)());
  const fetched = await withXfer(async (xfer) => {
    const path = await xfer.write(SANDBOX_BUNDLE_FILE, out.stdoutBuffer);
    return deps.host.run('git', ['-C', hostRepo, ...HARDENED_FETCH_FLAGS, 'fetch', '--no-tags', path, `HEAD:${ref}`], HOST_GIT_ENV);
  });
  if (fetched.code !== 0) return { ok: false, reason: `git fetch failed: ${tail(fetched.stderr) || tail(fetched.stdout)}` };
  const branch = forgottenBranch(record.ticketId);
  const created = await deps.host.run('git', ['-C', hostRepo, 'branch', '-f', branch, ref]);
  if (created.code !== 0) return { ok: false, reason: `git branch failed: ${tail(created.stderr) || tail(created.stdout)}` };
  return { ok: true };
}

/** The D555 guarded delete of the recorded workspace; it also kills the tmux session and drops the trust entry (part D). */
async function removeWorkspace(deps: StrayReturnDeps, record: SshStrayRecord, name: string): Promise<Fetched> {
  const placement: TicketPlacement = {
    backend: 'ssh', core: coreOf(name), sandboxName: `${record.remote}/${name}`, reason: null,
  };
  const runner: SessionRunner = sshRunnerFor(deps.sshRunnerDeps, placement, {
    ticketId: record.ticketId, projectRoot: deps.projectRoot,
    hostWorktreePath: deps.hostWorktreeOf(record.ticketId) ?? deps.projectRoot,
  });
  if (runner.dispose === undefined) return { ok: false, reason: `ssh remote ${record.remote}: no dispose for ${record.path}` };
  const result = await runner.dispose({ hostWorktreePath: deps.hostWorktreeOf(record.ticketId) ?? '', branch: '' });
  if (result.ok) return { ok: true };
  const detail = result.steps.filter((s) => s.status === 'failed').map((s) => s.stderr ?? s.step).join('; ');
  return { ok: false, reason: detail === '' ? 'the guarded delete failed' : detail };
}

/** `Delete` refuses while a ticket placement names the same `<remote>/<name>` (a launch could adopt it). */
function namedByPlacement(deps: StrayReturnDeps, record: SshStrayRecord, name: string): boolean {
  return deps.liveWorkspaceNames().includes(`${record.remote}/${name}`);
}

/**
 * Ask for the modal Delete and run it. Returns whether the record was dropped.
 * The record is dropped only after the guarded delete succeeds.
 */
async function deleteStray(deps: StrayReturnDeps, record: SshStrayRecord, name: string): Promise<boolean> {
  if (namedByPlacement(deps, record, name)) {
    deps.notify.warn(`The remote workspace ${record.path} is named by a ticket's ssh placement, so it was not deleted. Remove that placement first.`);
    return false;
  }
  const choice = await deps.choose(
    `Delete the remote workspace ${record.path} on '${record.remote}'?\nThis ends its tmux session and deletes the folder. Commits not on the host are lost.`,
    [DELETE_REMOTE_WORKSPACE, CANCEL],
  );
  if (choice !== DELETE_REMOTE_WORKSPACE) return false;
  const removal = await removeWorkspace(deps, record, name);
  if (!removal.ok) {
    deps.notify.warn(`The remote workspace ${record.path} was not deleted: ${removal.reason}`);
    return false;
  }
  await dropSshStray(deps.trustDir, record, deps.debug);
  deps.notify.info(`Deleted the remote workspace ${record.path} on '${record.remote}'.`);
  return true;
}

/** The notification seam: one info message with buttons, else the modal seam in a test that omits it. */
function notifyActions(deps: StrayReturnDeps, message: string, actions: readonly string[], ticketId: number): Promise<string | undefined> {
  return deps.notify.infoActions === undefined
    ? deps.choose(message, actions)
    : deps.notify.infoActions(message, actions, ticketId);
}

/**
 * The window-open return check: one notification per ticket whose forgotten
 * workspace came back. Returns how many workspaces were deleted. Never throws
 * for a remote problem: an unreachable or undeclared remote just keeps a record.
 */
export async function returningStraysOp(deps: StrayReturnDeps): Promise<number> {
  const remotes = deps.remotes() ?? {};
  const records = readSshStrays(deps.trustDir, deps.debug);
  if (records.length === 0) return 0;
  // The name hash is this install's; a record from another install is not ours to delete.
  const installId = deps.installId();
  if (installId === undefined) return 0;
  const prefix = `${sshProjectPrefix(deps.projectRoot, installId)}-`;
  const trust = readRemoteTrust(deps.trustDir, deps.debug);
  let deleted = 0;
  // ONE notification per ticket: a second record of the same ticket waits for the next open.
  const announced = new Set<number>();
  for (const record of records) {
    if (announced.has(record.ticketId)) continue;
    const def = remotes[record.remote];
    // An undeclared or unconfirmed remote gets NO ssh call and keeps its record.
    if (def === undefined || !isRemoteTrusted(trust, record.remote, def)) continue;
    const name = strayName(record);
    if (name === undefined || !name.startsWith(prefix)) continue;
    // An undeclared remote could not name its dir at forget time: the declaration resolves it now,
    // and the record is rewritten so the inventory marks the dir `stray` (D824).
    const path = strayPath(def, record, name);
    if (path !== record.path) await addSshStray(deps.trustDir, { ...record, path }, deps.debug);
    const current = { ...record, path };
    const count = await remoteCommitCount(deps, def, path);
    if (count === undefined) continue; // unreachable: the record stays
    announced.add(record.ticketId);
    const message = `The remote workspace of ticket ${String(record.ticketId)} is back on '${record.remote}': ${path} — ${commits(count)} not on the host.`;
    let choice = await notifyActions(deps, message, [SYNC_TO_BRANCH, DELETE_REMOTE, KEEP], record.ticketId);
    if (choice === SYNC_TO_BRANCH) {
      const synced = await syncToBranch(deps, def, current, path);
      if (!synced.ok) {
        deps.notify.warn(`The remote workspace of ticket ${String(record.ticketId)} was not synced: ${synced.reason}`);
        continue;
      }
      deps.notify.info(`Synced the remote workspace of ticket ${String(record.ticketId)} to ${forgottenBranch(record.ticketId)}.`);
      // Now Delete is a safe offer.
      choice = await notifyActions(
        deps,
        `The remote workspace of ticket ${String(record.ticketId)} is in ${forgottenBranch(record.ticketId)}. You can delete the remote workspace now.`,
        [DELETE_REMOTE, KEEP],
        record.ticketId,
      );
    }
    if (choice === DELETE_REMOTE && await deleteStray(deps, current, name)) deleted += 1;
    // `Keep` (or a dismissal) leaves the record: the next window open asks again.
  }
  return deleted;
}
