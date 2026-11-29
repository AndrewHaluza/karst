import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addKillPending,
  addPendingStop,
  dropKillPending,
  dropPendingStop,
  hasKillPending,
  hasPendingStop,
  readSshPending,
  SSH_PENDING_FILE,
} from './sshPending.js';

const dir = (): string => mkdtempSync(join(tmpdir(), 'karst-ssh-pending-'));
const fileOf = (d: string): string => join(d, SSH_PENDING_FILE);
const ENTRY = { ticketId: 7, sandboxName: 'karst-0123abcd-7-claude' };

describe('ssh-pending.json', () => {
  it('a missing file reads as empty, without a warning', () => {
    const warnings: string[] = [];
    expect(readSshPending(dir(), (m) => warnings.push(m))).toEqual({ pendingStop: [], killPending: [] });
    expect(warnings).toEqual([]);
  });

  it('records a pending stop with mode 0600 and no temp file left behind', async () => {
    const d = dir();
    await addPendingStop(d, ENTRY);
    expect(readSshPending(d).pendingStop).toEqual([ENTRY]);
    expect(statSync(fileOf(d)).mode & 0o777).toBe(0o600);
    expect(readdirSync(d)).toEqual([SSH_PENDING_FILE]);
    expect(JSON.parse(readFileSync(fileOf(d), 'utf8'))).toEqual({ pendingStop: [ENTRY], killPending: [] });
  });

  it('is idempotent and drops exactly its own entry', async () => {
    const d = dir();
    const other = { ticketId: 8, sandboxName: 'karst-0123abcd-8-codex' };
    await addPendingStop(d, ENTRY);
    await addPendingStop(d, ENTRY);
    await addPendingStop(d, other);
    expect(readSshPending(d).pendingStop).toEqual([ENTRY, other]);
    await dropPendingStop(d, ENTRY);
    expect(hasPendingStop(readSshPending(d), ENTRY)).toBe(false);
    expect(readSshPending(d).pendingStop).toEqual([other]);
    // A drop of an absent entry writes nothing and stays clean.
    await dropPendingStop(d, ENTRY);
    expect(readSshPending(d).pendingStop).toEqual([other]);
  });

  it('keeps kill-pending keys beside the stops, add/has/drop', async () => {
    const d = dir();
    const key = 'devbox/karst-0123abcd-7-claude';
    await addPendingStop(d, ENTRY);
    await addKillPending(d, key);
    await addKillPending(d, key);
    expect(readSshPending(d)).toEqual({ pendingStop: [ENTRY], killPending: [key] });
    expect(hasKillPending(readSshPending(d), key)).toBe(true);
    await dropKillPending(d, key);
    expect(readSshPending(d)).toEqual({ pendingStop: [ENTRY], killPending: [] });
  });

  it('a corrupt file warns once and reads as empty (never half a list)', () => {
    const d = dir();
    writeFileSync(fileOf(d), '{ not json');
    const warnings: string[] = [];
    expect(readSshPending(d, (m) => warnings.push(m))).toEqual({ pendingStop: [], killPending: [] });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('corrupt');
  });

  it('a structurally wrong list is corrupt, not partially trusted', () => {
    const d = dir();
    writeFileSync(fileOf(d), JSON.stringify({ pendingStop: [{ ticketId: 0, sandboxName: 'x' }], killPending: [] }));
    const warnings: string[] = [];
    expect(readSshPending(d, (m) => warnings.push(m))).toEqual({ pendingStop: [], killPending: [] });
    expect(warnings).toHaveLength(1);
    writeFileSync(fileOf(d), JSON.stringify({ pendingStop: [], killPending: [''] }));
    expect(readSshPending(d, (m) => warnings.push(m))).toEqual({ pendingStop: [], killPending: [] });
    expect(warnings).toHaveLength(2);
  });

  it('a missing list is empty; an empty object is a valid empty record', () => {
    const d = dir();
    writeFileSync(fileOf(d), '{}');
    expect(readSshPending(d)).toEqual({ pendingStop: [], killPending: [] });
  });
});

describe('concurrent changes (D830 part C)', () => {
  it('keeps every record when kill marks and a stop land at once', async () => {
    const d = dir();
    await Promise.all([
      addKillPending(d, 'devbox/karst-0123abcd-1-claude'),
      addPendingStop(d, ENTRY),
      addKillPending(d, 'devbox/karst-0123abcd-2-claude'),
    ]);
    expect(readSshPending(d)).toEqual({
      pendingStop: [ENTRY],
      killPending: ['devbox/karst-0123abcd-1-claude', 'devbox/karst-0123abcd-2-claude'],
    });
  });

  it('a concurrent drop removes only its own record', async () => {
    const d = dir();
    await addKillPending(d, 'a/x');
    await Promise.all([dropKillPending(d, 'a/x'), addKillPending(d, 'b/y'), dropPendingStop(d, ENTRY), addPendingStop(d, ENTRY)]);
    expect(readSshPending(d)).toEqual({ pendingStop: [ENTRY], killPending: ['b/y'] });
  });
});
