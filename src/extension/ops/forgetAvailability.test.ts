import { describe, expect, it, vi } from 'vitest';
import { fakeSshProcess, type FakeSshAnswer } from '../../agent/ssh/fakeSshProcess.js';
import type { TicketPlacement } from '../../store/placement.js';
import { createForgetAvailability, type ForgetAvailabilityDeps } from './forgetAvailability.js';
import { fakeSshPlacement, fakeSshRunnerDeps, fakeTrustDir } from './fakeSshRunnerDeps.js';
import { FORGET_UNREACHABLE_MS, newForgetProbeMemory, recordForgetProbe } from './sandboxLifecycleOps.js';

const DOWN: Record<string, FakeSshAnswer> = { '# karst-ssh-probe': { code: 255, transport: true } };
const UP: Record<string, FakeSshAnswer> = { '# karst-ssh-probe': { code: 0 } };
const REASON = "ssh remote 'devbox' did not answer in two probes at least 30 s apart";

/** Let the background probe settle (fake ssh answers on a resolved promise). */
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

function harness(answers: Record<string, FakeSshAnswer>, over: Partial<ForgetAvailabilityDeps> = {}) {
  const ssh = fakeSshProcess(answers);
  let clock = 1_000;
  const onChange = vi.fn();
  const memory = newForgetProbeMemory();
  const reader = createForgetAvailability({
    memory, sshRunner: fakeSshRunnerDeps(ssh), placementOf: () => fakeSshPlacement(7),
    projectRoot: () => '/p', worktreeOf: () => '/wt', onChange, now: () => clock, ...over,
  });
  return { ssh, reader, onChange, memory, tick: (ms: number) => { clock += ms; } };
}

describe('recordForgetProbe (D830 step 5)', () => {
  it('qualifies an unknown probe at least 30 s after the first one, and only then', () => {
    const m = newForgetProbeMemory();
    expect(recordForgetProbe(m, 7, 'unknown', 1_000)).toBe(false);
    expect(recordForgetProbe(m, 7, 'unknown', 1_000 + FORGET_UNREACHABLE_MS - 1)).toBe(false);
    // The retry did not move the anchor.
    expect(m.unreachableAt.get(7)).toBe(1_000);
    expect(recordForgetProbe(m, 7, 'unknown', 1_000 + FORGET_UNREACHABLE_MS)).toBe(true);
  });

  it('fast retries qualify: probes every 20 s qualify at the third (40 s after the first)', () => {
    const m = newForgetProbeMemory();
    expect([0, 20_000, 40_000].map((t) => recordForgetProbe(m, 7, 'unknown', t))).toEqual([false, false, true]);
  });

  it('a present probe before qualifying restarts the count; absent changes nothing', () => {
    const m = newForgetProbeMemory();
    recordForgetProbe(m, 7, 'unknown', 0);
    expect(recordForgetProbe(m, 7, 'absent', 10)).toBe(false);
    expect(m.unreachableAt.get(7)).toBe(0);
    expect(recordForgetProbe(m, 7, 'present', 20)).toBe(false);
    expect(m.unreachableAt.has(7)).toBe(false);
    expect(recordForgetProbe(m, 7, 'unknown', FORGET_UNREACHABLE_MS)).toBe(false);
  });

  it('a qualified ticket stays qualified when the remote answers', () => {
    const m = newForgetProbeMemory();
    recordForgetProbe(m, 7, 'unknown', 0);
    recordForgetProbe(m, 7, 'unknown', FORGET_UNREACHABLE_MS);
    expect(recordForgetProbe(m, 7, 'present', FORGET_UNREACHABLE_MS + 1)).toBe(true);
    expect(m.unreachableAt.get(7)).toBe(0);
  });
});

