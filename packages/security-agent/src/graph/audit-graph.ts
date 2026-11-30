import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { SecurityProjectContext } from "@arkreverse/plugin-sdk";
import type { AnalysisToolPort } from "@arkreverse/plugin-sdk/node";
import {
  buildComponentAttackDossier,
  buildFollowupTaskDossier,
  buildGlobalSecurityIndex,
  type ComponentAttackDossier,
  type GlobalSecurityIndex,
} from "../application/attack-surface.js";
import { consolidateGroupFinding, mergeFindings, pickGroupRepresentative } from "../application/merge-service.js";
import { renderReport, type ReportFinding, type ReportInput } from "../application/report-service.js";
import type { AnalysisFinding, TraceVerdict, VerificationResult } from "../domain/analysis-result.js";
import { createEntryNormalizationPolicy, type NormalizedEntry } from "../domain/entry-normalization.js";
import { sha256Hex } from "../domain/identity.js";
import { runReactLoop } from "../engine/react-loop.js";
import { createAuditToolkit } from "../engine/tools.js";
import type { ModelProfile } from "../models/model-factory.js";
import { ActivityJournal } from "../runtime/agent-activity.js";
import { PhasePause, ProviderConnectionLost } from "../runtime/phase-pause.js";
import { PROMPT_VERSION, promptText, selectPatternCards } from "../runtime/prompts.js";
import type { AuditDatabase, ComponentRow } from "../storage/database.js";
import { SECURITY_AGENT_VERSION } from "../version.js";

export interface ExposedComponentEntry extends NormalizedEntry {
  readonly moduleName: string;
  readonly source: unknown;
}

export interface DynamicVerifierInput {
  readonly runId: string;
  readonly finding: AnalysisFinding;
  readonly staticVerification: VerificationResult;
  readonly signal: AbortSignal;
}

export type DynamicVerifier = (input: DynamicVerifierInput) => Promise<VerificationResult | null>;

export interface AuditGraphDeps {
  readonly database: AuditDatabase;
  readonly port: AnalysisToolPort;
  readonly context: SecurityProjectContext;
  readonly model: BaseChatModel;
  readonly profile: ModelProfile;
  readonly components: readonly ExposedComponentEntry[];
  readonly entryGaps: readonly string[];
  readonly concurrency: number;
  readonly maxTurnsPerComponent: number;
  readonly maxTurnsPerVerifier?: number;
  readonly controller: AbortController;
  readonly assertAttached: () => Promise<void>;
  readonly formatError: (error: unknown) => string;
  readonly dynamicVerify?: DynamicVerifier;
}

const AuditGraphState = Annotation.Root({
  runId: Annotation<string>(),
  componentTaskIds: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  completedTaskIds: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  failedTaskIds: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  candidateFindingIds: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  verifiedFindingIds: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  dynamicVerifiedIds: Annotation<string[]>({ reducer: (_a, b) => b, default: () => [] }),
  paused: Annotation<boolean>({ reducer: (_a, b) => b, default: () => false }),
  cancelled: Annotation<boolean>({ reducer: (_a, b) => b, default: () => false }),
});

export type AuditGraphStateType = typeof AuditGraphState.State;

/**
 * Explicit LangGraph StateGraph orchestrating the outer security audit lifecycle:
 * prepare_dossiers -> audit_components -> merge_findings -> verify_static -> verify_dynamic -> publish_report.
 *
 * Graph state holds ONLY compact IDs and statuses (zero message history or sdk.sqlite).
 */
