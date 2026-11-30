import { describe, it, expect } from 'vitest';
import { formatAgentsHash, parseAgentsHash } from './agentsRoute.js';

describe('agents route', () => {
  it('parses roles with selection and compare', () => {
    expect(parseAgentsHash('#agents/roles/review?compare=opus')).toEqual({ tab: 'roles', selected: 'review', compare: 'opus' });
  });
  it('parses a profile selection', () => {
    expect(parseAgentsHash('#agents/profiles/reviewer')).toEqual({ tab: 'profiles', selected: 'reviewer' });
    expect(parseAgentsHash('#agents/profiles')).toEqual({ tab: 'profiles' });
  });
  it('parses the accounts tab with an optional core', () => {
    expect(parseAgentsHash('#agents/accounts')).toEqual({ tab: 'accounts' });
    expect(parseAgentsHash('#agents/accounts/codex')).toEqual({ tab: 'accounts', selected: 'codex' });
    expect(parseAgentsHash(formatAgentsHash({ tab: 'accounts', selected: 'claude' }))).toEqual({ tab: 'accounts', selected: 'claude' });
  });
  it('parses and formats an account row link', () => {
    expect(parseAgentsHash('#agents/accounts/claude/work%20a')).toEqual({ tab: 'accounts', selected: 'claude', account: 'work a' });
    const route = { tab: 'accounts', selected: 'claude', account: 'a/b' } as const;
    expect(parseAgentsHash(formatAgentsHash(route))).toEqual(route);
    expect(formatAgentsHash({ tab: 'accounts', account: 'x' })).toBe('#agents/accounts'); // no core: the account is dropped
  });
  it('redirects old Presets links and unknown hashes to the Roles tab', () => {
    expect(parseAgentsHash('#presets')).toEqual({ tab: 'roles' });
    expect(parseAgentsHash('#presets/x?compare=a')).toEqual({ tab: 'roles' });
    expect(parseAgentsHash('')).toEqual({ tab: 'roles' });
    expect(parseAgentsHash('#agents/wibble')).toEqual({ tab: 'roles' });
  });
  it('round-trips, encoding names', () => {
    const route = { tab: 'roles', selected: 'review', compare: 'OC go\\CC opus' } as const;
    expect(parseAgentsHash(formatAgentsHash(route))).toEqual(route);
    const prof = { tab: 'profiles', selected: 'a b' } as const;
    expect(parseAgentsHash(formatAgentsHash(prof))).toEqual(prof);
  });
  it('tolerates a malformed escape', () => {
    expect(parseAgentsHash('#agents/profiles/%E0%A4%A')).toEqual({ tab: 'profiles', selected: '%E0%A4%A' });
  });
});

describe('agentsRoute sandbox', () => {
  it('parses and formats #agents/sandbox', () => {
    expect(parseAgentsHash('#agents/sandbox')).toEqual({ tab: 'sandbox' });
    expect(formatAgentsHash({ tab: 'sandbox' })).toBe('#agents/sandbox');
  });
});

describe('agentsRoute channels', () => {
  it('parses and formats #agents/channels with and without a core', () => {
    expect(parseAgentsHash('#agents/channels')).toEqual({ tab: 'channels' });
    expect(formatAgentsHash({ tab: 'channels' })).toBe('#agents/channels');
    expect(parseAgentsHash('#agents/channels/codex')).toEqual({ tab: 'channels', selected: 'codex' });
    expect(parseAgentsHash(formatAgentsHash({ tab: 'channels', selected: 'codex' }))).toEqual({
      tab: 'channels',
      selected: 'codex',
    });
  });

  it('keeps an unknown core so the tab can fall back to the first core', () => {
    expect(parseAgentsHash('#agents/channels/some-retired-core')).toEqual({
      tab: 'channels',
      selected: 'some-retired-core',
    });
  });
});

describe('agentsRoute skills', () => {
  it('round-trips #agents/skills (T1430)', () => {
    expect(parseAgentsHash('#agents/skills')).toEqual({ tab: 'skills' });
    expect(formatAgentsHash({ tab: 'skills' })).toBe('#agents/skills');
    expect(parseAgentsHash(formatAgentsHash({ tab: 'skills' }))).toEqual({ tab: 'skills' });
  });

  it('ignores a selection on the Skills tab', () => {
    expect(parseAgentsHash('#agents/skills/extra')).toEqual({ tab: 'skills' });
  });
});
