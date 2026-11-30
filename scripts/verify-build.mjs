// Post-build smoke verification. Runs as the final step of `npm run build`
// so a shipped VSIX missing an entrypoint (e.g. dist/cli/main.js — the
// agent-facing CLI, a separate esbuild bundle from dist/extension.js; see
// docs/arch/cli.md) can never ship silently again.
//
// This is a build script, not an extension-host path — spawnSync here does
// not violate the "spawnSync is banned on any gate path" invariant.
import { existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const REQUIRED_ARTIFACTS = [
  'dist/extension.js',
  'dist/cli/main.js',
  'dist/sandbox/opencode/allowlist-proxy.mjs',
  'dist/sandbox/opencode/Dockerfile',
  // The generated, type-checked webview message-sender bundles. A missing one
  // means every control in that webview silently no-ops at runtime, so the
  // shipped VSIX must never omit it. The dashboard sender is its own bundle;
  // the settings sender folded into `app.webview.js` at phase 4 (NDL-126 §8.4),
  // so the settings sender is verified through the app bundle below.
  'dist/ui/dashboard/webviewSend.webview.js',
  'dist/ui/dashboard/app.webview.js',
  'dist/ui/resources/app.webview.js',
  'dist/ui/shared/anchoredPopover.webview.js',
  'dist/ui/sidebar/app.webview.js',
  'dist/ui/settings/app.webview.js',
  // The UAT harness evidence runner: harnessRunnerPath() joins RUNTIME_ASSETS_ROOT with
  // this path (T1202: a wrong path gave MODULE_NOT_FOUND in the Tester run).
  'dist/workflow/uat/harnessRunner.mjs',
  // The direct-run recorder: directRunRecorderPath() joins RUNTIME_ASSETS_ROOT with this path.
  'dist/workflow/uat/directRunRecorder.mjs',
  // The bundled skill packs' SKILL.md (`src/skillPacks/packs/<id>/SKILL.md`,
  // read through RUNTIME_ASSETS_ROOT; copy-assets mirrors it to dist/skill-packs/).
  'dist/skill-packs/karst-browser/SKILL.md',
];

// NDL-126 §7 budget: React 19 production + ReactDOM is ~190 KB min, so a
// settings app bundle far over 350 KB means something unintended got bundled in.
// Raised 350 → 354 KB for the multi-service Services editor (named `services:`
// map per repository: per-service blocks, split/add/remove, repo/service
// dependency targets), which added ~4 KB of genuine app code on a ~356 KB base.
// Raised 354 → 356 KB for the pending-outputs panel on the Approaches card (~1.3 KB).
// Raised 356 → 358 KB for the aligned Roles table (KarstMark, SourceCell and the
// one-grid cell contract, ~1.4 KB).
// Raised 358 → 360 KB independently by two branches that landed together: the
// per-repository `ship.exclude` list on the Repositories card (the exclude chips
// + composer) and per-repo git convention overrides (three template fields plus
// a per-repo preview on the same card). Each fit under 360 KB alone, but the
// merged bundle — both features' genuine app code in one build — is 369221
// bytes, so the merged cap is raised 360 → 362 KB (~1.4 KB headroom).
// Raised 362 → 364 KB for the sandbox backend panel on the Agents page (selector,
// per-core effective-backend line, sbx/docker status; ~1.5 KB of genuine app code
// plus the shared pure `deriveEffectiveBackends`).
// Raised 364 → 366 KB when the sandbox branch merged with develop's per-core
// quota card (D163): each fit alone, the merged bundle is 372815 bytes.
// Raised 366 → 368 KB when the stopServersOnDone select in General settings
// (D205, ~0.3 KB) merged with develop's three-tier click feedback in useHostMutation:
// merged bundle is 375569 bytes (~1.2 KB headroom).
// Raised 368 → 370 KB for the Agents page accessibility work (T773): unsaved-bar
// focus/Escape, the section-leave guard (context + shell + Agents), Source
// reasons as SR text plus the status line, the matrix differs dot and Home/End
// on the tabs — ~2.3 KB of genuine app code on a 375569-byte base, so the merged
// bundle is 377860 bytes. This is the first raise where the previous 1.2 KB
// cushion was smaller than the feature, hence the 2 KB step.
// Raised 370 → 372 KB for the `archivePlanningAfterDays` field in General settings
// (~0.3 KB of genuine app code; the 370 KB cap had under 0.1 KB left): bundle is
// 379204 bytes (~1.7 KB headroom).
// Raised 372 → 374 KB for the wired Approaches Install/Uninstall row actions (T828:
// ApproachInstallActions, two useHostMutation receipt settles, inline uninstall
// confirm, per-row failure message; ~2.7 KB of genuine app code): bundle is
// 381970 bytes (~1 KB headroom).
// Raised 374 → 376 KB for the Quality `review.stallDetection` row (enabled toggle,
// two number inputs, draft validation; ~1.8 KB of genuine app code): bundle is
// 383760 bytes (~1.2 KB headroom).
// Raised 376 → 384 KB for the Autopilot tab (AutopilotSection, the autopilotDraft
// helpers, the check allowlist editor; ~7 KB of genuine app code): bundle is
// 391001 bytes (~2 KB headroom).
// Raised 384 → 396 KB for the Agents Accounts tab (T1015: AccountsTab, the add
// wizard with alias import, copy checklist and sign-in steps, the delete confirm;
// ~19 KB of source, ~12 KB minified): bundle is 403891 bytes (~1.6 KB headroom).
// Raised 396 → 400 KB for the shared anchored-popover placement on the ticketing
// provider menu (T1091: computePlacement, visibleClip for ancestor scroll clipping,
// attachAnchoredPopover with its ResizeObserver, and the useAnchoredPopover hook;
// ~3.7 KB minified): bundle is 407631 bytes (~2 KB headroom).
// Raised 400 → 402 KB for the Quality Tester evidence rows (TesterEvidenceFields:
// the requireEvidence toggle, file glob input, changed-path textarea with local raw
// text, evidenceErrors and the shared relativeGlobProblem; ~2 KB minified): bundle
// is 409694 bytes (~2.2 KB headroom).
// Raised 402 → 406 KB for the sbx token cell on the Accounts tab (T1228: SbxTokenCell
// with its saving, confirm and error states, the token op effects and the hint; ~3.5 KB
// minified): bundle is 413148 bytes (~2.7 KB headroom).
// Raised 406 → 408 KB when T1241 (the QuotaCard on the Accounts tab, the Active chip and the Cell
// component) merged with the per-project active account (#1208), each of which fit alone: the
// merged bundle is 416258 bytes (~1.5 KB headroom).
// Raised 408 → 417 KB for T1266: Settings reads the graph roles through the shared `graphRoleView`,
// which bundles the D726 resolver (`resolveGraphNodeProfile`, the preset slot reader and the model
// and effort gates; ~7 KB minified) instead of a second copy of that logic: bundle is 425174
// bytes (~1.8 KB headroom).
// Raised 417 → 426 KB for T1297 (Settings production-ready): the shared SegmentedControl radio
// group (BackendPanel), the Accounts quota save-on-change path (QuotaCard, `set-quota`), the
// Ticketing provider picker and ClickUp field gating, the local-field-error diagnostics, the
// Discard/Undo snapshot in the shell and the Accounts row actions — ~9 KB of genuine app code;
// bundle is 434541 bytes (~1.6 KB headroom).
// Raised 426 → 428 KB for the T1297 review fixes: the quota card's three per-control host
// mutations (receipt-correlated settling, aria-busy, duplicate guards) and the per-tab candidate
// validation in the settings context — ~2.1 KB minified; bundle is 436682 bytes (~1.6 KB headroom).
// Raised 428 → 430 KB for T1373 (Quality is one UAT and one Review section): the per-stage
// QualityGates table (one line per gate, OOM column, "npm run" prefix), the Field row primitive
// and the disabled child rows under Agent findings, merged with the D829 quota card rework;
// bundle is 438575 bytes (~1.7 KB headroom).
// Raised 430 → 438 KB for T1374 (Approaches cards): the approach Edit drawer (ApproachDrawer), the
// Dynamic Graph agents, limits and planner prompt sections in that drawer (GraphDrawerSections,
// graphDrawerDraft), and the number-plus-unit limit inputs with an exact round trip
// (graphLimitUnits) — ~9 KB of genuine app code; bundle is 446740 bytes after the T1373 merge (~1.7 KB headroom).
// Raised 438 → 440 KB when T1371 (Ticketing is one settings list, plus its review fix: the ticketing
// fetches record the key each request was posted for and drop a reply for a key the draft has left)
// merged with T1373 and T1374: the merged bundle is 448350 bytes, only 0.2 KB under 438 KB (~2.2 KB headroom at 440 KB).
// Raised 440 → 442 KB for T1372 (Autopilot is one Auto-fix switch, one rules table and one checks
// chip row): the rebuilt AutopilotSection adds ~2.4 KB of genuine app code on develop's tree, which
// already carries T1371/T1373/T1374; bundle is 450802 bytes (~1.8 KB headroom).
// Raised 442 → 446 KB for T1405 (the read-only Agents › Channels tab): ChannelsTab with its layer,
// column and core labels adds ~4 KB of genuine app code. The map itself (channelMap.ts, adapters,
// planning verbs) runs in the host and reaches the webview as data, so no host code is bundled;
// bundle is 454801 bytes (~1.9 KB headroom).
// Raised 446 → 456 KB for T1415 (the ssh backend UI on Settings › Agents): the Remotes table with its
// row editor and draft helpers (RemotesPanel, remoteDraft), the ssh preflight line (SshStatusLine) and
// the per-core ssh choice in BackendPanel add ~8 KB of genuine app code. The shared imports
// (sandboxCores, remoteFields, backendChoices) are pure and take no host code; bundle is 465003 bytes
// (~1.9 KB headroom).
// Raised 456 → 460 KB for T1430 (the Agents › Skills tab): SkillsTab with its pack rows, role chips,
// built-in and approach rows, and the pure skillsModel toggle helpers add ~4.7 KB of genuine app code.
// The pack list reaches the webview as host-built state; the only runtime import is the
// SKILL_PACK_ROLES constant from the dependency-free registry, so no host code is bundled;
// bundle is 469752 bytes (~1.3 KB headroom).
const APP_BUNDLE_BUDGET_BYTES = 460 * 1024;
const APP_BUNDLE = 'dist/ui/settings/app.webview.js';

function fail(message) {
  console.error(`verify-build: ${message}`);
  process.exit(1);
}

for (const artifact of REQUIRED_ARTIFACTS) {
  if (!existsSync(artifact)) {
    fail(`missing build artifact: ${artifact}`);
  }
  const { size } = statSync(artifact);
  if (size === 0) {
    fail(`build artifact is empty: ${artifact}`);
  }
}

{
  const { size } = statSync(APP_BUNDLE);
  if (size > APP_BUNDLE_BUDGET_BYTES) {
    fail(
      `${APP_BUNDLE} is ${size} bytes, over the ${APP_BUNDLE_BUDGET_BYTES} byte budget (NDL-126 §7)`,
    );
  }
}

// Smoke-run the CLI's `guide` verb — static content, no DB — to confirm the
// bundled dist/cli/main.js is actually runnable, not just present.
const result = spawnSync(process.execPath, ['dist/cli/main.js', 'guide'], {
  encoding: 'utf8',
});

if (result.error) {
  fail(`failed to spawn dist/cli/main.js guide: ${result.error.message}`);
}
if (result.status !== 0) {
  fail(
    `dist/cli/main.js guide exited with code ${result.status}\nstderr:\n${result.stderr}`,
  );
}
if (!result.stdout || result.stdout.trim().length === 0) {
  fail('dist/cli/main.js guide produced no stdout');
}

console.log(
  'verify-build: ok (dist/extension.js, dist/cli/main.js, webview bundles, settings app budget, guide smoke test)',
);
