import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { leaseClaimSlot, type ClaimLease } from './claimLease.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'karst-claim-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('leaseClaimSlot', () => {
  it('claims the lowest free slot and frees it on release', async () => {
    const dir = tmp();
    const a = await leaseClaimSlot({ dir, slots: 2 });
    const b = await leaseClaimSlot({ dir, slots: 2 });
    expect([a.slot, b.slot]).toEqual([0, 1]);
    await a.release();
    await a.release(); // idempotent
    expect(readdirSync(dir)).toEqual(['slot-1']);
    await b.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it('makes the second claim wait with maxConcurrent 1 until the first releases', async () => {
    const dir = tmp();
    const first = await leaseClaimSlot({ dir, slots: 1, pollMs: 5 });
    const waits: number[] = [];
    let got = false;
    const second = leaseClaimSlot({ dir, slots: 1, pollMs: 5, onWait: (held) => waits.push(held) }).then((l) => {
      got = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(got).toBe(false);
    expect(waits).toEqual([1]); // reported once, not on every poll
    await first.release();
    const lease = await second;
    expect(got).toBe(true);
    await lease.release();
  });

  it('reclaims a slot whose owner pid is dead', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'slot-0'));
    writeFileSync(join(dir, 'slot-0', 'owner'), '999999');
    const lease = await leaseClaimSlot({ dir, slots: 1, pollMs: 5, isAlive: () => false });
    expect(lease.slot).toBe(0);
    await lease.release();
  });

  it('does not reclaim a slot whose owner is alive', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'slot-0'));
    writeFileSync(join(dir, 'slot-0', 'owner'), '1');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await expect(leaseClaimSlot({ dir, slots: 1, pollMs: 5, isAlive: () => true, signal: ac.signal })).rejects.toThrow(
      /aborted/,
    );
  });

  it('rejects when the signal aborts during the wait', async () => {
    const dir = tmp();
    await leaseClaimSlot({ dir, slots: 1 });
    const ac = new AbortController();
    const waiting = leaseClaimSlot({ dir, slots: 1, pollMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 10);
    await expect(waiting).rejects.toThrow(/aborted/);
  });

  it('rejects a slot count below 1', async () => {
    await expect(leaseClaimSlot({ dir: tmp(), slots: 0 })).rejects.toThrow(/slots/);
  });

  const TEN_MIN_AGO = (): Date => new Date(Date.now() - 10 * 60_000);

  it('writes owner, token and heartbeat on claim', async () => {
    const dir = tmp();
    const lease = await leaseClaimSlot({ dir, slots: 1 });
    expect(readdirSync(join(dir, 'slot-0')).sort()).toEqual(['heartbeat', 'owner', 'token']);
    await lease.release();
  });

  it('reclaims a live owner whose heartbeat is older than the stale age', async () => {
    const dir = tmp();
    const claim = join(dir, 'slot-0');
    mkdirSync(claim);
    writeFileSync(join(claim, 'owner'), String(process.pid));
    writeFileSync(join(claim, 'token'), 'other');
    writeFileSync(join(claim, 'heartbeat'), '');
    utimesSync(join(claim, 'heartbeat'), TEN_MIN_AGO(), TEN_MIN_AGO());
    const lease = await leaseClaimSlot({ dir, slots: 1, pollMs: 5, heartbeatMs: 20 });
    expect(lease.slot).toBe(0);
    expect(readFileSync(join(claim, 'token'), 'utf8')).not.toBe('other');
    await lease.release();
  });

  it('does not reclaim a live owner whose heartbeat looks stale but is refreshed within one period', async () => {
    const dir = tmp();
    const claim = join(dir, 'slot-0');
    mkdirSync(claim);
    writeFileSync(join(claim, 'owner'), String(process.pid));
    writeFileSync(join(claim, 'token'), 'other');
    const hb = join(claim, 'heartbeat');
    writeFileSync(hb, '');
    utimesSync(hb, TEN_MIN_AGO(), TEN_MIN_AGO());
    const ctl = new AbortController();
    // The holder wakes from sleep and beats again while the waiter is still polling.
    const beat = setInterval(() => utimesSync(hb, new Date(), new Date()), 10);
    const waiter = leaseClaimSlot({ dir, slots: 1, pollMs: 5, heartbeatMs: 200, signal: ctl.signal });
    const outcome = await Promise.race([waiter.then(() => 'claimed'), new Promise((r) => setTimeout(() => r('waiting'), 400))]);
    clearInterval(beat);
    ctl.abort();
    await waiter.catch(() => undefined);
    expect(outcome).toBe('waiting');
    expect(readFileSync(join(claim, 'token'), 'utf8')).toBe('other');
  });

  it('keeps a live owner with no heartbeat file', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'slot-0'));
    writeFileSync(join(dir, 'slot-0', 'owner'), String(process.pid));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    await expect(leaseClaimSlot({ dir, slots: 1, pollMs: 5, signal: ac.signal })).rejects.toThrow(/aborted/);
    expect(readFileSync(join(dir, 'slot-0', 'owner'), 'utf8')).toBe(String(process.pid));
  });

  it('keeps a live owner with a fresh heartbeat', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'slot-0'));
    writeFileSync(join(dir, 'slot-0', 'owner'), String(process.pid));
    writeFileSync(join(dir, 'slot-0', 'heartbeat'), '');
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    await expect(leaseClaimSlot({ dir, slots: 1, pollMs: 5, signal: ac.signal })).rejects.toThrow(/aborted/);
    expect(readFileSync(join(dir, 'slot-0', 'owner'), 'utf8')).toBe(String(process.pid));
  });

  it('release does not delete a claim that another lease took over', async () => {
    const dir = tmp();
    const lease = await leaseClaimSlot({ dir, slots: 1 });
    writeFileSync(join(dir, 'slot-0', 'token'), 'other');
    await lease.release();
    expect(existsSync(join(dir, 'slot-0'))).toBe(true);
  });

  it('the heartbeat refreshes the mtime', async () => {
    const dir = tmp();
    const lease = await leaseClaimSlot({ dir, slots: 1, heartbeatMs: 20 });
    const hb = join(dir, 'slot-0', 'heartbeat');
    utimesSync(hb, TEN_MIN_AGO(), TEN_MIN_AGO());
    await new Promise((r) => setTimeout(r, 80));
    expect(Math.abs(Date.now() - statSync(hb).mtimeMs)).toBeLessThan(5_000);
    await lease.release();
  });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Bound a wait so a RED run fails instead of hanging. */
