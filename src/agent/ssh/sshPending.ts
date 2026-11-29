import { readFileSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KeyedQueue } from '../../artifacts/queue.js';

/**
 * The host-side "pending SSH work" record (D830).
 *
 * ONE file, `<globalStorage>/ssh-pending.json` (mode 0600), beside
 * `ssh-trust.json`, so the extension, a reload and the `karst` CLI all read the
 * same record. It holds two independent lists:
 *
 * - `pendingStop`: a close stop that FAILED (a dropped connection, an
 *   unconfirmed remote). The next launch or reattach tries it again before the
 *   agent starts, so a dead tmux session never sits beside a new one. Keyed by
 *   ticket id plus the sandbox name (the tmux session name).
 * - `killPending`: a `mode: docker` gate abort whose `docker exec` kill failed
 *   (D830 part C). The next gate for that `<remote>/<name>` retries it first.
 *
 * Never `context.globalState`: the CLI doctor cannot read that. A corrupt file
 * is not trusted at all: it warns once and reads as empty (nothing here
 * authorizes anything, but a half-written file must not hide a live record).
 * Writes are atomic (temp + rename) so a crash never leaves half a list.
 * Each change reads and writes inside one per-file queue, so two concurrent
 * changes in one process never lose a record. The queue is per process: two
 * windows that change the file at the same moment can still race.
 */

/** The sibling of `ssh-trust.json` in the globalStorage dir. */
export const SSH_PENDING_FILE = 'ssh-pending.json';

/** One agent to stop before the next launch: the ticket and its tmux session name. */
export interface PendingStopEntry {
  readonly ticketId: number;
  readonly sandboxName: string;
}

export interface SshPending {
  readonly pendingStop: readonly PendingStopEntry[];
  /** `<remote>/<name>` keys (`sshGateKey`) of remote gates whose kill failed. */
  readonly killPending: readonly string[];
}

const empty = (): SshPending => ({ pendingStop: [], killPending: [] });

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isPendingStop(value: unknown): value is PendingStopEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.ticketId === 'number' && Number.isInteger(e.ticketId) && e.ticketId >= 1 &&
    typeof e.sandboxName === 'string' && e.sandboxName !== ''
  );
}

/** The record; a missing file is empty, a corrupt one warns and is empty. */
export function readSshPending(dir: string, warn?: (message: string) => void): SshPending {
  const file = join(dir, SSH_PENDING_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn?.(`ssh pending: cannot read ${file}: ${describe(err)}`);
    return empty();
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    const raw = parsed as Record<string, unknown>;
    // A missing list is simply empty; a PRESENT list must be entirely valid.
    const pendingStop = raw.pendingStop ?? [];
    const killPending = raw.killPending ?? [];
    if (!Array.isArray(pendingStop) || !pendingStop.every(isPendingStop)) throw new Error('bad pendingStop list');
    if (!Array.isArray(killPending) || !killPending.every((key) => typeof key === 'string' && key !== '')) {
      throw new Error('bad killPending list');
    }
    return { pendingStop: pendingStop as PendingStopEntry[], killPending: killPending as string[] };
  } catch (err) {
    warn?.(`ssh pending: ignoring corrupt ${file}: ${describe(err)}`);
    return empty();
  }
}

export function hasPendingStop(pending: SshPending, entry: PendingStopEntry): boolean {
  return pending.pendingStop.some((e) => e.ticketId === entry.ticketId && e.sandboxName === entry.sandboxName);
}

export function hasKillPending(pending: SshPending, key: string): boolean {
  return pending.killPending.includes(key);
}

/** Temp + rename, mode 0600: a crash never leaves half a file. */
async function writeSshPending(dir: string, next: SshPending, warn?: (message: string) => void): Promise<void> {
  const file = join(dir, SSH_PENDING_FILE);
  const tmp = join(dir, `.${SSH_PENDING_FILE}.${String(process.pid)}.${String(Date.now())}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
    await chmod(file, 0o600);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    // Recording a pending stop is best effort: the caller already WARNed about
    // the failure it would replay, so a write failure is another WARN, not a throw.
    warn?.(`ssh pending: cannot write ${file}: ${describe(err)}`);
  }
}

/** Per-file queue: the read runs inside the queued step, so no change is lost. */
const queue = new KeyedQueue();

/** Read, change and write under the queue; `undefined` from `change` writes nothing. */
function mutateSshPending(dir: string, change: (current: SshPending) => SshPending | undefined, warn?: (message: string) => void): Promise<void> {
  return queue.run(join(dir, SSH_PENDING_FILE), async () => {
    const next = change(readSshPending(dir, warn));
    if (next !== undefined) await writeSshPending(dir, next, warn);
  });
}

/** Record a stop that must run before the next launch (idempotent). */
export function addPendingStop(dir: string, entry: PendingStopEntry, warn?: (message: string) => void): Promise<void> {
  return mutateSshPending(dir, (current) => (hasPendingStop(current, entry) ? undefined : { pendingStop: [...current.pendingStop, entry], killPending: current.killPending }), warn);
}

/** Drop a stop record (it ran, or its session is gone). */
export function dropPendingStop(dir: string, entry: PendingStopEntry, warn?: (message: string) => void): Promise<void> {
  return mutateSshPending(dir, (current) => (!hasPendingStop(current, entry) ? undefined : {
    pendingStop: current.pendingStop.filter((e) => !(e.ticketId === entry.ticketId && e.sandboxName === entry.sandboxName)),
    killPending: current.killPending,
  }), warn);
}

/** Record a `mode: docker` gate kill that must be retried before the next gate (idempotent). */
export function addKillPending(dir: string, key: string, warn?: (message: string) => void): Promise<void> {
  return mutateSshPending(dir, (current) => (hasKillPending(current, key) ? undefined : { pendingStop: current.pendingStop, killPending: [...current.killPending, key] }), warn);
}

/** Drop a kill-pending mark (the retry succeeded). */
export function dropKillPending(dir: string, key: string, warn?: (message: string) => void): Promise<void> {
  return mutateSshPending(dir, (current) => (!hasKillPending(current, key) ? undefined : { pendingStop: current.pendingStop, killPending: current.killPending.filter((k) => k !== key) }), warn);
}
