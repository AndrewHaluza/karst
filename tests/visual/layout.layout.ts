/**
 * Layout-sanity gate (project `layout`): opens EVERY settings route at each
 * SETTINGS_LAYOUT_WIDTHS (both sides of the 700 px collapse and the 320 floor) with the `realistic` corpus, plus every other registered view x
 * variant (tests/visual/variants.ts, ui:UI-R57), runs checks a–h
 * (src/ui/layout/layoutChecks.ts) and writes one shard per route x width. These
 * tests NEVER fail on geometry — the ledger verdict lives in layout.teardown.ts —
 * so a harness error is the only way they go red. No screenshots, no baselines.
 *
 * Check i (state survives a 1280→480→1280 resize) runs once per Agents hash.
 * Geometry is theme-independent, so only the dark `layout` project runs this.
 * Filter by FILE (`playwright test --project=layout <file>`) or KARST_UI_GREP,
 * never --grep: that title filter can drop the layout-teardown test.
 */
import { test } from './fixtures.js';
import { LAYOUT_HEIGHT, SETTINGS_LAYOUT_WIDTHS, layoutWidthsFor, tierFor } from '../../src/ui/layout/layoutBreakpoints.js';
import { runChecks, stateSurvivesResize, type ResizeState } from '../../src/ui/layout/layoutChecks.js';
import { collectSnapshot } from './layoutSnapshot.js';
import { readExpectations, writeShard } from './layoutShards.js';
import { resizeRouteId, settingsRoutes } from './settingsRoutes.js';
import { extraLayoutTargets } from './variants.js';

const RESIZE_NARROW = 480;
const RESIZE_WIDE = 1280;

for (const route of settingsRoutes()) {
  const openRoute = { section: route.section, ...(route.hash === undefined ? {} : { hash: route.hash }) };

  for (const width of SETTINGS_LAYOUT_WIDTHS) {
    test(`${route.id} @${width}`, async ({ gotoView, page }) => {
      await page.setViewportSize({ width, height: LAYOUT_HEIGHT });
      await gotoView('settings', { variant: 'populated', route: openRoute });
      const expectations = readExpectations(route.section);
      const snapshot = await collectSnapshot(page);
      const failures = runChecks(snapshot, expectations?.[tierFor(width)]).map((f) => ({ ...f, route: route.id, width }));
      writeShard({ route: route.id, width, failures, unchecked: expectations === undefined });
    });
  }

  if (route.section === 'agents') {
    test(`${route.id} state survives resize`, async ({ gotoView, page }) => {
      await page.setViewportSize({ width: RESIZE_WIDE, height: LAYOUT_HEIGHT });
      await gotoView('settings', { variant: 'populated', route: openRoute });
      const readState = (): Promise<ResizeState> =>
        page.evaluate(() => ({
          hash: window.location.hash,
          selected: document.querySelector('[aria-selected="true"], [aria-current="true"]')?.textContent?.trim() ?? null,
        }));
      const before = await readState();
      await page.setViewportSize({ width: RESIZE_NARROW, height: LAYOUT_HEIGHT });
      await page.waitForTimeout(100);
      await page.setViewportSize({ width: RESIZE_WIDE, height: LAYOUT_HEIGHT });
      await page.waitForTimeout(100);
      const failures = stateSurvivesResize(before, await readState()).map((f) => ({ ...f, route: resizeRouteId(route.id), width: RESIZE_NARROW }));
      writeShard({ route: resizeRouteId(route.id), width: RESIZE_NARROW, failures, unchecked: false });
    });
  }
}

// Every registered variant that is not a settings route (those run above).
for (const target of extraLayoutTargets()) {
  for (const width of layoutWidthsFor(target.view, target.variant.id)) {
    test(`${target.id} @${width}`, async ({ gotoView, page }) => {
      await page.setViewportSize({ width, height: LAYOUT_HEIGHT });
      // A settings variant with its own page route (e.g. a state on Agents › Sandbox) opens that route.
      // The route's scrollTo is screenshot-only: the layout gate measures the whole page.
      const variantRoute = target.variant.route;
      const route = target.view === 'settings' && variantRoute !== undefined
        ? { section: variantRoute.section, ...(variantRoute.hash === undefined ? {} : { hash: variantRoute.hash }) }
        : undefined;
      await gotoView(target.view, { variant: target.variant.id, ...(route === undefined ? {} : { route }) });
      // A variant that opens an overlay (baseline review) is measured with it open.
      for (const sel of target.variant.clicks ?? []) await page.locator(sel).first().click();
      // Entrance animations (toasts) shift geometry mid-flight; measure the settled page.
      await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
      // Settings expectations are keyed by section, not by the view name.
      const expectations = readExpectations(target.view === 'settings' ? variantRoute?.section ?? target.view : target.view);
      const snapshot = await collectSnapshot(page);
      const failures = runChecks(snapshot, expectations?.[tierFor(width)]).map((f) => ({ ...f, route: target.id, width }));
      writeShard({ route: target.id, width, failures, unchecked: expectations === undefined });
    });
  }
}
