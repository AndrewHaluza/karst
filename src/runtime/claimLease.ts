import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** Owner is the extension-host pid. A live owner keeps its claim only while it refreshes the heartbeat file (arch:GATE-CONCURRENCY). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** How often a holder sets the mtime of its `heartbeat` file (arch:GATE-CONCURRENCY). */
export const CLAIM_HEARTBEAT_MS = 30_000;
/** A claim whose `heartbeat` mtime is older than this is stale, even when the owner pid is alive (arch:GATE-CONCURRENCY). */
export const CLAIM_HEARTBEAT_STALE_MS = 5 * 60_000;
const NO_OWNER_STALE_MS = 60_000;
/** The reclaim mutex guards a few fs calls; one older than this belongs to a dead holder. */
const RECLAIM_LOCK_STALE_MS = 10_000;

/** A heartbeat mtime seen stale, and when this waiter first saw that value (monotonic clock). */
type Suspects = Map<string, { mtimeMs: number; at: number }>;

/**
 * A stale mtime (claim heartbeat or queue entry) only counts when the same mtime stays stale for
 * one full period of this waiter's monotonic clock. After a host sleep the wall clock jumps, but
 * the owner touches the file again within one period of the wake, which clears the suspicion.
 */
function heartbeatConfirmed(suspects: Suspects, path: string, mtimeMs: number, heartbeatMs: number): boolean {
  const seen = suspects.get(path);
  if (seen === undefined || seen.mtimeMs !== mtimeMs) {
    suspects.set(path, { mtimeMs, at: performance.now() });
    return false;
  }
  return performance.now() - seen.at >= heartbeatMs;
}

interface StaleRules {
  isAlive: (pid: number) => boolean;
  heartbeatStaleMs: number;
  heartbeatMs: number;
  suspects: Suspects;
}

async function isStale(path: string, rules: StaleRules): Promise<boolean> {
  const { isAlive, heartbeatStaleMs, heartbeatMs, suspects } = rules;
  try {
    const mtimeMs = (await stat(join(path, 'heartbeat'))).mtimeMs;
    if (Date.now() - mtimeMs > heartbeatStaleMs) {
      if (heartbeatConfirmed(suspects, path, mtimeMs, heartbeatMs)) return true;
    } else {
      suspects.delete(path);
    }
  } catch {
    // No heartbeat file: a claim from older code, so only the pid rules apply.
  }
  try {
    return !isAlive(Number(((await readFile(join(path, 'owner'), 'utf8')) as string).trim()));
  } catch {
    // Claim dir exists but its owner file is not written yet (mid-claim) or never was.
    try {
      return Date.now() - (await stat(path)).mtimeMs > NO_OWNER_STALE_MS;
    } catch {
      return true;
    }
  }
}

