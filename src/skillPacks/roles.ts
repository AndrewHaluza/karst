/**
 * The roles a skill pack can be granted, in canonical order (D842).
 *
 * This module has no runtime imports, so the Settings webview bundle can use
 * it. `registry.ts` imports the bundled packs, and they import host code
 * (`RUNTIME_ASSETS_ROOT` reads `import.meta.url`), so the webview must never
 * import `registry.ts` at runtime.
 */
import type { SkillPackRole } from '../manifest/types.js';

export const SKILL_PACK_ROLES: readonly SkillPackRole[] = ['implementation', 'uatTester'];
