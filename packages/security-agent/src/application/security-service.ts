import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { HumanMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { PluginError, type SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { createEntryNormalizationPolicy, normalizeComponentEntry } from "../domain/entry-normalization.js";
import { digest, digestOf, sha256Hex } from "../domain/identity.js";
import { buildAuditWorkflow, buildReportInput, type DynamicVerifier, type ExposedComponentEntry } from "../graph/audit-graph.js";
import { createChatModel, parseModelProfile, type ModelProfile } from "../models/model-factory.js";
import { PhasePause } from "../runtime/phase-pause.js";
import { PROMPT_VERSION } from "../runtime/prompts.js";
import { modelRequestMetrics } from "../runtime/request-metrics.js";
import { AuditDatabase } from "../storage/database.js";
import { HostGatewayPort, type HostToolCaller } from "../tools/host-gateway-port.js";
import { consolidateGroupFinding, mergeFindings } from "./merge-service.js";
import { renderReport } from "./report-service.js";

export type ExposedComponent = ExposedComponentEntry;

interface EntryList {
  readonly components: ExposedComponent[];
  readonly scopeComplete: boolean;
  readonly gaps: string[];
}

interface RunMetadata {
  readonly runId: string;
  readonly snapshotId: string;
  readonly profile: ModelProfile;
  readonly promptVersion: string;
  readonly components: ExposedComponent[];
  readonly entryGaps: string[];
  readonly maxTurns: number;
  readonly concurrency: number;
  readonly createdAt: string;
  readonly configHash: string;
}

interface ActiveRun {
  readonly context: SecurityProjectContext;
  readonly controller: AbortController;
  done: Promise<void>;
}

const DEFAULT_SAFETY_MAX_TURNS = 80;

export class SecurityAnalysisService {
  readonly #databases = new Map<string, Promise<AuditDatabase>>();
  readonly #active = new Map<string, ActiveRun>();
  readonly #secrets = new Set<string>();
  readonly #port: HostGatewayPort;

  constructor(readonly options: {
    readonly storageRoot: string;
    readonly host: HostToolCaller;
    readonly modelFactory?: typeof createChatModel;
    readonly dynamicVerify?: DynamicVerifier;
  }) {
    this.#port = new HostGatewayPort(options.host, {
      capabilities: ["project.read", "source.generate"],
      timeoutMs: 120_000,
    });
  }

  async request(method: string, input: Record<string, unknown>, context?: SecurityProjectContext): Promise<unknown> {
    if (method === "models.test") {
      try { return await this.testModel(parseModelProfile(input.profile)); }
      catch (error) { throw new PluginError("PROVIDER_AUTH", this.#error(error), { retryable: false }); }
    }
    if (method === "runs.detach") {
      for (const active of this.#active.values()) {
        if (!context || active.context.attachmentEpoch === context.attachmentEpoch) active.controller.abort();
      }
      return { cancelling: true };
    }
    if (!context) throw new PluginError("PROJECT_DETACHED", "请先打开并完成 HAP 导入与字节码分析");
    if (method === "entries.list") return this.entries(context);

    const db = await this.#database(context);
    if (method === "runs.checkpoints") {
      return { state: "idle" };
    }
    if (method === "runs.list") {
      return {
        runs: db.listRuns().map(run => {
          const meta = run.metadata as unknown as RunMetadata;
          return {
            runId: run.runId,
            projectId: run.projectId,
            snapshotId: run.snapshotId,
            state: this.#displayState(run.runId, run.state),
            createdAt: run.createdAt,
            model: meta.profile?.modelId ?? null,
            error: run.error,
            deletionPending: false,
            canResume: run.snapshotId === context.snapshotId
              && meta.promptVersion === PROMPT_VERSION
              && !this.#active.has(run.runId)
              && run.state !== "completed",
          };
        }),
      };
    }
    if (method === "runs.start") {
      const profile = parseModelProfile(input.profile);
      const listing = await this.entries(context);
      const selected = Array.isArray(input.componentIds) ? new Set(input.componentIds) : new Set<string>();
      const components = listing.components.filter(component => selected.has(component.componentId));
      if (!components.length || components.length !== selected.size || components.length > 64) {
        throw new PluginError("INVALID_ARGUMENT", "请选择 1–64 个当前应用暴露或待确认的组件");
      }
      if ([...this.#active.values()].some(active => active.context.projectHandle === context.projectHandle)) {
        throw new PluginError("PROJECT_BUSY", "当前项目已有安全分析正在运行");
      }
      const rawLimit = input.maxTurns ?? input.maxRounds ?? DEFAULT_SAFETY_MAX_TURNS;
      const maxTurns = integer(rawLimit, 1, 200, "安全步数上限");
      const concurrency = Math.min(integer(input.concurrency ?? 2, 1, 8, "组件并行数"), profile.limits.concurrency);
      const runId = randomUUID();
      const configHash = digestOf({ profile, maxTurns, concurrency, promptVersion: PROMPT_VERSION });
      const metadata: RunMetadata = {
        runId,
        snapshotId: context.snapshotId,
        profile,
        components,
        entryGaps: listing.gaps,
        promptVersion: PROMPT_VERSION,
        maxTurns,
        concurrency,
        configHash,
        createdAt: new Date().toISOString(),
      };
      db.createRun({
        runId,
        projectId: context.projectHandle,
        snapshotId: context.snapshotId,
        metadata: metadata as unknown as Record<string, unknown>,
        components: components.map((entry, index) => ({
          taskId: `${runId}:${index}`,
          componentId: entry.componentId,
          name: entry.name,
        })),
      });
      this.#launch(context, db, metadata);
      return { runId };
    }

    const runId = typeof input.runId === "string" ? input.runId : "";
    if (method === "runs.delete") {
      if (!runId) throw new PluginError("INVALID_ARGUMENT", "请选择要删除的分析记录");
      const active = this.#active.get(runId);
      active?.controller.abort();
      if (active) await active.done;
      return { runId, deleted: db.deleteRun(runId) };
    }

    const run = db.getRun(runId);
    if (!run) throw new PluginError("INVALID_ARGUMENT", "分析记录不存在于当前项目");
    const metadata = run.metadata as unknown as RunMetadata;

    if (method === "runs.metrics") {
      return {
        requests: modelRequestMetrics(db.modelRequestMeasurements(runId)),
        compactions: db.compactionCount(runId),
      };
    }
    if (method === "runs.activity") {
      const page = db.activityPage(
        runId,
        integer(input.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "对话游标"),
        integer(input.limit ?? 200, 1, 200, "对话页大小"),
      );
      return { ...page, state: this.#displayState(runId, run.state) };
    }
    if (method === "runs.cancel") {
      const active = this.#active.get(runId);
      active?.controller.abort();
      if (active) await active.done;
      return { cancelled: true };
    }
    if (method === "runs.resume") {
      if (metadata.promptVersion !== PROMPT_VERSION) {
        throw new PluginError("REVISION_CONFLICT", "分析规则版本已更新，请新建分析；旧报告仍可查看");
      }
      if (run.snapshotId !== context.snapshotId) {
        throw new PluginError("SNAPSHOT_CHANGED", "项目快照已变化，请新建分析，原报告仍可查看");
      }
      if (this.#active.has(runId)) throw new PluginError("PROJECT_BUSY", "任务仍在运行或停止中");
      if ([...this.#active.values()].some(active => active.context.projectHandle === context.projectHandle)) {
        throw new PluginError("PROJECT_BUSY", "请先停止当前项目的其他分析");
      }
      if (run.state === "completed") throw new PluginError("INVALID_ARGUMENT", "任务已经完成，请新建分析以更换参数");
      for (const comp of db.listComponents(runId)) {
        if (comp.state !== "converged") {
          db.updateComponent(comp.taskId, { state: "queued", error: null });
        }
      }
      this.#launch(context, db, metadata);
      return { runId };
    }
    if (method === "runs.get") {
      return this.#getRunDetail(db, context, runId, run.state, metadata, run.error, run.report !== null);
    }
    if (method === "runs.context") {
      return this.#inspectContext(db, runId, input);
    }
    if (method === "runs.evidence") {
      const record = db.getEvidence(runId, String(input.evidenceId));
      if (!record) throw new PluginError("INVALID_ARGUMENT", "证据不存在");
      const offset = integer(input.offset ?? 0, 0, 100_000_000, "证据偏移");
      return {
        ...record,
        content: record.content.slice(offset, offset + 48_000),
        total: record.content.length,
        nextOffset: offset + 48_000 < record.content.length ? offset + 48_000 : null,
      };
    }
    if (method === "runs.report") {
      if (!run.report) throw new PluginError("NOT_READY", "报告尚未生成，等待任务结束后重试");
      const rendered = renderReport(buildReportInput(db, runId, run.state, run.error, metadata.entryGaps ?? [], metadata.profile));
      return {
        format: input.format === "json" ? "json" : "markdown",
        content: input.format === "json" ? rendered.json : rendered.markdown,
      };
    }
    throw new PluginError("INVALID_ARGUMENT", `Unknown security method ${method}`);
  }

  async testModel(profile: ModelProfile): Promise<unknown> {
    const start = Date.now();
    const model = await this.#model(profile);
    const probe = tool(async () => "ok", {
      name: "connection_probe",
      description: "Confirm the model tool-calling connection.",
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false },
    });
    if (!model.bindTools) throw new PluginError("CAPABILITY_DENIED", "该模型适配器不支持工具调用");
    const response = await model.bindTools([probe]).invoke(
      [new HumanMessage("Call connection_probe with ok=true. Do not reply with prose.")],
      { signal: AbortSignal.timeout(Math.min(profile.timeoutMs ?? 60_000, 60_000)) },
    );
    const calls = (response as { tool_calls?: { name: string }[] }).tool_calls;
    if (!calls?.some(call => call.name === "connection_probe")) {
      throw new PluginError("CAPABILITY_DENIED", "模型接口可响应，但未返回工具调用。请检查 Model ID 和工具调用支持");
    }
    return {
      ok: true,
      latencyMs: Date.now() - start,
      providerId: profile.providerId ?? profile.id,
      modelId: profile.modelId,
      toolCalling: true,
    };
  }

  async entries(context: SecurityProjectContext): Promise<EntryList> {
    const result = await this.#port.invoke("arkreverse_get_app_info", {}, {
      ...context,
      requestId: randomUUID(),
      signal: AbortSignal.timeout(120_000),
    });
    const data = object(result.data);
    const modules = Array.isArray(data.modules) ? data.modules : [];
    const gaps = [...result.coverage.gaps];
    const policy = createEntryNormalizationPolicy({
      id: "app-info-evidence-v1",
      version: 1,
      platform: "HarmonyOS Stage",
      apiVersion: "manifest",
      exportedDefault: null,
      permissionsDefault: { value: [], basis: "No component permissions declared in manifest; runtime checks remain to be analyzed" },
    });
    const components: ExposedComponent[] = [];
    for (const moduleValue of modules) {
      const mod = object(moduleValue);
      for (const item of Array.isArray(mod.components) ? mod.components : []) {
        const component = object(item);
        const evidence = object(component.evidence);
        const raw = evidence.value;
        const pointer = String(evidence.jsonPointer ?? "");
        const rawRecord = object(raw);
        const isExtension = pointer.includes("extensionAbilities");
        const rawExtensionType = typeof rawRecord.type === "string" && rawRecord.type.trim() !== ""
          ? rawRecord.type.trim()
          : typeof component.type === "string" && component.type.trim() !== ""
            ? component.type.trim()
            : undefined;
        const normalized = normalizeComponentEntry({
          snapshotId: context.snapshotId,
          kind: isExtension ? "extension" : "ability",
          ...(isExtension && rawExtensionType ? { extensionType: rawExtensionType } : {}),
          raw,
          source: "parsed",
          jsonPointer: pointer,
          contentDigest: digestOf({ fileId: evidence.fileId ?? "", value: raw ?? null }),
          scopeComplete: data.scopeComplete === true,
          policy,
        });
        if (normalized.entry && normalized.entry.effectiveExposure !== "internal") {
          components.push({
            ...normalized.entry,
            moduleName: String(mod.name ?? "unknown"),
            source: component.source ?? null,
          });
        }
        if (!normalized.entry) gaps.push(...normalized.gaps);
      }
    }
    if (data.scopeComplete !== true) gaps.push("entry-enumeration-incomplete");
    return {
      components,
      scopeComplete: data.scopeComplete === true && result.coverage.complete,
      gaps: [...new Set(gaps)],
    };
  }

  async close(): Promise<void> {
    for (const active of this.#active.values()) active.controller.abort();
    await Promise.allSettled([...this.#active.values()].map(active => active.done));
    for (const dbPromise of this.#databases.values()) (await dbPromise).close();
    this.#databases.clear();
  }

  async #database(context: SecurityProjectContext): Promise<AuditDatabase> {
    let open = this.#databases.get(context.projectHandle);
    if (!open) {
      open = (async () => {
        const root = join(this.options.storageRoot, "projects", sha256Hex(context.projectHandle));
        await mkdir(root, { recursive: true, mode: 0o700 });
        return AuditDatabase.open(join(root, "security-agent.sqlite"));
      })();
      this.#databases.set(context.projectHandle, open);
    }
    return open;
  }

  #displayState(runId: string, state: string): string {
    if (this.#active.has(runId) && ["completed", "paused", "partial", "cancelled"].includes(state)) return "reporting";
    if (!this.#active.has(runId) && ["preparing", "analyzing", "correlating", "verifying", "reporting"].includes(state)) return "interrupted";
    return state;
  }

  async #model(profile: ModelProfile) {
    return (this.options.modelFactory ?? createChatModel)(profile, {
      resolve: async credentialRef => {
        const value = await this.options.host.requestHost("secrets.resolve", { credentialRef }, { attachmentEpoch: "settings" });
        if (typeof value === "string" && value) this.#secrets.add(value);
        return typeof value === "string" ? value : null;
      },
    });
  }

  #launch(context: SecurityProjectContext, db: AuditDatabase, metadata: RunMetadata): void {
    const controller = new AbortController();
    const active: ActiveRun = { context, controller, done: Promise.resolve() };
    this.#active.set(metadata.runId, active);
    db.updateRunState(metadata.runId, "preparing", null);
    active.done = Promise.resolve()
      .then(() => this.#execute(context, db, metadata, controller))
      .catch(error => {
        const reason = controller.signal.reason;
        const isPause = reason instanceof PhasePause;
        const isCancel = controller.signal.aborted && !isPause && !(reason instanceof PluginError);
        const state = isPause ? "paused" : isCancel ? "cancelled" : "partial";
        const message = this.#error(isPause ? reason : reason instanceof Error ? reason : error);
        const report = renderReport(buildReportInput(db, metadata.runId, state, message, metadata.entryGaps, metadata.profile));
        db.saveReport(metadata.runId, { markdown: report.markdown, json: report.json });
        db.updateRunState(metadata.runId, state, isCancel ? null : message);
      })
      .finally(() => {
        this.#active.delete(metadata.runId);
      });
  }

  async #execute(context: SecurityProjectContext, db: AuditDatabase, metadata: RunMetadata, controller: AbortController): Promise<void> {
    const model = await this.#model(metadata.profile);
    const workflow = buildAuditWorkflow({
      database: db,
      port: this.#port,
      context,
      model,
      profile: metadata.profile,
      components: metadata.components,
      entryGaps: metadata.entryGaps,
      concurrency: metadata.concurrency,
      maxTurnsPerComponent: metadata.maxTurns,
      controller,
      assertAttached: () => this.#assertAttached(context, metadata.runId, controller.signal),
      formatError: error => this.#error(error),
      ...(this.options.dynamicVerify ? { dynamicVerify: this.options.dynamicVerify } : {}),
    });
    await workflow.invoke({ runId: metadata.runId });
  }

  async #assertAttached(context: SecurityProjectContext, runId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    try {
      const current = object(await this.options.host.requestHost("project.check", context, {
        attachmentEpoch: context.attachmentEpoch,
        signal,
        timeoutMs: 60_000,
      }));
      if (current.attachmentEpoch !== context.attachmentEpoch || current.snapshotId !== context.snapshotId) {
        throw new PluginError("SNAPSHOT_CHANGED", "项目快照已变化，请新建安全分析");
      }
    } catch (error) {
      this.#active.get(runId)?.controller.abort(this.#safeError(error));
      throw error;
    }
  }

  #getRunDetail(
    db: AuditDatabase,
    context: SecurityProjectContext,
    runId: string,
    rawState: string,
    metadata: RunMetadata,
    runError: string | null,
    reportReady: boolean,
  ) {
    const components = db.listComponents(runId);
    const storedFindings = db.listFindings(runId);
    const groups = mergeFindings(storedFindings.map(f => f.finding)).groups;
    const consolidatedGroups = groups.map(group => {
      const members = storedFindings.filter(item => group.findingIds.includes(item.findingId));
      return { group, ...consolidateGroupFinding(group, members) };
    });
    const verification = consolidatedGroups
      .filter(entry => entry.status !== "candidate")
      .map(entry => ({
        ...entry.finding,
        findingId: entry.group.groupId,
        status: entry.status,
        counterEvidence: entry.counterEvidence,
      }));
    const risks = consolidatedGroups.flatMap(entry => (entry.finding.steps ?? []).slice(0, 1).map(step => ({
      riskId: `risk:${entry.group.groupId}`,
      operationKind: entry.finding.sinkOperation ?? "other",
      dataRole: "write",
      artifactId: step.artifactId,
      functionEntityKey: step.functionEntityKey,
      displayName: step.functionEntityKey,
      logicalPath: "",
      pc: step.pc ?? 0,
      taskIds: entry.taskIds,
    })));
    return {
      runId,
      projectId: context.projectHandle,
      snapshotId: metadata.snapshotId,
      state: this.#displayState(runId, rawState),
      createdAt: metadata.createdAt,
      metadata,
      deletionPending: false,
      canResume: metadata.snapshotId === context.snapshotId
        && metadata.promptVersion === PROMPT_VERSION
        && !this.#active.has(runId)
        && rawState !== "completed",
      resumeBlockedReason: metadata.promptVersion !== PROMPT_VERSION ? "分析规则已更新，请新建分析；旧报告仍可查看。"
        : metadata.snapshotId !== context.snapshotId ? "项目快照已变化，请新建分析。" : null,
      components: components.map(comp => {
        const latestReq = db.latestRequestForTask(runId, comp.taskId, false);
        const latestComplete = db.latestRequestForTask(runId, comp.taskId, true);
        const latestCompact = db.latestCompaction(runId, comp.taskId);
        const phase = comp.phase as { startedAt?: string; finishedAt?: string; outcome?: string; phase?: string } | null;
        const stoppedWithoutEnd = phase?.finishedAt === undefined && !this.#active.has(runId);
        const elapsedMs = !phase?.startedAt || stoppedWithoutEnd ? null
          : Math.max(0, (phase.finishedAt ? Date.parse(phase.finishedAt) : Date.now()) - Date.parse(phase.startedAt));
        const compFindings = storedFindings.filter(f => f.taskId === comp.taskId).map(f => f.finding);
        const compTraces = db.listTracesForTask(runId, comp.taskId);
        let requestState = latestReq?.state ?? null;
        if (!this.#active.has(runId) && requestState === "pending") {
          requestState = rawState === "cancelled" ? "cancelled" : "interrupted";
        }
        return {
          taskId: comp.taskId,
          runId: comp.runId,
          componentId: comp.componentId,
          name: comp.name,
          taskKind: comp.taskKind,
          parentTaskId: comp.parentTaskId,
          state: comp.state,
          roundsCompleted: comp.turnsUsed,
          turnsUsed: comp.turnsUsed,
          emptyStreak: comp.state === "converged" ? 1 : 0,
          summary: comp.summary,
          error: comp.error,
          progress: comp.progress,
          phaseProgress: phase ? {
            ...phase,
            outcome: stoppedWithoutEnd ? "interrupted" : phase.outcome,
            elapsedMs,
            modelCalls: db.requestCountForTask(runId, comp.taskId),
          } : null,
          context: latestReq ? {
            contextId: latestReq.requestId,
            requestState,
            estimatedInputTokens: latestReq.estimatedTokens,
            compactions: db.compactionCount(runId, comp.taskId),
            activeSummaryId: latestCompact?.compactionId,
            lastResponseRef: latestComplete?.requestId,
            responseReady: latestComplete !== undefined,
          } : null,
          rounds: [{ newRiskCount: compFindings.length }],
          pendingWork: [],
          traces: compTraces,
          findings: compFindings,
        };
      }),
      contracts: db.listContracts(runId),
      risks,
      usage: db.usageForRun(runId),
      error: runError,
      reportReady,
      groups,
      verification,
      evidence: db.listEvidenceSummary(runId),
    };
  }

  #inspectContext(db: AuditDatabase, runId: string, input: Record<string, unknown>) {
    const taskId = String(input.taskId ?? "");
    const comp = db.getComponent(taskId);
    const isVerifier = taskId.startsWith(`${runId}:verify:`);
    if (comp?.runId !== runId && !isVerifier) {
      throw new PluginError("INVALID_ARGUMENT", "上下文不属于当前分析组件");
    }
    const kind = input.kind === "summary" ? "summary" : input.kind === "response" ? "response" : "request";
    const offset = integer(input.offset ?? 0, 0, 100_000_000, "上下文偏移");

    if (kind === "summary") {
      const compact = typeof input.ref === "string"
        ? db.getCompaction(runId, input.ref)
        : db.latestCompaction(runId, taskId);
      if (!compact || compact.taskId !== taskId) throw new PluginError("NOT_READY", "尚无可读取的压缩摘要");
      return {
        ref: compact.compactionId,
        ready: true,
        tool: `Tier ${compact.tier} 上下文压缩摘要`,
        hash: digest(compact.summaryText),
        content: compact.summaryText.slice(offset, offset + 48_000),
        total: compact.summaryText.length,
        nextOffset: offset + 48_000 < compact.summaryText.length ? offset + 48_000 : null,
      };
    }

    const latest = db.latestRequestForTask(runId, taskId, false);
    const latestComplete = db.latestRequestForTask(runId, taskId, true);
    const req = typeof input.ref === "string"
      ? db.getRequest(runId, input.ref)
      : kind === "response" ? (latestComplete ?? latest) : latest;
    if (!req || req.taskId !== taskId) throw new PluginError("NOT_READY", "尚无可读取的上下文");

    if (kind === "response" && req.responseText === null) {
      const state = !this.#active.has(runId) && req.state === "pending" ? "interrupted" : req.state;
      const message = state === "failed" ? `该模型请求失败：${req.error ?? "未知错误"}`
        : state === "cancelled" ? "该模型请求已取消，没有完整响应。"
          : state === "interrupted" ? "该请求没有保存完整响应，可能在完成前已中断。"
            : "模型正在处理该请求，完整响应尚未返回。";
      return { ref: req.requestId, ready: false, state, tool: "模型响应状态", content: message, total: message.length, nextOffset: null };
    }

    const content = kind === "response" ? (req.responseText ?? "") : req.requestText;
    return {
      ref: req.requestId,
      ready: true,
      isLatestRequest: req.requestId === latest?.requestId,
      tool: kind === "response" ? "模型原始响应" : "模型输入与上下文",
      hash: digest(content),
      content: content.slice(offset, offset + 48_000),
      total: content.length,
      nextOffset: offset + 48_000 < content.length ? offset + 48_000 : null,
    };
  }

  #error(error: unknown): string {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of this.#secrets) message = message.split(secret).join("[redacted]");
    return cleanError(message);
  }

  #safeError(error: unknown): Error {
    return error instanceof PluginError
      ? new PluginError(error.code, this.#error(error), { retryable: error.retryable })
      : new Error(this.#error(error));
  }
}

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new PluginError("INVALID_ARGUMENT", `${name}应在 ${min}–${max} 之间`);
  }
  return value;
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

function cleanError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/(?:sk-|key-)[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/(bearer\s+)[^\s,;]+/gi, "$1[redacted]")
    .slice(0, 1500);
}
