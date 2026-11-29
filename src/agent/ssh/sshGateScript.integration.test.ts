import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gateScript, gatePaths, killGateScript, sweepScript } from './sshGateScript.js';

/**
 * The kill and sweep scripts against a real process group under every remote
 * `/bin/sh` flavour on this machine. dash (Debian and Ubuntu `/bin/sh`)
 * rejects `kill -- -<pgid>`, so a script that uses `--` leaves the gate alive.
 */

const run = promisify(execFile);
const RUN_ID = 'abcdef0123456789';
const HAS_SETSID = ['/usr/bin/setsid', '/bin/setsid'].some((p) => existsSync(p));
const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash'].filter((s) => existsSync(s));

let ws: string;
let group: ChildProcess | undefined;

/** A detached `sleep`: its pid is the id of a new process group. */
async function startGroup(): Promise<{ pid: number; exited: Promise<void> }> {
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  group = child;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', () => resolve());
    child.once('error', reject);
  });
  return { pid: child.pid!, exited };
}

function within(ms: number, p: Promise<void>): Promise<'exited' | 'alive'> {
  return Promise.race([p.then(() => 'exited' as const), new Promise<'alive'>((r) => setTimeout(() => r('alive'), ms))]);
}

beforeEach(async () => {
  ws = await mkdtemp(join(tmpdir(), 'karst-ssh-gate-'));
});

afterEach(async () => {
  if (group?.exitCode === null && group.signalCode === null) group.kill('SIGKILL');
  group = undefined;
  await rm(ws, { recursive: true, force: true });
});

describe.each(SHELLS)('gate kill under %s', (shell) => {
  it('killGateScript ends the group and removes its pgid file', async () => {
    const { pid, exited } = await startGroup();
    const { pgidFile } = gatePaths(ws, RUN_ID);
    await writeFile(pgidFile, `${String(pid)}\n`);
    await run(shell, ['-c', killGateScript(ws, RUN_ID, pid, 2)]);
    expect(await within(3000, exited)).toBe('exited');
    expect(await readdir(ws)).toEqual([]);
  }, 15_000);

  it('sweepScript ends an orphan group', async () => {
    const { pid, exited } = await startGroup();
    await writeFile(gatePaths(ws, RUN_ID).pgidFile, `${String(pid)}\n`);
    await run(shell, ['-c', sweepScript(ws, [])]);
    expect(await within(3000, exited)).toBe('exited');
    expect(await readdir(ws)).toEqual([]);
  }, 15_000);

  it('sweepScript keeps a group whose wrapper is alive (a live gate of another window)', async () => {
    const { pid, exited } = await startGroup();
    const { pgidFile, ownerFile } = gatePaths(ws, RUN_ID);
    await writeFile(pgidFile, `${String(pid)}\n`);
    await writeFile(ownerFile, `${String(process.pid)}\n`);
    await run(shell, ['-c', sweepScript(ws, [])]);
    expect(await within(1500, exited)).toBe('alive');
    expect((await readdir(ws)).sort()).toEqual([`gate-${RUN_ID}.owner`, `gate-${RUN_ID}.pgid`]);
  }, 15_000);

  it('sweepScript kills ONLY the orphan, and never a run id the registry reports live', async () => {
    const LIVE = 'fedcba9876543210';
    const live = await startGroup();
    const orphan = await startGroup();
    await writeFile(gatePaths(ws, LIVE).pgidFile, `${String(live.pid)}\n`);
    await writeFile(gatePaths(ws, RUN_ID).pgidFile, `${String(orphan.pid)}\n`);
    await run(shell, ['-c', sweepScript(ws, [LIVE])]);
    expect(await within(2000, orphan.exited)).toBe('exited');
    expect(await within(1000, live.exited)).toBe('alive');
    expect((await readdir(ws)).sort()).toEqual([`gate-${LIVE}.pgid`]);
  }, 15_000);

  it('sweepScript escalates TERM to KILL for a group that ignores TERM, then removes its file', async () => {
    const stubborn = spawn('sh', ['-c', 'trap "" TERM; sleep 30'], { detached: true, stdio: 'ignore' });
    group = stubborn;
    const exited = new Promise<void>((resolve) => stubborn.once('exit', () => resolve()));
    await new Promise<void>((resolve, reject) => {
      stubborn.once('spawn', () => resolve());
      stubborn.once('error', reject);
    });
    await writeFile(gatePaths(ws, RUN_ID).pgidFile, `${String(stubborn.pid)}\n`);
    await run(shell, ['-c', sweepScript(ws, [], 1)], { timeout: 10_000 });
    expect(await within(4000, exited)).toBe('exited');
    expect(await readdir(ws)).toEqual([]);
  }, 20_000);

  it('sweepScript ends a group whose wrapper is dead, and removes its owner file', async () => {
    const dead = spawn('true');
    await new Promise<void>((resolve) => dead.once('exit', () => resolve()));
    const { pid, exited } = await startGroup();
    const { pgidFile, ownerFile } = gatePaths(ws, RUN_ID);
    await writeFile(pgidFile, `${String(pid)}\n`);
    await writeFile(ownerFile, `${String(dead.pid)}\n`);
    await run(shell, ['-c', sweepScript(ws, [])]);
    expect(await within(3000, exited)).toBe('exited');
    expect(await readdir(ws)).toEqual([]);
  }, 15_000);

  it.skipIf(!HAS_SETSID)('gateScript writes the wrapper pid and removes both files when it exits', async () => {
    const { ownerFile } = gatePaths(ws, RUN_ID);
    const env = join(ws, 'env.sh');
    await writeFile(env, '');
    const script = gateScript({ workspace: ws, runId: RUN_ID, cwd: ws, envFile: env, command: 'sh', args: ['-c', `cat ${ownerFile} > ${ws}/seen`] });
    await run(shell, ['-c', script]).catch(() => undefined);
    expect((await readdir(ws)).sort()).toEqual(['env.sh', 'gates', 'seen']);
    expect(await readFile(join(ws, 'seen'), 'utf8')).toMatch(/^\d+\n$/);
  }, 15_000);
});