async function claimFresh(path: string, token: string): Promise<boolean> {
  try {
    await mkdir(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  await writeFile(join(path, 'owner'), String(process.pid));
  await writeFile(join(path, 'token'), token);
  await writeFile(join(path, 'heartbeat'), '');
  return true;
}

/**
 * Take over a stale claim. Check-then-remove-then-mkdir is not atomic: two
 * reclaimers could both see it stale, and the second `rm` would delete the
 * first's brand-new claim. A short mutex dir serialises the whole sequence; a
 * loser just reports "busy" and the lease loop polls again.
 */
async function reclaimStale(
  dir: string,
  path: string,
  rules: StaleRules,
  token: string,
): Promise<boolean> {
  const lock = join(dir, 'reclaim.lock');
  try {
    await mkdir(lock);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const age = await stat(lock).then((st) => Date.now() - st.mtimeMs, () => 0);
    if (age > RECLAIM_LOCK_STALE_MS) await rm(lock, { recursive: true, force: true });
    return false;
  }
  try {
    if (!(await isStale(path, rules))) return false;
    await rm(path, { recursive: true, force: true });
    return await claimFresh(path, token);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function tryClaim(
  dir: string,
  slot: number,
  rules: StaleRules,
  token: string,
): Promise<boolean> {
  const path = join(dir, `slot-${slot}`);
  if (await claimFresh(path, token)) return true;
  if (!(await isStale(path, rules))) return false;
  return reclaimStale(dir, path, rules, token);
}

export interface ClaimLeaseOptions {
  /** Pool directory; one `slot-<n>` claim directory per held slot. */
  dir: string;
  /** How many slots the pool has (whole number >= 1). */
  slots: number;
  pollMs?: number;
  signal?: AbortSignal;
  isAlive?: (pid: number) => boolean;
  /** Heartbeat period; default `CLAIM_HEARTBEAT_MS`. */
  heartbeatMs?: number;
  /** Heartbeat age that makes a claim stale; default `CLAIM_HEARTBEAT_STALE_MS`. */
  heartbeatStaleMs?: number;
  /** Called once, when the first pass finds every slot held, with the held count. */
  onWait?: (held: number) => void;
}

export interface ClaimLease {
  slot: number;
  release: () => Promise<void>;
}

const DEFAULT_POLL_MS = 2_000;
/**
 * A waiter touches its queue entry on each poll; an entry whose mtime is older than this is
 * stale, even when its pid is alive, once the same mtime stays that old for this period of the
 * waiter's monotonic clock (arch:GATE-CONCURRENCY).
 */
export const QUEUE_ENTRY_STALE_MS = 3 * DEFAULT_POLL_MS;
/** Floor for a short poll, so a live waiter is never dropped between two polls. `scripts/gateSlot.mjs` keeps the same rule. */
const QUEUE_ENTRY_STALE_FLOOR_MS = 30;
/** Waiters of one pool share this folder (arch:GATE-CONCURRENCY). */
const QUEUE_DIR = 'queue';

const queueStaleMs = (pollMs: number): number => Math.max(3 * pollMs, QUEUE_ENTRY_STALE_FLOOR_MS);

const queueEntryName = (arrivalMs: number, token: string): string => `${String(arrivalMs).padStart(15, '0')}-${token}`;
/** A whole queue entry name. A temp file (`.tmp-<uuid>`) never matches, so no waiter removes one mid-write. */
const QUEUE_ENTRY_RE = /^\d{15}-[\w-]+$/;

/** Write then rename, so another waiter never reads a half-written pid. */
async function writeQueueEntry(path: string): Promise<void> {
  const tmp = join(dirname(path), `.tmp-${randomUUID()}`);
  await writeFile(tmp, String(process.pid));
  await rename(tmp, path);
}

interface QueueRules {
  isAlive: (pid: number) => boolean;
  staleMs: number;
  /** Old queue mtimes seen by this waiter; one counts as stale only after `heartbeatConfirmed`. */
  suspects: Suspects;
}

async function queueEntryLive(path: string, rules: QueueRules): Promise<boolean> {
  const { isAlive, staleMs, suspects } = rules;
  let pid: number;
  try {
    pid = Number(((await readFile(path, 'utf8')) as string).trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || !isAlive(pid)) return false;
  let mtimeMs: number;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
  } catch {
    return false;
  }
  if (Date.now() - mtimeMs < staleMs) {
    suspects.delete(path);
    return true;
  }
  return !heartbeatConfirmed(suspects, path, mtimeMs, staleMs);
}

/** Live queue entries in arrival order (the name sorts by arrival ms). Dead or stale entries are removed best effort. */
async function liveQueueEntries(queueDir: string, rules: QueueRules): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(queueDir);
  } catch {
    return [];
  }
  const live: string[] = [];
  for (const name of names) {
    if (!QUEUE_ENTRY_RE.test(name)) continue;
    const path = join(queueDir, name);
    if (await queueEntryLive(path, rules)) live.push(path);
    else await rm(path, { force: true }).catch(() => undefined);
  }
  return live.sort();
}

/** How many `slot-<n>` claims exist right now. */
async function countHeld(dir: string): Promise<number> {
  try {
    return (await readdir(dir)).filter((name) => /^slot-\d+$/.test(name)).length;
  } catch {
    return 0;
  }
}

/** The lease for a slot this caller just claimed; the heartbeat keeps the claim alive. */
function heldLease(dir: string, slot: number, token: string, heartbeatMs: number): ClaimLease {
  const claimPath = join(dir, `slot-${slot}`);
  const ownsClaim = async (): Promise<boolean> => {
    try {
      return ((await readFile(join(claimPath, 'token'), 'utf8')) as string).trim() === token;
    } catch {
      return false;
    }
  };
  const beat = setInterval(() => { void heartbeat(); }, heartbeatMs);
  beat.unref();
  async function heartbeat(): Promise<void> {
    if (!(await ownsClaim())) {
      clearInterval(beat);
      return;
    }
    try {
      const now = new Date();
      await utimes(join(claimPath, 'heartbeat'), now, now);
    } catch {
      clearInterval(beat);
    }
  }
  let released = false;
  return {
    slot,
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(beat);
      if (await ownsClaim()) await rm(claimPath, { recursive: true, force: true });
    },
  };
}

async function claimFreeSlot(
  dir: string,
  slots: number,
  rules: StaleRules,
  token: string,
  heartbeatMs: number,
): Promise<ClaimLease | undefined> {
  for (let slot = 0; slot < slots; slot++) {
    if (!(await tryClaim(dir, slot, rules, token))) continue;
    return heldLease(dir, slot, token, heartbeatMs);
  }
  return undefined;
}

async function sleepOrAbort(pollMs: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, pollMs);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/**
 * Lease one of `slots` host-wide slots from a claim-directory pool. Waits while
 * every slot is held; never shares one. A slot whose owner pid is dead, or whose
 * heartbeat is stale, is reclaimed. Waiters of one pool are served in arrival
 * order through a file queue in `<dir>/queue/` (arch:GATE-CONCURRENCY). Rejects
 * with "aborted" when the signal fires during the wait.
 */
export async function leaseClaimSlot(opts: ClaimLeaseOptions): Promise<ClaimLease> {
  if (!Number.isInteger(opts.slots) || opts.slots < 1) {
    throw new Error(`claim lease slots must be a whole number >= 1, got ${opts.slots}`);
  }
  const isAlive = opts.isAlive ?? pidAlive;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const heartbeatMs = opts.heartbeatMs ?? CLAIM_HEARTBEAT_MS;
  const heartbeatStaleMs = opts.heartbeatStaleMs ?? CLAIM_HEARTBEAT_STALE_MS;
  const queue: QueueRules = { isAlive, staleMs: queueStaleMs(pollMs), suspects: new Map() };
  const rules: StaleRules = { isAlive, heartbeatStaleMs, heartbeatMs, suspects: new Map() };
  const token = randomUUID();
  await mkdir(opts.dir, { recursive: true });
  const queueDir = join(opts.dir, QUEUE_DIR);
  let entry: string | undefined;
  try {
    // Fast path: a caller claims at once only when no waiter is queued ahead of it.
    if ((await liveQueueEntries(queueDir, queue)).length === 0) {
      const lease = await claimFreeSlot(opts.dir, opts.slots, rules, token, heartbeatMs);
      if (lease !== undefined) return lease;
    }
    // Join once, keeping the arrival time of this first write.
    entry = join(queueDir, queueEntryName(Date.now(), token));
    await mkdir(queueDir, { recursive: true });
    await writeQueueEntry(entry);
    const ownEntry = entry;
    let waited = false;
    for (;;) {
      if (opts.signal?.aborted) throw new Error('claim lease aborted');
      if (!waited) {
        opts.onWait?.(opts.slots);
        waited = true;
      }
      const now = new Date();
      await utimes(ownEntry, now, now).catch(async () => {
        // Another waiter dropped our entry by mistake; put the same arrival back.
        await writeQueueEntry(ownEntry);
      });
      const live = await liveQueueEntries(queueDir, queue);
      const rank = live.indexOf(ownEntry);
      const held = await countHeld(opts.dir);
      // Only a waiter that is first in line, among the slots not yet held, may claim.
      if (rank >= 0 && rank < Math.max(1, opts.slots - held)) {
        const lease = await claimFreeSlot(opts.dir, opts.slots, rules, token, heartbeatMs);
        if (lease !== undefined) {
          await rm(ownEntry, { force: true });
          entry = undefined;
          return lease;
        }
      }
      await sleepOrAbort(pollMs, opts.signal);
    }
  } finally {
    if (entry !== undefined) await rm(entry, { force: true }).catch(() => undefined);
  }
}