export function buildAuditWorkflow(deps: AuditGraphDeps) {
  const { database: db, port, context, model, profile, controller } = deps;
  const { signal } = controller;

  const prepareDossiers = async (state: AuditGraphStateType): Promise<Partial<AuditGraphStateType>> => {
    db.updateRunState(state.runId, "preparing");
    const rows = db.listComponents(state.runId);
    const taskIds = rows.map(r => r.taskId);

    const runRow = db.getRun(state.runId);
    let globalIndex = (runRow?.globalIndex as GlobalSecurityIndex | null) ?? null;
    if (!globalIndex) {
      await deps.assertAttached();
      const policy = createEntryNormalizationPolicy({
        id: "global-index-v1",
        version: 1,
        platform: "HarmonyOS Stage",
        apiVersion: "manifest",
        exportedDefault: null,
        permissionsDefault: { value: [], basis: "Global shared-handler index" },
      });
      globalIndex = await buildGlobalSecurityIndex({
        port,
        scope: context,
        snapshotId: context.snapshotId,
        policy,
        signal,
      });
      db.saveGlobalIndex(state.runId, globalIndex);
    }

    const pendingRows = rows.filter(row => row.taskKind === "component_triage" && row.state !== "converged" && row.dossier == null);
    if (pendingRows.length === 0) return { componentTaskIds: taskIds };

    const queue = [...pendingRows];
    const workers = Math.min(4, queue.length);
    await Promise.all(Array.from({ length: workers }, async () => {
      while (queue.length > 0 && !signal.aborted) {
        const row = queue.shift();
        if (!row) break;
        const entry = deps.components.find(c => c.componentId === row.componentId);
        if (!entry) continue;
        await deps.assertAttached();
        const dossier = await buildComponentAttackDossier({
          port,
          scope: context,
          entry,
          sharedAnchors: globalIndex.anchors,
          ...(globalIndex.appPermissions?.length ? { appPermissions: globalIndex.appPermissions } : {}),
          signal,
        });
        db.updateComponent(row.taskId, { dossier });
      }
    }));
    return { componentTaskIds: taskIds, ...(signal.aborted ? { cancelled: true } : {}) };
  };

  const auditComponents = async (state: AuditGraphStateType): Promise<Partial<AuditGraphStateType>> => {
    if (signal.aborted) return { cancelled: true };
    db.updateRunState(state.runId, "analyzing");

    const globalIndex = (db.getRun(state.runId)?.globalIndex as GlobalSecurityIndex | null) ?? undefined;
    const compactGlobalBridges = (globalIndex?.webviewBridges ?? []).map(b => ({
      moduleName: b.moduleName,
      apis: b.apis,
      primaryPath: b.primaryPath,
      siteCount: b.sites.length,
      sampleFunctions: b.sites.slice(0, 4).map(s => ({
        api: s.api,
        functionEntityKey: s.functionEntityKey,
        functionName: s.functionName,
        path: s.path,
      })),
    }));

    const completed = new Set(db.listComponents(state.runId).filter(r => r.state === "converged").map(r => r.taskId));
    const failed: string[] = [];
    const activeTaskIds = new Set<string>();
    let activeSharedHandlers = 0;
    let paused = false;

    const pickNextQueuedTask = (): ComponentRow | null => {
      const queued = db.listComponents(state.runId).filter(r => r.state === "queued" && !activeTaskIds.has(r.taskId));
      if (queued.length === 0) return null;
      // Priority: continuation tasks (chain_correlation / shared_handler) BEFORE ordinary component_triage,
      // and at most 1 shared_handler concurrently so shared contracts converge cleanly.
      const continuation = queued.find(r =>
        r.taskKind === "chain_correlation" || (r.taskKind === "shared_handler" && activeSharedHandlers === 0),
      );
      if (continuation) return continuation;
      const triage = queued.find(r => r.taskKind === "component_triage");
      if (triage) return triage;
      return activeSharedHandlers === 0 ? (queued.find(r => r.taskKind === "shared_handler") ?? null) : null;
    };

    const runOne = async (row: ComponentRow): Promise<void> => {
      const taskId = row.taskId;
      const isFollowup = row.taskKind !== "component_triage";
      const entry = isFollowup ? undefined : deps.components.find(c => c.componentId === row.componentId);
      const followup = row.followupPayload;
      if (!isFollowup && !entry) return;
      if (isFollowup && !followup) return;

      const startedAt = new Date().toISOString();
      const phaseLabel = row.taskKind === "shared_handler" ? "shared-handler"
        : row.taskKind === "chain_correlation" ? "chain-correlation" : "audit";
      db.updateComponent(taskId, {
        state: "analyzing",
        error: null,
        phase: { taskId, componentTaskId: taskId, phase: phaseLabel, startedAt, outcome: "running" },
      });

      const journal = new ActivityJournal({
        database: db,
        runId: state.runId,
        taskId,
        componentTaskId: taskId,
        role: "component",
        phase: "audit",
        formatError: deps.formatError,
      });
      const bannerTitle = row.taskKind === "shared_handler"
        ? `开始审计共享处理器 ${row.name}`
        : row.taskKind === "chain_correlation"
          ? `开始跨组件组合链验证 ${row.name}`
          : `开始审计暴露组件 ${entry!.name}（${entry!.kind}）`;
      journal.taskBanner(bannerTitle, { componentName: row.name, taskKind: row.taskKind });

      // Lazily build focused dossier for dynamically enqueued follow-up tasks
      let taskDossier: unknown = row.dossier;
      if (isFollowup && !taskDossier && followup) {
        await deps.assertAttached();
        taskDossier = await buildFollowupTaskDossier({
          port,
          scope: context,
          targetName: followup.targetName,
          continuationTargets: followup.continuationTargets,
          ...(globalIndex ? { globalIndex } : {}),
          signal,
        });
        db.updateComponent(taskId, { dossier: taskDossier });
      }

      const allowFollowups = row.taskKind === "component_triage"
        || ((row.taskKind === "shared_handler" || row.taskKind === "chain_correlation") && (followup?.depth ?? 1) < 2);

      const priorEvidenceCache = db.listEvidenceCacheForTask(state.runId, taskId).map(ev => ({
        tool: ev.tool,
        args: ev.args,
        evidence: { evidenceId: ev.evidenceId, hash: ev.hash },
        chars: ev.chars,
      }));
      const initialVisitedTargets = row.checkpoint?.visitedTargets ?? [];

      const toolkit = createAuditToolkit({
        role: "component",
        port,
        database: db,
        context,
        runId: state.runId,
        taskId,
        componentName: row.name,
        allowFollowups,
        followupDepth: followup?.depth ?? 0,
        initialVisitedTargets,
        initialEvidenceCache: priorEvidenceCache,
        signal,
        onProgress: progress => db.updateComponent(taskId, { progress }),
      });

      const existingContracts = db.listContracts(state.runId).slice(0, 20).map(c => ({
        contractId: c.contractId,
        functionEntityKey: c.functionEntityKey,
        symbolName: c.symbolName,
        contractKind: c.contractKind,
        trustVerdict: c.trustVerdict,
        taintSummary: c.taintSummary,
        enforcedChecks: c.enforcedChecks,
      }));
      const existingVerdicts = db.listVerdicts(state.runId, taskId).map(v => ({
        verdictId: v.verdictId,
        targetKey: v.targetKey,
        verdict: v.verdict,
        conclusion: v.conclusion,
      }));
      const existingFindings = db.listFindings(state.runId, taskId).map(f => ({
        findingId: f.findingId,
        title: f.finding.title,
        rootCauseLocation: f.finding.rootCauseLocation,
      }));
      const existingFollowups = db.listComponents(state.runId)
        .filter(c => c.parentTaskId === taskId)
        .map(c => ({ targetName: c.name, sharedKey: c.followupKey, state: c.state }));

      const parentRow = row.parentTaskId ? db.getComponent(row.parentTaskId) : undefined;
      const parentEntry = parentRow ? deps.components.find(c => c.componentId === parentRow.componentId) : undefined;
      const targetContext = followup
        ? [followup.targetName, followup.sharedKey, followup.entryReachability, ...followup.candidateSinks].join(" ")
        : undefined;

      const patternCards = selectPatternCards({
        taskKind: row.taskKind,
        ...(entry?.kind ? { entryKind: entry.kind } : parentEntry?.kind ? { entryKind: parentEntry.kind } : {}),
        hasWebViewContext: compactGlobalBridges.length > 0,
        ...(targetContext ? { targetContext } : {}),
      });

      const taskPromptName = row.taskKind === "shared_handler" ? "shared-handler"
        : row.taskKind === "chain_correlation" ? "chain-correlation" : "component";

      const resumeHandoff = row.checkpoint?.handoffSummary ?? db.latestCompactionSummary(state.runId, taskId);
      const hasResumeState = Boolean(row.checkpoint || priorEvidenceCache.length > 0 || resumeHandoff);
      const resumeContext = hasResumeState
        ? {
            resumedAfterInterrupt: true,
            previousTurnsUsed: row.checkpoint?.turnsUsed ?? row.turnsUsed,
            alreadyVisitedCount: toolkit.visitedTargets.size,
            alreadyVisitedSample: [...toolkit.visitedTargets].slice(-40),
            ...(resumeHandoff ? { handoffSummary: resumeHandoff } : {}),
            ...(existingFollowups.length > 0 ? { alreadyProposedFollowups: existingFollowups } : {}),
            note: "Continue from unexplored branches/handlers instead of re-reading already-visited files or repeating completed searches.",
          }
        : undefined;

      const briefPayload = isFollowup
        ? {
            taskKind: row.taskKind,
            targetName: followup!.targetName,
            sharedKey: followup!.sharedKey,
            parentComponent: followup!.parentComponentName,
            entryReachability: followup!.entryReachability,
            continuationTargets: followup!.continuationTargets,
            candidateSinks: followup!.candidateSinks,
            parentEvidence: followup!.evidence,
            ...(globalIndex?.appPermissions?.length ? { appPermissions: globalIndex.appPermissions } : {}),
            ...(taskDossier ? { targetDossier: taskDossier } : {}),
            ...(resumeContext ? { resumeContext } : {}),
            ...(existingContracts.length > 0 ? { reusableContracts: existingContracts } : {}),
            ...(existingVerdicts.length > 0 ? { alreadyRecordedVerdicts: existingVerdicts } : {}),
            ...(existingFindings.length > 0 ? { alreadyRecordedFindings: existingFindings } : {}),
          }
        : {
            component: {
              componentId: entry!.componentId,
              name: entry!.name,
              kind: entry!.kind,
              ...(entry!.extensionType ? { extensionType: entry!.extensionType } : {}),
              moduleName: entry!.moduleName,
              srcEntry: entry!.srcEntry,
              effectiveExposure: entry!.effectiveExposure,
              permissions: entry!.permissions,
              ...(entry!.readPermission ? { readPermission: entry!.readPermission } : {}),
              ...(entry!.writePermission ? { writePermission: entry!.writePermission } : {}),
              attackVectors: entry!.attackVectors,
              skills: entry!.skills,
            },
            ...(taskDossier ? { attackDossier: taskDossier as ComponentAttackDossier } : {}),
            ...(compactGlobalBridges.length > 0 ? { globalSharedHandlers: { webviewBridges: compactGlobalBridges } } : {}),
            ...(resumeContext ? { resumeContext } : {}),
            ...(existingContracts.length > 0 ? { reusableContracts: existingContracts } : {}),
            ...(existingVerdicts.length > 0 ? { alreadyRecordedVerdicts: existingVerdicts } : {}),
            ...(existingFindings.length > 0 ? { alreadyRecordedFindings: existingFindings } : {}),
          };

      const initialPrompt = [
        promptText(taskPromptName),
        "",
        "### Pattern Cards (Follow Match / Focus / Reject Rules Strictly)",
        patternCards,
        "",
        isFollowup ? "### Assigned Follow-Up Task & Evidence" : "### Assigned Component & Pre-fetched Attack Surface",
        JSON.stringify(briefPayload, null, 2),
      ].join("\n");

      try {
        await deps.assertAttached();
        const result = await runReactLoop({
          model,
          tools: toolkit.tools,
          systemPrompt: `${promptText("system")}\n\nAssigned task: ${row.name} (${row.taskKind}).`,
          initialPrompt,
          contextWindow: profile.contextWindow,
          maxTurns: deps.maxTurnsPerComponent,
          initialTurnsUsed: row.checkpoint?.turnsUsed ?? row.turnsUsed,
          database: db,
          runId: state.runId,
          taskId,
          componentTaskId: taskId,
          role: "component",
          phase: "audit",
          signal,
          getDurableFacts: () => ({
            contracts: db.listContracts(state.runId),
            verdicts: db.listVerdicts(state.runId, taskId),
            findings: db.listFindings(state.runId, taskId).map(f => ({
              findingId: f.findingId,
              title: f.finding.title,
              rootCauseLocation: f.finding.rootCauseLocation,
            })),
            visitedTargets: [...toolkit.visitedTargets],
          }),
          getProgressSignature: () => [
            toolkit.visitedTargets.size,
            db.listContracts(state.runId).length,
            db.listVerdicts(state.runId, taskId).length,
            db.listFindings(state.runId, taskId).length,
            toolkit.getFollowupsProposed(),
          ].join(":"),
          isFinished: toolkit.isFinished,
          onTurnComplete: turns => db.updateComponent(taskId, { turnsUsed: turns }),
          onCheckpoint: cp => db.updateComponent(taskId, {
            turnsUsed: cp.turnsUsed,
            checkpoint: {
              turnsUsed: cp.turnsUsed,
              visitedTargets: [...toolkit.visitedTargets].slice(-120),
              handoffSummary: cp.handoffSummary,
              updatedAt: new Date().toISOString(),
            },
          }),
          formatError: deps.formatError,
        });

        await deps.assertAttached();
        const finalComponentState = result.stoppedByStall
          ? "stalled"
          : (result.finishedInWrapUp || (!result.finishedByTool && result.turnsUsed >= deps.maxTurnsPerComponent))
            ? "max-rounds"
            : "converged";
        const synthesizedSummary = toolkit.getFinishSummary()
          ?? (result.finalText.slice(0, 600) || synthesizeFallbackSummary(db, state.runId, taskId, finalComponentState));
        db.updateComponent(taskId, {
          state: finalComponentState,
          turnsUsed: result.turnsUsed,
          summary: synthesizedSummary,
          checkpoint: null,
          phase: { taskId, componentTaskId: taskId, phase: phaseLabel, startedAt, finishedAt: new Date().toISOString(), outcome: "returned" },
        });
        completed.add(taskId);
      } catch (error) {
        if (error instanceof ProviderConnectionLost) {
          paused = true;
          const pauseErr = new PhasePause("provider-connection", { taskId, componentTaskId: taskId, phase: "discover" });
          controller.abort(pauseErr);
          db.updateComponent(taskId, {
            state: "queued",
            phase: { taskId, componentTaskId: taskId, phase: phaseLabel, startedAt, finishedAt: new Date().toISOString(), outcome: "paused" },
          });
          return;
        }
        if (signal.aborted) {
          const isPause = signal.reason instanceof PhasePause;
          db.updateComponent(taskId, {
            state: isPause ? "queued" : "partial",
            phase: { taskId, componentTaskId: taskId, phase: phaseLabel, startedAt, finishedAt: new Date().toISOString(), outcome: isPause ? "paused" : "interrupted" },
          });
          return;
        }
        const message = deps.formatError(error);
        db.updateComponent(taskId, {
          state: "failed",
          error: message,
          phase: { taskId, componentTaskId: taskId, phase: phaseLabel, startedAt, finishedAt: new Date().toISOString(), outcome: "failed" },
        });
        failed.push(taskId);
      }
    };

    // Dynamic orchestrated worker pool: keeps dispatching until queued == 0 && active == 0
    const maxWorkers = Math.max(1, deps.concurrency);
    const inFlight = new Set<Promise<void>>();
    const dispatchAvailable = (): void => {
      while (!signal.aborted && inFlight.size < maxWorkers) {
        const next = pickNextQueuedTask();
        if (!next) break;
        activeTaskIds.add(next.taskId);
        if (next.taskKind === "shared_handler") activeSharedHandlers += 1;
        const promise = runOne(next).finally(() => {
          activeTaskIds.delete(next.taskId);
          if (next.taskKind === "shared_handler") activeSharedHandlers = Math.max(0, activeSharedHandlers - 1);
          inFlight.delete(promise);
        });
        inFlight.add(promise);
      }
    };

    dispatchAvailable();
    while (inFlight.size > 0) {
      await Promise.race(inFlight);
      if (!signal.aborted) dispatchAvailable();
    }

    return {
      componentTaskIds: db.listComponents(state.runId).map(r => r.taskId),
      completedTaskIds: [...completed],
      failedTaskIds: failed,
      paused: paused || signal.reason instanceof PhasePause,
      cancelled: signal.aborted && !(signal.reason instanceof PhasePause),
    };
  };

  const mergeStep = async (state: AuditGraphStateType): Promise<Partial<AuditGraphStateType>> => {
    db.updateRunState(state.runId, "correlating");
    const findings = db.listFindings(state.runId);
    const merged = mergeFindings(findings.map(f => f.finding));
    // Verify one consolidated representative per unique root-cause group instead of every duplicate.
    const candidateIds = merged.groups.map(group => {
      const members = findings.filter(item => group.findingIds.includes(item.findingId));
      return pickGroupRepresentative(members).findingId;
    });
    return { candidateFindingIds: candidateIds };
  };

  const verifyStatic = async (state: AuditGraphStateType): Promise<Partial<AuditGraphStateType>> => {
    if (signal.aborted) return { cancelled: true };
    db.updateRunState(state.runId, "verifying");
    const storedFindings = db.listFindings(state.runId);
    const groups = mergeFindings(storedFindings.map(f => f.finding)).groups;
    const verifiedIds: string[] = [];

    for (const group of groups) {
      if (signal.aborted) return { verifiedFindingIds: verifiedIds, cancelled: !(signal.reason instanceof PhasePause), paused: signal.reason instanceof PhasePause };
      const members = storedFindings.filter(item => group.findingIds.includes(item.findingId));
      const consolidated = consolidateGroupFinding(group, members);
      const item = consolidated.representative;

      // If any member in this root-cause group is already verified, reuse the strongest verdict across siblings.
      const existingVerification = item.verification;
      if (existingVerification) {
        for (const member of members) {
          if (!member.verification) db.setFindingVerification(member.findingId, existingVerification);
          verifiedIds.push(member.findingId);
        }
        continue;
      }

      await deps.assertAttached();
      const verifyTaskId = `${state.runId}:verify:${sha256Hex(group.groupId).slice(0, 16)}`;
      const journal = new ActivityJournal({
        database: db,
        runId: state.runId,
        taskId: verifyTaskId,
        componentTaskId: item.taskId,
        role: "verifier",
        phase: "verify",
        formatError: deps.formatError,
      });
      const dupNote = members.length > 1 ? `（已合并 ${members.length} 条同根因上报）` : "";
      journal.taskBanner(`独立复核候选漏洞：${item.finding.title}${dupNote}`, { findingId: item.findingId, groupId: group.groupId });

      const persistGroupVerification = (verdict: Parameters<typeof db.setFindingVerification>[1]) => {
        for (const member of members) db.setFindingVerification(member.findingId, verdict);
      };

      const toolkit = createAuditToolkit({
        role: "verifier",
        port,
        database: db,
        context,
        runId: state.runId,
        taskId: verifyTaskId,
        signal,
        onVerificationRecorded: persistGroupVerification,
      });

      const taskIds = new Set(members.map(m => m.taskId));
      const relatedTraces = [...taskIds]
        .flatMap(tid => db.listTracesForTask(state.runId, tid))
        .filter(t => group.traceIds.includes(t.traceId));

      const initialPrompt = [
        promptText("verifier"),
        "",
        "### Candidate Finding to Independently Verify",
        JSON.stringify({ finding: consolidated.finding, mergedFromFindingIds: group.findingIds, traces: relatedTraces }, null, 2),
      ].join("\n");

      try {
        await runReactLoop({
          model,
          tools: toolkit.tools,
          systemPrompt: `${promptText("system")}\n\nYou are an independent security verifier. Re-read original evidence before issuing a verdict.`,
          initialPrompt,
          contextWindow: profile.contextWindow,
          maxTurns: deps.maxTurnsPerVerifier ?? 12,
          database: db,
          runId: state.runId,
          taskId: verifyTaskId,
          componentTaskId: item.taskId,
          role: "verifier",
          phase: "verify",
          signal,
          getDurableFacts: () => ({
            contracts: db.listContracts(state.runId),
            verdicts: [],
            findings: [{ findingId: item.findingId, title: item.finding.title, rootCauseLocation: item.finding.rootCauseLocation }],
            visitedTargets: [...toolkit.visitedTargets],
          }),
          isFinished: toolkit.isFinished,
          formatError: deps.formatError,
        });

        if (!toolkit.getVerificationResult()) {
          persistGroupVerification({
            status: "needs-evidence",
            reason: "Verifier finished without calling security_record_verification.",
            evidence: [],
            verifiedAt: new Date().toISOString(),
            stage: "static",
          });
        }
        for (const member of members) verifiedIds.push(member.findingId);
      } catch (error) {
        if (error instanceof ProviderConnectionLost) {
          controller.abort(new PhasePause("provider-connection", { taskId: verifyTaskId, componentTaskId: item.taskId, phase: "verify" }));
          return { verifiedFindingIds: verifiedIds, paused: true };
        }
        if (signal.aborted) {
          return { verifiedFindingIds: verifiedIds, paused: signal.reason instanceof PhasePause, cancelled: !(signal.reason instanceof PhasePause) };
        }
        persistGroupVerification({
          status: "needs-evidence",
          reason: `Verification failed: ${deps.formatError(error)}`,
          evidence: [],
          verifiedAt: new Date().toISOString(),
          stage: "static",
        });
        for (const member of members) verifiedIds.push(member.findingId);
      }
    }

    return { verifiedFindingIds: verifiedIds };
  };

  /**
   * Pluggable dynamic verification stage.
   * Currently a clean pass-through when `deps.dynamicVerify` is not configured;
   * future HarmonyOS emulator/hdc/runtime PoC verifiers plug directly in here.
   */
  const verifyDynamic = async (state: AuditGraphStateType): Promise<Partial<AuditGraphStateType>> => {
    if (!deps.dynamicVerify || signal.aborted) return { dynamicVerifiedIds: [] };
    const confirmed: string[] = [];
    for (const item of db.listFindings(state.runId)) {
      if (signal.aborted) break;
      if (item.verification?.status !== "supported-static") continue;
      const dynamicResult = await deps.dynamicVerify({
        runId: state.runId,
        finding: item.finding,
        staticVerification: item.verification,
        signal,
      });
      if (dynamicResult) {
        db.setFindingVerification(item.findingId, dynamicResult);
        confirmed.push(item.findingId);
      }
    }
    return { dynamicVerifiedIds: confirmed };
  };

  const publishReport = async (state: AuditGraphStateType): Promise<Partial<AuditGraphStateType>> => {
    db.updateRunState(state.runId, "reporting");
    const components = db.listComponents(state.runId);
    const hasFailed = components.some(c => c.state === "failed" || c.state === "partial");
    const finalState = state.paused ? "paused"
      : state.cancelled ? "cancelled"
        : hasFailed ? "partial" : "completed";
    const runError = state.paused && signal.reason instanceof Error
      ? deps.formatError(signal.reason)
      : state.cancelled && signal.reason instanceof Error
        ? deps.formatError(signal.reason)
        : hasFailed ? "部分组件未完成分析，请查看各组件的具体错误；当前结果不能作为未发现漏洞的结论。" : null;

    const reportInput = buildReportInput(db, state.runId, finalState, runError, deps.entryGaps, profile);
    const rendered = renderReport(reportInput);
    db.saveReport(state.runId, { markdown: rendered.markdown, json: rendered.json });
    db.updateRunState(state.runId, finalState, runError);
    return {};
  };

  const graph = new StateGraph(AuditGraphState)
    .addNode("prepare_dossiers", prepareDossiers)
    .addNode("audit_components", auditComponents)
    .addNode("merge_findings", mergeStep)
    .addNode("verify_static", verifyStatic)
    .addNode("verify_dynamic", verifyDynamic)
    .addNode("publish_report", publishReport)
    .addEdge(START, "prepare_dossiers")
    .addEdge("prepare_dossiers", "audit_components")
    .addConditionalEdges("audit_components", state => (state.paused || state.cancelled) ? "publish_report" : "merge_findings", {
      publish_report: "publish_report",
      merge_findings: "merge_findings",
    })
    .addConditionalEdges("merge_findings", state => state.candidateFindingIds.length > 0 ? "verify_static" : "publish_report", {
      verify_static: "verify_static",
      publish_report: "publish_report",
    })
    .addConditionalEdges("verify_static", state => (state.paused || state.cancelled) ? "publish_report" : "verify_dynamic", {
      verify_dynamic: "verify_dynamic",
      publish_report: "publish_report",
    })
    .addEdge("verify_dynamic", "publish_report")
    .addEdge("publish_report", END);

  return graph.compile();
}