const within = (p: Promise<ClaimLease>, ms = 1_500): Promise<ClaimLease | undefined> =>
  Promise.race([p, sleep(ms).then(() => undefined)]);

describe('leaseClaimSlot arrival order', () => {
  const QUEUE = 'queue';
  const entryName = (at: number, token: string): string => join(QUEUE, `${String(at).padStart(15, '0')}-${token}`);

  it('serves waiters in arrival order', async () => {
    const dir = tmp();
    const holder = await leaseClaimSlot({ dir, slots: 1, pollMs: 5 });
    const abortA = new AbortController();
    const abortB = new AbortController();
    const order: string[] = [];
    let a: Promise<ClaimLease> | undefined;
    let b: Promise<ClaimLease> | undefined;
    let leaseA: ClaimLease | undefined;
    let leaseB: ClaimLease | undefined;
    try {
      a = leaseClaimSlot({ dir, slots: 1, pollMs: 5, signal: abortA.signal }).then((lease) => {
        order.push('A');
        return lease;
      });
      await sleep(25); // A is queued first
      b = leaseClaimSlot({ dir, slots: 1, pollMs: 5, signal: abortB.signal }).then((lease) => {
        order.push('B');
        return lease;
      });
      await sleep(25);
      expect(order).toEqual([]);
      await holder.release();
      leaseA = await within(a);
      expect(leaseA).toBeDefined();
      await sleep(25);
      expect(order).toEqual(['A']); // B still waits while A holds
      expect(await within(b, 100)).toBeUndefined();
      await leaseA!.release();
      leaseB = await within(b);
      expect(leaseB).toBeDefined();
      expect(order).toEqual(['A', 'B']);
    } finally {
      await leaseB?.release();
      await leaseA?.release();
      abortA.abort();
      abortB.abort();
      await Promise.allSettled([a, b].filter((p): p is Promise<ClaimLease> => p !== undefined));
    }
  });

  it('a new arrival just after a release does not pass a queued waiter', async () => {
    const dir = tmp();
    const holder = await leaseClaimSlot({ dir, slots: 1, pollMs: 5 });
    const abortA = new AbortController();
    const abortC = new AbortController();
    let gotC = false;
    let a: Promise<ClaimLease> | undefined;
    let c: Promise<ClaimLease> | undefined;
    let leaseA: ClaimLease | undefined;
    try {
      // A polls slowly, so it is still queued when the slot is released.
      a = leaseClaimSlot({ dir, slots: 1, pollMs: 50, signal: abortA.signal });
      await sleep(40);
      await holder.release();
      // C arrives right after the release, before A's next poll.
      c = leaseClaimSlot({ dir, slots: 1, pollMs: 50, signal: abortC.signal }).then((lease) => {
        gotC = true;
        return lease;
      });
      leaseA = await within(a);
      expect(leaseA).toBeDefined();
      expect(gotC).toBe(false);
      await sleep(40);
      expect(gotC).toBe(false);
    } finally {
      await leaseA?.release();
      abortA.abort();
      abortC.abort();
      await Promise.allSettled([a, c].filter((p): p is Promise<ClaimLease> => p !== undefined));
    }
  });

  it('drops a dead waiter from the queue so it does not block the pool', async () => {
    const dir = tmp();
    mkdirSync(join(dir, QUEUE), { recursive: true });
    writeFileSync(join(dir, entryName(Date.now(), 'dead')), '999999');
    const lease = await leaseClaimSlot({ dir, slots: 1, pollMs: 5, isAlive: () => false });
    expect(lease.slot).toBe(0);
    expect(readdirSync(join(dir, QUEUE))).toEqual([]);
    await lease.release();
  });

  it('ignores a stale queue entry whose pid is alive', async () => {
    const dir = tmp();
    mkdirSync(join(dir, QUEUE), { recursive: true });
    const stale = join(dir, entryName(Date.now() - 60_000, 'stale'));
    writeFileSync(stale, String(process.pid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(stale, old, old);
    const lease = await leaseClaimSlot({ dir, slots: 1, pollMs: 5, isAlive: () => true });
    expect(lease.slot).toBe(0);
    await lease.release();
  });

  it('leaves a file that is not a whole queue entry (a temp file mid-write) in place', async () => {
    const dir = tmp();
    mkdirSync(join(dir, QUEUE), { recursive: true });
    const midWrite = join(dir, `${entryName(Date.now(), 'other')}.tmp-x`);
    const dotTmp = join(dir, QUEUE, '.tmp-x');
    writeFileSync(midWrite, '');
    writeFileSync(dotTmp, '');
    const lease = await leaseClaimSlot({ dir, slots: 1, pollMs: 5, isAlive: () => false });
    expect(existsSync(midWrite)).toBe(true);
    expect(existsSync(dotTmp)).toBe(true);
    await lease.release();
  });

  it('keeps an old-mtime entry of a live pid until it stays unchanged for a full stale period (host sleep)', async () => {
    const dir = tmp();
    const holder = await leaseClaimSlot({ dir, slots: 1, pollMs: 5 });
    mkdirSync(join(dir, QUEUE), { recursive: true });
    const other = join(dir, entryName(Date.now() - 60_000, 'other'));
    writeFileSync(other, String(process.pid));
    const old = new Date(Date.now() - 60_000);
    utimesSync(other, old, old);
    const abort = new AbortController();
    let got = false;
    const waiter = leaseClaimSlot({ dir, slots: 1, pollMs: 5, signal: abort.signal }).then((lease) => {
      got = true;
      return lease;
    });
    try {
      await sleep(10);
      expect(existsSync(other)).toBe(true); // first sight: only a suspect
      // The other waiter wakes and touches its entry within one poll.
      const now = new Date();
      utimesSync(other, now, now);
      await holder.release();
      for (let i = 0; i < 8; i++) {
        await sleep(10);
        const t = new Date();
        utimesSync(other, t, t);
      }
      expect(existsSync(other)).toBe(true);
      expect(got).toBe(false); // the older live entry is first in line
      rmSync(other, { force: true });
      const lease = await within(waiter);
      expect(lease).toBeDefined();
      await lease?.release();
    } finally {
      abort.abort();
      await waiter.catch(() => undefined);
      await holder.release();
    }
  });

  it('an aborted waiter leaves no queue entry', async () => {
    const dir = tmp();
    const holder = await leaseClaimSlot({ dir, slots: 1, pollMs: 5 });
    const abort = new AbortController();
    const waiter = leaseClaimSlot({ dir, slots: 1, pollMs: 5, signal: abort.signal });
    try {
      await sleep(30);
      expect(readdirSync(join(dir, QUEUE))).toHaveLength(1);
      abort.abort();
      await expect(waiter).rejects.toThrow(/aborted/);
      expect(readdirSync(join(dir, QUEUE))).toEqual([]);
    } finally {
      abort.abort();
      await waiter.catch(() => undefined);
      await holder.release();
    }
  });
});
