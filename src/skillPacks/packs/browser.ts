/**
 * `karst-browser` — the first bundled skill pack (`@arch:SKILLPACKS`).
 *
 * It gives a role browser control by launching `chrome-devtools-mcp` (pinned to
 * one exact release, started through `npx`) against the Chrome installed on the
 * HOST. The profile is always a temporary one (`--isolated=true`), so no user
 * login, cookie or extension ever reaches the agent. There is no bundled
 * browser and no Playwright download: without Chrome or `npx` the pack is
 * unavailable, `available()` says which one is missing, and the seam skips it
 * with a host event instead of failing the run.
 *
 * The server has no URL allowlist, so "only the ticket's servers and
 * localhost" is guidance in the SKILL.md, not enforcement. The pack is OFF by
 * default: a manifest must name it under `skillPacks`.
 */

import { readFileSync, existsSync, accessSync, constants } from 'node:fs';
import { delimiter, join, win32 } from 'node:path';
import { resolveOnPath, realShimEnv } from '../../runtime/command.js';
import { RUNTIME_ASSETS_ROOT } from '../../runtimeAssetsRoot.js';
import type { McpServerEntry } from '../../agent/mcpConfig.js';
import type { SkillPack, SkillPackContext } from '../registry.js';

export const BROWSER_PACK_ID = 'karst-browser';
export const BROWSER_PACK_LABEL = 'Browser control';

/**
 * The exact `chrome-devtools-mcp` release to run — never `latest`, never a
 * range. A bump is a deliberate change: confirm the flags with
 * `npx -y chrome-devtools-mcp@<version> --help` before moving it.
 */
export const CHROME_DEVTOOLS_MCP_VERSION = '1.14.0';

const CHROME_DEVTOOLS_MCP_PACKAGE = 'chrome-devtools-mcp';

/** Chrome's install location on macOS (the .app bundle's own binary). */
export const MAC_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** The names a Linux distribution installs Chrome/Chromium under. */
const LINUX_CHROME_NAMES: readonly string[] = [
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
];

/**
 * What this machine offers the pack. Injecting it keeps the tests free of a
 * real Chrome and a real PATH.
 */
export interface BrowserHostProbe {
  readonly platform: NodeJS.Platform;
  /** The path a bare command (a binary name) would run from, or null. */
  resolve(command: string): string | null;
  /** True when an absolute path exists. */
  exists(path: string): boolean;
  /** Environment variables the Windows install locations come from. */
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** What a PATH lookup needs; injectable so both platforms are testable anywhere. */
export interface CommandHost {
  readonly platform: NodeJS.Platform;
  readonly pathVar: string;
  /** PATHEXT, `;`-separated (Windows only). */
  readonly pathExt: string;
  exists(path: string): boolean;
  isExecutable(path: string): boolean;
}

/**
 * PATH lookup for a host this process runs on. `resolveOnPath` models WINDOWS
 * lookup (it appends PATHEXT), so it is used only there; elsewhere a bare name
 * is looked up as written and must be executable.
 */
export function resolveCommandOnHost(host: CommandHost, command: string): string | null {
  if (host.platform === 'win32') {
    return resolveOnPath(command, {
      platform: host.platform,
      pathVar: host.pathVar,
      pathExt: host.pathExt,
      exists: host.exists,
    });
  }
  for (const dir of host.pathVar.split(delimiter)) {
    if (dir.length === 0) continue;
    const candidate = join(dir, command);
    if (!host.exists(candidate) || !host.isExecutable(candidate)) continue;
    return candidate;
  }
  return null;
}

/** True when the file exists and this user may execute it. */
export function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The live host: PATH, filesystem and install directories as they are now. */
export function realBrowserHostProbe(): BrowserHostProbe {
  const shim = realShimEnv();
  const host: CommandHost = {
    platform: shim.platform,
    pathVar: shim.pathVar,
    pathExt: shim.pathExt,
    exists: existsSync,
    isExecutable: isExecutableFile,
  };
  return {
    platform: process.platform,
    resolve: (command) => resolveCommandOnHost(host, command),
    exists: existsSync,
    env: process.env,
  };
}

/** Chrome's executable for this host, or null when it is not installed. */
export function chromeExecutable(probe: BrowserHostProbe): string | null {
  if (probe.platform === 'darwin') {
    return probe.exists(MAC_CHROME_PATH) ? MAC_CHROME_PATH : null;
  }
  if (probe.platform === 'win32') {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)']) {
      const base = probe.env[key];
      if (!base) continue;
      const candidate = win32.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe');
      if (probe.exists(candidate)) return candidate;
    }
    return null;
  }
  for (const name of LINUX_CHROME_NAMES) {
    const found = probe.resolve(name);
    if (found !== null) return found;
  }
  return null;
}

