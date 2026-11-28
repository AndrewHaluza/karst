<!-- AGENT INSTRUCTIONS:
This file uses an agent-optimized block format. DO NOT read this file entirely.
1. TABLE OF CONTENTS: Run this to list all available keys:
  grep -F "## [@" docs/ui/UI-INVARIANTS.md

2. EXTRACT A RULE: Run this to read a specific block (Example for ID 'ui:TITLE-KEY'):
  awk "/^## \[@ui:TITLE-KEY\]/,/END_DOC_BLOCK: \[@ui:TITLE-KEY\]/" docs/ui/UI-INVARIANTS.md
-->
# UI invariants (karst-specific rationale)

`docs/ui/UI-RULES.md` (v3.0) is the binding, numbered rule set and `docs/ui/DESIGN-SYSTEM.md` holds the tokens; this file holds the karst-specific reasoning and the incidents behind each rule, plus the two surface-naming invariants. Read `UI-RULES.md` before touching any webview.

## [@ui:CONTENTS] Contents

- The TITLE is a ticket's identity
- "Getting Started" names ONE surface
- Every UI change is judged pass/fail against UI-RULES.md
- Tokens carry the SHARED visual decisions
- The design system ships by marker injection
- Every control that posts to the host shows a pending state
- disabled and aria-busy are different states
- Pending feedback keeps the geometry stable
- Workflow status is ICON-ONLY
- An agent core is ALWAYS its canonical icon + canonical name
- Busy/result vocabularies are closed unions
- Semantics match the element
- A modal or drawer does not close before its action settles
- Product composition is allowed; only PRIMITIVES are shared
- Contrast is verified per theme
- Mirrored TS→HTML constants
- React views (the Settings webview, since NDL-126)
- Dashboard migration completed (2026-10-25)
- Ticket-form migration exceptions (T690, T862, T926, T972)
END_DOC_BLOCK: [@ui:CONTENTS]

## [@ui:TITLE-KEY] The TITLE is a ticket's identity; the key is derived from it

The ticket form disables its primary action (with a reason tied to the title field) until the title is filled, for every provider. A blank key resolves ONCE in `persistDraft` via `generateTicketKey(store, scope, title)` → `slugifyTitleKey` (`store/titleKey.ts`), suffixed `-2`, `-3`… in scope, falling back to `MANUAL-XXXXXXXX` only when the title has nothing key-able. `ticketForm/webview.html` mirrors that rule as `deriveKey`/`TITLE_KEY_MAX` and previews it live while the Key field is untouched (`refTouched`) — `webview.test.ts` pins the mirror, because a drift shows one key and stores another.
END_DOC_BLOCK: [@ui:TITLE-KEY]

## [@ui:GETTING-STARTED] "Getting Started" names ONE surface, and the ticket form is not it

