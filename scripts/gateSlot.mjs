// Host-wide gate slot lease for scripts (arch:GATE-CONCURRENCY).
//
// Same claim-directory layout and stale rules as src/runtime/claimLease.ts:
// `<dir>/<encoded gate>/slot-<n>/owner` holds the owner pid; a dead owner is
// reclaimed. The folder is a fixed path, so the extension host and an agent
// shell share one pool (macOS tmpdir() differs between them).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pidAlive } from './playwrightSlot.mjs';

/** Set by `runGateList` while it holds the gate's slot, so the script does not wait for its own lease. */
export const LEASE_HELD_ENV = 'KARST_GATE_LEASE_HELD';
/** Overrides the pool folder (tests, unusual setups). Keep in step with `DEFAULT_GATE_SLOTS_DIR`. */
export const SLOTS_DIR_ENV = 'KARST_GATE_SLOTS_DIR';
export const GATE_POLL_MS = 2_000;
const NO_OWNER_STALE_MS = 60_000;
/** Heartbeat period of a held lease. Keep in step with src/runtime/claimLease.ts (arch:GATE-CONCURRENCY). */
export const CLAIM_HEARTBEAT_MS = 30_000;
/** A claim whose `heartbeat` file is older than this is stale, even when the owner pid is alive. Keep in step with src/runtime/claimLease.ts. */
export const CLAIM_HEARTBEAT_STALE_MS = 5 * 60_000;
/** A waiter touches its queue entry on each poll; an entry older than this is stale once the same mtime stays that old for this period of the waiter's monotonic clock. Keep in step with src/runtime/claimLease.ts. */
export const QUEUE_ENTRY_STALE_MS = 3 * GATE_POLL_MS;
/** Floor for a short poll. Keep in step with src/runtime/claimLease.ts. */
const QUEUE_ENTRY_STALE_FLOOR_MS = 30;
/** Waiters of one pool share this folder. Keep in step with src/runtime/claimLease.ts. */
const QUEUE_DIR = 'queue';

const queueStaleMs = (pollMs) => Math.max(3 * pollMs, QUEUE_ENTRY_STALE_FLOOR_MS);
const queueEntryName = (arrivalMs, token) => `${String(arrivalMs).padStart(15, '0')}-${token}`;
/** A whole queue entry name. A temp file (`.tmp-<uuid>`) never matches, so no waiter removes one mid-write. Keep in step with src/runtime/claimLease.ts. */
const QUEUE_ENTRY_RE = /^\d{15}-[\w-]+$/;

export const defaultGateSlotsDir = (env = process.env) => env[SLOTS_DIR_ENV] || join(homedir(), '.karst', 'gate-slots');

export const leaseHeld = (env = process.env) => env[LEASE_HELD_ENV] === '1';

/** One safe directory name per gate name; same as `gatePoolName` in gateLease.ts. */
export const gatePoolName = (name) => encodeURIComponent(name).replace(/\./g, '%2E');

const readOwner = (path) => {
  try {
    return Number(readFileSync(join(path, 'owner'), 'utf8').trim());
  } catch {
    return null;
  }
};

/** A stale mtime (claim heartbeat or queue entry) counts only when the same mtime stays stale for one full period on this waiter's monotonic clock (host sleep jumps the wall clock). Keep in step with src/runtime/claimLease.ts. */
function heartbeatConfirmed(suspects, path, mtimeMs, heartbeatMs) {
  const seen = suspects.get(path);
  if (seen === undefined || seen.mtimeMs !== mtimeMs) {
    suspects.set(path, { mtimeMs, at: performance.now() });
    return false;
  }
  return performance.now() - seen.at >= heartbeatMs;
}

function isStale(path, alive, staleMs, suspects, heartbeatMs) {
  try {
    const mtimeMs = statSync(join(path, 'heartbeat')).mtimeMs;
    if (Date.now() - mtimeMs > staleMs) {
      if (heartbeatConfirmed(suspects, path, mtimeMs, heartbeatMs)) return true;
    } else {
      suspects.delete(path);
    }
  } catch { /* no heartbeat file: a claim of older code, old rules only */ }
  const pid = readOwner(path);
  if (pid !== null) return !alive(pid);
  try {
    return Date.now() - statSync(path).mtimeMs > NO_OWNER_STALE_MS;
  } catch {
    return true;
  }
}

