import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { addSshStray, dropSshStray, dropSshStraysOfTicket, readSshStrays, SSH_STRAYS_FILE } from './sshStrays.js';

function dirWith(content?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'karst-ssh-strays-'));
  if (content !== undefined) writeFileSync(join(dir, SSH_STRAYS_FILE), content);
  return dir;
}

const record = { remote: 'devbox', path: '/srv/karst/karst-ab12cd34-7-claude', ticketId: 7, forgottenAt: '2026-01-02T03:04:05.000Z' };

describe('readSshStrays (D824, edit 2)', () => {
  it('a missing file is an empty list', () => {
    expect(readSshStrays(dirWith())).toEqual([]);
  });
  it('reads the open records', () => {
    expect(readSshStrays(dirWith(JSON.stringify([record])))).toEqual([record]);
  });
  it('a corrupt JSON file warns once and is empty', () => {
    const warn = vi.fn();
    expect(readSshStrays(dirWith('{not json'), warn)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignoring corrupt'));
  });
  it('a non-array file warns and is empty', () => {
    const warn = vi.fn();
    expect(readSshStrays(dirWith(JSON.stringify({ remote: 'devbox' })), warn)).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
  it('one invalid record makes the whole file untrustworthy: warns and none is used', () => {
    const warn = vi.fn();
    const bad = [{ ...record, ticketId: 0 }, { ...record, remote: '' }, { ...record, path: 3 }, { ...record, forgottenAt: null }, null];
    for (const entry of bad) {
      expect(readSshStrays(dirWith(JSON.stringify([record, entry])), warn)).toEqual([]);
    }
    expect(warn).toHaveBeenCalledTimes(bad.length);
  });
  it('an unreadable path that is not ENOENT warns and is empty', () => {
    const warn = vi.fn();
    // A regular file where the directory is expected: the joined path fails with ENOTDIR.
    const dir = mkdtempSync(join(tmpdir(), 'karst-ssh-strays-'));
    const file = join(dir, 'placeholder');
    writeFileSync(file, '');
    expect(readSshStrays(file, warn)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot read'));
  });
});

describe('the stray writer (D830)', () => {
  it('writes one record, mode 0600, next to ssh-trust.json, atomically', async () => {
    const dir = dirWith();
    await addSshStray(dir, record);
    const file = join(dir, SSH_STRAYS_FILE);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readSshStrays(dir)).toEqual([record]);
    // No temp file is left behind.
    expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('a second Forget of the same workspace refreshes it instead of duplicating it', async () => {
    const dir = dirWith();
    await addSshStray(dir, record);
    const later = { ...record, forgottenAt: '2026-02-03T04:05:07.000Z' };
    await addSshStray(dir, later);
    expect(readSshStrays(dir)).toEqual([later]);
  });

  it('a record with an optional userHost keeps the plain records readable', async () => {
    const dir = dirWith(JSON.stringify([record]));
    await addSshStray(dir, { ...record, remote: 'other', path: '/x/y', userHost: 'dev@other:22' });
    expect(readSshStrays(dir)).toEqual([record, { ...record, remote: 'other', path: '/x/y', userHost: 'dev@other:22' }]);
  });

  it('a non-string userHost makes the whole file untrustworthy', () => {
    const warn = vi.fn();
    expect(readSshStrays(dirWith(JSON.stringify([{ ...record, userHost: 22 }])), warn)).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ignoring corrupt'));
  });

  it('dropSshStray removes one record and keeps the others', async () => {
    const dir = dirWith();
    const other = { ...record, remote: 'other', path: '/x/y' };
    await addSshStray(dir, other);
    await dropSshStray(dir, record);
    expect(readSshStrays(dir)).toEqual([other]);
  });

  it('dropSshStraysOfTicket removes every record of one ticket', async () => {
    const dir = dirWith();
    await addSshStray(dir, { ...record, path: '/x/y' });
    await addSshStray(dir, { ...record, ticketId: 8, path: '/x/z' });
    await dropSshStraysOfTicket(dir, 7);
    expect(readSshStrays(dir).map((r) => r.ticketId)).toEqual([8]);
  });
});

describe('concurrent changes', () => {
  it('keeps every record when two forgets and a drop land at once', async () => {
    const dir = dirWith();
    const other = { ...record, path: '/srv/karst/karst-ab12cd34-8-claude', ticketId: 8 };
    const third = { ...record, path: '/srv/karst/karst-ab12cd34-9-claude', ticketId: 9 };
    await addSshStray(dir, third);
    await Promise.all([addSshStray(dir, record), addSshStray(dir, other), dropSshStraysOfTicket(dir, 9), dropSshStray(dir, { remote: 'devbox', path: 'nothing' })]);
    expect(readSshStrays(dir)).toEqual([record, other]);
  });
});