`ui/gettingStarted/` is the fresh-install panel — setup checklist, tour, and the Report-an-issue entry — and it is what `karst.openGettingStarted` opens; `ui/ticketForm/` is the create/edit ticket page. The word "onboarding" is retired — a `grep -i onboarding` over `src/` must return ONLY the deprecated `karst.openOnboarding` alias and the comment explaining it. Three leftovers are deliberate and each is annotated where it lives: the `karst.welcomeDismissed` **workspaceState** key (persisted — renaming it re-opens the panel for everyone who already dismissed it), the `karst.openOnboarding` **command id** (externally consumable from a user's `keybindings.json`, so it stays registered, forwards to `karst.openTicketForm`, and is hidden from the palette via `menus.commandPalette`), and the dated design docs under `docs/superpowers/` + `docs/plans/00*`, which are a record of what was decided at the time and are not rewritten. Report-an-issue on that panel is a jump-off point, never a second reporting path: `GettingStartedActions.reportIssue` runs `karst.reportIssue` and nothing else.

The panel also has an 'Agent setup' section (`data-region="agent-setup"`). It shows the nine first-setup items with live status. The host computes the list in a `karst setup checklist` child process, never in the extension host process. The refresh triggers are panel open, Re-check, each host apply record and each approved skip. A burst of triggers runs one check. A setup-scratch watcher event is never a trigger. This section is a recorded exception to the React-only rule: the ticket scoped the vanilla `webview.html`, and the view migration stays a separate change.
END_DOC_BLOCK: [@ui:GETTING-STARTED]

## [@ui:JUDGED-AGAINST-RULES] Every UI change is judged pass/fail against `docs/ui/UI-RULES.md` (v3.0)

It is numbered (`UI-R01`…), each rule carries a concrete Check AND a verification mode (STATIC / RUNTIME / VISUAL / REVIEW) — a grep is never accepted as proof of a rendered property. `docs/ui/DESIGN-SYSTEM.md` holds the tokens, primitives and the state vocabulary; `docs/ui/STYLE-GUIDE.md` holds naming, reuse and copy tone; `docs/ui/KARST-UI-CATALOG.html` is the rendered catalog of every primitive/state/token. Cite the rule id in the commit when a change exists to satisfy one (UI-R35). **Three parts of v3.0 are TARGET, not shipped** — the no-CSS-alias rule for feedback tokens, the filled-surface foregrounds, and single-path palette delivery; the `.k-status` primitive ships, and its `.k-dot` call sites still migrate (G1). They are enumerated in `docs/ui/V3-CONFORMANCE-GAPS.md` and none of them is a reason to write NEW code the old way.
END_DOC_BLOCK: [@ui:JUDGED-AGAINST-RULES]

## [@ui:RUNTIME-RUNNER] RUNTIME rules have a runner

The 18 RUNTIME-tagged rules (UI-R09, R11–R18, R22, R25–R27, R32, R33, R36, R37) now have a jsdom-based harness (`src/ui/testing/renderHarness.ts`) that hydrates any webview through the production injector chain, executes its inline script, and records `postMessage` round trips. The cross-view sweep (`src/ui/runtimeConformance.render.integration.test.ts`) runs UI-R09, R10 (as rendered), R25, and R36 across all nine views (`WEBVIEW_NAMES` in `src/model/webviewChains.ts`); state-dependent rules are asserted for the dashboard only in `dashboard/render.render.integration.test.ts` until FEAT-37 supplies the other corpora. The `render` vitest project (environment `jsdom`, pool `forks`) is required because jsdom's transitive `@exodus/bytes` ships ESM inside CJS and `vmThreads` cannot interop it. jsdom CSSOM limits apply: no `var()` resolution, no `calc()` evaluation, no layout, no real focus ring, no paint — anything needing those is VISUAL and belongs to FEAT-38.
END_DOC_BLOCK: [@ui:RUNTIME-RUNNER]

## [@ui:TOKENS] Tokens carry the SHARED visual decisions; local geometry stays local

(UI-R04/R05). Shared/repeated color, typography, spacing, radius, component sizing, elevation, motion and layering use `--k-*`. Screen-local composition geometry is legitimate and must NOT be disguised as `calc(var(--k-space-8) * 23)`. One MEANING has one definition — but semantic identity is not value identity: `--k-passed` and `--k-success` deliberately render the same green and stay separate tokens. v3.0 forbids the CSS ALIAS between them; `designTokens.ts` still emits `'--k-success': 'var(--k-passed)'` and three siblings, which is gap G2 — do not add a fifth. The status ramp (`model/palette.ts`) and stage ramp (`model/stagePalette.ts`) are CONSUMED, never redefined; workflow status, feedback, stage identity and chart series are four separate namespaces that never cross (UI-R06).
END_DOC_BLOCK: [@ui:TOKENS]

## [@ui:FINDINGS-ORDER] Findings are ordered worst-first, capped after sorting, and repo-scoped

Findings are ordered worst-first by the host using one shared comparator (`model/severityOrder.ts`). The cap of 6 inside-block rows is applied AFTER the sort, so the worst findings survive it. The repo scope filters host-side for the inside block (bounded list — a client-side filter over an already-truncated list would lie about what exists) and webview-side for the Artifacts panel (complete list — no truncation, no lie). A finding with no recorded repo is shown only under "All" and never draws an empty repo cell. The severity ramp is defined once in `palette.ts` (`--k-sev-*` tokens) and consumed by both surfaces — a surface that maps a severity to a colour of its own is a defect.
END_DOC_BLOCK: [@ui:FINDINGS-ORDER]

## [@ui:DS-INJECTION] The design system ships by marker injection

`model/designSystem.ts` emits CSS+JS text swapped into `/*KARST_DS_CSS*/` (top of each `<style>`) and `/*KARST_DS_JS*/` (first statement in each `<script>`), before `injectCsp` nonces it. `ui/designSystem.test.ts` DISCOVERS the webview directories rather than listing them — a webview added later must not be able to ship outside the system silently. `/*KARST_PALETTE*/` is STILL LIVE and still load-bearing (it sits in the trailing `<style>` so the status ramp wins the cascade, and the feedback tokens alias onto it) — v3.0's single-injection path that retires it is gap G4, blocked behind G2, and until then a new webview carries the palette marker and its host call like every other one (UI-R03). No UI runtime other than React is introduced (UI-R01).
END_DOC_BLOCK: [@ui:DS-INJECTION]

## [@ui:PENDING-STATE] Every control that posts to the host shows a pending state, cannot be re-triggered, and reports a terminal outcome

(UI-R11–R14). `aria-busy` appeared ZERO times in the whole UI before this. Pending is set locally on click — not on the round trip. The single `routeAction`-shaped dispatch seam per webview emits one `{type:'action-result', requestId, ok, message?}`; action methods widened from `() => void` to `() => void | Promise<void>` so the dispatcher can await a real outcome. A watchdog is mandatory: a control may never be stuck pending, and its timeout reports "unknown", which is NOT the same claim as failure.
END_DOC_BLOCK: [@ui:PENDING-STATE]

## [@ui:DISABLED-VS-BUSY] `disabled` and `aria-busy` are different states

(UI-R17). Disabled = unavailable; busy = in flight. Never `pointer-events:none` to disable — it suppresses the tooltip that explains the disablement — and a REQUIRED explanation may never live only in a `title` (UI-R19): use visible or `aria-describedby` help. **A timeout is UNKNOWN, not failure** (UI-R14), and an uncertain non-idempotent mutation is not simply re-armed for a duplicate retry.
END_DOC_BLOCK: [@ui:DISABLED-VS-BUSY]

## [@ui:GEOMETRY-STABLE] Pending feedback keeps the geometry stable, not the label frozen

(UI-R18). Draw the spinner over the label or the glyph (never a permanently reserved empty slot), pin a min-width, or put the status adjacent; a label change is allowed when deliberate and accessible — what is forbidden is a jump that moves the activation target or its neighbors, and needless accessible-name churn mid-action.
END_DOC_BLOCK: [@ui:GEOMETRY-STABLE]

## [@ui:STATUS-ICON-ONLY] Workflow status is ICON-ONLY

(UI-R28b): `.k-status` renders check / spinner / pause / cross / neutral dot — the shared primitive (`src/ui/shared/Status.tsx`; gap G1 lists the `.k-dot` call sites that still migrate) for passed·done / running / needs-attention·blocked on the user / failed / pending, each with an accessible name in the real domain wording, and appends NO visible status word — the distinct glyph is the non-color carrier (UI-R28).
END_DOC_BLOCK: [@ui:STATUS-ICON-ONLY]

## [@ui:AGENT-CORE-IDENTITY] An agent core is ALWAYS its canonical icon + canonical name

(UI-R10c), resolved through `model/providerIdentity.ts` from a semantic `agentCore` id the host supplies — never an `AI` badge, never a model name standing in for the core, never an icon alone. Model / effort / variant are subordinate metadata (`<icon> Codex · GPT-5.6 · high`). A core SELECTOR must render the same identity per choice, so a text-only native `<select>` of core names does not conform — use the radio/choice pattern.
END_DOC_BLOCK: [@ui:AGENT-CORE-IDENTITY]

## [@ui:CLOSED-UNIONS] Busy/result vocabularies are closed unions, never `string`

(UI-R16). `TicketFormHostMessage` declared `{what: string}`, the host posted `what:'suggest'`, and the webview's switch had no case for it — so the Suggest button's pending state was silently swallowed. An unrecognized value is handled explicitly, not dropped.
END_DOC_BLOCK: [@ui:CLOSED-UNIONS]

## [@ui:SEMANTICS] Semantics match the element

(UI-R09): an action is a `<button>`, navigation is an `<a href>`. A `<div>`/`<span>`/`<th>` with a click handler is a defect. **A visible resource identifier IS the link** (UI-R09c): a filepath, PR number or commit already on the row is the anchor (host-mediated reveal still keeps link semantics) — never inert text plus a duplicate `Open file` button. Interaction state (busy, pressed, disabled, success) belongs to the control that owns the action, never to the row containing it (UI-R09b). Icon-only controls MUST have an accessible name (UI-R24); a `title` is supplemental and, when both are present, must agree — same string preferred, ≤80 chars (UI-R20/R21). Destructive controls use the danger variant (UI-R10b) — judged by irreversible LOSS (delete, uninstall, destructive discard), not keyword: a reversible Archive is ordinary, and Merge is consequential-primary with its confirmation host-side.
END_DOC_BLOCK: [@ui:SEMANTICS]

## [@ui:MODAL-SETTLE] A modal or drawer does not close before its action settles

(UI-R14b). `settings`' approach drawer closed on the line after `post()`, so a host validation failure had nowhere to render and fell back to a global banner behind a closed drawer.
END_DOC_BLOCK: [@ui:MODAL-SETTLE]

## [@ui:PRIMITIVES-SHARED] Product composition is allowed; only PRIMITIVES are shared

(UI-R07/R08). Stage rails, graphs, timelines, diff rows, repo grids and usage visualizations stay LOCAL (unprefixed classes) — the rule is that a local class must never re-create an existing semantic primitive under another name. Karst's compact density is the approved baseline: spacing, type, radius and control heights are never retuned as incidental cleanup.
END_DOC_BLOCK: [@ui:PRIMITIVES-SHARED]

## [@ui:CONTRAST-PER-THEME] Contrast is verified per theme, not assumed from theme variables

(UI-R29). Normal text ≥ 4.5:1 — a 14px `--k-text-lg` heading is NOT WCAG large text; a filled semantic surface's foreground must be a Karst-owned value with a pinned contrast test, never the page background — `--k-success-fg`/`--k-danger-fg` are `var(--vscode-editor-background)` today and that is gap G3, so use the PAIR and do not hand-pick a foreground beside it; and shared component CSS must not embed dark-theme literals that bypass the token layer. Check light, dark and high-contrast.
END_DOC_BLOCK: [@ui:CONTRAST-PER-THEME]

## [@ui:MIRRORED-CONSTANTS] Mirrored TS→HTML constants are BEHAVIOR, not styling

Mirrored TS→HTML constants (`SECTION_FIELDS`, `TICKET_TYPES`, `CONVENTION_PRESETS`, `TRANSFORM_NAMES`, `deriveKey`/`TITLE_KEY_MAX`, `MAX_PASTE_BYTES`, `briefToText`) are BEHAVIOR, not styling — a UI change must not touch them and their pinning tests must keep passing untouched (UI-R34).
END_DOC_BLOCK: [@ui:MIRRORED-CONSTANTS]

## [@ui:REACT-VIEWS] React views (the Settings webview, since NDL-126)

React is the target for all webviews. The Settings webview is the reference
implementation (`src/ui/settings/app/**`, NDL-126); new UI features are React
only, and the remaining vanilla views migrate one view per change, preserving
behavior. `docs/ui/UI-RULES.md` carries the **v3.1 "React views" annex**
(§9.1–§9.5): it adds checks by construction (type-enforced rules, single-owner
hooks/components, the new R-X1…R-X7 rules, and the COMPONENT verification mode),
removes nothing from v3.0, and applies to every React view. Views not yet
migrated stay vanilla v3.0: a feature there needs a ticket brief that scopes it
and a row in the exceptions table (`@ui:TICKET-FORM-MIGRATION-EXCEPTIONS` or
the view's exception block); a new view or a rewrite of a view is React.

**Recorded exception (T690, 2026-10-23):** D159's usage-limit park actions
('Pick agent/model…', 'Retry same', 'Dismiss') are a feature on a vanilla view,
the ticket form's op-park error, and the ticket owner approved the deviation
with the trade-off stated. The alternative was a feature nobody could reach: a
`usage-limit` block is non-resumable (`resumeBlockedStage` refuses it) and no
other surface offers the action, so shipping the host half without these
buttons would leave the ticket parked with no way to act. The exception is
scoped to those three actions on that surface and expires with the ticket
form's migration: the React ticket form must re-home its park actions, never
carry the vanilla buttons across. (The dashboard's blocked banner carries the
same three actions in React.)

**Recorded exception (T1302, 2026-11-22):** the Token usage page rewrite stays in
its vanilla view for the ticket; see `@ui:USAGE-MIGRATION-EXCEPTION`.

**Recorded exception (T1407, 2026-11-28):** the doctor page's `Remove` action for a
stale remote workspace stays in its vanilla view; see `@ui:DOCTOR-ACTION-EXCEPTION`.

**The dashboard is React (migrated 2026-10-25, `ui:DASHBOARD-MIGRATION`):**
`src/ui/dashboard/app/**` draws every region and overlay, and its header's
Close/Reopen buttons and the banner's park actions are React controls like the
rest. `webview.html` keeps the static shell, the injected runtimes and markers,
and one line of script for the shared server-logs runtime.

The Resources webview moved to React as the first step of the "Servers &
resources" page (`src/ui/resources/app/**`, two tabs in one document): its Resources
tab keeps the same panels and content, its tab strip and Servers tab are new. The
app reuses the Settings primitives (`Button`, `LiveRegion`) and `useHostMutation`
rather than copying them; its own `architecture.test.ts` carries the R-X guards.
Its dynamic geometry uses SVG attributes and `<progress>` instead of inline style.

The ticket-list sidebar (`karst.tickets`) moved to React as a migration with no
behaviour change (`src/ui/sidebar/app/**`, step 1 of
`docs/plans/sidebar-panes-and-presets.md`; the step 2 layout is `ui:SIDEBAR-PANES`): the host side (`panel.ts`,
`messages.ts`, `state.ts`) and the message contract are untouched, and the
rendered DOM matches the vanilla view's (same classes, `data-*` hooks and ARIA).
`webview.html` keeps the stylesheet and the shared runtime, and the bundle owns
`#root` (`display:contents`, so the toolbar, search and panes stay direct
flex children of `body`). Posting controls still go through the design-system
runtime's pending primitives (`karstBeginPending` / `karstSettle`) rather than
`useHostMutation`, so request ids, the spinner and the watchdog are the one
shared implementation. Two intentional differences, both from React keeping
elements alive across a snapshot push instead of rebuilding `innerHTML`: a
control stays pending until the host answers (it used to reappear enabled on the
next push), and keyboard focus survives a push. Its `architecture.test.ts`
carries the guards (one `acquireVsCodeApi()`, no host-module runtime imports,
raw HTML only in `Icon.tsx`).

Three invariants the original investigators learned the hard way, now load-bearing:

- **One app, one mount.** The injector chain mounts the app into `#root`; the
  rendered-Settings tests assert through `renderWebviewReady('settings')` /
  `renderSettingsApp` — the same chain-mounted DOM users see — and never a
  test-only second mount: the phase-3 helper that mounted its own `<App/>`
  instance into the document is gone with the switch-over. (`AppProbe` and
  `TestBridge` remain the COMPONENT-mode seams for the per-component tests,
  which mount a single section against the reducer, not the document.)
- **Single `acquireVsCodeApi()`.** A second call throws in VS Code; the app entry
  (`main.tsx`) owns the one acquisition and publishes the `vscode`/`karstSend`
  globals the app reads. The harness mock throws on a second call so tests catch
  a re-acquire.
- **The parity floor is vanilla-measured and unchanged.** The conformance sweep's
  Settings floor (52 inputs / 44 buttons) was measured on the vanilla view; the
  React DOM satisfies it as the union across all eight tabs, because the app
  mounts one tab at a time while vanilla mounted all tabs in one DOM.- **CSS must be extracted.** To keep `webview.html` maintainable and component-driven, any CSS specific to a React component must be written in a dedicated `.css` file alongside the component (e.g. `PresetsSection.css`) and imported in the `.tsx` file, rather than placed in an inline `<style>` block in `webview.html`. `esbuild` bundles these imports and the injector places them in the document.

The Agents page follows the approved clickable prototype, kept in the repo: [`docs/design/agents-settings-prototype.html`](../design/agents-settings-prototype.html) (generation brief: [`pT2.txt`](../design/pT2.txt)). The prototype's regions, order and stacking are binding (`ui:UI-R39`); only tokens, controls and spacing values defer to UI-RULES and DESIGN-SYSTEM. The cell-edit rule is binding too (`arch:AGENTSPAGE`).

The ticket form follows the approved layout B′ prototype, kept in the repo: [`docs/design/ticket-form-b-prime.html`](../design/ticket-form-b-prime.html). Its regions, order and stacking are binding (`ui:UI-R39`); only tokens, controls and spacing values defer to UI-RULES and DESIGN-SYSTEM.
END_DOC_BLOCK: [@ui:REACT-VIEWS]

## [@ui:DASHBOARD-MIGRATION] Dashboard migration completed (2026-10-25)

The dashboard moved from a vanilla `webview.html` script to the React app in `src/ui/dashboard/app/**` as a strangler, slice by slice, and the switch-over (plan Phase 12) is done; the history, the phases and the per-slice differences are in `docs/plans/2026-10-25-dashboard-react-migration.md` (§8 Log). The transition rules (`data-react-owned` delegator skips, "React never writes `vscode.setState`", one-slice-one-renderer) are retired with the vanilla script.

What stays, deliberately:
- **Static shell.** `webview.html` keeps the region roots (`.dhead`, `#headerMeta`, `#rail`, `#inside`, `#blocked`, the grid panels, the overlay roots) and `RegionPortal` draws into them, because the region parity snapshots (`parity/__snapshots__`) pin those roots as markup, hidden toggles included. `#root` holds the sandbox strip and the app's `data-react-owned` mark (also pinned). Rendering the whole body from `#root` would change the snapshotted DOM, so it was not done.
- **Page script.** One line, `const esc = karstEsc;`, for the injected shared server-logs runtime; `dashboard/pageShell.test.ts` pins it.
- **Region keys.** `app/pageRegions.ts` names the regions that own their own Escape and paging keys (pinned by `parity/interopOverlays`).
- **Baseline decisions settle by `requestId`.** A `baseline-approve`, `baseline-approve-all` or `baseline-reject` message that the parse drops, with a valid `requestId`, still posts an `action-result` with `ok: false` and a warning: the user sent it from a pending button and that button settles only by `requestId`. The pump logs the message type, never the payload.

Invariants now: `app/main.tsx` is the only page script owner and holds host messages until React subscribes; `app/viewPersistence.ts` is the only `vscode.setState` writer and reader (envelope `{ state, sel, shipWait, srvFilter, artView, artScrolls }`, plus the bare snapshot older builds wrote); `PendingOps` settles `action-result` through `karstSettle`; `data-karst-ready` is set after the restored or first buffered state is in the DOM; no `*Seam` window events exist.
END_DOC_BLOCK: [@ui:DASHBOARD-MIGRATION]

## [@ui:SIDEBAR-PANES] Sidebar panes and presets (step 2)

Step 2 of that plan redesigned the sidebar layout (`docs/plans/sidebar-panes-and-presets.md`).
Under the search box sit two panes, **Planning** and **Tickets**
(`Pane.tsx`, `PlanningPane.tsx`, `TicketsPane.tsx`). Each header is always
rendered, even when empty: a chevron toggle button (`aria-expanded`), title,
count and the pane's actions (`+` reuses the `plan-create` / `create` messages;
Planning also has Collapse all and a "show archived" toggle). Each body scrolls on
its own; every open pane sizes to its content, Tickets is the one pane that takes
the remaining height, Planning is capped at about 40% while open, and a collapsed
pane hands its height to the other. An open Activity pane keeps at least three rows
(`min-height:calc(3 * var(--k-hit-min))`) and never shrinks. A pane whose count is
0 folds to its header by default; its empty text shows only after the user opens
it. On a cold start (no restored snapshot, before the first host `state`) every
open pane paints three skeleton bars instead of the empty text, and a host build
failure shows one fixed line, "Karst cannot read the tickets.", with a Retry that
posts `refresh`. The webview has no toolbar row: the resource monitor, token usage
and settings handoffs are `view/title` menu entries of `karst.tickets`. A collapsed
ticket row keeps its More menu in flow at the row end; Session and Pause/Resume
appear on hover or focus at every width (D860), the solid overlay covering the
stage pill and the end of the title only while the row is hovered or focused, and
the stage pill is never hidden at rest. The facet chip row is gone: a funnel menu
(`FilterMenu.tsx`, `menuitemradio`, a dot when a preset other than All is active)
in the Tickets header offers single-select presets (All, Needs you or failed =
`input`+`failed`, Running, Done, Archived). A preset is a facet selection, so
the host protocol is unchanged: the view posts `toggle-facet` `all` (reset) and
then each facet. A selection no preset names (only reachable from an old
persisted state) shows the dot and no checked item. "N need you · M failed" ("1 needs you" for one input; a zero part is hidden) sits
under the Tickets header on All when a count is above zero and applies Needs
attention. Presets affect Tickets only: `state.planning` now always carries live
and archived sessions and the Planning pane filters archived ones with its toggle.
Each session starts collapsed (`planIsOpen`); the twistie, the arrow keys or a
dependency chip expand it, and that choice is in-memory view state that survives
re-renders. In an expanded session, pending drafts always show; accepted ones sit behind an "N accepted" button on the
session row (its own tab stop, outside the tree's roving tabindex), and a search
that matches an accepted draft reveals its session's accepted drafts and expands it. Collapsed
panes and the archived toggle are pure view state kept in the webview state API
(`view` beside the snapshot) and never posted.
A priority chip (`PriorityChip.tsx`: URG / HIGH / LOW, no chip for normal or none)
sits after the id on a pending draft row and on a top-level ticket row at `scope`.
Its tooltip and accessible name read `<Level> · planner: "<reason>"` or
`<Level> · set by you`. The row menu has a "Priority" entry that opens the four
levels (a check on the current one) and Clear, for a pending draft and a ticket at
`scope`; it posts `plan-proposal-priority` or `set-priority` with a numeric id and a
level only, and the host validates both. The urgent and high chips share one tinted, bordered shape (danger and warning color); low
is dim text. The
approved layout is `docs/ui/prototypes/queue-pane.html` (section 2). The menu list
opens inline, not as a flyout, because the menu window scrolls and would clip it.
The Queue pane, its row layout and its filters are in `@ui:SIDEBAR-QUEUE`.
END_DOC_BLOCK: [@ui:SIDEBAR-PANES]

## [@ui:SIDEBAR-QUEUE] Sidebar Queue pane and filters

A third pane, **Queue** (`QueuePane.tsx` on `Pane.tsx`), sits between Planning and
Tickets and shows the one computed order of `@arch:QUEUE-ORDER`. It is collapsed
by default (pure view state, never posted) and has no actions. Open, it takes at
most about 30% of the height and its body scrolls on its own. A row has the main
button (position in tabular digits, the priority chip (none for normal), the id with
a muted session suffix (`D452 · P17`, `T997`), and the title with an ellipsis), then
the relation, then the row menu: three siblings, never nested (@ui:UI-R09). The
relation is the D561 verb and the D560 stage chip, built by the host (`waitsOnRefs`,
`inheritedRef`, `cycleRef`): `Waits on` with the first chip and a `+N` button that
opens the rest in the row, `Unblocks` with the chip of the item that raised the
level (the priority chip gets a small up arrow, and the main button name keeps
"Raised to high because D498 waits on it"), and `Cycle with` in the error color
with the cycle icon and an error-color chip border. Above 400px of the region the
row is one line. At 400px and less the relation takes a second line under the
position, so the title keeps the full width (@ui:UI-R44). A click opens a draft's Review or a
ticket's dashboard. The row menu reuses the Priority submenu. The pane refreshes
with the sidebar snapshot: it adds no timer. The region is `data-region="queue"`
and declares `container-type: inline-size`, so at a narrow width (about 20em) the
session suffix drops first. The sidebar variants `queue-chips-{460,300}` record both tiers. The states are empty, populated,
long-content (40 items), loading, error and collapsed. The prototype is
`docs/ui/prototypes/queue-pane.html` (sections 1 and 3).
The Queue has its own filters (`queueFilter.ts`, pure; `QueueFilterMenu.tsx`,
`QueueFilterChips.tsx`). The host sends each row the session title (`sessionTitle`)
and the in-queue ids that wait on it (`unblocks`); it never filters. The sidebar
search box also filters the Queue (id, session id, session title, title), marks the
match and opens the pane while a row matches. A funnel in the Queue header offers
multi-select `menuitemcheckbox` entries with counts in four groups (Kind, Session
`P52 · offloading`, Priority, State: Not blocked / Blocked). The choices are OR in a
group and AND across groups. A chip row (`data-region="queue-filters"`) shows one
chip with a remove button for each filter and a Clear link; the pane count reads
`shown / total` while a filter or a search is active. A row with a link in the queue
gets a link icon button (`aria-pressed`, title `Show chain`); it sets the chain
filter (the row and all it waits on or that wait on it, transitively) as the chip
`Chain: D562 · 3`. Rows keep their computed positions and a `···` gap marks each run
of hidden rows. When no row matches the pane says `No queue items match.` with a
Clear filters link. The filters are `queueFilters` in the webview `view` state: they
survive a reload and are never posted.
END_DOC_BLOCK: [@ui:SIDEBAR-QUEUE]

## [@ui:TICKET-FORM-MIGRATION-EXCEPTIONS] Ticket-form migration exceptions (T690, T862, T926, T972, T1021, T1301, T1313, T1355, T1417)

| Ticket | Date | Draft | What changed | File |
|---|---|---|---|---|
| T690 | 2026-10-23 | D159 | Usage-limit park actions ('Pick agent/model…', 'Retry same', 'Dismiss') in the ticket form's op-park error; a `usage-limit` block is non-resumable and no other surface reaches the action (`@ui:REACT-VIEWS`) | `src/ui/ticketForm/webview.html` |
| T862 | 2026-10-30 | D284 | Layout B′ shell restructure (user-chosen layout, binding prototype `docs/design/ticket-form-b-prime.html`), sequenced with D285–D287, which also edit this vanilla file | `src/ui/ticketForm/webview.html` |
| T926 | 2026-11-02 | D381 | Create-mode Sandbox backend picker (Inherit / Host opt-out only, `@arch:AC-32`) | `src/ui/ticketForm/webview.html` |
| T972 | 2026-11-06 | D372 | Window-reload draft restore (`formPersist`, the only `getState`/`setState` caller) | `src/ui/ticketForm/webview.html` |
| T1021 (with T1099) | 2026-11-09 | — | Shared ticket reference chip and readable relation labels in the Relations card, rendered from the host's `ticketRefView` by a small DOM builder; the same `ticketRefView` and `.k-ticket-ref` primitive are the React surfaces' implementation, so the form stays vanilla until the migration and T1099 updates that builder to the same one-stage-chip markup as the same exception | `src/ui/ticketForm/webview.html` |
| T1301 | 2026-11-22 | D748 | Production-readiness sweep SET-49/50/51/52/53/54/55/57/58/59/60/61/62: the action bar and settings scroll region, the honest loading and fetch-error states, the host-side Cancel confirmation, the auto-growing title textarea and the copy fixes | `src/ui/ticketForm/webview.html` |
| T1313 | 2026-11-22 | D796 | Hidden "Stop using pick" button for an active carried usage-limit pick (`@arch:AC-65`) in the existing action row, beside the reason so Cancel stays first and the primary stays last; the host builds its label (`activeCarryViews`); no new region | `src/ui/ticketForm/webview.html` |
| T1355 | 2026-11-25 | D835 | Staged draft files in the existing attachment list (a staged tile uses the ordinary tile markup; its remove button posts `unstage-attachment`, and it has no open action); no new region and no layout change | `src/ui/ticketForm/webview.html` |
| T1417 | 2026-11-28 | D827 | Per-ticket Sandbox backend picker (T1417, `@arch:AC-35`): inherit the project entry or pick any backend the session core can use (`host`, `sbx`/`docker`, each `ssh:<remote>`), locked while a sandbox exists, with an unusable-override warning in the existing settings block | `src/ui/ticketForm/webview.html` |

Each row is scoped by its ticket brief and expires with the ticket-form migration: the React ticket form must re-home these behaviours, never carry the vanilla code across.
END_DOC_BLOCK: [@ui:TICKET-FORM-MIGRATION-EXCEPTIONS]

## [@ui:USAGE-MIGRATION-EXCEPTION] Token-usage migration exception (T1302)

**One recorded exception** (T1302, 2026-11-22): D751 rewrites the Token usage page
in its vanilla `src/ui/usage/webview.html` (D751's US-1..US-36: the all-time scope
label, tokens-only note, quota levels and expired windows, state messages, the
full ticket key). The ticket brief scopes the page rewrite as one change, so
migrating the view first would put the whole audit behind a separate migration.
The work stays within the vanilla view's existing seams (`UsageState` and the
`messages.ts` protocol), adds no framework to it, and expires when the Usage view
migrates under `@ui:REACT-VIEWS`: the React view carries the same states and the
same host-built text, not a second implementation of the rules.
END_DOC_BLOCK: [@ui:USAGE-MIGRATION-EXCEPTION]

## [@ui:DOCTOR-ACTION-EXCEPTION] Doctor Remove-action exception (T1407)

**One recorded exception** (T1407, 2026-11-28): spec edit 12 of the ticket brief
asks for a `Remove` fix action on the doctor's stale remote workspace WARN. The
doctor page is the vanilla string page of `src/doctor/renderHtml.ts`. The action
uses the page's existing seams: a `tier:'action'` fix renders one `.doc-action`
button, and the page posts `{ type: 'action', id }` with the check id only.
`src/ui/doctor/doctorFlow.ts` reads the action from its own last report, asks in
a host modal (UI-R33), and runs the guarded removal. The page adds no framework.
The exception expires when the doctor view migrates under `@ui:REACT-VIEWS`.
END_DOC_BLOCK: [@ui:DOCTOR-ACTION-EXCEPTION]
