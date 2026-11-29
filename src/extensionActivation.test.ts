import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** extension.ts plus the top-level helper modules moved out of it (a pure move). */
function readExtensionSources(): string {
  return ['extension.ts', 'extension/cliPrefixes.ts', 'extension/terminalHosts.ts', 'extension/insideActionHost.ts', 'extension/dashboardActions.ts', 'extension/worktreePathContext.ts', 'extension/brandTabIcon.ts']
    .map((f) => readFileSync(join(process.cwd(), 'src', f), 'utf8'))
    .join('\n');
}

describe('extension activation', () => {
  it('starts after a window reload so live Codex hook endpoints are restored', () => {
    const pkg = JSON.parse(
      readFileSync(join(process.cwd(), 'package.json'), 'utf8'),
    ) as { activationEvents?: string[] };

    expect(pkg.activationEvents).toContain('onStartupFinished');
  });

  // A ticket reaches `done` only when its PRs have landed, and the landing can
  // happen where no click in this window can see it — a teammate merging on
  // GitHub. The PR sweep is the only path that notices, so the wiring is pinned
  // here: without it a merged ticket sits at `ship`, blocked, until someone
  // reopens the dashboard, and its provider status is never pushed at all.
  // A ship step and an agent hook are store news, not the answer to a click:
  // a settling `pushState` re-mints every action id (so the snapshot never
  // dedupes) and re-runs the git/gate loaders — ~9 full snapshots per ship on
  // the VM trace. The click's own final push (and every catch) still settles.
  it('pushes ship steps and agent hooks as store news', () => {
    const source = readExtensionSources();

    expect(source).toMatch(/if \(event\) dashboard\.postInsideProgress\(ticketId, event\);[\s\S]{0,1200}?dashboard\.pushStoreState\(ticketId\);\s*\},/);
    expect(source).toMatch(/provider\.refresh\(\);[\s\S]{0,200}?dashboard\.pushStoreState\(ticketId\);\s*maybeDrive\(ticketId, 'hook'\);/);
  });

  it('settles the merge gate on the PR sweep, and pushes the status of what landed', () => {
    const source = readExtensionSources();

    expect(source).toContain('settleShipGates(');
    expect(source).toContain('{ projectId: project.id }');
    // Every landed ticket releases its parent's sub-task gate (integrating the
    // child's work first, NDL-75) before the provider status is pushed.
    expect(source).toContain('for (const id of landed) {');
    expect(source).toContain('await releaseLandedSubtask(localStore, id, defaultGitRunner');
    expect(source).toContain('void pushDoneStatus(id, false);');
  });

  // The provider's post-delivery status used to be pushed the moment the PRs
  // opened, which is exactly the claim this ticket exists to stop making. It now
  // fires from whichever path actually moved the ticket to `done`.
  it('pushes the provider status only for a ticket that actually reached done', () => {
    const source = readExtensionSources();

    // Ship: only the nothing-to-merge case walks straight through to done —
    // the guard rides the shared ship-saga seam (click AND stranded recovery).
    expect(source).toContain("if (getTicket(localStore, ticketId).stageCurrent === 'done') {");
    // Merge: only the merge that finished the ticket.
    expect(source).toContain('if (result.completedTicket) await onTicketCompleted();');
  });

  // A done ticket is archived on a DELAY (manifest `archiveDoneAfterDays`),
  // never when it reaches done — a freshly-done ticket must stay on the board —
  // and a ticket may sit at done for any duration, so the archive is a SWEEP,
  // not a transition hook. The only timer that already exists is the PR sweep,
  // so it rides that tick (like settleShipGates): once at activation, then
  // every PR_SYNC_INTERVAL_MS, with no second interval to dispose. Without the
  // wiring, done tickets accumulate on the board forever.
  it('auto-archives done tickets on the PR sweep after the configured delay', () => {
    const source = readExtensionSources();

    expect(source).toContain('autoArchiveDoneTickets(localStore, {');
    expect(source).toContain(
      '(currentManifest() ?? emptyManifest()).archiveDoneAfterDays ??',
    );
  });

  it('auto-archives finished planning sessions on the PR sweep after the configured delay', () => {
    const source = readExtensionSources();

    expect(source).toContain('sweepPlanningArchive({ store: localStore, projectId: project.id, manifest: currentManifest()');
  });

  // An archived planning session keeps `Open artifacts`, so its plan files must
  // stay — but a spike that cloned repos and ran installs leaves GBs behind
  // (P71 held 5.66 GB). Retention rides the same PR tick directly after the
  // archive sweep, reuses `archivePlanningAfterDays`, and reports removals in
  // one info line. Fault-isolated so a bad dir never delays the tick.
  it('prunes large archived planning scratch folders on the PR sweep, after the archive sweep', () => {
    const source = readExtensionSources();

    expect(source).toMatch(
      /sweepPlanningArchive\([\s\S]{0,400}?prunePlanningScratch\(\{[\s\S]{0,600}?planning-scratch[\s\S]{0,400}?archivePlanningAfterDays \?\? DEFAULT_ARCHIVE_PLANNING_AFTER_DAYS/,
    );
    expect(source).toContain(
      'logError(\'karst: planning scratch retention failed\', e);',
    );
    expect(source).toContain('large folder(s) from archived planning sessions');
  });

  // The done-ticket sweep only stamps `archived_at`; it never removes the
  // worktree folder, so an auto-archived ticket's dir would sit on disk forever
  // (the archive-compact plan's 'No auto-sweep' gap — the manual
  // `archiveInactiveWorktrees` command only runs when a human invokes it). The
  // inactive-worktree sweep must therefore ride the SAME PR tick, right after
  // done-ticket archiving, scoped to the current project (`project.id`, not the
  // command's `currentProject()?.id`) — that scoping line is what tells this
  // pin apart from the manual command registration. It must also pass
  // `onlyArchived: true`: the auto path keys on `archived_at` alone so it never
  // undercuts `archiveDoneAfterDays` by reaping a done-but-still-on-the-board
  // ticket's folder three days early — that broad predicate stays the manual
  // command's job.
  it('auto-archives inactive worktree folders on the PR sweep, after done tickets', () => {
    const source = readExtensionSources();

    expect(source).toMatch(
      /autoArchiveDoneTickets\(localStore, \{[\s\S]{0,3000}?archiveInactiveWorktrees\(/,
    );
    expect(source).toMatch(
      /archiveInactiveWorktrees\([\s\S]{0,400}?projectId: project\.id/,
    );
    expect(source).toMatch(
      /archiveInactiveWorktrees\([\s\S]{0,400}?onlyArchived: true/,
    );
  });

  // The same tick also owns the archived tickets' graph workspaces: a graph
  // node workspace is a full clone, so an archived ticket's terminal runs are
  // cleaned and its open runs are cancelled by the sweep itself. It rides AFTER
  // the worktree sweep, is scoped to `project.id`, and reports the removal in
  // one info line (T1342).
  it('sweeps archived-ticket graph node workspaces on the PR tick', () => {
    const source = readExtensionSources();

    expect(source).toMatch(
      /archiveInactiveWorktrees\([\s\S]{0,3500}?sweepArchivedTicketGraphRuns\(/,
    );
    expect(source).toMatch(
      /sweepArchivedTicketGraphRuns\(\{[\s\S]{0,600}?isSessionLive: \(id\) => sessions\.isLive\(id\)[\s\S]{0,400}?\}, project\.id\)/,
    );
    expect(source).toContain('graph node workspace(s) of archived tickets');
  });

  // The manual bulk-archive command is DESTRUCTIVE and must never run unscoped:
  // `currentProject()?.id` degrades to `undefined` when no project is bound,
  // which the store reads as ALL projects, so a click in an unbound window would
  // reap every other window's worktrees (P2-17). The binding hands the live
  // project id to the extracted op, which must refuse when it cannot bind.
  it('refuses the manual inactive-worktree archive when no project is bound', () => {
    const source = readExtensionSources();
    const opsSource = readFileSync(
      join(process.cwd(), 'src', 'extension', 'ops', 'archiveOps.ts'),
      'utf8',
    );

    const block = source.slice(
      source.indexOf("registerCommand('karst.archiveInactiveWorktrees'"),
      source.indexOf("registerCommand('karst.compactArchivedWorktrees'"),
    );
    // The handler is a binding only: it forwards the live project id (which can
    // be `undefined`) into the op, where the guard lives.
    expect(block).toContain('archiveInactiveWorktreesOp');
    expect(block).toContain('projectId: () => currentProject()?.id');

    const guard = opsSource.slice(
      opsSource.indexOf('export async function archiveInactiveWorktreesOp'),
    );
    expect(guard).toContain('if (projectId === undefined)');
    expect(guard).toContain('No project is open in this window. Open a project, then archive again.');
    expect(guard).toContain('{ projectId }');
    // The old call degraded to `undefined` (= all projects) when unbound, so the
    // guard must reject `undefined` explicitly rather than fall through.
    expect(guard).toContain('projectId === undefined');
  });

  // Closing a ticket with its DONE terminals is a SETTING (`closeDoneTerminals
  // WithTicket`), off by default — so the wiring has two halves, both pinned
  // here: the archive command and the auto-archive sweep must each consult the
  // flag before disposing anything, and the dispose must go through the
  // exit-status-gated helper (only an EXITED terminal may be closed, never a
  // live session). Source assertions, like every case in this file: the
  // decision logic runs in `ui/doneTerminals.test.ts`, this pins that the host
  // actually wires it behind the setting.
  it('closes a closed ticket\'s done terminals only behind the manifest setting', () => {
    const source = readExtensionSources();

    // The setting gate exists and both triggers ride it.
    // The archive op reads the manifest and gates on the setting; the binding
    // wires closeTicketDoneTerminals into the op's deps.
    const archiveOpsSource = readFileSync(join(process.cwd(), 'src', 'extension', 'ops', 'archiveOps.ts'), 'utf8');
    expect(archiveOpsSource).toContain('closeDoneTerminalsWithTicket === true');
    expect(archiveOpsSource).toContain('deps.closeDoneTerminals(ticketId)');
    expect(source).toContain('closeDoneTerminals: closeTicketTerminals');
    // Only exited terminals qualify — the helper is what the binding feeds.
    expect(source).toContain('exited: terminal.exitStatus !== undefined');
    expect(source).toContain('closeDoneTerminalsOf(probes, ticketId, mode)');
  });

  // `removeWorktree` reaps the servers it removes a tree out from under, but it
  // can only see removals karst performs. A worktree deleted by anything else —
  // or a server leaked by a build that predates that fix — is reachable only
  // from a sweep, and an unreaped one is invisible: detached, reparented to
  // init, holding its port and ~1 GB while serving a deleted directory.
  it('sweeps servers whose directory is gone on activation, and says which it stopped', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension', 'ops', 'bootSweeps.ts'), 'utf8');

    // A source assertion, like every case in this file: the sweep lives in the
    // vscode-free `ops/bootSweeps.ts`, and this pins the WIRING only — that the
    // sweep is called at activation and its result reported — without pinning
    // exact formatting, so a reflow of the statement (line wrap, spacing) can't
    // break this for no behavioral reason. What the sweep decides, and what it
    // is allowed to signal, are behavioural and are pinned where they can
    // actually run: `worktreeServers.integration.test.ts` (real detached processes) and
    // `serverIdentity.integration.test.ts`.
    expect(source).toMatch(/reapStaleServers\(deps\.store[,{]/);
    expect(source).toMatch(/reapStaleServers\(deps\.store[,{][\s\S]{0,200}?deps\.info\(\s*describeReap\(/);
  });

  // A ticket's graph byte subtree and gate console-log dir are removed on hard
  // delete, but bytes can outlive the delete that should have removed them — a
  // delete that predates this fix, a foreign removal, an absent project at
  // delete time. Both live in global storage outside every worktree, so like
  // `reapStaleServers` the net must be an ACTIVATION sweep, and like every
  // activation sweep it is reported, never silent. The wiring is pinned here:
  // the two sweeps run with the SAME store predicate, and every removed byte
  // names itself on the output channel.
  it('reaps orphaned graph byte subtrees and artifact console-log dirs on activation, and says which it removed', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension', 'ops', 'bootSweeps.ts'), 'utf8');

    // The graph sweep resolves the ticket predicate from the shared store — a
    // subtree is removed when its ticket is gone from its project or its every
    // graph run is closed.
    expect(source).toContain('reapClosedGraphSubtrees(');
    expect(source).toMatch(/getProjectBySlug\(deps\.store, projectSlug\)/);
    expect(source).toMatch(/allGraphRunsClosed\(deps\.store\.db, ticketId\)/);
    expect(source).toMatch(/deps\.info\(\s*describeGraphReap\(/);
    // The artifact-dir sweep reuses the same liveness reading and reports each
    // removed dir on the output channel.
    expect(source).toContain('reapOrphanedArtifactDirs(');
    expect(source).toMatch(/deps\.info\(\s*describeArtifactReap\(/);
  });

  // `artifacts.maxAgeDays` also covers the gate-log dirs of an archived ticket
  // (`runtime/gateLogRetention.ts`), so the periodic sweep must resolve the
  // archive state through THIS window's store and project: the project scope is
  // what keeps another project's archived ticket (same numeric id) safe.
  it('scopes the artifact retention sweep to the window project and passes its store', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension.ts'), 'utf8');

    expect(source).toMatch(
      /sweepArtifactRetention\(\{[^}]*?projectId:\s*project\.id[^}]*?store:\s*localStore[^}]*?\}/,
    );
  });

  // The delete command wires the byte halves of permanent delete through the
  // runtime lifecycle: the graph byte root (the window project's subtree) and
  // the artifact console-log root. Without the graph root, a hard delete leaves
  // graph snapshots/workspaces that only a later sweep (or nothing) cleans.
  it('passes the graph byte root and the artifact root from the delete command', () => {
    const source = readExtensionSources();

    expect(source).toContain('graphBytesRoot');
    expect(source).toContain("artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts')");
  });

  it('reconciles terminals VS Code revives after the activation scan', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'extension.ts'),
      'utf8',
    );

    // The one-shot scan cannot see a tab restored a moment later; without this
    // subscription that tab stays invisible and recovery launches a duplicate.
    expect(source).toContain('vscode.window.onDidOpenTerminal(async (terminal) => {');
    expect(source).toContain('sessions.adoptLateSession(session, classifyLateSession)');
  });

  // A graph session's transport registry is in-memory and recreated fresh on
  // activation, while the terminal survives the reload. Without a re-attach the
  // "the coordinator re-attaches it on the next sweep" message is a promise
  // nothing keeps: `openSession` reports "session not attached" and the graph
  // sits stalled with no interaction path. The wiring is pinned here: the
  // coordinator re-attaches revived graph sessions on activation AND on each
  // PR sweep, and `openSession` re-attaches before reporting "not attached".
  it('re-attaches revived graph sessions on activation, on the sweep, and before the not-attached message', () => {
    const source = readExtensionSources();
    const transportSource = readFileSync(
      join(process.cwd(), 'src', 'approaches', 'graph', 'transport', 'supervisedCliTransport.ts'),
      'utf8',
    );

    // The transport can register a session without spawning a second agent.
    expect(transportSource).toContain('adopt(session: SupervisedAgentSession): void;');
    // The pure resolver gates on the same adoption rule as the entry-point matrix.
    expect(source).toContain('reattachableSessionIdentity(');
    // The coordinator sweep re-attaches on every tick, and AWAITS it so the
    // reconcile that follows cannot judge a revived session before it is
    // re-registered (a race that reads a live node as dead)…
    expect(source.indexOf('await reattachGraphSessions();')).toBeLessThan(
      source.indexOf('activeGraphRunIds(gs.db, { projectId: project.id })'),
    );
    // …and openSession re-attaches BEFORE showing the "not attached" message.
    expect(source).toMatch(/if \(!session\) await reattachGraphSessions\(\);/);
    // The message itself lives in the graph-owned notice (T1138).
    expect(readFileSync(join(process.cwd(), 'src/approaches/graph/graphOwnedNotice.ts'), 'utf8')).toContain('its session is not attached to this window');
  });

  it('fires the impl marker for a graph run awaiting its impl marker', () => {
    const source = readExtensionSources();

    expect(source).toContain("activeGraph.status === 'completed-awaiting-impl-marker'");
    expect(source).toContain('fireGraphImplMarkerFromHost(localStore, ticketId)');
    expect(source.indexOf("activeGraph.status === 'completed-awaiting-impl-marker'")).toBeLessThan(
      source.indexOf("if (!options.providerReady && !(await guardCapability('sessions', ticketId))) return startGuards.failedLaunch("),
    );
  });

  // Reattach only revives a session whose terminal SURVIVED a reload; a run
  // whose session DIED outright (dead process, no terminal) is the remaining
  // hole. The reconcile crash matrix decides the death and the host relaunches
  // the planner on the SAME planning run — and the PR sweep reconciles EVERY
  // run (after reattach, before the running-run tick) so a death mid-session is
  // recovered on the next sweep, not only at the next activation. Pinned as
  // source like every wiring case in this file: the seam is bound and the sweep
  // walks runs through the SAME wrapper the activation pass uses, so a
  // reconcile-created block still reaches `settleGraphRun`.
  it('binds the planner relaunch seam and reconciles every run on the sweep', () => {
    const source = readExtensionSources();

    // The driver's relaunch is imported and invoked from a host closure that
    // captures the launch identity for the terminal-close fallback…
    expect(source).toContain('relaunchBootstrapPlanner,');
    expect(source).toContain('relaunchBootstrapPlanner(graphDriverDeps(), { graphRunId })');
    expect(source).toContain('attachPlannerCloseFallback(result.session, identity)');
    expect(source).toContain('KARST_GRAPH_PROJECT: String(identity.projectId)');
    expect(source).toContain('KARST_GRAPH_ARTIFACT_ROOT: identity.artifactRoot');
    // …the reconcile deps bind the `relaunchPlanner` seam to that closure…
    expect(source).toMatch(
      /relaunchPlanner:\s*\(graphRunId\) => void relaunchBootstrapPlannerHost\(graphRunId\)/,
    );
    // …the deps are ONE construction, reached only through the shared
    // `reconcileGraphRuns` wrapper (the activation pass and the sweep both call
    // it, so neither can drift from the other or skip `settleGraphRun`)…
    expect(source.match(/graphReconcileDeps\(\)/g)).toHaveLength(1);
    expect(source).toContain('if (result.status === \'blocked\') {');
    expect(source).toContain('settleGraphRun(gs.db, graphRunId);');
    // …the wrapper reconciles runs scoped to this window's project and
    // filtered to non-terminal statuses (G1b) — the registry is shared by
    // every IDE window, and a `closed` run has nothing left to reconcile.
    expect(source).toContain(
      'reconcilableGraphRunIds(gs.db, { projectId: project.id }, (m) => logger.debug(m))',
    );
    expect(source).not.toContain("SELECT id FROM approach_graph_runs ORDER BY id");
    // …with the seam present BEFORE the running-run tick loop.
    expect(source.indexOf('relaunchPlanner:')).toBeLessThan(
      source.indexOf('activeGraphRunIds(gs.db, { projectId: project.id })'),
    );
    // The reconcile pass runs on its OWN cadence (INFO-6), separate from the
    // coordinator tick's reattach/activation loop — both still run once at
    // activation, independent of each other.
    expect(source).toContain('await reconcileGraphRuns();');
    expect(source).toContain('void runGraphSweep();');
    expect(source).toContain('void runGraphReconcileSweep();');
    expect(source).toContain('setInterval(() => void runGraphSweep(), GRAPH_SWEEP_INTERVAL_MS)');
    expect(source).toContain(
      'setInterval(() => void runGraphReconcileSweep(), GRAPH_RECONCILE_INTERVAL_MS)',
    );
  });

  // A process run is opened durably before the process starts, so a run whose
  // extension host died mid-flight stays `running` forever unless something
  // sweeps it — and a run killed by process death is the exact evidence the
  // inside view must not present as in-flight. The activation sweep is the only
  // place every window's shared registry gets that sweep, so the wiring is
  // pinned here: without it a destroyed process reads `running` until the run
  // is superseded or the data is read by hand.
  it('sweeps process runs whose host died on activation, and says which it marked stale', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension', 'ops', 'bootSweeps.ts'), 'utf8');

    // A source assertion, like every case in this file: the sweep lives in the
    // vscode-free `ops/bootSweeps.ts`, and this pins the WIRING only — that the
    // sweep is called at activation with the same liveness probe as the
    // gate-run sweep and its result reported — without pinning exact
    // formatting. What the sweep decides, and what it is allowed to signal,
    // are behavioural and are pinned where they can actually run:
    // `processRuns.test.ts`.
    expect(source).toMatch(/reconcileProcessRuns\(deps\.store, pidAlive\)/);
    expect(source).toMatch(
      /reconcileProcessRuns\(deps\.store, pidAlive\)[\s\S]{0,80}?deps\.info\(\s*describeStaleProcessRun\(/,
    );
  });

  // A ship killed by a dead host freezes the ticket at `ship` reading
  // `running` forever: no awaiting-merge block for the merge sweep, no
  // stage_runs row for the drive sweep, no button for a running row — and the
  // saga built to be re-run is never re-run. The activation sweep is the only
  // place every window's shared registry can resume it, so the wiring is
  // pinned here: liveness-gated read + resume through the SAME seam as the
  // confirm-ship click (one seam, never a second run body).
  it('resumes a stranded ship on activation, through the same seam as the click', () => {
    const source = readExtensionSources();
    const sweep = readFileSync(
      join(process.cwd(), 'src', 'extension', 'ops', 'strandedShip.ts'),
      'utf8',
    );

    // The READ that finds stranded ships, with the same liveness probe as the
    // gate-run and process-run sweeps, and the resume live in the vscode-free
    // `ops/strandedShip.ts`; the activation binding that calls them stays here.
    expect(sweep).toMatch(/listStrandedShipTickets\(\s*deps\.store,\s*deps\.isAlive/);
    expect(sweep).toMatch(/deps\.info\(\s*describeStrandedShip\(/);
    // Each stranded ship resumes the saga from the activation sweep…
    expect(sweep).toMatch(/void deps\.runShip\(stranded\.ticketId\)\.catch/);
    // …and the activation binding passes the SAME saga seam in, marked
    // `unattended` so the sweep never delivers into an open PR on its own.
    expect(source).toMatch(/runShip: \(id\) => runShipSaga\(id, false, \{ unattended: true \}\)/);
    // …which the confirm-ship click runs through too, adding only the
    // capability guard and the failure toast.
    expect(source).toMatch(/void runShipSaga\(ticketId\)\.catch/);
    expect(source).not.toMatch(/void runShipTicket\(/);
  });

  // FIX-46 + FEAT-40 KD8: the deliver-into-open-PR capability is reachable only
  // from a production caller, and WHICH caller decides the gate. A user-asked
  // re-ship reads the completed-ship signal; the unattended stranded resume
  // reads a LIVE ship-sourced round instead, so an activation sweep can never
  // commit and push worktree changes onto a PR that is already under review.
  it('gates deliverToOpenPr on who asked for the ship', () => {
    const source = readExtensionSources();
    expect(source).toMatch(
      /const deliverToOpenPr = shipOpts\.deliver === true \|\| \(shipOpts\.unattended\s*\n\s*\? activeRecoverySeries\(localStore, ticketId, 'ship'\) !== null\s*\n\s*: hasCompletedShipRun\(localStore, ticketId\)\);/,
    );
    // "Deliver to PR" (user-asked, dashboard button) is the only caller that forces the delivery branch.
    expect(source.match(/deliver: true/g) ?? []).toHaveLength(1);
    expect(source).toMatch(/\.\.\.\(deliverToOpenPr \? \{ deliverToOpenPr: true \} : \{\}\)/);
  });

  // The ONE unattended caller must be the one that opts in. If this regresses,
  // the activation sweep silently regains the permissive gate.
  it('marks only the stranded-ship resume as unattended', () => {
    const source = readExtensionSources();
    expect(source).toMatch(/runShip: \(id\) => runShipSaga\(id, false, \{ unattended: true \}\)/);
    expect(source.match(/unattended: true/g) ?? []).toHaveLength(1);
  });

  // A dead ship run is recovered by ONE rule decided in `reconcileShipRuns`
  // (@arch:SHIP-RESUME): an unpaused ticket stays `running` and the stranded
  // resume below runs it unattended; a dead unattended run or a paused ticket
  // is parked `failed`. The sweep must run before the resume reads the stage,
  // and the behavior is pinned in strandedShip.test.ts.
  it('reconciles dead ship runs on activation, says which it resumed or parked, and does so before the stranded resume', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension', 'ops', 'bootSweeps.ts'), 'utf8');
    const activationSource = readExtensionSources();

    expect(source).toMatch(
      /reconcileShipRuns\(deps\.store, pidAlive[\s\S]{0,80}?deps\.info\(\s*describeStaleShipRun\(/,
    );
    expect(activationSource.indexOf('runBootSweeps({')).toBeLessThan(
      activationSource.indexOf('void resumeStrandedShips({'),
    );
  });

  it('identifies restored terminals by pid, which a reload does not strip', () => {
    const source = readExtensionSources();

    // A reattached terminal reports no launch env, so the pid captured at
    // creation is the only surviving terminal→ticket link. Capture it, and
    // resolve every revived terminal's pid BEFORE the adoption scan runs —
    // otherwise the scan sees nothing and recovery launches a second agent.
    expect(source).toContain('identity.remember(terminal, opts.env, opts.identity, opts.mcp)');
    expect(source).toContain(
      'vscode.window.terminals.map((terminal) => terminalIdentity.resolve(terminal))',
    );
    expect(source).toContain('await terminalIdentity.resolve(terminal);');
    expect(source).toContain('restoredSessionOf(terminal, terminalIdentity)');
    expect(source).toContain('getSessionLaunchIntent(localStore, launchId)');
    // A pid outlives the process that held it; a record that outlives its
    // terminal would hand the next owner of that pid to the wrong ticket.
    expect(source).toContain('vscode.window.onDidCloseTerminal((terminal) => {');
    expect(source).toContain('terminalIdentity.forget(named.ticketId)');
  });

  it('does not run project recovery from an unbound startup window', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'extension.ts'),
      'utf8',
    );

    expect(source).toContain(
      'const startupProject = currentProject();\n  if (startupProject)',
    );
    expect(source).toContain(
      'const project = currentProject()!;',
    );
  });

  it('binds dashboard agent switching to the header selection, host confirmation, and the normal launch path', () => {
    const source = readExtensionSources();
    expect(source).toContain('applyAgentSwitchSelection(');
    expect(source).toMatch(
      /fixExecutionActive: listRecoveryRounds\(localStore, ticketId\)\s*\.some\(\(round\) => round\.status === 'fixing'\)/,
    );
    expect(source).toContain('modal: true');
    expect(source).toContain("guardProviderCapability('sessions', provider)");
    expect(source).toContain(
      "if (!options.providerReady && !(await guardCapability('sessions', ticketId))) return startGuards.failedLaunch(",
    );
    expect(source).toContain("sessions.disposeSession(ticketId, { reason: 'replace' })");
    expect(source).toContain("vscode.commands.executeCommand('karst.openSession', ticketId, options)");
    expect(source).toContain("logError('agent session switch failed', error)");
    expect(source).toContain(
      'finally {\n      provider.refresh();\n      dashboard.pushState(ticketId);\n      showStatusFor(ticketId);\n    }',
    );
  });

  it('keeps evidence status visible in the bounded-evidence Quick Pick', () => {
    const source = readExtensionSources();
    expect(source).toContain('row.status');
    expect(source).toContain('statusLabel');
  });

  it('renders the status bar from one raw key and logs a failed ticket read (SB-4)', () => {
    const source = readExtensionSources();
    // The key is passed RAW: statusBarText formats the ref once, so no "T3 · T3".
    expect(source).toContain("key: t.key ?? '',");
    expect(source).not.toContain('key: formatTicketRef(ticketId, t.key),');
    // The staging state is gone from the model; the bar reads the glyph word.
    expect(source).not.toContain('state: t.agentState');
    // A throwing read is logged and hides the item instead of leaving stale text.
    expect(source).toContain(
      "} catch (err) {\n      logError('karst: status bar render failed', err);\n      statusBar.render(null);\n    }",
    );
  });

  // Task 8 wiring: the Tester and Review AI processes and the verifier gate
  // runner must be reachable from the extension composition root — a stage
  // that passes its focused unit tests while the host never resolves its
  // processes into `driveTicket` is exactly the wiring gap this pins. The
  // resolvers compose the SAME `instrument(resolveAdapter(...))` path
  // `wiring.test.ts` scans, so instrumentation stays centralized.
  it('wires the resolved Tester and Review processes and the verifier runner into the driver', () => {
    const source = readExtensionSources();

    expect(source).toContain("uatTester: (id, override) => processFor(id, 'uat-tester', override)");
    expect(source).toContain("reviewProcess: (id) => processFor(id, 'review')");
    expect(source).toContain('runVerifier: runProcess');
    expect(source).toContain('resolveProcessAssignment(');
    expect(source).toContain('currentManifest() ?? emptyManifest(),');
    expect(source).toMatch(/provider: override\?\.provider \?\? t\?\.agentProvider \?\? undefined,\s*model: override \? \(override\.model \?\? undefined\) : t\?\.model \|\| undefined,\s*effort: t\?\.effort \|\| undefined,\s*preset: t\?\.agentPreset \?\? undefined,\s*},\s*modelCatalog,\s*\)/);
    expect(source).toContain(
      'adapter: instrument(resolveAdapter(assignment.provider), assignment.provider)',
    );
    expect(source).not.toContain('adapter: currentAgentAdapter(ticketId)');
  });

  // Task 3: EVERY configured inside process role must be executable from the
  // extension composition root — the ticket-form analyzer, the Tester, the
  // Review findings process, the two Fix roles (resolved by the gate that
  // failed) and the PR-description process. The null collapse used to be
  // type-asserted at this seam; the callbacks now return
  // `DriveProcessBundle | null` natively.
  it('wires every configured inside process role, with no null-collapse type assertion at the seam', () => {
    const source = readExtensionSources();

    expect(source).toContain("processFor(ticketId, 'uat-fix')");
    expect(source).toContain("processFor(ticketId, 'review-fix')");
    expect(source).toContain("processFor(ticketId, 'pr-description')");
    // The ticket form's analyzer is its own process role, resolved through the
    // same seam (869edcm45 follow-up).
    expect(source).toContain("processFor(ticketId, 'ticket-analysis', override)");
    expect(source).toContain('resolveAnalysisProcess: analysisProcess');
    // The seam's callbacks return `DriveProcessBundle | null` natively — the
    // old host-side null collapse is gone (the needle is split so the residual
    // guard in Task 7 stays clean).
    const seamAssertion = ['undefined as unknown as', 'DriveProcessBundle'].join(' ');
    expect(source).not.toContain(seamAssertion);
    expect(source).toContain('DriveProcessBundle');
  });

  // The ticket form's analysis runs through the SETTINGS Ticket-analysis
  // assignment: when the row names a profile (`processes.ticketAnalysis.agent`),
  // the execution boundary must resolve the profile's BODY and overlay it as
  // the assignment's `instructions` — the ONLY prompt source now that the
  // inline `processes.<key>.instructions` override is retired
  // (replacing the built-in analyzer role block). Without this wiring the
  // selected Settings agent makes no difference to the ticket analysis — the
  // reported bug. The overlay lives at the shared `processFor` seam, so the
  // same rule wires UAT / Review / Fix, not just the analyzer.
  it('overlays the assigned Settings profile body as the process instructions at the processFor seam', () => {
    const source = readExtensionSources();

    // The seam reads the assignment's PROFILE reference (not the ticket's
    // single-subagent pick) and resolves its body…
    expect(source).toMatch(/assignment\.agent/);
    expect(source).toMatch(/soloAgentBody\(assignment\.agent\)/);
    // …with no second source able to outrank it: the retired inline override
    // must not come back as a branch here.
    expect(source).not.toMatch(/assignment\.instructions !== undefined/);
    // …and the resolved body is layered onto the assignment as `instructions`.
    // (the profile's `context: minimal` rides beside it, resolved from the same body).
    expect(source).toMatch(/\.\.\.assignment,\s*instructions,/);
    expect(source).toContain('resolveProfileContext(assignment.agent, instructions, logger.warn)');
    // Only the prompt-BEARING roles resolve a body, and that vocabulary is the
    // shared one — never a literal re-declared here.
    expect(source).toContain('new Set<ProcessRole>(PROMPT_BEARING_ROLES)');
    // The wrong #170 seam is gone: the ticket's own single-subagent pick never
    // hijacks the headless analysis (it drives the SESSION).
    expect(source).not.toContain('assignment: { ...bundle.assignment, instructions: body }');
  });

  // Task 3: a configured-ABSENT Fix process (enabled: false) must never reach
  // the session manager — no nudge, no launch, no fabricated process evidence —
  // and a live session whose identity differs from the configured Fix
  // assignment must be retired through the normal session-switch lifecycle and
  // relaunched through the explicit assignment override, never relabeled.
  it('refuses a disabled Fix process at the session seam and launches differing identities through the assignment override', () => {
    const source = readExtensionSources();

    expect(source).toContain('configured Fix process disabled');
    expect(source).toMatch(/if \(process === null\) \{\s*logger\.info\s*\(/);
    expect(source).toContain("sessions.disposeSession(ticketId, { reason: 'replace' })");
    expect(source).toContain('assignment: process.assignment');
    // The override resolves the launch adapter from the assignment's provider —
    // the ticket/manifest precedence is bypassed, never consulted.
    expect(source).toContain('resolveAdapter(options.assignment.provider)');
  });

  // A fix that can never start (disabled process, unprobeable core) or a fix
  // whose session died without the marker must park the fix STAGE ROW — the
  // machine enters fix `running`, and nothing re-read it before, so a ticket
  // resting at fix for a human kept claiming the agent was actively fixing.
  it('parks the fix stage row whenever the host leaves a ticket at fix with no execution', () => {
    const source = readExtensionSources();

    expect(source).toContain('parkFixStage(localStore, ticketId, FIX_PARKED_PROCESS_UNAVAILABLE');
    expect(source).toContain("!hasFixingRound(localStore, ticketId) &&\n          parkFixStage(localStore, ticketId, FIX_PARKED_NO_EXECUTION");
    expect(source).toContain('the configured Fix process is disabled');
    expect(source).toContain('the configured Fix core is not available');
    expect(source).toContain('its session closed with no fix');
  });

  it('delegates configured Fix compatibility so only replacement paths probe before disposal or launch', () => {
    const source = readExtensionSources();
    const fixStart = source.indexOf('async function resumeFixSession(');
    const fixEnd = source.indexOf('// The §5.4-safe driver nudge', fixStart);
    const fix = source.slice(fixStart, fixEnd);

    expect(fix).toContain('resumeConfiguredFixExecution(localStore, {');
    expect(fix).toContain('sessionIdentity: () => sessions.sessionIdentity(ticketId)');
    expect(fix).toContain(
      "guardProviderCapability('sessions', process.assignment.provider)",
    );
    expect(fix).toContain("dispose: () => sessions.disposeSession(ticketId, { reason: 'replace' })");
    expect(fix).toContain('providerReady: true');
  });

  // The create-ticket API lands tickets on THIS window's project (the DB is
  // shared by every window), and a created ticket must appear in the sidebar
  // without anyone opening the form. Pinned as source like every wiring case
  // in this file: extension.ts imports `vscode` and cannot load under vitest.
  it('wires the ticket API to the window project and a sidebar refresh', () => {
    const source = readExtensionSources();

    expect(source).toContain('ticketApi: {');
    expect(source).toContain('projectId: () => currentProject()?.id,');
    expect(source).toContain('onTicketCreated: (ticketId) => {');
  });

  // A graph run stuck at `planning` whose bootstrap planner process is dead
  // was never reconciled: `reconcileGraphRun` swept node runs only, and a
  // `planning` run has no node runs — so the ticket sat at impl forever. The
  // reconcile now sweeps the bootstrap planner run (dead → planner `stale` +
  // run blocked recoverably), the reconcile wrapper writes the blocked run's
  // `approach-graph-failed` stage block, and the typed recovery relaunches a
  // fresh bootstrap planner on the SAME graph run, which the host launches.
  // Pinned as source: extension.ts imports `vscode` and cannot load under
  // vitest. The decision logic is pinned in reconcile.test.ts and
  // recovery.test.ts; this pins the WIRING.
  it('reconciles a dead bootstrap planner, settles its stage block, and wires the bootstrap relaunch', () => {
    const source = readExtensionSources();

    // The reconcile wrapper settles a run this pass blocked (node OR planner),
    // writing the stage block the dashboard's graph-recovery Resume reads.
    expect(source).toMatch(/if \(result\.status === 'blocked'\) \{\s*settleGraphRun\(gs\.db, graphRunId\);/);
    // The recovery's `relaunched` result is handled in BOTH resume paths and
    // launches a fresh bootstrap planner through a dedicated host binding.
    // (the shared dispatch owns the launch: graphRecoveryDispatch.ts)
    expect(source).toContain('launchBootstrap: graphBootstrapRelaunch');
    expect(source).toContain('const launchBootstrapRelaunchHost = async (launch: BootstrapRelaunchRequest)');
  });

  it('closes the election→launch gap: a committed replan election immediately begins a planner', () => {
    // `electReplan` commits the drain in its own transaction. Without the
    // follow-up launch the run sat `draining` with no planner row, and only the
    // 15s reconcile retried — which a restart could turn into a permanent
    // `no-revision` strand. The election path now fires the SAME host seam
    // reconcile uses. Pinned as source: extension.ts imports `vscode`.
    const source = readExtensionSources();
    expect(source).toMatch(
      /if \(elected\.elected\) \{\s*void relaunchReplanPlannerHost\(graphRunId\);\s*\}/,
    );
  });

  it('drives a live node in a replan drain before the planner is allocated', () => {
    // T1322: a node can still be live when the election drains the run. The
    // draining branch drives the completing nodes (whose pipeline now
    // integrates in a replan drain) and only then allocates the N+1 planner.
    // Pinned as source: extension.ts imports `vscode`.
    const source = readExtensionSources();
    const start = source.indexOf("if (status === 'draining') {");
    const end = source.indexOf("if (status === 'blocked') {", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const draining = source.slice(start, end);
    expect(draining).toContain('await driveReplanDrain(');
    expect(draining).toContain('relaunchReplanPlanner: relaunchReplanPlannerHost');
    expect(draining).toContain('const accepted = acceptSubmittedReplan(graphDriverDeps(), graphRunId);');
  });

  it('refreshes and wakes recovered graph work, while describing blocked Stop accurately', () => {
    const source = readExtensionSources();

    expect(source).toContain('onRecovered: onGraphRecovered');
    expect(source).toContain('provider.refresh();\n    dashboard.pushState(ticketId);\n    void driveGraphRunContinuation(graphRunId);');
    expect(source).toContain('void driveGraphRunContinuation(graphRunId);');
    expect(source).toContain('r.drained || r.terminated > 0');
  });

  it('refreshes and wakes every successful graph recovery from the legacy resume-stage route', () => {
    const source = readExtensionSources();
    const start = source.indexOf('resumeStage: (ticketId, stageKey) => {');
    const end = source.indexOf('openFullEvidence:', start);
    const resumeStage = source.slice(start, end);

    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(resumeStage).toContain('dispatchGraphRecovery(recoverySeams');
  });

  // The sidebar's super-thin edge line (SIDEBAR-SUPER-THIN-EDGE-LINE-SO) is a
  // webview-side VISUAL: the host owns only the settings→side resolution. A
  // webview cannot see whether it is docked in the primary or secondary
  // sidebar, so `auto` must read `workbench.sideBar.location` and take the
  // opposite edge, the user setting overrides it, and BOTH settings must push a
  // fresh side when they change. Pinned as source like every wiring case here:
  // extension.ts imports `vscode` and cannot load under vitest.
  it('resolves and pushes the sidebar edge line from both settings, on load and on change', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'extension.ts'),
      'utf8',
    );

    // Resolution goes through the pure, unit-tested resolver — never an inline
    // `location === 'left' ? ... : ...` re-derivation here.
    expect(source).toContain('resolveSidebarEdge(');
    expect(source).toContain("getConfiguration('karst').get('sidebar.edge')");
    expect(source).toContain("getConfiguration('workbench').get('sideBar.location')");
    // Initial push, and a re-push only when one of the two settings changed.
    expect(source).toContain('provider.setEdge(resolveEdgeSide());');
    expect(source).toContain("e.affectsConfiguration('karst.sidebar.edge')");
    expect(source).toContain("e.affectsConfiguration('workbench.sideBar.location')");
    expect(source).toMatch(
      /onDidChangeConfiguration\(\(e\) => \{[\s\S]{0,400}?provider\.setEdge\(resolveEdgeSide\(\)\);/,
    );
  });

  // A ticket reaching done has merged, so its services keep running unless
  // stopped. All three done entry points (driver, onTicketCompleted from merge/dismiss,
  // and the background PR sweep) must invoke maybeStopServersOnDone.
  it('invokes maybeStopServersOnDone on all three paths that can enter done', () => {
    const source = readFileSync(
      join(process.cwd(), 'src', 'extension.ts'),
      'utf8',
    );

    // 1. driveTicket's onTicketDone
    expect(source).toMatch(
      /onTicketDone:\s*\(id\)\s*=>\s*\{[\s\S]{0,100}?void maybeStopServersOnDone\(serverLifecycleDeps,\s*id \?\? ticketId\);/,
    );
    // 2. onTicketCompleted (makeDashboardActions completedTicket closure)
    expect(source).toMatch(
      /closeTerminalsOnTicketCompleted\([\s\S]{0,150}?void maybeStopServersOnDone\(serverLifecycleDeps,\s*ticketId\);/,
    );
    // 3. background PR sweep's settleShipGates landed loop
    expect(source).toMatch(
      /for\s*\(const id of landed\)\s*\{[\s\S]{0,250}?void maybeStopServersOnDone\(serverLifecycleDeps,\s*id\);/,
    );
  });
  it('runs one fix resume per ticket and re-checks Stop after the provider wait', () => {
    const source = readFileSync(join(process.cwd(), 'src', 'extension.ts'), 'utf8');
    expect(source).toMatch(/fixResumesInFlight\.has\(ticketId\)[\s\S]{0,200}?return;[\s\S]{0,200}?fixResumesInFlight\.add\(ticketId\)/);
    expect(source).toMatch(/finally\s*\{\s*fixResumesInFlight\.delete\(ticketId\)/);
    expect(source).toMatch(/eligible:\s*\(\)\s*=>\s*driver\.shouldContinue\(ticketId\)/);
  });
});
