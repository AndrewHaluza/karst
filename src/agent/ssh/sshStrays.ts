import { readFileSync } from 'node:fs';
import { chmod, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { KeyedQueue } from '../../artifacts/queue.js';

/**
 * The forgotten remote-workspace records (D824, edit 2).
 *
 * A ticket's "Forget remote workspace" (D830) leaves the remote dir alone and
 * writes one record here, beside `ssh-trust.json`, so the inventory can mark
 * that dir `stray: true`: no picker, lifecycle stop or removal ever touches it
 * again until the user deletes it through the strays sweep.
 *
 * The read is at a trust boundary (a host-owned file, but a hand-edited or
 * half-written one must not authorize anything), so every entry is checked:
 * a missing file is `[]`, a corrupt one warns once and is `[]`. D830 adds the
 * writer here (mode 0600, temp + rename) so the extension and the CLI agree.
 */

/** The sibling of `ssh-trust.json` in the globalStorage dir. */
export const SSH_STRAYS_FILE = 'ssh-strays.json';

/** One forgotten remote workspace: `path` is `<remoteDir>/<name>`. */
export interface SshStrayRecord {
  readonly remote: string;
  /**
   * `user@host:port` of the remote when the forget could resolve its declaration
   * (D830). Optional: a record written for an undeclared remote, or by an older
   * karst, has no target, and the reader still accepts it.
   */
  readonly userHost?: string;
  readonly path: string;
  readonly ticketId: number;
  /** ISO timestamp of the forget. */
  readonly forgottenAt: string;
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isSshStray(value: unknown): value is SshStrayRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.remote === 'string' && r.remote !== '' &&
    // Optional, but when present it must be a non-empty string (a number is corrupt).
    (r.userHost === undefined || (typeof r.userHost === 'string' && r.userHost !== '')) &&
    typeof r.path === 'string' && r.path !== '' &&
    typeof r.ticketId === 'number' && Number.isInteger(r.ticketId) && r.ticketId >= 1 &&
    typeof r.forgottenAt === 'string' && r.forgottenAt !== ''
  );
}

/** The open records; a missing file is `[]`, a corrupt one warns and is `[]`. */
export function readSshStrays(dir: string, warn?: (message: string) => void): readonly SshStrayRecord[] {
  const file = join(dir, SSH_STRAYS_FILE);
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn?.(`ssh strays: cannot read ${file}: ${describe(err)}`);
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(text);
    // One bad entry makes the whole file untrustworthy: never act on half of it.
    if (!Array.isArray(parsed) || !parsed.every(isSshStray)) throw new Error('not an array of stray records');
    return parsed;
  } catch (err) {
    warn?.(`ssh strays: ignoring corrupt ${file}: ${describe(err)}`);
    return [];
  }
}

/** Temp + rename, mode 0600: a crash never leaves half a file. */
async function writeSshStrays(dir: string, next: readonly SshStrayRecord[], warn?: (message: string) => void): Promise<void> {
  const file = join(dir, SSH_STRAYS_FILE);
  const tmp = join(dir, `.${SSH_STRAYS_FILE}.${String(process.pid)}.${String(Date.now())}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
    await chmod(file, 0o600);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    // Recording a forgotten workspace is best effort: the caller already told
    // the user the ticket moved, so a write failure is a WARN, not a throw.
    warn?.(`ssh strays: cannot write ${file}: ${describe(err)}`);
  }
}

/** The sandbox name segment of a recorded path (a bare record has only this). */
function workspaceName(path: string): string {
  return path.replace(/\/+$/, '').split('/').at(-1) ?? path;
}

/** The identity of a record: one workspace is one remote plus one sandbox name (its dir may be unknown). */
function sameWorkspace(a: Pick<SshStrayRecord, 'remote' | 'path'>, b: Pick<SshStrayRecord, 'remote' | 'path'>): boolean {
  return a.remote === b.remote && workspaceName(a.path) === workspaceName(b.path);
}

/** Per-file queue: the read runs inside the queued step, so two concurrent changes never lose a record. */
const queue = new KeyedQueue();

/** Read, change and write under the queue; `undefined` from `change` writes nothing. */
function mutateSshStrays(
  dir: string,
  change: (current: readonly SshStrayRecord[]) => readonly SshStrayRecord[] | undefined,
  warn?: (message: string) => void,
): Promise<void> {
  return queue.run(join(dir, SSH_STRAYS_FILE), async () => {
    const next = change(readSshStrays(dir, warn));
    if (next !== undefined) await writeSshStrays(dir, next, warn);
  });
}

/**
 * Record one forgotten workspace (idempotent for the same `<remote>/<path>`):
 * a second Forget of the same workspace refreshes the timestamp.
 */
export function addSshStray(dir: string, record: SshStrayRecord, warn?: (message: string) => void): Promise<void> {
  return mutateSshStrays(dir, (current) => [...current.filter((r) => !sameWorkspace(r, record)), record], warn);
}

/** Drop the record of `<remote>/<path>` (a new placement adopted the name, or Delete ran). */
export function dropSshStray(
  dir: string,
  workspace: Pick<SshStrayRecord, 'remote' | 'path'>,
  warn?: (message: string) => void,
): Promise<void> {
  return mutateSshStrays(dir, (current) => (current.some((r) => sameWorkspace(r, workspace)) ? current.filter((r) => !sameWorkspace(r, workspace)) : undefined), warn);
}

/** Drop every record of one ticket (its Delete ran, or it was cleaned up another way). */
export function dropSshStraysOfTicket(dir: string, ticketId: number, warn?: (message: string) => void): Promise<void> {
  return mutateSshStrays(dir, (current) => (current.some((r) => r.ticketId === ticketId) ? current.filter((r) => r.ticketId !== ticketId) : undefined), warn);
}