/** What was searched, so a miss names it instead of only saying "not found". */
function chromeSearchText(platform: NodeJS.Platform): string {
  if (platform === 'darwin') return MAC_CHROME_PATH;
  if (platform === 'win32') return '%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe';
  return LINUX_CHROME_NAMES.join(', ');
}

/** The SKILL.md's path under the src tree, and under the built `dist/` tree. */
const SKILL_MD_CANDIDATES: readonly string[] = [
  join('skillPacks', 'packs', BROWSER_PACK_ID, 'SKILL.md'),
  join('skill-packs', BROWSER_PACK_ID, 'SKILL.md'),
];

/**
 * Read the pack's SKILL.md. `assetsRoot` is `RUNTIME_ASSETS_ROOT`, which is
 * `src/` unbundled and `dist/` in the shipped extension — `scripts/copy-assets.mjs`
 * mirrors `src/skillPacks/packs/` to `dist/skill-packs/`, so one of the two
 * candidates resolves in each world.
 */
export function readPackSkillMd(assetsRoot: string = RUNTIME_ASSETS_ROOT): string {
  for (const relative of SKILL_MD_CANDIDATES) {
    const candidate = join(assetsRoot, relative);
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8');
  }
  throw new Error(
    `karst: skill pack ${BROWSER_PACK_ID} has no SKILL.md under ${assetsRoot} (looked in ${SKILL_MD_CANDIDATES.join(', ')})`,
  );
}

export interface BrowserPackDeps {
  /** The host to probe; defaults to the live machine. */
  readonly host?: BrowserHostProbe;
  /** Where the SKILL.md lives; defaults to `RUNTIME_ASSETS_ROOT`. */
  readonly assetsRoot?: string;
}

/**
 * The pack, with its host probe (and asset root) injectable for tests. The
 * shipped registry uses the live `BROWSER_PACK` below.
 */
export function browserPack(deps: BrowserPackDeps = {}): SkillPack {
  const probe = deps.host ?? realBrowserHostProbe();
  return {
    id: BROWSER_PACK_ID,
    label: BROWSER_PACK_LABEL,
    description: 'Drive the installed Chrome to check a running web UI',
    roles: ['implementation', 'uatTester'],
    skillMd: () => readPackSkillMd(deps.assetsRoot),
    promptNote:
      'Browser tools (mcp__karst-browser__*) are available: open the ticket\'s servers from the ' +
      'Repositories/servers section and check the done-when criteria in the running app; report what you saw.',
    server: ({ headless }: SkillPackContext): McpServerEntry => {
      const chrome = chromeExecutable(probe);
      if (chrome === null) {
        // The seam calls `available()` first, so this only fires if Chrome
        // vanished in between: a clear error beats launching another browser.
        throw new Error(
          `karst: skill pack ${BROWSER_PACK_ID} has no Chrome to launch (looked for ${chromeSearchText(probe.platform)})`,
        );
      }
      const args = [
        '-y',
        `${CHROME_DEVTOOLS_MCP_PACKAGE}@${CHROME_DEVTOOLS_MCP_VERSION}`,
        // Never the user's profile: a temporary one, cleaned up on close.
        '--isolated=true',
        `--executablePath=${chrome}`,
      ];
      if (headless) args.push('--headless=true');
      return { command: 'npx', args };
    },
    available: () => {
      if (probe.resolve('npx') === null) {
        return {
          ok: false,
          reason:
            'npx is not on PATH — chrome-devtools-mcp is started through npx, so install Node.js/npm or put npx on PATH',
        };
      }
      const chrome = chromeExecutable(probe);
      if (chrome === null) {
        return {
          ok: false,
          reason: `Google Chrome was not found (looked for ${chromeSearchText(probe.platform)}) — install Google Chrome to use this pack`,
        };
      }
      return { ok: true };
    },
  };
}

/** The shipped pack: the live host and the packaged SKILL.md. */
export const BROWSER_PACK: SkillPack = browserPack();
