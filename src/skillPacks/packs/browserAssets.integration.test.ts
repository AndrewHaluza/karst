/**
 * The shipped pack's SKILL.md must survive the build. `readPackSkillMd` tries
 * `src/skillPacks/packs/<id>/SKILL.md` (unbundled) and
 * `dist/skill-packs/<id>/SKILL.md` (bundled); this proves the second one exists
 * after a real build and carries the same bytes, so a VSIX can never ship a
 * pack whose skill text is missing.
 *
 * The build scripts are run as the build runs them (`build-extension.mjs
 * --production` then `copy-assets.mjs`) rather than through `npm run build`,
 * which would also wipe and re-verify dist for no extra coverage.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSER_PACK, BROWSER_PACK_ID, readPackSkillMd } from './browser.js';

const ROOT = process.cwd();
const DIST_SKILL = join(ROOT, 'dist', 'skill-packs', BROWSER_PACK_ID, 'SKILL.md');

const run = (script: string): void => {
  execFileSync(process.execPath, [join('scripts', script)], {
    cwd: ROOT,
    stdio: 'pipe',
    timeout: 240_000,
  });
};

/** Every file under `dir`, as paths relative to it. */
const filesUnder = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));

describe('karst-browser pack assets', () => {
  beforeAll(() => {
    // A clean copy: the assertion below is about what the build PRODUCES.
    rmSync(join(ROOT, 'dist', 'skill-packs'), { recursive: true, force: true });
    run('build-extension.mjs');
    run('copy-assets.mjs');
  }, 300_000);

  it('copies the SKILL.md into dist/skill-packs/', () => {
    expect(existsSync(DIST_SKILL)).toBe(true);
    expect(readFileSync(DIST_SKILL, 'utf8')).toContain('name: karst-browser');
  });

  it('ships only pack assets — never the .ts modules or tests beside them', () => {
    const files = filesUnder(join(ROOT, 'dist', 'skill-packs'));
    expect(files.filter((file) => file.endsWith('.ts'))).toEqual([]);
    expect(files).toContain(join(BROWSER_PACK_ID, 'SKILL.md'));
  });

  it('reads the bundled copy through the dist asset root', () => {
    expect(readPackSkillMd(join(ROOT, 'dist'))).toBe(readFileSync(DIST_SKILL, 'utf8'));
  });

  it('renders the same body unbundled, so src and dist cannot drift', () => {
    expect(BROWSER_PACK.skillMd()).toBe(readFileSync(DIST_SKILL, 'utf8'));
  });
});
