import { makeStartGuards, type SessionOutcome } from './extension/ops/startOutcome.js';
import { IMAGE_EXTENSIONS, VIDEO_EXTENSIONS } from './attachments/kinds.js';
import { hostFallbackPrompts } from './extension/ops/sandboxLaunchOps.js';
import { renderCitationText } from './model/archCitations.js';
import { listArchCitations } from './store/archCitations.js';
import { resolveTicketBaseRef } from './workflow/baseRef.js';
import { listInstalled } from './approaches/pkg.js';
import { packagedApproachDefs } from './approaches/withBuiltInApproaches.js';
import { listTicketLifecycle } from './store/runningServers.js';
import { makeCloudSidebarActions } from './ui/sidebar/cloudActions.js';
import { registerCloseCommands } from './extension/ops/closeCommands.js';
import { createDrain } from './runtime/drain.js';
import { defaultSleepLedger, startSleepLedger } from './runtime/sleepLedger.js';
import { registerReloadWhenIdle } from './extension/reloadWhenIdleBinding.js';
import { registerKeepAwake } from './extension/keepAwakeBinding.js';
import { onDrainChange } from './extension/ops/reloadDrainView.js';
import { guardShipStart, ShipDrainingError } from './extension/ops/reloadWhenIdle.js';
import { makeRetryShip, makeShipRetrySeams } from './extension/ops/shipRetryOps.js';
import { sessionDelivery } from './extension/ops/fixWatchdog.js';
import { makeInsideActionHost } from './extension/insideActionHost.js';
import { brandTabIcon, agentStarterTemplate } from './extension/brandTabIcon.js';
import { worktreePathContext } from './extension/worktreePathContext.js';
import { currentConflictDelivery } from './store/fixDeliveries.js';
import { makeConflictDelivery } from './extension/ops/conflictDeliveryOps.js';
import { activateCliCopy, resolveGraphCliEntry } from './extension/cliCopy.js';
import { cliEntryAndManifest, cliLiteral, cliSessionInput, launchTokens, buildCliContextPrefix, buildCliStagePrefix, buildCliPhasePrefix, buildCliGuidePrefix, buildCliServersPrefix, buildCliTestPrefix, buildCliFixBriefPrefix, buildCliConflictBriefPrefix } from './extension/cliPrefixes.js';
import { terminalEnv, makeTerminalIdentityRegistry, restoredSessionOf, wrapTerminal, graphTerminalCwd, wrapRevivedGraphTerminal, makeTerminalHost, makeGraphTerminalHost } from './extension/terminalHosts.js';
import { vscodeNotify, makeDashboardActions } from './extension/dashboardActions.js';
import { makeAlignmentTrigger } from './extension/alignmentBinding.js';
import { makePhasesOf } from './extension/approachPhases.js';
import { parkGateOnDriverFailure } from './extension/ops/parkOnDriverFailure.js';
import { makeReviewArtifactsBinding } from './extension/reviewArtifactsBinding.js';
import { graphPreserveSeams } from './extension/graphPreserveBinding.js';
import { createGraphClaimEvidence } from './extension/graphClaimEvidenceBinding.js';
import * as vscode from 'vscode'; import { RestoreGate, hostTracker, makeRestorers, registerRestoreSerializers } from './extension/panelRestoreBinding.js';
import { registerDoctorCommand } from './ui/doctor/host.js';
import { readFileSync, mkdirSync, existsSync, writeFileSync, statSync, appendFileSync, rmSync, watch as fsWatch } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat as fsLstat, readFile as fsReadFile, readlink as fsReadlink, realpath as fsRealpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

import { describeBuildInfo, readBuildInfo } from './buildInfo.js';
import { openStore, type Store } from './store/db.js';
import { baselineDependentsFor } from './store/baselineRefs.js';
import { backfillSpillOversized } from './attachments/spill.js';
import { runImmediateTransaction } from './store/transactions.js';
import { killTree } from './runtime/processTree.js';
import { bindApproachChangeCancel } from './approaches/graph/approachChange.js';
import { describeStoreOpenFailure } from './extension/storeOpenFailure.js';
import { ticketIdArg } from './extension/ops/args.js';
import { warnBaseNotPulled as warnBaseNotPulledOp } from './extension/ops/baseNotPulled.js';
import { spinRepoPicks, servicesOnlyArg } from './extension/ops/spinPicks.js';
import { resolveConflictClick } from './extension/ops/conflictResolveOps.js';
import { ticketHandOff } from './extension/ops/guardedHandOff.js';
import { compileExpertSpend, compileSpentNodeRuns, parkGraphLaunchFailure, projectMaxReplans } from './extension/ops/graphRecovery.js';
import { driveReplanDrain } from './extension/ops/graphReplanDrain.js';
import { graphLaunchIdentity, processRunAttribution } from './extension/ops/graphLaunchIdentity.js';
import { createGraphDepsPreflight, openWorkspaceDepsEditor } from './extension/graphDepsBinding.js';
import { archiveTicketOp, unarchiveTicketOp, archiveInactiveWorktreesOp, type ArchiveOpsDeps } from './extension/ops/archiveOps.js';
import { deleteTicketOp, createFollowUpTicketOp, createSubtaskOp, detachSubtaskOp, type LifecycleOpsDeps } from './extension/ops/lifecycleOps.js';
import { attentionPicks, facetPicks, resolveFacetPicks } from './extension/ops/pickers.js';
import { makePrSyncLoop } from './extension/ops/prSyncLoop.js';
import { aheadFor, createUndeliveredTracker } from './extension/ops/deliverToPrOps.js';
import { regenerateEntries, makeLaunchTracker, makePlacementCheck, makeSandboxPreflight, makeSessionOwnerSync, makeStopSession, registerAutopilotCommands, startAutopilot, stableWindowId } from './extension/autopilotBinding.js';
import { conflictRounds, armConflictRound, isAutoDelivering, isConflictRoundStalled, freeSlotOnConflictRoundEnd } from './extension/ops/autoDeliverOps.js';
import { makePrFeedbackDeps } from './extension/ops/prFeedbackSync.js';
import { runBootSweeps, runBridgeSweep } from './extension/ops/bootSweeps.js';
import { accountForLaunch, accountsConfig, activeAccountLabel, launchAccountName, sessionReaderEnv } from './agent/accounts/registry.js';
import { sbxTokenEligibility } from './extension/sbxTokenStore.js';
import { wireAccounts } from './extension/ops/accountsWiring.js';
import { registerSbxOauth } from './extension/sbxOauthBinding.js';
import { bindAccountsHost } from './extension/accountsHostBinding.js';
import { makeBridgeBuild } from './extension/ops/bridgeWiring.js';
import { wireSshBridge } from './extension/ops/sshBridgeWiring.js';
import { hostRerunFor, makeRequestedRerunSweep, preBriefRerunFor } from './extension/ops/fixRerunOps.js';
import { makeFixParkNotifier } from './extension/ops/fixParkNotify.js';
import { ticketToastLabel } from './extension/ticketToastLabel.js';
import { bindGateRerunDeps } from './extension/gateRerunBinding.js';
import { createBridgeRegistry, type BridgeRegistry } from './agent/bridge/bridgeRegistry.js';
import { autostartCapsFrom, makeSubtaskAutostart } from './extension/ops/subtaskAutostartOps.js';
import { isAgyRecipient } from './extension/ops/messageDeliveryOps.js';
import { makeMailDeliveryWiring } from './extension/ops/mailDeliveryWiring.js';
import { makeFixDeliveryWiring, FIX_DELIVERY_INTERVAL_MS } from './extension/ops/fixDeliveryWiring.js';
import { resumeStrandedShips } from './extension/ops/strandedShip.js';
import type { ShipGatesDeps } from './extension/ops/shipGatesOps.js';
import { autoDeliverAction, shipBaseCheck, shipBaseRemedy, refreshUndeliveredForShipTickets, deliverBlockedPrompt, sendCiFailureAction, type CiActionsInput, type CiHost } from './extension/ops/ciActionsWiring.js';
import { toWorktreeSpecs } from './extension/ops/worktreeSpecs.js';
import { fixBriefForTicket } from './extension/ops/fixBriefForTicket.js';
import { sendBackBriefForTicket } from './extension/ops/sendBackBriefForTicket.js';
import { markRead } from './store/ticketMessages.js';
import { startFixWatchdog } from './extension/ops/fixWatchdog.js';
import { createLivenessLoop } from './extension/ops/livenessLoop.js';
import { watchExternalChanges } from './store/externalChanges.js';
import { ExternalChangeSync } from './ui/dashboard/externalSync.js';
import { SidebarViewManager } from './ui/sidebar/panel.js';
import { makeActivityActions } from './extension/ops/activityOps.js';
import { makeSidebarViewHost, SIDEBAR_VIEW_ID } from './ui/sidebar/host.js';
import { resolveSidebarEdge } from './ui/sidebar/edge.js';
import { ActiveTicketTracker } from './ui/activeTicket.js';
import { FACETS, facetCounts } from './ui/sidebar/facets.js';
import { openTicketFromList } from './ui/sidebar/navigation.js';
import { DashboardManager } from './ui/dashboard/panel.js';
import { makeDashboardPanelHost } from './ui/dashboard/host.js';
import { DASHBOARD_LAYOUT_KEY, resolveDashboardLayout, type DashboardLayout } from './model/dashboardLayout.js';
import { loadWorktreeStats } from './ui/dashboard/worktreeStats.js';
import { buildGateOptionsLoader } from './ui/dashboard/gateOptions.js';
import { takeGateSnapshot } from './extension/ops/gateSnapshotOps.js';
import { baselineReviewRoot, buildBaselineRowsLoader } from './ui/dashboard/baselineRows.js';
import { sweepBaselineReviewCache } from './ui/dashboard/baselineReviewRetention.js';
import { makeShipPreviewLoader } from './workflow/shipPreview.js';
import { makeSidebarArtifactCounts } from './extension/ops/storedArtifactOps.js';
import { createStoredArtifactBinding } from './extension/storedArtifactBinding.js';
import { createInteractiveUsageLimitBinding } from './extension/interactiveUsageLimitBinding.js';
import { createUsageLimitParkBinding, makeUsageLimitAgentModelPicker, makeUsageLimitCarryPicker, driverLockedRun } from './extension/usageLimitParkBinding.js';
import { makeCarriedPickWiring } from './extension/ops/carriedPickWiring.js';
import { readStageLog } from './ui/dashboard/stageLogReader.js';
import { ServerLogsReader } from './ui/dashboard/serverLogsReader.js';
import { TicketChangesManager } from './ui/diffs/panel.js';
import { makeChangesPanelHost } from './ui/diffs/host.js';
import {
  StaleDiffTargetError,
  TextDiffUnavailableError,
  inspectWorktree,
  prepareDiff,
  type DiffTarget,
  type FileChangeStatus,
  type PreparedDiffResource,
} from './ui/diffs/git.js';
import { buildTicketChangesSnapshot } from './ui/diffs/snapshot.js';
import { diffNodeChangeId } from './ui/diffs/treeModel.js';
import { confirmDiscard, wireDiffsTree } from './extension/diffsHost.js';
import { discardChanges as gitDiscard, unstageFile as gitUnstage } from './ui/diffs/gitActions.js';
import {
  type VirtualDocumentAttempt,
  VirtualDocumentRegistry,
} from './ui/diffs/hostResources.js';
import { deferSessionRetry, SessionManager, type OpenSessionOptions, type RestoredSessionDisposition } from './ui/session.js';
import { identifyTerminal, parseSessionTerminalRecords, type SessionTerminalRecord } from './ui/terminalIdentity.js';
import { closeTerminalsOnTicketCompleted } from './extension/ops/completeTicketOps.js';
import { maybeStopServersOnDone, type ServerLifecycleDeps } from './extension/ops/serverLifecycle.js';
import { closeDoneTerminalsOf, type DoneTerminalProbe } from './ui/doneTerminals.js';
import { TerminalDashboardBinder } from './ui/bind/binder.js';
import {
  classifyRestoredSession,
  planSessionRecovery,
  recoverSession,
  recoveryOutcomeDisposition,
  sessionOwnershipAction,
  SerializedStateWriter,
  SessionRecoveryLifecycle,
  isCurrentHookAfterAdopt,
  shouldApplySessionHookState,
  type RecoveryCandidate,
} from './ui/sessionRecovery.js';
import { resolveAdapter } from './agent/registry.js';
import { dockerKillContext } from './agent/backendProbe.js';
import { resolveInstallToken } from './extension/ops/approachGithubToken.js';
import { installProbeRecorder, registerProbeCommand } from './uatHost/probe/vscodeProbe.js';
import { resolveLaunchIdentity, resolveTicketProvider } from './agent/launchIdentity.js';
import { resolvePresetDefaults } from './agent/agentPresets.js';
import { resolvePlanningDefaults } from './agent/planningDefaults.js';
import { resolveProcessAssignment, type DriveProcessBundle } from './agent/processAssignment.js';
import {
  PROMPT_BEARING_ROLES,
  type ProcessRole,
} from './manifest/validate/processAssignments.js';
import { runProcess } from './workflow/gates/run.js';
import {
  recordSessionLaunchIntent,
  failSessionLaunchIntent,
  getSessionLaunchIntent,
} from './store/sessionLaunchIntents.js';
import {
  recordFixLaunchIntent,
  recoveryDecision,
  listRecoveryRounds,
  interruptActiveFixExecution,
  parkFixStage,
  hasFixingRound,
  activeRecoverySeries,
  FIX_PARKED_PROCESS_UNAVAILABLE,
  FIX_PARKED_NO_EXECUTION,
  ticketsWithPendingFix,
} from './store/recoveryRounds.js';
import type { AgentAdapter, Materialized } from './agent/adapter.js';
import { bundledModelCatalog } from './agent/modelCatalog.js';
import { applyAgentSwitchSelection, type AgentSwitchOutcome } from './agent/sessionSwitch.js';
import { AGENT_PROVIDER_LABELS } from './model/agentIdentity.js';
import {
  catalogDiagnosticSeverity,
  formatCatalogDiagnostic,
  loadModelCatalog,
} from './agent/modelCatalogLoader.js';
import { makeMementoCatalogCache } from './agent/modelCatalogCache.js';
import { buildSessionSeed, type SessionSeed } from './agent/seed.js';
import { writeSessionInstructions } from './agent/instructions.js';
import {
  launchInvocation,
  freshLaunchLead,
  composeResumeSeed as composeResumeSeedEntry,
  composeConflictSeed,
} from './agent/entrySeed.js';
import { shouldResumeSession } from './agent/resumeDecision.js';
import { launchHasMcp } from './agent/karstCommandText.js';
import { launchSkillPacksForTicket } from './extension/ops/skillPackLaunchOps.js';
import { markerStageFor } from './agent/markerStage.js';
import { agyPointerBusy, type AgyWatchState } from './agent/agyConversationWatch.js';
import { type AgyUsageState } from './agent/agyUsageWatch.js';
import { createAgyWatchLoop, AGY_WATCH_INTERVAL_MS } from './extension/ops/agyWatchLoop.js';
import { createCodexRolloutWatchLoop, CODEX_ROLLOUT_WATCH_INTERVAL_MS } from './extension/ops/codexRolloutWatchLoop.js';
import { bridgePaths } from './agent/bridge/bridgeDir.js';
import { sweepClaudeTranscript } from './agent/claudeTranscriptSweep.js';
import { isGraphSessionEnv } from './approaches/graph/transport/env.js';
import { makeTranscriptReader } from './agent/claudeTranscriptRead.js';
import { createLiveHeadlessBinding } from './extension/liveHeadlessBinding.js';
import { sandboxCwdFor } from './agent/sandboxTranscriptCwd.js';
import { getPlacement } from './store/placement.js';
import { createStallBinding } from './extension/stallBinding.js';
import { createPlanningOps } from './extension/ops/planningOps.js'; import { sweepPlanningArchive } from './extension/ops/planningAutoArchive.js'; import { prunePlanningScratch } from './extension/ops/planningScratchRetention.js'; import { offerPlannerRestart } from './extension/planningRestartOffer.js'; import { execGit, gatherPlanningHistory } from './extension/ops/planningHistory.js';
import { createPlanningOutbox } from './extension/ops/planningOutbox.js'; import { archDocFiles, commitExistsViaGit, gitCatFileBatch, repoPathsOf, repoTargetsOf, resolveBaseShasOf } from './extension/ops/planningConstraintChecks.js';
import { activateSetupFeature } from './extension/setupWiring.js';
import { refreshProposalIndex } from './extension/ops/planningIndex.js';
import { createPlanningProposalOps, type ProposalChoice } from './extension/ops/planningProposalOps.js';
import { setTicketPriorityOp } from './extension/ops/ticketPriorityOps.js';
import { listPendingProposals } from './store/planningProposals.js';
import type { TicketFormPrefill } from './ui/ticketForm/panel.js';
import {
  resolveClaudeProjectsDir,
  claudeTranscriptLocation,
  type ClaudeWatchState,
} from './agent/claudeTranscriptWatch.js';
import type { HookPayload } from './hooks/dispatch.js';
import { dispatchHook, TurnTracker } from './hooks/dispatch.js';
import type { StageKey } from './model/types.js';
import { buildTicketContext, renderGraphTicketContext, renderTicketContext } from './context/ticketContext.js';
import { computeDriftNotes } from './context/drift.js';
import { resolveModelChain } from './agent/models.js';
import { terminalTicketName } from './store/ticketLabelTemplate.js';
import { compactTicketLabel } from './model/followUp.js';
import { tabTitle } from './model/tabTitle.js';
import { ticketGlyph } from './model/ticketGlyph.js';
import { glyphIconPath } from './ui/glyphIcon.js';
import { terminalNaming } from './ui/terminalNaming.js';
import { StatusBarManager } from './ui/statusBar.js';
import { attentionItems, AttentionManager, type AttentionItem } from './ui/attention.js';
import { renderGuideInstruction } from './cli/guide.js';
import { renderServersInstruction } from './cli/serversCommand.js';
import { buildWorkflowInvocation, renderWorkflowCommand, KARST_PLUGIN_NAME, orchestratorCommandBasename } from './agent/workflowCommand.js';
import { startHookEndpoint, type HookEndpoint } from './hooks/endpoint.js';
import { startBackgroundWaitSweep } from './extension/ops/backgroundWaitWiring.js';
import { startGraphWakeupEndpoint, type GraphWakeupEndpoint } from './hooks/graphEndpoint.js';
import { runCoordinatorTick, activeGraphRunIds } from './approaches/graph/coordinator/sweep.js';
import { autoFireImplMarker as autoFireImplMarkerOp } from './extension/ops/graphAutoMarker.js';
import { awaitingImplMarkerRuns } from './store/graph/graphRuns.js';
import { ticketsAwaitingGraphDrive } from './approaches/graph/coordinator/handoff.js';
import { reconcilableGraphRunIds } from './approaches/graph/coordinator/reconcileScope.js';
import { sweepOrphanGraphRuns } from './approaches/graph/coordinator/orphanSweep.js';
import {
  reconcileGraphRun,
  type ReconcileGraphRunDeps,
} from './approaches/graph/coordinator/reconcile.js';
import { discardUnknownProcess } from './approaches/graph/coordinator/discard.js';
import { beginReplanPlannerRun, electReplan } from './approaches/graph/coordinator/replan.js';
import { createSupervisedCliTransport, type SupervisedCliTransport, type SupervisedAgentSession } from './approaches/graph/transport/supervisedCliTransport.js';
import { createGraphUsageBinding } from './extension/graphUsageBinding.js';
import { createGraphUsageLimitBinding } from './extension/graphUsageLimitBinding.js';
import { makeGraphAccountPicker } from './extension/graphAccountPicker.js';
import { makeGraphAccountSeams } from './extension/ops/graphAccountOps.js';
import { createGraphFirstActivityBinding } from './extension/graphFirstActivityBinding.js';
import {
  activeGraphRunFor,
  graphTicketSurface,
  nudgeSurface,
  shouldDriveGraphTicket,
  stoppableGraphRunFor,
  stopActiveGraph,
  restartStoppedGraph,
} from './approaches/graph/entryPoints.js';
import { graphLaunchDecision } from './approaches/graph/launchGuard.js';
import { perKeySingleFlight } from './approaches/graph/singleFlight.js';
import { makeGraphOwnedBinding } from './extension/graphOwnedBinding.js';
import { agentSettingsChanged } from './approaches/graph/modelChange.js';
import { ticketLaunchFields } from './approaches/graph/profileResolver.js';
import { makeModelChangeSeams } from './extension/ops/modelChangeSeams.js';
import { reattachableSessionIdentity } from './approaches/graph/coordinator/reattach.js';
import { runCompletionPipeline, type CompletionPipelineDeps } from './approaches/graph/integration/pipeline.js';
import { createGraphTabClosers, graphSessionNameOf } from './extension/ops/graphTerminalTabs.js';
import { artifactRootDir } from './approaches/graph/artifacts/snapshot.js';
import { declaredWritesFor } from './approaches/graph/integration/claims.js';
import { flipOnEndQuiescence } from './approaches/graph/coordinator/completion.js';
import { resolveGraphDiagnosticIdentity } from './approaches/graph/diagnostics.js';
import { sweepArchivedTicketGraphRuns } from './approaches/graph/archivedSweep.js';
import { recoverGraphRun, type RecoveryDeps } from './approaches/graph/coordinator/recovery.js';
import { makeAutoRecoverySweep } from './extension/ops/graphAutoRecoverySweep.js';
import { type GraphRecoverySeams } from './extension/ops/graphRecoveryDispatch.js';
import type { ReplanLaunchRequest } from './approaches/graph/coordinator/replan.js';
import type { BootstrapRelaunchRequest } from './approaches/graph/coordinator/recovery.js';
import { type ActivationDomain } from './approaches/graph/coordinator/leases.js';
import { activationDomainKeys, type AllowlistCommandAccess } from './approaches/graph/coordinator/conflicts.js';
import { parseGraphDocument } from './approaches/graph/parse.js';
import {
  earliestNodeRunOutcomeForGraphRun,
  nodeOverrideFor,
  nodeRunGraphRunId,
  nodeRunIdsInStatusesForGraphRun,
  nodeRunTicketId,
  setNodeRunProcessRunId,
  type BaseHead,
} from './store/graph/nodeRuns.js';
import { plannerRunIdsForGraphRun, plannerRunStatus, plannerRunTicketId, setPlannerRunProcessRunId } from './store/graph/plannerRuns.js';
import { cleanupTerminalNodeWorkspace } from './approaches/graph/workspace/cleanup.js';
import {
  blockGraphStage,
  fireGraphImplMarkerFromHost,
} from './workflow/graphMarkerGuard.js';
import { DEFAULT_GRAPH_LIMITS } from './manifest/graphConfig.js';
import { acceptSubmittedPlan, acceptSubmittedReplan, bootstrapAndLaunchPlanner, driveReadyNodeRuns, launchReplanPlanner, plannerVocabularyFor, relaunchBootstrapPlanner, readPlannerDiagnostics, compileDiagnosticsSection, PLANNER_SUBMIT_INSTRUCTION, type GraphDriverDeps } from './approaches/graph/driver.js';
import { visitMailboxFacts } from './approaches/graph/visitMailboxFacts.js';
import { runGraphCommand } from './cli/graph.js';
import { buildGraphSessionEnv } from './approaches/graph/transport/env.js';
import { envRef, sessionCliEnv } from './agent/cliEnv.js';
import { createNodeWorkspace } from './approaches/graph/workspace/provider.js';
import { createDepsProvisioner } from './approaches/graph/workspace/workspaceDeps.js';
import type {
  CommandDefinition,
  CompileContext,
  ProfileTier,
  ResolvedRepository,
} from './approaches/graph/compile.js';
import type { GraphDocument } from './approaches/graph/parse.js';
import {
  domainKeyOf,
  gitCommonDirFromFs,
  resolvePhysicalDomains,
  repoWorktreeIndex,
  resolveRepoWorktrees,
  type DomainEntry,
} from './approaches/graph/integration/domains.js';
import { canonicalRepoId } from './runtime/repoId.js';
import { casStatus, GRAPH_RUN_TRANSITIONS } from './store/graph/transitions.js';
import {
  graphRunApproachId as storeGraphRunApproachId,
  graphRunIdTicketStatus,
  graphRunStatus,
  graphRunTicketId as storeGraphRunTicketId,
  graphRunTicketStageAttempt,
  markGraphRunBlocked,
  graphRunById,
} from './store/graph/graphRuns.js';
import { advanceConsumedGraphAttempt } from './extension/ops/graphLaunchOps.js';
import { canonicalPath } from './runtime/pathScope.js';
import { createHookChannelRecorder } from './diagnostics/hookChannel.js';
import { projectEndpointKey, writeCurrentEndpoint } from './agent/hookFailureLog.js';
import { guardHookNotify, refuseForeignProjectTicket } from './extension/ops/foreignProject.js';
import { listWorktreesByTicket, listWorktreesByProject, listServersByTicket } from './store/dashboard.js';
import { interruptImplementationRun } from './store/implementationRuns.js'; import { bindMemory, hostSbxMemory, type MemoryBinding } from './extension/memoryBinding.js';
import { sandboxLaunchFailureApplies, sandboxLaunchFailureOptions } from './extension/ops/sandboxLaunchFailureOps.js';
import { effectiveSelectedBackends } from './extension/ops/effectiveBackends.js';
import { backendForCore } from './agent/backendChoices.js';
import { readSetupFailure } from './agent/sandboxSetup.js';
import { createTicketSandboxBindings, resolveLaunchBackend, withSandboxSpin } from './extension/ops/sandboxSyncOps.js';
import { isRemoteTrusted, readRemoteTrust } from './agent/ssh/remoteTrust.js';
import { readExistingInstallId, readOrCreateInstallId } from './agent/ssh/sshNames.js';
import type { SshRunnerDeps } from './extension/ops/sshRunnerFor.js';
import { NODE_SSH_PROCESS } from './agent/ssh/sshProcess.js';
import { settingsSshBindings } from './extension/ops/settingsSshOps.js';
import { createTunnelDeps, windowTunnelRegistry } from './agent/ssh/sshTunnels.js';
import { hasRunningSandboxService, sshTunnelReattachTickets } from './extension/ops/sshTunnelReattach.js';
import { confirmRemoteTrust, sshRemoteFor } from './extension/ops/sshTrustOps.js';
import { liveRemoteSession, sshSessionQuotaLine } from './extension/ops/sshPlacementOps.js';
import { guardLaunchResume, launchMarkerInstruction, launchWithoutSilentHostFallback, wantsSandboxBackend, wantsSbxBackend, sandboxSeedScrubber } from './extension/ops/sandboxLaunchOps.js';
import { makeSandboxWiring } from './extension/ops/sandboxWiring.js';
import {
  LAUNCH_BUILD_SCRIPT,
  LAUNCH_BUILD_TIMEOUT_MS,
  isKarstCheckout,
  launchWorktreeDev,
  selectLaunchableWorktrees,
} from './commands/launchWorktree.js';
import { parseLaunchWorktreeConfig } from './commands/launchWorktreeConfig.js';
import { defaultGhRunnerAsync } from './integrations/github.js';
import { syncPrStatuses } from './workflow/prSync.js';
import { syncMergeChecks } from './workflow/mergeSync.js';
import { nowIso } from './model/time.js';
import { settleShipGates, settleMergedNothingNew, settleMergedPostPrStages } from './workflow/mergeGate.js';
import { integrateAndReleaseParent, isIntegrating, releaseLandedSubtask } from './workflow/subtaskIntegration.js';
import { autoArchiveDoneTickets } from './store/doneArchive.js';
import { sweepArtifactRetention } from './artifacts/retention.js';
import { wireArtifactCapture } from './extension/artifactCaptureWiring.js';
import { capForGate, lastFailedGate, type GateStageKey } from './workflow/fixAttempts.js';
import { resumeConfiguredFixExecution } from './workflow/fixExecution.js';
import { snapshotThenResume } from './workflow/fixRoundGuard.js';
import { resumeBlockedStage } from './workflow/stageResume.js';
import { buildConflictBrief } from './workflow/conflictSession.js';
import { stopTicketServers } from './runtime/supervisor.js';
import { createServersBinding } from './extension/serversBinding.js';
import { makeServerLogsBinding } from './extension/serverLogsBinding.js';
import { describeReap } from './runtime/worktreeServers.js';
import { reapOrphanedPorts, describeOrphanReap } from './runtime/orphanPorts.js';
import { bindGateRuns, type GateRunsBinding } from './extension/ops/gateRunsOps.js';
import { systemAsyncProcessFacts } from './runtime/serverIdentity.js';
import { killTree as systemKillTree } from './runtime/processTree.js';
import { listBaseBranchCandidates } from './runtime/branchList.js';
import {
  openProcessRun,
  finishProcessRun,
  setProcessRunPromptTelemetry,
} from './store/processRuns.js';
import { pidAlive } from './runtime/pidAlive.js';
import { stopStaleDeliverRuns } from './store/deliverRuns.js';
import { bindOrphanReap, recordSpawnedChild } from './extension/ops/orphanReap.js';
import { archiveInactiveWorktrees, compactArchivedWorktrees } from './runtime/archiveBulk.js';
import { makePortAllocator } from './resolver/allocator.js';
import {
  defaultGitRunner,
} from './integrations/git.js';
import { loadManifest, type Manifest } from './manifest/load.js';
import { DEFAULT_ARCHIVE_DONE_AFTER_DAYS, DEFAULT_ARCHIVE_PLANNING_AFTER_DAYS, DEFAULT_RESILIENCE } from './manifest/schema.js';
import { repoDisplayPath } from './ui/worktreePath.js';
import { writeRepoSignals } from './manifest/write.js';
import { isRunnable } from './manifest/runnable.js';
import { makeManifestCache } from './extension/manifestCache.js';
import {
  createReportIssueHandler,
  DiagnosticDocumentProvider,
  registerDiagnosticDocumentProvider,
} from './extension/reportIssue.js';
import {
  resolveManifest,
  manifestPathOrThrow,
  approachesDirOrThrow,
  agentsDirOrThrow,
  emptyManifest,
  scaffoldManifest,
} from './extension/manifestResolve.js';
import { manifestWatchTarget } from './extension/manifestWatch.js';
import { installApproach } from './approaches/fetch.js';
import {
  cancelAllNpmCommands,
  runNpmCommand,
  withCommandConsent,
} from './approaches/npmCommand.js';
import { resolveApproachPrompt } from './approaches/resolve.js';
import { resolveGraphPrompt } from './agent/graphPrompts.js';
import { isBuiltInApproachId, withBuiltInApproaches } from './approaches/withBuiltInApproaches.js';
import type {
  AgentProvider,
  ApproachDef,
  GraphApproachConfig,
  GraphCommandConfig,
} from './manifest/types.js';
import { instrumentAdapter } from './agent/instrumentedAdapter.js';
import { resilientAdapter, type ModelFallbackEvent } from './agent/resilientAdapter.js';
import { AgentConsole } from './agent/agentConsole.js';
import { GateConsole } from './workflow/gates/gateConsole.js';
import { LiveGateRegistry } from './workflow/gates/liveGates.js';
import type { GateOutputChunk } from './workflow/gates/run.js';
import { recordTokenUsage, listRecentlyUsedModels, onTokenUsageRecorded } from './store/tokenUsage.js';
import { UsagePanelManager } from './ui/usage/panel.js';
import { makeUsagePanelHost } from './ui/usage/host.js';
import { QuotaService, defaultQuotaReaders } from './agent/quota/service.js';
import type { QuotaSnapshot } from './agent/quota/types.js';
import { QuotaOps } from './extension/ops/quotaOps.js';
import { DEFAULT_QUOTA_WARN_THRESHOLD_PCT } from './manifest/validate/quota.js';
import { ResourcesPanelManager } from './ui/resources/panel.js';
import { pendingOutputsByApproach } from './approaches/pendingOutputs.js';
import { makeResourcesPanelHost } from './ui/resources/host.js';
import { ServerLogsManager } from './ui/serverLogs/panel.js';
import { makeServerLogsPanelHost } from './ui/serverLogs/host.js';
import { readApproachPackage, uninstallApproach, readArtifactBody, listArtifacts, setPendingOutputs, type ApproachPackage } from './approaches/pkg.js';
import { readAgentFile, writeAgentFile, removeAgentFile, resolveProfileContext } from './agents/pkg.js';
import { buildAgentPool, poolAgentBody, type PoolAgent } from './agents/pool.js';
import { spinTicket, SpinCancelledError, allocationRanges, hotRepoPaths } from './runtime/spin.js';
import { confirmScope } from './workflow/stages/scope.js';
import { transition } from './workflow/machine.js';
import { driveTicket as driveTicketRun } from './workflow/driveTicket.js';
import { DriverController, driveTriggerSkip, shouldStartDriverOn, ticketsToSweep } from './workflow/driverController.js';
import { reshipAtShipConfirm } from './extension/ops/autoReship.js';
import { clearCiRound } from './store/autopilot.js';
import { shipTicket as runShipTicket, hasCompletedShipRun } from './workflow/stages/ship.js';
import { shipClearedEvent, shipStepEvent } from './model/inside/progress.js';
import { buildGraphInsideInput } from './ui/dashboard/graphInside.js';
import { repoNameFor as manifestRepoName } from './ui/dashboard/resolvers.js';
import { advanceTicketOnShip, statusPushSkipNote } from './workflow/stages/done.js';
import { advanceTicketOnStart } from './workflow/stages/start.js';
import { setShipCiDebug } from './store/shipCi.js';
import { getTicket, ticketLabel, listTickets, listArchivedTickets, setAgentState, setSessionId, updateTicketFields, clearApproachFromTickets, pauseTicket, unpauseTicket } from './store/tickets.js';
import type { Project } from './store/projects.js';
import { bindProject } from './project/bind.js';
import { resolveProjectSlug } from './project/slug.js';
import { TicketFormManager } from './ui/ticketForm/panel.js';
import {
  buildTicketFormActions,
  NO_REPOS_MESSAGE,
  onSourceRefBound,
  type StartTicketResult,
  type StartTicketOptions,
} from './ui/ticketForm/actions.js';
import { reapAttachments } from './attachments/reap.js';
import { makeTicketFormPanelHost } from './ui/ticketForm/host.js';
import {
  makeTokenProvider,
  setToken,
  clearToken,
  hasToken,
} from './extension/secrets.js';
import { makeTicketingProvider } from './integrations/ticketing.js';
import { makeSubtaskSync } from './extension/ops/subtaskSyncOps.js';
import { SettingsManager, type LoadedManifest } from './ui/settings/panel.js';
import { buildSettingsActions } from './ui/settings/actions.js';
import type { SettingsState } from './ui/settings/state.js';
import { makeSettingsPanelHost } from './ui/settings/host.js';
import { writeManifest, loadAndPersistMigration } from './manifest/write.js';
import {
  makeBoundedLogBuffer,
  makeLogger,
  type LogError,
} from './logging/logger.js';
import { RUNTIME_ASSETS_ROOT } from './runtimeAssetsRoot.js';
import {
  binaryExists,
  type Capability,
  type DependencyFault,
} from './runtime/deps.js';
import { commandOutputAsync } from './runtime/depsAsync.js';
import { createDependencyProbes } from './extension/ops/dependencyProbes.js';
import { createCapabilityGuard, createProviderGuard, describeFaults } from './extension/ops/capabilityGuard.js';
import { buildSetupStatusFromFaults } from './init/status.js';
import {
  applyOpencode2Config,
  checkOpencode2Binary,
  opencode2LoginCommand,
} from './extension/ops/opencode2Ops.js';
import { shouldGateOpencode2Auth, warnOpencode2AuthIfUnset } from './extension/ops/opencode2AuthWarning.js';
import { buildDepsIndicator } from './ui/depsIndicator.js';
import { buildResourceIndicator } from './ui/resourceStatus.js';
import { WorktreeDiskCache } from './runtime/worktreeDisk.js';
import { ResourceMonitor } from './runtime/resourceMonitor.js';
import { sampleProjectRemoteWorkspaces } from './runtime/containerSampler.js';
import { NODE_SBX_PROCESS } from './agent/sbx/sbxProcess.js';
import { getCpuCoreCount } from './runtime/cpuCores.js';
import { aiCallSiteLabel } from './agent/aiCallSites.js';
import { GettingStartedManager } from './ui/gettingStarted/panel.js';
import { buildGettingStartedActions } from './ui/gettingStarted/actions.js';
import { makeGettingStartedPanelHost } from './ui/gettingStarted/host.js';
import { buildSetupStatus } from './init/status.js';
import { buildGettingStartedState } from './ui/gettingStarted/state.js';
import { formatId, formatTicketRef, ticketRefOrUnknown } from './model/entityId.js';
import { markerAdvancedText, markerFailedText, plural, reasonText, ticketLabel as toastTicketLabel, type TicketLabeler } from './model/notifyText.js';
import { OPEN_SYNC_DIFF, RETRY_NOW } from './extension/ops/sandboxLifecycleOps.js';
import { toast, ask, bindToastRecorder } from './extension/toastSeam.js';
import { makeToastRecorder, panelActionRecorder } from './extension/ops/toastRecorder.js';
import { onEventRecorded } from './store/karstEvents.js';
import { bindActionRecorder } from './model/actionResult.js';

/**
 * Extension activation adapter — the host seam (§2.6). Everything below the UI
 * is host-agnostic and unit-tested; this file is the ONE place real `vscode`
 * APIs are bound to those interfaces. It holds no business logic — it wires
 * concrete `vscode` panels/terminals/tree + the hook endpoint into the tested
 * managers, so the extension is a thin shell over covered code.
 */


/** Monochrome silhouette of the same mark, tinted by the status glyph hue. */
const MARK_SVG = join(RUNTIME_ASSETS_ROOT, '..', 'media', 'karst-mark.svg');


/**
 * Per-workspace flag: the user dismissed the fresh-install Getting Started
 * panel. The stored key keeps its legacy `karst.welcomeDismissed` spelling on
 * purpose — it is PERSISTED workspaceState, and renaming it would re-open the
 * panel for every user who had already dismissed it (glossary rename, 869ecknnn).
 */
const LAUNCH_WORKTREE_DISABLED = 'Launching a worktree extension is disabled. Set karst.launchWorktreeDev.enabled to true.';
const GETTING_STARTED_DISMISSED_KEY = 'karst.welcomeDismissed';
/**
 * The hook port this window bound last time. Rebinding it is what keeps a session
 * that outlived a host restart — it baked the old port into its `--settings` at
 * launch and never re-reads the file — from ECONNREFUSING on every hook it fires.
 *
 * `workspaceState`, NOT `globalState`: every window shares global storage, but each
 * window runs its OWN endpoint on its OWN port. With one global key the second
 * window to start hit EADDRINUSE on the first's port, fell back to an ephemeral
 * one, and wrote THAT over the shared key — so when the first window's host
 * restarted it could no longer reclaim the port its live sessions were still
 * posting to, and every one of them ECONNREFUSED for the rest of its life.
 */
const HOOK_PORT_KEY = 'karst.hookPort';
/** Tickets whose terminals this window launched, including hidden terminals. */
const OWNED_SESSION_TICKETS_KEY = 'karst.ownedSessionTickets';
/**
 * The pid this window launched each ticket's terminal under.
 *
 * `workspaceState`, like the keys above: pids name processes this window
 * started. It exists because a reattached terminal comes back WITHOUT its
 * launch environment (see `ui/terminalIdentity.ts`), so the pid is the only
 * surviving terminal→ticket link after a reload.
 */
const SESSION_TERMINALS_KEY = 'karst.sessionTerminals';

/**
 * Whether this window binds a ticket's agent terminal to its dashboard.
 *
 * `workspaceState`, like the keys above and for the same reason: the surfaces it
 * binds — terminals and editor tabs — are window-local, so a global key would
 * make a second window's dashboard reveal terminals the user cannot see.
 */
const BIND_TERMINAL_KEY = 'karst.bindTerminalToDashboard';

/**
 * Global (cross-window) flag: the one-shot adoption of pre-v6 tickets has run.
 * Lives in `globalState` deliberately — the DB it guards is global too, so a
 * per-workspace flag would let the second window adopt all over again.
 */
const PROJECT_ADOPTION_KEY = 'karst.projectAdoptionDone';

/**
 * How often to re-probe open PRs for their real upstream state. A minute keeps
 * the dashboard current (acceptance §2) without hammering gh; the re-entrancy
 * guard drops a tick that overlaps a still-running sweep, so a slow probe never
 * stacks.
 */
const PR_SYNC_INTERVAL_MS = 60_000;
/** Owner-window sub-task autostart tick (plan §A). */
const SUBTASK_AUTOSTART_INTERVAL_MS = 2_000;
/** Mailbox pointer/parent-wake tick (Wave 3). */
const MESSAGE_DELIVERY_INTERVAL_MS = 2_000;

/**
 * How often the graph coordinator sweep ticks, independent of `runPrSync`
 * (G4). The sweep's own liveness promise — "a completion that committed to
 * the database is always eventually scheduled" — must not depend on GitHub
 * being reachable, so it no longer rides the tail of the PR sync's two
 * awaited `gh`/`git` phases. 15s is well under `PR_SYNC_INTERVAL_MS` (60s):
 * graph activations are meant to launch promptly once a token is pending,
 * and a bounded (≤ 100 transitions) tick against the local SQLite registry
 * is cheap enough to run four times as often with no network cost.
 */
const GRAPH_SWEEP_INTERVAL_MS = 15_000;

/**
 * How often the graph RECONCILE pass ticks (INFO-6) — deliberately its OWN,
 * slower cadence, separate from `GRAPH_SWEEP_INTERVAL_MS`. Reconcile probes
 * OS process liveness (async, per run) for every non-terminal run in the
 * project — materially more expensive than the coordinator tick's bounded,
 * local-SQLite-only pass. 60s is the rate BOTH shared before the 15s sweep
 * split (this is a restoration, not a new number): the coordinator tick stays
 * fast for prompt activation, and the crash-recovery pass stays at the old,
 * cheaper-for-the-OS rate. Reconcile also runs once at activation
 * (`runGraphReconcileSweep()` below), so a stalled run from a prior session is
 * still recovered promptly on open, not after a first 60s wait.
 */
const GRAPH_RECONCILE_INTERVAL_MS = 60_000;

/**
 * How stale a stored merge verdict may get before the sweep re-probes it. Unlike
 * a `gh` status call, every probe costs a `git fetch` per repo, so this rides the
 * same one-minute tick but only spends a fetch every five — recent enough that a
 * base moving under an open PR surfaces while the ticket is still on screen.
 */
const MERGE_SYNC_MIN_AGE_MS = 5 * 60_000;

let store: Store | undefined; let memoryGuard: MemoryBinding | undefined;
let endpoint: HookEndpoint | undefined;
let sshTunnelsBinding: { closeAll(): Promise<void> } | undefined; let bridges: BridgeRegistry | undefined; let bridgeRoot: string | undefined; let sandboxB: ReturnType<typeof createTicketSandboxBindings> | undefined; let sandboxLife!: ReturnType<typeof makeSandboxWiring>; // set in activate, before any dashboard opens; // arch:AC-34 (built once the hook endpoint is bound), AC-32
let graphEndpoint: GraphWakeupEndpoint | undefined;
let graphCoordinatorStore: Store | undefined;
let graphTransport: SupervisedCliTransport | undefined;
const pendingApproachInstalls = new Set<Promise<ApproachPackage>>();
let flushSessionOwnership: (() => Promise<void>) | undefined;
let shutdownSessionRecovery: (() => void) | undefined;
/**
 * Torn down BEFORE `store.close()`: an in-flight changes refresh re-enters its
 * loader from a settlement handler, and that loader reads the store
 * synchronously. `context.subscriptions` is drained only after `deactivate`
 * returns, so the manager is registered there AND called here.
 */
let shutdownTicketChanges: (() => void) | undefined;
const pendingSessionRecoveryTasks = new Set<Promise<void>>();

/** Per-ticket single-flight + Stop bookkeeping for the auto-driver (§11/§12). */
const driver = new DriverController();
const drain = createDrain(); // @arch:DRAIN-01, in memory only


/** The toast for a graph Stop: info when it stopped, warn when it did not (@arch:NTF-00 rule 5). */
function graphStopToast(
  label: string,
  r: { outcome?: string; terminated: number; refused: number; drained?: boolean },
): { level: 'info' | 'warn'; text: string } {
  const warn = (text: string) => ({ level: 'warn' as const, text });
  if (r.outcome === 'cancelled') return { level: 'info', text: `${label}: the graph run is cancelled. ${plural(r.terminated, 'process', 'processes')} stopped.` };
  if (r.outcome === 'cancel-refused') return warn(`${label}: the graph run is not cancelled because a live process may not belong to it. Karst stopped no process.`);
  if (r.outcome === 'cancel-raced') return warn(`${label}: the graph run changed state during the stop. Check the ticket and try again.`);
  if (r.outcome === 'live-process-unreachable') return warn(`${label}: the graph is not stopped because an agent process is not attached to this window. Stop it from the window that launched it, or reload this window.`);
  if (r.drained || r.terminated > 0) return { level: 'info', text: `${label}: the graph is stopped. ${plural(r.terminated, 'session', 'sessions')} ended${r.refused > 0 ? ` and ${r.refused} did not end` : ''}.` };
  return { level: 'info', text: `${label}: no graph session was stopped.` };
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // UAT probe (KARST_UAT_PROBE=1 only): must patch vscode.window before anything is created.
  const probeRecorder = installProbeRecorder();
  let doctorWiring: ReturnType<typeof registerDoctorCommand>; const restoreGate = new RestoreGate((m) => logger.debug(m), (m, e) => logger.warn(`${m}: ${String(e)}`), 120_000); const restoreHosts = hostTracker<vscode.WebviewPanel>(); context.subscriptions.push(...registerRestoreSerializers(vscode.window, restoreGate)); // register NOW (sync); restores wait for the managers
  // globalStorageUri's directory isn't created for us — SQLite won't make the
  // parent dir, so ensure it exists before opening the store (first activation).
  const storageDir = context.globalStorageUri.fsPath;
  mkdirSync(storageDir, { recursive: true });
  const dbPath = join(storageDir, 'karst.db');
  try {
    store = openStore(dbPath);
  } catch (err) {
    // An ABI-mismatched better-sqlite3 addon makes `openStore` throw on the
    // FIRST `new Database()`, killing activation with a raw dlopen error and a
    // dead extension. Name the fix instead of dying silently (the modal is the
    // only surface left — the output channel is created below the store open).
    const fault = describeStoreOpenFailure(err);
    console.error('karst: activation aborted — store open failed', err);
    void toast.error(
      fault.fixHint ? `${fault.message}\n\n${fault.fixHint}` : fault.message,
    );
    return restoreGate.fail();
  }
  const localStore = store;
  /** A ticket as a toast names it (@arch:NTF-00): T-id · key and a short title; the id alone when the row is gone. */
  const toastLabel: TicketLabeler = (id) => {
    try {
      const row = getTicket(localStore, id);
      return toastTicketLabel(id, row.key, row.title);
    } catch {
      return ticketRefOrUnknown(id);
    }
  };
  registerProbeCommand(context, probeRecorder, () => store!, { deactivate, activate: () => activate(context) });

  // One "Karst" output channel is the sink for every caught error.
  // Managers/endpoint get `logError`; the extension itself uses `logger`.
  const channel = vscode.window.createOutputChannel('Karst');
  context.subscriptions.push(channel);
  const diagnosticLogBuffer = makeBoundedLogBuffer();
  const logger = makeLogger(channel, undefined, diagnosticLogBuffer);
  // Each host gives its sessions a CLI copy of its own build (an in-place install must not swap the CLI under a live host). Failure falls back to the install path. Async, so the event loop stays free; awaited, so no session starts before the copy exists.
  await activateCliCopy({ installDistDir: join(context.extensionUri.fsPath, 'dist'), installEntry: cliEntryAndManifest(context).cliEntry, storageDir, version: String(context.extension.packageJSON.version), debug: (m) => logger.debug(m), warn: (m) => logger.warn(m), onDispose: (d) => context.subscriptions.push({ dispose: d }) });
  setShipCiDebug((m) => logger.debug(m));
  // @arch:AC-55: publish the machine-local agent accounts to every spawn path.
  // T1076: the accounts config changed (a switch here or in another window); QuotaOps exists later, so a holder.
  let onAccountsChanged: () => void = () => {};
  let accountsProjectSlug: () => string | undefined = () => undefined; // T1244: set once `currentProject` exists
  const accountsWiring = await wireAccounts({ globalStorageRoot: storageDir, secrets: context.secrets, revokeSbxKeys: async (account) => { await sbxOauth?.grants.revokeAccount(account); }, store: localStore, debug: (m) => logger.debug(m), onChange: () => onAccountsChanged(), projectSlug: () => accountsProjectSlug() }).catch((e) => logger.warn(`karst: accounts.json not loaded: ${String(e)}`));
  if (accountsWiring) context.subscriptions.push({ dispose: () => accountsWiring.dispose() });
  const sbxOauth = accountsWiring ? registerSbxOauth({ vscode, secrets: context.secrets, accounts: accountsWiring.ops, notify: vscodeNotify, globalStorageRoot: storageDir, extensionPath: context.extensionPath, subscriptions: context.subscriptions, debug: (m) => logger.debug(m) }) : undefined; // AC-51: the proxy, the token commands and the per-sandbox grants
  const logError: LogError = (m, e) => logger.error(m, e);
  // T1012: reap the headless child of a run a new open supersedes (dead owner only).
  context.subscriptions.push({ dispose: bindOrphanReap(localStore, { debug: (m) => logger.debug(m), logError }) });
  const notify = vscodeNotify;
  // T1326: awaken-time windows. Started ONCE here; without it every reader sees plain wall time.
  context.subscriptions.push(startSleepLedger(notify));
  // Hook-channel observation for the issue report. A failed agent-side hook says
  // only "exited with code 1"; these counters are the host's half of that.
  const hookChannelRecorder = createHookChannelRecorder();
  const activatedAt = Date.now();
  logger.info('Karst activated');
  // Which build this window is running — every installer stamps dist/build-info.json
  // so a stale install is identifiable from the log alone.
  logger.info(describeBuildInfo(readBuildInfo()));

  // The karst mark every panel tab wears. Materialized once per window and
  // handed to each panel host — a tab that carries no ticket has no glyph to
  // derive an icon from, and would otherwise be indistinguishable from a file.
  const brandIcon = brandTabIcon(context);

  const warnBaseNotPulled = (repoPath: string, baseRef: string, reason: string): void =>
    warnBaseNotPulledOp(repoPath, baseRef, reason, { warn: logger.warn, notify });
  let modelCatalog = bundledModelCatalog();
  const modelCatalogCache = makeMementoCatalogCache(context.globalState);

  // Which ticket's view (dashboard/edit/diffs) is the window's ACTIVE view —
  // the sidebar highlights that ticket's row. The three per-ticket panel
  // managers report raw activation into it (each reports LOSING it too); the
  // sidebar re-pushes on change and reads the current answer at push time.
  const activeTicket = new ActiveTicketTracker();
  activeTicket.onDidChange(() => provider.refresh());

  // Sidebar ticket list — an HTML webview view (replaces the native tree). The
  // manager holds facet/filter + re-pushes state; its action factory maps webview
  // messages to the existing karst.* commands (executeCommand passthrough) so the
  // command handlers stay the single source of behavior.
  // Planning sessions (read-only, stack-aware agent terminals). Bindings only;
  // the logic is ops/planningOps.ts. The terminal host is resolved per launch
  // (a click), long after `terminalIdentity` below is initialized.
  // A planning session has its own core/model (Settings → Agents, "Planner",
  // and the Presets `planning` row). Resolution: the active preset's
  // `planning` slot → `processes.planning` → the implementation resolution, so
  // an existing project keeps launching exactly what it launched before. The
  // setup session shares it.
  const planningAgent = (): { provider: AgentProvider; model: string | null } => {
    const d = resolvePlanningDefaults(currentManifest() ?? emptyManifest());
    return { provider: d.provider, model: d.model ?? null };
  };
  const planning = createPlanningOps({
    store: localStore,
    projectId: () => currentProject()?.id,
    manifest: () => currentManifest(),
    // A tree apart from karst.db, so codex's only writable root never covers it.
    scratchDir: (id) => join(storageDir, 'planning-scratch', String(id)),
    openPath: (dir) => vscode.env.openExternal(vscode.Uri.file(dir)),
    defaultAgent: planningAgent,
    host: { createTerminal: (opts) => makeTerminalHost(terminalIdentity).createTerminal(opts) },
    cliEntry: () => cliSessionInput(cliLiteral(context, dbPath)).cliEntry, dbPath,
    notify,
    confirmUnsafeCore: async () => (await ask.warn(
      'agy cannot block edits; approve each action.', { modal: true }, 'Start')) === 'Start',
    debug: (m) => logger.debug(m), planningHistory: (m) => gatherPlanningHistory(m, { runGit: execGit, debug: (msg) => logger.debug(msg) }),
    onChange: () => provider.refresh(), offerRestart: offerPlannerRestart,
  });
  // The outbox is created later in activate; until then no async check runs.
  let planningCheckingIds: () => ReadonlySet<number> = () => new Set();
  const refreshPlanningIndex = (sessionId: number): void =>
    refreshProposalIndex(localStore, sessionId, join(storageDir, 'planning-scratch', String(sessionId)), { checkingIds: planningCheckingIds() });
  const proposalOps = createPlanningProposalOps({ store: localStore, projectId: () => currentProject()?.id,
    choose: async (text) => ({ Review: 'review', Discard: 'discard' } as Record<string, ProposalChoice>)[
      (await ask.info(text, 'Review', 'Discard')) ?? ''],
    archDocs: (repos, constraints) => archDocFiles(constraints, repoPathsOf(currentManifest(), repos)),
    openForm: (prefill) => void openTicketFormCreate(prefill).catch((e) => logError('planning: review failed', e)),
    refreshIndex: refreshPlanningIndex,
    notify, onChange: () => provider.refresh(), debug: (m) => logger.debug(m), storageDir,
    isChecking: (id) => planningCheckingIds().has(id) });
  // Onboarding setup sessions (§ ONBOARDING-SETUP-AGENT): a read-only agent
  // terminal that discovers the workspace and proposes a manifest + consented
  // repo changes. The binding lives in setupWiring.ts so this file stays thin.
  const setupFeature = activateSetupFeature(context, {
    storageDir,
    dbPath,
    currentManifest: () => currentManifest(),
    defaultAgent: planningAgent,
    terminalHost: () => makeTerminalHost(terminalIdentity),
    cliEntry: () => cliSessionInput(cliLiteral(context, dbPath)).cliEntry,
    notify,
    logError,
    debug: (m) => logger.debug(m),
  });
  const artifactCounts = makeSidebarArtifactCounts({
    registry: localStore, artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts'), onChange: () => provider.refresh(),
  });
  const provider = new SidebarViewManager(localStore, (mgr) => ({
    toggleFacet: (facet) => mgr.toggleFacet(facet),
    setFilter: (query) => mgr.setFilter(query),
    refresh: () => mgr.refresh(),
    requestState: () => mgr.refreshNow(),
    create: () => void vscode.commands.executeCommand('karst.openTicketForm'),
    openSettings: () => void vscode.commands.executeCommand('karst.openSettings'),
    openResources: () => void vscode.commands.executeCommand('karst.openResources'),
    openTokenUsage: () => void vscode.commands.executeCommand('karst.openTokenUsage'),
    openTicket: (id) => openTicketFromList(localStore, id, {
      edit: (ticketId) => vscode.commands.executeCommand('karst.editTicket', ticketId),
      openDashboard: (ticketId) =>
        vscode.commands.executeCommand('karst.openDashboard', ticketId),
      onError: (error) => logError(`ticket-list navigation failed for ticket ${id}`, error),
    }),
    openDashboard: (id) => void vscode.commands.executeCommand('karst.openDashboard', id),
    ...makeActivityActions({ store: localStore, projectId: () => currentProject()?.id, openDashboard: async (id) => { await vscode.commands.executeCommand('karst.openDashboard', id); }, refresh: () => mgr.refresh(), showMore: (beforeId) => mgr.showMoreActivity(beforeId) }),
    spin: (id) => void vscode.commands.executeCommand('karst.spinTicket', id),
    // The peek action strip: the dashboard rail's own actions (same capability guard and merge confirm).
    shipTicket: (id) => dashboard.actionsForTicket(id).shipTicket(),
    retryShip: (id) => dashboard.actionsForTicket(id).retryShip(),
    mergePr: (id, repo) => dashboard.actionsForTicket(id).mergePr(repo),
    openSession: (id) => void vscode.commands.executeCommand('karst.openSession', id),
    edit: (id) => void vscode.commands.executeCommand('karst.editTicket', id),
    archive: (id) => void vscode.commands.executeCommand('karst.archiveTicket', id),
    unarchive: (id) => void vscode.commands.executeCommand('karst.unarchiveTicket', id),
    delete: (id) => void vscode.commands.executeCommand('karst.deleteTicket', id),
    // The expanded mini-dashboard's primary next action on a Done ticket (§
    // 869ehda7y): the command copies repos/approach/agent/model from the parent
    // and opens the ticket form so the user can type the follow-up ask.
    createFollowUp: (id) => void vscode.commands.executeCommand('karst.createFollowUpTicket', id),
    pauseTicket: (id) => void vscode.commands.executeCommand('karst.pauseTicket', id), unpauseTicket: (id) => void vscode.commands.executeCommand('karst.unpauseTicket', id),
    closeTicket: (id) => void vscode.commands.executeCommand('karst.closeTicket', id), reopenTicket: (id) => void vscode.commands.executeCommand('karst.reopenTicket', id),
    detachSubtask: (id) => void vscode.commands.executeCommand('karst.detachSubtask', id),
    // The expanded mini-dashboard's "Resolve conflicts" CTA. The store decides
    // whether the conflict still exists — `repo` arrived in a webview message
    // and a stale row can name one that has since gone. Same handoff as the
    // dashboard's resolveConflicts: nudge a live session, else launch one
    // seeded with the brief (never drop the brief on an open terminal).
    resolveConflicts: async (id, repo) => {
      if (!(await guardCapability('sessions', id))) return;
      void resolveConflictClick({
        repo, label: formatId('ticket', id),
        probeSandbox: () => sandboxB?.probeSandbox(id) ?? Promise.resolve({ state: 'absent' as const }),
        briefFor: (sandboxed) => buildConflictBrief(localStore, id, repo, sandboxed),
        arm: (r) => armConflictRound(localStore, conflictRounds, id, r),
        prepareSandbox: () => sandboxLife.ensureInSync(id),
        notify: (message) => void toast.info(message),
        deliver: (brief, hit) => conflictDelivery(id, brief, hit),
      });
    },
    // Peek CTA "Send CI failure to agent": the dashboard's own action (availability and confirm re-derived from the store), bound per ticket.
    sendCiFailure: (id) => void sendCiFailureAction({ ...ciHost(id), manualSend: true, store: localStore, ticketId: id, logError, debug: (m) => logger.debug(m), drive: () => maybeDrive(id, 'stage-resume'), afterServerChange: () => { provider.refresh(); dashboard.pushState(id); showStatusFor(id); } }),
    // Acks at once (UI-R13/R14): the input box is not the action — the new
    // Planning row arriving is the result, and a cancelled box adds none.
    planCreate: () => void vscode.window.showInputBox({ prompt: 'What do you want to plan?', ignoreFocusOut: true })
      .then((title) => (title?.trim() ? planning.create(title.trim()) : undefined))
      .then(undefined, (e) => logError('planning: create failed', e)),
    planOpen: (id) => void planning.open(id).catch((e) => logError('planning: open failed', e)),
    planArchive: (id) => planning.archive(id),
    planArtifacts: (id) => planning.openArtifacts(id),
    planUnarchive: (id) => planning.unarchive(id),
    planProposalReview: (id) => proposalOps.review(id),
    planProposalDiscard: (id) => proposalOps.discard(id),
    planProposalPriority: (id, level) => proposalOps.setPriority(id, level),
    setPriority: (id, level) => setTicketPriorityOp({ store: localStore, projectId: () => currentProject()?.id, notify, onChange: () => mgr.refresh(), refreshIndex: refreshPlanningIndex }, id, level),
    ...makeCloudSidebarActions({ store: localStore, projectId: () => currentProject()?.id, notify, openExternal: (u) => vscode.env.openExternal(vscode.Uri.parse(u)), promptUrl: () => vscode.window.showInputBox({ prompt: 'Cloud session URL', placeHolder: 'https://claude.ai/code/session_…', ignoreFocusOut: true }), refresh: () => mgr.refresh() }),
  }), () => worktreePathContext(currentManifest(), logger.warn, logger.info), () => currentManifest()?.ticketLabelTemplate, logError,
    () => currentProject()?.id,
    () => currentManifest()?.agentProvider,
    () => activeTicket.get(),
    () => currentManifest(),
    (id) => planning.isLive(id),
    (id) => artifactCounts.get(id),
    { debug: (m) => logger.debug(m), planningArtifactCount: (id) => planning.artifactCount(id) });
  context.subscriptions.push({ dispose: () => provider.dispose() });
  const { host: sidebarHost, provider: sidebarProvider, badge: sidebarBadge } =
    makeSidebarViewHost(context);
  provider.bind(sidebarHost);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(SIDEBAR_VIEW_ID, sidebarProvider),
  );
  // The sidebar's super-thin edge line (SIDEBAR-SUPER-THIN-EDGE-LINE-SO): a
  // webview can't see whether it is in the primary or secondary sidebar, so the
  // user setting `karst.sidebar.edge` drives it, defaulting to the edge opposite
  // `workbench.sideBar.location`. Send the resolved side on load and whenever
  // either setting changes.
  const resolveEdgeSide = () => resolveSidebarEdge(
    vscode.workspace.getConfiguration('karst').get('sidebar.edge'),
    vscode.workspace.getConfiguration('workbench').get('sideBar.location'),
  );
  provider.setEdge(resolveEdgeSide());
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('karst.sidebar.edge') || e.affectsConfiguration('workbench.sideBar.location')) {
        provider.setEdge(resolveEdgeSide());
      }
    }),
  );

  const settingsDir = context.globalStorageUri.fsPath;
  // opencode2 (v2) is the one core whose binary is a required SETTING, never a
  // PATH lookup (v2 ships a launcher also named `opencode`). Configure the
  // resolver before anything resolves a dependency or launches a session.
  const applyOpencode2 = (): void =>
    applyOpencode2Config({
      binaryPathSetting:
        vscode.workspace.getConfiguration('karst').get<string>('opencode2.binaryPath') ?? '',
      globalStoragePath: settingsDir,
    });
  applyOpencode2();
  const checkOpencode2 = (): Promise<void> =>
    checkOpencode2Binary({ readVersion: commandOutputAsync, info: logger.info, warn: logger.warn });
  // Not awaited: a hung launcher must not hold up activation.
  void checkOpencode2().catch((e) => logError('karst: opencode2 binary check failed', e));
  const { strandedFixResumes } = await runBootSweeps({
    store: localStore,
    globalStorageRoot: settingsDir,
    info: (message) => logger.info(message),
    debug: (message) => logger.debug(message),
    logError,
  });
  // One adapter instance, shared by the session manager and the openSession
  // handler's approach materialization (the seam that turns a neutral package
  // into agent-specific launch args).
  // No manifest is resolved yet at this point in activation; only 'claude' is
  // functional today (see agent/registry.ts) so the fallback is always correct.
  const recoveryLifecycle = new SessionRecoveryLifecycle();
  const windowId = stableWindowId(context.workspaceState, randomUUID), syncSessionOwner = makeSessionOwnerSync(localStore, windowId, logError);
  const ownedSessionTickets = new Set(
    context.workspaceState.get<number[]>(OWNED_SESSION_TICKETS_KEY) ?? [],
  );
  // Per-ticket memory of the agy conversation watch (see the sweep below):
  // which conversation DB the ticket's session is writing and whether its last
  // read showed a pending permission ask. Ephemeral — rebuilt from the CLI's
  // own state on every sweep, cleared when the terminal closes.
  const agyWatchStates = new Map<number, AgyWatchState>();
  // Per-ticket memory of the agy usage watch: the last conversation step idx
  // already emitted as a UsageUpdate. Ephemeral — rebuilt from the DB on every
  // sweep, cleared when the terminal closes (the store dedupes on event id).
  const agyUsageStates = new Map<number, AgyUsageState>();
  // Per-ticket memory of the claude transcript usage watch: the last transcript
  // path, message uuid, and file fingerprint. Ephemeral — rebuilt from the file
  // on every sweep, cleared when the terminal closes.
  const claudeTranscriptStates = new Map<number, ClaudeWatchState>();
  // Live token reading of running headless Claude calls (@arch:AC-14); read on the watch tick.
  const liveHeadless = createLiveHeadlessBinding({
    debug: (m) => logger.debug(m),
    onChanged: (ticketId) => { provider.refresh(); dashboard.pushState(ticketId); },
  });
  const ownershipWriter = new SerializedStateWriter<number[]>(
    (snapshot) =>
      context.workspaceState.update(OWNED_SESSION_TICKETS_KEY, snapshot),
    (error) => {
      logError('session ownership persistence failed', error);
    },
  );
  const terminalRecordWriter = new SerializedStateWriter<SessionTerminalRecord[]>(
    (snapshot) => context.workspaceState.update(SESSION_TERMINALS_KEY, snapshot),
    (error) => {
      logError('session terminal identity persistence failed', error);
    },
  );
  // Declared before the terminal registry because the registry's session-pid
  // hook reads it (a closure running at remember/forget time, long after the
  // monitor is constructed below); assigned where the monitor is built.
  let resourceMonitor: ResourceMonitor | undefined;
  const gateRuns = bindGateRuns({ debug: (m) => logger.debug(m), info: (m) => logger.info(m), error: logError });
  gateRunsBinding = gateRuns;
  const terminalIdentity = makeTerminalIdentityRegistry(
    parseSessionTerminalRecords(context.workspaceState.get(SESSION_TERMINALS_KEY)),
    (records) => void terminalRecordWriter.enqueue(records),
    (launchId) => {
      const intent = getSessionLaunchIntent(localStore, launchId);
      return intent === undefined
        ? undefined
        : {
            ticketId: intent.ticketId,
            provider: intent.provider,
            model: intent.model,
            agentName: intent.agentName,
          };
    },
    (pid, ticketId) =>
      resourceMonitor?.registerPid({ pid, kind: 'session', ticketId, label: 'Session' }),
  );
  // `closeDoneTerminalsWithTicket`: archive closes EXITED terminals; mode
  // 'ticket-completed' (merge) also closes the live session (`ui/doneTerminals.ts`).
  const closeTicketTerminals = (ticketId: number, mode?: 'ticket-completed'): number => {
    const probes: DoneTerminalProbe[] = [];
    for (const terminal of vscode.window.terminals) {
      const named = terminalIdentity.identify(terminal);
      if (!named || named.ticketId !== ticketId) continue;
      probes.push({
        ticketId,
        exited: terminal.exitStatus !== undefined,
        graph: named.graph === true,
        dispose: () => terminal.dispose(),
      });
    }
    return closeDoneTerminalsOf(probes, ticketId, mode);
  };
  flushSessionOwnership = async () => {
    await ownershipWriter.flush();
    await terminalRecordWriter.flush();
  };
  shutdownSessionRecovery = () => recoveryLifecycle.shutdown();
  pendingSessionRecoveryTasks.clear();
  const persistOwnedSessionTickets = (): Promise<void> => {
    const snapshot = [...ownedSessionTickets].sort((a, b) => a - b);
    syncSessionOwner(snapshot);
    return ownershipWriter.enqueue(snapshot);
  };
  // A ticket's declared phases — package names/order joined with manifest evidence (@arch:RESULTS).
  // The manifest is read lazily: `currentManifest` is defined below, and every caller runs later.
  const phasesOf = makePhasesOf({ store: localStore, manifest: () => currentManifest(), packageOf: (id) => readApproachPackage(approachesDirOrThrow(), id), debug: (m) => logger.debug(m) });
  const sessions = new SessionManager(
    makeTerminalHost(terminalIdentity),
    (ticketId) => {
      if (!endpoint) {
        throw new Error('karst: hook endpoint is not bound');
      }
      const launchId = recoveryLifecycle.startLaunch(ticketId);
      const hookEndpoint = new URL(endpoint.url);
      hookEndpoint.searchParams.set('karstLaunch', launchId);
      return {
        endpointUrl: hookEndpoint.toString(),
        configDir: settingsDir,
        launchId, projectKey: projectEndpointKey(currentProject()?.slug),
      };
    },
    // Session-close sweep: when the agent's terminal ends, drive the ticket if it
    // is parked at a gate — no dependence on a SessionEnd hook reaching the endpoint.
    (ticketId) => {
      void sandboxLife.onSessionClosed(ticketId).catch((e: unknown) => logError('karst: bridge session-close check failed', e)); // a live sandbox keeps its poller (T801)
      // The agy watch's per-ticket memory dies with the terminal: a closed
      // session must not keep a stale conversation/awaiting state behind.
      agyWatchStates.delete(ticketId);
      agyUsageStates.delete(ticketId);
      claudeTranscriptStates.delete(ticketId);
      ownedSessionTickets.delete(ticketId);
      void persistOwnedSessionTickets();
      setAgentState(localStore, ticketId, 'idle');
      // A FIX session that ends without the marker is an interrupted recovery,
      // exactly as the SessionEnd hook reads it — and this sweep exists because
      // that hook cannot be relied on to arrive (an agent core with no hook
      // channel, a killed terminal, a reload). Without it the round stays
      // `fixing` forever, the driver reads "a fix execution is already in
      // flight" on every trigger, and the ticket sits at fix indefinitely — the
      // ten-hour fix this closes. A round that is not fixing (pending, or
      // already completed by the marker) is left strictly alone.
      let interrupted = false;
      try {
        if (interruptActiveFixExecution(localStore, ticketId, new Date().toISOString())) {
          interrupted = true;
          logger.info(
            `stage driver: ticket ${ticketId} fix session closed without the marker — ` +
              `recovery round interrupted; the ticket rests at fix for a human`,
          );
        }
      } catch (err) {
        logError(`karst: interrupting the fix execution for ticket ${ticketId} failed`, err);
      }
      // A fix that NEVER had an execution (a launch that died before its
      // SessionStart, or a resume that never launched) is parked the moment its
      // session closes — the same crash the interrupt above covers for a round
      // already `fixing`, decided from the same terminal-close signal so it
      // works for every agent core (a closed terminal needs no hook channel).
      // The park is guarded, so the interrupt's own re-stamp (or a live fixing
      // round) makes it a no-op.
      try {
        const at = new Date().toISOString();
        if (
          !hasFixingRound(localStore, ticketId) &&
          parkFixStage(localStore, ticketId, FIX_PARKED_NO_EXECUTION, at)
        ) {
          logger.info(
            `stage driver: ticket ${ticketId} fix parked — its session closed with no fix ` +
              `execution in flight; the ticket rests at fix for a human`,
          );
        }
      } catch (err) {
        logError(`karst: parking the fix stage for ticket ${ticketId} failed`, err);
      }
      provider.refresh();
      dashboard.pushState(ticketId);
      // A fix round this sweep JUST interrupted (a crash, not a wait) is driven
      // straight through the driver, which reopens the round within budget and
      // resumes the fix — `maybeDrive` would not, because `shouldStartDriver`
      // never auto-drives a fix ticket, and `interrupted` is only ever true for
      // a round the interrupt above actually settled. Anything else takes the
      // normal gate-trigger path.
      if (interrupted && !refuseForeignProjectTicket(localStore, ticketId, currentProject()?.id, 'session-closed', (m) => logger.info(m))) {
        logger.info(`stage driver: ticket ${ticketId} fix round interrupted — driving to reopen within budget`);
        void driveTicket(ticketId);
      } else {
        maybeDrive(ticketId, 'session-closed');
      }
    },
    undefined,
    (ticketId, launchId) =>
      recoveryLifecycle.sessionClosed(ticketId, launchId),
    (ticketId, launchId) =>
      recoveryLifecycle.adoptLaunch(ticketId, launchId),
    // The captured session id no longer resolves (agent CLI rejected `--resume`
    // and exited before starting) — clear it and immediately re-run the normal
    // open path. That path rebuilds the full live seed, rather than reusing the
    // terse resume prompt, so one click still produces a usable session.
    (ticketId, options) => {
      setSessionId(localStore, ticketId, null, null);
      provider.refresh();
      dashboard.pushState(ticketId);
      const t = getTicket(localStore, ticketId);
      void toast.warn(
        `${toastLabel(ticketId)}: Karst could not resume the previous session. ` +
          `The session may have expired, so Karst starts a fresh session.`,
      );
      // A background `recoverSession` observes the same close and may dispose
      // the failed generation. Defer to the next event-loop turn so its awaited
      // cleanup chain cannot mistake the fresh replacement for that terminal.
      deferSessionRetry(() => {
        void vscode.commands.executeCommand('karst.openSession', ticketId, options).then(
          undefined,
          (error) => logError(`fresh session retry failed for ticket ${ticketId}`, error),
        );
      });
    },
    // A launch is PREPARED: record the pending session launch intent so the
    // eventual SessionStart can be confirmed against the exact prepared launch
    // (durable across reloads — never recovered from in-memory callback state).
    // The provider/model/purpose/reason are re-resolved from the ticket at this
    // moment, which is what makes a switch's intent carry the NEW core: the
    // switch flow persists the selection BEFORE its launch, and this callback
    // fires synchronously inside that launch. Best-effort: a bookkeeping
    // failure must never fail the terminal launch itself.
    ({ ticketId, launchId, resume, account, switchLaunch, assignment, seedTelemetry }) => {
      try {
        const ticket = getTicket(localStore, ticketId);
        const purpose =
          ticket.stageCurrent === 'impl'
            ? 'implementation'
            : ticket.stageCurrent === 'fix'
              ? 'fix'
              : null;
        if (purpose === null) return;
        // Task 3: a launch prepared under a host-only configured assignment
        // (the Fix path) records THAT snapshot — provider/model/agent name as
        // resolved once at resume time, never re-derived from live config.
        const identity = resolveLaunchIdentity(
          currentManifest() ?? emptyManifest(),
          ticket,
          assignment,
          modelCatalog,
        );
        const provider = identity.provider;
        const model = identity.model ?? null;
        if (purpose === 'fix') {
          // v30: a fix launch belongs to the ticket's committed recovery round
          // (the gate that failed opened it atomically). Without one — a
          // pre-v30 ticket, or a round already consumed — no fix intent is
          // recorded and the session runs untracked.
          const gate = lastFailedGate(ticket.stages);
          const round = gate === null ? null : recoveryDecision(localStore, ticketId, gate);
          if (round === null || round.status !== 'pending') {
            // The seed carries the newer brief: an older unread row must not be re-armed into this session.
            fixDelivery.supersedeUnread(ticketId);
            return;
          }
          // One transaction: the intent and its brief snapshot commit together (@arch:V77).
          localStore.db.transaction(() => {
            recordFixLaunchIntent(localStore, {
              ticketId,
              launchId,
              provider,
              model: model ?? null,
              effort: identity.effort ?? null,
              account: account ?? null,
              agentName: assignment?.agentName ?? null,
              reason: switchLaunch ? 'switch' : resume ? 'resume' : 'initial',
              sessionOrigin: resume ? 'resume' : 'new',
              recoveryRoundId: round.roundId,
              at: nowIso(),
            });
            fixDelivery.recordSeed(ticketId, round.roundId, launchId);
          })();
          return;
        }
        recordSessionLaunchIntent(localStore, {
          ticketId,
          launchId,
          purpose,
          provider,
          model: model ?? null,
          effort: identity.effort ?? null,
          account: account ?? null,
          reason: switchLaunch ? 'switch' : resume ? 'resume' : 'initial',
          sessionOrigin: resume ? 'resume' : 'new',
          at: new Date().toISOString(),
          // v57 prompt-metrics: fold the measured seed onto the launch's session
          // process run — the guide-pull denominator (guidePointer) and the seed
          // budget baseline (seedChars). Absent only when the seam did not measure
          // it (a legacy caller); never invented.
          promptTelemetry:
            seedTelemetry !== undefined
              ? { ...seedTelemetry, core: provider }
              : undefined,
          // Rule A (@arch:RESULTS): the run opening is the first declared phase.
          firstPhase: phasesOf(ticketId)[0]?.name ?? null,
        });
      } catch (error) {
        logError(`karst: could not record session launch intent for ticket ${ticketId}`, error);
      }
    },
    // Terminal creation failed synchronously: the prepared launch died before
    // any provider session could start. Mark the intent failed — no segment is
    // created, because the launch never started anything.
    (launchId) => {
      try {
        failSessionLaunchIntent(localStore, launchId, new Date().toISOString());
      } catch (error) {
        logError(`karst: could not record launch failure for ${launchId}`, error);
      }
    },
    // No default runner (every launch resolves one); the WARN sink is for a
    // close hook that throws (D830).
    undefined,
    (message) => logger.warn(message),
  );

  // The live manifest. Loaded on first read rather than assigned by whichever
  // command ran first: surfaces reachable without create/edit (the dashboard,
  // opened straight from the sidebar) used to see `undefined` here and silently
  // drop the board link, label template, and worktree paths.
  const manifests = makeManifestCache({
    pathOf: manifestPathOrThrow,
    exists: existsSync,
    load: loadManifest,
  });
  /**
   * Keep the logger's gated debug flag pointed at the live manifest's `debug`
   * field. `logger.debug()` reads this flag at call time, so a `debug: true`
   * edit to karst.yml takes effect on the next manifest (re)load — no window
   * reload, no rebuild. Idempotent and cheap (a boolean assignment), so it
   * rides every manifest read.
   */
  const applyManifestDebug = (manifest: Manifest | undefined): void => {
    logger.setDebugEnabled(manifest?.debug === true);
  };
  const currentManifest = (): Manifest | undefined => {
    const manifest = manifests.get();
    applyManifestDebug(manifest);
    return manifest;
  };
  // D826: the ssh runner of every host step. The install id is read once here (never created: a launch creates it).
  let sshInstallId: string | undefined;
  void readExistingInstallId(storageDir, (m) => logger.debug(m)).then((id) => { sshInstallId ??= id; }, (err: unknown) => logger.debug(`[ssh] install id: read failed (${err instanceof Error ? err.message : String(err)})`));
  // D823: `autopilot` is declared later in `activate`; until then only the owned sessions count (no TDZ read).
  let autopilotControls: (ticketId: number) => boolean = () => false;
  // The window tunnel registry (D823), seeded here so the launch resolve and every host step share it; its `ssh -N` children must not outlive a reload.
  const sshTunnels = windowTunnelRegistry(createTunnelDeps(NODE_SSH_PROCESS, { warn: (m) => logger.warn(m), debug: (m) => logger.debug(m) })); sshTunnelsBinding = sshTunnels; // D823: deactivate awaits its closeAll
  context.subscriptions.push({ dispose: () => { sshTunnels.closeAll().catch((e: unknown) => logger.debug(`[ssh] tunnel close on dispose failed: ${e instanceof Error ? e.message : String(e)}`)); } });
  const sshRunnerDeps: SshRunnerDeps = { remotes: () => currentManifest()?.remotes, installId: () => sshInstallId, globalStorageDir: storageDir, tunnels: sshTunnels, info: (m) => logger.info(m), warn: (m) => logger.warn(m), debug: (m) => logger.debug(m) };
  // D556: the ssh evidence bridge forwarder and the mirror seams (window-scoped; dispose aborts every stream).
  const { sshBridge, mirrorTicketFile, mirrorTicketDirs, dispose: disposeSshBridge } = wireSshBridge({ bridgeRoot: () => bridgeRoot, trustDir: storageDir, placementOf: (id) => getPlacement(localStore, id), remotes: () => currentManifest()?.remotes, debug: (m) => logger.debug(m), warn: (m) => logger.warn(m) });
  context.subscriptions.push({ dispose: disposeSshBridge });
  const graphDeps = createGraphDepsPreflight({ manifest: currentManifest, domainsOf: (id) => graphDomainsFor(id), gitCommonDirOf: gitCommonDirFromFs });
  sandboxB = createTicketSandboxBindings({ store: localStore, manifest: currentManifest, backends: () => currentManifest()?.agentBackends, projectIdOf: () => currentProject()?.id, projectRoot: (id) => cliEntryAndManifest(context).manifestPath ?? listWorktreesByTicket(localStore, id)[0]?.path ?? '', debug: (m) => logger.debug(m), onError: (e) => logError('karst: sandbox re-verify failed', e), coreOf: (id) => { try { return getTicket(localStore, id).sessionProvider ?? null; } catch { return null; } }, bridgeRoot: () => (bridges ? bridgeRoot : undefined), notify: vscodeNotify, redriveAfterSetup: (id) => { for (const k of ['uat', 'review'] as const) resumeBlockedStage(localStore, id, id, k); maybeDrive(id, 'sandbox-setup-rerun'); }, openFile: (path) => void vscode.workspace.openTextDocument(path).then((doc) => vscode.window.showTextDocument(doc)), ensureInSync: (id) => sandboxLife.ensureInSync(id), hostEnded: (id) => sandboxLife.sessionEnder.ended(id), sshRunner: sshRunnerDeps, startSshBridge: sshBridge.start, controls: (id) => autopilotControls(id) || sandboxLife.controls(id) }); // AC-32, D823: only the controlling window re-opens ssh tunnels (the session owner, or this project when no window runs the ticket: a kept stack)
  sessions.setAdoptedRemoteStop((id) => sandboxB?.remoteStopOf(id), (m) => logger.debug(m)); // D830: a revived ssh session keeps its intended-close stop
  // The host gate re-run (@arch:AC-45): one dependency set for its three call sites, run through `runGateList`.
  const gateRerunDeps = bindGateRerunDeps({
    liveSinkFor: (id, stage) => gateLive.sinkFor(id, stage, () => dashboard.pushState(id)),
    store: localStore, manifest: currentManifest, runProcess, gateProcessFor: (id) => sandboxB?.gateProcessFor(id), hostGateFor: (id) => sandboxB?.hostGateFor(id),
    onGateOutput: (id, stage, gateName, chunk) => { if (stage === 'uat' || stage === 'review' || stage === 'ship') gateConsole.append(id, stage, gateName, chunk); },
    onGateSpawned: (id, gateName, pid, cwd) => gateRuns.spawned({ ticketId: id, gateName, pid, cwd }, () => resourceMonitor?.registerPid({ pid, kind: 'gate', ticketId: id, label: gateName })),
    redrive: (id) => maybeDrive(id, 'host-rerun-passed'),
    onNextRound: (id) => maybeDrive(id, 'fix-continued'),
    debug: (m) => logger.debug(m),
  });
  let alignmentTrigger: ReturnType<typeof makeAlignmentTrigger> | undefined;
  const artifactCapture = wireArtifactCapture({
    store: localStore,
    globalStorageRoot: context.globalStorageUri.fsPath,
    projectId: () => currentProject()?.id,
    manifest: () => currentManifest(),
    git: defaultGitRunner,
    debug: (m) => logger.debug(m),
    onRevision: (e) => alignmentTrigger?.onRevision(e),
    phasesOf,
    fsWatch,
  });
  context.subscriptions.push({ dispose: artifactCapture.dispose });
  sandboxLife = makeSandboxWiring({ // arch:AC-32
    sbxOauth: () => sbxOauth, sbxMemory: () => hostSbxMemory(currentManifest()?.sandboxMemory?.sbxMemory), store: localStore, notify: vscodeNotify, owned: ownedSessionTickets, bridges: () => bridges, launchIdFor: (id) => recoveryLifecycle.currentLaunchId(id), gateRunning: (id) => driver.isRunning(id), driverRunning: (id) => driver.isRunning(id), sessionOpen: (id) => sessions.isOpen(id), info: (m) => logger.info(m), debug: (m) => logger.debug(m), logError,
    choose: (m, choices) => Promise.resolve(ask.warn(m, { modal: true }, ...choices.filter((c) => c !== 'Cancel'))),
    projectRoot: () => cliEntryAndManifest(context).manifestPath, backendOn: () => effectiveSelectedBackends(currentManifest(), localStore, currentProject()?.id).length > 0, sshRunner: sshRunnerDeps,
    projectBackendOf: (core) => (core === null ? undefined : backendForCore(currentManifest()?.agentBackends, core)),
    runsGraph: (approachId) => approachId !== null && Boolean(withBuiltInApproaches(currentManifest() ?? emptyManifest()).approaches?.find((a) => a.id === approachId)?.graph),
    projectId: () => currentProject()?.id, redrive: (id) => maybeDrive(id, 'sandbox-stash-update'),
    onShellChange: (id) => dashboard.pushState(id), openTerminal: (spec) => { const term = vscode.window.createTerminal({ name: spec.name, cwd: spec.cwd, shellPath: spec.cmd, shellArgs: [...spec.args] }); term.show(); }, bridgeDirOf: (id) => sandboxB?.deps.bridgeOf?.(id)?.dir, reopen: async (id) => { await vscode.commands.executeCommand('karst.openSession', id); },
    pickTicket: async (picks, placeHolder) => (await vscode.window.showQuickPick([...picks], { placeHolder }))?.ticketId,
    pickForeign: async (items, placeHolder) => (await vscode.window.showQuickPick(items.map((i) => ({ label: i.label, description: i.description, detail: i.detail, id: i.id })), { placeHolder, canPickMany: true }))?.map((p) => p.id),
    // After a reload the ticket→core cache is empty: refill it from the listing (AC-34).
    onInventory: (inv) => { for (const box of inv.sandboxes) if (box.invalidCore !== true) sandboxB?.remember(box.ticketId, box.core); }, openSyncDiff: (id) => sandboxLife.diff(id), showDiff: (title, text) => storedArtifacts.showReadOnly(title, text, 'diff') });
  const archiveDeps: ArchiveOpsDeps = {
    store: localStore, beforeArchive: sandboxLife.beforeArchive,
    git: defaultGitRunner,
    notify,
    log: { info: (m) => logger.info(m), error: logError },
    appendLine: (m) => channel.appendLine(m),
    closeDoneTerminals: closeTicketTerminals,
    manifest: currentManifest,
    beforeRemove: artifactCapture.beforeRemove, stopTicketServices: (s, id) => sandboxB?.stopTicket(s, id) ?? Promise.resolve(), // AC-32
    refresh: () => { provider.refresh(); void subtaskAutostart.sweep(); }, // an archived blocker unblocks children
  };
  /**
   * A model FALLBACK is user-visible (§ retry and model fallback): karst is
   * about to run a model the operator did not pick for this call, and a silent
   * swap would make the token-usage stats unexplainable. Same shape as
   * `warnBaseNotPulled`: the output channel keeps the record, the toast makes
   * sure it is seen. Same-model retries are NOT reported here — they change
   * nothing the user chose and appear only in the debug log.
   */
  const warnModelFallback = (event: ModelFallbackEvent): void => {
    const from = event.fromModel ?? 'the CLI default model';
    const to = event.toModel ?? 'the CLI default model';
    const why =
      event.failureClass === 'model-rejected'
        ? 'the provider rejected that model'
        : 'the provider kept failing';
    const where = aiCallSiteLabel(event.callSite);
    const ticket = event.ticketId === null ? '' : ` for ticket ${formatId('ticket', event.ticketId)}`;
    const message =
      `Karst: ${where}${ticket} could not run on ${from} — ${why}. ` +
      `Retrying with ${to}.`;
    logger.warn(message);
    void toast.warn(message);
  };

  /**
   * Every agent adapter this window hands out is INSTRUMENTED (§ token
   * consumption stats) and RESILIENT (§ retry and model fallback). Wrapping
   * happens here, at the two places an adapter is resolved, so a new AI
   * integration is measured and protected the moment it is written.
   *
   * Resilience wraps OUTSIDE instrumentation on purpose: each retried or
   * fallback attempt then passes through the meter on its own and lands its
   * own token_usage row. The reverse order would report one row for N
   * attempts and under-count a run that burned three of them.
   *
   * `projectId` is a getter: the DB is shared by every IDE window, so a spend
   * row that is not project-scoped shows up in another project's totals.
   */
  const headlessTicketKey = (ticketId: number | null | undefined): string | undefined => {
    if (ticketId == null) return undefined;
    try {
      const key = getTicket(localStore, ticketId).key;
      if (!key) logger.debug(`[agent] headless env: ticket ${ticketId} has no key — KARST_TICKET unset`);
      return key || undefined;
    } catch (err) {
      logger.debug(`[agent] headless env: ticket ${ticketId} unreadable — KARST_TICKET unset (${String(err)})`);
      return undefined;
    }
  };
  const instrument = (adapter: AgentAdapter, provider: AgentProvider): AgentAdapter => {
    const metered = instrumentAdapter(adapter, {
      sink: { record: (entry) => recordTokenUsage(localStore, entry) },
      provider,
      projectId: () => currentProject()?.id ?? null,
      logError,
      // Injected ONCE here, threaded into every headless call's opts — a new
      // adapter gets debug logging by construction (gated inside the logger).
      debug: (message) => logger.debug(message),
      // The karst CLI env (`"$KARST_CLI"`/`"$KARST_DB"`/...), injected at the
      // same seam: a headless prompt carrying a `buildCli*Prefix` command
      // (UAT tester context, review/fix markers) resolves by construction.
      guardResume: (opts) => sandboxB?.guardResume(opts), // a headless run is a host run: never resume a sandbox session id (AC-33)
      env: (tracking) =>
        sessionCliEnv(
          cliSessionInput(cliLiteral(context, dbPath, headlessTicketKey(tracking?.ticketId))),
          (message) => logger.debug(message),
        ),
      // Live-pid registry hook, injected at the same seam: every agent process
      // this window spawns is registered the moment it exists and unregistered
      // wherever the run settles, attributed to the call that spawned it.
      onLiveSession: liveHeadless.onLiveSession, // same seam; released after the call's ledger row
      onSpawned: (pid, tracking) => {
        recordSpawnedChild(localStore, tracking, pid, logError); // T1012: lets a later host reap it
        return resourceMonitor?.registerPid({
          pid,
          kind: 'agent',
          ticketId: tracking?.ticketId ?? null,
          label: tracking ? aiCallSiteLabel(tracking.callSite) : null,
        });
      },
    });
    const resilience = () => currentManifest()?.resilience ?? DEFAULT_RESILIENCE;
    return resilientAdapter(metered, {
      get retries() { return resilience().retries; },
      get backoffMs() { return resilience().backoffMs; },
      chain: (model) => resolveModelChain(provider, model, resilience().fallbackModels),
      notify: warnModelFallback,
      debug: (message) => logger.debug(message),
    });
  };

  const currentAgentAdapter = (ticketId?: number): AgentAdapter => {
    const ticket = ticketId !== undefined ? getTicket(localStore, ticketId) : undefined;
    const provider = resolveTicketProvider(currentManifest() ?? emptyManifest(), ticket ?? {});
    return instrument(resolveAdapter(provider), provider);
  };

  /**
   * Task 8: one inside AI process (uat-tester, review, uat-fix, review-fix,
   * pr-description), resolved as the identity SNAPSHOT its `process_runs` row
   * opens with (Task 7's `resolveProcessAssignment` — agent/provider/model,
   * immutable thereafter) plus the SAME instrumented per-ticket adapter every
   * other AI call goes through. The driver resolves each process exactly once
   * per run, so the adapter is instrumented exactly once — a second resolution
   * would wrap a second adapter around the same core.
   *
   * Finding 2: a role whose `processes.<key>.enabled` is `false` resolves to
   * NULL — configured absence. The short-circuit happens BEFORE
   * `currentAgentAdapter`, so a disabled role is never created or
   * instrumented and opens no process run. NULL is carried as NULL into the
   * drivers' nullable callbacks — never collapsed to `undefined` by an
   * assertion at this seam.
   */
  // The roles whose headless prompts consume `assignment.instructions` — the
  // vocabulary itself lives beside the role definitions
  // (`manifest/validate/processAssignments.ts`), because the Settings row
  // renders a different explanation per group and must not carry its own copy.
  const promptBearingRoles = new Set<ProcessRole>(PROMPT_BEARING_ROLES);
  // T1313 (@arch:AC-65); `quotaService` is declared later and read only at a carry step.
  const carriedPick = makeCarriedPickWiring({ store: localStore, fallbackProjectId: () => currentProject()?.id, quotaFor: (core) => quotaService.get(core),
    debug: (m) => logger.debug(m), manifest: () => currentManifest() ?? emptyManifest(), catalog: () => modelCatalog });
  const processFor = (
    // Undefined = no ticket yet (a create panel's pre-mint "is it enabled" probe):
    // resolves the role's configured assignment with no ticket picks.
    ticketId: number | undefined,
    role: ProcessRole,
    // D159: a one-shot provider/model override for a usage-limit op re-run.
    override?: { provider: AgentProvider; model: string | null },
  ): DriveProcessBundle | null => {
    const t = ticketId === undefined ? undefined : getTicket(localStore, ticketId);
    const assignment = resolveProcessAssignment(
      currentManifest() ?? emptyManifest(),
      role,
      {
        provider: override?.provider ?? t?.agentProvider ?? undefined,
        model: override ? (override.model ?? undefined) : t?.model || undefined,
        effort: t?.effort || undefined,
        preset: t?.agentPreset ?? undefined,
      },
      modelCatalog,
    );
    if (assignment === null) return null;
    // The process-assignment PROFILE (the Settings agent-pool pick) IS the
    // process's prompt: for the prompt-BEARING roles, resolve the assigned
    // profile's body and use it as the process's `instructions`, replacing the
    // built-in role block. It is the ONLY source — the manifest-declared
    // `processes.<key>.instructions` was retired precisely because a second
    // source could silently outrank the profile the user picked in Settings.
    // A missing / unreadable profile degrades to the built-in prompt, exactly
    // like the launch path's solo-agent fallback. The Fix roles are interactive
    // sessions and pr-description has a fixed prompt — their profile body is
    // deliberately NOT resolved (a debug line would overclaim, and the value
    // would ride the session assignment with no consumer).
    // `soloAgentBody` is only CALLED here (at execution time), long after the
    // helper is initialized, so the later `const` declaration is safe.
    const instructions =
      promptBearingRoles.has(role) && assignment.agent
        ? (soloAgentBody(assignment.agent) ?? undefined)
        : undefined;
    // `context: minimal` rides beside `instructions`, parsed from the same body.
    // An unknown value keeps full context and is reported as a warning.
    const profileContext = resolveProfileContext(assignment.agent, instructions, logger.warn);
    if (instructions !== undefined) {
      logger.debug(
        `[process] ${role} for ticket ${ticketId === undefined ? '(none yet)' : formatId('ticket', ticketId)} runs through Settings profile ` +
          `"${assignment.agent}" (profile body is the prompt)`,
      );
    }
    return {
      assignment:
        instructions === undefined
          ? assignment
          : {
              ...assignment,
              instructions,
              ...(profileContext ? { context: profileContext } : {}),
            },
      // The process assignment is the execution identity. In particular, a
      // configured UAT/Review/Fix role may deliberately differ from the
      // ticket's interactive provider, so resolving through the ticket here
      // would run and account the wrong core under a correct-looking snapshot.
      adapter: instrument(resolveAdapter(assignment.provider), assignment.provider),
    };
  };

  alignmentTrigger = makeAlignmentTrigger({
    registry: localStore,
    artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts'),
    manifest: currentManifest,
    fallbackProjectId: () => currentProject()?.id,
    reviewProcess: (id) => processFor(id, 'review'),
    debug: (m) => logger.debug(m),
  });
  context.subscriptions.push({ dispose: () => alignmentTrigger?.dispose() });

  /**
   * Task 3: the configured Fix process for the gate that failed — `uat` →
   * `uat-fix`, `review` → `review-fix`, resolved EXACTLY once per driver run
   * (each call takes one branch). NULL (enabled: false) logs the refusal here,
   * where the role is known, and rides the resume call so the host's session
   * seam performs no launch and no nudge: the pending recovery round stays for
   * a human.
   */
  const fixProcess = (ticketId: number, gate: GateStageKey): DriveProcessBundle | null => {
    const bundle =
      gate === 'uat' ? processFor(ticketId, 'uat-fix') : processFor(ticketId, 'review-fix');
    if (bundle === null) {
      logger.info(
        `configured Fix process disabled (${gate === 'uat' ? 'uat-fix' : 'review-fix'}) — leaving the pending recovery round for a human`,
      );
    }
    return bundle;
  };

  /** Task 3: the configured PR-description process for Ship (nullable). */
  const prDescriptionProcess = (ticketId: number): DriveProcessBundle | null =>
    processFor(ticketId, 'pr-description');

  /**
   * Task 3: the configured ticket-analysis process for the ticket form
   * (nullable). The two-pass Improve flow resolves the SETTINGS Ticket-analysis
   * assignment: `processFor` resolves the assigned profile's body as
   * `instructions`, which drives the description-improve sub-pass (the
   * profile body is the improve prompt, not the classify strategy). The
   * classify sub-pass is always the built-in analyzer. Changing the Settings
   * → Agents → Inside process assignments → Ticket analysis profile changes
   * what the form's Improve / auto-improve rewrites the description with.
   * The ticket's own `single-subagent` pick drives the SESSION, never this
   * headless analysis.
   */
  const analysisProcess = (ticketId: number | undefined, override?: { provider: AgentProvider; model: string | null }): DriveProcessBundle | null => processFor(ticketId, 'ticket-analysis', override);

  // Drop the cached copy so the next read re-reads from disk. Shared by
  // the ticket form (after a signal writeback) and settings (after a save) so both
  // surfaces observe the same reload behavior from one implementation. Reloads
  // eagerly (rather than waiting for the next lazy `get`) so the debug flag is
  // re-applied the moment the file changed — including the external watcher.
  const reloadManifest = (): void => {
    manifests.reload();
    applyManifestDebug(currentManifest()); quotaOps.syncClaudeGlobalStatusline();
  };

  // This window's project (§ projects / multi-window). Every window shares one
  // global DB, so without a project id each one would list — and act on — the
  // others' tickets. Resolved lazily and memoized: the workspace root is fixed
  // for the window's lifetime, and so is the slug derived from it.
  //
  // Identity comes from the manifest's `id:` when present, else a slug derived
  // from the workspace root. The fallback matters: it means a project binds even
  // with no manifest yet (the Getting Started/scaffold path), so tickets created
  // in the ticket form are never orphaned.
  let boundProject: Project | undefined;
  const currentProject = (): Project | undefined => {
    if (boundProject) return boundProject;
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) return undefined; // no folder → no project; commands already refuse

    const root = folder.uri.fsPath;
    const slug = resolveProjectSlug(currentManifest()?.id, root);
    try {
      const { project, adopted } = bindProject(
        localStore,
        { slug, name: folder.name, rootPath: root },
        {
          done: () => context.globalState.get<boolean>(PROJECT_ADOPTION_KEY, false),
          markDone: () => void context.globalState.update(PROJECT_ADOPTION_KEY, true),
        },
      );
      boundProject = project;
      if (adopted > 0) {
        logger.info(`karst: adopted ${adopted} pre-existing ticket(s) into project "${slug}"`);
      }
      return project;
    } catch (err) {
      // A window with no project shows an empty board rather than every other
      // project's tickets — failing closed is the safe direction here.
      logError('karst: could not bind project', err);
      return undefined;
    }
  };
  accountsProjectSlug = () => currentProject()?.slug;
  artifactCapture.start(); // after `currentProject` exists: wiring-time sync hit its TDZ
  const eventDeps = { store: localStore, projectId: () => currentProject()?.id, debug: (m: string) => logger.debug(m) };
  bindToastRecorder(makeToastRecorder(eventDeps)); // D641: every toast and every panel action result is one karst_events row
  bindActionRecorder(panelActionRecorder(makeToastRecorder(eventDeps, 'panel')));
  context.subscriptions.push({ dispose: onEventRecorded(localStore, () => provider.refresh()) }); // a row from this window is no external change

  // Backfill: spill any pre-existing oversized descriptions/briefs to the
  // attachment shelf.  Idempotent (a pointer is under threshold and won't
  // re-spill).  Runs once per activation after migration, and ONLY for this
  // window's project: the store is shared across IDE windows, so an unscoped
  // sweep would spill another project's tickets (P2-02). With no bound project
  // there is nothing this window owns, so it does not run.
  const backfillProjectId = currentProject()?.id;
  if (backfillProjectId !== undefined) {
    void backfillSpillOversized(localStore, storageDir, logger, { projectId: backfillProjectId }).catch(() => {
      // backfillSpillOversized logs per-ticket warnings internally.
    });
  }

  const diagnosticDocuments = new DiagnosticDocumentProvider();
  context.subscriptions.push(
    registerDiagnosticDocumentProvider(diagnosticDocuments),
    vscode.commands.registerCommand(
      'karst.reportIssue',
      createReportIssueHandler({
        context,
        store: localStore,
        logs: diagnosticLogBuffer,
        documents: diagnosticDocuments,
        currentProject,
        currentManifest,
        hookChannel: () => hookChannelRecorder.snapshot(),
        activatedAt,
      }),
    ),
  );

  // Live setup status for the Getting Started page. Reads disk/PATH fresh on every call
  // (no caching) so re-check and post-scaffold pushes reflect reality. Guarded:
  // no workspace folder → manifest counts as missing, provider defaults to claude.
  const loadGettingStartedState = async ({ recheck }: { recheck: boolean }) => {
    let manifestExists = false;
    try {
      manifestExists = existsSync(manifestPathOrThrow());
    } catch {
      manifestExists = false;
    }
    const provider = (currentManifest()?.agentProvider ?? 'claude');
    // The panel's re-check button routes here; repaint the bar from the same
    // moment's truth, or installing a tool clears the checklist and leaves the
    // status bar still claiming it's missing. One probe pass feeds both.
    // Re-check re-runs the 9-item agent list too. The run is a child process and is not awaited:
    // the panel shows 'Checking…' over the old rows and gets a push when the run ends.
    if (recheck) void setupFeature.agentChecklist.refresh();
    const faults = await refreshDepsStatus({ recheck });
    const projectId = currentProject()?.id;
    // The tutorial and the lede follow real progress: a workspace that already
    // holds a ticket (archived included) must not be told to create its first.
    const ticketCount = projectId === undefined ? 0 : listTickets(localStore, { projectId, includeArchived: true }).length;
    return buildGettingStartedState(
      buildSetupStatusFromFaults({ manifestExists, provider, faults }),
      { ticketCount },
      setupFeature.agentChecklist.view(),
    );
  };

  const gettingStarted = new GettingStartedManager(
    loadGettingStartedState,
    restoreHosts.track('gettingStartedHost', makeGettingStartedPanelHost(context, brandIcon)),
    buildGettingStartedActions({
      scaffoldManifest,
      setDismissed: () => void context.workspaceState.update(GETTING_STARTED_DISMISSED_KEY, true),
      notify: (message) => void toast.info(message),
      runCommand: (command) => void vscode.commands.executeCommand(command),
    }),
    logError,
    () => void setupFeature.agentChecklist.refresh(), // panel open
  );
  context.subscriptions.push({ dispose: setupFeature.agentChecklist.subscribe(() => gettingStarted.refresh()) });

  // The startup toast is dismissible and gone in seconds; a tool that is missing
  // (or signed out) stays that way until the user fixes it. The status bar is the
  // surface that outlives the toast — it clicks through to the checklist, and
  // clears itself on any recheck.
  const depsStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  depsStatus.command = 'karst.recheckDeps';
  context.subscriptions.push(depsStatus);

  const depProbes = createDependencyProbes();

  /**
   * Probe (async, bounded, cached ~60 s), repaint the status bar, and report what
   * is still unusable. `recheck` is a user re-check: it drops the cache first.
   */
  let depsPassSeq = 0;
  const refreshDepsStatus = async (options: { recheck?: boolean } = {}): Promise<DependencyFault[]> => {
    if (options.recheck) depProbes.clear();
    const provider = currentManifest()?.agentProvider ?? 'claude';
    const pass = ++depsPassSeq;
    const faults = await depProbes.faults(provider);
    // An older pass that settles after a newer one must not repaint the bar.
    if (pass !== depsPassSeq) return faults;
    const indicator = buildDepsIndicator(faults);
    if (!indicator) {
      depsStatus.hide();
      return faults;
    }
    depsStatus.text = indicator.text;
    depsStatus.tooltip = indicator.tooltip;
    depsStatus.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    depsStatus.show();
    return faults;
  };

  // Re-read the opencode2 binary setting and re-check it whenever it changes,
  // then repaint the dependency status (the core is unavailable while unset).
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('karst.opencode2.binaryPath')) return;
      applyOpencode2();
      void checkOpencode2().catch((e) => logError('karst: opencode2 binary check failed', e));
      void refreshDepsStatus({ recheck: true }).catch((e) => logError('karst: dependency re-check failed', e));
    }),
  );

  // The login command opens a terminal running `<binaryPath> auth login` under
  // the SAME isolated XDG env every spawn uses, so the credentials land in
  // karst's own store and never the user's real opencode dirs.
  context.subscriptions.push(
    vscode.commands.registerCommand('karst.opencode2.login', () => {
      applyOpencode2();
      const login = opencode2LoginCommand();
      if (!login) {
        void toast.warn(
          "OpenCode v2 cannot log in. Set 'karst.opencode2.binaryPath' to the OpenCode v2 launcher.",
        );
        return;
      }
      const terminal = vscode.window.createTerminal({ name: login.name, env: login.env });
      terminal.show();
      terminal.sendText(login.text);
    }),
  );

  /**
   * Refuse an action whose tools are missing, and say what to install.
   *
   * The startup preflight only warns, and it did so minutes ago; this is the
   * moment the user actually needs the tool. Returns true when the capability is
   * usable. The guard lives here, in the host layer, because the workflow modules
   * it protects are host-agnostic by invariant — a PATH probe wired inside them
   * would fail their own unit tests on a machine without gh.
   *
   * `ticketId` only changes the outcome for capabilities gated by
   * `AGENT_CLI_DEPENDENCIES` (currently only `'sessions'`) — pass it there;
   * omit it for `'worktrees'`/`'gates'`/`'ship'` since git/npm/gh availability
   * doesn't vary by agent provider, and passing it needlessly risks a
   * `getTicket` throw on a since-deleted ticket.
   */
  const guardDeps = {
    probes: depProbes,
    // The bar may predate a refusal: a tool can go missing (or be installed) after
    // activation, and a refusal is proof of what the probe says now.
    onBlocked: () => void refreshDepsStatus().catch((e) => logError('karst: dependency status refresh failed', e)),
    warn: (message: string) => logger.warn(message),
    showError: async (text: string) =>
      (await ask.error(text, 'Open setup checklist')) === 'Open setup checklist',
    openChecklist: () => gettingStarted.open(),
  };
  const guardProviderCapability = createProviderGuard(guardDeps);
  const ticketProvider = (ticketId?: number): AgentProvider => {
    const ticket = ticketId === undefined ? undefined : getTicket(localStore, ticketId);
    return resolveTicketProvider(currentManifest() ?? emptyManifest(), ticket ?? {});
  };
  const guardCapability = createCapabilityGuard({ ...guardDeps, providerFor: ticketProvider });

  /** Warn before an OpenCode v2 launch with no provider signed in (see opencode2AuthWarning.ts). False only when the user signs in first. */
  const opencode2AuthGate = (
    ticketId: number,
    assignedProvider?: AgentProvider,
  ): Promise<boolean> =>
    warnOpencode2AuthIfUnset({
      // The launch honours an explicit assignment over the ticket default.
      provider:
        assignedProvider ??
        resolveTicketProvider(
          currentManifest() ?? emptyManifest(),
          getTicket(localStore, ticketId) ?? {},
        ),
      probe: commandOutputAsync,
      choose: (message, ...buttons) =>
        Promise.resolve(ask.warn(message, ...buttons)),
      logIn: async () => {
        await vscode.commands.executeCommand('karst.opencode2.login');
      },
      debug: (message) => logger.debug(message),
    });

  const switchAgentSession = async (
    ticketId: number,
    targetProvider: AgentProvider,
    model: string | null,
    effort: string | null,
  ): Promise<AgentSwitchOutcome | undefined> => {
    try {
      const outcome = await applyAgentSwitchSelection({
        read: () => {
          const ticket = getTicket(localStore, ticketId);
          const manifest = currentManifest() ?? emptyManifest();
          const defaults = resolvePresetDefaults(manifest, 'implementation', {
            ticketPreset: ticket.agentPreset,
            explicitProvider: ticket.agentProvider ?? null,
          });
          return {
            stageCurrent: ticket.stageCurrent,
            provider: resolveTicketProvider(manifest, ticket),
            ticketModel: ticket.model,
            defaultModel: defaults.model ?? null,
            ticketEffort: ticket.effort,
            defaultEffort: defaults.effort ?? null,
            fixExecutionActive: listRecoveryRounds(localStore, ticketId)
              .some((round) => round.status === 'fixing'),
          };
        },
        isSessionOpen: () => sessions.isOpen(ticketId),
        isProviderReady: (provider) => guardProviderCapability('sessions', provider),
        confirm: async ({ from, to, willReplaceSession }) => {
          const choice = await ask.warn(
            `Switch from ${from.providerLabel} · ${from.modelLabel} to ${to.providerLabel} · ${to.modelLabel}?`,
            {
              modal: true,
              detail: willReplaceSession
                ? 'Karst will close the current terminal and start a fresh agent session. Worktree changes and ticket progress stay intact.'
                : 'Karst will start a fresh agent session with the new core. Worktree changes and ticket progress stay intact.',
            },
            'Switch and continue',
          );
          return choice === 'Switch and continue' && sandboxLife.onProviderSwitch(ticketId, targetProvider);
        },
        persist: ({ provider: p, model: m, effort: e }) => updateTicketFields(localStore, ticketId, {
          agentProvider: p,
          model: m ?? '',
          effort: e ?? '',
          // The switch sets an explicit identity, so a preset left on the
          // ticket would be inert (explicit fields win) and misleading.
          agentPreset: '',
        }),
        dispose: () => sessions.disposeSession(ticketId, { reason: 'replace' }),
        launch: async (options) => {
          await vscode.commands.executeCommand('karst.openSession', ticketId, options);
        },
      }, modelCatalog, { provider: targetProvider, model, effort });
      // Keep the same outcome toasts as before (stale / launch-failed).
      if (outcome.kind === 'stale') {
        void toast.info('The ticket changed before Karst could switch the agent. Try again.');
      } else if (outcome.kind === 'unavailable') {
        void toast.warn(`${AGENT_PROVIDER_LABELS[outcome.provider] || outcome.provider} is not available. Install the CLI and add it to PATH.`);
      } else if (outcome.kind === 'launch-failed') {
        void toast.error(
          `The agent selection is saved, but its session did not start (${reasonText(outcome.error)}).`,
        );
      }
      return outcome;
    } catch (error) {
      logError('agent session switch failed', error);
      void toast.error(
        `Karst could not switch the agent session (${reasonText(error)}). Try again.`,
      );
      return undefined;
    } finally {
      provider.refresh();
      dashboard.pushState(ticketId);
      showStatusFor(ticketId);
    }
  };

  // Load the manifest for the settings page. Unlike resolveManifest (which gates
  // on invalid), this ALWAYS returns something to edit: a valid parse, or a raw
  // best-effort manifest plus the error so the page opens on a broken file.
  const loadSettingsState = (): LoadedManifest => {
    const path = manifestPathOrThrow();
    try {
      const { manifest, warnings, notices } = loadAndPersistMigration(path, (m) => logger.warn(m));
      // Non-fatal: log to the Karst output channel rather than a toast — the
      // Settings page the user just opened is where they'd fix it, and the
      // migrate.ts warning tells them to Save here to write the new shape.
      for (const w of warnings) logger.warn(`karst.yml: ${w}`);
      for (const n of notices) logger.info(`karst.yml: ${n}`);
      // The manifest-load seam for Settings: the page renders the approaches
      // roster from this, so the packaged built-in must be present here — and
      // the settings actions resolve enable/disable through the same overlay.
      return { manifest: withBuiltInApproaches(manifest), error: null };
    } catch (e) {
      return {
        manifest: currentManifest() ?? emptyManifest(),
        error: e instanceof Error ? e.message : String(e),
      };
    }
  };

  // Bound installer for the approaches picker (Phase E). `approachesDirOrThrow`
  // is resolved at call time, not here, so it reflects the current
  // workspace/setting and doesn't throw at activation when there's no folder.
  const approvedNpmCommands = new Set<string>();
  const approvedNpmRunner = withCommandConsent(
    (command, cwd) => runNpmCommand(command, cwd),
    async (command) =>
      (await ask.warn(
        'Run this approach install command? It comes from the approach source and runs in a shell.',
        { modal: true, detail: command },
        'Run',
      )) === 'Run',
    approvedNpmCommands,
  );
  const installApproachHere = (def: ApproachDef): Promise<ApproachPackage> => {
    const baseDir = approachesDirOrThrow(), getSession = () => vscode.authentication.getSession('github', ['repo'], { silent: true });
    const install = resolveInstallToken(async () => (await getSession())?.accessToken).then((githubToken) =>
      installApproach(def, { fetchFn: fetch, baseDir, runCommand: approvedNpmRunner, githubToken }),
    );
    if (def.source?.type === 'npm') {
      pendingApproachInstalls.add(install);
      void install.then(
        () => pendingApproachInstalls.delete(install),
        () => pendingApproachInstalls.delete(install),
      );
    }
    return install;
  };
  // Ids of approach packages already installed on disk, for the ticket form
  // state (Task E1). `approachesDirOrThrow` throws with no workspace folder;
  // guarded to "nothing installed" so the ticket form still opens in that case.
  // Includes every ENABLED built-in id: the disk-install machinery treats a
  // built-in as installed (it ships in the VSIX), and this is what makes
  // `syncApproachEnabled` and Settings' installed-state rendering resolve it.
  const listInstalledApproachIds = (): string[] => {
    const ids: string[] = [];
    try {
      ids.push(...listInstalled(approachesDirOrThrow()).map((p) => p.id));
    } catch {
      // no workspace folder — built-ins below still resolve
    }
    const effective = withBuiltInApproaches(currentManifest() ?? emptyManifest());
    for (const a of effective.approaches ?? []) {
      if (isBuiltInApproachId(a.id) && a.enabled !== false && !ids.includes(a.id)) {
        ids.push(a.id);
      }
    }
    return ids;
  };

  // Selectable single-subagent pool for the ticket-form picker (§ single-
  // subagent selection): local agent files ∪ agent-kind artifacts of
  // installed+enabled approaches. Guarded the same way as
  // `listInstalledApproachIds` — no workspace folder yet at activation, or a
  // transient fs error, degrades to "no agents" rather than throwing.
  const listAgents = (): PoolAgent[] => {
    try {
      return buildAgentPool({
        agentsDir: agentsDirOrThrow(),
        approachesDir: approachesDirOrThrow(),
        approaches: currentManifest()?.approaches ?? [],
        agentsMeta: currentManifest()?.agents ?? {},
      });
    } catch {
      return [];
    }
  };

  // Resolve a profile's BODY (its instructions) by name: a local agent file OR
  // an approach artifact, matching the pool entry's `source`. The ONE
  // resolution the launch path (a ticket's single-subagent) and the inside
  // process assignments (`processFor` → a Settings profile) share, so a chosen
  // agent drives the ticket analysis / UAT / Review exactly as it drives the
  // session. A missing agent / unreadable body → null (the caller keeps its
  // built-in prompt).
  const soloAgentBody = (name: string): string | null => {
    try {
      const chosen = listAgents().find((a) => a.name === name);
      if (!chosen) return null;
      return chosen.source === 'file'
        ? (readAgentFile(agentsDirOrThrow(), chosen.name)?.body ?? null)
        : readArtifactBody(approachesDirOrThrow(), chosen.approachId!, chosen.relPath!);
    } catch {
      return null;
    }
  };

  // Ticket form: create + edit tickets on one persistent surface. The
  // manifest is read fresh per-open (getter) so a signal write is reflected
  // immediately. The ClickUp provider + agent adapter are wired with the secure
  // token seam; the manifest/path are read at call time (resolved on open).
  // One status-tinted logo per glyph, materialized on demand under global
  // storage. Every karst tab derives its icon from the SAME `ticketGlyph` the
  // sidebar rows use, so a ticket reads the same color on every surface. A
  // missing ticket / unreadable asset degrades to "no icon", never a throw.
  const tabIconFor = (ticketId: number): string | undefined => {
    try {
      const t = getTicket(localStore, ticketId);
      return glyphIconPath(ticketGlyph(t), {
        storageDir: context.globalStorageUri.fsPath,
        assetSvgPath: MARK_SVG,
      });
    } catch {
      return undefined;
    }
  };

  // Base-branch candidates already fetched (§ per-repo base branch), keyed by
  // `repoPath`. One cache for the whole window: `buildTicketFormActions`'s
  // `setRepos` warms an entry lazily the first time a row is selected in ANY
  // ticket-form panel, and `TicketFormManager`'s `branchCandidates` getter
  // reads the same object on every state push — so a branch listed once
  // never re-fetches for a different panel on the same repo.
  const baseBranchCandidates = new Map<string, string[]>();

  const startGuards = makeStartGuards({ log: (m) => logger.info(m), warn: (m) => logger.warn(m), logError, isOpen: (id) => sessions.isOpen(id), agentStateOf: (id) => getTicket(localStore, id).agentState, stageOf: (id) => getTicket(localStore, id).stageCurrent, setNotStarted: (id) => { setAgentState(localStore, id, 'not-started'); provider.refresh(); dashboard.pushState(id); } });
  // Finish handoff: scope the ticket's selected repos (worktrees, no
  // servers) and open the agent session seeded with its chosen approach. Servers stay deferred.
  const startTicket = async (
    ticketId: number,
    { pullBase, quiet }: StartTicketOptions,
  ): Promise<StartTicketResult> => {
    const t = getTicket(localStore, ticketId);
    const hot = t.selectedRepos;
    // Nothing to scope → the ticket stays pending. Report it so the ticket form
    // keeps the page open with the reason, instead of looking hung.
    if (hot.length === 0) {
      return { ok: false, message: NO_REPOS_MESSAGE };
    }
    const manifest = currentManifest() ?? emptyManifest();
    try {
      // `pullBase` is the page's switch, honored as given. A pull that could
      // not happen is REPORTED, never fatal — the worktree still exists, it
      // just starts from what this clone already had.
      await confirmScope(localStore, manifest, ticketId, hot, {
        pullBase,
        onPullFailed: warnBaseNotPulled,
        debug: (message) => logger.debug(message),
      });
      // Scope is complete the moment its worktrees exist (scope has only a
      // pass edge → impl; it is not a gate). Pass it so the ticket advances
      // to impl running — the agent session opens in the impl worktree.
      //
      // Submit doubles as the edit surface for an already-started ticket
      // (repos/approach changed after the fact), so `scope` may already
      // have passed by the time this runs — mirror settleShipGate's
      // idiom rather than let transition() throw its internal invariant
      // string onto the page: only advance the run that is genuinely
      // still at scope, a ticket already past it just needs its session
      // opened.
      if (getTicket(localStore, ticketId).stageCurrent === 'scope') {
        transition(localStore, ticketId, 'scope', { kind: 'passed' });
      }
      provider.refresh();
      // Await so a launch failure (missing worktree, terminal spawn throw)
      // surfaces as a failed start instead of a silent stall with the ticket
      // already advanced to impl.
      const settled = startGuards.settle(ticketId, await vscode.commands.executeCommand<SessionOutcome | undefined>('karst.openSession', ticketId));
      if (!settled.ok) { if (!quiet) void toast.error(settled.message); return settled; }
      // The session is open and the ticket has already advanced to impl —
      // the irreversible part succeeded, so a failed status push warns; it
      // never turns a started ticket into a failed start (mirrors
      // `advanceTicketOnShip`'s catch in `shipTicket` below).
      try {
        const res = await advanceTicketOnStart(
          localStore,
          ticketId,
          manifest.ticketing,
          makeTicketingProvider(manifest.ticketing, fetch, makeTokenProvider(context)),
          (message) => logger.debug(message),
        );
        const note = statusPushSkipNote('started', ticketId, res);
        if (note) logger.debug(note.message);
      } catch (e) {
        logError('ticket status update failed', e);
      }
      return { ok: true };
    } catch (err) {
      const message = `Could not start ticket: ${err instanceof Error ? err.message : String(err)}`; startGuards.afterThrow(ticketId, err);
      if (!quiet) void toast.error(message);
      return { ok: false, message };
    }
  };
  // Sub-task autostart (plan §A): only the window owning the parent's live
  // session starts its queued children. Its own tick — never the external-change
  // observer. The first sweep runs now, as the boot sweep.
  const subtaskAutostart = makeSubtaskAutostart({
    store: localStore,
    projectId: () => currentProject()?.id,
    caps: () => autostartCapsFrom(currentManifest()), manifest: () => currentManifest(),
    ownsParent: (parentId) => sessions.isLive(parentId),
    startTicket: (id, opts) => startTicket(id, opts),
    notify,
    debug: (message) => logger.debug(message),
  });
  const autostartTimer = setInterval(() => void subtaskAutostart.sweep(), SUBTASK_AUTOSTART_INTERVAL_MS);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(autostartTimer);
      subtaskAutostart.dispose();
    },
  });
  void subtaskAutostart.sweep();
  const launches = makeLaunchTracker((id, options) => Promise.resolve(vscode.commands.executeCommand<SessionOutcome | undefined>('karst.openSession', id, options)));
  // @arch:AP-11: the ship retry calls `runShipSaga` and `ciInput`, which this function defines further down. A sweep can fire
  // before then, so the retry stays unwired until activation reaches them (a sweep in between reads "no retry").
  let shipRetryReady = false;
  const autopilot = startAutopilot({
    store: localStore, projectId: () => currentProject()?.id, manifest: currentManifest, caps: () => autostartCapsFrom(currentManifest()),
    debug: (m) => logger.debug(m), changed: () => { provider.refresh(); dashboard.pushAll(); }, intervalMs: SUBTASK_AUTOSTART_INTERVAL_MS,
    isLive: (id) => sessions.isLive(id), windowId,
    canLaunch: (id) => guardCapability.known('sessions', id),
    takeLaunch: launches.take,
    gh: defaultGhRunnerAsync,
    markRound: launches.markRound,
    placement: makePlacementCheck((id) => getPlacement(localStore, id)),
    sandboxPreflight: makeSandboxPreflight({
      ensureInSync: (id) => sandboxLife.ensureInSync(id),
      setupFailure: async (id) => { const paths = sandboxB?.deps.bridgeOf?.(id); return paths ? readSetupFailure(paths.setupStateFile) : null; },
    }),
    ciInput: (id) => ({ ...ciHost(id), store: localStore, ticketId: id, logError, debug: (m) => logger.debug(m), drive: () => maybeDrive(id, 'stage-resume'), afterServerChange: () => { provider.refresh(); dashboard.pushState(id); } }),
    conflictInput: (id, repo) => ({
      repo, label: formatId('ticket', id),
      // The recorded placement decides host or sandbox (arch:AC-43); none recorded is unknown, never a host.
      probeSandbox: async () => { const placed = getPlacement(localStore, id); return placed === null ? { state: 'unknown' as const, reason: 'no placement is recorded' } : placed.backend === 'host' ? { state: 'absent' as const } : { state: 'present' as const }; },
      prepareSandbox: () => sandboxLife.ensureInSync(id),
      briefFor: (sandboxed) => buildConflictBrief(localStore, id, repo, sandboxed),
      arm: (r) => armConflictRound(localStore, conflictRounds, id, r),
      notify: (message) => logger.debug(`[ship] autopilot ticket ${formatId('ticket', id)} conflicts: ${message}`),
      deliver: (brief, hit) => conflictDelivery(id, brief, hit),
    }),
    conflictRoundActive: (id) => conflictRounds.armed(id) !== null || isAutoDelivering(id),
    conflictRoundStalled: (id) => isConflictRoundStalled(conflictRounds, id, (repo) => currentConflictDelivery(localStore, id, repo)?.readAt ?? null, Date.now(), defaultSleepLedger.awakeElapsedMs),
    dropConflictRound: (id) => conflictRounds.disarm(id),
    isDraining: () => drain.isDraining(),
    startAutoDeliver: (id) => startAutoDeliver(id),
    // @arch:AP-11: a confirmed ship that failed only on a GitHub server error is retried through the Retry ship path.
    ready: () => shipRetryReady,
    shipRetry: (id) => makeShipRetrySeams({ store: localStore, ticketId: id, ciInput: () => ciInput(id) }),
    retryShip: (id, repos) => makeRetryShip({ runShip: (r) => runShipSaga(id, false, { repos: r }), debug: (m) => logger.debug(m), label: formatId('ticket', id) })(repos),
  });
  autopilotControls = (id) => autopilot.controlsTicket(id);
  context.subscriptions.push(autopilot);
  freeSlotOnConflictRoundEnd(localStore);
  context.subscriptions.push(...registerAutopilotCommands(vscode, { store: localStore, dropConflictRound: (id) => conflictRounds.disarm(id), projectId: () => currentProject()?.id, debug: (m) => logger.debug(m), stopSession: makeStopSession({ isLive: (id) => sessions.isLive(id), stop: async (id) => { driver.requestStop(id); sessions.disposeSession(id); await sandboxLife.stop(id); }, debug: (m) => logger.debug(m) }) }));
  // Fix-brief delivery (@arch:V77): the stored snapshot + a pointer through the mailbox's per-core route.
  const fixDelivery = makeFixDeliveryWiring({
    store: localStore,
    projectId: () => currentProject()?.id,
    isLive: (id) => sessions.isLive(id),
    owns: (id) => sandboxLife.controls(id),
    isGraphTicket: (id) => nudgeSurface(localStore.db, id) === 'no-op',
    sessionProvider: (id) => sessions.sessionIdentity(id)?.provider ?? null,
    currentLaunchId: (id) => recoveryLifecycle.currentLaunchId(id),
    nudge: (id, line, hooks) => sessions.nudge(id, line, hooks),
    sessionChannel: (id) => sandboxB?.sandboxChannel(id) ?? sessions.sessionChannel(id),
    bridgePaths: (id) => sandboxB?.deps.bridgeOf?.(id), storageDir: context.globalStorageUri.fsPath,
    mirror: (id, rel, body) => mirrorTicketFile(id, rel, body),
    mirrorDirs: (id) => mirrorTicketDirs(id),
    literal: () => cliLiteral(context, dbPath),
    agyBusy: (id) => agyPointerBusy(agyWatchStates.get(id), isAgyRecipient(id, sessions, sessionProviderFor)),
    debug: (message) => logger.debug(message),
  });
  // A conflict round reaches a live session as a stored `conflict` delivery and the fixed pointer; a closed one is seeded (@arch:AP-01).
  const conflictDelivery = makeConflictDelivery({
    isLive: (id) => sessions.isLive(id), isGraphTicket: (id) => nudgeSurface(localStore.db, id) === 'no-op',
    nudge: (id, text) => sessions.nudge(id, text), focus: (id) => sessions.focusSession(id),
    open: (id, brief, repo) => launches.open(id, brief, repo),
    deliverLive: fixDelivery.deliverConflict, recordSeed: fixDelivery.recordConflictSeed,
    key: (id) => formatId('ticket', id), debug: (m) => logger.debug(m),
  });
  // A host park writes no event of its own: one warn for each new parked round (@arch:AC-66).
  const fixParkNotifier = makeFixParkNotifier({
    store: localStore,
    projectId: () => currentProject()?.id,
    notify: vscodeNotify,
    labelOf: (id) => ticketToastLabel(localStore, id),
  });
  // Host CLI fix markers (@arch:AC-45): a refused `stage fix pass` stored a re-run request; the one host gate re-run runs here.
  const requestedRerunSweep = makeRequestedRerunSweep({ ...gateRerunDeps, drain, projectId: () => currentProject()?.id, onTick: fixParkNotifier });
  const requestedRerunTimer = setInterval(() => void requestedRerunSweep(), FIX_DELIVERY_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(requestedRerunTimer) });
  const fixDeliveryTimer = setInterval(() => fixDelivery.sweep.sweep(), FIX_DELIVERY_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(fixDeliveryTimer) });
  // Project-scoped, so this manifest's window never reaches another project's fix; its immediate first tick covers activation. After `fixDelivery`: the guard points at the stored brief.
  // The stage driver (`maybeDrive`) is declared later in `activate` (TDZ): the first watchdog tick must not call it.
  let stageDriverReady = false;
  context.subscriptions.push(startFixWatchdog(localStore, currentManifest, () => currentProject()?.id ?? null, logger.info, logError, { ...sessionDelivery(localStore, sessions), pointAtFix: fixDelivery.pointAtLaunch, redrive: (id) => maybeDrive(id, 'stranded-stage'), redriveReady: () => stageDriverReady, isDraining: () => drain.isDraining() }));
  const turnTracker = new TurnTracker();
  // Mailbox delivery (Wave 3): per-core push to live recipients, plus wakes.
  const mailbox = makeMailDeliveryWiring({
    store: localStore,
    projectId: () => currentProject()?.id,
    isLive: (id) => sessions.isLive(id),
    // A graph-approach ticket must never be surprise-woken by the sweep.
    isGraphTicket: (id) =>
      graphTicketSurface(localStore.db, id) !== 'none' ||
      Boolean(
        withBuiltInApproaches(currentManifest() ?? emptyManifest()).approaches?.find(
          (a) => a.id === getTicket(localStore, id).approach,
        )?.graph,
      ),
    integrating: (id) => isIntegrating(id),
    wake: async (id) => {
      await vscode.commands.executeCommand('karst.openSession', id, { reveal: false, recovery: true });
    },
    now: () => Date.now(),
    debug: (message) => logger.debug(message),
    warn: (message) => logger.warn(message),
    graphOwned: (id) => nudgeSurface(localStore.db, id) === 'no-op',
    agyBusy: (id) => agyPointerBusy(agyWatchStates.get(id), isAgyRecipient(id, sessions, sessionProviderFor)),
    nudge: (id, line) => sessions.nudge(id, line),
    sessionChannel: (id) => sandboxB?.sandboxChannel(id) ?? sessions.sessionChannel(id),
    sessionProvider: (id) => sessions.sessionIdentity(id)?.provider ?? null,
    // `isLive` adopts a restored terminal, so a turn-end hook that beats the lazy adoption is not refused (arch:AC-37).
    isCurrentHook: (id, launchId) => isCurrentHookAfterAdopt(recoveryLifecycle, (ticketId) => { void sessions.isLive(ticketId); }, id, launchId),
    fixEligible: fixDelivery.eligible,
    fixArmed: fixDelivery.armed,
    fixRound: fixDelivery.roundOf,
    activeLaunchOf: (id) => recoveryLifecycle.currentLaunchId(id),
    ticketStage: (id) => getTicket(localStore, id).stageCurrent,
    claimFixPointed: fixDelivery.claimPointed,
    nudgeEligible: (id) => turnTracker.nudge(id),
    onNudged: (_id, c) => { if (c.processRunId !== null) setProcessRunPromptTelemetry(localStore, c.processRunId, { markerNudged: true }); },
  });
  const deliveryTimer = setInterval(() => mailbox.sweep.sweep(), MESSAGE_DELIVERY_INTERVAL_MS);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(deliveryTimer);
      mailbox.sweep.dispose();
    },
  });
  const ticketForm = new TicketFormManager(
    localStore,
    () => currentManifest() ?? emptyManifest(),
    restoreHosts.track('ticketFormHost', makeTicketFormPanelHost(context, brandIcon)),
    buildTicketFormActions({
      store: localStore,
      // These read the manifest at call time so a manifest resolved on open (or
      // loaded on demand) is available to fetch/suggest/save. The built-in
      // overlay seam is the ticket-form consumer: the analyzer's approach
      // candidates resolve packaged built-ins through it (a disabled built-in
      // is then filtered out by `enabled !== false`).
      get manifest() {
        return withBuiltInApproaches(currentManifest() ?? emptyManifest());
      },
      get manifestPath() {
        return manifests.path() ?? '';
      },
      // Same getter pattern: the project binds lazily, so read it at call time
      // rather than capturing whatever was (not yet) resolved at wiring time.
      get projectId() {
        return currentProject()?.id;
      },
      // Read `ticketing` fresh so a provider/teamId change saved from settings
      // applies without a reload (same getter pattern as `manifest` above).
      get provider() {
        return makeTicketingProvider(
          (currentManifest() ?? emptyManifest()).ticketing,
          fetch,
          makeTokenProvider(context),
        );
      },
      // Read fresh so a provider choice saved from settings takes effect on
      // the next ticket-form action, mirroring `get provider()` above — this
      // object is built once at activation, so a static property would be
      // permanently stuck on the fallback ('claude') read at that moment.
      get adapter() {
        const provider = (currentManifest() ?? emptyManifest()).agentProvider ?? 'claude';
        // Instrumented like every other adapter: the ticket form's signal
        // suggestion is an AI call that must be measured. The analyzer itself
        // resolves through `resolveAnalysisProcess` below, which carries the
        // configured ticket-analysis identity.
        return instrument(resolveAdapter(provider), provider);
      },
      // The analyzer is its own inside process: resolved at analyze time
      // through the same `processFor` seam every other role uses, so
      // `processes.ticketAnalysis` picks its core/model and `enabled: false`
      // reads as configured absence (the form's analyze refuses).
      resolveAnalysisProcess: analysisProcess,
      pickUsageLimitAgentModel: makeUsageLimitAgentModelPicker(() => modelCatalog),
      pickUsageLimitCarry: makeUsageLimitCarryPicker(),
      quotaResetFor: carriedPick.quotaResetFor,
      onChange: () => provider.refresh(),
      cancelGraphRunForApproachChange: bindApproachChangeCancel(
        () => graphCoordinatorStore && {
          db: graphCoordinatorStore.db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(graphCoordinatorStore!.db, fn),
          facts: systemAsyncProcessFacts,
          killTree,
          debug: (message) => logger.debug(message),
        },
        (ticketId) => dashboard.pushState(ticketId),
      ),
      startTicket,
      requestSubtaskAutostart: () => void subtaskAutostart.sweep(),
      // A started ticket belongs to its dashboard — the ticket form hands off there.
      openDashboard: (ticketId: number) => dashboard.openDashboard(ticketId), openDependency: (ticketId: number) => dashboard.openDashboard(ticketId), confirmBlockedStart: async (message: string) => (await ask.warn(message, { modal: true }, 'Start anyway')) === 'Start anyway',
      // SET-54 (Q13): Cancel on an edited form asks on the HOST, and only
      // "Discard" throws the edits away (@ui:UI-R33).
      confirmDiscard: async (message: string) => (await ask.warn(message, { modal: true }, 'Discard')) === 'Discard',
      writeSignals: writeRepoSignals,
      // Re-read the manifest from disk after a signal writeback so the panel's
      // manifest getter (currentManifest) reflects the saved signals — the gate
      // clears and the repo row shows them on the next pushState.
      reloadManifest,
      warn: (msg: string) => logger.warn(msg),
      listInstalledIds: listInstalledApproachIds,
      onAgentChoiceChanged: (id: number) =>
        graphOwned.agentChoiceChanged(id).catch((e) => logError('karst: model-change question failed', e)),
      openUrl: (url: string) => void vscode.env.openExternal(vscode.Uri.parse(url)),
      openSettings: () => void vscode.commands.executeCommand('karst.openSettings'),
      storageDir: context.globalStorageUri.fsPath,
      pickAttachment: async (): Promise<string[]> => {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: true,
          openLabel: 'Attach',
          filters: {
            Media: [...IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS],
            'All Files': ['*'],
          },
        });
        return (picked ?? []).map((uri) => uri.fsPath);
      },
      openFile: async (path: string) => {
        await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path));
      },
      listBaseBranches: (repoPath: string) => listBaseBranchCandidates(defaultGitRunner, repoPath),
      branchCandidatesCache: baseBranchCandidates,
      // T1417: the ticket form's backend lock. `remotes` rides the `manifest`
      // getter above (read fresh on every state push), like `agentBackends`.
      hasSandbox: (ticketId: number) => sandboxB?.hasSandbox(ticketId) ?? Promise.resolve(false),
      isSessionOpen: (ticketId: number) => sessions.isOpen(ticketId),
    }),
    listInstalledApproachIds,
    listAgents,
    // Locks the model/effort picker while a session terminal is live (§ B1).
    (ticketId) => sessions.isOpen(ticketId),
    logError,
    tabIconFor,
    () => modelCatalog,
    context.globalStorageUri.fsPath,
    (ticketId, active) => activeTicket.set(ticketId, active),
    // The recently-used models for the shared picker's "Last used" group,
    // scoped to this window's project like every other ticket-adjacent read.
    () => listRecentlyUsedModels(localStore, currentProject()?.id ?? null, 5),
    // Same cache `setRepos` warms above, read fresh on every state push.
    () => Object.fromEntries(baseBranchCandidates),
    () => provider.refresh(),
    (m) => logger.debug(m),
    // T1417: lock the backend select while a sandbox/remote workspace exists.
    // `hasSandbox` is the task-2 per-ticket lookup (D826: unknown counts as true).
    (ticketId: number) => sandboxB?.hasSandbox(ticketId) ?? Promise.resolve(false),
  );

  // Full agent-pool rows for the Settings "Agents" tab. Unlike `listAgents`
  // (used for the ticket form solo-agent picker, which drops disabled agents),
  // this calls `buildAgentPool` WITHOUT `agentsMeta` so disabled agents stay
  // visible with `enabled:false` — the whole point of the tab is re-enabling
  // them. `body` is the file contents for a local file (so it's editable);
  // an approach artifact's body isn't surfaced here (installed, not edited).
  // Same degrade-to-[] guard as `listAgents` (no workspace folder yet, etc).
  const listAgentRows = (): SettingsState['agents'] => {
    try {
      const pool = buildAgentPool({
        agentsDir: agentsDirOrThrow(),
        approachesDir: approachesDirOrThrow(),
        approaches: currentManifest()?.approaches ?? [],
      });
      const agentsMeta = currentManifest()?.agents ?? {};
      return pool.map((a) => ({
        name: a.name,
        source: a.source,
        ...(a.approachId !== undefined ? { approachId: a.approachId } : {}),
        enabled: agentsMeta[a.name]?.enabled !== false,
        body: poolAgentBody(a, agentsDirOrThrow(), approachesDirOrThrow()),
      }));
    } catch {
      return [];
    }
  };

  // Slash commands each installed approach package exposes, for the Settings
  // "Commands" tab: the generated `/karst:<id>` orchestrator when the package
  // declares a `workflow`, plus `/<id>:<basename>` for every `command`-kind
  // artifact. Same guard pattern — any read failure degrades to `{}`.
  const listApproachCommands = (): Record<string, string[]> => {
    try {
      const dir = approachesDirOrThrow();
      const result: Record<string, string[]> = {};
      for (const id of listInstalledApproachIds()) {
        const pkg = readApproachPackage(dir, id);
        if (!pkg) continue;
        // Slash-form the user actually types: a plugin named `<id>` exposes each
        // command file as `/<id>:<basename>` — the generated orchestrator is
        // `/karst:<id>`, native fetched commands are `/<id>:<their-basename>`.
        const commandNames = listArtifacts(pkg, 'command').map((a) => `/${id}:${basename(a.relPath, '.md')}`);
        result[id] = [
          ...(pkg.workflow?.length ? [`/${KARST_PLUGIN_NAME}:${orchestratorCommandBasename(id)}`] : []),
          ...commandNames,
        ];
      }
      return result;
    } catch {
      return {};
    }
  };

  // Install-time output suggestions awaiting a Settings decision (approach.yml, never karst.yml).
  const readPendingOutputs = () => pendingOutputsByApproach(approachesDirOrThrow);

  // Settings page: edit the manifest (host, ports, services, agents, ...) on a
  // persistent surface. Opens even on an invalid manifest so a broken file can
  // be fixed from the UI; save re-validates before touching disk.
  const settings = new SettingsManager(
    loadSettingsState,
    () => manifestPathOrThrow(),
    restoreHosts.track('settingsHost', makeSettingsPanelHost(context, brandIcon)),
    buildSettingsActions({
      writeManifest,
      reloadManifest,
      warn: (m) => vscodeNotify.warn(m),
      onAgentSettingsSaved: (prev, next) => void graphOwned.agentSettingsSaved(agentSettingsChanged(prev, next), currentProject()?.id).catch((e) => logError('karst: model-change question failed', e)),
      onChange: () => {
        provider.refresh();
        // Re-push any open dashboards so worktree-path display etc. reflect edits.
      },
      loadState: loadSettingsState,
      installApproach: installApproachHere,
      // The shell-out gate for npm-source installs. Modal (like the hard-delete
      // confirm) so it can't be missed, and shows the command VERBATIM — the
      // point is that the user sees the exact string karst.yml is asking to run.
      confirmInstallCommand: async (command: string): Promise<boolean> => {
        // `message` is the dialog's bold title and `detail` its body — so the
        // question goes in the title and the command in the detail. Putting a
        // long `npx …` string in the title clips it, which would hide the very
        // thing the user is being asked to approve.
        const choice = await ask.warn(
          'Run this command to install the approach?',
          {
            modal: true,
            detail: `It comes from this workspace’s karst.yml and runs in a shell:\n\n${command}`,
          },
          'Run',
        );
        // The same approval covers the runner's consent check: no second modal.
        if (choice !== 'Run') return false;
        approvedNpmCommands.add(command);
        return true;
      },
      uninstallApproach: (id: string): boolean => {
        try {
          return uninstallApproach(approachesDirOrThrow(), id);
        } catch {
          return false;
        }
      },
      // The ticket half of an uninstall (869eckp0x). Project-scoped: the DB is
      // shared by every IDE window, so an uninstall here must never rewrite
      // another project's tickets — with no bound project, clear nothing rather
      // than everything. The count is reported because the user is losing a
      // choice they made; a silent rewrite of N tickets is not acceptable.
      clearApproachFromTickets: (id: string): number => {
        const projectId = currentProject()?.id;
        if (projectId === undefined) return 0;
        const cleared = clearApproachFromTickets(localStore, id, { projectId });
        if (cleared > 0) {
          provider.refresh();
          void toast.info(
            `Uninstalled "${id}" and cleared it from ${plural(cleared, 'ticket', 'tickets')}. ` +
              `Pick an approach again for those tickets after you reinstall it.`,
          );
        }
        return cleared;
      },
      listInstalledIds: listInstalledApproachIds,
      // Token entered host-side via a password input box; the raw token never
      // crosses back into the webview — only the boolean "configured" flag does.
      setToken: async (): Promise<boolean> => {
        const entered = await vscode.window.showInputBox({
          prompt: 'ClickUp API token (stored securely in your OS keychain)',
          password: true,
          ignoreFocusOut: true,
          validateInput: (v) => (v.trim() ? null : 'Token is required'),
        });
        if (!entered) return false;
        await setToken(context, entered);
        return true;
      },
      clearToken: (): Promise<void> => clearToken(context),
      ...settingsSshBindings({ storageDir, remotes: () => currentManifest()?.remotes, debug: (m) => logger.debug(m), warn: (m) => logger.warn(m),
        confirm: async (message, detail) => (await ask.warn(message, { modal: true, detail }, 'Allow')) === 'Allow' }),
      hasToken: (): Promise<boolean> => hasToken(context),
      // Native folder picker for a repository's repoPath (§ settings). No
      // validation here — whatever the user picks is just text in the field,
      // same as typing it; validateManifest is still the authority.
      browseForFolder: async (): Promise<string | undefined> => {
        const uris = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: 'Select repository folder',
        });
        return uris?.[0]?.fsPath;
      },
      saveAgentFile: (name: string, body: string): void =>
        writeAgentFile(agentsDirOrThrow(), name, body),
      // Deleting an agent file is irreversible, so it is confirmed by a HOST
      // modal, never by a webview dialog (UI-R33): a crafted `delete-agent`
      // message must not be able to skip the confirmation. Returning the promise
      // also lets the dispatch seam report a real terminal result — a cancelled
      // confirmation settles the control as success-with-nothing-done rather
      // than leaving it pending until the watchdog fires.
      deleteAgent: async (name: string): Promise<void> => {
        const choice = await ask.warn(
          `Permanently delete the agent "${name}"? This cannot be undone.`,
          { modal: true },
          'Delete',
        );
        if (choice !== 'Delete') return;
        removeAgentFile(agentsDirOrThrow(), name);
      },
      createAgent: (name: string): void =>
        writeAgentFile(agentsDirOrThrow(), name, agentStarterTemplate(name)),
      listAgentRows,
      listApproachCommands,
      readPendingOutputs,
      clearPendingOutputs: (id: string): void => setPendingOutputs(approachesDirOrThrow(), id, undefined),
      readApproachCommandBody: (approachId: string, command: string): string => {
        const dir = approachesDirOrThrow();
        const pkg = readApproachPackage(dir, approachId);
        if (!pkg) throw new Error(`Approach "${approachId}" is not installed.`);
        // Generated orchestrator: /karst:<id> — render from the stored workflow.
        if (command === `/${KARST_PLUGIN_NAME}:${orchestratorCommandBasename(approachId)}`) {
          if (!pkg.workflow?.length) throw new Error(`Approach "${approachId}" has no workflow.`);
          return renderWorkflowCommand({ id: pkg.id, label: pkg.label, phases: pkg.workflow });
        }
        // Native command: /<id>:<name> — read commands/<name>.md from disk.
        const name = command.replace(new RegExp(`^/${approachId}:`), '');
        const art = listArtifacts(pkg, 'command').find((a) => basename(a.relPath, '.md') === name);
        if (!art) throw new Error(`No command "${command}" in approach "${approachId}".`);
        return readFileSync(join(dir, approachId, art.relPath), 'utf8');
      },
      makeProvider: (config) => makeTicketingProvider(config, fetch, makeTokenProvider(context)),
      modelCatalog: () => modelCatalog,
      openManifest: async () => {
        await vscode.commands.executeCommand('karst.openManifest');
      },
      // Settings › Agents › Accounts "See current quota" (US-30-QC): the Token
      // & usage panel already parses `'quota'` as its tab argument.
      openQuota: async () => {
        await vscode.commands.executeCommand('karst.openTokenUsage', 'quota');
      },
      // The Settings → Approaches prompt links. The identity is a CLOSED set
      // (graphPrompts); the reveal shows the EFFECTIVE prompt — the project
      // override when one exists, else the packaged bytes (Slice-1 T7).
      revealGraphPrompt: async (identity: string): Promise<void> => {
        const resolved = resolveGraphPrompt(
          agentsDirOrThrow(),
          context.extensionUri.fsPath,
          identity,
        );
        if (!existsSync(resolved.path)) {
          throw new Error(`Graph prompt not found: ${resolved.path}`);
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolved.path));
        await vscode.window.showTextDocument(doc, { preview: true });
      },
      ...(accountsWiring ? { accountsHost: (post: Parameters<typeof bindAccountsHost>[1]) => bindAccountsHost(accountsWiring.ops, post, { secrets: context.secrets, onChanged: (_name, change) => { if (change === 'set') void sbxOauth?.sync(); } }) } : {}),
    }),
    listInstalledApproachIds,
    () => hasToken(context),
    listAgentRows,
    listApproachCommands,
    logError,
    () => modelCatalog,
    (): { value: string; derived: boolean } => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      const root = folder?.uri.fsPath ?? '';
      const manifest = currentManifest();
      return { value: resolveProjectSlug(manifest?.id, root), derived: manifest?.id === undefined };
    },
    () => context.extension.packageJSON.version as string,
    // Packaged built-in approach definitions for the webview's delta mirror —
    // host-computed through the seam, never a literal in the HTML.
    () => [...packagedApproachDefs()],
    // The recently-used models for the shared picker's "Last used" group,
    // scoped to this window's project like every other ticket-adjacent read.
    () => listRecentlyUsedModels(localStore, currentProject()?.id ?? null, 5),
    readPendingOutputs,
  );

  // Discovery is deliberately detached from activation: bundled models render
  // immediately, while successful CLI/feed/cache results repaint live panels.
  // Provider-level failures are normal loader values; only an unexpected
  // rejection reaches this top-level catch.
  void loadModelCatalog({ cache: modelCatalogCache })
    .then(async (loaded) => {
      for (const diagnostic of loaded.diagnostics) {
        // An optional provider CLI that is not installed is a normal state, not
        // a fault; only a source that was supposed to work and did not warns.
        const line = `karst: model catalog ${formatCatalogDiagnostic(diagnostic)}`;
        if (catalogDiagnosticSeverity(diagnostic.category) === 'warn') logger.warn(line);
        else logger.info(line);
      }
      modelCatalog = loaded.catalog;
      ticketForm.refreshModels();
      await settings.refreshModels();
    })
    .catch((error) => logError('karst: model catalog load failed', error));

  const virtualDocuments = new VirtualDocumentRegistry();
  let virtualDocumentId = 0;
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider('karst-diff', {
      // `resolve`, never `?? ''`: VS Code restores open `karst-diff:` editors
      // across a window reload but the registry is rebuilt empty, and an empty
      // string is a legitimate diff side. It must refuse, not fabricate.
      provideTextDocumentContent: (uri) => virtualDocuments.resolve(uri.toString()),
    }),
    vscode.workspace.onDidCloseTextDocument((document) => {
      if (document.uri.scheme === 'karst-diff') {
        virtualDocuments.delete(document.uri.toString());
      }
    }),
  );

  const workingFile = {
    lstat: async (path: string) => {
      const entry = await fsLstat(path);
      return {
        dev: entry.dev,
        ino: entry.ino,
        mode: entry.mode,
        size: entry.size,
        mtimeMs: entry.mtimeMs,
        ctimeMs: entry.ctimeMs,
        isSymbolicLink: () => entry.isSymbolicLink(),
      };
    },
    realpath: (path: string): Promise<string> => fsRealpath(path),
    readlink: (path: string): Promise<string> => fsReadlink(path),
    read: (path: string): Promise<Buffer> => fsReadFile(path),
  };
  const materializeDiffResource = (
    resource: PreparedDiffResource,
    attempt: VirtualDocumentAttempt,
  ): vscode.Uri => {
    if (resource.kind === 'file') return vscode.Uri.file(resource.path);

    // The comparison suffix belongs in the editor label, not in the URI: it can
    // name a Git revision. The URI exposes only an opaque host token plus a
    // sanitized basename, while the provider map owns the already-prepared text.
    const basenameOnly = resource.label.replace(/\s+\([^)]*\)$/, '');
    const safeBasename =
      basename(basenameOnly).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'resource';
    const uri = vscode.Uri.from({
      scheme: 'karst-diff',
      path: `/${++virtualDocumentId}/${safeBasename}`,
    });
    attempt.set(uri.toString(), resource.content);
    return uri;
  };
  const openTicketDiff = async (
    target: DiffTarget,
    viewColumn: number | undefined,
  ): Promise<void> => {
    const virtualAttempt = virtualDocuments.beginAttempt();
    try {
      const prepared = await prepareDiff(defaultGitRunner, target, workingFile);
      const leftUri = materializeDiffResource(prepared.left, virtualAttempt);
      const rightUri = materializeDiffResource(prepared.right, virtualAttempt);
      await vscode.commands.executeCommand(
        'vscode.diff',
        leftUri,
        rightUri,
        prepared.title,
        // The column is the panel's own + 1 (see `diffViewColumn`): `Beside`
        // resolves against whatever is active when this runs, which after the
        // first diff is that diff — so every click used to open ANOTHER group.
        { preview: true, viewColumn: viewColumn ?? vscode.ViewColumn.Beside },
      );
      virtualAttempt.commit();
    } catch (error) {
      virtualAttempt.rollback();
      if (error instanceof StaleDiffTargetError) throw error;
      if (error instanceof TextDiffUnavailableError) {
        void toast.warn(error.message);
        return;
      }
      // Rethrown, not swallowed: the manager's generic branch is what tells the
      // user their click failed. Returning here would resolve the promise and
      // leave an unexpected failure completely silent in the UI.
      logError('karst: opening native ticket diff failed', error);
      throw error;
    }
  };

  const ticketWorktreeSpecs = (ticketId: number) => {
    const pathContext = worktreePathContext(currentManifest(), logger.warn, logger.info);
    return toWorktreeSpecs(
      listWorktreesByTicket(localStore, ticketId),
      (repo) => repoDisplayPath(repo, pathContext),
    );
  };
  /**
   * The ticket's own name — the editor tab title without the ` — Changes`
   * suffix (DF-17). Both the panel title and the header's `ticketLabel` use it,
   * so the tab and the page say the same words.
   */
  const ticketChangesLabel = (ticketId: number): string => {
    const t = getTicket(localStore, ticketId);
    return `${formatId('ticket', ticketId)} ${tabTitle(compactTicketLabel(t, ticketLabel(t)))}`;
  };
  const loadTicketChanges = async (ticketId: number, signal?: AbortSignal) => {
    const worktrees = ticketWorktreeSpecs(ticketId);
    const snapshot = await buildTicketChangesSnapshot(
      ticketId,
      worktrees,
      (spec, inspectSignal) => inspectWorktree(defaultGitRunner, spec, inspectSignal),
      undefined,
      signal,
      ticketChangesLabel(ticketId),
    );
    return { snapshot, worktrees };
  };

  // One pair of git adapters for the panel and the SCM tree: a row action must
  // mean the same thing in both places (DF-1 to DF-4).
  const diffsGit = {
    discard: (repoPath: string, path: string, status: FileChangeStatus) =>
      gitDiscard(defaultGitRunner, repoPath, path, status),
    unstage: (repoPath: string, path: string) => gitUnstage(defaultGitRunner, repoPath, path),
  };
  // Returns the promise: a failed open must reach the webview as
  // `action-result ok:false`, not vanish into a voided call (DF-22).
  const handleOpenFile = async (absolutePath: string): Promise<void> => {
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(absolutePath));
  };

  const changes = new TicketChangesManager(
    restoreHosts.track('changesHost', makeChangesPanelHost(context, brandIcon)),
    (ticketId) => `${ticketChangesLabel(ticketId)} — Changes`,
    (ticketId, signal) => loadTicketChanges(ticketId, signal).then((result) => result.snapshot),
    openTicketDiff,
    (message) => void toast.warn(message),
    logError,
    (text) => void vscode.env.clipboard.writeText(text),
    (ticketId, active) => activeTicket.set(ticketId, active),
    handleOpenFile,
    confirmDiscard,
    diffsGit.discard,
    diffsGit.unstage,
    async (ticketId) => {
      await vscode.commands.executeCommand('karst.openDashboard', ticketId);
    },
  );
  shutdownTicketChanges = () => changes.dispose();
  context.subscriptions.push(changes);

  const ticketScm = wireDiffsTree({
    context,
    load: loadTicketChanges,
    openDiff: (target, viewColumn) => openTicketDiff(target, viewColumn),
    logError,
    labelFor: (ticketId) => {
      const t = getTicket(localStore, ticketId);
      return `${formatId('ticket', ticketId)} ${compactTicketLabel(t, ticketLabel(t))}`;
    },
    debug: logger.debug,
    discard: diffsGit.discard,
    unstage: diffsGit.unstage,
    artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts'),
    store: localStore,
    projectId: () => currentProject()?.id,
  });

  /**
   * Push the configured post-delivery status to the ticketing provider, for a
   * ticket that has just reached `done`.
   *
   * Window-scoped rather than per-dashboard because a ticket can reach `done`
   * from three unrelated places — the ship click (nothing to merge), a merge
   * click, or the background PR sweep noticing a teammate's merge — and the
   * status must be pushed once, by whichever of them actually moved it, with no
   * dashboard open required.
   *
   * Never throws and never blocks: the merge already happened, and a provider
   * that is down must not turn a landed ticket into an error the user has to
   * clear. `warn` is off for the sweep, which runs unattended — a toast nobody
   * asked for, once a minute, is noise.
   */
  const pushDoneStatus = async (ticketId: number, warn: boolean): Promise<void> => {
    try { void subtaskAutostart.sweep(); // done via merge unblocks queued children
      const res = await advanceTicketOnShip(
        localStore,
        ticketId,
        currentManifest()?.ticketing,
        makeTicketingProvider(currentManifest()?.ticketing, fetch, makeTokenProvider(context)),
      );
      const note = statusPushSkipNote('completed', ticketId, res);
      if (note) logger.debug(note.message);
    } catch (e) {
      logError('ticket status update failed', e);
      if (warn) {
        void toast.warn(
          `The ticket merged, but Karst could not update its status (${reasonText(e)}).`,
        );
      }
    }
  };

  // Declared before the manager because the two reference each other: the
  // manager asks the binder how the toggle sits, and the binder reveals through
  // the manager. Assigned immediately below, and neither direction is read
  // until a panel actually opens.
  let binder: TerminalDashboardBinder;

  // Per-core subscription quota (D163): local, provider-written usage read on a
  // modest interval. The badge and the launch warning are decided in
  // `ops/quotaOps.ts`; this is the binding. `onQuotaChange` is a holder because
  // the service is built before the panel and the ops that consume a refresh.
  const quotaWarnThresholdPct = (): number =>
    currentManifest()?.quota?.warnThresholdPct ?? DEFAULT_QUOTA_WARN_THRESHOLD_PCT;
  let onQuotaChange: (snapshots: QuotaSnapshot[]) => void = () => {};
  const quotaService = new QuotaService({
    readers: defaultQuotaReaders({ debug: (message) => logger.debug(message), claudeOauthUsageApi: () => currentManifest()?.quota?.claudeOauthUsageApi === true }),
    debug: (message) => logger.debug(message),
    onDidChange: (snapshots) => onQuotaChange(snapshots),
  });
  // One token-usage panel per window (§ token consumption stats). Project-scoped
  // like every other query: the DB is global storage, shared by every window.
  const tokenUsagePanel = new UsagePanelManager(localStore, restoreHosts.track('usageHost', makeUsagePanelHost(context, brandIcon)), {
    projectId: () => currentProject()?.id,
    openDashboard: (ticketId) =>
      Promise.resolve(vscode.commands.executeCommand('karst.openDashboard', ticketId)).then(() => undefined),
    quota: () => quotaService.snapshots(),
    quotaThresholdPct: quotaWarnThresholdPct,
    quotaAccountOf: activeAccountLabel,
    // Return the promise: the panel awaits it for the terminal action-result (UI-R13), so a rejection is
    // reported to the webview instead of becoming an unhandled rejection after a premature ack.
    openQuotaSettings: () => settings.openAt('#agents/accounts'),
    createTicket: () =>
      Promise.resolve(vscode.commands.executeCommand('karst.openTicketForm')).then(() => undefined),
    refreshQuota: () => quotaService.refresh().then(() => undefined),
    logError,
  });
  const quotaStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 45);
  quotaStatus.command = {
    title: 'Open subscription quota',
    command: 'karst.openTokenUsage',
    arguments: ['quota'],
  };
  context.subscriptions.push(quotaStatus);
  const quotaOps = new QuotaOps({
    service: quotaService,
    thresholdPct: () => currentManifest()?.quota?.warnThresholdPct,
    coreLabel: (core) => AGENT_PROVIDER_LABELS[core] ?? core,
    accountOf: activeAccountLabel,
    status: {
      set: (text, tooltip, level) => {
        quotaStatus.text = text;
        quotaStatus.tooltip = tooltip;
        quotaStatus.backgroundColor =
          level === 'exhausted'
            ? new vscode.ThemeColor('statusBarItem.errorBackground')
            : level === 'near'
              ? new vscode.ThemeColor('statusBarItem.warningBackground')
              : undefined;
        quotaStatus.show();
      },
      hide: () => quotaStatus.hide(),
    },
    notify: (message) => void toast.warn(message),
  }, { manifest: currentManifest, storageRoot: context.globalStorageUri.fsPath, warn: (m) => logger.warn(m), info: (m) => logger.info(m), error: logError });
  onQuotaChange = (snapshots) => {
    tokenUsagePanel.refresh();
    quotaOps.applyStatus(snapshots);
  };
  quotaService.start(); quotaOps.syncClaudeGlobalStatusline();
  onAccountsChanged = () => quotaOps.accountsChanged();
  // A live token delta re-reads the open usage panel, coalesced so a burst of
  // recorded rows costs one query (US-11). The listener set is module-level,
  // so the unsubscribe is the window's lifetime.
  const unsubscribeTokenUsage = onTokenUsageRecorded(() => tokenUsagePanel.scheduleRefresh());
  context.subscriptions.push({ dispose: () => { unsubscribeTokenUsage(); tokenUsagePanel.dispose(); onAccountsChanged = () => {}; quotaOps.dispose(); quotaService.dispose(); } });


  // The resource monitor (leak hunter): one slow-lane sample every 30 s for the
  // window's lifetime, a fast lane only while the Resources panel is visible.
  // Host-agnostic; every host fact is injected. Window-scoped like the usage
  // panel — each window samples independently, and display is scoped to this
  // window's project.
  const worktreeRoots = (): string[] => {
    const manifest = currentManifest();
    if (!manifest) return [];
    const roots = new Set<string>();
    for (const repo of Object.values(manifest.repositories)) {
      roots.add(join(repo.repoPath, '.karst', 'worktrees'));
    }
    return [...roots];
  };
  const resourceMonitorInstance = new ResourceMonitor({
    store: localStore,
    projectId: () => currentProject()?.id,
    worktreeRoots,
    debug: (message) => logger.debug(message),
    logError,
    cpuCoreCount: getCpuCoreCount(),
    docker: NODE_SBX_PROCESS,
    projectRoot: () => cliEntryAndManifest(context).manifestPath ?? undefined,
    // D824 edit 7: this project's remote workspaces as cost-free rows; ssh only, an unconfirmed remote gets no call.
    remoteWorkspaces: () => sampleProjectRemoteWorkspaces(sshRunnerDeps, cliEntryAndManifest(context).manifestPath ?? undefined),
  });
  resourceMonitor = resourceMonitorInstance;
  resourceMonitorInstance.start(); context.subscriptions.push(memoryGuard = bindMemory({ projectId: () => currentProject()?.id, store: localStore, notify: vscodeNotify, manifest: currentManifest, label: (id) => getTicket(localStore, id).key ?? String(id), refresh: (id) => { provider.refresh(); dashboard.pushState(id); }, openSession: (id, opts) => Promise.resolve(vscode.commands.executeCommand('karst.openSession', id, opts)), inventory: () => resourceMonitorInstance.reading().inventory, ownedSessions: () => ownedSessionTickets, stopSandbox: (id) => sandboxLife.stop(id), debug: (m) => logger.debug(m), sweepMs: SUBTASK_AUTOSTART_INTERVAL_MS, })); // host-memory admission queue + pressure warning

  const resourcesDisk = new WorktreeDiskCache();
  // The Servers tab (project-wide control plane): ops + host bindings live in
  // `extension/serversBinding.ts`; the panel re-reads on `serversChanged`.
  // The liveness sweep turns a crashed `running` row into `failed`. It runs while
  // a dashboard or the Resources panel is open, on the Resources poll, and on
  // each monitor reading (`always`), so the status bar shows a crash too.
  const liveness = createLivenessLoop({
    store: localStore, openPanelCount: () => dashboard.openCount(), openResourcesCount: () => resourcesPanel.openCount(),
    refresh: () => serversChanged(), logError,
    info: (m) => logger.info(m), debug: (m) => logger.debug(m),
  });
  const serversBinding = createServersBinding({
    context, store: localStore, notify: vscodeNotify, debug: (m) => logger.debug(m),
    projectId: () => currentProject()?.id, manifest: currentManifest,
    loadManifest: async () => (await resolveManifest((m) => logger.debug(m))) ?? null,
    afterServerChange: () => serversChanged(),
    ...(sandboxB ? { sandbox: sandboxB.deps, userUatWithheld: sandboxB.userUatWithheld } : {}), // AC-32
    stopTicketServers: (id) => (sandboxB ? sandboxB.stopTicket(localStore, id) : stopTicketServers(localStore, id)),
    sweepNow: () => liveness.sweepNow(),
    openTicketLogs: (id) => serverLogsManager.open(id), openSharedLogs: () => serverLogsManager.openShared(),
    openLogs: () => channel.show(),
  });
  const serversChanged = (): void => { provider.refresh(); dashboard.pushAll(); resourcesPanel.refreshServers(); serversBinding.updateStatus(); };
  const resourcesPanel = new ResourcesPanelManager(restoreHosts.track('resourcesHost', makeResourcesPanelHost(context, brandIcon)), {
    monitor: resourceMonitorInstance,
    disk: resourcesDisk,
    worktreePaths: () => {
      const project = currentProject();
      return project ? listWorktreesByProject(localStore, project.id).map((w) => w.path) : [];
    },
    pathContext: () => worktreePathContext(currentManifest(), logger.warn, logger.info),
    // The attributed lane carries only `tickets.id`; resolve it to the key/title
    // the user can match against their board (the id is not a visible label).
    ticketIdentity: (ids) =>
      new Map([...listTicketLifecycle(localStore, ids)].map(([id, t]) => [id, { key: t.key, title: t.title }])),
    scopeLabel: () => {
      const project = currentProject();
      return project ? `Project ${project.name ?? project.slug} · this window` : '';
    },
    // The kill confirmation is HOST-side (UI-R33): the webview posts only a
    // `servers.id`, and a crafted message can never skip this modal.
    confirm: async (message) => {
      const choice = await ask.warn(message, { modal: true }, 'Stop process');
      return choice === 'Stop process';
    },
    baselineDependents: (serverId) => baselineDependentsFor(localStore, serverId),
    servers: serversBinding.host,
    logError,
  });
  context.subscriptions.push(
    { dispose: () => resourceMonitorInstance.dispose() },
    { dispose: () => resourcesPanel.dispose() },
  );

  // The always-on meter. Hidden while there is nothing to say — the one surface
  // the user cannot dismiss must not be permanent noise.
  const resourcesStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 40);
  resourcesStatus.command = 'karst.openResources';
  context.subscriptions.push(resourcesStatus);
  resourceMonitorInstance.onReading((reading) => {
    // Sweep first, so a crash reaches the status bar with no panel open. The
    // sweep repaints through `serversChanged` when a row turned `failed`.
    void liveness.sweepNow({ always: true }).then(() => serversBinding.updateStatus());
    const indicator = buildResourceIndicator(reading);
    if (!indicator) {
      resourcesStatus.hide();
      return;
    }
    resourcesStatus.text = indicator.text;
    resourcesStatus.tooltip = indicator.tooltip;
    resourcesStatus.backgroundColor = indicator.warning
      ? new vscode.ThemeColor('statusBarItem.warningBackground')
      : undefined;
    resourcesStatus.show();
  });

  // One launch in flight per worktree path, per window. A second click during a
  // multi-minute build must not start a second build beside the first.
  const launchingWorktrees = new Set<string>();

  // The feature is a developer convenience, so it ships OFF by default
  // (karst.launchWorktreeDev.enabled) — most projects' worktrees are not karst
  // checkouts and must not be offered a dev-host button. Read LIVE on every
  // use: a settings edit must not need a window reload.
  const launchWorktreeConfig = (): ReturnType<typeof parseLaunchWorktreeConfig> =>
    parseLaunchWorktreeConfig(vscode.workspace.getConfiguration('karst').get('launchWorktreeDev'));

  // The dashboard button's gate, composed host-side: a worktree is launchable
  // when it IS a karst checkout AND the feature is enabled. State building is
  // kept config-free; the composed probe arrives as an injected parameter.
  const launchableCheckout = (path: string): boolean =>
    launchWorktreeConfig().enabled && isKarstCheckout(path);

  /**
   * Build a worktree's karst-extension checkout (`npm run dev:extension` — the
   * same recipe the F5 preLaunchTask runs) and open it in a NEW window as the
   * extension development host. The launch is CLI-driven
   * (`--extensionDevelopmentPath`), so it works from any window: the worktree
   * never has to be the folder this IDE was opened with, which is the whole
   * point — worktrees live in the hidden `.karst/worktrees/` directory the
   * file dialogs never show.
   *
   * The outcome is reported through the progress notification + toasts, never
   * through the caller's ack: a build takes minutes, which is far past the
   * webview watchdog. The dashboard action therefore returns immediately (an
   * "accepted" ack) and this function owns the real result.
   */
  const launchWorktreeDevWindow = async (worktreePath: string): Promise<void> => {
    if (!launchWorktreeConfig().enabled) {
      void toast.warn(
        LAUNCH_WORKTREE_DISABLED,
      );
      return;
    }
    if (launchingWorktrees.has(worktreePath)) {
      void toast.info(`Already building ${worktreePath}. Wait for the build to end.`);
      return;
    }
    launchingWorktrees.add(worktreePath);
    try {
      const outcome = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Building worktree extension (${worktreePath})…`,
          cancellable: true,
        },
        (_progress, token) => {
          // Bridge VS Code's CancellationToken to a standard AbortSignal, the
          // same shape spinTicket uses for its health wait + child processes.
          const ctrl = new AbortController();
          token.onCancellationRequested(() => ctrl.abort());
          return launchWorktreeDev(
            worktreePath,
            launchWorktreeConfig(),
            vscode.env.appRoot,
            process.platform,
            {
              build: async (cwd, signal) => {
                const outcome = await runProcess('npm', ['run', LAUNCH_BUILD_SCRIPT], cwd, {
                  timeoutMs: LAUNCH_BUILD_TIMEOUT_MS,
                  signal,
                });
                if (outcome.kind === 'completed') {
                  return { kind: 'completed', exitCode: outcome.exitCode, output: outcome.output };
                }
                if (outcome.kind === 'aborted') return { kind: 'aborted' };
                return {
                  kind: 'failed',
                  message:
                    outcome.kind === 'spawnFailed'
                      ? outcome.message
                      : `Build timed out after ${LAUNCH_BUILD_TIMEOUT_MS / 60_000} minutes`,
                  output: outcome.output,
                };
              },
              cliExists: (cliPath) => existsSync(cliPath),
              binaryOnPath: (binary) => binaryExists(binary),
              // Detached + ignored stdio: the new window outlives this host, and
              // nothing may read a GUI process's streams.
              spawnWindow: (cliPath, args, cwd) => {
                const child = spawn(cliPath, args, { cwd, detached: true, stdio: 'ignore' });
                child.on('error', (err) => logError('karst: launching dev window failed', err));
                child.unref();
              },
            },
            ctrl.signal,
          );
        },
      );
      if (outcome.kind === 'launched') {
        void toast.info(
          `Launched the worktree extension in a new window (${worktreePath}).`,
        );
      } else if (outcome.kind === 'failed') {
        void toast.error(
          `Karst could not launch the worktree extension (${reasonText(outcome.message)}).`,
        );
      }
      // aborted: the user cancelled — the progress notification is its own report.
    } catch (err) {
      logError('launch worktree extension failed', err);
      void toast.error(
        `Karst could not launch the worktree extension (${reasonText(err)}).`,
      );
    } finally {
      launchingWorktrees.delete(worktreePath);
      provider.refresh();
      dashboard.pushAll();
    }
  };

  // Deferred graph-stop binding (Slice 3 Task 11): the coordinator transport
  // is created later in activate; the Inside Stop action reads it only after
  // activation has fully run, like `runPrSync` and `maybeDrive`.
  let stopGraphRun: ((ticketId: number, graphRunId: number) => Promise<void>) | undefined;

  // T1138: say why a graph-owned launch started nothing; offer Cancel graph.
  const graphOwned = makeGraphOwnedBinding({
    db: () => graphCoordinatorStore?.db,
    transaction: (fn) => runImmediateTransaction(graphCoordinatorStore!.db, fn),
    facts: systemAsyncProcessFacts, killTree, activeRun: activeGraphRunFor,
    label: (id) => toastLabel(id),
    warn: (m, ...a) => ask.warn(m, ...a),
    confirm: async (m, accept) => (await ask.warn(m, { modal: true }, accept)) === accept,
    inform: (m) => void toast.info(m),
    refresh: (id) => { provider.refresh(); dashboard.pushState(id); },
    logError, debug: (m) => logger.debug(m),
    modelChange: makeModelChangeSeams({ db: () => graphCoordinatorStore?.db, transaction: (fn) => runImmediateTransaction(graphCoordinatorStore!.db, fn), manifest: currentManifest, graphConfigOf: (id) => graphApproachConfigFor(id), ticketLaunchFieldsOf: (id) => ticketLaunchFields(getTicket(graphCoordinatorStore!, id)), label: (id) => formatId('ticket', id), warn: (m, ...a) => ask.warn(m, ...a), refresh: (id) => { provider.refresh(); dashboard.pushState(id); }, debug: (m) => logger.debug(m) }),
  });
  let restartGraphRun: ((ticketId: number, graphRunId: number) => Promise<void>) | undefined;

  const serverLogsSeams = makeServerLogsBinding({ store: localStore, ticketKeyOf: (id) => getTicket(localStore, id).key ?? null,
    inventory: () => serversBinding.host.inventory(), writeClipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)) });
  const serverLogsManager = new ServerLogsManager(
    makeServerLogsPanelHost(context, brandIcon),
    new ServerLogsReader((m) => logger.debug(m)),
    (ticketId) => {
      const t = getTicket(localStore, ticketId);
      return `Server Logs — ${tabTitle(compactTicketLabel(t, ticketLabel(t)))}`;
    },
    serverLogsSeams.logServers,
    logError, serverLogsSeams.options,
  );
  context.subscriptions.push(serverLogsManager);

  const storedArtifacts = createStoredArtifactBinding({
    registry: localStore, notify: vscodeNotify, artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts'),
    fallbackProjectId: () => currentProject()?.id, manifest: currentManifest,
  });
  context.subscriptions.push(storedArtifacts);
  const undelivered = createUndeliveredTracker();
  const sessionSeams = (ticketId: number) => ({ isGraphTicket: () => nudgeSurface(localStore.db, ticketId) === 'no-op', nudge: (prompt: string) => sessions.nudge(ticketId, prompt), focus: () => sessions.focusSession(ticketId), open: (seedPrompt: string, seedRepo: string) => launches.open(ticketId, seedPrompt, seedRepo) });
  // @arch:GATE-SNAPSHOT: a ticket's gate set is captured once its worktrees exist and retaken after "Rebase on base".
  const gateSnapshotDeps = { store: localStore, manifest: currentManifest, debug: (m: string) => logger.debug(m) };
  const spinWithGateSnapshot: typeof spinTicket = async (...args) => {
    const result = await spinTicket(...args);
    void takeGateSnapshot(gateSnapshotDeps, args[2], { onlyIfMissing: true });
    return result;
  };
  /** The ship gate deps of a ticket: the auto-deliver and the re-run of the gates a manual Deliver skipped share them (D540). */
  const shipGateDeps = (ticketId: number): ShipGatesDeps => ({
    live: gateLive.sinkFor(ticketId, 'ship', () => dashboard.pushState(ticketId)),
    uat: currentManifest()?.uat, runProcess: sandboxB?.gateProcessFor(ticketId), hostProcess: sandboxB?.hostGateFor(ticketId)?.(), debug: (m: string) => logger.debug(m),
    onOutput: (g: string, c: GateOutputChunk) => gateConsole.append(ticketId, 'ship', g, c),
    gateEnv: (pr: { repo: string }) => { const m = currentManifest(); return { prBody: renderCitationText(listArchCitations(localStore, ticketId)), ...(m ? { baseRef: resolveTicketBaseRef(localStore, ticketId, pr.repo, m) } : {}) }; },
  });
  const ciHost = (ticketId: number): CiHost => ({
    retakeGateSnapshot: async () => { await takeGateSnapshot(gateSnapshotDeps, ticketId); },
    // Nudge the live Implement session, else open one seeded with the CI reason (the driver starts gate stages only).
    handOff: ticketHandOff({ paused: () => getTicket(localStore, ticketId).pausedAt != null, sessionsAvailable: () => guardCapability.known('sessions', ticketId), ...sessionSeams(ticketId) }),
    // T1158: a graph approach's impl runs a graph, so a CI or gate round at ship enters a fix round instead.
    implRunsGraph: () => Boolean(withBuiltInApproaches(currentManifest() ?? emptyManifest()).approaches?.find((a) => a.id === getTicket(localStore, ticketId).approach)?.graph),
    deliver: { tracker: undelivered, shipGates: () => { gateConsole.reset(ticketId, 'ship'); return { deps: shipGateDeps(ticketId), settled: () => gateConsole.flush(ticketId, 'ship') }; }, runShip: () => runShipSaga(ticketId, true, { deliver: true }), blocked: deliverBlockedPrompt((m, ...b) => ask.warn(m, ...b), () => sandboxLife.diff(ticketId)) },
    gh: defaultGhRunnerAsync, git: defaultGitRunner, artifactDir: artifactDirFor(ticketId), sandbox: sandboxLife,
    reprobe: async () => { await runPrSync(true); },
    confirm: async (title, detail, action) => (await ask.warn(title, { modal: true, detail }, action)) === action,
    info: (m) => void toast.info(m), error: (m) => void toast.error(m),
  });
  /** The CI-actions input of a ticket: the auto-deliver and the ship-stage base check share it. */
  const ciInput = (ticketId: number): CiActionsInput => ({
    ...ciHost(ticketId), store: localStore, ticketId, logError, debug: (m) => logger.debug(m),
    drive: () => maybeDrive(ticketId, 'stage-resume'),
    afterServerChange: () => { provider.refresh(); dashboard.pushState(ticketId); showStatusFor(ticketId); },
  });
  let serverLifecycleDeps!: ServerLifecycleDeps;
  const usageLimitParks = createUsageLimitParkBinding({
    store: localStore, notify: vscodeNotify, catalog: () => modelCatalog, manifest: currentManifest, redrive: (id) => maybeDrive(id, 'stage-resume'), refresh: (id) => dashboard.pushState(id),
    quotaResetFor: carriedPick.quotaResetFor,
    withDriverRun: driverLockedRun(driver), // same single-flight lock + Stop signal as a stage run
    adapterFor: (provider, model) => instrument(resolveAdapter(provider), provider),
    assignmentFor: (ticketId, stageKey, provider, model) => processFor(ticketId, stageKey === 'review' ? 'review' : 'uat-tester', { provider, model })?.assignment,
    artifactDirFor: (ticketId) => join(context.globalStorageUri.fsPath, 'artifacts', String(ticketId)), projectId: () => currentProject()?.id, spin: withSandboxSpin(() => sandboxB?.deps, spinWithGateSnapshot, (id) => sandboxLife.syncParentOf(id)), stopServers: (s, id) => (sandboxB ? sandboxB.stopTicket(s, id) : stopTicketServers(s, id)), syncSandbox: (id) => sandboxLife.ensureInSync(id), provisionSandbox: (id, signal) => sandboxB?.provision(id, signal ? { signal } : {}) ?? Promise.resolve({ ok: true as const }), gateProcessFor: (id) => sandboxB?.gateProcessFor(id), hostGateFor: (id) => sandboxB?.hostGateFor(id), // D155/AC-32: a parked re-run boots inside the SANDBOX, sees the sandbox's tree and verifies there — exactly like the stage (never a host stack or host worktree under a sandbox row)
    cwd: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '', debug: (m) => logger.debug(m), contextCommand: buildCliContextPrefix(launchTokens(cliLiteral(context, dbPath))), // same tier-1 pointer as the stage
  });
  const stall = createStallBinding({ store: localStore, git: defaultGitRunner, manifest: currentManifest, processFor: (id) => processFor(id, 'stall-suggestion'), refresh: (id) => { provider.refresh(); dashboard.pushState(id); }, startPlanning: (t, k) => planning.create(t, k), debug: (m) => logger.debug(m) }); // T1001
  // One workspace preference for every dashboard tab, kept like the terminal binding (workspaceState).
  const readDashboardLayout = (): DashboardLayout => resolveDashboardLayout(context.workspaceState.get(DASHBOARD_LAYOUT_KEY));
  const setDashboardLayout = async (layout: DashboardLayout): Promise<void> => {
    await context.workspaceState.update(DASHBOARD_LAYOUT_KEY, layout);
    dashboard.pushLayout();
  };
  /** The gates in flight (running or waiting for a slot), written by the drivers, read by each dashboard snapshot. */
  const gateLive = new LiveGateRegistry();
  const dashboard: DashboardManager = new DashboardManager(
    localStore,
    restoreHosts.track('dashboardHost', makeDashboardPanelHost(context, brandIcon, (m) => logger.warn(m), logger, readDashboardLayout)),
    (ticketId) => {
      // A ticket already parked at upgrade, or opened before its suggestion ended, generates it now.
      void stall.service.ensure(ticketId);
      return makeDashboardActions(
        localStore,
        ticketId,
        () => ticketForm.openEdit(ticketId),
        () => {
          provider.refresh();
          dashboard.pushState(ticketId);
          // Same sweep the tab icon rides on — the status text must not lag it.
          showStatusFor(ticketId);
          serversChanged();
        },
        logError,
        guardCapability,
        currentManifest,
        (ticketId) => prDescriptionProcess(ticketId),
        () => {
          closeTerminalsOnTicketCompleted(currentManifest, (id) => closeTicketTerminals(id, 'ticket-completed'), logger, logError, ticketId);
          void maybeStopServersOnDone(serverLifecycleDeps, ticketId);
          return pushDoneStatus(ticketId, true);
        },
        // Live Ship rides the generic inside-progress union (Finding 12): the
        // manager has no ship-specific progress channel any more.
        (event) => dashboard.postInsideProgress(ticketId, event),
        // Same deferred-reference pattern as `runPrSync` below: `runShipSaga`
        // is declared with the activation sweep, read only once a panel is open
        // (or the sweep fires). The click asks for the status-push warning
        // toast; the sweep's own call logs instead.
        (id, warn, opts) => runShipSaga(id, warn ?? true, opts),
        // The inside-action seam: the panel posts only an opaque id; the
        // manager resolves it through the ticket's CURRENT snapshot registry
        // and dispatches the stored host-only target.
        (actionId) => dashboard.dispatchInsideAction(ticketId, actionId),
        // A live session already owns the worktrees: nudge it and reveal the
        // terminal so the user sees the agent take the job. With none open,
        // launch one seeded with the brief instead of the ticket's own context.
        // A graph ticket is never nudged from here: the graph coordinator owns
        // its sessions (entry-point matrix, Slice 3 Task 7).
        (brief, repo) => { if (!sessionSeams(ticketId).isGraphTicket()) conflictDelivery(ticketId, brief, repo); },
        () => {
          // Manifest-gated (`diffsInSourceControl`, OFF by default): the ticket's
          // changed files render in the IDE's Source Control view instead of the
          // changes panel. Clicking a file opens the same diff either way.
          if ((currentManifest() ?? emptyManifest()).diffsInSourceControl === true) {
            void ticketScm.show(ticketId);
            return;
          }
          changes.open(ticketId);
        },
        (provider, model, effort) => void switchAgentSession(ticketId, provider, model, effort),
        () => binder.toggle(),
        setDashboardLayout,
        // Declared below with the sweep it forces (like `binder`, the two are
        // mutually referential); read only when a panel is actually open, which
        // is long after activation has run.
        () => runPrSync(true),
        () => dashboard.refreshShipPreview(ticketId),
        // Same deferred-reference pattern as `runPrSync` above: `maybeDrive` is
        // declared further down `activate`, read only once a panel is open.
        (id) => maybeDrive(id, 'stage-resume'),
        (path) => void launchWorktreeDevWindow(path),
        () => launchWorktreeConfig(),
        (graphRunId) => graphRecoveryDeps(graphRunId),
        (launch) => void launchReplanPlannerHost(launch),
        (launch) => void launchBootstrapRelaunchHost(launch),
        // The stage key arrives from the webview; the manager resolves the read
        // through the injected reader and posts the answer to this ticket's
        // panel (the postInsideProgress pattern).
        (stage) => dashboard.requestStageLog(ticketId, stage),
        // The process id arrives from the webview; the manager resolves the
        // persisted console tail and posts the answer to this ticket's panel.
        (processId) => dashboard.requestAgentLog(ticketId, processId),
        // Combined server logs: read all server log files and start polling.
        () => dashboard.requestServerLogs(ticketId),
        () => dashboard.closeServerLogs(ticketId),
        (message) => logger.debug(message),
        storedArtifacts.forTicket(ticketId, () => dashboard.pushState(ticketId)),
        ciHost(ticketId),
        usageLimitParks.forTicket(ticketId),
        { bindings: () => sandboxB, life: () => sandboxLife },
        driver,
        stall.hostFor(ticketId),
        (id, repo) => aheadFor(undelivered.get(id), repo),
        // The header's `P<n>` link opens the planning session through the same
        // ops the sidebar binds (`plan-open` / `plan-artifacts`, T1400).
        planning,
      );
    },
    () => worktreePathContext(currentManifest(), logger.warn, logger.info),
    () => currentManifest()?.ticketLabelTemplate,
    // Live ticketing config so the dashboard links to the source board (§ C3).
    () => currentManifest()?.ticketing,
    logError,
    // Resolve an approach id → its workflow phase names for the read-only
    // impl-stage breakdown (§ impl sub-stages). Missing package/dir → no
    // breakdown, never a throw.
    (approachId) => {
      if (!approachId) return [];
      try {
        const pkg = readApproachPackage(approachesDirOrThrow(), approachId);
        return pkg?.workflow?.map((p) => p.name) ?? [];
      } catch {
        return [];
      }
    },
    tabIconFor,
    // Runnability comes from the live manifest. Report false ONLY when the
    // manifest positively says this repo has no service; an unresolved manifest
    // or an unknown name answers true, so the dashboard degrades to offering the
    // button rather than hiding one that would have worked.
    (repo) => {
      const def = currentManifest()?.repositories[repo];
      return def === undefined || isRunnable(def);
    },
    // Live manifest agent core, so the Now line's verb resolves the same
    // provider openSession will launch with (a Continue it can't honor would
    // just flash a terminal that exits on a foreign `--resume`).
    () => currentManifest()?.agentProvider,
    {
      enabled: () => binder.enabled(),
      layout: readDashboardLayout,
      onDidActivate: (ticketId, active) => binder.onDashboardActivated(ticketId, active),
    },
    () => ({
      defaultModel: currentManifest()?.defaultModel ?? null,
      defaultEffort: currentManifest()?.defaultEffort ?? null,
      liveRunUsage: liveHeadless.read,
      modelCatalog, agentBackends: currentManifest()?.agentBackends, agentSandbox: currentManifest()?.agentSandbox, remotes: currentManifest()?.remotes, remoteTrust: (name, def) => isRemoteTrusted(readRemoteTrust(storageDir, (m) => logger.warn(m)), name, def), sandboxRewritten: (id) => sandboxLife.isRewritten(id), sandboxShell: (id) => sandboxLife.shellAvailability(id), forgetRemote: (id) => sandboxLife.forgetAvailability(id), undelivered: (id) => undelivered.get(id),
    }),
    (worktrees, signal) => loadWorktreeStats(worktrees, defaultGitRunner, logError, signal),
    // The rail's retry meter must draw the budget the driver will actually
    // spend, so it resolves through the SAME rule fixResumeDecision uses.
    (gate) =>
      capForGate(
        gate,
        currentManifest()?.uat?.maxFixAttempts,
        currentManifest()?.review?.maxFixAttempts,
      ),
    // Resolve a ticket's togglable gate names for the Gates panel. Reads the
    // SAME live manifest getter `DriveTicketDeps.manifest` is bound to, so a
    // mid-run `karst.yml` edit and a mid-run gate toggle are honored on
    // identical terms.
    buildGateOptionsLoader({ store: localStore, manifest: currentManifest }),
    // The inside-action host: vscode bindings for the containment-checked
    // dispatches (the panel already proved ownership + containment).
    makeInsideActionHost(localStore, {
      // Open reveals a LIVE graph session's terminal — it never spawns one.
      // The dispatch proved the run row belongs to the ticket; a session that
      // died since the snapshot simply has no terminal to reveal.
      graphOpenSession: (ticketId, session) => {
        const tr = graphTransport;
        const live = tr?.sessionFor(ticketId, session.runId);
        live?.terminal?.show(true);
      },
      // Declared here with the coordinator wiring it forces (like
      // `runPrSync`): bound later in activate, read only once a panel is open.
      graphStop: (ticketId, graphRunId) => {
        const handler = stopGraphRun;
        if (handler) void handler(ticketId, graphRunId);
      },
      // H2: the deliberate exit from a Stop-drained run — the same deferred
      // binding shape as Stop, because it is the same coordinator seam.
      graphRestart: (ticketId, graphRunId) => {
        const handler = restartGraphRun;
        if (handler) void handler(ticketId, graphRunId);
      },
      // Discard an ambiguous node run (Slice 4 Task 4) — the named exit for a
      // process whose fate cannot be proven. The coordinator's OWN connection
      // runs the one transaction (a contended BEGIN IMMEDIATE must abort, not
      // wait), then the dashboard and sidebar refresh so the discarded row is
      // gone from the view. A second window's discard is an idempotent no-op.
      graphDiscardNode: (ticketId, nodeRunId) => {
        const gs = graphCoordinatorStore;
        if (!gs) return;
        try {
          const result = discardUnknownProcess(
            {
              db: gs.db,
              transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
              now: () => new Date().toISOString(),
              debug: (message) => logger.debug(message),
              cleanupNodeWorkspace: (input) =>
                cleanupTerminalNodeWorkspace(
                  {
                    store: gs,
                    transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
                    debug: (message) => logger.debug(message),
                  },
                  input,
                ),
            },
            { nodeRunId },
          );
          if (result.discarded) {
            void toast.info(
              `${toastLabel(ticketId)}: Karst discarded an unknown process.` +
                (result.graphBlockedWith ? ' The graph is blocked. Resume or replan the graph to continue.' : ''),
            );
          }
          provider.refresh();
          dashboard.pushState(ticketId);
        } catch (err) {
          logError(`karst: graph discard failed for ticket ${ticketId}`, err);
        }
      },
      // Slice 6 Task 4: open the override editor for an editable agent node
      // BEFORE claiming. The dispatch proved the run row belongs to the ticket
      // and the projection minted the control only on a status the store's
      // claim gate still accepts a write for — so this surface can never reach
      // a frozen launch. The per-node override editor (profile/provider/model/
      // effort/prompt, `writeNodeOverride`/`clearNodeOverride` in
      // store/graph/nodeRuns.ts) has no dedicated UI yet; the callback is the
      // deep-link stub that will open it, and it reports the intended target
      // until then. The write itself stays behind the store's claim gate.
      graphEditOverride: (ticketId, nodeRunId) => {
        void toast.info(
          `${toastLabel(ticketId)}: editing the overrides of a node is not available yet.`,
        );
      },
      graphEditWorkspaceDeps: (_ticketId, graphRunId) =>
        void openWorkspaceDepsEditor(
          {
            vscode,
            manifestPath: manifestPathOrThrow,
            notify: { info: (m) => void toast.info(m), warn: (m) => void toast.warn(m), error: async (m) => void (await toast.error(m)) },
          },
          graphRunById(localStore.db, graphRunId)?.blocked_reason ?? '',
        ),
    },
    // Reveal (never launch) the ticket's own interactive session — the same
    // reveal-or-adopt path `nudge` uses, so a reload that emptied this
    // window's session bookkeeping still finds the still-running agent.
    (ticketId) => void sessions.revealSession(ticketId),
    (graphRunId) => graphRecoveryDeps(graphRunId),
    (launch) => void launchReplanPlannerHost(launch),
    (launch) => void launchBootstrapRelaunchHost(launch),
    (ticketId, graphRunId) => onGraphRecovered(ticketId, graphRunId),
    async (ticketId, repo) => {
      if (!(await guardCapability('ship'))) return;
      void runShipSaga(ticketId, true, { repos: [repo] }).catch((e) => {
        if (e instanceof ShipDrainingError) {
          void toast.info(e.message);
          return;
        }
        logError('karst: per-repo ship retry failed', e);
        provider.refresh();
        dashboard.pushState(ticketId);
      });
    },
  ),
  // Live manifest getter, so the inside views resolve the REAL service names
  // and process assignments (panel.ts is manifest-free by contract).
  () => currentManifest(),
    // The Launch Dev gate, composed from the feature's live config: hidden
    // (and refused) unless karst.launchWorktreeDev.enabled is true AND the
    // worktree is a karst checkout.
    launchableCheckout,
    // Reports the panel's raw activation (including losing it, and including
    // dispose-while-focused) so the sidebar can highlight this ticket's row.
    (ticketId, active) => activeTicket.set(ticketId, active),
    // The graph Inside projection (Slice 3 Task 11): a pure read over rows
    // the coordinator keeps current, keyed by ticket. Null for a ticket with
    // no graph run — the projection is inert.
    (ticketId) =>
      buildGraphInsideInput(
        {
          store: localStore,
          manifest: () => currentManifest(),
          liveSessions: () => graphTransport?.sessions() ?? [],
          depsWarningOf: (graphRunId) => graphDeps.warningOf(graphRunId),
          now: () => new Date().toISOString(),
          debug: (m) => logger.debug(m),
        },
        ticketId,
      ),
    // The terminal view's log source: resolve the stage row's recorded
    // artifactPath and read it bounded (the webview names only a stage key).
    (ticketId, stage) =>
      readStageLog(localStore, ticketId, stage, (path) => readFileSync(path, 'utf8'), (m) =>
        logger.debug(m),
      ),
    // The terminal view's AGENT console source: the persisted tail file the
    // gate-lane AI process wrote during its run (the webview names only a
    // process id). Reads through the same bounded AgentConsole the driver
    // streamed into, so a post-run console shows exactly what ran.
    (ticketId, processId) => agentConsole.readLog(ticketId, processId),
    // The base-branch combobox's candidates (§ per-repo base branch — live
    // change), same lister the ticket-form picker uses (Task 8) — never a
    // closed vocabulary, and never throws (the lister swallows git failures).
    (repoPath) => listBaseBranchCandidates(defaultGitRunner, repoPath),
    // The combined server logs reader: reads server log files from disk and
    // streams live updates via polling.
    new ServerLogsReader((m) => logger.debug(m)),
    // "Open in Window": reveal or mint this ticket's standalone panel.
    (ticketId) => serverLogsManager.open(ticketId),
    logger,
    buildBaselineRowsLoader({ store: localStore, manifest: currentManifest, storageRoot: baselineReviewRoot(context.globalStorageUri.fsPath) }),
    storedArtifacts.load,
    makeShipPreviewLoader(localStore, currentManifest, defaultGitRunner, defaultGhRunnerAsync),
    (id) => {
      const uat = gateLive.snapshot(id, 'uat');
      const review = gateLive.snapshot(id, 'review');
      const ship = gateLive.snapshot(id, 'ship');
      return { ...(uat ? { uat } : {}), ...(review ? { review } : {}), ...(ship ? { ship } : {}) };
    },
    (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
  );
  serverLifecycleDeps = {
    store: localStore, manifest: currentManifest,
    stopServers: (s, id) => (sandboxB ? sandboxB.stopTicket(s, id) : stopTicketServers(s, id)),
    notify: vscodeNotify, writeManifest, manifestPath: () => manifestPathOrThrow(), logError,
    afterServerChange: () => serversChanged(),
  };
  liveness.start();
  context.subscriptions.push(liveness, vscode.window.onDidChangeWindowState((s) => { if (s.focused) void liveness.sweepNow(); }));

  // A karst.yml edit made OUTSIDE karst (hand edit in the editor, a teammate's
  // commit, `git checkout`) must reach an in-progress ticket without a session
  // restart. It already would if the cache were fresh: `driveTicket` reads the
  // manifest via the `currentManifest` getter (never a snapshot), so a gate
  // re-run picks up whatever `reloadManifest` last cleared. What was missing is
  // anything calling `reloadManifest` for a change karst did not make itself —
  // the settings-save and ticket-form paths only cover writes karst performs.
  //
  // The watch is anchored on the RESOLVED path (`manifestPathOrThrow`, the same
  // one rule every other reader goes through), never on the raw setting: the
  // shipped default is './.karst/karst.yml' and a glob does not normalize that
  // leading './', so a pattern built from the raw string matches nothing and the
  // watcher silently never fires. `manifestWatchTarget` reduces it to a bare
  // filename for exactly that reason, and is where the case is pinned.
  //
  // Registered here rather than beside `reloadManifest` because the refresh
  // needs `dashboard`: the sidebar alone would leave an open panel showing gates
  // the manifest no longer declares. `karst.manifestPath` is read once, at
  // activation — repointing it needs a window reload, like the other settings
  // this file reads at startup.
  try {
    const target = manifestWatchTarget(manifestPathOrThrow());
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(target.dir), target.base),
    );
    const onManifestFileChanged = (): void => {
      reloadManifest();
      provider.refresh();
      dashboard.pushAll();
    };
    watcher.onDidChange(onManifestFileChanged);
    watcher.onDidCreate(onManifestFileChanged);
    watcher.onDidDelete(onManifestFileChanged);
    context.subscriptions.push(watcher);
  } catch {
    // No workspace folder: there is no manifest to watch, and every other
    // manifest reader already degrades the same way rather than failing
    // activation.
  }

  binder = new TerminalDashboardBinder({
    isEnabled: () => context.workspaceState.get<boolean>(BIND_TERMINAL_KEY) === true,
    persist: (enabled) => void context.workspaceState.update(BIND_TERMINAL_KEY, enabled),
    // Open-or-reveal: a dashboard is a read-only view of the store, so the
    // terminal click can materialize one. `preserveFocus` keeps the caret in the
    // shell the user is typing into — and keeps the panel from going ACTIVE,
    // which is what stops the two listeners revealing each other in a circle.
    revealDashboard: (ticketId) => dashboard.openDashboard(ticketId, { preserveFocus: true }),
    // Reveal only. Never `karst.openSession`: that launches an agent, and
    // clicking a tab must not spend tokens or move the ticket.
    revealTerminal: (ticketId) => sessions.focusSession(ticketId, true),
    broadcast: () => dashboard.pushBind(),
  });

  context.subscriptions.push(
    // Every terminal in the window raises this, karst's or not; the ticket comes
    // from the launch env, or — after a reload has stripped it — from the pid
    // this window recorded, and a terminal with neither resolves to undefined.
    vscode.window.onDidChangeActiveTerminal((terminal) =>
      binder.onTerminalActivated(
        terminal ? terminalIdentity.identify(terminal)?.ticketId : undefined,
      ),
    ),
  );

  // The live verbose channel (§ naming/status): whatever a tab or terminal
  // abbreviates to a color, this states in words for the ticket the user last
  // touched. Blocked (`red`) also takes the warning background — a blocker is
  // never signalled by color alone.
  const sbItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  context.subscriptions.push(sbItem);
  const statusBar = new StatusBarManager({
    set: (text, warning, command) => {
      sbItem.text = text;
      sbItem.backgroundColor = warning
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      sbItem.command = { command: command.id, title: 'Open dashboard', arguments: [command.arg] };
      sbItem.show();
    },
    hide: () => sbItem.hide(),
  });

  /** Re-render the status bar for a ticket; a missing ticket hides the item. */
  const showStatusFor = (ticketId: number): void => {
    try {
      const t = getTicket(localStore, ticketId);
      statusBar.render({
        ticketId,
        // The bar formats the ref once (SB-4); the caller passes the raw key.
        key: t.key ?? '',
        stage: t.stageCurrent ?? 'none',
        glyph: ticketGlyph(t),
      });
    } catch (err) {
      logError('karst: status bar render failed', err);
      statusBar.render(null);
    }
  };

  // The needs-you channel, and the reason the activity-bar logo carries state at
  // all: this must reach the user with the Karst panel CLOSED. Priority 50 sits
  // between the deps item (0) and the focused-ticket item (100); for
  // StatusBarAlignment.Left, HIGHER priority renders further LEFT, so the bar
  // reads left to right as: where you are (100) → what needs you (50) → tools
  // broken (0).
  const attnItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  attnItem.command = 'karst.showAttention';
  context.subscriptions.push(attnItem);
  const attention = new AttentionManager({
    setStatus: (text, tooltip, warning) => {
      attnItem.text = text;
      attnItem.tooltip = tooltip;
      attnItem.backgroundColor = warning
        ? new vscode.ThemeColor('statusBarItem.warningBackground')
        : undefined;
      attnItem.show();
    },
    hideStatus: () => attnItem.hide(),
    setBadge: (value, tooltip) => sidebarBadge.set(value, tooltip),
    clearBadge: () => sidebarBadge.clear(),
  });

  /**
   * The tickets needing this window's user. SCOPED: the store lives in global
   * storage and every IDE window shares it, so an unscoped read would badge this
   * window with another project's waiting tickets. When no project is bound
   * (no workspace folder, or `bindProject` threw) there is no scope to read
   * safely, so this returns empty rather than issuing an unscoped query.
   */
  const currentAttention = (): AttentionItem[] => {
    const projectId = currentProject()?.id;
    return projectId === undefined ? [] : attentionItems(listTickets(localStore, { projectId }));
  };

  /** Repaint both surfaces. Never throws: a failed repaint must not break the
   * sidebar push that just succeeded, and a store closed during shutdown reads
   * as "nothing needs you" rather than an error. The fallback render is itself
   * guarded — `attention.render([])` touches vscode objects and can throw too
   * (e.g. mid-teardown), and that must not escape either. */
  const refreshAttention = (): void => {
    try {
      attention.render(currentAttention());
    } catch (err) {
      logError('karst: attention refresh failed', err);
      try {
        attention.render([]);
      } catch (fallbackErr) {
        logError('karst: attention fallback render failed', fallbackErr);
      }
    }
  };

  // Coalesce bursts of `provider.onRefresh` — every live agent's PostToolUse
  // hook lands here via `provider.refresh()`, and `refreshAttention` is a full
  // ticket scan. CLAUDE.md bans blocking the extension host, so a scan per hook
  // POST is out; collapse everything within a tick into one repaint instead.
  // The timer is disposed on deactivation so a pending repaint never fires
  // after teardown, and the leading call below runs inline (unscheduled) so
  // first paint isn't delayed by a tick.
  let attentionRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleAttentionRefresh = (): void => {
    if (attentionRefreshTimer !== undefined) return;
    attentionRefreshTimer = setTimeout(() => {
      attentionRefreshTimer = undefined;
      refreshAttention();
    }, 0);
  };
  context.subscriptions.push({
    dispose: () => {
      if (attentionRefreshTimer !== undefined) clearTimeout(attentionRefreshTimer);
    },
  });

  provider.onRefresh(scheduleAttentionRefresh);
  refreshAttention();

  // Where the auto-driver persists its gate-run evidence (§11/§12), mirroring
  // the per-ticket layout the runners themselves expect.
  const artifactDirFor = (ticketId: number): string =>
    join(context.globalStorageUri.fsPath, 'artifacts', String(ticketId));

  // The graph byte subtree root for THIS window's project: `<globalStorage>/
  // graph/<projectSlug>`, the parent every ticket's subtree hangs under
  // (Decision 15). Undefined when the project is unbound — the retention sweep
  // covers whatever a delete with no project cannot name.
  const graphBytesRootFor = (): string | undefined => {
    const project = currentProject();
    return project ? join(context.globalStorageUri.fsPath, 'graph', project.slug) : undefined;
  };
  const lifecycleDeps: LifecycleOpsDeps = {
    store: localStore, removeSandboxes: (id) => sandboxLife.beforeArchive(id),
    notify,
    log: { debug: (m) => logger.debug(m), warn: (m) => logger.warn(m) },
    confirm: async (message, confirmLabel) => {
      const choice = await ask.warn(message, { modal: true }, confirmLabel);
      return choice === confirmLabel;
    },
    deleteDeps: {
      closePanel: (id) => ticketForm.closeTicket(id),
      reap: (id) => reapAttachments(context.globalStorageUri.fsPath, id),
      // Removal releases each worktree's ports as it comes down; the range only
      // feeds `allocate`, which permanent delete never calls, so the fallback
      // manifest is a safe stand-in when no project manifest is loaded.
      get allocator() {
        return makePortAllocator(localStore, (currentManifest() ?? emptyManifest()).portRange);
      },
      get graphBytesRoot() { return graphBytesRootFor(); },
      artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts'),
    },
    artifacts: {
      mirrorGraph: artifactCapture.service.mirrorGraph,
      sweepWorktree: (wt) => artifactCapture.beforeRemove({ ...wt, branch: '' }),
      purge: artifactCapture.service.purge,
    },
    openEdit: (id) => ticketForm.openEdit(id),
    refresh: () => provider.refresh(),
    reloadManifest: async () => {
      const manifest = await resolveManifest(logger.info);
      if (manifest) manifests.set(manifest, manifestPathOrThrow());
    },
    projectId: () => currentProject()?.id,
    labelTemplate: () => currentManifest()?.ticketLabelTemplate,
    git: defaultGitRunner,
    gh: defaultGhRunnerAsync,
    manifest: () => currentManifest(),
    syncSubtask: makeSubtaskSync({
      store: localStore,
      ticketing: () => currentManifest()?.ticketing,
      makeProvider: (t) => makeTicketingProvider(t, fetch, makeTokenProvider(context)),
      onSourceRefBound,
      debug: (m) => logger.debug(m),
    }),
  };

  // The gate-lane AI processes' console sink (Task 13): the UAT Tester and the
  // Review findings lane stream their headless CLI output here — bounded and
  // sanitized, the retained tail persisted to the ticket's artifact dir (so it
  // survives a host restart and is readable after the run), and each chunk
  // pushed to an OPEN dashboard panel's terminal view in real time. `dashboard`
  // is declared above; `readFileSync`/`appendFileSync`/`mkdirSync` are the
  // host's fs bindings (this file is the vscode seam).
  const agentConsole = new AgentConsole({
    dirFor: artifactDirFor,
    readFile: (path) => readFileSync(path, 'utf8'),
    appendFile: (path, text) => appendFileSync(path, text),
    mkdir: (path) => mkdirSync(path, { recursive: true }),
    onOutput: (ticketId, processId, text) =>
      dashboard.postAgentOutput(ticketId, processId, text),
    debug: (message) => logger.debug(message),
  });

  // The DETERMINISTIC gate lane's console sink: each chunk of a running gate's
  // output is sanitized here and pushed to an OPEN dashboard panel's stage
  // console, so gate execution is visible while it runs. Not a persister — the
  // stage artifact stays the durable record the post-run console reads.
  const gateConsole = new GateConsole({
    onOutput: (ticketId, stage, text) => dashboard.postStageOutput(ticketId, stage, text),
    debug: (message) => logger.debug(message),
  });

  // Auto-run the deterministic uat/review gates for a ticket after the
  // impl/fix marker (or a prior gate) leaves it at a gate boundary. Single-flight
  // via `driver.begin`/`end`; never authors a transition itself — `runUat`/
  // `runReview` own that (single-writer preserved). Everything below the host
  // seam lives in `workflow/driveTicket.ts`, which imports no vscode and is
  // therefore the only version of this logic under test.
  async function driveTicket(ticketId: number): Promise<void> {
    if (refuseForeignProjectTicket(localStore, ticketId, currentProject()?.id, 'drive', (m) => logger.info(m)) || !driver.begin(ticketId)) return; // a run is already in flight
    logger.info(`stage driver: begin ticket ${ticketId}`);
    // A new run's first gate re-announces itself in the console, rather than
    // continuing under the previous run's last gate header.
    gateConsole.resetTicket(ticketId);
    let outcome: Awaited<ReturnType<typeof driveTicketRun>> | null = null;
    try {
      outcome = await driveTicketRun(
        {
          store: localStore,
          manifest: currentManifest, hostContext: () => `manifest ${cliEntryAndManifest(context).manifestPath ?? 'unknown'}, project ${currentProject()?.slug ?? 'unknown'}`,
          artifactDirFor,
          // Only a fallback: with a manifest, runUat plans its own multi-repository
          // targets and this path is not what decides where gates run.
          worktreeFor: (id) => listWorktreesByTicket(localStore, id)[0]?.path ?? null,
          onProgress: (id, stage, status) => {
            logger.info(`stage driver: ticket ${id} ${stage} → ${status}`);
            provider.refresh();
            dashboard.pushState(id);
          },
          // Live inside operation events (Task 13/14): a same-tick overlay
          // between full snapshots — the driver's own onGateComplete pushes a
          // snapshot right after, which supersedes it. No-op when the panel
          // is closed; validated again at the panel boundary.
          onInsideProgress: (event) => dashboard.postInsideProgress(ticketId, event),
          gateLive,
          // Live output from the gate-lane AI processes (the UAT Tester and the
          // Review findings lane): bounded + sanitized by the AgentConsole, the
          // retained tail persisted to the ticket's artifact dir, and each
          // chunk pushed to an OPEN panel's terminal view in real time. The
          // console tail is readable after the run through the same sink.
          onAgentOutput: (id, processId, chunk) => agentConsole.append(id, processId, chunk),
          // Live output from the deterministic gates of the uat/review stages:
          // sanitized by the GateConsole and pushed to an OPEN panel's stage
          // console as it arrives.
          onGateOutput: (id, stage, gateName, chunk) =>
            gateConsole.append(id, stage, gateName, chunk),
          // Gate processes join the live-pid registry for their lifetime (every outcome).
          onGateSpawned: (id, gateName, pid, gateCwd) =>
            gateRuns.spawned({ ticketId: id, gateName, pid, cwd: gateCwd }, () =>
              resourceMonitor?.registerPid({ pid, kind: 'gate', ticketId: id, label: gateName })),
          shouldContinue: () => driver.shouldContinue(ticketId),
          isDraining: () => drain.isDraining(),
          holdForDrain: (id) => drain.hold(id),
          trackRun: (run) => drain.track(run),
          // Sub-task integration seam (NDL-75): the parent's next drive absorbs
          // any landed sub-task's work before a boundary or gate runner runs —
          // the deferred half of landing a sub-task while the parent was busy.
          // A park returned here stops the driver before it runs a gate.
          integrateSubtasks: (id) =>
            integrateAndReleaseParent(localStore, id, defaultGitRunner, (message) =>
              logger.debug(message),
            ),
          // Stop, as a signal rather than a between-stages poll: `requestStop`
          // aborts this, and the abort reaches the gate child already running.
          signal: driver.signalFor(ticketId),
          resumeFix: (id, gate, attempts, roundId, process) =>
            snapshotThenResume(localStore, id, process === null ? null : roundId, defaultGitRunner,
              cliEntryAndManifest(context).manifestPath ?? null,
              (err) => logError(`karst: fix-round HEAD snapshot for ticket ${id} failed`, err),
              () => void resumeFixSessionOnce(id, gate, attempts, roundId, process)
                .catch((err) => logError(`karst: resuming the fix session for ticket ${id} failed`, err))),
          // Reveals the ticket's Changes panel (`TicketChangesManager`,
          // already wired above) — it does NOT itself call `openTicketDiff`/
          // `vscode.diff`; that only fires once the human clicks a file row
          // inside the panel. That distinction is deliberate: `vscode.diff`
          // compares exactly two documents, `openTicketDiff` is scoped to one
          // file at a time, and a review's affected set is an unbounded list
          // of changed files across N targets — auto-opening a diff editor
          // per file per target would fling open an unbounded, unprompted
          // stack of tabs with no way for the user to decline. The Changes
          // panel is the surface this codebase already has for presenting a
          // ticket's full change set to a human without doing that, and
          // reaching a specific file's real diff from it is one click away.
          // the persisted 'changes' evidence is worded to match this exactly
          // — "changes panel opened", never "diff
          // opened". The panel aggregates every worktree for a ticket, so
          // revealing it by ticket id covers every affected target review
          // calls this for; `cwd` names nothing further to open.
          openDiff: (id) => changes.open(id),
          // The Tester, Review and Fix AI processes (Task 8/Task 3): resolved
          // per ticket as an identity snapshot + the instrumented adapter,
          // exactly once per driver run. The callbacks return
          // `DriveProcessBundle | null` Natively — a role configured
          // `enabled: false` resolves to null and the driver omits the
          // process: nothing is created or instrumented for the disabled role,
          // and the Fix seam performs no launch or nudge.
          uatTester: (id, override) => processFor(id, 'uat-tester', override),
          // The loaded model catalog (replaced when the feed arrives), read by
          // the UAT baseline pre-check for the Tester model's image capability
          // (@arch:BASELINE-PRECHECK). Passed as a function so the pre-check
          // always sees the catalog in force at run time.
          catalog: () => modelCatalog,
          reviewProcess: (id, override) => processFor(id, 'review', override),
          laneProvider: carriedPick.laneProvider,
          carryActivity: carriedPick.carryActivity,
          reviewArtifacts: makeReviewArtifactsBinding({
            registry: localStore,
            storageDir,
            artifactsRoot: join(context.globalStorageUri.fsPath, 'artifacts'),
            manifest: currentManifest,
            manifestPath: () => cliEntryAndManifest(context).manifestPath,
            fallbackProjectId: () => currentProject()?.id,
          }),
          fixProcess,
          runVerifier: runProcess, syncSandbox: (id) => sandboxLife.ensureInSync(id), provisionSandbox: (id, signal) => sandboxB?.provision(id, signal ? { signal } : {}) ?? Promise.resolve({ ok: true as const }), gateProcessFor: (id) => sandboxB?.gateProcessFor(id), hostGateFor: (id) => sandboxB?.hostGateFor(id), spin: withSandboxSpin(() => sandboxB?.deps, spinWithGateSnapshot, (id) => sandboxLife.syncParentOf(id)), stopServers: (s, id) => (sandboxB ? sandboxB.stopTicket(s, id) : stopTicketServers(s, id)), userUat: sandboxB?.userUat, preBriefRerun: preBriefRerunFor({ ...gateRerunDeps, drain }), // AC-32; D589 pre-brief re-run
          // Prompt 17: the SAME composed `karst context` prefix the generated
          // `/karst:<id>` command's loader step runs, threaded into the UAT
          // Tester's tier-1 pointer line — one command, named once.
          contextCommand: buildCliContextPrefix(launchTokens(cliLiteral(context, dbPath))),
          log: (message) => logger.info(message),
          // Verbose decision-point lines (manifest `debug` flag): gated inside
          // the logger, so this binding is a no-op unless debug is on. Surfaces
          // only in the Karst output channel — see Debug Logging Rules.
          debug: (message) => logger.debug(message),
          // Findings-lane boundary diagnostics (a failed AI call, garbage
          // output, an untrustworthy `file`) — routed to `Logger.warn` so
          // they read as warnings in the output channel rather than as
          // routine `info` progress lines or (absent this) the invisible
          // extension-host console.
          warn: (message) => logger.warn(message),
          onTicketDone: (id) => {
            void subtaskAutostart.sweep();
            void maybeStopServersOnDone(serverLifecycleDeps, id ?? ticketId);
          },
        },
        ticketId,
      );
    } catch (e) {
      logError('stage driver failed', e);
      parkGateOnDriverFailure(localStore, ticketId, e, logError);
    } finally {
      gateConsole.flushTicket(ticketId);
      driver.end(ticketId);
      provider.refresh();
      dashboard.pushState(ticketId);
      // A ticket that parked as review-stalled gets its written suggestion now (T1001).
      void stall.service.ensure(ticketId);
    }
    // After a CI round the PRs already exist: the ship boundary needs no click (T1095, @arch:AP-06).
    void reshipAtShipConfirm(outcome, {
      store: localStore, ticketId, key: formatId('ticket', ticketId), config: () => currentManifest()?.autopilot,
      controls: () => autopilot.controlsTicket(ticketId), projectId: () => currentProject()?.id,
      preview: () => makeShipPreviewLoader(localStore, currentManifest, defaultGitRunner, defaultGhRunnerAsync)(ticketId),
      ship: (o) => runShipSaga(ticketId, false, o), drain, debug: (m) => logger.debug(m), warn: (m) => logger.warn(m), error: logError,
    });
  }

  // A failed gate parks the ticket at `fix` with nothing running: karst never
  // calls `runFix`, and the driver stops at fix because a fix needs an agent, not
  // a gate. So resume the agent here — with the failing gate's reason + log and
  // the `stage fix pass` marker.
  //
  // Two ways in, because gates now run WHILE the session is open (the marker, not
  // the terminal, says the work is done). If that session is still live, the agent
  // is sitting at its prompt: `openSession` would drop the brief on the floor, so
  // nudge it instead. Only a closed session gets a fresh background (--resume)
  // launch. Neither path reveals the IDE. The marker rides along either way —
  // the live session was seeded the IMPL marker, and firing that at fix would
  // move the wrong stage.
  //
  // Capped: an unfixable ticket would otherwise loop fix→uat/review→fix forever,
  // burning tokens with no human ever looking. The cap itself is decided by
  // the driver (`fixResumeDecision` / the committed recovery round) — this
  // function only runs once a resume has been granted, so reaching it IS the
  // decision.
  // Single-flight per ticket: the driver run ends when `resumeFix` returns, but the
  // resume itself awaits the provider probe. A re-drive at fix in that window must not
  // start a second resume of the same pending round.
  const fixResumesInFlight = new Set<number>();
  async function resumeFixSessionOnce(
    ticketId: number,
    gate: GateStageKey,
    attempts: number,
    roundId: number | null,
    process: DriveProcessBundle | null,
  ): Promise<void> {
    if (fixResumesInFlight.has(ticketId)) {
      logger.info(`stage driver: ticket ${ticketId} fix resume already in flight; skipping the duplicate`);
      return;
    }
    fixResumesInFlight.add(ticketId);
    try {
      await resumeFixSession(ticketId, gate, attempts, roundId, process);
    } finally {
      fixResumesInFlight.delete(ticketId);
    }
  }
  async function resumeFixSession(
    ticketId: number,
    gate: GateStageKey,
    attempts: number,
    roundId: number | null,
    process: DriveProcessBundle | null,
  ): Promise<void> {
    const parkUnavailable = (why: string): void => {
      try {
        if (parkFixStage(localStore, ticketId, FIX_PARKED_PROCESS_UNAVAILABLE, new Date().toISOString())) {
          logger.info(`stage driver: ticket ${ticketId} fix parked — ${why}`);
        }
      } catch (err) {
        logError(`karst: parking the fix stage for ticket ${ticketId} failed`, err);
      }
    };
    // Task 3: a configured-ABSENT Fix process (enabled: false) never reaches
    // the session manager — no launch, no nudge, no fabricated process
    // evidence. The pending recovery round is left for a human, exactly as the
    // driver's fix block reads it, and the stage row parks so it stops reading
    // as if the agent were still fixing.
    if (process === null) {
      logger.info(
        `configured Fix process disabled — ticket ${ticketId} left at fix for a human (${gate} round ${roundId ?? 'untracked'})`,
      );
      parkUnavailable('the configured Fix process is disabled');
      return;
    }
    // Task 3: the Fix execution carries the CONFIGURED identity — the bundle's
    // assignment snapshot resolved once at the driver boundary — never the
    // live session's recorded identity and never a fresh resolution.
    const configured = {
      provider: process.assignment.provider,
      model: process.assignment.model ?? null,
      agentName: process.assignment.agentName ?? null,
    };
    // v30: the Fix execution is tracked against its committed recovery round.
    // A LIVE session opens and attaches the Fix process run BEFORE the brief
    // is delivered (the configured identity snapshot is captured into the
    // run); a closed session launches and the run opens when its SessionStart
    // is accepted. Neither path reveals the IDE.
    const outcome = await resumeConfiguredFixExecution(localStore, {
      ticketId,
      roundId,
      configuredIdentity: configured,
      startedAt: new Date().toISOString(),
      isLive: () => sessions.isLive(ticketId),
      sessionIdentity: () => sessions.sessionIdentity(ticketId),
      // A matching live core is already ready and is nudged without probing.
      // Closed, divergent and unknown-identity paths prove the configured core
      // immediately before any disposal or replacement launch.
      providerReady: () =>
        guardProviderCapability('sessions', process.assignment.provider),
      // The provider probe can wait: a ticket paused or stopped meanwhile gets no resume.
      eligible: () =>
        driver.shouldContinue(ticketId)
        && getTicket(localStore, ticketId).pausedAt == null
        && getTicket(localStore, ticketId).stageCurrent === 'fix'
        && (roundId === null || listRecoveryRounds(localStore, ticketId).some((r) => r.id === roundId && r.status === 'pending')),
      // @arch:V77: the brief is stored and the agent is pointed at it, never typed.
      deliverFix: () => fixDelivery.deliver(ticketId, roundId),
      dispose: () => sessions.disposeSession(ticketId, { reason: 'replace' }),
      open: (replacement) => {
        void vscode.commands.executeCommand('karst.openSession', ticketId, {
          reveal: false,
          providerReady: true,
          // A live terminal with a divergent or unknown identity was retired;
          // never resume its conversation under the configured assignment.
          ...(replacement ? { allowResume: false } : {}),
          // Host-only: the configured Fix identity overrides ticket/manifest
          // precedence inside `karst.openSession`.
          assignment: process.assignment,
        });
      },
    });
    if (outcome === 'skipped') {
      // The round stays pending: an unpause drives the ticket at fix (shouldStartDriverOn),
      // and the driver resumes the pending round.
      logger.info(`stage driver: ticket ${ticketId} fix resume skipped after the provider check (paused, stopped, closed or no longer pending)`);
      return;
    }
    if (outcome === 'unavailable') {
      // The configured Fix core could not be proven ready (missing binary,
      // unprobeable CLI): nothing launched and nothing will — the ticket is
      // parked for a human, and the stage row must read that way.
      parkUnavailable('the configured Fix core is not available');
      return;
    }
    logger.info(
      `stage driver: ticket ${ticketId} → ${outcome === 'nudged' ? 'nudged live session to fix' : 'resuming agent to fix'} (attempt ${attempts})`,
    );
  }

  // The §5.4-safe driver nudge, from any trigger: the explicit marker (or a prior
  // gate) already transitioned the stage; if the ticket now sits at a deterministic
  // gate, kick the driver to run it — an open terminal does NOT hold it back, since
  // the marker (not the session) is what says the work is done. Reused by the hook
  // channel, the session-close sweep, and the activation sweep so a gate never
  // strands just because one trigger (e.g. an unreachable SessionEnd hook) was missed.
  let gateToolsWarned = false;
  const maybeDriveChecked = async (ticketId: number, trigger: string): Promise<void> => {
    if (refuseForeignProjectTicket(localStore, ticketId, currentProject()?.id, trigger, (m) => logger.info(m))) return;
    const t = getTicket(localStore, ticketId);
    // Paused is the FIRST gate: a paused ticket must not spend a process, a
    // token, or a terminal on any trigger — hook, sweep, session close, or an
    // explicit resume. `driveTicket` refuses again at its own entry, but the
    // refusal belongs here too so the trigger is logged as skipped rather than
    // as a drive that did nothing.
    if (t.pausedAt != null) {
      logger.debug(`stage driver: ${trigger} → ticket ${ticketId} skipped (paused)`);
      return;
    }
    if (!shouldStartDriverOn(t.stageCurrent as StageKey, trigger)) return;
    // A graph ticket at impl with an active graph run is driven by the graph
    // coordinator, never by the stage driver (Slice 3 Task 7 entry-point
    // matrix: the graph owns the ticket until it completes).
    if (!shouldDriveGraphTicket(localStore.db, ticketId)) {
      logger.debug(`stage driver: ${trigger} → ticket ${ticketId} skipped (active graph)`);
      return;
    }
    // A missing gate tool is NOT a failing gate. Left unguarded, every gate exits
    // nonzero, the driver reads that as a code verdict, and the ticket parks at
    // fix in a loop no agent can win. Warn once — the activation sweep drives
    // every parked ticket, and N toasts say nothing the first one didn't.
    // Claim the one warning BEFORE the await: the activation sweep starts every
    // ticket's check at once, and each would otherwise see the flag still unset.
    const claimsWarning = !gateToolsWarned;
    if (claimsWarning) gateToolsWarned = true;
    const gatesOk = await guardCapability('gates', undefined, !claimsWarning);
    if (!gatesOk) {
      logger.warn(`stage driver: ${trigger} → ticket ${ticketId} not driven, gate tools missing`);
      return;
    }
    if (claimsWarning) gateToolsWarned = false;
    // The guard awaited: the ticket may have been paused or handed to a graph meanwhile.
    if (getTicket(localStore, ticketId).pausedAt != null || !shouldDriveGraphTicket(localStore.db, ticketId)) {
      logger.debug(`stage driver: ${trigger} → ticket ${ticketId} skipped after the gate check (paused or graph-owned)`);
      return;
    }
    // Already in flight: `driver.begin` would no-op, so skip before the INFO line.
    if (driveTriggerSkip(driver.isRunning(ticketId)) === 'in-flight') {
      logger.debug(`stage driver: ${trigger} → ticket ${ticketId} skipped (drive in flight)`);
      return;
    }
    logger.info(`stage driver: ${trigger} → drive ticket ${ticketId} at ${t.stageCurrent}`);
    void driveTicket(ticketId);
  };
  const maybeDrive = (ticketId: number, trigger: string): void => {
    void maybeDriveChecked(ticketId, trigger).catch((e) => logError(`karst: stage driver trigger '${trigger}' failed for ticket ${ticketId}`, e));
  };
  stageDriverReady = true;

  // The hook channel fans liveness/needs-you out to the sidebar + any open
  // dashboard, so a waiting agent turns amber without opening its terminal.
  // The notify/barrier/provider closures are shared verbatim with the agy
  // conversation watch below: a watch event is a hook event, and the two
  // channels must never disagree about ownership, refresh or the generation.
  /** Karst's own delivery of a resolved merge: the Stop hook starts it, and Autopilot resumes it after a reload (@arch:AP-01). */
  const startAutoDeliver = (ticketId: number): void => {
    const gate = shipGateDeps(ticketId);
    const input = ciInput(ticketId);
    gateConsole.reset(ticketId, 'ship');
    void autoDeliverAction(input, { key: formatId('ticket', ticketId), gate, status: (m) => void vscode.window.setStatusBarMessage(m, 15_000), log: (m) => logger.info(m) }).catch((e: unknown) => logError('auto-deliver after conflict resolve failed', e)).finally(() => gateConsole.flush(ticketId, 'ship'));
  };
  const notifyHookUnguarded = (ticketId: number, payload: HookPayload): void => {
    // UsageUpdate changes only the token ledger. Refresh the two surfaces that
    // read it, then stop: usage is not lifecycle activity and must never kick
    // the stage driver or alter session ownership.
    if (payload.hook_event_name === 'UsageUpdate') {
      tokenUsagePanel.refresh();
      dashboard.pushStoreState(ticketId);
      return;
    }
    sandboxLife.sessionEnder.onHook(ticketId, payload); artifactCapture.onHookEvent(ticketId, payload);
    if (payload.hook_event_name === 'SessionStart') {
      recoveryLifecycle.sessionStarted(ticketId, payload.launchId);
    }
    const ownership = sessionOwnershipAction(
      payload.hook_event_name,
      sessions.isOpen(ticketId),
    );
    const ownershipChanged =
      ownership === 'add'
        ? !ownedSessionTickets.has(ticketId)
        : ownership === 'remove'
          ? ownedSessionTickets.has(ticketId)
          : false;
    if (ownership === 'add') ownedSessionTickets.add(ticketId);
    if (ownership === 'remove') ownedSessionTickets.delete(ticketId);
    if (ownershipChanged) void persistOwnedSessionTickets();
    provider.refresh();
    // Store news (a session turned amber, a run closed), not an action's answer.
    dashboard.pushStoreState(ticketId);
    maybeDrive(ticketId, 'hook');
    if ((payload.hook_event_name === 'Stop' || payload.hook_event_name === 'session.idle') && conflictRounds.armed(ticketId) !== null) startAutoDeliver(ticketId);
  }; const notifyHook = guardHookNotify(localStore, () => currentProject()?.id, (m) => logger.info(m), notifyHookUnguarded); context.subscriptions.push(startBackgroundWaitSweep(localStore, turnTracker, notifyHook, (m) => logger.debug(m)));
  const refusedStateHooks = new Set<string>();
  const logStateHookRefusalOnce = (ticketId: number, launchId: string | undefined, active: string | undefined): void => {
    const key = `${ticketId}:${launchId ?? ''}:${active ?? ''}`;
    if (refusedStateHooks.has(key)) return;
    refusedStateHooks.add(key);
    logger.info(`[driver] state hook refused ${formatId('ticket', ticketId)}: hook launch ${launchId ?? 'none'}, active launch ${active ?? 'none'}`);
  };
  const shouldApplyHookState = (ticketId: number, payload: HookPayload): boolean | 'foreign-project' => refuseForeignProjectTicket(localStore, ticketId, currentProject()?.id, 'hook', (m) => logger.info(m)) ? 'foreign-project' : shouldApplySessionHookState(sessions, recoveryLifecycle, ticketId, payload, { adopt: (id) => { void sessions.isLive(id); }, onRefused: logStateHookRefusalOnce });
  // Tag each captured session with the core that minted it, so a later switch
  // (this ticket's override OR the manifest default) is detectable instead of
  // surfacing as a failed `--resume` on the next Continue.
  const sessionProviderFor = (ticketId: number): AgentProvider | null => {
    const ticket = getTicket(localStore, ticketId);
    return resolveTicketProvider(currentManifest() ?? emptyManifest(), ticket);
  };
  const rememberedPort = context.workspaceState.get<number>(HOOK_PORT_KEY) ?? 0;
  const graphUsageLimit = createGraphUsageLimitBinding({ store: () => graphCoordinatorStore, transaction: <T>(fn: () => T): T => runImmediateTransaction(graphCoordinatorStore!.db, fn), now: () => new Date().toISOString(), // T1380
    transport: () => graphTransport, recovery: () => graphRecoverySeams, pick: makeUsageLimitAgentModelPicker(() => modelCatalog), manifest: () => currentManifest(), graphConfigOf: (id) => graphApproachConfigFor(id),
    ticketLaunchFieldsOf: (id) => ticketLaunchFields(getTicket(graphCoordinatorStore!, id)), refresh: (id) => { provider.refresh(); dashboard.pushState(id); }, debug: (m) => logger.debug(m), logError,
    // T1386: Pick account… reads the Accounts menu the settings tab shows and writes only the run snapshot.
    ...makeGraphAccountSeams(accountsWiring?.ops), pickAccount: makeGraphAccountPicker(), activity: carriedPick.carryActivity });
  const graphFirstActivity = createGraphFirstActivityBinding({ db: () => graphCoordinatorStore?.db, transaction: <T>(fn: () => T): T => runImmediateTransaction(graphCoordinatorStore!.db, fn), now: () => new Date().toISOString(), awakeElapsedMs: defaultSleepLedger.awakeElapsedMs, transport: () => graphTransport, debug: (m) => logger.debug(m), logError });
  const interactiveUsageLimit = createInteractiveUsageLimitBinding({ store: localStore, pick: makeUsageLimitAgentModelPicker(() => modelCatalog), sessionProviderFor, // D160 AC-42
    switchSession: (id, sel) => switchAgentSession(id, sel.provider, sel.model, null), disposeSession: (id) => sessions.disposeSession(id, { reason: 'replace' }), refresh: (id) => { provider.refresh(); dashboard.pushState(id); } });
  endpoint = await startHookEndpoint(
    localStore,
    rememberedPort,
    notifyHook,
    logError,
    shouldApplyHookState,
    sessionProviderFor,
    {
      recorder: hookChannelRecorder,
      debug: (message) => logger.debug(message),
      tracker: turnTracker,
      onSessionError: interactiveUsageLimit.onSessionError,
      onGraphUsageLimit: graphUsageLimit.onGraphHookUsageLimit, // T1380
      // The mail reply channel: a turn end with unread mail gets a fixed pointer.
      hookReply: mailbox.hookReply, refreshUnread: mailbox.refreshUnread, onReplyDelivered: mailbox.onReplyDelivered,
      ticketApi: {
        // Same getter pattern as the ticket form: the project binds at
        // activation, read it at call time.
        projectId: () => currentProject()?.id,
        // A created ticket must appear in the sidebar immediately; a dashboard
        // tab for it is not open (no one navigated to it), and pushState is a
        // no-op when no panel is open — safe either way.
        onTicketCreated: (ticketId) => {
          provider.refresh();
          dashboard.pushState(ticketId);
        },
      },
    },
  );
  if (endpoint.port !== rememberedPort) {
    await context.workspaceState.update(HOOK_PORT_KEY, endpoint.port);
  }
  bridges = createBridgeRegistry({ root: (bridgeRoot = join(settingsDir, 'bridge')), debug: (m) => logger.debug(m), build: makeBridgeBuild({
    store: localStore, launchIdFor: (id) => recoveryLifecycle.currentLaunchId(id), nodePath: process.execPath,
    rerunFailedGates: hostRerunFor({ ...gateRerunDeps, drain }), // D403: one host gate re-run for a refused no-commit fix marker
    debug: (m) => logger.debug(m),
    warn: (m) => logger.warn(m), onMarkerAccepted: (id) => sandboxLife.sessionEnder.accepted(id), ensureSynced: (id) => sandboxLife.ensureSynced(id), // arch:AC-45 marker: sync first, failures at WARN
    mirrorReply: (id, seq, reply) => mirrorTicketFile(id, `results/${seq}.json`, JSON.stringify(reply)), // D556: the remote emit-marker sees the reply
    notifyFailure: (id, m, diverged, gaveUp) => { void (diverged ? ask.error(m, OPEN_SYNC_DIFF).then((c) => { if (c) void sandboxLife.diff(id); }) : gaveUp ? ask.error(m, RETRY_NOW).then((c) => { if (c) void bridges?.retryNow(id); }) : ask.warn(m)); },
    hookDispatch: { notify: notifyHook, shouldApplyState: shouldApplyHookState, sessionProviderFor, recorder: hookChannelRecorder, debug: (m) => logger.debug(m), tracker: turnTracker, onSessionError: interactiveUsageLimit.onSessionError, onGraphUsageLimit: graphUsageLimit.onGraphHookUsageLimit },
    cli: () => ({ ...cliEntryAndManifest(context), dbPath }) }) });
  try { stopStaleDeliverRuns(localStore, pidAlive, nowIso()); } catch (e) { logError('stale deliver runs sweep failed', e); }
  await sandboxLife.backfillPlacements(); await sandboxLife.backfillGraphPlacements(); await sandboxLife.removeDoneMerged(); await runBridgeSweep({ store: localStore, bridges, owned: ownedSessionTickets, liveSandboxTicketIds: () => sandboxLife.liveSandboxTicketIds(), sandboxTicketIds: () => sandboxLife.sandboxTicketIds(), startSshBridge: (id) => sshBridge.start(id), stopSshBridge: sshBridge.stop, info: (m) => logger.info(m), logError }); void sandboxLife.reconcile(); context.subscriptions.push(sandboxLife.startIdleSweep());
  // D830 step 5d: a forgotten remote workspace whose remote is back, declared and confirmed offers its return once.
  void sandboxLife.returningStrays().catch((err: unknown) => logError('karst: the forgotten remote workspace check failed', err));

  // Graph coordinator wiring (Slice 3 Task 2) — wiring only, all logic lives
  // in the coordinator modules. The coordinator gets its OWN connection with
  // a zero busy timeout: a contended BEGIN IMMEDIATE must abort immediately
  // (a synchronous busy wait would block the shared event loop), and that
  // policy must not leak onto the main connection every other path uses.
  // WAL keeps the second connection consistent with the first.
  graphCoordinatorStore = openStore(dbPath);
  graphCoordinatorStore.db.pragma('busy_timeout = 0');
  graphEndpoint = await startGraphWakeupEndpoint({
    schedule: (graphRunId) => {
      void runGraphCoordinatorTick(graphRunId);
    },
    debug: (message) => logger.debug(message),
  });

  // Per-graph-run loopback routes: created on demand and handed to the
  // launcher, which puts the URL and route token into the agent environment.
  // A route is a wake-up capability only — it can never advance state.
  const graphRoutes = new Map<number, { url: string; token: string }>();

  /** One bounded coordinator tick for a graph run; a failure only delays the
   *  next tick (the sweep is the source of truth, never this callback). The
   *  claim-time base heads are captured right before the tick and handed to
   *  it, so the activations this tick claims record exactly the integration
   *  state their workspaces must clone. */
  const runGraphCoordinatorTick = async (graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    let baseHeads: BaseHead[] = [];
    try {
      baseHeads = await readBaseHeads(graphRunId);
    } catch (err) {
      // A head that cannot be probed is simply not captured; the tick still
      // runs (a claim that records no base blocks no workspace launch).
      logError('karst: graph base-head capture failed', err);
    }
    // Ensure the run's wake-up route exists before any of its sessions can
    // launch; the launcher reuses the same route when composing the env.
    graphRouteFor(graphRunId);
    await graphClaimEvidence(graphRunId); // T1323: before the settle, and it never throws
    // Settle BEFORE the tick: a node that reported `replan` is `blocked` with
    // outcome `replan`, and the sweep's first-fault block would park the run
    // `blocked` before `electReplan` ran. `settleGraphRun` is idempotent.
    try {
      settleGraphRun(gs.db, graphRunId);
    } catch (err) {
      // A busy settle must not fall through to the sweep: it would read the
      // `replan` request as a fault and park the run. The next tick retries.
      logError(`karst: graph pre-tick settle failed for run ${graphRunId}`, err);
      return;
    }
    try {
      runCoordinatorTick(
        {
          db: gs.db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
          now: () => new Date().toISOString(),
          debug: (message) => logger.debug(message),
          awakeElapsedMs: defaultSleepLedger.awakeElapsedMs,
          baseHeadsOf: () => baseHeads,
          // Slice 5 T2: the physical domains each activation needs, resolved
          // from the node's declared claims — the claim acquires one `held`
          // lease per domain inside its transaction.
          domainsForActivation: graphDomainsForActivation,
          // Slice 5 T3: the manifest's `graph.limits.maxParallel` — the sweep's
          // pre-claim admission and each claim's atomic slot reservation both
          // enforce the external-process ceiling against it.
          maxParallelOf: (graphRunId) => {
            const approachId = storeGraphRunApproachId(gs.db, graphRunId);
            if (approachId === undefined) return undefined;
            const graph = (currentManifest() ?? emptyManifest()).approaches?.find(
              (a) => a.id === approachId,
            )?.graph;
            return graph?.limits?.maxParallel ?? DEFAULT_GRAPH_LIMITS.maxParallel;
          },
        },
        { graphRunId },
      );
    } catch (err) {
      // Bookkeeping over state that is already stored: the next tick retries.
      logError(`karst: graph coordinator tick failed for run ${graphRunId}`, err);
    }
    // T1385: a node that launched but never produced a usage sample is stopped
    // and parked (awake time only). A failure only delays the next tick.
    await graphFirstActivity.run(graphRunId);
    // Completing nodes are integrated by THIS window, in node-run order (the
    // pipeline's integrating-slot CAS serializes the write phases across
    // windows). A deferred node is retried on the next tick. The continuation
    // also accepts a submitted plan and executes newly claimed node runs.
    void driveGraphRunContinuation(graphRunId);
  };

  /** The wake-up route for a graph run, created on first use. */
  const graphRouteFor = (graphRunId: number): { url: string; token: string } => {
    const existing = graphRoutes.get(graphRunId);
    if (existing) return existing;
    const route = graphEndpoint!.registerRoute({ graphRunId });
    graphRoutes.set(graphRunId, route);
    return route;
  };

  const graphTabClosers = createGraphTabClosers({
    db: () => graphCoordinatorStore?.db,
    transport: () => graphTransport,
    ticketIdOf: (id) => graphRunTicketId(id),
    debug: (m) => logger.debug(m),
    logError,
  });

  /** Run the completing pipeline for every completing node of a graph run,
   *  ascending node-run order (deterministic integration order), then settle
   *  the run: a blocked node blocks the run (earliest failure by durable
   *  event order), END-quiescent runs flip to the marker-ready status, and a
   *  blocked run writes its `approach-graph-failed` stage block. */
  const driveCompletingNodes = async (graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    const tr = graphTransport;
    if (!gs || !tr) return;
    const completing = nodeRunIdsInStatusesForGraphRun(gs.db, graphRunId, ['completing']);
    for (const nodeRunId of completing) {
      try {
        const deps = graphCompletionPipelineDeps(graphRunId);
        if (!deps) return;
        graphTabClosers.node(graphRunId, nodeRunId, await runCompletionPipeline(deps, { graphRunId, nodeRunId }));
      } catch (err) {
        // A failed pipeline never retries itself; the next tick re-drives the
        // node, which is still `completing` unless a transition already moved
        // it. The pipeline is single-flighted per node by that CAS.
        logError(`karst: completion pipeline failed for graph node ${nodeRunId}`, err);
      }
    }
    await graphClaimEvidence(graphRunId);
    settleGraphRun(gs.db, graphRunId);
  };

  /** A marker-ready run fires its impl marker by itself (@arch:IMPLUAT). */
  const autoFireImplMarker = (ticketId: number, graphRunId: number): void =>
    void autoFireImplMarkerOp(
      {
        store: graphCoordinatorStore!,
        debug: (m) => logger.debug(m),
        drive: (id) => maybeDrive(id, 'graph-impl-marker'),
        refresh: (id) => (provider.refresh(), dashboard.pushState(id)),
      },
      ticketId,
      graphRunId,
    );

  /** After integration: a blocked node blocks the run, and an END-quiescent
   *  run flips to `completed-awaiting-impl-marker`. A blocked run then gets
   *  its `approach-graph-failed` stage block, once, via the boundary module. */
  const settleGraphRun = (db: ReturnType<typeof openStore>['db'], graphRunId: number): void => {
    const run = graphRunIdTicketStatus(db, graphRunId);
    if (!run) return;
    // A node that reported `block` or `replan` keeps its tab but not its process.
    for (const blockedId of nodeRunIdsInStatusesForGraphRun(db, graphRunId, ['blocked'])) {
      graphTabClosers.blockedNode(graphRunId, blockedId);
    }
    if (run.status === 'running') {
      // A node reported `blocked` while the run kept running: the graph must
      // not dangle at impl. The earliest blocked node (durable order = id)
      // names the reason; the graph run blocks with it.
      const blockedNode = earliestNodeRunOutcomeForGraphRun(db, graphRunId, ['blocked']);
      if (blockedNode) {
        // Slice 4 Task 5: a node reporting `replan` is an election trigger,
        // never a `node-blocked` block. `electReplan` decides it all — the
        // single-winner `running → draining` election, or the budget-refusal
        // block — in one transaction; host-agnostic logic lives in replan.ts.
        if (blockedNode.outcome === 'replan') {
          const elected = electReplan(
            {
              db,
              transaction: <T>(fn: () => T): T => runImmediateTransaction(db, fn),
              now: () => new Date().toISOString(),
              debug: (message) => logger.debug(message),
            },
            { graphRunId, requestNodeRunId: blockedNode.id },
          );
          logger.debug(
            `[graph] run ${graphRunId} replan election for node ${blockedNode.id} → ${JSON.stringify(elected)}`,
          );
          // Close the election→launch gap: `electReplan` commits the drain but
          // allocates no planner, so the run sat `draining` forever. Same host
          // seam reconcile uses; it re-checks `draining` + quiescence, so a raced
          // double-fire is harmless and a non-quiescent drain stays deferred.
          if (elected.elected) {
            void relaunchReplanPlannerHost(graphRunId);
          }
          return;
        }
        const reason = `node-blocked: node ${blockedNode.id} (${blockedNode.reason ?? 'blocked by agent'})`;
        const blocked = flipOrBlockGraph(db, graphRunId, reason);
        if (blocked) {
          blockGraphStage(graphCoordinatorStore!, run.ticket_id, graphRunId, () => new Date().toISOString());
        }
        return;
      }
      const result = flipOnEndQuiescence(
        {
          db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(db, fn),
          now: () => new Date().toISOString(),
          debug: (message) => logger.debug(message),
        },
        { graphRunId },
      );
      if (result.flipped) {
        logger.debug(`[graph] run ${graphRunId} quiescent — waiting for the impl marker`);
        autoFireImplMarker(run.ticket_id, graphRunId);
      }
      return;
    }
    if (run.status === 'blocked') {
      blockGraphStage(graphCoordinatorStore!, run.ticket_id, graphRunId, () => new Date().toISOString());
    }
  };

  /** Block a running graph run with a reason, atomically; false when it
   *  already moved (a second window or an earlier event). */
  const flipOrBlockGraph = (db: ReturnType<typeof openStore>['db'], graphRunId: number, reason: string): boolean => {
    return runImmediateTransaction(db, () => {
        if (
          !casStatus(db, 'approach_graph_runs', GRAPH_RUN_TRANSITIONS, graphRunId, 'running', 'blocked')
        ) {
          return false;
        }
        markGraphRunBlocked(db, graphRunId, reason, new Date().toISOString());
      return true;
    });
  };

  /** The live transport session for a node OR planner run, via its ticket. */
  const graphSessionFor = (runId: number) => {
    const gs = graphCoordinatorStore;
    const tr = graphTransport;
    if (!gs || !tr) return undefined;
    const nodeTicketId = nodeRunTicketId(gs.db, runId);
    if (nodeTicketId !== undefined) return tr.sessionFor(nodeTicketId, runId);
    // A bootstrap planner run lives in `approach_planner_runs`, not the node
    // table — the reconcile planning branch resolves planner ids too.
    const plannerTicketId = plannerRunTicketId(gs.db, runId);
    if (plannerTicketId === undefined) return undefined;
    return tr.sessionFor(plannerTicketId, runId);
  };

  /**
   * Re-attach a live graph session to this window after a reload. The
   * transport's session registry is in-memory and recreated fresh on
   * activation; the terminals themselves survive, so a session whose
   * `KARST_LAUNCH_ID` still matches a live node/planner run of the active
   * graph is re-registered from the revived terminal — NEVER a second spawn.
   * This is what the "the coordinator re-attaches it on the next sweep"
   * message promises; without it a planning/running graph sits stalled with no
   * interaction path (the reported defect).
   */
  const reattachGraphSessions = async (): Promise<void> => {
    const gs = graphCoordinatorStore;
    const tr = graphTransport;
    if (!gs || !tr) return;
    for (const terminal of vscode.window.terminals) {
      await terminalIdentity.resolve(terminal);
      const named = terminalIdentity.identify(terminal);
      if (!named || named.launchId === undefined) continue;
      if (tr.sessionFor(named.ticketId, Number(named.launchId))) continue; // already attached
      const identity = reattachableSessionIdentity(gs.db, {
        ticketId: named.ticketId,
        launchId: named.launchId,
      });
      if (!identity) continue;
      const session: SupervisedAgentSession = {
        nodeRunId: identity.nodeRunId,
        ticketId: named.ticketId,
        graphRunId: identity.graphRunId,
        // The launch id names a run row, not its role: carry the kind the
        // re-attach read, or a revived planner is later swept/killed as a node
        // (T1380 usage-limit park, T1370 transcript read).
        runKind: identity.kind,
        pid: identity.pid,
        cwd: graphTerminalCwd(terminal),
        generation: identity.generation,
        ownerNonce: identity.ownerNonce,
        startedAt: identity.startedAt,
        processRunId: identity.processRunId,
        provider: null, // T1370: a re-attached session does not know its provider; its usage reading does not resume
        providerSessionId: null,
        terminal: wrapRevivedGraphTerminal(terminal),
      };
      tr.adopt(session);
      logger.debug(
        `[graph] re-attached live ${identity.kind} session for run ${identity.nodeRunId} (ticket ${named.ticketId})`,
      );
    }
  };

  /** The graph run's artifact root under global storage (Decision 15): where
   *  node outputs stage and content-addressed snapshots land. Empty when the
   *  project is unbound — no graph work can run then, and the pipeline's
   *  validation simply finds nothing declared. */
  const graphArtifactRoot = (graphRunId: number): string => {
    const gs = graphCoordinatorStore;
    const proj = currentProject();
    if (!gs || !proj) return '';
    const ticketId = storeGraphRunTicketId(gs.db, graphRunId);
    if (ticketId === undefined) return '';
    return artifactRootDir(context.globalStorageUri.fsPath, proj.slug, ticketId, graphRunId);
  };

  const graphPreserve = graphPreserveSeams(() => graphCoordinatorStore?.db, graphArtifactRoot, defaultGitRunner, (message) => logger.debug(message));

  /** The GRAPH sessions' ticket context, with drift precomputed async; the render itself does no git. */
  const ticketContextWithDrift = async (ticketId: number): Promise<string> => {
    const ctx = buildTicketContext(localStore, currentManifest(), ticketId, context.globalStorageUri.fsPath);
    const driftNotes = await computeDriftNotes(ctx, undefined, (m) => logger.debug(m));
    return renderGraphTicketContext(ctx, undefined, { driftNotes });
  };

  /** The graph recovery deps (Slice-4 T6): the atomic claim wrapper plus the
   *  prompt re-snapshot seam — content-addressed writes under the graph
   *  artifact root, and the effective-prompt resolution that consults the
   *  per-node `prompt` override. All decision logic lives in recovery.ts;
   *  this binding only supplies the seam the host owns. The prompt seams
   *  (`readPrompt`/`plannerPromptPath`/`ticketContext`) are resolved per run
   *  so a `planner-relaunch` recovery can re-snapshot the effective planner
   *  prompt and seed the relaunched bootstrap planner exactly like the initial
   *  launch does. */
  const graphRecoveryDeps = (graphRunId: number): RecoveryDeps => {
    const gs = graphCoordinatorStore;
    return {
      store: gs!,
      transaction: <T>(fn: () => T): T => runImmediateTransaction(gs!.db, fn),
      now: () => new Date().toISOString(),
      debug: (message) => logger.debug(message),
      // The human Replan bypass's hard cap — the project `limits.maxReplans`
      // (packaged default fallback), NEVER the revision document's frozen
      // `budgets.maxReplans` (see `graphReplanBudget`).
      projectMaxReplans: projectMaxReplans(
        graphApproachConfigFor(graphRunApproachId(graphRunId))?.limits.maxReplans,
      ),
      stopNodeProcess: (nodeRunId) => graphTabClosers.blockedNode(graphRunId, nodeRunId),
      resolveEffective: ({ revisionId, nodeId }) => {
        if (!gs) return { promptOverride: false };
        const override = nodeOverrideFor(gs.db, revisionId, nodeId, 'prompt');
        return override
          ? { prompt: override.value, promptOverride: true }
          : { promptOverride: false };
      },
      writeSnapshot: (runId, relativePath, bytes) => {
        const root = graphArtifactRoot(runId);
        if (!root) return;
        const target = join(root, relativePath);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      },
      // The artifact-fault re-probe's root: the SAME content-addressed root the
      // integration pipeline validated the node's required outputs against, so
      // an explicit Resume re-asks the question that faulted rather than
      // assuming a human's correction. Absent, the recheck fails closed.
      artifactRoot: (runId) => graphArtifactRoot(runId),
      preservedWorkOf: graphPreserve.preservedWorkOf,
      // The bootstrap relaunch's prompt seams: the effective planner prompt
      // bytes (packaged overlaid with the project override), its artifact
      // path, and the ticket's rendered context — resolved for THIS run so
      // the relaunched bootstrap planner is seeded exactly like the initial.
      readPrompt: () => {
        try {
          return graphDriverDeps().promptBytesOf('karst-graph-planner');
        } catch {
          return undefined;
        }
      },
      plannerPromptPath:
        graphApproachConfigFor(graphRunApproachId(graphRunId))?.planner.prompt?.artifact ??
        'skills/graph-planner/SKILL.md',
      ticketContext:
        graphRunId > 0
          ? renderGraphTicketContext(
              buildTicketContext(
                localStore,
                currentManifest(),
                graphRunTicketId(graphRunId),
                context.globalStorageUri.fsPath,
              ),
              // PROMPT-08 bounds the interactive-session launch seed only; the
              // graph-planner prompt is a different surface this ticket never
              // touched, so it keeps its pre-ticket unbounded behavior. This
              // sync seam only signals the launch seams are wired; the launch
              // hosts re-render WITH drift (async), so no git runs here.
            )
          : undefined,
    };
  };

  /** Refresh the surfaces and continue recovered work (buttons and sweep). */
  const onGraphRecovered = (ticketId: number, graphRunId: number): void => {
    provider.refresh();
    dashboard.pushState(ticketId);
    void driveGraphRunContinuation(graphRunId);
  };

  const graphRecoverySeams: GraphRecoverySeams = {
    recover: (input) => recoverGraphRun(graphRecoveryDeps(input.graphRunId), input),
    launchReplan: (l) => void launchReplanPlannerHost(l), launchBootstrap: (l) => void launchBootstrapRelaunchHost(l), onRecovered: onGraphRecovered,
  };
  const autoRecoverGraphBlocks = makeAutoRecoverySweep(graphRecoverySeams, { debug: (m) => logger.debug(m), logError });

  /** The ticket's manifest repository entries resolved to worktree paths. */
  const graphDomainsFor = (graphRunId: number): DomainEntry[] => {
    const gs = graphCoordinatorStore;
    if (!gs) return [];
    const ticketId = storeGraphRunTicketId(gs.db, graphRunId);
    if (ticketId === undefined) return [];
    const manifest = currentManifest() ?? emptyManifest();
    const worktrees = listWorktreesByTicket(localStore, ticketId);
    // `worktrees.repo` stores the repo PATH, never the manifest name, so the
    // manifest names resolve through their own repoPath (a monorepo's two
    // entries sharing a repoPath resolve to the one worktree — the designed
    // outcome, not a collision).
    return resolveRepoWorktrees(manifest.repositories ?? {}, worktrees);
  };


  /**
   * Claim-time base heads (Slice 5 T1): per physical-domain HEAD of the
   * canonical worktrees, captured right before a coordinator tick claims
   * activations, so every node run records the integration state its
   * workspace must clone. A domain whose HEAD cannot be resolved simply is
   * not captured — the node run records the bases that were observable.
   */
  const readBaseHeads = async (graphRunId: number): Promise<BaseHead[]> => {
    const gs = graphCoordinatorStore;
    if (!gs) return [];
    if (storeGraphRunTicketId(gs.db, graphRunId) === undefined) return [];
    const heads: BaseHead[] = [];
    for (const domain of resolvePhysicalDomains(graphDomainsFor(graphRunId), gitCommonDirFromFs)) {
      const r = await defaultGitRunner(['rev-parse', 'HEAD'], domain.canonicalWorktree);
      if (r.exitCode !== 0) continue;
      const commit = r.stdout.trim();
      if (commit) heads.push({ domainKey: domain.key, commit });
    }
    return heads;
  };

  /**
   * Claim-time physical domains (Slice 5 Task 2/3): the physical domain keys an
   * activation needs, resolved from the node's declared claims in the active
   * revision via the PURE `activationDomainKeys` rule — an agent node's
   * `resources.reads`/`resources.writes` (path-granular, read vs write), a
   * command node's repositories with the access inherited from the PINNED
   * command allowlist (`graph.commands`), never planner prose. Each claimed
   * repo maps through its worktree path to the durable domain key (canonical
   * realpath + git common-dir), deduplicated by key with `write` winning and
   * claimed paths unioned. The claim acquires one `held` lease per domain.
   */
  const graphDomainsForActivation = (input: {
    graphRunId: number;
    revisionId: number;
    nodeId: string;
    nodeKind: 'agent' | 'command' | 'gate';
  }): ActivationDomain[] => {
    const gs = graphCoordinatorStore;
    if (!gs) return [];
    const rev = gs.db
      .prepare('SELECT canonical_graph FROM approach_graph_revisions WHERE id = ?')
      .get(input.revisionId) as { canonical_graph: string } | undefined;
    if (!rev) return [];
    const parsed = parseGraphDocument(rev.canonical_graph);
    if (!parsed.ok) return [];
    const node = parsed.document.nodes.find((n) => n.id === input.nodeId);
    if (!node || node.kind === 'join') return [];
    const worktreeByRepo = new Map(
      graphDomainsFor(input.graphRunId).map((entry) => [entry.repoName, entry.worktreePath]),
    );
    const physicalDomainOf = (repoName: string): string | null => {
      const worktreePath = worktreeByRepo.get(repoName);
      return worktreePath ? domainKeyOf(canonicalPath(worktreePath), gitCommonDirFromFs(worktreePath)) : null;
    };
    const approachId = storeGraphRunApproachId(gs.db, input.graphRunId);
    const graphConfig = (currentManifest() ?? emptyManifest()).approaches?.find(
      (a) => a.id === approachId,
    )?.graph;
    const commands: AllowlistCommandAccess = new Map(
      Object.entries(graphConfig?.commands ?? {}).map(([id, def]) => [id, def.access]),
    );
    if (node.kind === 'agent') {
      return activationDomainKeys(
        { kind: 'agent', reads: node.resources.reads, writes: node.resources.writes },
        commands,
        physicalDomainOf,
      );
    }
    // A command node's access comes from the pinned allowlist; a gate claims
    // no repository resources.
    if (node.kind !== 'command') return [];
    return activationDomainKeys(
      { kind: 'command', command: node.command, repositories: node.repositories },
      commands,
      physicalDomainOf,
    );
  };

  /** The declared writes of a node run, from the active revision's graph. */
  const declaredGraphWrites = (nodeRunId: number) => {
    const gs = graphCoordinatorStore;
    if (!gs) return [];
    const graphRunId = nodeRunGraphRunId(gs.db, nodeRunId);
    if (graphRunId === undefined) return [];
    return declaredWritesFor(
      gs.db,
      nodeRunId,
      graphDomainsFor(graphRunId).map((entry) => ({
        repoName: entry.repoName,
        // The worktree IS the repository root in V1 (one worktree per
        // repoPath); the manifest's nested paths are not re-rooted here.
        root: '',
        worktreePath: entry.worktreePath,
      })),
      (worktreePath) => domainKeyOf(canonicalPath(worktreePath), gitCommonDirFromFs(worktreePath)),
    );
  };

  /** The completion-pipeline deps for a graph run — ONE construction shared by
   *  the tick's completing drive and the reload reconcile's resume, so the
   *  two never disagree about git, domains or the artifact root. Reads the
   *  coordinator store/transport late, like `driveCompletingNodes` does. */
  const graphCompletionPipelineDeps = (graphRunId: number): CompletionPipelineDeps | undefined => {
    const gs = graphCoordinatorStore;
    const tr = graphTransport;
    if (!gs || !tr) return undefined;
    return {
      db: gs.db,
      transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
      now: () => new Date().toISOString(),
      debug: (message) => logger.debug(message),
      facts: systemAsyncProcessFacts,
      git: defaultGitRunner,
      gitCommonDirOf: gitCommonDirFromFs,
      transport: tr,
      getSession: (nodeRunId) => graphSessionFor(nodeRunId),
      domainsFor: () => graphDomainsFor(graphRunId),
      declaredWritesOf: (nodeRunId) => declaredGraphWrites(nodeRunId),
      artifactRoot: () => graphArtifactRoot(graphRunId),
      // Slice 5 T5: the node's isolated workspace clone per repo (T1). The
      // pipeline captures the actual diff from the clone and lands it into the
      // CANONICAL worktree; a repo with no ledger row falls back to the
      // canonical model.
      workspaceCwdOf: graphPreserve.workspaceCwdOf,
      preserveWork: graphPreserve.preserveNode,
      cleanupNodeWorkspace: (input) =>
        cleanupTerminalNodeWorkspace(
          {
            store: gs,
            transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
            debug: (message) => logger.debug(message),
          },
          input,
        ),
    };
  };
  const graphClaimEvidence = createGraphClaimEvidence(graphCompletionPipelineDeps, logError);
  const graphUsage = createGraphUsageBinding({ endpointUrl: () => endpoint?.url, configDir: settingsDir, projectKey: () => projectEndpointKey(currentProject()?.slug), sessions: () => graphTransport?.sessions() ?? [], dispatch: (payload) => { dispatchHook(localStore, payload, notifyHook, shouldApplyHookState, sessionProviderFor, hookChannelRecorder, logger.debug, undefined, undefined, graphUsageLimit.onGraphHookUsageLimit); }, projectsDirFor: (sessionId) => resolveClaudeProjectsDir(sessionReaderEnv('claude', sessionId)), debug: (m) => logger.debug(m), onError: logError, onGraphUsageLimit: graphUsageLimit.onGraphUsageLimit }); // T1370/T1380

  // Graph node supervision (Slice 3 Task 3 + 7 wiring). Node sessions are
  // REAL vscode terminals, remembered in the identity registry so a reload
  // can re-attach them, registered in the `servers` registry for the reapers,
  // and terminated only through attribution (systemAsyncProcessFacts).
  graphTransport = createSupervisedCliTransport({
    terminalHost: makeGraphTerminalHost(terminalIdentity),
    // Token accounting (Slice 3 T10): every graph launch — planner and node —
    // opens exactly one `process_runs` row, which the interactive usage
    // sampler binds to. Opened with the resolved pid (null when the terminal
    // never started), snapshotted with the identity the launch resolved to.
    // The whole write is swallowed: a locked database must never fail a
    // launch, and a launch that cannot record is simply unattributed.
    openProcessRun: (request, pid) => {
      try {
        const gs = graphCoordinatorStore;
        if (!gs) return undefined;
        const run = graphRunTicketStageAttempt(gs.db, request.graphRunId);
        if (!run) return undefined;
        // Which table `nodeRunId` names, from the request's own `runKind` — the
        // two id sequences overlap, so an ambiguous lookup would attribute a
        // planner's process to an unrelated node run (T693).
        const resolved = graphLaunchIdentity(gs.db, request);
        if (resolved === undefined) return undefined;
        const plannerLaunch = resolved.kind === 'planner';
        const processRun = openProcessRun(graphCoordinatorStore!, {
          ticketId: run.ticket_id,
          stageKey: 'impl',
          processId: plannerLaunch ? 'graph-planner' : 'graph-node',
          attempt: run.stage_attempt,
          ...processRunAttribution(request, resolved.identity),
          pid,
          startedAt: new Date().toISOString(),
        });
        if (plannerLaunch) {
          setPlannerRunProcessRunId(gs.db, request.nodeRunId, processRun.id);
        } else {
          setNodeRunProcessRunId(gs.db, request.nodeRunId, processRun.id);
        }
        return processRun.id;
      } catch (err) {
        logError('karst: opening the graph launch process_runs row failed', err);
        return undefined;
      }
    },
    closeProcessRun: (processRunId, status, at) => {
      try {
        finishProcessRun(graphCoordinatorStore!, processRunId, status, at);
      } catch (err) {
        logError('karst: closing the graph launch process_runs row failed', err);
      }
    },
    recordSession: (row) => {
      graphCoordinatorStore?.db
        .prepare(
          `INSERT INTO servers (ticket_id, repo, pid, status, cwd, started_at, kind)
           VALUES (?, ?, ?, 'running', ?, ?, 'agent')`,
        )
        .run(row.ticketId, row.repo, row.pid, row.cwd, row.startedAt);
    },
    facts: systemAsyncProcessFacts,
    now: () => new Date().toISOString(),
    debug: (message) => logger.debug(message),
    // A provider that exits before its session started is a LAUNCH failure, not
    // a session death (T693): park the node with the captured line.
    onLaunchFailed: parkGraphLaunchFailure(() => graphDriverDeps(), logError),
    // The launch diagnostic's identity (Slice-6 T3): the transport has no DB
    // handle, so the host resolves graph → project/ticket/attempt for it.
    graphIdentityOf: (graphRunId) => {
      const gs = graphCoordinatorStore;
      if (!gs) return undefined;
      return resolveGraphDiagnosticIdentity(gs.db, graphRunId);
    },
    hookChannelFor: graphUsage.hookChannelFor, // T1370 token accounting
  });

  /* ------------------------------------------------------------------ */
  /* Graph-run launch seam — the missing orchestration. A graph-approach   */
  /* ticket must START the graph (bootstrap planner → plan → compile →     */
  /* confirm → execute nodes), never open a plain implementation session.  */
  /* ------------------------------------------------------------------ */

  /** The effective `graph:` block of an approach (built-in overlay applied). */
  const graphApproachConfigFor = (approachId: string): GraphApproachConfig | undefined =>
    withBuiltInApproaches(currentManifest() ?? emptyManifest())
      .approaches?.find((a) => a.id === approachId)?.graph;

  const graphRunTicketId = (graphRunId: number): number =>
    (graphCoordinatorStore
      ? storeGraphRunTicketId(graphCoordinatorStore.db, graphRunId)
      : undefined) ?? 0;
  const graphRunApproachId = (graphRunId: number): string =>
    (graphCoordinatorStore
      ? storeGraphRunApproachId(graphCoordinatorStore.db, graphRunId)
      : undefined) ?? '';

  /** Immutable identity captured by one planner terminal's close fallback. */
  type GraphLaunchIdentity = {
    graphRunId: number;
    ticketId: number;
    plannerRunId: number;
    generation: string;
    capability: string;
    projectId: number;
    artifactRoot: string;
  };

  /** The driver's host bindings: transport, prompts, adapters, git, and the
   *  manifest/registry seams the pure driver cannot reach. */
  const graphDriverDeps = (): GraphDriverDeps => {
    const gs = graphCoordinatorStore;
    const tr = graphTransport;
    return {
      db: gs!.db,
      transaction: <T>(fn: () => T): T => runImmediateTransaction(gs!.db, fn),
      now: () => new Date().toISOString(),
      debug: (message) => logger.debug(message),
      graphConfigOf: graphApproachConfigFor,
      manifest: currentManifest() ?? emptyManifest(),
      ticketLaunchFieldsOf: (ticketId) => ticketLaunchFields(getTicket(gs!, ticketId)),
      artifactRootOf: graphArtifactRoot,
      graphEnvOf: (input) => {
        const route = graphRouteFor(input.graphRunId);
        return buildGraphSessionEnv({
          ticketId: graphRunTicketId(input.graphRunId),
          launchId: input.launchId,
          graphRunId: input.graphRunId,
          revisionId: input.revisionId,
          generation: input.generation,
          capability: input.capability,
          artifactRoot: input.artifactRoot,
          callbackUrl: route.url,
          callbackToken: route.token,
          cliPath: resolveGraphCliEntry(join(context.extensionUri.fsPath, 'dist', 'cli', 'main.js')),
          dbPath,
          projectId: currentProject()?.id ?? 0,
        });
      },
      adapterFor: (provider) =>
        instrument(resolveAdapter(provider as AgentProvider), provider as AgentProvider),
      transport: tr!,
      promptBytesOf: (identity) => {
        try {
          const resolved = resolveGraphPrompt(
            approachesDirOrThrow(),
            context.extensionUri.fsPath,
            identity,
          );
          return new Uint8Array(readFileSync(resolved.path));
        } catch {
          return undefined;
        }
      },
      writeSnapshot: (graphRunId, relativePath, bytes) => {
        const root = graphArtifactRoot(graphRunId);
        if (!root) return;
        const target = join(root, relativePath);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, bytes);
      },
      unlinkArtifact: (graphRunId, relativePath) => {
        const root = graphArtifactRoot(graphRunId);
        if (root) {
          try {
            rmSync(join(root, relativePath), { force: true });
          } catch (err) {
            logger.debug(`unlinkArtifact failed: ${String(err)}`);
          }
        }
      },
      readBytes: (graphRunId, relativeOrAbsolute) => {
        // Recorded artifact-instance `snapshot_path` values are absolute
        // (content-addressed under the root); relative paths (the plan
        // snapshot, diagnostics) resolve under the run's artifact root.
        const root = graphArtifactRoot(graphRunId);
        const target = isAbsolute(relativeOrAbsolute) ? relativeOrAbsolute : join(root, relativeOrAbsolute);
        try {
          return new Uint8Array(readFileSync(target));
        } catch {
          return undefined;
        }
      },
      // PROMPT-08 bounds the interactive-session launch seed only — this
      // graph surface is out of that ticket's scope, so it stays unbounded.
      // Drift is precomputed asynchronously (the render does no git).
      ticketContextOf: (ticketId) => ticketContextWithDrift(ticketId),
      visitMailboxOf: (ticketId) => visitMailboxFacts(localStore, ticketId),
      compileContextOf: (graphRunId, document) => graphCompileContext(graphRunId, document),
      manifestResolvedFor: (graphRunId) => graphManifestResolution(graphRunId),
      physicalDomainsOf: (graphRunId, document, nodeId) => {
        const node = document.nodes.find((n) => n.id === nodeId);
        if (!node || node.kind === 'join') return [];
        const config = graphApproachConfigFor(graphRunApproachId(graphRunId));
        const commands: AllowlistCommandAccess = new Map(
          Object.entries(config?.commands ?? {}).map(([id, def]) => [id, def.access] as const),
        );
        const worktreeByRepo = repoWorktreeIndex(graphDomainsFor(graphRunId));
        const physicalDomainOf = (repoName: string): string | null => {
          const worktreePath = worktreeByRepo.get(canonicalRepoId(repoName));
          return worktreePath
            ? domainKeyOf(canonicalPath(worktreePath), gitCommonDirFromFs(worktreePath))
            : null;
        };
        const domains =
          node.kind === 'agent'
            ? activationDomainKeys(
                { kind: 'agent', reads: node.resources.reads, writes: node.resources.writes },
                commands,
                physicalDomainOf,
              )
            : node.kind === 'command'
              ? activationDomainKeys(
                  { kind: 'command', command: node.command, repositories: node.repositories },
                  commands,
                  physicalDomainOf,
                )
              : [];
        return domains.map((d) => d.physicalDomain);
      },
      commandDefOf: (graphRunId, commandId) =>
        graphApproachConfigFor(graphRunApproachId(graphRunId))?.commands[commandId],
      runProcess,
      depsPreflightOf: graphDeps.preflight,
      plannerCwdOf: (graphRunId) => {
        const wt = listWorktreesByTicket(localStore, graphRunTicketId(graphRunId))[0];
        return wt ? { repo: wt.repo, cwd: wt.path } : undefined;
      },
      cwdForRepo: (graphRunId, repo) =>
        // The graph document claims repos by CANONICAL manifest name (a claim
        // canonicalizes at parse), and `worktrees.repo` stores the repo PATH —
        // so the name resolves through its repoPath, then through the canonical
        // index, which is what makes an uppercase manifest key claimable.
        repoWorktreeIndex(graphDomainsFor(graphRunId)).get(canonicalRepoId(repo)),
      gitCommonDirOf: gitCommonDirFromFs,
      workspaceOf: (graphRunId, nodeRunId, repo) =>
        (gs?.db
          .prepare(
            `SELECT cwd FROM approach_graph_workspaces
             WHERE graph_run_id = ? AND node_run_id = ? AND repo_name = ? ORDER BY id LIMIT 1`,
          )
          .get(graphRunId, nodeRunId, repo) as { cwd: string } | undefined)?.cwd,
      createWorkspace: (input) =>
        createNodeWorkspace(
          {
            db: gs!.db,
            transaction: <T>(fn: () => T): T => runImmediateTransaction(gs!.db, fn),
            git: defaultGitRunner,
            maxAggregateWorkspaceBytes:
              graphApproachConfigFor(graphRunApproachId(input.graphRunId))?.limits
                .maxAggregateWorkspaceBytes ?? DEFAULT_GRAPH_LIMITS.maxAggregateWorkspaceBytes,
            globalStorageRoot: context.globalStorageUri.fsPath,
            now: () => new Date().toISOString(),
            facts: systemAsyncProcessFacts,
            // @arch:GRAPHRUN: a clone gets the dependencies of its ticket worktree.
            provisionDeps: createDepsProvisioner({ manifest: currentManifest, run: runProcess, debug: (message) => logger.debug(message) }),
            ...graphPreserve,
            debug: (message) => logger.debug(message),
          },
          {
            projectSlug: currentProject()?.slug ?? 'unknown',
            ticketId: graphRunTicketId(input.graphRunId),
            graphRunId: input.graphRunId,
            nodeRunId: input.nodeRunId,
            domains: input.domains,
          },
        ),
      sessionNamingOf: (graphRunId, runId, kind) =>
        // Ticket name (manifest template) + role + node id; the brand mark.
        terminalNaming({
          name: graphSessionNameOf(
            {
              db: () => graphCoordinatorStore?.db,
              ticketNameOf: (id) =>
                terminalTicketName(getTicket(localStore, graphRunTicketId(id)), currentManifest()?.terminalNameTemplate),
              debug: (m) => logger.debug(m),
            },
            graphRunId,
            runId,
            kind,
          ),
          brandIcon,
        }),
      cliNodeCompletionCommand: () => `node ${envRef('KARST_GRAPH_CLI')} node complete`,
    };
  };

  /** G1b: whether this window's manifest is RESOLVED well enough to JUDGE a
   *  plan. `graphCompileContext` falls back to `emptyManifest()`, whose empty
   *  repository map turns every valid repository claim into
   *  `unknown-repository` and blocks the run permanently — so an unloaded
   *  manifest, or one that declares repositories yet resolves none to a
   *  worktree, must make the compile DECLINE rather than reject. A manifest
   *  that correctly declares zero repositories is resolved. */
  const graphManifestResolution = (
    graphRunId: number,
  ): { resolved: true } | { resolved: false; reason: string } => {
    const manifest = currentManifest();
    if (!manifest) return { resolved: false, reason: 'the manifest is not loaded in this window' };
    const declared = Object.keys(manifest.repositories ?? {});
    if (declared.length === 0) return { resolved: true };
    const worktrees = listWorktreesByTicket(localStore, graphRunTicketId(graphRunId));
    const resolved = resolveRepoWorktrees(manifest.repositories ?? {}, worktrees);
    if (resolved.length === 0) {
      return {
        resolved: false,
        reason: `no declared repository resolves to a worktree of ticket ${ticketRefOrUnknown(graphRunTicketId(graphRunId))}`,
      };
    }
    return { resolved: true };
  };

  /** The compile context for a graph run: profiles/commands/repositories from
   *  the live manifest, project maxima from the graph config, and
   *  `artifactFileExists` over the parsed document's declared staging paths. */
  const graphCompileContext = (graphRunId: number, document?: GraphDocument): CompileContext => {
    const approachId = graphRunApproachId(graphRunId);
    const config = graphApproachConfigFor(approachId);
    const manifest = currentManifest() ?? emptyManifest();
    const worktrees = listWorktreesByTicket(localStore, graphRunTicketId(graphRunId));
    // `worktrees.repo` stores the repo PATH, never the manifest name, so the
    // manifest names resolve through their own repoPath (the same resolution
    // `graphDomainsFor` uses — a monorepo's two entries sharing a repoPath
    // resolve to the one worktree).
    const repositories = new Map<string, ResolvedRepository>();
    // Keyed by the CANONICAL repository id — the one form a claim can carry —
    // so a manifest key of any casing is nameable by a graph document.
    for (const entry of resolveRepoWorktrees(manifest.repositories ?? {}, worktrees)) {
      const id = canonicalRepoId(entry.repoName);
      repositories.set(id, {
        id,
        root: '',
        domain: domainKeyOf(canonicalPath(entry.worktreePath), gitCommonDirFromFs(entry.worktreePath)),
      });
    }
    const profiles = new Map<string, ProfileTier>();
    for (const name of Object.keys(config?.profiles ?? {})) {
      profiles.set(name, name === 'expert' ? 'expert' : 'worker');
    }
    const commands = new Map<string, CommandDefinition>();
    for (const [id, def] of Object.entries(config?.commands ?? {})) {
      commands.set(id, {
        id,
        fingerprint: sha256HexCommand(def),
        access: def.access,
        timeoutSeconds: def.timeoutSeconds,
        permittedRepositories: Object.keys(manifest.repositories ?? {}).map(canonicalRepoId),
      });
    }
    const artifactPaths = new Map(
      (document?.artifacts ?? []).map((a) => [a.id, a.path]),
    );
    const root = graphArtifactRoot(graphRunId);
    const artifactFileExists = (artifactId: string): boolean => {
      const rel = artifactPaths.get(artifactId);
      if (!rel || !root) return false;
      try {
        return existsSync(join(root, rel));
      } catch {
        return false;
      }
    };
    return {
      profiles,
      commands,
      repositories,
      artifactFileExists,
      expertSpend: compileExpertSpend(
        config?.limits.maxReplans,
        graphCoordinatorStore?.db,
        graphRunId,
      ),
      spentNodeRuns: compileSpentNodeRuns(graphCoordinatorStore?.db, graphRunId),
      projectMaxima: {
        maxNodeRuns: config?.limits.maxNodeRuns ?? DEFAULT_GRAPH_LIMITS.maxNodeRuns,
        maxExpertRuns: config?.limits.maxExpertRuns ?? DEFAULT_GRAPH_LIMITS.maxExpertRuns,
        maxReplans: projectMaxReplans(config?.limits.maxReplans),
      },
    };
  };

  const sha256HexCommand = (def: GraphCommandConfig): string =>
    createHash('sha256')
      .update(
        JSON.stringify({ command: def.command, args: def.args, cwd: def.cwd, access: def.access, timeoutSeconds: def.timeoutSeconds, env: def.env ?? {} }),
      )
      .digest('hex');

  /** Drive the post-tick continuation of a graph run: accept a submitted plan,
   *  execute claimed node runs, and finish completing nodes. Called after every
   *  coordinator tick, a submit, a confirm, and a replan launch. */
  // A run parked `undecidable` (its manifest unresolved) looks identical to a
  // healthy run doing nothing unless it is named. Tracked per run so entry and
  // exit each log exactly once, never once per 15s tick: keyed by the reason
  // string, so a NEW reason (a different unresolved cause) is its own entry.
  const undecidableGraphRuns = new Map<number, string>();

  const driveGraphRunContinuationOnce = async (graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    try {
      const status = graphRunStatus(gs.db, graphRunId);
      if (status === undefined) return;
      // Pause gates the CONTINUATION, not the reconcile that precedes it:
      // reconcile only probes liveness and keeps the run's recorded state
      // honest (it spends no tokens), while continuation is what launches
      // planners, nodes and sessions. A paused ticket therefore stays
      // accurately reconciled and starts nothing.
      const pausedOwner = getTicket(localStore, graphRunTicketId(graphRunId));
      if (pausedOwner.pausedAt != null) {
        logger.debug(`[graph] run ${graphRunId}: continuation skipped — ticket is paused`);
        return;
      }
      if (status === 'planning') {
        const accepted = acceptSubmittedPlan(graphDriverDeps(), graphRunId);
        if (accepted.kind === 'undecidable') {
          // Nothing destructive: the run stays `planning` and the next tick
          // judges the same submission against a resolved manifest. Raised
          // above debug (a no-op unless debug mode is on) so a parked run is
          // visible, but only on entry into the state (or a reason change) —
          // never on every tick.
          if (undecidableGraphRuns.get(graphRunId) !== accepted.reason) {
            undecidableGraphRuns.set(graphRunId, accepted.reason);
            logger.warn(
              `[graph] run ${graphRunId}: plan left unjudged — ${accepted.reason}`,
            );
          }
          return;
        }
        if (undecidableGraphRuns.delete(graphRunId)) {
          logger.info(`[graph] run ${graphRunId}: plan is judgeable again — resuming`);
        }
        if (accepted.kind === 'repair-requested') {
          // G2: the same planner run gets its next compile attempt, re-prompted
          // with the diagnostics — asynchronously, on this tick's host seam.
          await launchPlannerRepairHost(graphRunId, accepted.plannerRunId, accepted.attempt);
          return;
        }
        if (accepted.kind === 'accepted') graphTabClosers.bootstrapPlanner(graphRunId);
        if (accepted.kind === 'accepted' || accepted.kind === 'rejected') {
          provider.refresh();
          dashboard.pushState(graphRunTicketId(graphRunId));
          const afterStatus = graphRunStatus(gs.db, graphRunId);
          if (afterStatus === 'running') {
            void runGraphCoordinatorTick(graphRunId);
          }
          settleGraphRun(gs.db, graphRunId);
        }
        return;
      }
      if (status === 'draining') {
        // T1322: a node that was live when the election drained the run
        // completes and integrates here (no successor). With the drain then
        // quiescent the N+1 planner is allocated at once; a drain that already
        // has its planner is left alone.
        await driveReplanDrain(
          { db: gs.db, driveCompletingNodes, relaunchReplanPlanner: relaunchReplanPlannerHost },
          graphRunId,
        );
        // A submitted replan planner lands revision N+1 here.
        const accepted = acceptSubmittedReplan(graphDriverDeps(), graphRunId);
        if (accepted.kind === 'accepted') {
          graphTabClosers.replanPlanner(graphRunId, accepted.revisionNumber);
          provider.refresh();
          dashboard.pushState(graphRunTicketId(graphRunId));
          void runGraphCoordinatorTick(graphRunId);
          return;
        }
        if (accepted.kind === 'repair-requested') {
          // H1: the rejected replan gets its next compile attempt on the SAME
          // planner run, re-prompted with the diagnostics — the identical
          // repair the bootstrap path takes, on the identical host seam.
          await launchPlannerRepairHost(graphRunId, accepted.plannerRunId, accepted.attempt);
          return;
        }
        if (accepted.kind === 'rejected') {
          // The repair is exhausted (or the submission was late): the run is
          // parked `blocked` by the driver, which is the one status the typed
          // Resume reaches. Write its stage block and surface it — a silent
          // rejection here was what left run 4 draining since 2026-08-16.
          logger.warn(
            `[graph] run ${graphRunId}: replan rejected — ${accepted.reason}`,
          );
          settleGraphRun(gs.db, graphRunId);
          provider.refresh();
          dashboard.pushState(graphRunTicketId(graphRunId));
        }
        return;
      }
      if (status === 'blocked') {
        settleGraphRun(gs.db, graphRunId);
        return;
      }
      if (status === 'running') {
        await driveReadyNodeRuns(graphDriverDeps(), graphRunId);
        driveCompletingNodes(graphRunId);
      }
    } catch (err) {
      logError(`karst: graph run continuation failed for run ${graphRunId}`, err);
    }
  };
  // One drive per graph run at a time. The coordinator tick, the planner tab
  // close, the recovery and the sweep all start a drive a few hundred ms apart;
  // in parallel they race on one node workspace. A call made during a drive
  // asks for one re-run after it.
  const driveGraphRunContinuation = perKeySingleFlight(driveGraphRunContinuationOnce);

  /** The ticket's current impl stage attempt — the attempt a new graph run is
   *  created with, and the one `karst node` measures a completion against
   *  (`cli/node.ts`'s `wrong-attempt`). ONE reader, so the launch guard and
   *  the launch itself can never disagree about which attempt is at stake. */
  const implAttemptOf = (ticketId: number): number =>
    (localStore.db
      .prepare("SELECT MAX(attempt) AS attempt FROM stages WHERE ticket_id = ? AND stage_key = 'impl'")
      .get(ticketId) as { attempt: number | null }).attempt ?? 0;

  /** Bootstrap a graph-approach ticket's first impl launch: create the run,
   *  launch the planner session, and retain terminal close as a submission
   *  fallback for older or interrupted planner prompts. */
  const launchGraphRun = async (ticketId: number): Promise<boolean> => {
    const gs = graphCoordinatorStore;
    const t = getTicket(localStore, ticketId);
    if (!gs || !t.approach || t.stageCurrent !== 'impl') return false;
    const attempt = implAttemptOf(ticketId);
    const result = await bootstrapAndLaunchPlanner(graphDriverDeps(), {
      ticketId,
      stageAttempt: attempt,
      approachId: t.approach,
      projectSlug: currentProject()?.slug ?? 'unknown',
    }).catch((err) => {
      logError(`karst: graph bootstrap for ticket ${formatId('ticket', ticketId)} failed`, err);
      return { kind: 'failed' as const, reason: 'planner session could not start' };
    });
    if (result.kind !== 'launched') {
      const reason = result.reason;
      logger.warn(`karst: graph launch for ticket ${formatId('ticket', ticketId)} failed: ${reason}`);
      void toast.error(
        `${toastLabel(ticketId)}: the graph run could not start (${reason}). Check the ticket setup, then start it again.`,
      );
      return false;
    }
    const identity: GraphLaunchIdentity = {
      graphRunId: result.graphRunId,
      ticketId,
      plannerRunId: result.plannerRunId,
      generation: result.generation,
      capability: result.capability,
      projectId: currentProject()?.id ?? 0,
      artifactRoot: graphArtifactRoot(result.graphRunId),
    };
    // The run's node sessions work in the host worktree (D170): a launch session records its
    // placement, a graph run leaves no such launch, so the graph start records it here (T1286).
    sandboxLife.recordGraphStartPlacement(ticketId);
    attachPlannerCloseFallback(result.session, identity);
    result.session.terminal?.show();
    provider.refresh();
    dashboard.pushState(ticketId);
    logger.info(`karst: graph run ${result.graphRunId} launched for ticket ${formatId('ticket', ticketId)}`);
    return true;
  };

  /** Terminal-close fallback for a planner that did not complete the explicit
   *  CLI submission. The immutable launch identity prevents a late close from
   *  submitting on behalf of a newer planner. */
  const attachPlannerCloseFallback = (
    session: { terminal?: { onDidClose(handler: (exitCode?: number) => void): void } },
    identity: GraphLaunchIdentity,
  ): void => {
    session.terminal?.onDidClose(() => {
      void (async () => {
        const env: Record<string, string | undefined> = {
          KARST_GRAPH_PROJECT: String(identity.projectId),
          KARST_TICKET_ID: String(identity.ticketId),
          KARST_GRAPH_RUN_ID: String(identity.graphRunId),
          KARST_LAUNCH_ID: String(identity.plannerRunId),
          KARST_GRAPH_GENERATION: identity.generation,
          KARST_GRAPH_CAPABILITY: identity.capability,
          KARST_GRAPH_ARTIFACT_ROOT: identity.artifactRoot,
        };
        try {
          const plannerStatus = graphCoordinatorStore
            ? plannerRunStatus(graphCoordinatorStore.db, identity.plannerRunId)
            : undefined;
          if (plannerStatus !== 'submitted') {
            const out = runGraphCommand(graphCoordinatorStore!, env, ['graph', 'submit']);
            const parsed = JSON.parse(out) as { ok: boolean; rejected?: string; reason?: string };
            if (!parsed.ok) {
              logger.warn(
                `karst: graph submit rejected (${parsed.rejected ?? 'unknown'}) — ${parsed.reason ?? ''}`,
              );
            }
          }
        } catch (err) {
          logError('karst: graph submit on planner close failed', err);
        }
        await driveGraphRunContinuation(identity.graphRunId);
      })();
    });
  };

  /** G3: the compile diagnostics section of a planner prompt. `blockInvalidPlan`
   *  (and the repair path) write `diagnostics/planner-<id>.json`; this is the
   *  one reader. Prompt composition stays in the host — the driver only
   *  exposes the raw strings. `plannerRunId` addresses a specific run's
   *  diagnostics; without one the NEWEST planner run's file for the graph run
   *  is used (the replan case, where the failed planner is a prior run). */
  const graphDiagnosticsSection = (
    graphRunId: number,
    plannerRunId?: number,
  ): string | undefined => {
    const gs = graphCoordinatorStore;
    if (!gs) return undefined;
    const deps = graphDriverDeps();
    const candidates =
      plannerRunId !== undefined ? [plannerRunId] : plannerRunIdsForGraphRun(gs.db, graphRunId);
    for (const id of candidates) {
      const diagnostics = readPlannerDiagnostics(deps, graphRunId, id);
      if (diagnostics.length === 0) continue;
      return compileDiagnosticsSection(diagnostics);
    }
    return undefined;
  };

  /** Refuse to launch a graph planner session with no resolved worktree —
   *  cwd/repo `''` is not a recoverable state, it is an agent spawned nowhere.
   *  Shared by all three planner-launch host bindings below: the durable
   *  graph-run/planner-run state is left exactly as it was (still `blocked`/
   *  `planning`/`draining`), so the next reconcile or sweep tick retries the
   *  SAME launch once the worktree exists — no separate "worktree missing"
   *  state is invented. */
  const resolveGraphLaunchWorktree = (
    graphRunId: number,
    ticketId: number,
  ): { path: string; repo: string } | undefined => {
    const wt = listWorktreesByTicket(localStore, ticketId)[0];
    if (!wt) {
      logger.warn(
        `karst: graph run ${graphRunId} (ticket ${formatId('ticket', ticketId)}): refusing to launch a planner — no worktree resolved yet; will retry`,
      );
      return undefined;
    }
    return { path: wt.path, repo: wt.repo };
  };

  /** G2's host half: re-prompt the SAME bootstrap planner run for its next
   *  compile attempt, carrying the compiler's diagnostics. No new planner run
   *  is allocated (so no planner-run or expert-run budget is charged); the
   *  driver already recorded the attempt and moved the planner run to the
   *  `blocked` status a re-prompt claims from. */
  const launchPlannerRepairHost = async (
    graphRunId: number,
    plannerRunId: number,
    attempt: number,
  ): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    const deps = graphDriverDeps();
    const base = deps.promptBytesOf('karst-graph-planner');
    const diagnostics = graphDiagnosticsSection(graphRunId, plannerRunId);
    const prompt = [
      base === undefined ? '# Graph Planner' : new TextDecoder().decode(base),
      // PROMPT-08 bounds the interactive-session launch seed only; this
      // graph-planner retry prompt is out of that ticket's scope.
      await ticketContextWithDrift(graphRunTicketId(graphRunId)),
      plannerVocabularyFor(() => graphCompileContext(graphRunId), graphArtifactRoot(graphRunId), (m) => logger.debug(m)),
      diagnostics ?? 'The compiler rejected the previous `graph.json`.',
      `This is compile attempt ${attempt + 1}: write a corrected \`graph.json\` and submit it again.`,
      PLANNER_SUBMIT_INSTRUCTION,
    ].filter(Boolean).join('\n\n');
    const worktree = resolveGraphLaunchWorktree(graphRunId, graphRunTicketId(graphRunId));
    if (!worktree) return;
    const result = await launchReplanPlanner(deps, {
      graphRunId,
      plannerRunId,
      generation: '',
      capability: '',
      prompt,
      cwd: worktree.path,
      repo: worktree.repo,
      isRepair: true,
    }).catch((err) => {
      logError(`karst: planner compile repair failed for run ${graphRunId}`, err);
      return { kind: 'failed' as const, reason: 'planner session could not start' };
    });
    if (result.kind === 'launched') {
      const identity: GraphLaunchIdentity = {
        graphRunId,
        ticketId: graphRunTicketId(graphRunId),
        plannerRunId,
        generation: result.generation,
        capability: result.capability,
        projectId: currentProject()?.id ?? 0,
        artifactRoot: graphArtifactRoot(graphRunId),
      };
      attachPlannerCloseFallback(result.session, identity);
      result.session.terminal?.show();
      provider.refresh();
      dashboard.pushState(graphRunTicketId(graphRunId));
      logger.info(
        `karst: graph run ${graphRunId} planner re-prompted with the compile diagnostics (attempt ${attempt + 1})`,
      );
    } else if (result.kind === 'failed') {
      logError(
        `karst: planner compile repair failed for run ${graphRunId}`,
        new Error(result.reason),
      );
    }
  };

  /** Launch the elected replan planner (Slice-4 T5): the election produced a
   *  launch request with the replan reasons as a file artifact; compose the
   *  prompt and start the session through the driver. */
  const launchReplanPlannerHost = async (launch: ReplanLaunchRequest): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    const base = graphDriverDeps().promptBytesOf('karst-graph-planner');
    // G3: a replan elected from `graph-plan-invalid` used to re-run a planner
    // that had never been told what was wrong — the diagnostics were written
    // where nothing read them. They travel with the replan prompt now.
    const diagnostics = graphDiagnosticsSection(launch.graphRunId);
    const prompt = [
      base === undefined ? '# Graph Replanner' : new TextDecoder().decode(base),
      await ticketContextWithDrift(graphRunTicketId(launch.graphRunId)),
      // The skill calls the legal-values block authoritative, so a replanner
      // must get it too — this is the path where a plan is rewritten after a
      // failure, exactly where guessing an id costs another cycle.
      plannerVocabularyFor(() => graphCompileContext(launch.graphRunId), graphArtifactRoot(launch.graphRunId), (m) => logger.debug(m)),
      `Replan the graph (superseding revision ${launch.priorRevisionNumber}). The replan reasons and prior plan evidence are under the artifact root: ${launch.reasonsSnapshotPath}. Its claimViolations list names each node that wrote outside its declared write claims, the path and the declared claims: claim the path or move the work.`,
      'Its preservedWork list names work that was cut off before it was integrated: the node, the patch (a path under the artifact root) and the changed paths. Plan the remaining work, and use the patch as a start.',
      ...(diagnostics ? [diagnostics] : []),
      PLANNER_SUBMIT_INSTRUCTION,
    ].filter(Boolean).join('\n\n');
    const worktree = resolveGraphLaunchWorktree(launch.graphRunId, graphRunTicketId(launch.graphRunId));
    if (!worktree) return;
    const result = await launchReplanPlanner(graphDriverDeps(), {
      graphRunId: launch.graphRunId,
      plannerRunId: launch.plannerRunId,
      generation: '',
      capability: '',
      prompt,
      cwd: worktree.path,
      repo: worktree.repo,
    }).catch((err) => {
      logError(`karst: replan planner launch failed for run ${launch.graphRunId}`, err);
      return { kind: 'failed' as const, reason: 'planner session could not start' };
    });
    if (result.kind === 'launched') {
      const identity: GraphLaunchIdentity = {
        graphRunId: launch.graphRunId,
        ticketId: graphRunTicketId(launch.graphRunId),
        plannerRunId: launch.plannerRunId,
        generation: result.generation,
        capability: result.capability,
        projectId: currentProject()?.id ?? 0,
        artifactRoot: graphArtifactRoot(launch.graphRunId),
      };
      attachPlannerCloseFallback(result.session, identity);
      result.session.terminal?.show();
      provider.refresh();
      dashboard.pushState(graphRunTicketId(launch.graphRunId));
    } else if (result.kind === 'failed') {
      logError(`karst: replan planner launch failed for run ${launch.graphRunId}`, new Error(result.reason));
      void toast.error(
        `${toastLabel(graphRunTicketId(launch.graphRunId))}: the replan could not start (${result.reason}).`,
      );
    }
  };

  /** Launch a fresh bootstrap planner after the `planner-relaunch` recovery:
   *  the recovery already re-opened the run to `planning` and allocated the
   *  new bootstrap planner run; this host binding composes the bootstrap prompt
   *  and starts the session through the same driver seam as a replan. */
  const launchBootstrapRelaunchHost = async (launch: BootstrapRelaunchRequest): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    const base = graphDriverDeps().promptBytesOf('karst-graph-planner');
    const prompt = [
      base === undefined ? '# Graph Planner' : new TextDecoder().decode(base),
      await ticketContextWithDrift(graphRunTicketId(launch.graphRunId)),
      plannerVocabularyFor(() => graphCompileContext(launch.graphRunId), graphArtifactRoot(launch.graphRunId), (m) => logger.debug(m)),
      PLANNER_SUBMIT_INSTRUCTION,
    ].filter(Boolean).join('\n\n');
    const worktree = resolveGraphLaunchWorktree(launch.graphRunId, graphRunTicketId(launch.graphRunId));
    if (!worktree) return;
    const result = await launchReplanPlanner(graphDriverDeps(), {
      graphRunId: launch.graphRunId,
      plannerRunId: launch.plannerRunId,
      generation: '',
      capability: '',
      prompt,
      cwd: worktree.path,
      repo: worktree.repo,
    }).catch((err) => {
      logError(`karst: bootstrap relaunch failed for run ${launch.graphRunId}`, err);
      return { kind: 'failed' as const, reason: 'planner session could not start' };
    });
    if (result.kind === 'launched') {
      const identity: GraphLaunchIdentity = {
        graphRunId: launch.graphRunId,
        ticketId: graphRunTicketId(launch.graphRunId),
        plannerRunId: launch.plannerRunId,
        generation: result.generation,
        capability: result.capability,
        projectId: currentProject()?.id ?? 0,
        artifactRoot: graphArtifactRoot(launch.graphRunId),
      };
      attachPlannerCloseFallback(result.session, identity);
      result.session.terminal?.show();
      provider.refresh();
      dashboard.pushState(graphRunTicketId(launch.graphRunId));
    } else if (result.kind === 'failed') {
      logError(`karst: bootstrap relaunch failed for run ${launch.graphRunId}`, new Error(result.reason));
      void toast.error(
        `${toastLabel(graphRunTicketId(launch.graphRunId))}: the graph plan could not start (${result.reason}).`,
      );
    }
  };

  // Reload/crash reconcile (Slice 4 Task 3): one pass over every graph run
  // applying the crash matrix, next to the coordinator sweep. Process facts
  // are the real OS probes and `resumePipeline` is the completion pipeline —
  // reconcile itself stays host-agnostic. Safe under concurrency: every
  // mutation is a durable conditional claim, so another window's live process
  // is left alone by attribution, never by this window's bookkeeping.
  //
  // The reconcile deps are built ONCE here and shared by every call of
  // `reconcileGraphRuns` — the immediate `runGraphReconcileSweep()` at
  // activation and its own `GRAPH_RECONCILE_INTERVAL_MS` timer — one
  // construction, so a field added to one call site can never drift from
  // another.
  const graphReconcileDeps = (): ReconcileGraphRunDeps => {
    const gs = graphCoordinatorStore!;
    return {
      db: gs.db,
      transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
      now: () => new Date().toISOString(),
      debug: (message) => logger.debug(message),
      facts: systemAsyncProcessFacts,
      killTree: systemKillTree,
      sessionFor: (nodeRunId) => graphSessionFor(nodeRunId),
      preserveWork: graphPreserve.preserveNode,
      resumePipeline: (nodeRunId) => {
        const graphRunId = nodeRunGraphRunId(gs.db, nodeRunId);
        if (graphRunId === undefined) return;
        const deps = graphCompletionPipelineDeps(graphRunId);
        if (!deps) return;
        void runCompletionPipeline(deps, { graphRunId, nodeRunId })
          .then((result) => graphTabClosers.node(graphRunId, nodeRunId, result))
          .catch((err) => logError(`karst: resumed completion pipeline failed for node ${nodeRunId}`, err));
      },
      relaunchPlanner: (graphRunId) => void relaunchBootstrapPlannerHost(graphRunId),
      relaunchReplanPlanner: (graphRunId) => void relaunchReplanPlannerHost(graphRunId),
      // G2/1: the sweep-driven half of the fire-once compile re-prompt — a
      // planner run stuck `blocked` because the accept-path launch never
      // happened or died in flight is re-prompted through the SAME host seam
      // the live accept path uses. The single-flight claim is the
      // `blocked → launching` CAS already inside `launchReplanPlanner`
      // (`claimPlannerLaunch`), so a raced double-fire is safe by construction.
      relaunchCompileRepair: (graphRunId, plannerRunId, attempt) =>
        void launchPlannerRepairHost(graphRunId, plannerRunId, attempt),
    };
  };

  /** Relaunch a DRAINING run's replan planner whose session reconcile proved
   *  demonstrably gone. `draining` is the one run status nothing else ever
   *  leaves — only the replan planner's accepted submission does — so a lost
   *  replan planner strands the ticket exactly as a lost bootstrap planner
   *  strands a planning run. `beginReplanPlannerRun` is the SAME allocator the
   *  replan election uses (it re-checks `draining` + quiescence itself, and
   *  the reconcile pass has already marked the dead planner `stale`, so the
   *  one-planner rule is satisfied), and the launch goes through the same host
   *  seam. Never throws — reconcile fires it and forgets. */
  const relaunchReplanPlannerHost = async (graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    try {
      const rd = graphRecoveryDeps(graphRunId);
      if (!rd.readPrompt || !rd.writeSnapshot || !rd.plannerPromptPath || rd.ticketContext === undefined) {
        return; // the planner launch seams are unwired — nothing to launch
      }
      await graphPreserve.preserveReplanRequesters(graphRunId);
      const begun = beginReplanPlannerRun(
        {
          db: gs.db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
          now: () => new Date().toISOString(),
          debug: (message) => logger.debug(message),
          writeSnapshot: rd.writeSnapshot,
          readPrompt: rd.readPrompt,
          promptPath: rd.plannerPromptPath,
          ticketContext: rd.ticketContext,
          preservedWorkOf: rd.preservedWorkOf,
        },
        { graphRunId },
      );
      if (!begun.ok) {
        logger.debug(`[graph] replan planner relaunch deferred for run ${graphRunId}: ${begun.reason}`);
        return;
      }
      await launchReplanPlannerHost(begun.launch);
    } catch (err) {
      logError(`karst: graph replan planner relaunch failed for run ${graphRunId}`, err);
    }
  };

  /** Relaunch a planning run's bootstrap planner whose session reconcile proved
   *  demonstrably gone: allocate a NEW bootstrap planner run on the SAME
   *  `planning` run and start its session, retaining its immutable launch
   *  identity for the terminal-close fallback. Never
   *  throws — both reconcile callers fire it and forget. */
  const relaunchBootstrapPlannerHost = async (graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    const ticketId = storeGraphRunTicketId(gs.db, graphRunId);
    if (ticketId === undefined) return;
    const result = await relaunchBootstrapPlanner(graphDriverDeps(), { graphRunId }).catch((err) => {
      logError(`karst: graph planner relaunch failed for run ${graphRunId}`, err);
      return { kind: 'failed' as const, reason: 'planner session could not start' };
    });
    if (result.kind === 'launched') {
      const identity: GraphLaunchIdentity = {
        graphRunId,
        ticketId,
        plannerRunId: result.plannerRunId,
        generation: result.generation,
        capability: result.capability,
        projectId: currentProject()?.id ?? 0,
        artifactRoot: graphArtifactRoot(graphRunId),
      };
      attachPlannerCloseFallback(result.session, identity);
      result.session.terminal?.show();
      provider.refresh();
      dashboard.pushState(ticketId);
      logger.info(`karst: graph run ${graphRunId} planner relaunched for ticket ${formatId('ticket', ticketId)}`);
    } else if (result.kind === 'no-op') {
      logger.warn(`karst: graph planner relaunch for run ${graphRunId} was a no-op (run no longer planning)`);
    } else {
      logError(`karst: graph planner relaunch for run ${graphRunId} failed`, new Error(result.reason));
    }
  };

  // A run belongs to a project, so a window with none resolved correctly
  // skips the graph sweep and reconcile entirely (that skip is the very fix
  // f3b648e made — driving another project's run is the bug). The SILENCE
  // was not correct: this is the one funnel both the coordinator tick and
  // the reconcile pass resolve their project through, so the transition into
  // and out of "no project" logs exactly once each way, never once per tick.
  let graphSweepIdleForProject = false;
  const graphSweepProject = (): ReturnType<typeof currentProject> => {
    const project = currentProject();
    if (!project) {
      if (!graphSweepIdleForProject) {
        graphSweepIdleForProject = true;
        logger.info('[graph] sweep idle — no project resolved for this window');
      }
      return undefined;
    }
    if (graphSweepIdleForProject) {
      graphSweepIdleForProject = false;
      logger.info(`[graph] sweep resumed — project ${project.id} resolved`);
    }
    return project;
  };

  // G1b: scoped to this window's project and to non-terminal statuses
  // (`reconcilableGraphRunIds`) — the registry is shared by every IDE window
  // (`docs/arch/store-and-schema.md`), so an unscoped listing here reconciles
  // and drives continuation for other projects' runs too, including ones
  // already `closed`. `draining` stays in the eligible set: it is the one
  // status nothing else ever leaves (commit 2f7f741).
  const reconcileGraphRuns = async (): Promise<void> => {
    const gs = graphCoordinatorStore;
    const project = graphSweepProject();
    if (!gs || !project) return;
    try {
      await sweepOrphanGraphRuns(
        {
          db: gs.db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
          facts: systemAsyncProcessFacts,
          killTree: systemKillTree,
          debug: (m) => logger.debug(m),
        },
        project.id,
      );
      const runIds = reconcilableGraphRunIds(gs.db, { projectId: project.id }, (m) => logger.debug(m));
      for (const graphRunId of runIds) {
        const result = await reconcileGraphRun(graphReconcileDeps(), { graphRunId });
        if (
          result.transitions > 0 ||
          result.resumed.length > 0 ||
          result.reverted.length > 0 ||
          result.cancelledTokens > 0
        ) {
          logger.info(
            `[graph] reconcile: run ${graphRunId} → ${result.status}` +
              ` (${result.transitions} transition${result.transitions === 1 ? '' : 's'}, ` +
              `${result.cancelledTokens} token${result.cancelledTokens === 1 ? '' : 's'} cancelled, ` +
              `resumed ${result.resumed.length}, reverted ${result.reverted.length})`,
          );
        }
        // A run this pass blocked — a dead node OR a dead bootstrap planner —
        // gets its `approach-graph-failed` stage block written now, so the
        // dashboard offers the typed graph-recovery Resume (the reconcile
        // wrapper is the one place a reconcile-created block is observed).
        if (result.status === 'blocked') {
          settleGraphRun(gs.db, graphRunId);
        }
        await driveGraphRunContinuation(graphRunId);
      }
    } catch (err) {
      logError('karst: graph reconcile sweep failed', err);
    }
  };
  // G4/INFO-6: the graph coordinator sweep is its OWN tick, independent of
  // `runPrSync`'s GitHub calls — a throw from `syncPrStatuses` (offline, no
  // auth, rate limit) must never starve the graph of the one path that
  // brings a stalled run back (a wake-up hit a dead port, a session died
  // between activations). Its own re-entrancy guard drops a tick that lands
  // while a slow sweep is still going; its try/catch means one failure only
  // delays the next tick, never the graph's own liveness promise.
  //
  // The cheap half (re-attach + claim/token bookkeeping, no OS process
  // probes) runs every GRAPH_SWEEP_INTERVAL_MS. The reconcile pass — async OS
  // process-liveness probes per run — is materially more expensive and rides
  // its own, slower GRAPH_RECONCILE_INTERVAL_MS (60s, the rate both shared
  // before this split), plus once at activation (below). A completion
  // committed to the database is still always eventually scheduled: the
  // reconcile pass is what recovers a DEAD session, and the coordinator tick
  // is what drives a run whose session is alive and already progressing —
  // neither guarantee depends on the other's cadence.
  let graphSweepRunning = false;
  const runGraphSweep = async (): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    if (graphSweepRunning) return;
    graphSweepRunning = true;
    try {
      // Re-attach sessions a terminal revival delivered after the last sweep
      // (the "coordinator re-attaches it on the next sweep" promise), then
      // tick the runs whose continuation the coordinator owns.
      await reattachGraphSessions();
      const project = graphSweepProject();
      if (project) {
        await autoRecoverGraphBlocks(gs, project.id);
        let graphRuns: number[] = [];
        try {
          graphRuns = activeGraphRunIds(gs.db, { projectId: project.id });
        } catch (e) {
          logError('karst: graph run listing failed', e);
        }
        for (const graphRunId of graphRuns) {
          void runGraphCoordinatorTick(graphRunId);
        }
        // The handoff back to the stage driver. A graph ticket's impl marker
        // advances it to `uat`, and from that instant the driver owns it — but
        // the marker is fired by the `karst` CLI in another process or by the
        // Inside button, so no hook, session close, unpause or activation
        // kicks `maybeDrive` and the ticket sits at a gate that never starts.
        // This sweep is the one place that sees a run leave graph ownership,
        // so it is where the kick belongs; `driveTicket`'s single-flight guard
        // makes the repeat on the next tick a no-op.
        try {
          for (const parked of awaitingImplMarkerRuns(gs.db, { projectId: project.id })) {
            autoFireImplMarker(parked.ticketId, parked.graphRunId);
          }
        } catch (e) {
          logError('karst: graph auto impl marker failed', e);
        }
        try {
          for (const ticketId of ticketsAwaitingGraphDrive(gs.db, { projectId: project.id })) {
            maybeDrive(ticketId, 'graph-handoff');
          }
        } catch (e) {
          logError('karst: graph handoff selection failed', e);
        }
      }
    } catch (err) {
      logError('karst: graph coordinator sweep failed', err);
    } finally {
      graphSweepRunning = false;
    }
  };

  let graphReconcileRunning = false;
  const runGraphReconcileSweep = async (): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    if (graphReconcileRunning) return;
    graphReconcileRunning = true;
    try {
      // A run whose session DIED — not a revived terminal, which the
      // coordinator sweep's re-attach handles — is recovered by the
      // reconcile crash matrix, so a death mid-run is brought back here, not
      // only at the next activation.
      await reconcileGraphRuns();
    } catch (err) {
      logError('karst: graph reconcile sweep failed', err);
    } finally {
      graphReconcileRunning = false;
    }
  };

  void runGraphSweep();
  void runGraphReconcileSweep();
  const graphSweepTimer = setInterval(() => void runGraphSweep(), GRAPH_SWEEP_INTERVAL_MS);
  const graphReconcileTimer = setInterval(() => void runGraphReconcileSweep(), GRAPH_RECONCILE_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(graphSweepTimer) });
  context.subscriptions.push({ dispose: () => clearInterval(graphReconcileTimer) });

  // The Inside Stop binding (Slice 3 Task 11): terminates every live session
  // of the ticket's active graph through the supervised transport, then moves
  // the run `running → draining` — the coordinator's own drain. NEVER to
  // `blocked`: a stop is a deliberate halt, not a fault the Resume would
  // retry.
  stopGraphRun = async (ticketId: number, graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    const tr = graphTransport;
    if (!gs || !tr) return;
    const run = stoppableGraphRunFor(gs.db, ticketId, graphRunId);
    if (!run) return;
    try {
      const result = await stopActiveGraph(
        {
          db: gs.db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
          transport: tr,
          sessionsFor: (graphRunId) =>
            tr.sessions().filter((s) => s.graphRunId === graphRunId),
          facts: systemAsyncProcessFacts,
          killTree,
          debug: (message) => logger.debug(message),
        },
        { ticketId, graphRunId: run.graphRunId },
      );
      logger.info(
        `[graph] stop: run ${result.graphRunId} outcome=${result.outcome} drained=${result.drained} terminated=${result.terminated} refused=${result.refused}`,
      );
      // The message states what happened. A run whose live process this window
      // cannot reach was NOT stopped, and saying so is the whole point of the
      // outcome: draining it would strand it behind a false success.
      const stop = graphStopToast(toastLabel(ticketId), result);
      void (stop.level === 'info' ? toast.info(stop.text) : toast.warn(stop.text));
      provider.refresh();
      dashboard.pushState(ticketId);
    } catch (err) {
      logError(`karst: graph stop failed for ticket ${ticketId}`, err);
    }
  };

  // H2: the deliberate restart of a Stop-drained run. `draining` is the one
  // status nothing else leaves, and a Stop enters it with no replan planner to
  // leave it — so without this the halt was permanent. Never automatic: the
  // user stopped these agents, so only a click starts them again.
  restartGraphRun = async (ticketId: number, graphRunId: number): Promise<void> => {
    const gs = graphCoordinatorStore;
    if (!gs) return;
    try {
      const result = restartStoppedGraph(
        {
          db: gs.db,
          transaction: <T>(fn: () => T): T => runImmediateTransaction(gs.db, fn),
          debug: (message) => logger.debug(message),
        },
        { ticketId, graphRunId },
      );
      logger.info(`[graph] restart: run ${result.graphRunId} outcome=${result.outcome}`);
      if (!result.restarted) {
        void toast.warn(
          result.outcome === 'replan-in-flight' || result.outcome === 'replan-pending'
            ? `${toastLabel(ticketId)}: the graph waits for a new plan. It resumes when the plan is ready.`
            : `${toastLabel(ticketId)}: Karst could not restart the graph run. Check the ticket and try again.`,
        );
        return;
      }
      provider.refresh();
      dashboard.pushState(ticketId);
      // The restart's own continuation: the entry/pending tokens of the still
      // active revision are claimed and its ready nodes launched on this tick,
      // never only at the next 15s sweep.
      void runGraphCoordinatorTick(graphRunId);
    } catch (err) {
      logError(`karst: graph restart failed for ticket ${ticketId}`, err);
    }
  };

  // Write the current endpoint URL so revived Codex sessions discover the live
  // port instead of POSTing to a stale one left over from before the reload.
  writeCurrentEndpoint(settingsDir, endpoint.url, projectEndpointKey(currentProject()?.slug));

  // Activation sweep: resume any ticket already parked at a gate. Recovers a ticket
  // stranded when the trigger that would normally kick the driver never arrived
  // (dead/stale hook port, IDE closed mid-gate) — every window reload becomes a
  // self-heal, without inferring any verdict (§5.4-safe).
  //
  // Scoped to this window's project: driving a ticket opens terminals and runs
  // gates against *this* window's manifest, so sweeping another project's
  // tickets would resolve their services against the wrong repo paths.
  const startupProject = currentProject();
  if (startupProject) {
    // The project's own tickets — the stranded-fix sweep above is GLOBAL (the
    // registry is shared by every window), so the drive set must be narrowed to
    // THIS window's project before any terminal is opened or manifest resolved:
    // driving another project's ticket would resolve its services against the
    // wrong repo paths, exactly what the ticketsToSweep scoping prevents.
    const projectTicketIds = new Set(
      listTickets(localStore, { projectId: startupProject.id }).map((t) => t.id),
    );
    for (const id of ticketsToSweep(
      listTickets(localStore, { projectId: startupProject.id }),
    )) {
      maybeDrive(id, 'activation-sweep');
    }
    // Stranded fix tickets the round sweep above interrupted (a crash, not a
    // wait) are driven straight through the driver, which reopens the round
    // within budget and resumes the fix. `driver.begin` single-flights any
    // overlap, and a stranded fix ticket is never selected by `ticketsToSweep`
    // anyway.
    for (const id of strandedFixResumes) {
      if (!projectTicketIds.has(id)) continue;
      logger.info(`stage driver: activation-sweep → reopen interrupted fix round for ticket ${id}`);
      void driveTicket(id);
    }
    // A fix the drain held (@arch:DRAIN-01) rests at fix with a pending round; the in-memory hold
    // did not survive the reload, so the round is the durable record. `driver.begin` single-flights.
    for (const id of ticketsWithPendingFix(localStore, startupProject.id)) {
      if (strandedFixResumes.has(id)) continue;
      logger.info(`stage driver: activation-sweep → start the pending fix of ticket ${id}`);
      void driveTicket(id);
    }
  }

  // ONE host seam for running the ship saga, shared by the dashboard's
  // confirm-ship click and the stranded-ship recovery below: the PRs are open
  // and the branch pushed — the irreversible part succeeded, and ship's own
  // settle may already have walked the ticket through to `done` when there was
  // nothing to merge; that is the one case the status push fires from here.
  // Everything else waits for the merge sweep. The fresh snapshot that follows
  // carries the real commit/push/pr/merge ledger, so the transient 'ship'
  // overlay is superseded and retired rather than left past its snapshot.
  // `warn` says whether a failed provider status push raises a toast: the
  // click asks for one (it owns the user's attention), the activation sweep
  // does not (its failures are logged like every other sweep's).
  const runShipSaga = async (
    ticketId: number,
    warn = false,
    shipOpts: { repos?: readonly string[]; unattended?: boolean; deliver?: boolean } = {},
  ): Promise<void> => {
    guardShipStart(drain, ticketId, (m) => logger.debug(m)); // throws while draining: no caller reports a ship that did not run
    // Live from the check, so the drain never sees 0 between the check and the ship run row (@arch:DRAIN-01).
    await drain.track(() => runShipSagaTracked(ticketId, warn, shipOpts));
  };
  const runShipSagaTracked = async (
    ticketId: number,
    warn: boolean,
    shipOpts: { repos?: readonly string[]; unattended?: boolean; deliver?: boolean },
  ): Promise<void> => {
    // WHO asked decides whether new work is delivered into a PR that is already
    // open. A human re-shipping a ticket whose PR is live wants the new commits
    // pushed onto it (FIX-46); an activation sweep resuming a ship whose host
    // died does not get to make that call, because delivery COMMITS whatever is
    // uncommitted in the worktree and pushes it to a branch under human review.
    // So the sweep delivers only while a ship-sourced recovery round is live —
    // the case where the new work is exactly what the round was opened to make.
    clearCiRound(localStore, ticketId); // a click or an auto re-ship spends the mark (T1095)
    await sandboxLife.assertInSync(ticketId, false); // F12: the agent's commits after its marker reach the host before ship
    const deliverToOpenPr = shipOpts.deliver === true || (shipOpts.unattended
      ? activeRecoverySeries(localStore, ticketId, 'ship') !== null
      : hasCompletedShipRun(localStore, ticketId));
    await runShipTicket(
      localStore,
      {
        ticketId,
        manifest: currentManifest(),
        // Task 3: the configured pr-description process, resolved once. Its
        // adapter AND identity snapshot drive the description step; NULL
        // (enabled: false) skips the AI step for the deterministic fallback.
        syncParent: (pid) => sandboxLife.ensureInSync(pid, false), prDescriptionProcess: prDescriptionProcess(ticketId),
        ...(shipOpts.repos ? { repos: shipOpts.repos } : {}),
        ...(deliverToOpenPr ? { deliverToOpenPr: true } : {}),
        // @arch:SHIP-RESUME: an unattended run continues the push the dead host left open, for a clean worktree only.
        ...(shipOpts.unattended ? { resumeInterrupted: true } : {}),
        // D541: CI tests the branch merged with the current base, so every push tests that merge first.
        checkBase: shipBaseCheck(ciInput(ticketId), shipGateDeps(ticketId), () => gateConsole.flush(ticketId, 'ship')),
        // T1169: a stale generated file alone gets one host rebase and regenerate, then the gates, with no agent round.
        remedyBase: shipBaseRemedy(ciInput(ticketId), shipGateDeps(ticketId), (repo) => regenerateEntries(currentManifest(), repo)),
      },
      undefined,
      undefined,
      undefined,
      (step) => {
        // The live line names the repository as the ledger rows do: the manifest NAME, never the raw path (T1403).
        const repoName = manifestRepoName(currentManifest() ?? emptyManifest(), step.repo);
        const event = shipStepEvent(ticketId, { ...step, repoName });
        if (event) dashboard.postInsideProgress(ticketId, event);
        // Each step event marks a store write the ledger reads (a step row
        // opened or closed). Push the snapshot now so a subprocess's checkmark
        // lands the instant that subprocess finishes — not once the whole saga
        // ends. The live tick keeps it moving while a step reads `run`.
        // A STORE push: a step is news, not the answer to the Ship click. The
        // settling push is the one after the saga (or a caller's catch); a
        // settling push per step re-minted every action id and re-ran the
        // git/gate loaders, ~9 full snapshots per ship over Remote-SSH.
        dashboard.pushStoreState(ticketId);
      },
      (event) => dashboard.postInsideProgress(ticketId, event),
    );
    if (getTicket(localStore, ticketId).stageCurrent === 'done') {
      sandboxLife.onDone(ticketId); // done → merged: remove, else stop (arch:AC-37)
      await pushDoneStatus(ticketId, warn);
    }
    provider.refresh();
    dashboard.pushState(ticketId);
    showStatusFor(ticketId);
    dashboard.postInsideProgress(ticketId, shipClearedEvent(ticketId));
  };
  shipRetryReady = true;

  if (startupProject) {
    void resumeStrandedShips({
      store: localStore,
      projectId: startupProject.id,
      isAlive: pidAlive,
      guardCapability,
      // `unattended`: nobody clicked this. See the seam's own comment.
      runShip: (id) => runShipSaga(id, false, { unattended: true }),
      info: (m) => logger.info(m),
      logError,
      onResumeFailed: (id) => {
        provider.refresh();
        dashboard.pushState(id);
      },
    }).catch((e) => logError('karst: stranded ship recovery failed', e));
  }

  // PR status sync: `ship` writes every PR as 'open' and nothing ever revised it,
  // so a merged/closed/reopened PR read 'open' forever. Re-probe upstream via gh
  // on a timer AND once on activation (which corrects PRs already stuck 'open').
  //
  // Scoped to this window's project (projects invariant). Async spawn only — gh
  // runs off the event loop, and a re-entrancy guard drops a tick that lands
  // while a slow sweep is still going, so a dead remote can never pile up sweeps.
  //
  // `force` is the panel's refresh icon: same sweep, but the mergeability age
  // floor is dropped (the user is asking BECAUSE the stored answer looks stale)
  // and the dashboard is pushed even when nothing moved, so the icon's spinner
  // always has an end. A forced request that lands mid-sweep is not dropped like
  // a timer tick — it re-runs once the in-flight one finishes, because the answer
  // that sweep is producing may predate whatever the user just pushed.
  const runPrSync = makePrSyncLoop({
    hasProject: () => currentProject() !== undefined,
    onRefresh: () => { provider.refresh(); dashboard.pushAll(); },
    onError: (e) => logError('karst: PR status sync failed', e),
    runOnce: async (force) => {
      const project = currentProject()!;
      const changed = await syncPrStatuses(localStore, defaultGhRunnerAsync, {
        projectId: project.id,
      }, makePrFeedbackDeps((m) => logger.debug(m)));
      // Mergeability rides the same tick: ship's verdict describes the base as
      // it stood that minute, and the base keeps moving under an open PR. Same
      // baseline the ship itself measured against, so the two can't disagree
      // about which branch a repo merges into. The age floor keeps a multi-repo
      // project from fetching once per repo per minute forever.
      let mergeChanged = 0;
      try {
        // No `baseRefFor` override: `syncMergeChecks` already defaults to
        // `pr.baseRef` (which is `worktrees.base_ref` — see `listSyncablePrs`),
        // the same per-ticket, per-repository base the resolver in
        // `workflow/baseRef.ts` produces. Re-deriving from the manifest here
        // would undo a live `changeBaseRef` override and probe the wrong base
        // (see docs/arch/worktrees-and-servers.md, "The base branch is per
        // TICKET and per REPOSITORY").
        mergeChanged = await syncMergeChecks(localStore, defaultGitRunner, {
          scope: { projectId: project.id },
          minAgeMs: force ? 0 : MERGE_SYNC_MIN_AGE_MS,
        });
      } catch (e) {
        // The PR statuses above already landed; a failed merge sweep must not
        // discard them or stop the next tick.
        logError('karst: merge check sync failed', e);
      }
      // A PR the sweep just found merged may have been the last one a ticket was
      // waiting on — including one a teammate landed on GitHub, which no click in
      // this window will ever report. This is the only path that notices, so the
      // ticket reaches `done` (and pushes its provider status) without anyone
      // having to reopen the dashboard.
      let landed: number[] = [];
      try {
        landed = settleShipGates(localStore, { projectId: project.id }, (message) =>
          logger.debug(message),
        );
        landed.push(...(await settleMergedNothingNew({ store: localStore, git: defaultGitRunner, gh: defaultGhRunnerAsync }, { projectId: project.id }, (message) => logger.debug(message))));
        landed.push(...(await settleMergedPostPrStages({ store: localStore, git: defaultGitRunner, gh: defaultGhRunnerAsync, stopRound: (id) => { driver.requestStop(id); sessions.disposeSession(id); } }, { projectId: project.id }, (message) => logger.debug(message))));
        // A landed sub-task releases its parent: integrate the child's work into
        // the parent's branch, then re-derive the parent's gate. This is the
        // background sweep — the normal way a merged PR is observed.
        for (const id of landed) {
          await releaseLandedSubtask(localStore, id, defaultGitRunner, (message) =>
            logger.debug(message),
          );
          void pushDoneStatus(id, false);
          void maybeStopServersOnDone(serverLifecycleDeps, id);
        }
      } catch (e) {
        // Bookkeeping over state that is already stored: the next tick retries.
        logError('karst: merge gate settle failed', e);
      }
      // The graph coordinator sweep (G4) is no longer part of `runPrSync` —
      // it has its own tick (`runGraphSweep`, `GRAPH_SWEEP_INTERVAL_MS`)
      // that does not depend on the gh/git calls above succeeding.
      // Done tickets are archived on a DELAY (manifest `archiveDoneAfterDays`,
      // default 3 days), never when they reach done — and a ticket can sit at
      // done for any duration, so this is a sweep, not a transition hook. It
      // rides this tick like settleShipGates: once at activation, then every
      // PR_SYNC_INTERVAL_MS, with no second interval to dispose. Pure store
      // bookkeeping (no git, no gh), and a failure only delays the next tick.
      // "Deliver to PR": what the open PRs still lack, measured on the refresh, never per render.
      if (await refreshUndeliveredForShipTickets({ store: localStore, projectId: project.id, git: defaultGitRunner, sandbox: sandboxLife, logError }, undelivered)) dashboard.pushAll();
      let archived: number[] = [];
      try {
        archived = autoArchiveDoneTickets(localStore, {
          afterDays:
            (currentManifest() ?? emptyManifest()).archiveDoneAfterDays ??
            DEFAULT_ARCHIVE_DONE_AFTER_DAYS,
          scope: { projectId: project.id },
        });
      } catch (e) {
        logError('karst: done ticket auto-archive failed', e);
      }
      // Finished planning sessions archive on this tick too (`archivePlanningAfterDays`).
      sweepPlanningArchive({ store: localStore, projectId: project.id, manifest: currentManifest(), isLive: (id) => planning.isLive(id), logError });
      try {
        const pruned = await prunePlanningScratch({ store: localStore, projectId: project.id,
          scratchRoot: join(storageDir, 'planning-scratch'),
          afterDays: currentManifest()?.archivePlanningAfterDays ?? DEFAULT_ARCHIVE_PLANNING_AFTER_DAYS,
          isLive: (id) => planning.isLive(id), debug: (m) => logger.debug(m) });
        if (pruned.length > 0) logger.info(`karst: removed ${pruned.length} large folder(s) from archived planning sessions (${Math.round(pruned.reduce((sum, p) => sum + p.bytes, 0) / (1024 * 1024))} MB)`);
      } catch (e) {
        logError('karst: planning scratch retention failed', e);
      }
      await sweepArtifactRetention({ globalStorageRoot: context.globalStorageUri.fsPath, projectId: project.id, manifest: currentManifest(), store: localStore, debug: (m) => logger.debug(m), logError });
      // The ticket sweep above only stamps `archived_at`; it never removes the
      // worktree folder, so an auto-archived ticket's dir would sit on disk
      // forever — the archive-compact plan's 'No auto-sweep' gap. This rides
      // the same tick (once at activation, then every PR_SYNC_INTERVAL_MS, no
      // second interval to dispose) to sweep those folders for real.
      //
      // It keys on `archived_at` ALONE (`onlyArchived`), not the broad
      // archived-or-done predicate the manual command uses: a freshly-merged
      // ticket must keep its folder until `archiveDoneAfterDays` lets the
      // done-archive above stamp `archived_at` — this sweep undercutting that
      // delay is what would reap a done-but-on-the-board ticket 3 days early.
      // The selection predicate also guards agent-not-running, and like the
      // rest of the tick this is fault-isolated: a failure only delays the
      // next sweep. Scoped to the current project so one IDE window never
      // reaps another's worktrees.
      let worktreesSwept = false;
      try {
        const archiveAllocator = makePortAllocator(
          localStore,
          (currentManifest() ?? emptyManifest()).portRange,
        );
        const archivedTrees = await archiveInactiveWorktrees(
          defaultGitRunner,
          localStore,
          archiveAllocator,
          { projectId: project.id, onlyArchived: true, beforeRemove: artifactCapture.beforeRemove, isSessionLive: (id) => sessions.isLive(id), log: logger },
        );
        worktreesSwept = archivedTrees.archived + archivedTrees.cleared + archivedTrees.failed + archivedTrees.reapedServers.length > 0;
        if (archivedTrees.archived + archivedTrees.cleared > 0 || archivedTrees.failed > 0) {
          logger.info(
            `karst: auto-swept ${archivedTrees.archived} inactive worktree(s), ` +
              `skipped ${archivedTrees.skipped}, failed ${archivedTrees.failed}`,
          );
        }
        // A background sweep must not spam a popup every PR tick for a server
        // it cannot stop (the same worktree retries next sweep), so a kill that
        // FAILED — a live server serving a deleted tree — is promoted to the
        // warn level in the Karst output channel, not left at info. Successful
        // reaps stay at info.
        for (const s of archivedTrees.reapedServers) {
          if (s.outcome === 'kill-failed') logger.warn(describeReap(s));
          else logger.info(describeReap(s));
        }
      } catch (e) {
        logError('karst: inactive worktree auto-archive failed', e);
      }
      // The baseline-review image cache (@arch:BASELINE-REVIEW) is a CACHE: a
      // ticket that is gone or archived loses its folder, every live one keeps it.
      try {
        const removedCache = sweepBaselineReviewCache(context.globalStorageUri.fsPath, {
          ticketState: (id) => { try { return getTicket(localStore, id).archivedAt !== null ? 'archived' : 'active'; } catch { return 'missing'; } },
          debug: (m) => logger.debug(m),
        });
        if (removedCache.length > 0) logger.info(`karst: removed baseline-review cache of ${removedCache.length} archived ticket(s)`);
      } catch (e) {
        logError('karst: baseline-review cache sweep failed', e);
      }
      // Archived tickets: remove their graph node workspaces and end any run
      // archive left open (workspaces only — the run artifacts stay as evidence).
      try {
        const gs = graphCoordinatorStore;
        if (gs) {
          const swept = await sweepArchivedTicketGraphRuns({ store: gs, transaction: (fn) => runImmediateTransaction(gs.db, fn), facts: systemAsyncProcessFacts, killTree: systemKillTree, isSessionLive: (id) => sessions.isLive(id), debug: (m) => logger.debug(m) }, project.id);
          if (swept.removedNodeRunIds.length > 0) logger.info(`karst: removed ${swept.removedNodeRunIds.length} graph node workspace(s) of archived tickets (${(swept.releasedBytes / (1024 * 1024)).toFixed(1)} MB)`);
        }
      } catch (e) {
        logError('karst: archived graph workspace sweep failed', e);
      }
      // The same setting gates the background sweep: a ticket the sweep
      // archives is closed exactly like one archived by a click, so its done
      // terminals go with it — off by default, and never a live session.
      if ((currentManifest() ?? emptyManifest()).closeDoneTerminalsWithTicket === true) {
        let closed = 0;
        try {
          for (const id of archived) closed += closeTicketTerminals(id);
        } catch (e) {
          logError('karst: closing done terminals failed', e);
        }
        if (closed > 0) {
          logger.info(
            `karst: closed ${closed} done terminal(s) of ${archived.length} auto-archived ticket(s)`,
          );
        }
      }
      return { changed, mergeChanged, landed, archived, worktreesSwept };
    },
  });
  // Orphaned-port sweep: the leak class no row-based reap can see. A server
  // karst started keeps its port and its memory when its `servers` row leaves
  // with the ticket (archived, deleted, or written before `servers.cwd`
  // existed) — reparented to init, serving a worktree nobody will spin again.
  // Two such processes had held ports of karst's own range for 13 hours and two
  // days; each one permanently costs the range a slot, and a range of 100 ports
  // is 50 concurrent worktrees.
  //
  // Evidence is the PROCESS, never a recollection: karst asks who listens on
  // its own ranges and where that process runs, and signals only one whose live
  // cwd is inside a `.karst/worktrees/` directory of a repository this manifest
  // declares — a path only karst creates. A cwd the OS will not report, a
  // listener anywhere else, or a pid a running row still claims is left alone.
  // Reported, never silent, and stated as the outcome (see `describeOrphanReap`).
  void (async () => {
    const manifest = currentManifest();
    if (!manifest) return; // no manifest, no ranges to sweep and no repos to scope by
    try {
      const reaped = await reapOrphanedPorts(localStore, {
        host: manifest.host,
        ranges: allocationRanges(manifest, Object.keys(manifest.repositories)),
        repoPaths: hotRepoPaths(manifest, Object.keys(manifest.repositories)),
        debug: (message) => logger.debug(message),
      });
      for (const s of reaped) logger.info(describeOrphanReap(s));
    } catch (err) {
      logError('karst: orphaned-port sweep failed', err);
    }
  })();

  // Gate process groups a dead host left behind (arch:GATE-ORPHANS): killed only on a
  // matching leader start time and a cwd inside a `.karst/worktrees/` directory.
  void gateRuns.reapOrphans();

  void runPrSync();
  const prSyncTimer = setInterval(() => void runPrSync(), PR_SYNC_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(prSyncTimer) });

  // Antigravity conversation watch (see agyWatchLoop.ts for the full
  // rationale): agy 1.1.11 executes no hooks in the CLI, so its lifecycle
  // signals are READ, not pushed — from the CLI's own conversation DB. The
  // sweep posts the normalized events through the SAME dispatchHook seam and
  // closures as the hook endpoint, so session-id capture, launch-intent
  // confirmation, the generation barrier, the amber glyph, the Now line and
  // the dashboard refresh are shared. Session end → idle is the
  // terminal-close sweep's job, not this one's.
  const agyWatchLoop = createAgyWatchLoop({
    store: localStore,
    listTerminals: () => vscode.window.terminals,
    identifyTerminal: (terminal) => terminalIdentity.identify(terminal as vscode.Terminal),
    sandboxAppDataDir: (ticketId) => {
      const dir = bridgeRoot ? bridgePaths(bridgeRoot, ticketId).dir : undefined;
      return dir ? join(dir, 'antigravity', 'gemini', 'antigravity-cli') : undefined;
    },
    agyWatchStates,
    agyUsageStates,
    notifyHook,
    shouldApplyHookState,
    sessionProviderFor,
    hookChannelRecorder,
    // A graph node/planner session's conversation is keyed by its own
    // workspace, not the ticket worktree; the terminal's launch cwd closes the
    // gap so those sessions park on a provider error too.
    terminalWorkspacePath: (terminal) => {
      const cwd = graphTerminalCwd(terminal as vscode.Terminal);
      return cwd === '' ? undefined : cwd;
    },
    onProviderError: (ticketId, conversationId, text, key) =>
      interactiveUsageLimit.onAgyError(ticketId, conversationId, text, key),
    debug: (message) => logger.debug(message),
    logError,
  });
  agyWatchLoop.run();
  const agyWatchTimer = setInterval(() => agyWatchLoop.run(), AGY_WATCH_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(agyWatchTimer) });

  // Codex interactive usage watch: the session rollout records a usage-limited turn (AC-42).
  const codexRolloutWatch = createCodexRolloutWatchLoop({
    store: localStore,
    listTerminals: () => vscode.window.terminals,
    identifyTerminal: (terminal) => terminalIdentity.identify(terminal as vscode.Terminal),
    bridgeRoot: () => bridgeRoot,
    onRollout: (id, sid, text) => interactiveUsageLimit.onCodexRollout(id, sid, text),
    debug: (message) => logger.debug(message),
    logError,
  });
  void codexRolloutWatch.run();
  const codexRolloutTimer = setInterval(() => void codexRolloutWatch.run(), CODEX_ROLLOUT_WATCH_INTERVAL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(codexRolloutTimer) });

  // Claude interactive usage watch: Claude's documented hooks carry no token
  // counters, but Claude Code writes a per-session JSONL transcript at
  // ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl whose `assistant`
  // messages carry per-API-call token usage (input_tokens/output_tokens/
  // cache_read_input_tokens/cache_creation_input_tokens) with a stable message
  // uuid. The sweep reads that file (read-only, like the agy conversation DB),
  // sums the messages into a CUMULATIVE session sample keyed by the LAST
  // message's uuid, and posts it through the SAME UsageUpdate seam and closures
  // as the codex/opencode bridges — attribution (impl segment vs fix), the
  // generation barrier, and the store's cumulative-delta ledger are shared. A
  // re-sweep of an unchanged transcript emits nothing; the store dedupes on
  // event id anyway. Session end -> the terminal-close callback clears the watch
  // state. Interactive usage is not a liveness signal: nothing here touches
  // agent_state.
  const CLAUDE_TRANSCRIPT_WATCH_INTERVAL_MS = 10_000;
  let claudeTranscriptWatchRunning = false;
  const runClaudeTranscriptWatch = async (): Promise<void> => {
    if (claudeTranscriptWatchRunning) return;
    claudeTranscriptWatchRunning = true;
    try {
      await liveHeadless.tick(); // same tick, no second timer; a read fault is a debug line
      const terminals = [...vscode.window.terminals];
      logger.debug(`[claude] sweep tick: ${terminals.length} terminals`);
      for (const terminal of terminals) {
        // T1370: a graph planner/node terminal has no ticket session; the
        // graph pass below reads it from its launch-pinned session id.
        if (isGraphSessionEnv(terminalEnv(terminal))) continue;
        const named = terminalIdentity.identify(terminal);
        if (named?.identity?.provider !== 'claude') continue;
        const worktree = listWorktreesByTicket(localStore, named.ticketId)[0];
        if (!worktree) {
          logger.debug(`[claude] ticket ${named.ticketId}: no worktree found`);
          continue;
        }
        const sessionId = getTicket(localStore, named.ticketId).sessionId;
        if (!sessionId) {
          logger.debug(`[claude] ticket ${named.ticketId}: no sessionId`);
          continue;
        }
        const placement = getPlacement(localStore, named.ticketId);
        const sandboxed = placement !== null && placement.backend !== 'host';
        const transcriptPath = claudeTranscriptLocation({
          placement,
          hostProjectsDir: resolveClaudeProjectsDir(sessionReaderEnv('claude', sessionId)),
          worktreePath: worktree.path,
          sessionId,
          ...(sandboxed && bridgeRoot ? { bridgeDir: bridgePaths(bridgeRoot, named.ticketId).dir } : {}),
          ...(sandboxed ? sandboxCwdFor(placement, cliEntryAndManifest(context).manifestPath ?? worktree.path, currentManifest()?.remotes) : {}),
        });
        if (transcriptPath === null) {
          logger.debug(`[claude] ticket ${named.ticketId}: no transcript location for ${placement?.backend} placement`);
          continue;
        }
        const state =
          claudeTranscriptStates.get(named.ticketId) ??
          { transcriptPath: null, eventId: null, fingerprint: null };
        claudeTranscriptStates.set(named.ticketId, state);
        const transcriptReader = makeTranscriptReader(sandboxed && bridgeRoot ? bridgePaths(bridgeRoot, named.ticketId).dir : undefined);
        await sweepClaudeTranscript(
          {
            stat: transcriptReader.stat,
            readFile: transcriptReader.readFile,
            debug: (m) => logger.debug(m),
            onError: (m, e) => logError(m, e),
            onTranscript: (id, sid, text) => interactiveUsageLimit.onClaudeTranscript(id, sid, text),
            dispatch: (payload) =>
              dispatchHook(
                localStore,
                payload,
                notifyHook,
                shouldApplyHookState,
                sessionProviderFor,
                hookChannelRecorder,
                logger.debug,
              ),
          },
          {
            ticketId: named.ticketId,
            sessionId,
            transcriptPath,
            cwd: worktree.path,
            ...(named.launchId ? { launchId: named.launchId } : {}),
            state,
          },
        );
      }
      await graphUsage.sweep(); // T1370: graph planner and node sessions, same dispatch seam
    } catch (error) {
      logError('karst: claude transcript usage watch failed', error);
    } finally {
      claudeTranscriptWatchRunning = false;
    }
  };
  void runClaudeTranscriptWatch();
  const claudeTranscriptTimer = setInterval(
    () => void runClaudeTranscriptWatch(),
    CLAUDE_TRANSCRIPT_WATCH_INTERVAL_MS,
  );
  context.subscriptions.push({ dispose: () => clearInterval(claudeTranscriptTimer) });

  // The `karst` CLI commits to the registry from its own `node` process; this
  // host's connection never sees those writes, so an open dashboard would keep
  // rendering the last snapshot it built. `PRAGMA data_version` changes only
  // for OTHER connections' commits — the watcher refreshes every open panel
  // when the CLI lands a marker, and stays silent for the host's own writes,
  // which already push state. Observer only: it must never trigger the stage
  // driver, or a change notification could start the same run in two windows
  // at once (the DB is shared by every window). Sub-task autostart is likewise
  // NOT here: it runs on its own owner-window tick behind an atomic claim, so a
  // CLI-queued child is started only by the window holding its parent's session.
  const externalSync = new ExternalChangeSync({
    openTicketIds: () => dashboard.openTicketIds(),
    isVisible: (id) => dashboard.isPanelVisible(id),
    pushStoreState: (id) => dashboard.pushStoreState(id),
    pushPassiveState: (id) => dashboard.pushPassiveState(id),
    markSupplementalStale: (id) => dashboard.markSupplementalStale(id),
    logError,
  });
  context.subscriptions.push(
    watchExternalChanges(localStore, () => {
      // Window-level first, and unconditionally: the sidebar reflects registry
      // state whether or not any dashboard happens to be open, and refreshing
      // it once per open panel was N calls for one change.
      provider.refresh();
      // A CLI write requires a complete redraw (including supplemental
      // facts), but it is not the answer to a dashboard action in flight. The
      // store snapshot lands at once for a visible panel; the supplemental
      // loaders run on a slower trailing timer, and a hidden panel catches up
      // when it is shown.
      externalSync.onChange();
    }),
    { dispose: () => externalSync.dispose() },
  );

  // Startup dependency preflight: karst shells out to tools it doesn't
  // bundle. The registry is the whole list — never hand-maintain one here, or the
  // preflight and the Getting Started checklist drift apart.
  // Not awaited: a slow or hung tool must never hold up activation.
  const depFaultsReady = refreshDepsStatus();

  // Fresh-install: auto-open the getting-started panel when this
  // workspace has no manifest yet and the user hasn't dismissed it. Per-workspace
  // (workspaceState) so a new project re-triggers even if dismissed elsewhere.
  let autoOpenedGettingStarted = false;
  if (vscode.workspace.workspaceFolders?.[0]) {
    let manifestExists = false;
    try {
      manifestExists = existsSync(manifestPathOrThrow());
    } catch {
      manifestExists = false;
    }
    const dismissed = context.workspaceState.get<boolean>(GETTING_STARTED_DISMISSED_KEY) === true;
    if (!manifestExists && !dismissed) {
      void restoreGate.whenRestored().then(() => gettingStarted.open()); // after restore: a restored tab is adopted, not replaced
      autoOpenedGettingStarted = true;
    }
  }

  // Suppress the toast when the panel already shows the same dependency status.
  void depFaultsReady
    .then((depFaults) => {
      if (depFaults.length === 0 || autoOpenedGettingStarted) return;
      for (const f of depFaults) logger.warn(`dependency '${f.dep.binary}' is ${f.timedOut ? 'not answering' : f.state}`);
      void toast
        .warn(describeFaults(depFaults), 'Open setup checklist')
        .then((choice) => {
          if (choice === 'Open setup checklist') gettingStarted.open();
        });
    })
    .catch((e) => logError('karst: startup dependency preflight failed', e));

  // Shared entry: resolve the manifest, remember it for ticket-form actions, and
  // open the create-mode page. Backs the ticket-form command and the deprecated
  // onboarding alias.
  const openTicketFormCreate = async (prefill?: TicketFormPrefill): Promise<void> => {
    const manifest = await resolveManifest(logger.info);
    if (!manifest) return; // no folder / scaffolded / invalid — message shown
    manifests.set(manifest, manifestPathOrThrow());
    ticketForm.openCreate(prefill);
  };

  // Cross-window freshness (§ projects / multi-window). Sidebar refreshes are
  // driven by in-window commands and this window's own hook endpoint, so work
  // done in another window — even on a ticket this project owns, via a session
  // whose hooks land there — leaves this board stale until something local
  // happens. Regaining focus is the cheap, well-timed moment to re-read: it is
  // exactly when the user looks at the board, and it costs nothing while the
  // window sits in the background.
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) provider.refresh();
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('karst.openDashboard', (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      dashboard.openDashboard(ticketId);
      showStatusFor(ticketId);
    }),
    vscode.commands.registerCommand(
      'karst.openSession',
      async (arg: unknown, options: OpenSessionOptions = {}): Promise<SessionOutcome> => {
        const ticketId = ticketIdArg(arg);
        if (ticketId === undefined) return { kind: 'failed', reason: 'invalid ticket argument' };
        // Task 3: a host-only configured assignment (the Fix path) resolves the
        // adapter from ITS provider — the ticket/manifest precedence only
        // applies when no assignment is present. The assignment is never
        // accepted from a webview message (it is not a webview message shape).
        const adapter = options.assignment
          ? instrument(resolveAdapter(options.assignment.provider), options.assignment.provider)
          : currentAgentAdapter(ticketId);
      // A completed graph is waiting only for Karst's local marker; firing
      // the marker directly advances the ticket to uat.
      const activeGraph = activeGraphRunFor(localStore.db, ticketId);
      if (activeGraph && activeGraph.status === 'completed-awaiting-impl-marker') {
        const result = fireGraphImplMarkerFromHost(localStore, ticketId);
        if (result.ok) {
          void toast.info(
            markerAdvancedText(toastLabel(ticketId)),
          );
          maybeDrive(ticketId, 'graph-impl-marker');
          provider.refresh();
          dashboard.pushState(ticketId);
          return { kind: 'launched' };
        }
        void toast.warn(
          markerFailedText(toastLabel(ticketId), result.reason ?? 'unknown error'),
        );
        return startGuards.failedLaunch(ticketId, result.reason ?? 'could not fire implementation marker');
      }
      // Without the CLI the terminal opens, prints a shell "command not found",
      // and sits there looking like karst did something.
      if (!options.providerReady && !(await guardCapability('sessions', ticketId))) return startGuards.failedLaunch(ticketId, 'the sessions capability is unavailable');
      // An opencode2 session with an empty isolated credential store opens into
      // "No provider selected"; warn first (real launches only).
      if (
        shouldGateOpencode2Auth({
          providerReady: !!options.providerReady,
          isOpen: sessions.isOpen(ticketId),
          activeGraph: !!activeGraph,
        }) &&
        !(await opencode2AuthGate(ticketId, options.assignment?.provider))
      ) {
        return { kind: 'not-applicable', reason: 'cancelled' }; // the user declined the auth gate
      }
      // A graph ticket with an active run is owned by the graph coordinator:
      // REVEAL the live node terminal, never spawn a second agent (entry-point
      // matrix, Slice 3 Task 7).
      if (activeGraph) {
        let session = graphTransport?.sessions().find((s) => s.ticketId === ticketId);
        // The terminal may be a revived one this window has not re-attached yet
        // (a reload between the session's launch and this click). Re-attach it
        // BEFORE reporting "not attached" — a live session is recoverable, and
        // the message is only correct when the coordinator genuinely cannot
        // find the session.
        if (!session) await reattachGraphSessions();
        session = graphTransport?.sessions().find((s) => s.ticketId === ticketId);
        if (session) {
          session.terminal?.show();
        } else {
          void graphOwned.launchBlocked(ticketId, activeGraph);
        }
        return { kind: 'not-applicable', reason: 'graph-owned' };
      }
      // The single continue-or-start entry point must never dead-end. A drafted
      // ticket that was never run has no worktree yet — rather than tell the user
      // to "scope it first", scope its selected repos now (the same confirmScope +
      // scope→impl transition the ticket form's Start runs), then open the session in
      // the fresh worktree. This is what makes the sidebar/dashboard button work
      // for the drafted-but-unstarted case, not just the interrupted one.
      let wt = listWorktreesByTicket(localStore, ticketId)[0];
      if (!wt) {
        // Recovery must never reinterpret an already-impl/fix ticket as a new
        // draft. A missing recovery worktree is corruption/recoverable idle,
        // not permission to run scope and transition the stage.
        if (options.recovery) return { kind: 'not-applicable', reason: 'recovery' };
        const draft = getTicket(localStore, ticketId);
        if (draft.selectedRepos.length === 0) {
          void toast.warn(
            `${toastLabel(ticketId)} has no repository selected. Edit the ticket to choose one, then start it.`,
          );
          return startGuards.failedLaunch(ticketId, 'no repositories selected');
        }
        try {
          // No page to ask here (this is Start on a saved draft), so the pull
          // takes its default: ON, the same as the ticket form's switch ships.
          await confirmScope(
            localStore,
            currentManifest() ?? emptyManifest(),
            ticketId,
            draft.selectedRepos,
            { onPullFailed: warnBaseNotPulled, debug: (message) => logger.debug(message) },
          );
          // Scope has only a pass edge → impl (it is not a gate), so pass it: the
          // session then opens in the impl worktree, and the dashboard reads impl.
          transition(localStore, ticketId, 'scope', { kind: 'passed' });
          provider.refresh();
        } catch (e) {
          logError('start ticket (scope on session open) failed', e);
          void toast.error(
            `${toastLabel(ticketId)}: Karst could not start the ticket (${reasonText(e)}).`,
          );
          return startGuards.failedLaunch(ticketId, `scope failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        wt = listWorktreesByTicket(localStore, ticketId)[0];
        if (!wt) {
          void toast.warn(`${toastLabel(ticketId)}: Karst could not scope the ticket. Check its repositories.`);
          return startGuards.failedLaunch(ticketId, 'no worktree after scope');
        }
      }
      const t = getTicket(localStore, ticketId);

      // A GRAPH approach ticket at impl runs the graph — never a plain
      // implementation session (the reported defect: the graph approach was
      // selected and a plain session opened instead). The active-run reveal
      // above already returned; here a run in any other state exists (blocked/
      // completed/stale — the coordinator owns continuation) or none at all
      // (bootstrap the run and launch the planner session now).
      const graphApproachDef = withBuiltInApproaches(currentManifest() ?? emptyManifest())
        .approaches?.find((a) => a.id === t.approach)?.graph;
      if (graphApproachDef && t.stageCurrent === 'impl') {
        if (options.recovery) return { kind: 'not-applicable', reason: 'recovery' }; // recovery never launches a second run
        // H3: the predicate is "is a run still LIVE", not "does a row exist".
        // A closed/cancelled/stale run is owned by nobody, and routing it to
        // the Inside panel — which offers a control for `blocked` and a
        // stopped drain, never for a terminal run — locked the ticket out of
        // the graph approach permanently. `graphLaunchDecision` also names the
        // one case a launch genuinely cannot serve: a terminal run already
        // holding the CURRENT impl attempt (see its doc comment).
        const decision = graphCoordinatorStore
          ? graphLaunchDecision(graphCoordinatorStore.db, ticketId, implAttemptOf(ticketId), (m) => logger.debug(m))
          : ({ kind: 'launch' } as const);
        if (decision.kind === 'owned') {
          const live = graphTransport?.sessions().find((s) => s.ticketId === ticketId);
          if (live) {
            live.terminal?.show();
          } else {
            void graphOwned.launchBlocked(ticketId, { graphRunId: decision.graphRunId, status: decision.status });
          }
          return { kind: 'not-applicable', reason: 'graph-owned' };
        }
        if (decision.kind === 'attempt-consumed') {
          if (!advanceConsumedGraphAttempt(localStore, ticketId, decision, implAttemptOf(ticketId), (m) => logger.info(m))) {
            void toast.warn(
              `${toastLabel(ticketId)}: Implementation attempt ${decision.stageAttempt} already ran a graph run, and an attempt hosts one run. Fail the Implementation stage to open the next attempt, then start the graph again.`,
            );
            return { kind: 'not-applicable', reason: 'graph-owned' };
          }
        }
        return (await launchGraphRun(ticketId)) ? { kind: 'launched' } : startGuards.failedLaunch(ticketId, 'the graph planner session did not start');
      }

      // Resolve the approach's method prompt (its entrypoint), if one resolves.
      // Any failure (no folder, no package, bad id) → no method, ticket context
      // alone. Built-in approaches (direct, single-subagent) have no entrypoint.
      // The built-in overlay seam is the launch consumer: the packaged built-in
      // must resolve here exactly as it does in the ticket form and Settings.
      let approachPrompt: string | null = null;
      try {
        const approaches = withBuiltInApproaches(currentManifest() ?? emptyManifest())
          .approaches ?? [];
        approachPrompt = resolveApproachPrompt(approachesDirOrThrow(), approaches, t.approach);
      } catch {
        approachPrompt = null;
      }

      // Read the ticket's approach package ONCE — its `workflow` drives both the
      // seed invocation and the materialize call below, so both always agree on
      // what the generated `/karst:<id>` command looks like. Any read failure
      // (no folder, not installed) degrades to no package, not a thrown error.
      let pkg: ReturnType<typeof readApproachPackage> = null;
      try {
        pkg = t.approach ? readApproachPackage(approachesDirOrThrow(), t.approach) : null;
      } catch {
        pkg = null;
      }

      // A workflow-bearing approach gets an explicit `/karst:<id> <ticket-key>`
      // invocation as the seed's first line, so the generated command (written by
      // materializeApproach below under the sibling `karst` plugin) actually gets
      // invoked with the ticket key. `buildWorkflowInvocation` is the single source
      // of truth for the command name, shared with the materializer so they can't drift.
      let invocation =
        pkg?.workflow?.length && t.approach
          ? buildWorkflowInvocation(t.approach, t.key ?? '')
          : null;

      // For a single-subagent ticket with a chosen agent, resolve its body (a
      // local agent file OR an approach artifact, matching the pool entry's
      // `source`) so it can be materialized into the launch plugin and named in
      // the delegation instruction below. Any resolution failure degrades to no
      // solo agent — the session still opens, just without the plugin/delegation.
      // Shares `soloAgentBody` with the inside process assignments (`processFor`),
      // so a chosen agent drives the session and the processes with the same body.
      let soloAgent: { name: string; body: string } | undefined;
      if (t.approach === 'single-subagent' && t.agent) {
        const body = soloAgentBody(t.agent);
        if (body) soloAgent = { name: t.agent, body };
      }

      // Delegation instruction for a single-subagent ticket.
      const delegation = soloAgent
        ? `Delegate this ticket to the \`${soloAgent.name}\` subagent and oversee it to completion.`
        : null;

      // Compute marker stage early — needed by both materialization and seed
      // composition. The marker names the stage the session is actually working
      // on; gate stages (uat/review/ship) carry no marker.
      const markerStage = markerStageFor(t.stageCurrent as StageKey | null);
      // ONE resolution of the CLI/DB/manifest/ticket paths: the same literal
      // set is exported into the session env (below) and decides which env
      // refs the seed and command files may use.
      const cliLit = cliLiteral(context, dbPath, t.key || String(ticketId));
      // Identity and runner come first: a sandboxed agent gets sandbox instructions, not the host CLI ones (AC-34).
      const identity = resolveLaunchIdentity(currentManifest() ?? emptyManifest(), t, options.assignment, modelCatalog);
      const launchProvider = identity.provider; if (!options.recovery && !options.memoryAdmitted && !sessions.isOpen(ticketId) && wantsSbxBackend(currentManifest()?.agentBackends, launchProvider, t.agentBackend, currentManifest()?.remotes) && listWorktreesByTicket(localStore, ticketId).length <= 1 && memoryGuard && !(await memoryGuard.admitLaunch(ticketId, options))) return { kind: 'not-applicable', reason: 'cancelled' }; // queued: 'Waiting for memory'; a recovery relaunch is never queued (recoverSession would count it as failed)
      const sshRemote = sshRemoteFor(currentManifest()?.agentBackends, currentManifest()?.remotes, launchProvider, t.agentBackend);
      /** The host trust record, re-read at each resolve so a confirm in this launch counts (T1387). */
      const remoteTrust = (name: string): boolean => {
        const def = currentManifest()?.remotes?.[name];
        return def !== undefined && isRemoteTrusted(readRemoteTrust(storageDir, (m) => logger.warn(m)), name, def);
      };
      const fallback = await launchWithoutSilentHostFallback({ ticketLabel: t.key ?? String(ticketId), wantsSandbox: wantsSandboxBackend(currentManifest()?.agentBackends, launchProvider, t.agentBackend, currentManifest()?.remotes), hasSandbox: async () => sandboxB?.hasSandbox(ticketId) ?? false, failClosed: options.failClosed === true, reuseLive: () => sbxOauth !== undefined && getPlacement(localStore, ticketId)?.backend === 'sbx' && sessions.isLive(ticketId), refuseOnBlock: options.recovery === true, tokenAccount: () => { if (launchProvider !== 'claude') return undefined; const n = launchAccountName('claude', options.account); return sbxTokenEligibility('claude', n, accountsConfig().claude?.list[n]) === null ? n : undefined; }, launch: async () => { if (sshRemote) await confirmRemoteTrust({ storageDir, confirm: async (message, detail) => (await ask.warn(message, { modal: true, detail }, 'Allow')) === 'Allow', warn: (m) => logger.warn(m) }, sshRemote); return startGuards.boundedBackendStep(ticketId, t.key ?? String(ticketId), async (extendBackendStep) => { const installId = sshRemote === undefined ? undefined : await readOrCreateInstallId(storageDir, { debug: (m) => logger.debug(m) }).catch(() => undefined); if (installId !== undefined) sshInstallId = installId; return resolveLaunchBackend({ extendBackendStep, ...(installId !== undefined ? { installId } : {}), trustDir: storageDir, remotes: currentManifest()?.remotes, backends: cliLit.manifest ? currentManifest()?.agentBackends : undefined, ...(shouldResumeSession({ sessionId: t.sessionId, sessionProvider: t.sessionProvider, stageCurrent: t.stageCurrent as StageKey, provider: launchProvider, allowResume: options.allowResume }) && t.sessionId ? { resumeSessionId: t.sessionId } : {}), ticketOverride: t.agentBackend, ...(options.account !== undefined ? { account: options.account } : {}), warn: (m) => vscodeNotify.warn(m), core: launchProvider, projectRoot: cliLit.manifest ?? wt.path, worktreeCount: listWorktreesByTicket(localStore, ticketId).length, ticketId, ticketLabel: t.key ?? String(ticketId), remoteTrust, info: (m) => logger.info(m), worktree: wt, debug: (m) => logger.debug(m), ...(bridges ? { bridgeFor: bridges.attach } : {}), hostPorts: sandboxB?.hostPorts(ticketId) ?? [], ...(currentManifest()?.sandboxMemory ? { sandboxMemory: currentManifest()!.sandboxMemory! } : {}), ...(currentManifest()?.sandboxLimits ? { sandboxLimits: currentManifest()!.sandboxLimits! } : {}), syncExisting: (runner) => sandboxLife.ensureInSync(ticketId, true, true, runner), ...(sbxOauth ? { oauth: sbxOauth.oauthInput } : {}) }, (core) => sandboxB?.remember(ticketId, core)); }, (late) => late.abortLaunch?.() ?? Promise.resolve()); }, ...hostFallbackPrompts({ showWarningMessage: ask.warn }), removeSandbox: async () => { await sandboxLife.remove(ticketId); return !(await (sandboxB?.hasSandbox(ticketId) ?? false)); }, }); if (fallback.kind === 'cancelled') return { kind: 'not-applicable', reason: 'cancelled' }; if (fallback.kind === 'reused') { if (options.reveal !== false) sessions.revealSession(ticketId); ownedSessionTickets.add(ticketId); await persistOwnedSessionTickets(); sandboxB?.reattach(ticketId); showStatusFor(ticketId); return { kind: 'launched' }; } /* a live (or revived) session gets the ownership and re-verify steps of a normal launch, with no new key */ if (fallback.kind === 'restart-default') return vscode.commands.executeCommand<SessionOutcome>('karst.openSession', ticketId, { ...options, account: 'default', allowResume: false, memoryAdmitted: true }); /* a NEW session under explicit 'default'; the active account is untouched (@arch:AC-55) */ if (fallback.kind === 'add-token') { await settings.openAt(`#agents/accounts/claude/${encodeURIComponent(fallback.account)}`); return { kind: 'not-applicable', reason: 'cancelled' }; } /* D651: Settings opens on that account's token control; nothing launches */ if (fallback.kind === 'refused') return startGuards.failedLaunch(ticketId, fallback.reason); const launchBackend = fallback.backend; sandboxLife.recordLaunchPlacement(ticketId, launchBackend.placement, launchProvider); try { /* a key issued by the backend is given back when anything below throws before the session opens */ await launchBackend.linkTranscripts?.(); // after the bounded step: a slow `sbx create` must not stop the launch (AC-34) // D245: one recorded placement, written with sessionProvider
      const cliTok = launchTokens(cliLit);
      // A sandbox has no karst MCP server and no host CLI: it finishes through the bridge's emit-marker (AC-34).
      const sandboxed = launchBackend.sandboxed; if (sandboxed) sandboxB?.provisionInBackground(ticketId); // AC-36: deps in the background, never blocks the session
      const hasMcp = !sandboxed && launchHasMcp({
        adapter,
        hookChannel: true,
        cliEntry: cliLit.cli,
        dbPath: cliLit.db,
      });
      // Karst-owned skill packs (§ skill packs): `hasMcp` is the ONE "the karst
      // MCP server exists in this launch" signal, so a launch without it skips
      // every pack with that reason (one host event each, never a failure).
      const launchPacks = launchSkillPacksForTicket({ store: localStore, ticketId, projectId: t.projectId, manifest: currentManifest(), mcpInLaunch: hasMcp, warn: (m) => logger.warn(m) });
      const markerInstruction = launchMarkerInstruction({ backend: launchBackend, stage: markerStage, core: launchProvider, stagePrefix: (stage) => buildCliStagePrefix(cliTok, stage), ticketKey: t.key || String(ticketId), hasMcp });

      // Materialize the ticket's approach package (and/or its chosen solo agent)
      // into agent-specific launch args (e.g. Claude's `--plugin-dir`) so its
      // agents/skills/commands are actually available in the session — not just
      // the entrypoint prompt. `matPkg` falls back to a synthetic minimal package
      // when there's a solo agent but no installed package (single-subagent is
      // built-in, never installed) — the adapter still needs an id/label to build
      // the plugin dir. Any failure degrades gracefully to no extras (still a
      // valid session).
      let materialized: Materialized = { extraArgs: [], ownedPaths: [] };
      try {
        const matPkg =
          pkg ??
          (soloAgent
            ? { id: t.approach!, label: t.approach! }
            : { id: t.approach ?? 'direct', label: t.approach ?? 'direct' });
        if (matPkg && adapter.materializeApproach && !sandboxed) {
          materialized = adapter.materializeApproach({
            pkg: matPkg,
            baseDir: approachesDirOrThrow(),
            sessionDir: wt.path,
            soloAgent,
            cliContextPrefix: buildCliContextPrefix(cliTok),
            ticketKey: t.key?.trim() || formatId('ticket', ticketId),
            ...(options.seedPrompt && options.seedRepo ? { conflictRepo: options.seedRepo } : {}),
            cliStagePrefix:
              markerStage === null
                ? undefined
                : buildCliStagePrefix(cliTok, markerStage),
            cliPhasePrefix: buildCliPhasePrefix(cliTok),
            cliGuidePrefix: buildCliGuidePrefix(cliTok),
            cliTestPrefix: buildCliTestPrefix(cliTok),
            cliFixBriefPrefix: buildCliFixBriefPrefix(cliTok),
            cliConflictBriefPrefix: buildCliConflictBriefPrefix(cliTok),
            mcp: hasMcp,
            ...(launchPacks.skillPacks.length > 0 ? { skillPacks: launchPacks.skillPacks } : {}),
          });
        }
      } catch (error) {
        logError(`approach materialization failed for ticket ${ticketId}`, error);
      }
      // Re-derive invocation from the materialized result (may have been set
      // from pkg above; materialization can refine it).
      invocation =
        materialized.invocation && pkg?.workflow?.length
          ? `${materialized.invocation} ${t.key ?? ''}`.trim()
          : null;
      // The command line a fresh launch opens with: the approach orchestrator when
      // this ticket has one, else the generic `start-task` entry every adapter
      // materializes for every ticket. Reading `materialized.invocation` alone here
      // meant a `direct` ticket wrote `start-task.md` to disk and then seeded the
      // fully inline prose form instead of pointing at it.
      const entryLaunchInvocation = launchInvocation({
        orchestratorInvocation:
          materialized.invocation && pkg?.workflow?.length ? materialized.invocation : null,
        entryInvocations: materialized.entryInvocations,
      });

      // Resume the captured session when continuing interactive work, so the
      // agent keeps its context instead of re-deriving from a cold seed (§5.3).
      let resumeId = shouldResumeSession({
        sessionId: t.sessionId,
        sessionProvider: t.sessionProvider,
        stageCurrent: t.stageCurrent as StageKey,
        provider: launchProvider,
        allowResume: options.allowResume,
      })
        ? (t.sessionId ?? undefined)
        : undefined;
      if (fallback.freshSession) resumeId = undefined; else if (resumeId && sandboxB) resumeId = await guardLaunchResume({ ticketId, ticketLabel: t.key ?? String(ticketId), resumeId, runner: launchBackend.placement.backend, hasSandbox: () => sandboxB!.hasSandbox(ticketId), warn: (m) => vscodeNotify.warn(m) });
      // A core whose resume id can go stale validates it here (opencode2). A
      // missing id is dropped BEFORE the seed is composed, so the launch is a
      // fresh full seed rather than a dangling `--session`. Adapters with no
      // such failure mode omit `resolveResume`.
      if (resumeId && adapter.resolveResume) {
        resumeId = await adapter.resolveResume(resumeId, {
          cwd: wt.path,
          debug: (message: string) => logger.debug(message),
        });
      }
      const fixBrief =
        t.stageCurrent === 'fix' ? fixBriefForTicket(localStore, ticketId) : null;
      // A send-back hand-off that never reached this core (a switch, a fresh
      // launch, a resume after an undelivered hand-off) is still an unread host event.
      const sendBack =
        !options.seedPrompt
          ? sendBackBriefForTicket(localStore, ticketId)
          : null;

      // Seed composition (materialization is complete — entryInvocations available).
      // Aggregate the ticket context once; each seed composes from its halves.
      // The authored half (prompt/brief/attachments/parents) rides the kickoff;
      // the structured-facts half (stage/gates/repos/worktrees/servers/PRs)
      // rides the instruction layer delivered through the core's own channel.
      const ticketContext = buildTicketContext(
        localStore,
        currentManifest(),
        ticketId,
        context.globalStorageUri.fsPath, { markNotesShown: true },
      );
      const driftNotes = await computeDriftNotes(ticketContext, undefined, (msg) => logger.debug(msg));
      const renderCtx = (sections: 'all' | 'narrative' | 'facts', headingId?: boolean): string =>
        renderTicketContext(ticketContext, (msg) => logger.debug(msg), { sections, headingId, driftNotes });
      const guideInstruction = sandboxed ? null : renderGuideInstruction(buildCliGuidePrefix(cliTok), hasMcp);
      // A ticket scoping only non-runnable repositories can never have a server,
      // so the rule would be noise there — the same gate the dashboard's
      // `hasRunnableRepos` applies (`ui/dashboard/state.ts`).
      const seedServersPrefix = !sandboxed && (t.selectedRepos ?? []).some(
        (r) => currentManifest()?.repositories?.[r]?.service !== undefined,
      )
        ? buildCliServersPrefix(cliTok)
        : undefined;
      const serversInstruction = seedServersPrefix
        ? renderServersInstruction(seedServersPrefix)
        : null;
      // Solo-agent launches on a core whose native channel cannot coexist with
      // the materialized persona (codex/opencode) carry the rules in the
      // kickoff; a fresh launch with no entry command stays self-contained for
      // the same reason (the fallback invariant). Both inline the whole layer.
      const inlineInstructions =
        !entryLaunchInvocation || Boolean(soloAgent && adapter.instructions?.soloFallback);
      // Inline launches render the full context as authored text (self-contained);
      // the split only happens when the instruction layer actually rides a file.
      const factsContext = inlineInstructions ? undefined : renderCtx('facts');
      let seed: SessionSeed;
      if (options.seedPrompt) {
        // A caller with one specific job for this session (the merge brief
        // behind "Resolve conflicts") wins over every composed seed below.
        seed = composeConflictSeed({
          // Args are `<key> <repo>` (arch:AC-20): one key token, never `T758 · KEY`.
          keyToken: t.key?.trim() || formatId('ticket', ticketId),
          ...(options.seedRepo ? { repo: options.seedRepo } : {}),
          conflictBrief: options.seedPrompt,
          ...(materialized.entryInvocations?.['resolve-conflict']
            ? { invocation: materialized.entryInvocations['resolve-conflict'] }
            : {}),
          ...(markerInstruction ? { markerInstruction } : {}),
          ...(factsContext ? { factsContext } : {}),
          ...(inlineInstructions ? { inlineInstructions } : {}),
        });
      } else if (resumeId) {
        // Resume path: instructions are regenerated and re-attached; the
        // kickoff shrinks to the continue/fix brief under the invocation.
        const brief =
          fixBrief ?? sendBack?.text ?? `Continue the in-progress work on ticket ${formatTicketRef(ticketId, t.key)}. Re-read live state if needed.`;
        const resumeOrFixInvocation =
          t.stageCurrent === 'fix' && materialized.entryInvocations?.['fix']
            ? materialized.entryInvocations['fix']
            : materialized.entryInvocations?.['resume'];
        seed = composeResumeSeedEntry({
          ticketKey: formatTicketRef(ticketId, t.key),
          resumeBrief: brief,
          ...(resumeOrFixInvocation ? { invocation: resumeOrFixInvocation } : {}),
          ...(markerInstruction ? { markerInstruction } : {}),
          ...(serversInstruction ? { serversInstruction } : {}),
          ...(factsContext ? { factsContext } : {}),
          ...(inlineInstructions ? { inlineInstructions } : {}),
        });
      } else {
        // Fresh launch: narrative authored text when a materialized invocation
        // exists (operational facts move to the instruction layer); full
        // context otherwise (self-contained inline).
        seed = buildSessionSeed({
          authoredContext: renderCtx(entryLaunchInvocation ? 'narrative' : 'all', inlineInstructions),
          ...(factsContext ? { factsContext } : {}),
          ...freshLaunchLead({
            stage: t.stageCurrent,
            fixBrief,
            sendBackText: sendBack?.text,
            approachPrompt: approachPrompt ?? delegation,
            entryInvocation: entryLaunchInvocation,
            fixEntryInvocation: materialized.entryInvocations?.['fix'],
            ticketKey: t.key ?? '',
          }),
          ...(markerInstruction ? { markerInstruction } : {}),
          ...(guideInstruction ? { guideInstruction } : {}),
          ...(serversInstruction ? { serversInstruction } : {}),
          ticketKey: t.key || String(ticketId),
          ...(inlineInstructions ? { inlineInstructions } : {}),
          debug: (msg) => logger.debug(msg),
        });
      }
      // Write the instruction layer to disk and attach it to the session; the
      // adapter delivers it through its DECLARED channel (native file, or a
      // pointer in the kickoff). A fallback launch inlined it, so nothing is
      // written and no `instructions` is threaded.
      const scrub = sandboxSeedScrubber({ sandboxed, store: localStore, ticketId, storageDir: context.globalStorageUri.fsPath, backend: launchBackend, log: (m) => logger.debug(`[session] ticket ${t.key ?? ticketId}: ${m}`) }); // rewrite host paths, then scrub host commands (AC-34)
      const sessionInstructions = seed.instructions
        ? writeSessionInstructions(
            join(context.globalStorageUri.fsPath, 'session-instructions', String(ticketId)),
            scrub(seed.instructions)!,
          )
        : undefined;
      const seedPrompt: string | undefined = scrub(seed.kickoff) || undefined;
      const extraArgs =
        materialized.extraArgs.length > 0
          ? materialized.extraArgs
          : undefined;

      // A SOURCED approach (git/npm) that produced neither a method prompt NOR
      // materialized artifacts is broken (dangling entrypoint / package missing)
      // — warn so it isn't mistaken for the approach's method being applied. The
      // session still opens with ticket context; only the approach method is
      // missing. A BUILT-IN approach (no source) legitimately has no method —
      // never warn there.
      const approachDef = (currentManifest()?.approaches ?? []).find((a) => a.id === t.approach);
      const approachIsSourced = approachDef?.source !== undefined;
      if (t.approach && approachIsSourced && approachPrompt === null && extraArgs === undefined) {
        void toast.warn(
          `Approach "${t.approach}" gave no method prompt or loadable artifacts, so Karst opens the ticket with its context only. ` +
            `Check the approach entrypoint in the manifest, then reinstall it.`,
        );
      }

      // Resolve the launch model: the ticket's own model wins, else the manifest
      // default, else undefined (let the agent CLI pick). Threaded as `--model`.
      // The provider it's resolved against is this same ticket's own resolved
      // agent core (§ agent core selection) — a ticket overridden to a different
      // provider must not carry an incompatible model pick across the switch.
      // A host-only assignment override (the Fix path) supplies the model
      // VERBATIM: the assignment was already provider-checked and fully
      // resolved at the process boundary, so no precedence is re-applied here.
      const model = identity.model;

      // Resolve the launch effort the same way: the ticket's own effort wins,
      // else the manifest default, else undefined (the agent CLI's default).
      // Only carried when the RESOLVED model advertises it (§ Execution policy
      // resolution). A host-only assignment override supplies it verbatim.
      const effort = identity.effort;

      const quotaLine = sshSessionQuotaLine(launchBackend.placement, launchProvider, sshRemote?.name); // D826 (@arch:AC-29)

      // Terminal name/icon/color are frozen at creation, so the tab carries the
      // status-free brand mark from the start — never a stage-at-launch glyph
      // hue, which the tab would keep for the rest of its life (869egvp46-fu2).
      // The template keeps the stage legible as text. The one-char follow-up
      // marker is FORCED at this seam (terminalTicketName) so a follow-up's
      // terminal reads as a follow-up whatever the template says (869ehqx68-fu1).
      const naming = terminalNaming({
        name: terminalTicketName(t, currentManifest()?.terminalNameTemplate),
        brandIcon,
      });

      // View-only quota warning (D163): the resolved core is near a limit. Fired
      // only for a real launch — a recovery re-launch is automatic and must not
      // stack warnings. Never awaited, never blocking. A direct ssh ticket is
      // skipped (D826): the host snapshot describes this Mac's login, not the
      // remote one, and the terminal description carries its unknown quota line.
      if (!options.recovery && quotaLine === undefined) quotaOps.warnBeforeLaunch(launchProvider, accountForLaunch(launchProvider, resumeId, options.account));

        await sessions.openSession(
          adapter,
          ticketId,
          wt.path,
          { key: t.key, title: t.title },
          seedPrompt,
          extraArgs,
          model,
          resumeId,
          naming,
          materialized.ownedPaths,
          {
            ...options,
            ...(effort ? { effort } : {}),
            ...(quotaLine ? { quotaLine } : {}),
            // The regenerated instruction layer, delivered through the core's
            // own channel; absent when the composer inlined it into the kickoff.
            ...(sessionInstructions ? { instructions: sessionInstructions } : {}),
            // Carries `dbPath` too — the same literal set the seed was composed from.
            ...cliSessionInput(cliLit),
            ...(Object.keys(launchPacks.servers).length > 0 ? { mcpExtraServers: launchPacks.servers } : {}),
            debug: (message: string) => logger.debug(message),
            sandbox: currentManifest()?.agentSandbox === true, onSandboxMode: (line: string) => logger.info(`[session] ticket ${t.key ?? ticketId} agent mode: ${line}`), // AC-31
            ...launchBackend.options, // AC-32
            ...(sandboxLaunchFailureApplies({ backends: currentManifest()?.agentBackends, remotes: currentManifest()?.remotes, core: launchProvider, override: t.agentBackend }) ? sandboxLaunchFailureOptions({ ticketId, ticketLabel: t.key ?? String(ticketId), core: launchProvider, ...(sshRemote ? { sshRemote: sshRemote.name } : {}), captureDir: join(context.globalStorageUri.fsPath, 'artifacts', t.key ?? String(ticketId)), warn: (m) => logger.warn(m), notify: vscodeNotify, markNotStarted: (id) => { setAgentState(localStore, id, 'not-started'); provider.refresh(); dashboard.pushState(id); }, removeSandbox: () => sandboxLife.remove(ticketId), oomReport: (id) => sandboxLife.oomReport(id).catch(() => null), interruptRun: (id, detail) => { interruptImplementationRun(localStore, id, new Date().toISOString(), detail); }, hostEnded: (id) => sandboxLife.sessionEnder.ended(id), killContext: () => dockerKillContext(), failClosed: options.failClosed === true, onRoundDied: (id, detail) => autopilot.roundDied(id, detail), runOnHost: async (id) => { updateTicketFields(localStore, id, { agentBackend: 'host' }); sandboxB?.remember(id, null); sandboxLife.recordLaunchPlacement(id, { backend: 'host', core: null, sandboxName: null, reason: 'Run on Host after sandbox launch failure' }, launchProvider); provider.refresh(); dashboard.pushState(id); await vscode.commands.executeCommand('karst.openSession', id); }, retrySandbox: async (id) => { await vscode.commands.executeCommand('karst.openSession', id); }, dropStaleResume: (id) => { setSessionId(localStore, id, null, null); } }) : {}), // AC-32 launch failure
          },
          // Record the session manager's active provider/model snapshot, so a
          // later fix recovery reads the identity that ACTUALLY launched this
          // session — not the one a manifest edit resolves today. A host-only
          // assignment carries its configured agent name too.
          {
            provider: launchProvider,
            model: model ?? null,
            ...(options.assignment?.agentName
              ? { agentName: options.assignment.agentName }
              : {}),
          },
        );
        if (sessions.isOpen(ticketId)) {
          ownedSessionTickets.add(ticketId);
          await persistOwnedSessionTickets(); sandboxB?.reattach(ticketId); // AC-32 re-verify
        }
        showStatusFor(ticketId);
        if (!sessions.isOpen(ticketId)) { await launchBackend.abortLaunch?.(); return { kind: 'failed', reason: 'no session open after launch' }; }
        // The brief is consumed only once the session is open, so a failed launch can retry it.
        if (sendBack) markRead(localStore, sendBack.messageIds);
        return { kind: 'launched' };
        } catch (launchError) { if (!sessions.isOpen(ticketId)) await launchBackend.abortLaunch?.(); throw launchError; }
      },
    ),
    vscode.commands.registerCommand('karst.spinTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      // A spin creates worktrees and installs deps into them; both tools fail
      // deep inside that, long after the user stopped watching.
      if (!(await guardCapability('worktrees')) || !(await guardCapability('gates'))) return;

      const manifest = await resolveManifest(logger.info);
      if (!manifest) return; // no folder / scaffolded / invalid — message already shown

      // Ticket label (key — title) for all the spin chrome, not the raw id —
      // prefixed with the one-char follow-up marker when applicable.
      let label: string;
      try {
        const t = getTicket(localStore, ticketId);
        label = compactTicketLabel(t, ticketLabel(t, manifest.ticketLabelTemplate));
      } catch {
        void toast.error(`${toastLabel(ticketId)} does not exist. Refresh the ticket list.`);
        return;
      }

      // Pre-select all repositories on first spin; later spins default to the set
      // the user last chose for THIS ticket (workspace-scoped memory); a repo that
      // left the manifest drops out. `servicesOnly` (the dashboard's server
      // Start/Restart) narrows the list to runnable repos — see `spinPicks.ts`.
      const servicesOnly = servicesOnlyArg(arg);
      const memKey = `karst.spin.services.${ticketId}`;
      const remembered = context.workspaceState.get<string[]>(memKey);
      const items = spinRepoPicks(manifest, remembered, { servicesOnly });
      if (items.length === 0) {
        void toast.info('No repository declares a service to run. Add a service to a repository in karst.yml.');
        return;
      }

      const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true,
        title: servicesOnly
          ? `Start ${label} — select services`
          : `Spin ${label} — select repositories`,
      });
      if (!picked || picked.length === 0) return; // cancelled or empty
      const hot = picked.map((i) => i.label);

      // Remember this choice so the next spin of this ticket pre-selects it.
      await context.workspaceState.update(memKey, hot);

      try {
        const result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `Spinning ${label}…`,
            cancellable: true,
          },
          (_progress, token) => {
            // Bridge VS Code's CancellationToken to a standard AbortSignal that
            // threads down into the health wait + child processes.
            const ctrl = new AbortController();
            token.onCancellationRequested(() => ctrl.abort());
            return withSandboxSpin(() => sandboxB?.deps, spinWithGateSnapshot, (id) => sandboxLife.syncParentOf(id))(localStore, manifest, ticketId, hot, { signal: ctrl.signal, // AC-32
              debug: (message) => logger.debug(message),
            });
          },
        );
        provider.refresh();
        dashboard.pushState(ticketId);
        void toast.info(
          `${toastLabel(ticketId)}: ${plural(result.servers.length, 'server', 'servers')} running.`,
        );
        // A conflicting dev server that had to be killed is the user's own
        // process — an unreported reap is how a "why did my dev server die?"
        // mystery starts (the archive paths raise the same warning).
        if (result.reclaimedPids.length > 0) {
          void toast.warn(
            `${toastLabel(ticketId)}: Karst stopped ${plural(result.reclaimedPids.length, 'conflicting dev server', 'conflicting dev servers')} ` +
              `to free the allocated ports.`,
          );
        }
      } catch (err) {
        provider.refresh(); // partial state is real; surface it
        dashboard.pushState(ticketId); // surface failed servers on the dashboard
        if (err instanceof SpinCancelledError) {
          // User-initiated: quiet info, not a red error toast.
          void toast.info(`${toastLabel(ticketId)}: the spin is cancelled.`);
        } else {
          void toast.error(
            `${toastLabel(ticketId)}: the spin failed (${reasonText(err)}).`,
          );
        }
      }
    }),
    // Build a chosen worktree's karst-extension checkout and open it as the
    // extension development host in a new window — the F5 flow without ever
    // opening the (hidden, path-typed) worktree folder. OFF by default
    // (karst.launchWorktreeDev.enabled), and lists only worktrees whose
    // package.json says "karst"; a ticket's other repos are not launchable and
    // never appear.
    vscode.commands.registerCommand('karst.launchWorktreeExtension', async () => {
      if (!(await guardCapability('worktrees'))) return;
      if (!launchWorktreeConfig().enabled) {
        void toast.warn(
          LAUNCH_WORKTREE_DISABLED,
        );
        return;
      }
      const project = currentProject();
      if (!project) {
        void toast.warn(
          'Open a workspace folder first, then launch a worktree extension.',
        );
        return;
      }
      const rows = selectLaunchableWorktrees(listWorktreesByProject(localStore, project.id));
      if (rows.length === 0) {
        void toast.info(
          'No karst-extension worktrees in this project. Scope a ticket against the karst repository first.',
        );
        return;
      }
      const items = rows.map((r) => ({
        label: `${formatTicketRef(r.ticketId, r.key)} · ${r.branch ?? 'no branch'}`,
        description: r.repo,
        detail: r.path,
      }));
      const picked = await vscode.window.showQuickPick(items, {
        title: 'Launch Worktree Extension (Development)',
        placeHolder: 'Pick a worktree to build and open as the extension dev host',
      });
      if (!picked) return;
      const row = rows[items.indexOf(picked)];
      if (row) await launchWorktreeDevWindow(row.path);
    }),
    // "Add ticket" opens the ticket form (create mode). A manifest is
    // resolved first so the classify-gate + repo picker have services to show.
    vscode.commands.registerCommand('karst.openTicketForm', () => openTicketFormCreate()),
    // Deprecated alias. A command id is externally consumable — a user's
    // keybindings.json or another extension may already invoke it — so the old
    // `onboarding` spelling stays registered and simply forwards. It is hidden
    // from the palette via `menus.commandPalette` in package.json; drop it only
    // in a release that can state the break (glossary rename, 869ecknnn).
    vscode.commands.registerCommand('karst.openOnboarding', () => openTicketFormCreate()),
    vscode.commands.registerCommand('karst.editTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      const manifest = await resolveManifest(logger.info);
      if (!manifest) return;
      manifests.set(manifest, manifestPathOrThrow());
      ticketForm.openEdit(ticketId);
    }),
    // Follow-up: a done ticket spawns a linked child that inherits its
    // repos/approach/agent/model and carries its brief+PRs into the new
    // session's context (§ continue work on a ticket). Opens the ticket form in edit mode so
    // the user types the actual follow-up ask straight away.
    vscode.commands.registerCommand('karst.createFollowUpTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      await createFollowUpTicketOp(lifecycleDeps, ticketId);
    }),
    // Sub-task (design NDL-70 §8): a parent that is not yet shipping spawns a
    // linked child that stacks on its branch. The TITLE and the blocking flag
    // are the only facts the writer needs; the sub-task's own description is
    // its separate ask, typed in the edit form this op opens. Input is
    // validated host-side — the webview only ever sends "create-subtask".
    vscode.commands.registerCommand('karst.createSubtask', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      const title = await vscode.window.showInputBox({
        title: 'Add sub-task',
        prompt: 'What should this sub-task do?',
        placeHolder: 'Extract the base-branch resolver',
        ignoreFocusOut: true,
        validateInput: (value) => (value.trim().length === 0 ? 'A title is required.' : undefined),
      });
      if (title === undefined) return;
      const pick = await vscode.window.showQuickPick(
        [
          { label: 'Blocking', description: 'Hold the parent before it leaves implement', blocking: true },
          { label: 'Non-blocking', description: 'Advisory — does not hold the parent', blocking: false },
        ],
        { title: 'Does this sub-task block the parent?', ignoreFocusOut: true },
      );
      if (pick === undefined) return;
      await createSubtaskOp(lifecycleDeps, ticketId, { title: title.trim(), blocking: pick.blocking });
    }),
    // Detach a started sub-task from its parent (design NDL-70 §5 'Detach'):
    // rebase onto the parent's base and clear the parent link.
    vscode.commands.registerCommand('karst.detachSubtask', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      await detachSubtaskOp(lifecycleDeps, ticketId);
    }),
    vscode.commands.registerCommand('karst.openTicketScmDiff', async (arg: unknown) => {
      if (typeof arg !== 'string' || arg.length === 0) return;
      await ticketScm.openChange(arg);
    }),
    vscode.commands.registerCommand('karst.scmOpenFile', (arg: unknown) => {
      const changeId = diffNodeChangeId(arg);
      if (changeId === undefined) return;
      ticketScm.openFile(changeId);
    }),
    vscode.commands.registerCommand('karst.scmDiscard', async (arg: unknown) => {
      const changeId = diffNodeChangeId(arg);
      if (changeId === undefined) return;
      await ticketScm.discard(changeId);
    }),
    vscode.commands.registerCommand('karst.scmUnstage', async (arg: unknown) => {
      const changeId = diffNodeChangeId(arg);
      if (changeId === undefined) return;
      await ticketScm.unstage(changeId);
    }),
    vscode.commands.registerCommand('karst.archiveTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      await sshBridge.stop(ticketId);
      await archiveTicketOp(archiveDeps, ticketId);
    }),
    vscode.commands.registerCommand('karst.sandbox.rebuild', async (arg: unknown) => { const id = await sandboxLife.commandTarget(ticketIdArg(arg), 'rebuild'); if (id !== undefined) await sandboxLife.rebuild(id); }),
    vscode.commands.registerCommand('karst.sandbox.sync', async (arg: unknown) => { const id = await sandboxLife.commandTarget(ticketIdArg(arg), 'sync'); if (id !== undefined) await sandboxLife.sync(id); }),
    vscode.commands.registerCommand('karst.sandbox.stashUpdate', async (arg: unknown) => { const id = await sandboxLife.commandTarget(ticketIdArg(arg), 'stash and update'); if (id !== undefined) await sandboxLife.stashUpdate(id); }), vscode.commands.registerCommand('karst.sandbox.dispose', async (arg: unknown) => { const id = await sandboxLife.commandTarget(ticketIdArg(arg), 'remove'); if (id !== undefined) await sandboxLife.dispose(id); }),
    vscode.commands.registerCommand('karst.sandbox.setup', async (arg: unknown) => { const id = await sandboxLife.commandTarget(ticketIdArg(arg), 'set up'); if (id !== undefined) await sandboxB?.rerunSetup(id); }),
    vscode.commands.registerCommand('karst.sandbox.cleanupOrphans', () => sandboxLife.cleanupOrphans()),
    vscode.commands.registerCommand('karst.sandbox.cleanupForeignRemote', () => sandboxLife.cleanupForeignRemote()),
    // D830: "Forget remote workspace", the one manual exit of an unusable remote placement.
    vscode.commands.registerCommand('karst.forgetRemoteWorkspace', async (arg: unknown) => { const id = await sandboxLife.commandTarget(ticketIdArg(arg), 'forget the remote workspace of'); if (id !== undefined) await sandboxLife.forgetRemoteWorkspace(id); }),
    // Human-only close/reopen (@arch:STAGEMACH): logic in ops/closeOps.ts + ops/closeCommands.ts.
    { dispose: onDrainChange(() => dashboard.pushAllStates()) }, // the dashboards show the waiting reload
    registerReloadWhenIdle(localStore, drain, (m) => logger.info(m), (id) => void maybeDrive(id, 'drain-cancelled')),
    registerKeepAwake(localStore, drain, () => currentProject()?.id, (m) => logger.debug(m)),
    ...registerCloseCommands({
      store: localStore, notify, log: { error: logError }, projectId: () => currentProject()?.id,
      activeTicketId: () => activeTicket.get() ?? undefined, stopWork: (id) => { driver.requestStop(id); sessions.disposeSession(id); },
      refresh: (id) => { provider.refresh(); dashboard.pushState(id); void subtaskAutostart.sweep(); },
      ui: {
        registerCommand: (id, h) => vscode.commands.registerCommand(id, h),
        showInputBox: (o) => Promise.resolve(vscode.window.showInputBox({ ...o, ignoreFocusOut: true })),
        pickTicket: async (picks, placeHolder) => (await vscode.window.showQuickPick([...picks], { placeHolder }))?.ticketId,
      },
    }),
    vscode.commands.registerCommand('karst.unarchiveTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      await unarchiveTicketOp(archiveDeps, ticketId);
    }),
    // Pause/unpause from the sidebar context menu. Same seam as the dashboard
    // action: the store flag is stamped BEFORE the running round is asked to
    // stop, and unpause nudges the driver through `maybeDrive` rather than
    // driving directly, so §5.4's single-flight rules still hold.
    vscode.commands.registerCommand('karst.memoryWait', (arg: unknown) => memoryGuard?.resolveWait(ticketIdArg(arg))),
    vscode.commands.registerCommand('karst.pauseTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      pauseTicket(localStore, ticketId);
      driver.requestStop(ticketId);
      provider.refresh();
      dashboard.pushState(ticketId);
    }),
    vscode.commands.registerCommand('karst.unpauseTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      unpauseTicket(localStore, ticketId);
      provider.refresh();
      dashboard.pushState(ticketId);
      maybeDrive(ticketId, 'unpause');
    }),
    vscode.commands.registerCommand('karst.deleteTicket', async (arg: unknown) => {
      const ticketId = ticketIdArg(arg);
      if (ticketId === undefined) return;
      await deleteTicketOp(lifecycleDeps, ticketId);
    }),
    vscode.commands.registerCommand('karst.archiveInactiveWorktrees', () =>
      archiveInactiveWorktreesOp({
        store: localStore,
        git: defaultGitRunner,
        manifest: currentManifest,
        projectId: () => currentProject()?.id,
        notify,
        log: { info: (m) => logger.info(m) },
        refresh: () => provider.refresh(),
        beforeRemove: artifactCapture.beforeRemove,
      }),
    ),
    vscode.commands.registerCommand('karst.compactArchivedWorktrees', async () => {
      const manifest = currentManifest();
      if (!manifest) {
        void toast.warn('No manifest is loaded. Open a folder that has a karst.yml.');
        return;
      }
      const result = await compactArchivedWorktrees(defaultGitRunner, localStore, 7 * 24 * 60 * 60 * 1000);
      void toast.info(
        `Compacted ${plural(result.compacted, 'archive', 'archives')}, skipped ${result.skipped}, failed ${result.failed}. ` +
          `Swept ${plural(result.sweep.prunedBranches, 'orphan branch', 'orphan branches')} and ${plural(result.sweep.prunedArchiveRefs, 'orphan ref', 'orphan refs')}.`,
      );
      provider.refresh();
    }),
    (doctorWiring = registerDoctorCommand({ brandIcon, cli: () => cliSessionInput(cliLiteral(context, dbPath)), removeSandbox: (id) => sandboxLife.remove(id) })).command,
    vscode.commands.registerCommand('karst.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('karst.showActivity', async () => { provider.revealActivity(); await vscode.commands.executeCommand(`${SIDEBAR_VIEW_ID}.focus`); }),
    vscode.commands.registerCommand('karst.showAttention', async () => {
      const items = currentAttention();
      if (items.length === 0) {
        // The command is palette-reachable even at zero; an empty picker would
        // read as a broken list rather than an answer.
        void toast.info('No tickets need your input.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        attentionPicks(items),
        { placeHolder: 'Tickets needing you' },
      );
      if (picked) void vscode.commands.executeCommand('karst.openDashboard', picked.ticketId);
    }),
    vscode.commands.registerCommand('karst.openTokenUsage', (arg: unknown) =>
      tokenUsagePanel.open(arg === 'quota' ? 'quota' : 'spend'),
    ),
    vscode.commands.registerCommand('karst.openResources', () => resourcesPanel.open('resources')),
    vscode.commands.registerCommand('karst.openServers', () => resourcesPanel.open('servers')),
    vscode.commands.registerCommand('karst.showLogs', () => channel.show()),
    vscode.commands.registerCommand('karst.search', async () => {
      const query = await vscode.window.showInputBox({ prompt: 'Filter tickets' });
      provider.setFilter(query ?? '');
    }),
    vscode.commands.registerCommand('karst.filterState', async () => {
      // Facet counts reflect the live store; the current selection is pre-picked
      // so the multi-select picker reads as a stateful toggle. Multiple status
      // facets can be chosen at once (their union); `normalizeSelection` (via
      // setFacets) resolves the exclusive All/Archived cases.
      const scope = { projectId: currentProject()?.id };
      const counts = facetCounts(
        listTickets(localStore, scope),
        listArchivedTickets(localStore, scope).length,
      );
      const active = new Set(provider.getFacets());
      const picks = await vscode.window.showQuickPick(
        facetPicks(counts, FACETS, active),
        { placeHolder: 'Filter tickets by state (pick any)', canPickMany: true },
      );
      // `undefined` = dismissed (leave selection); an empty array = cleared → All.
      const facets = resolveFacetPicks(picks);
      if (facets) provider.setFacets(facets);
    }),
    vscode.commands.registerCommand('karst.openSettings', () => {
      // Settings reads the manifest file DIRECTLY, not via resolveManifest — an
      // INVALID manifest must open the panel (with its error banner) rather than
      // fire a toast, since fixing a broken manifest is the point of this page.
      // We only bail (with a message) for the two cases the panel can't help:
      // no workspace folder, and no manifest file to edit at all.
      let path: string;
      try {
        path = manifestPathOrThrow();
      } catch {
        void toast.error('Open a folder before using Karst.');
        return;
      }
      if (!existsSync(path)) {
        void toast.warn(
          'No karst.yml in this workspace yet — create a ticket to scaffold one.',
        );
        return;
      }
      // loadSettingsState reads the file: valid → typed values, invalid → raw
      // fallback + the error, shown inline. No toast either way.
      settings.open();
    }),
    vscode.commands.registerCommand('karst.openManifest', async () => {
      // Opens the FILE, deliberately — not the settings panel. Config karst
      // parses but does not render (docs/config-ui-coverage.md, D1) is only
      // reachable here, so this must work even when the manifest is invalid.
      let path: string;
      try {
        path = manifestPathOrThrow();
      } catch {
        void toast.warn('No workspace folder is open. Open a folder first.');
        return;
      }
      if (!existsSync(path)) {
        void toast.warn(
          `No manifest at ${path}. Run onboarding to scaffold one.`,
        );
        return;
      }
      const doc = await vscode.workspace.openTextDocument(path);
      await vscode.window.showTextDocument(doc);
    }),
    vscode.commands.registerCommand('karst.openGettingStarted', () => gettingStarted.open()),
    // Reprobe on demand: the user installs a tool in a terminal, clicks the status
    // bar, and karst answers without a window reload. No polling — nothing else
    // knows when an install finishes, and a timer would probe PATH forever.
    vscode.commands.registerCommand('karst.recheckDeps', async () => {
      const missing = await refreshDepsStatus({ recheck: true });
      if (missing.length === 0) {
        void toast.info('Karst has every tool it needs.');
        return;
      }
      gettingStarted.open();
    }),
  );
  restoreGate.open(makeRestorers<vscode.WebviewPanel>({ store: localStore, dashboard, changes, ticketForm, proposalPrefill: proposalOps.prefillFor, proposalOutcome: proposalOps.outcomeFor, manifestReady: () => currentManifest() !== undefined, settings, gettingStarted, doctor: doctorWiring, usage: tokenUsagePanel, resources: resourcesPanel, ...restoreHosts.hosts() }));

  // VS Code restores terminal tabs across an extension-host reload, but the old
  // host's SessionManager cannot be restored with them. Adopt visible current-
  // project terminals into the new manager, then recover only owned sessions
  // that remain hidden in the background through the registered command so its
  // usual scoping/seed/materialization path is preserved.
  const toRecoveryCandidate = (
    ticket: ReturnType<typeof listTickets>[number],
  ): RecoveryCandidate => {
    return {
      id: ticket.id,
      agentState: ticket.agentState,
      canResume: shouldResumeSession({
        sessionId: ticket.sessionId,
        sessionProvider: ticket.sessionProvider,
        stageCurrent: ticket.stageCurrent as StageKey,
        provider: resolveTicketProvider(currentManifest() ?? emptyManifest(), ticket),
      }),
      hasWorktree: listWorktreesByTicket(localStore, ticket.id).length > 0,
    };
  };
  const projectId = currentProject()?.id;
  const currentTickets =
    projectId === undefined ? [] : listTickets(localStore, { projectId });
  const candidates: RecoveryCandidate[] = currentTickets.map(toRecoveryCandidate);
  const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));

  // A terminal tab can be revived AFTER this activation scan — VS Code restores
  // them on its own schedule — and one that lands late used to be invisible to
  // karst forever: background recovery then launched a SECOND agent beside the
  // still-running first, leaving the user two tabs for one ticket. Every
  // terminal opened from here on is reconciled the same way the scan does it,
  // classified against the store as it stands at that moment.
  const classifyLateSession = (ticketId: number): RestoredSessionDisposition => {
    const project = currentProject()?.id;
    if (project === undefined) return 'ignore';
    const ticket = listTickets(localStore, { projectId: project }).find(
      (row) => row.id === ticketId,
    );
    return classifyRestoredSession(ticket ? toRecoveryCandidate(ticket) : undefined);
  };
  context.subscriptions.push(
    // A terminal karst launched in a PREVIOUS window comes back without its
    // env, so its pid has to be read before it can be named — that probe is
    // what makes this handler async.
    vscode.window.onDidOpenTerminal(async (terminal) => {
      await terminalIdentity.resolve(terminal);
      // A graph session terminal can be revived AFTER the activation scan too;
      // re-attach it now (idempotent) so a live graph session is never left
      // "not attached to this window" until the next coordinator sweep.
      await reattachGraphSessions();
      const session = restoredSessionOf(terminal, terminalIdentity);
      if (!session) return;
      const outcome = sessions.adoptLateSession(session, classifyLateSession);
      if (outcome.kind === 'adopted') {
        logger.info(
          `session recovery: adopted late-restored terminal for ticket ${session.ticketId}`,
        );
        provider.refresh(); if (getPlacement(localStore, session.ticketId)?.backend === 'ssh') sandboxB?.reattach(session.ticketId); // D823: its tunnels died with the old window
        dashboard.pushState(session.ticketId);
        return;
      }
      if (outcome.kind === 'duplicate') {
        logger.warn(
          `session recovery: closed a duplicate restored terminal for ticket ${session.ticketId}`,
        );
      }
    }),
    // A closed terminal's pid is free for the OS to hand to anything, so its
    // record must not outlive it.
    vscode.window.onDidCloseTerminal((terminal) => {
      const named = terminalIdentity.identify(terminal);
      if (!named) return;
      // One graph terminal closing says nothing about the ticket's others —
      // forget just this pid. A session terminal is the ticket's only one.
      if (named.graph) terminalIdentity.forgetTerminal(terminal);
      else terminalIdentity.forget(named.ticketId);
    }),
  );

  // Records for tickets this window can no longer act on are dead weight, and
  // every one of them is a pid that could be reused by an unrelated process.
  if (projectId !== undefined) {
    terminalIdentity.prune(currentTickets.map((ticket) => ticket.id));
  }
  // Every terminal already revived must be identifiable BEFORE the scan below
  // decides what to adopt: a pid still being probed reads as "no session here",
  // and background recovery would launch a second agent beside the live one.
  await Promise.all(
    vscode.window.terminals.map((terminal) => terminalIdentity.resolve(terminal)),
  );
  // Planning terminals survive a reload but the ops' live map does not —
  // re-register them so open focuses (not duplicates) and archive disposes.
  planning.adopt(vscode.window.terminals.map((terminal) => ({
    name: terminal.name,
    env: terminalEnv(terminal),
    cwd: graphTerminalCwd(terminal) || undefined,
    exited: terminal.exitStatus !== undefined,
    terminal: wrapTerminal(terminal),
  })));
  // Planning proposals: the host scans session outboxes (watch + a poll while a
  // session is live) and the user confirms each one (ops/planningProposalOps.ts).
  const planRoot = join(storageDir, 'planning-scratch');
  mkdirSync(planRoot, { recursive: true });
  const outbox = createPlanningOutbox({ store: localStore, projectId: () => currentProject()?.id,
    sessions: () => planning.list().map((s) => ({ id: s.id, scratch: join(planRoot, String(s.id)) })),
    knownRepos: () => { const m = currentManifest(); return m && Object.entries(m.repositories).filter(([, d]) => d.enabled !== false).map(([n]) => n); },
    windowId: randomUUID(), now: () => Date.now(), notify, debug: (m) => logger.debug(m), storageDir,
    onProposal: (p, change) => { provider.refresh(); void proposalOps.announce(p, change); },
    repoPaths: (names) => repoPathsOf(currentManifest(), names), resolveBaseShas: (names) => resolveBaseShasOf(currentManifest(), names), commitExists: (r, h) => commitExistsViaGit(r, h, execGit),
    pathTargets: (names) => repoTargetsOf(currentManifest(), names), gitBatch: gitCatFileBatch, onWarnings: () => provider.refresh() });
  planningCheckingIds = () => outbox.checkingIds();
  let planScanTimer: NodeJS.Timeout | undefined;
  const planScan = (): void => { clearTimeout(planScanTimer); planScanTimer = setTimeout(() => { try { outbox.scan(); } catch (e) { logError('planning: outbox scan failed', e); } }, 200); };
  let planWatcher: { close(): void } | undefined;
  try { planWatcher = fsWatch(planRoot, { recursive: true }, planScan); } catch (e) { logger.debug(`[planning] outbox watch unavailable: ${String(e)}`); }
  const planPoll = setInterval(() => { if (planning.list().some((s) => s.live)) planScan(); }, 3000);
  context.subscriptions.push({ dispose: () => { planWatcher?.close(); clearInterval(planPoll); clearTimeout(planScanTimer); } });
  planScan();
  for (const p of listPendingProposals(localStore, currentProject()?.id ?? -1)) void proposalOps.announce(p);

  const adoptedVisibleSessions = sessions.reconcileRestoredSessions((ticketId) => {
    return classifyRestoredSession(candidateById.get(ticketId));
  });
  const backgroundRecoveryPlan = planSessionRecovery(
    candidates,
    [...ownedSessionTickets],
    adoptedVisibleSessions,
  );
  // D823: the ssh tunnels died with the old window. Re-open them for an adopted ssh session or a kept ssh stack; a re-launched ticket re-opens its own.
  for (const ticketId of sshTunnelReattachTickets({ tickets: candidates.map((c) => c.id), adopted: new Set(adoptedVisibleSessions.resume), recovering: new Set(backgroundRecoveryPlan.resume), placementOf: (id) => getPlacement(localStore, id), hasRunningService: (id) => hasRunningSandboxService(localStore, id) })) sandboxB?.reattach(ticketId);
  let ownershipChanged = false;
  for (const ticketId of backgroundRecoveryPlan.discard) {
    ownershipChanged = ownedSessionTickets.delete(ticketId) || ownershipChanged;
  }

  for (const ticketId of backgroundRecoveryPlan.idle) {
    setAgentState(localStore, ticketId, 'idle');
    // No resumable session and no worktree means nothing of this ticket is
    // running anywhere — so a recovery round still reading `fixing` is a fix
    // that died with a previous host and will never report. Interrupting it
    // here is what keeps the driver from answering every later trigger with
    // "a fix execution is already in flight" for a session that is gone.
    try {
      if (interruptActiveFixExecution(localStore, ticketId, new Date().toISOString())) {
        logger.info(
          `session recovery: ticket ${ticketId} had a fix execution with no resumable ` +
            `session — recovery round interrupted; the ticket rests at fix for a human`,
        );
      }
    } catch (err) {
      logError(`karst: interrupting the fix execution for ticket ${ticketId} failed`, err);
    }
    ownershipChanged =
      ownedSessionTickets.delete(ticketId) || ownershipChanged;
    logger.warn(
      `session recovery: ticket ${ticketId} has no resumable session or worktree`,
    );
  }
  if (ownershipChanged || ownedSessionTickets.size > 0) await persistOwnedSessionTickets(); // republish: a closed window released its session_owner rows
  if (backgroundRecoveryPlan.idle.length > 0) {
    provider.refresh();
    dashboard.pushAll();
  }
  // Each replacement below reveals its terminal, and every reveal raises the
  // activation the binding listens for. None of that is the user landing on a
  // ticket, so the binding stays out of it until recovery has settled —
  // otherwise a window coming up with several live sessions drags a dashboard
  // open per recovered ticket while it is still starting.
  const revealsDuringRecovery = backgroundRecoveryPlan.resume.length > 0;
  if (revealsDuringRecovery) binder.suspend();
  const recoveryTasks: Array<Promise<unknown>> = [];
  // D555: a live tmux session on a DIRECT, trusted ssh remote opens on the attach — no new SessionStart
  // hook follows. Each probe runs ONE ssh call and only after the trust check; every other ticket is false.
  // The probes run at once, so N ssh tickets wait one ConnectTimeout, not N.
  const recoveryTrust = readRemoteTrust(storageDir, (m) => logger.warn(m));
  const readyOnOpenOf = await Promise.all(backgroundRecoveryPlan.resume.map((ticketId) => liveRemoteSession({
    placement: getPlacement(localStore, ticketId),
    remotes: currentManifest()?.remotes,
    trust: recoveryTrust,
  }).catch((err: unknown) => { logger.warn(`session recovery: ticket ${ticketId} ssh probe failed: ${String(err)}`); return false; })));
  for (const [index, ticketId] of backgroundRecoveryPlan.resume.entries()) {
    const readyOnOpen = readyOnOpenOf[index] === true;
    const recoveryTask = recoverSession(
      sessions,
      recoveryLifecycle,
      ticketId,
      (id) =>
        vscode.commands.executeCommand('karst.openSession', id, {
          recovery: true,
        }),
      readyOnOpen,
    ).then(async (outcome) => {
      const disposition = recoveryOutcomeDisposition(outcome);
      if (disposition === 'ready') return;
      if (disposition === 'retry-next-activation') {
        if (outcome.kind === 'interrupted' && outcome.cleanupError !== undefined) {
          logError(
            `session recovery interrupted cleanup failed for ticket ${ticketId}`,
            outcome.cleanupError,
          );
        }
        return;
      }
      setAgentState(localStore, ticketId, 'idle');
      ownedSessionTickets.delete(ticketId);
      await persistOwnedSessionTickets();
      if (outcome.kind === 'rejected') {
        logError(`session recovery failed for ticket ${ticketId}`, outcome.error);
      } else {
        logger.warn(
          `session recovery failed for ticket ${ticketId}: replacement ${outcome.kind}`,
        );
      }
      provider.refresh();
      dashboard.pushState(ticketId);
    }).catch((error) => {
      logError(`session recovery completion failed for ticket ${ticketId}`, error);
    });
    pendingSessionRecoveryTasks.add(recoveryTask);
    recoveryTasks.push(recoveryTask);
    void recoveryTask.finally(() => {
      pendingSessionRecoveryTasks.delete(recoveryTask);
    });
  }
  if (revealsDuringRecovery) {
    // Released whatever the outcomes were: a recovery that failed still stops
    // producing reveals, and a binding left suspended would need a reload. One
    // turn after the last task settles, because a reveal's activation event
    // crosses the host boundary and can land just behind the command that
    // caused it. Best-effort by nature — an activation that arrives later still
    // costs one dashboard reveal, never a loop.
    void Promise.allSettled(recoveryTasks).then(() =>
      setTimeout(() => binder.resume(), 0),
    );
  }
}

let gateRunsBinding: GateRunsBinding | undefined;

export async function deactivate(): Promise<void> {
  const cleanupErrors: unknown[] = [];
  // Sync and first: a reload leaves no gate group (arch:GATE-ORPHANS).
  try { gateRunsBinding?.registry.killAll(); } catch (error) { cleanupErrors.push(error); }
  gateRunsBinding = undefined;
  try {
    await cancelAllNpmCommands();
  } catch (error) {
    cleanupErrors.push(error);
  }
  await Promise.allSettled([...pendingApproachInstalls]);
  pendingApproachInstalls.clear();
  await bridges?.detachAll().catch((error: unknown) => cleanupErrors.push(error)); // stop pollers, keep dirs
  bridges = undefined;
  await sshTunnelsBinding?.closeAll().catch((error: unknown) => cleanupErrors.push(error)); // D823: tunnels and -R owner markers; a subscription dispose cannot wait
  sshTunnelsBinding = undefined;
  try {
    await endpoint?.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
  endpoint = undefined;
  try {
    await graphEndpoint?.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
  graphEndpoint = undefined;
  try {
    graphCoordinatorStore?.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
  graphCoordinatorStore = undefined;
  // Live graph node sessions are NOT terminated here: they are detached
  // vscode terminals whose rows stay `running`, and the next activation
  // re-attaches them via the identity registry (the coordinator's job, not
  // a window's teardown).
  graphTransport = undefined;
  try {
    shutdownSessionRecovery?.();
  } catch (error) {
    cleanupErrors.push(error);
  }
  await Promise.allSettled([...pendingSessionRecoveryTasks]);
  try {
    await flushSessionOwnership?.();
  } catch (error) {
    cleanupErrors.push(error);
  }
  pendingSessionRecoveryTasks.clear();
  shutdownSessionRecovery = undefined;
  flushSessionOwnership = undefined;
  try {
    shutdownTicketChanges?.();
  } catch (error) {
    cleanupErrors.push(error);
  }
  shutdownTicketChanges = undefined;
  try {
    store?.close();
  } catch (error) {
    cleanupErrors.push(error);
  }
  store = undefined;
  if (cleanupErrors.length === 1) throw cleanupErrors[0];
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, 'karst: extension deactivation cleanup failed');
  }
}
