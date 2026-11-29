/**
 * The Skills tab of the Agents page (T1430, D844).
 *
 * The user-facing switch for the skill packs karst SHIPS (`@arch:AC-52`): a
 * pack gives a role a SKILL.md and a karst-owned MCP server, so this tab turns
 * each pack on or off PER ROLE. Two facts live here that the manifest cannot
 * carry:
 *
 * - **Availability is this host's.** `available()` probes the machine (Chrome,
 *   a binary), so the row says `Available` or `Unavailable — <reason>`. The
 *   chips stay usable when the pack is unavailable: `karst.yml` is shared
 *   between machines, and a run on this host skips the pack with a host event
 *   instead of failing (`src/skillPacks/launch.ts`).
 * - **The draft is the write.** A chip edits `skillPacks[<id>].roles` in the
 *   draft; the normal Agents Save writes it (`@arch:SAVE`). Removing the last
 *   role deletes the pack key and an empty block is dropped, so a manifest the
 *   user did not touch stays byte-identical (`skillsModel.ts`).
 *
 * The three regions follow the linked prototype (`@ui:UI-R39`): the packs, the
 * read-only built-ins, then the approaches that keep their own section. Below a
 * 700 px container each row stacks (`@ui:UI-R43`).
 */
import { useSettingsApp } from '../SettingsAppContext.js';
import { Button } from '../primitives/Button.js';
import type { Manifest, SkillPackRole } from '../../../../manifest/types.js';
import type { SkillPackView } from '../../state.js';
import { hasSkillPackRole, toggleSkillPackRole } from './skillsModel.js';

const ROLE_LABELS: Readonly<Record<SkillPackRole, string>> = {
  uatTester: 'UAT tester',
  implementation: 'Ticket session',
};

/** Chips read UAT tester then Ticket session, as the prototype orders them. */
const ROLE_ORDER: readonly SkillPackRole[] = ['uatTester', 'implementation'];

/** The pack's roles in display order (a pack may declare them any way). */
function displayRoles(roles: readonly SkillPackRole[]): readonly SkillPackRole[] {
  return ROLE_ORDER.filter((role) => roles.includes(role));
}

/** The built-ins the tab lists read-only: they are generated, never configured here. */
const BUILT_IN_ROWS: ReadonlyArray<{ readonly title: string; readonly detail: string }> = [
  {
    title: 'Dynamic Graph engineering',
    detail: 'graph-planner, graph-node — the prompts of Dynamic Graph runs',
  },
  {
    title: 'Session commands',
    detail:
      'karst-test, karst-start-task, karst-resume, karst-fix, karst-resolve-conflict — rewritten on each launch',
  },
];

/** The enabled approach ids, in the order the manifest declares them. */
function enabledApproachIds(manifest: Manifest): readonly string[] {
  return (manifest.approaches ?? [])
    .filter((approach) => approach.enabled !== false)
    .map((approach) => approach.id);
}

function PackRow({ pack }: { readonly pack: SkillPackView }) {
  const { state, edit } = useSettingsApp();
  return (
    <div className="skills-row" data-skill-pack={pack.id}>
      <div className="skills-row-main">
        <div className="skills-name">
          {pack.label} <code>{pack.id}</code>
        </div>
        <div className="skills-desc">{pack.description}</div>
        <div className={`skills-status ${pack.available.ok ? 'is-ok' : 'is-warn'}`}>
          {pack.available.ok ? 'Available' : `Unavailable — ${pack.available.reason}`}
        </div>
      </div>
      <div className="skills-roles" role="group" aria-label={`Roles for ${pack.label}`}>
        {displayRoles(pack.roles).map((role) => {
          const pressed = hasSkillPackRole(state.draft, pack.id, role);
          return (
            <Button
              key={role}
              variant="secondary"
              size="sm"
              className="skills-role-toggle"
              aria-pressed={pressed}
              onClick={() => edit((draft) => toggleSkillPackRole(draft, pack.id, role))}
            >
              {ROLE_LABELS[role]}
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export function SkillsTab() {
  const { state, setSection } = useSettingsApp();
  // A hand-written fixture (tests/visual/corpora.ts MINIMAL_SETTINGS) has no
  // skillPacks field: an absent list is an empty one, never a crash.
  const packs = state.host?.skillPacks ?? [];
  const approachIds = enabledApproachIds(state.draft);

  return (
    <div className="skills-tab">
      <section className="skills-section" data-region="skills-packs" aria-labelledby="skills-packs-title">
        <h3 className="skills-title" id="skills-packs-title">Skill packs bundled with Karst</h3>
        <p className="accounts-hint skills-help">
          A pack gives the chosen roles a skill and a Karst-owned tool server. Packs never run in a sandbox.
        </p>
        {packs.length === 0 ? (
          <p className="accounts-hint skills-empty">No skill packs in this version.</p>
        ) : (
          packs.map((pack) => <PackRow key={pack.id} pack={pack} />)
        )}
      </section>

      <section className="skills-section" data-region="skills-builtin" aria-labelledby="skills-builtin-title">
        <h3 className="skills-title" id="skills-builtin-title">Built in</h3>
        {BUILT_IN_ROWS.map((row) => (
          <div className="skills-row" key={row.title}>
            <div className="skills-row-main">
              <div className="skills-name">{row.title}</div>
              <div className="skills-desc">{row.detail}</div>
            </div>
            <div className="skills-roles">
              <span className="skills-always">Always on</span>
            </div>
          </div>
        ))}
      </section>

      <section className="skills-section" data-region="skills-approaches" aria-labelledby="skills-approaches-title">
        <h3 className="skills-title" id="skills-approaches-title">Approach skills</h3>
        <div className="skills-row">
          <div className="skills-row-main">
            <div className="skills-name">
              {approachIds.length > 0 ? approachIds.join(' · ') : 'No approaches enabled'}
            </div>
            <div className="skills-desc">Installed from their sources; a ticket uses the skills of its approach.</div>
          </div>
          <div className="skills-roles">
            <Button variant="secondary" size="sm" onClick={() => setSection('approaches')}>
              Open Approaches
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
