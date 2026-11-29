import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveSkillPacks, type SkillPack } from '../registry.js';
import {
  BROWSER_PACK_ID,
  BROWSER_PACK_LABEL,
  CHROME_DEVTOOLS_MCP_VERSION,
  MAC_CHROME_PATH,
  browserPack,
  isExecutableFile,
  readPackSkillMd,
  realBrowserHostProbe,
  resolveCommandOnHost,
  type BrowserHostProbe,
  type CommandHost,
} from './browser.js';

/** A host with `npx` and Chrome, without needing either: nothing is spawned. */
function hostWith(over: Partial<BrowserHostProbe> = {}): BrowserHostProbe {
  return {
    platform: 'darwin',
    resolve: (command) => (command === 'npx' ? '/opt/homebrew/bin/npx' : null),
    exists: (path) => path === MAC_CHROME_PATH,
    env: {},
    ...over,
  };
}

const pack = (over: Partial<BrowserHostProbe> = {}): SkillPack => browserPack({ host: hostWith(over) });

const dirs: string[] = [];
function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('the pinned server', () => {
  it('is one exact release of chrome-devtools-mcp — never latest, never a range', () => {
    expect(CHROME_DEVTOOLS_MCP_VERSION).toBe('1.14.0');
  });

  it('pins the version and always isolates the profile, headless on request', () => {
    expect(pack().server({ headless: true })).toEqual({
      command: 'npx',
      args: [
        '-y',
        'chrome-devtools-mcp@1.14.0',
        '--isolated=true',
        '--executablePath=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '--headless=true',
      ],
    });
  });

  it('leaves the browser visible in an interactive session', () => {
    const args = pack().server({ headless: false }).args;
    expect(args).toEqual([
      '-y',
      'chrome-devtools-mcp@1.14.0',
      '--isolated=true',
      '--executablePath=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ]);
    expect(args.some((arg) => arg.startsWith('--headless'))).toBe(false);
  });

  it('never launches the user profile: --isolated is unconditional', () => {
    for (const headless of [true, false]) {
      expect(pack().server({ headless }).args).toContain('--isolated=true');
    }
  });

  it('refuses to launch when Chrome is gone after available() said yes', () => {
    expect(() => pack({ exists: () => false }).server({ headless: true })).toThrow(/Chrome/);
  });
});

describe('available', () => {
  it('reports a host with npx and Chrome as usable', () => {
    expect(pack().available()).toEqual({ ok: true });
  });

  it('names the missing npx', () => {
    const availability = pack({ resolve: () => null }).available();
    expect(availability).toEqual({
      ok: false,
      reason:
        'npx is not on PATH — chrome-devtools-mcp is started through npx, so install Node.js/npm or put npx on PATH',
    });
  });

  it('names the missing Chrome and where it looked', () => {
    expect(pack({ exists: () => false }).available()).toEqual({
      ok: false,
      reason: `Google Chrome was not found (looked for ${MAC_CHROME_PATH}) — install Google Chrome to use this pack`,
    });
  });

  it('finds a Linux Chrome under any of its PATH names', () => {
    const found = pack({
      platform: 'linux',
      exists: () => false,
      resolve: (command) =>
        command === 'npx' ? '/usr/bin/npx' : command === 'chromium' ? '/usr/bin/chromium' : null,
    });
    expect(found.available()).toEqual({ ok: true });
    expect(found.server({ headless: true }).args).toContain('--executablePath=/usr/bin/chromium');
  });

  it('prefers the first Linux name that resolves', () => {
    const found = pack({
      platform: 'linux',
      exists: () => false,
      resolve: (command) => (command === 'npx' ? '/usr/bin/npx' : `/usr/bin/${command}`),
    });
    expect(found.server({ headless: true }).args).toContain('--executablePath=/usr/bin/google-chrome');
  });

  it('finds Chrome under Program Files on Windows', () => {
    const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const found = pack({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files' },
      exists: (path) => path === chrome,
    });
    expect(found.available()).toEqual({ ok: true });
    expect(found.server({ headless: false }).args).toContain(`--executablePath=${chrome}`);
  });

  it('falls back to Program Files (x86) on Windows', () => {
    const chrome = 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
    const found = pack({
      platform: 'win32',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      exists: (path) => path === chrome,
    });
    expect(found.available()).toEqual({ ok: true });
    expect(found.server({ headless: true }).args).toContain(`--executablePath=${chrome}`);
  });

  it('reports no Chrome on Windows when neither Program Files holds it', () => {
    const found = pack({
      platform: 'win32',
      env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      exists: () => false,
    });
    expect(found.available()).toEqual({
      ok: false,
      reason:
        'Google Chrome was not found (looked for %ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe) — install Google Chrome to use this pack',
    });
  });
});

describe('resolveCommandOnHost', () => {
  const host = (over: Partial<CommandHost> = {}): CommandHost => ({
    platform: 'linux',
    pathVar: '/nonexistent:/opt/bin',
    pathExt: '.COM;.EXE;.BAT;.CMD',
    exists: (path) => path === '/opt/bin/tool',
    isExecutable: () => true,
    ...over,
  });

  it('looks a bare name up as written on POSIX, skipping empty PATH entries', () => {
    expect(resolveCommandOnHost(host(), 'tool')).toBe('/opt/bin/tool');
    expect(resolveCommandOnHost(host({ exists: () => false }), 'tool')).toBeNull();
  });

  it('skips a file this user cannot execute', () => {
    expect(resolveCommandOnHost(host({ isExecutable: () => false }), 'tool')).toBeNull();
  });

  it('uses the Windows PATHEXT lookup on win32', () => {
    const windows = host({
      platform: 'win32',
      pathVar: 'C:\\bin',
      exists: (path) => path === 'C:\\bin\\npx.cmd',
    });
    expect(resolveCommandOnHost(windows, 'npx')).toBe('C:\\bin\\npx.cmd');
  });
});

describe('isExecutableFile', () => {
  it('accepts an executable file and rejects a plain one', () => {
    const dir = makeDir('karst-browser-exe-');
    const exe = join(dir, 'tool');
    const plain = join(dir, 'plain');
    writeFileSync(exe, '#!/bin/sh\n');
    chmodSync(exe, 0o755);
    writeFileSync(plain, 'not executable\n');
    expect(isExecutableFile(exe)).toBe(true);
    expect(isExecutableFile(plain)).toBe(false);
    expect(isExecutableFile(join(dir, 'missing'))).toBe(false);
  });
});

describe('the live host', () => {
  it('reads npx from the process PATH', () => {
    const dir = makeDir('karst-browser-path-');
    const npx = join(dir, 'karst-browser-test-npx');
    writeFileSync(npx, '#!/bin/sh\n');
    chmodSync(npx, 0o755);
    const saved = process.env.PATH;
    process.env.PATH = dir;
    try {
      const probe = realBrowserHostProbe();
      expect(probe.platform).toBe(process.platform);
      expect(probe.resolve('karst-browser-test-npx')).toBe(npx);
      expect(probe.resolve('karst-browser-test-absent')).toBeNull();
    } finally {
      process.env.PATH = saved;
    }
  });
});

describe('skillMd and promptNote', () => {
  it('reads the packaged SKILL.md, frontmatter and rules included', () => {
    const body = pack().skillMd();
    expect(body.startsWith('---\nname: karst-browser\n')).toBe(true);
    expect(body).toMatch(/\ndescription: .+\S/);
    expect(body).toMatch(/localhost/);
    expect(body).toMatch(/real credential/i);
    expect(body).toMatch(/console/i);
    expect(body).toMatch(/report it as a finding/i);
    expect(body).toMatch(/close the pages/i);
  });

  it('reads src/skillPacks/packs/<id>/SKILL.md when unbundled', () => {
    const root = makeDir('karst-browser-src-');
    const file = join(root, 'skillPacks', 'packs', BROWSER_PACK_ID, 'SKILL.md');
    mkdirSync(join(root, 'skillPacks', 'packs', BROWSER_PACK_ID), { recursive: true });
    writeFileSync(file, 'unbundled');
    expect(readPackSkillMd(root)).toBe('unbundled');
  });

  it('reads dist/skill-packs/<id>/SKILL.md in the shipped extension', () => {
    const root = makeDir('karst-browser-dist-');
    const file = join(root, 'skill-packs', BROWSER_PACK_ID, 'SKILL.md');
    mkdirSync(join(root, 'skill-packs', BROWSER_PACK_ID), { recursive: true });
    writeFileSync(file, 'bundled');
    expect(readPackSkillMd(root)).toBe('bundled');
  });

  it('fails loudly when neither tree carries the skill', () => {
    const root = makeDir('karst-browser-empty-');
    expect(() => readPackSkillMd(root)).toThrow(/SKILL\.md/);
  });

  it('tells a headless role which tools it has', () => {
    expect(pack().promptNote).toContain('mcp__karst-browser__*');
    expect(pack().promptNote).toMatch(/Repositories\/servers/);
    expect(pack().promptNote).toMatch(/done-when/);
    expect(pack().promptNote).not.toContain('\n');
  });
});

describe('the bundled pack', () => {
  it('is the karst-browser pack, labelled, described, for both roles', () => {
    expect(BROWSER_PACK_ID).toBe('karst-browser');
    expect(BROWSER_PACK_LABEL).toBe('Browser control');
    const shipped = pack();
    expect(shipped.id).toBe('karst-browser');
    expect(shipped.label).toBe('Browser control');
    expect(shipped.description).toBe('Drive the installed Chrome to check a running web UI');
    expect(shipped.roles).toEqual(['implementation', 'uatTester']);
  });

  it('is off by default: no manifest block grants it to any role', () => {
    for (const role of ['implementation', 'uatTester'] as const) {
      expect(resolveSkillPacks(undefined, role, { headless: true }, [pack()])).toEqual({
        active: [],
        skipped: [],
      });
    }
  });
});