describe('createForgetAvailability (D830 step 6, the dashboard)', () => {
  it('offers Forget after two failed background probes 30 s apart, and re-pushes the dashboard once', async () => {
    const h = harness(DOWN);
    expect(h.reader.read(7)).toBeUndefined();
    await settle();
    expect(h.ssh.calls).toHaveLength(1);
    // Within the 30 s window no second probe runs.
    h.tick(FORGET_UNREACHABLE_MS - 1);
    expect(h.reader.read(7)).toBeUndefined();
    await settle();
    expect(h.ssh.calls).toHaveLength(1);
    expect(h.onChange).not.toHaveBeenCalled();
    h.tick(1);
    h.reader.read(7);
    await settle();
    expect(h.ssh.calls).toHaveLength(2);
    expect(h.onChange).toHaveBeenCalledTimes(1);
    expect(h.onChange).toHaveBeenCalledWith(7);
    expect(h.reader.read(7)).toEqual({ available: true, reason: REASON });
  });

  it('never offers Forget for a remote that answers', async () => {
    const h = harness(UP);
    h.reader.read(7);
    await settle();
    h.tick(FORGET_UNREACHABLE_MS);
    expect(h.reader.read(7)).toBeUndefined();
    await settle();
    expect(h.ssh.calls).toHaveLength(2);
    expect(h.reader.read(7)).toBeUndefined();
    expect(h.onChange).not.toHaveBeenCalled();
  });

  it('with no debug seam, a throw of the re-push is still contained (no unhandled rejection)', async () => {
    const seen: unknown[] = [];
    const onRejection = (err: unknown): void => { seen.push(err); };
    process.on('unhandledRejection', onRejection);
    try {
      const h = harness(DOWN, { onChange: () => { throw new Error('push failed'); } });
      h.reader.read(7);
      await settle();
      h.tick(FORGET_UNREACHABLE_MS);
      h.reader.read(7);
      await settle();
      await new Promise((r) => setTimeout(r, 10));
      expect(h.memory.qualified.has(7)).toBe(true);
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });

  it('one probe at a time: a read during a probe starts no second one', async () => {
    const h = harness(DOWN);
    h.reader.read(7);
    h.tick(FORGET_UNREACHABLE_MS);
    h.reader.read(7);
    await settle();
    expect(h.ssh.calls).toHaveLength(1);
  });

  it('shares the history with the palette op: an already qualified ticket is offered at once', () => {
    const h = harness(DOWN);
    h.memory.qualified.add(7);
    expect(h.reader.read(7)).toEqual({ available: true, reason: REASON });
  });

  it.each<[string, Partial<ForgetAvailabilityDeps>]>([
    ['no placement', { placementOf: () => null }],
    ['a host placement', { placementOf: (): TicketPlacement => ({ backend: 'host', core: 'claude', sandboxName: null, reason: null }) }],
    ['no ssh deps', { sshRunner: undefined }],
    ['an undeclared remote', { sshRunner: fakeSshRunnerDeps(fakeSshProcess(DOWN), { remotes: () => ({}) }) }],
    ['no remotes table', { sshRunner: fakeSshRunnerDeps(fakeSshProcess(DOWN), { remotes: () => undefined }) }],
    ['an unconfirmed remote', { sshRunner: fakeSshRunnerDeps(fakeSshProcess(DOWN), { globalStorageDir: fakeTrustDir({}) }) }],
  ])('%s: undefined and no ssh call (the static rule covers it, D553)', async (_name, over) => {
    const h = harness(DOWN, over);
    h.memory.qualified.add(7);
    expect(h.reader.read(7)).toBeUndefined();
    await settle();
    expect(h.ssh.calls).toEqual([]);
  });

  it('uses the worktree as the project root when the project has none', async () => {
    const h = harness(DOWN, { projectRoot: () => undefined });
    h.reader.read(7);
    await settle();
    expect(h.ssh.calls).toHaveLength(1);
  });

  it('with no project root and no worktree, never probes (a local refusal is not an unreachable remote)', async () => {
    const h = harness(DOWN, { projectRoot: () => undefined, worktreeOf: () => undefined });
    expect(h.reader.read(7)).toBeUndefined();
    h.tick(FORGET_UNREACHABLE_MS);
    h.reader.read(7);
    await settle();
    expect(h.ssh.calls).toEqual([]);
    expect(h.memory.unreachableAt.has(7)).toBe(false);
  });

  it('a project root with no worktree probes from the project root', async () => {
    const h = harness(DOWN, { worktreeOf: () => undefined });
    h.reader.read(7);
    await settle();
    expect(h.ssh.calls).toHaveLength(1);
  });
});