function claim(path, ticket, token) {
  try {
    mkdirSync(path);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  writeFileSync(join(path, 'owner'), String(process.pid));
  writeFileSync(join(path, 'token'), token);
  writeFileSync(join(path, 'heartbeat'), '');
  if (ticket) writeFileSync(join(path, 'ticket'), ticket);
  return true;
}

function tryClaim(dir, slot, alive, ticket, staleMs, token, suspects, heartbeatMs) {
  const path = join(dir, `slot-${slot}`);
  if (claim(path, ticket, token)) return true;
  if (!isStale(path, alive, staleMs, suspects, heartbeatMs)) return false;
  // Serialise the reclaim: a short mutex dir, as in claimLease.ts.
  const lock = join(dir, 'reclaim.lock');
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true, force: true });
    } catch { /* lock vanished */ }
    return false;
  }
  try {
    if (!isStale(path, alive, staleMs, suspects, heartbeatMs)) return false;
    rmSync(path, { recursive: true, force: true });
    return claim(path, ticket, token);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

function holderOf(dir, slots) {
  for (let slot = 0; slot < slots; slot++) {
    const path = join(dir, `slot-${slot}`);
    const pid = readOwner(path);
    if (pid === null) continue;
    let ticket = null;
    try {
      ticket = readFileSync(join(path, 'ticket'), 'utf8').trim() || null;
    } catch { /* no ticket recorded */ }
    return { pid, ticket };
  }
  return { pid: null, ticket: null };
}

/** Write then rename, so another waiter never reads a half-written pid. Keep in step with src/runtime/claimLease.ts. */
function writeQueueEntry(path) {
  const tmp = join(dirname(path), `.tmp-${randomUUID()}`);
  writeFileSync(tmp, String(process.pid));
  renameSync(tmp, path);
}

function queueEntryLive(path, alive, staleMs, suspects) {
  let pid;
  try {
    pid = Number(readFileSync(path, 'utf8').trim());
  } catch {
    return false;
  }
  if (!Number.isInteger(pid) || !alive(pid)) return false;
  let mtimeMs;
  try {
    mtimeMs = statSync(path).mtimeMs;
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
function liveQueueEntries(queueDir, alive, staleMs, suspects) {
  let names;
  try {
    names = readdirSync(queueDir);
  } catch {
    return [];
  }
  const live = [];
  for (const name of names) {
    if (!QUEUE_ENTRY_RE.test(name)) continue;
    const path = join(queueDir, name);
    if (queueEntryLive(path, alive, staleMs, suspects)) live.push(path);
    else {
      try { rmSync(path, { force: true }); } catch { /* best effort */ }
    }
  }
  return live.sort();
}

/** How many `slot-<n>` claims exist right now. */
function countHeld(dir) {
  try {
    return readdirSync(dir).filter((name) => /^slot-\d+$/.test(name)).length;
  } catch {
    return 0;
  }
}

function heldLease(pool, slot, token, heartbeatMs) {
  const path = join(pool, `slot-${slot}`);
  const ownsClaim = () => {
    try {
      return readFileSync(join(path, 'token'), 'utf8').trim() === token;
    } catch {
      return false;
    }
  };
  const timer = setInterval(() => {
    if (!ownsClaim()) return clearInterval(timer);
    try {
      const now = new Date();
      utimesSync(join(path, 'heartbeat'), now, now);
    } catch {
      clearInterval(timer);
    }
  }, heartbeatMs);
  timer.unref();
  let released = false;
  return {
    slot,
    release: () => {
      if (released) return;
      released = true;
      clearInterval(timer);
      // Delete only the claim this lease made; a reclaimed slot belongs to its new holder.
      if (ownsClaim()) rmSync(path, { recursive: true, force: true });
    },
  };
}

function claimFreeSlot(pool, slots, alive, ticket, heartbeatStaleMs, token, suspects, heartbeatMs) {
  for (let slot = 0; slot < slots; slot++) {
    if (!tryClaim(pool, slot, alive, ticket, heartbeatStaleMs, token, suspects, heartbeatMs)) continue;
    return heldLease(pool, slot, token, heartbeatMs);
  }
  return undefined;
}

/**
 * Lease one of `slots` slots of the gate pool. `onWait({pid, ticket})` fires once when all are held.
 * Waiters of one pool are served in arrival order through the same file queue as
 * `src/runtime/claimLease.ts` (arch:GATE-CONCURRENCY). Rejects with "aborted" when the signal fires.
 * `release()` is idempotent and synchronous, so an exit handler can call it.
 */
export async function acquireGateSlot(gate, { dir = defaultGateSlotsDir(), slots = 1, pollMs = GATE_POLL_MS, signal, alive = pidAlive, onWait, ticket, heartbeatMs = CLAIM_HEARTBEAT_MS, heartbeatStaleMs = CLAIM_HEARTBEAT_STALE_MS } = {}) {
  const pool = join(dir, gatePoolName(gate));
  mkdirSync(pool, { recursive: true });
  const queueDir = join(pool, QUEUE_DIR);
  const queueMs = queueStaleMs(pollMs);
  const token = randomUUID();
  const suspects = new Map();
  const queueSuspects = new Map();
  let entry;
  try {
    // Fast path: a caller claims at once only when no waiter is queued ahead of it.
    if (liveQueueEntries(queueDir, alive, queueMs, queueSuspects).length === 0) {
      const lease = claimFreeSlot(pool, slots, alive, ticket, heartbeatStaleMs, token, suspects, heartbeatMs);
      if (lease !== undefined) return lease;
    }
    // Join once, keeping the arrival time of this first write.
    entry = join(queueDir, queueEntryName(Date.now(), token));
    mkdirSync(queueDir, { recursive: true });
    writeQueueEntry(entry);
    const ownEntry = entry;
    let waited = false;
    for (;;) {
      if (signal?.aborted) throw new Error('gate lease aborted');
      if (!waited) {
        waited = true;
        onWait?.(holderOf(pool, slots));
      }
      try {
        const now = new Date();
        utimesSync(ownEntry, now, now);
      } catch {
        // Another waiter dropped our entry by mistake; put the same arrival back.
        writeQueueEntry(ownEntry);
      }
      const live = liveQueueEntries(queueDir, alive, queueMs, queueSuspects);
      const rank = live.indexOf(ownEntry);
      // Only a waiter that is first in line, among the slots not yet held, may claim.
      if (rank >= 0 && rank < Math.max(1, slots - countHeld(pool))) {
        const lease = claimFreeSlot(pool, slots, alive, ticket, heartbeatStaleMs, token, suspects, heartbeatMs);
        if (lease !== undefined) {
          rmSync(ownEntry, { force: true });
          entry = undefined;
          return lease;
        }
      }
      await new Promise((resolve) => {
        const t = setTimeout(resolve, pollMs);
        signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
      });
    }
  } finally {
    if (entry !== undefined) {
      try { rmSync(entry, { force: true }); } catch { /* best effort */ }
    }
  }
}