export function buildReportInput(
  db: AuditDatabase,
  runId: string,
  runState: string,
  runError: string | null,
  entryGaps: readonly string[],
  profile: ModelProfile,
): ReportInput {
  const run = db.getRun(runId)!;
  const components = db.listComponents(runId);
  const storedFindings = db.listFindings(runId);
  const rawFindings = storedFindings.map(f => f.finding);
  const groups = mergeFindings(rawFindings);
  const representativeTraceIds = new Set<string>();
  const suppressedFindingTraceIds = new Set<string>();
  const consolidatedGroups = groups.groups.map(group => {
    const members = storedFindings.filter(item => group.findingIds.includes(item.findingId));
    const consolidated = consolidateGroupFinding(group, members);
    const repTraceId = `trace:${consolidated.representative.findingId}`;
    representativeTraceIds.add(repTraceId);
    for (const member of members) {
      if (member.findingId !== consolidated.representative.findingId) {
        suppressedFindingTraceIds.add(`trace:${member.findingId}`);
      }
    }
    return { group, consolidated };
  });

  const merged: ReportFinding[] = consolidatedGroups.map(({ group, consolidated }) => ({
    ...consolidated.finding,
    findingId: group.groupId,
    status: consolidated.status,
    traceIds: group.traceIds,
    preconditions: group.preconditions,
    counterEvidence: consolidated.counterEvidence,
  }));

  const verdicts = db.listVerdicts(runId);
  const traceVerdicts: Record<TraceVerdict, number> = {
    exploitable: 0,
    guarded: 0,
    "expected-behavior": 0,
    "external-gap": 0,
  };
  for (const v of verdicts) {
    traceVerdicts[v.verdict] += 1;
  }

  const componentByTaskId = new Map(components.map(c => [c.taskId, c] as const));
  const findingByTraceId = new Map<string, (typeof storedFindings)[number]["finding"]>(
    storedFindings.map(item => [`trace:${item.findingId}`, item.finding] as const),
  );
  const tasksWithExplicitExploitable = new Set(
    verdicts
      .filter(v => v.verdict === "exploitable" && !v.verdictId.startsWith("trace:finding:"))
      .map(v => v.taskId),
  );
  const seenPathRows = new Set<string>();
  const analyzedPaths: { component: string; path: string; verdict: string; conclusion: string }[] = [];
  const tasksWithPaths = new Set<string>();
  for (const v of verdicts) {
    if (suppressedFindingTraceIds.has(v.verdictId)) continue;
    // Avoid listing both an explicit exploitable verdict and the auto-generated trace:finding:* row for the same task.
    if (v.verdictId.startsWith("trace:finding:") && tasksWithExplicitExploitable.has(v.taskId)) {
      tasksWithPaths.add(v.taskId);
      continue;
    }
    const componentName = componentByTaskId.get(v.taskId)?.name ?? v.taskId;
    const matchedFinding = findingByTraceId.get(v.verdictId);
    const displayPath = matchedFinding ? matchedFinding.sinkOperation || matchedFinding.rootCauseLocation : v.targetKey;
    const dedupKey = `${componentName.toLowerCase()}|${displayPath.trim().toLowerCase()}|${v.verdict}`;
    if (seenPathRows.has(dedupKey)) continue;
    seenPathRows.add(dedupKey);
    tasksWithPaths.add(v.taskId);
    analyzedPaths.push({
      component: componentName,
      path: displayPath,
      verdict: v.verdict,
      conclusion: matchedFinding ? matchedFinding.title : v.conclusion,
    });
  }
  for (const comp of components) {
    if (tasksWithPaths.has(comp.taskId)) continue;
    const summaryText = comp.summary?.trim() || "";
    const looksInconclusive = /inconclusive|external-gap|超时|未能静态证实|未闭环/i.test(summaryText);
    analyzedPaths.push({
      component: comp.name,
      path: comp.followupPayload?.continuationTargets.map(t => t.symbol).join(", ") || "组件入口排查",
      verdict: comp.state !== "converged" ? comp.state : looksInconclusive ? "external-gap" : "expected-behavior",
      conclusion: summaryText || comp.error?.trim() || "已完成静态路径排查，未发现新增可利用路径",
    });
  }

  const evidenceRows = db.listEvidenceSummary(runId);
  const gaps = new Set<string>(entryGaps);
  if (runError) gaps.add(runError);
  for (const row of evidenceRows) {
    const cov = (row.coverage && typeof row.coverage === "object" ? row.coverage : {}) as Record<string, unknown>;
    if (Array.isArray(cov.gaps)) for (const gap of cov.gaps) gaps.add(String(gap));
    if (cov.truncated === true) gaps.add(`${row.tool}:truncated`);
  }

  const risks = consolidatedGroups.flatMap(({ group, consolidated }) => (consolidated.finding.steps ?? []).slice(0, 1).map(step => ({
    riskId: `risk:${group.groupId}`,
    operationKind: consolidated.finding.sinkOperation ?? "other",
    dataRole: "write",
    artifactId: step.artifactId,
    functionEntityKey: step.functionEntityKey,
    pc: step.pc ?? 0,
    status: consolidated.status,
    componentIds: consolidated.taskIds.map(tid => componentByTaskId.get(tid)?.name ?? tid),
  })));

  const searchedFunctions = new Set(
    evidenceRows
      .map(r => (r.args && typeof r.args === "object" ? (r.args as Record<string, unknown>).functionEntityKey : undefined))
      .filter((v): v is string => typeof v === "string" && v.length > 0),
  ).size;

  return {
    runId,
    projectId: run.projectId,
    snapshotId: run.snapshotId,
    runConfigHash: String(run.metadata.configHash ?? ""),
    stopReason: runState === "cancelled" ? "cancelled"
      : (runState === "partial" || runState === "paused") ? "partial"
        : components.every(c => c.state === "converged") ? "converged"
          : components.some(c => c.state === "max-rounds") ? "max-rounds" : "partial",
    toolVersion: SECURITY_AGENT_VERSION,
    modelVersion: `${profile.providerId ?? profile.provider}:${profile.modelId}@${profile.revision}`,
    ruleVersion: PROMPT_VERSION,
    components: components.map(c => ({
      taskId: c.taskId,
      componentId: c.name,
      state: c.state,
      roundsCompleted: c.turnsUsed,
      emptyStreak: c.state === "converged" ? 1 : 0,
      perRoundNew: [db.listFindings(runId, c.taskId).length],
      stopReason: c.state,
      coverageGaps: c.error ? [c.error] : [],
      summary: c.summary,
    })),
    risks,
    findings: merged,
    traceVerdicts,
    contractCount: db.listContracts(runId).length,
    contractSummaries: db.listContracts(runId).map(c => ({
      symbolName: c.symbolName,
      contractKind: c.contractKind,
      trustVerdict: c.trustVerdict,
      taintSummary: c.taintSummary,
    })),
    verdictSummaries: verdicts
      .filter(v => !suppressedFindingTraceIds.has(v.verdictId))
      .map(v => ({
        component: componentByTaskId.get(v.taskId)?.name ?? v.taskId,
        targetKey: v.targetKey,
        verdict: v.verdict,
        conclusion: v.conclusion,
      })),
    analyzedPaths,
    usage: db.usageForRun(runId),
    coverage: {
      searchedFunctions,
      totalFunctions: null,
      truncated: gaps.size > 0 || components.some(c => c.state !== "converged"),
      gaps: [...gaps],
    },
  };
}

function synthesizeFallbackSummary(
  db: AuditDatabase,
  runId: string,
  taskId: string,
  state: "converged" | "stalled" | "max-rounds",
): string | null {
  const verdicts = db.listVerdicts(runId, taskId);
  const findings = db.listFindings(runId, taskId);
  const contracts = db.listContracts(runId).filter(c => c.createdByTaskId === taskId);
  if (verdicts.length === 0 && findings.length === 0 && contracts.length === 0) return null;
  const parts: string[] = [];
  if (state === "max-rounds") parts.push("已达轮次上限，基于已持久化证据自动汇总：");
  else if (state === "stalled") parts.push("连续无新增证据后自动汇总：");
  if (findings.length > 0) parts.push(`已记录 ${findings.length} 条候选漏洞（${findings.map(f => f.finding.title).slice(0, 3).join("；")}）`);
  if (verdicts.length > 0) parts.push(`已收敛 ${verdicts.length} 条路径结论（${verdicts.map(v => `${v.targetKey}:${v.verdict}`).slice(0, 4).join("、")}）`);
  if (contracts.length > 0) parts.push(`沉淀 ${contracts.length} 条可复用契约`);
  return parts.join("；").slice(0, 600);
}
