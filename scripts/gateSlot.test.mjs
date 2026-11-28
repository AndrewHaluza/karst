import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { acquireGateSlot, defaultGateSlotsDir, gatePoolName, leaseHeld } from './gateSlot.mjs';

const dirs = [];
const mkDir = () => {
  const d = mkdtempSync(join(tmpdir(), 'karst-gslot-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('defaultGateSlotsDir', () => {
  it('is a fixed path under the home directory, not tmpdir', () => {
    expect(defaultGateSlotsDir({})).toBe(join(homedir(), '.karst', 'gate-slots'));
  });
  it('honours KARST_GATE_SLOTS_DIR', () => {
    expect(defaultGateSlotsDir({ KARST_GATE_SLOTS_DIR: '/x/y' })).toBe('/x/y');
  });
});

describe('gatePoolName', () => {
  it('matches the TypeScript encoding', () => {
    expect(gatePoolName('test:unit')).toBe('test%3Aunit');
    expect(gatePoolName('..')).toBe('%2E%2E');
  });
});

describe('leaseHeld', () => {
  it('is true only for "1"', () => {
    expect(leaseHeld({ KARST_GATE_LEASE_HELD: '1' })).toBe(true);
    expect(leaseHeld({})).toBe(false);
    expect(leaseHeld({ KARST_GATE_LEASE_HELD: '0' })).toBe(false);
  });
});

describe('acquireGateSlot', () => {
  it('claims slot-0 and releases it', async () => {
    const dir = mkDir();
    const lease = await acquireGateSlot('visual', { dir, pollMs: 5 });
    expect(readdirSync(join(dir, 'visual'))).toEqual(['slot-0']);
    lease.release();
    expect(readdirSync(join(dir, 'visual'))).toEqual([]);
  });

  it('waits while a live holder owns the slot, and names the holder pid', async () => {
    const dir = mkDir();
    const first = await acquireGateSlot('visual', { dir, pollMs: 5 });
    const lines = [];
    let got = false;
    const second = acquireGateSlot('visual', { dir, pollMs: 5, onWait: (h) => lines.push(h) }).then((l) => {
      got = true;
      return l;
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(got).toBe(false);
    expect(lines).toEqual([{ pid: process.pid, ticket: null }]);
    first.release();
    (await second).release();
    expect(got).toBe(true);
  });

  it('reclaims the stale lease of a killed holder', async () => {
    const dir = mkDir();
    const slot = join(dir, 'visual', 'slot-0');
    mkdirSync(slot, { recursive: true });
    writeFileSync(join(slot, 'owner'), '999999');
    const lease = await acquireGateSlot('visual', { dir, pollMs: 5, alive: () => false });
    expect(existsSync(join(slot, 'owner'))).toBe(true);
    lease.release();
  });

  it('rejects when aborted while waiting', async () => {
    const dir = mkDir();
    const first = await acquireGateSlot('visual', { dir, pollMs: 5 });
    const abort = new AbortController();
    const waiting = acquireGateSlot('visual', { dir, pollMs: 5, signal: abort.signal });
    setTimeout(() => abort.abort(), 20);
    await expect(waiting).rejects.toThrow(/aborted/);
    first.release();
  });
  describe('heartbeat and token', () => {
    const TEN_MIN_S = 10 * 60;
    const back = (file) => {
      const old = new Date(Date.now() - TEN_MIN_S * 1000);
      utimesSync(file, old, old);
    };
    const abortAfter = (ms) => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), ms);
      return abort.signal;
    };

    it('writes owner, token, heartbeat and ticket on claim', async () => {
      const dir = mkDir();
      const lease = await acquireGateSlot('visual', { dir, pollMs: 5, ticket: 'T1' });
      expect(readdirSync(join(dir, 'visual', 'slot-0')).sort()).toEqual(['heartbeat', 'owner', 'ticket', 'token']);
      lease.release();
    });

    it('reclaims a live owner whose heartbeat is older than the stale age', async () => {
      const dir = mkDir();
      const slot = join(dir, 'visual', 'slot-0');
      mkdirSync(slot, { recursive: true });
      writeFileSync(join(slot, 'owner'), String(process.pid));
      writeFileSync(join(slot, 'token'), 'other');
      writeFileSync(join(slot, 'heartbeat'), '');
      back(join(slot, 'heartbeat'));
      const lease = await acquireGateSlot('visual', { dir, pollMs: 5, heartbeatMs: 20 });
      expect(lease.slot).toBe(0);
      expect(readFileSync(join(slot, 'token'), 'utf8')).not.toBe('other');
      lease.release();
    });

    it('does not reclaim a live owner whose heartbeat looks stale but is refreshed within one period', async () => {
      const dir = mkDir();
      const slot = join(dir, 'visual', 'slot-0');
      mkdirSync(slot, { recursive: true });
      writeFileSync(join(slot, 'owner'), String(process.pid));
      writeFileSync(join(slot, 'token'), 'other');
      writeFileSync(join(slot, 'heartbeat'), '');
      back(join(slot, 'heartbeat'));
      const ctl = new AbortController();
      const beat = setInterval(() => utimesSync(join(slot, 'heartbeat'), new Date(), new Date()), 10);
      const waiter = acquireGateSlot('visual', { dir, pollMs: 5, heartbeatMs: 200, signal: ctl.signal });
      const outcome = await Promise.race([waiter.then(() => 'claimed'), new Promise((r) => setTimeout(() => r('waiting'), 400))]);
      clearInterval(beat);
      ctl.abort();
      await waiter.catch(() => undefined);
      expect(outcome).toBe('waiting');
      expect(readFileSync(join(slot, 'token'), 'utf8')).toBe('other');
    });

    it('keeps a live owner with no heartbeat file', async () => {
      const dir = mkDir();
      const slot = join(dir, 'visual', 'slot-0');
      mkdirSync(slot, { recursive: true });
      writeFileSync(join(slot, 'owner'), String(process.pid));
      await expect(acquireGateSlot('visual', { dir, pollMs: 5, signal: abortAfter(60) })).rejects.toThrow(/aborted/);
      expect(readFileSync(join(slot, 'owner'), 'utf8')).toBe(String(process.pid));
    });

    it('release does not delete a claim that another lease took over', async () => {
      const dir = mkDir();
      const lease = await acquireGateSlot('visual', { dir, pollMs: 5 });
      const slot = join(dir, 'visual', 'slot-0');
      writeFileSync(join(slot, 'token'), 'other');
      lease.release();
      expect(existsSync(slot)).toBe(true);
    });

    it('release does not throw when the claim folder is gone', async () => {
      const dir = mkDir();
      const lease = await acquireGateSlot('visual', { dir, pollMs: 5 });
      rmSync(join(dir, 'visual', 'slot-0'), { recursive: true, force: true });
      expect(() => lease.release()).not.toThrow();
    });

    it('the heartbeat refreshes the mtime', async () => {
      const dir = mkDir();
      const lease = await acquireGateSlot('visual', { dir, pollMs: 5, heartbeatMs: 20 });
      const beat = join(dir, 'visual', 'slot-0', 'heartbeat');
      back(beat);
      await new Promise((r) => setTimeout(r, 80));
      expect(Math.abs(Date.now() - statSync(beat).mtimeMs)).toBeLessThan(5_000);
      lease.release();
    });
  });

  describe('arrival order', () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const queueDir = (dir) => join(dir, 'visual', 'queue');
    const entryName = (at, token) => `${String(at).padStart(15, '0')}-${token}`;
    /** Bound a wait so a RED run fails instead of hanging. */
    const within = (p, ms = 1_500) => Promise.race([p, sleep(ms).then(() => undefined)]);

    it('serves waiters in arrival order', async () => {
      const dir = mkDir();
      const holder = await acquireGateSlot('visual', { dir, pollMs: 5 });
      const abortA = new AbortController();
      const abortB = new AbortController();
      const order = [];
      let a;
      let b;
      let leaseA;
      let leaseB;
      try {
        a = acquireGateSlot('visual', { dir, pollMs: 5, signal: abortA.signal }).then((lease) => {
          order.push('A');
          return lease;
        });
        await sleep(25); // A is queued first
        b = acquireGateSlot('visual', { dir, pollMs: 5, signal: abortB.signal }).then((lease) => {
          order.push('B');
          return lease;
        });
        await sleep(25);
        expect(order).toEqual([]);
        holder.release();
        leaseA = await within(a);
        expect(leaseA).toBeDefined();
        await sleep(25);
        expect(order).toEqual(['A']); // B still waits while A holds
        expect(await within(b, 100)).toBeUndefined();
        leaseA.release();
        leaseB = await within(b);
        expect(leaseB).toBeDefined();
        expect(order).toEqual(['A', 'B']);
      } finally {
        leaseB?.release();
        leaseA?.release();
        abortA.abort();
        abortB.abort();
        await Promise.allSettled([a, b].filter((p) => p !== undefined));
      }
    });

    it('a new arrival just after a release does not pass a queued waiter', async () => {
      const dir = mkDir();
      const holder = await acquireGateSlot('visual', { dir, pollMs: 5 });
      const abortA = new AbortController();
      const abortC = new AbortController();
      let gotC = false;
      let a;
      let c;
      let leaseA;
      try {
        // A polls slowly, so it is still queued when the slot is released.
        a = acquireGateSlot('visual', { dir, pollMs: 50, signal: abortA.signal });
        await sleep(40);
        holder.release();
        // C arrives right after the release, before A's next poll.
        c = acquireGateSlot('visual', { dir, pollMs: 50, signal: abortC.signal }).then((lease) => {
          gotC = true;
          return lease;
        });
        leaseA = await within(a);
        expect(leaseA).toBeDefined();
        expect(gotC).toBe(false);
        await sleep(40);
        expect(gotC).toBe(false);
      } finally {
        leaseA?.release();
        abortA.abort();
        abortC.abort();
        await Promise.allSettled([a, c].filter((p) => p !== undefined));
      }
    });

    it('an aborted waiter leaves no queue entry', async () => {
      const dir = mkDir();
      const holder = await acquireGateSlot('visual', { dir, pollMs: 5 });
      const abort = new AbortController();
      const waiter = acquireGateSlot('visual', { dir, pollMs: 5, signal: abort.signal });
      try {
        await sleep(30);
        expect(readdirSync(queueDir(dir))).toHaveLength(1);
        abort.abort();
        await expect(waiter).rejects.toThrow(/aborted/);
        expect(readdirSync(queueDir(dir))).toEqual([]);
      } finally {
        abort.abort();
        await waiter.catch(() => undefined);
        holder.release();
      }
    });

    it('leaves a file that is not a whole queue entry (a temp file mid-write) in place', async () => {
      const dir = mkDir();
      const queue = queueDir(dir);
      mkdirSync(queue, { recursive: true });
      const midWrite = join(queue, `${entryName(Date.now(), 'other')}.tmp-x`);
      const dotTmp = join(queue, '.tmp-x');
      writeFileSync(midWrite, '');
      writeFileSync(dotTmp, '');
      const lease = await acquireGateSlot('visual', { dir, pollMs: 5, alive: () => false });
      expect(existsSync(midWrite)).toBe(true);
      expect(existsSync(dotTmp)).toBe(true);
      lease.release();
    });

    it('keeps an old-mtime entry of a live pid until it stays unchanged for a full stale period (host sleep)', async () => {
      const dir = mkDir();
      const holder = await acquireGateSlot('visual', { dir, pollMs: 5 });
      const queue = queueDir(dir);
      mkdirSync(queue, { recursive: true });
      const other = join(queue, entryName(Date.now() - 60_000, 'other'));
      writeFileSync(other, String(process.pid));
      const old = new Date(Date.now() - 60_000);
      utimesSync(other, old, old);
      const abort = new AbortController();
      let got = false;
      const waiter = acquireGateSlot('visual', { dir, pollMs: 5, signal: abort.signal }).then((lease) => {
        got = true;
        return lease;
      });
      try {
        await sleep(10);
        expect(existsSync(other)).toBe(true); // first sight: only a suspect
        const now = new Date();
        utimesSync(other, now, now);
        holder.release();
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
        lease?.release();
      } finally {
        abort.abort();
        await waiter.catch(() => undefined);
        holder.release();
      }
    });

    it('shares the queue order with a host entry written in the TypeScript format', async () => {
      const dir = mkDir();
      const queue = queueDir(dir);
      mkdirSync(queue, { recursive: true });
      const hostEntry = join(queue, entryName(Date.now() - 1_000, 'host'));
      writeFileSync(hostEntry, String(process.pid));
      const abort = new AbortController();
      let got = false;
      const waiter = acquireGateSlot('visual', { dir, pollMs: 50, signal: abort.signal }).then((lease) => {
        got = true;
        return lease;
      });
      try {
        await sleep(30);
        expect(got).toBe(false); // the live host entry holds the queue
        expect(readdirSync(queue)).toHaveLength(2);
        rmSync(hostEntry, { force: true });
        const lease = await within(waiter);
        expect(lease).toBeDefined();
        expect(got).toBe(true);
        lease.release();
      } finally {
        abort.abort();
        await waiter.catch(() => undefined);
      }
    });
  });
});
