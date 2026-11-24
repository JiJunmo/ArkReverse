import { randomUUID } from "node:crypto";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { HumanMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { PluginError, type SecurityProjectContext } from "@arkreverse/plugin-sdk";
import { HostGatewayPort, type HostToolCaller } from "../tools/host-gateway-port.js";
import { AnalysisTools } from "../tools/analysis-tools.js";
import { StateDatabase } from "../storage/state-database.js";
import { createEntryNormalizationPolicy, normalizeComponentEntry, type NormalizedEntry } from "../domain/entry-normalization.js";
import { digest, digestOf, sha256Hex } from "../domain/identity.js";
import { createChatModel, parseModelProfile, type ModelProfile } from "../models/model-factory.js";
import { createSecurityAgent } from "../agents/deep-agent-factory.js";
import { deleteRunCheckpoints, openCheckpointStore } from "../agents/checkpoint-factory.js";
import { JsonRoundAgent } from "../agents/json-round-agent.js";
import { AgentRunner, createDeepAgentInvoker } from "../runtime/agent-runner.js";
import { DatabaseOutputStore } from "../runtime/output-store.js";
import { UsageAccounting, type RunUsage } from "../runtime/usage-accounting.js";
import { SessionRegistry } from "../runtime/session-registry.js";
import { PROMPT_VERSION, promptText } from "../runtime/prompts.js";
import { createRun } from "./create-run.js";
import { LeadInbox, type Lead } from "../domain/lead-inbox.js";
import { coordinateRun, type RunAnalysis } from "./run-coordinator.js";
import { buildComponentAttackDossier, type ComponentAttackDossier } from "./attack-surface.js";
import { mergeFindings } from "./merge-service.js";
import { renderReport, type ReportFinding, type ReportInput, type RenderedReport } from "./report-service.js";
import type { ComponentRoundAgent } from "./component-loop.js";
import type { AnalysisFinding, AnalysisTrace } from "../domain/analysis-result.js";
import { AnalysisMemory } from "../context/analysis-memory.js";
import { PHASE_ANALYSIS_TOOLS } from "../runtime/phase-tool-policy.js";
import { visibleModelText } from "../runtime/agent-activity.js";

export interface ExposedComponent extends NormalizedEntry { readonly moduleName: string; readonly source: unknown }
interface EntryList { readonly components: ExposedComponent[]; readonly scopeComplete: boolean; readonly gaps: string[] }
interface RunMetadata { readonly runId: string; readonly snapshotId: string; readonly profile: ModelProfile;
  readonly promptVersion: string;
  readonly components: ExposedComponent[]; readonly entryGaps: string[]; readonly maxRounds: number; readonly concurrency: number;
  readonly createdAt: string; readonly configHash: string }
interface ActiveRun { readonly context: SecurityProjectContext; readonly controller: AbortController; done: Promise<void> }

export class SecurityAnalysisService {
  readonly #databases = new Map<string, Promise<StateDatabase>>();
  readonly #active = new Map<string, ActiveRun>();
  readonly #deleting = new Map<string, Promise<{ runId: string; deleted: boolean }>>();
  readonly #secrets = new Set<string>();
  readonly #port: HostGatewayPort;
  constructor(readonly options: { storageRoot: string; host: HostToolCaller;
    modelFactory?: typeof createChatModel }) {
    this.#port = new HostGatewayPort(options.host, { capabilities: ["project.read", "source.generate"], timeoutMs: 120_000 });
  }

  async request(method: string, input: Record<string, unknown>, context?: SecurityProjectContext): Promise<unknown> {
    if (method === "models.test") {
      try { return await this.testModel(parseModelProfile(input.profile)); }
      catch (error) { throw new PluginError("PROVIDER_AUTH", this.#error(error), { retryable: false }); }
    }
    if (method === "runs.detach") {
      for (const active of this.#active.values()) if (!context || active.context.attachmentEpoch === context.attachmentEpoch) active.controller.abort();
      return { cancelling: true };
    }
    if (!context) throw new PluginError("PROJECT_DETACHED", "请先打开并完成 HAP 导入与字节码分析");
    if (method === "entries.list") return this.entries(context);
    const db = await this.#database(context);
    if (method === "runs.list") {
      for (const run of db.listRuns()) if (db.getDocument(`${run.runId}:deletion`) && !this.#active.has(run.runId)
        && !this.#deleting.has(`${context.projectHandle}\0${run.runId}`)) {
        try { await this.#deleteRun(db, context, run.runId); }
        catch (error) { db.setDocument(`${run.runId}:error`, `删除尚未完成，请重试删除：${this.#error(error)}`); }
      }
    }
    if (method === "runs.list") return { runs: db.listRuns().map(run => ({ ...run,
      state: this.#state(run.runId, run.state), model: db.getDocument<RunMetadata>(run.runId)?.profile.modelId,
      error: db.getDocument<string>(`${run.runId}:error`) ?? null,
      deletionPending: db.getDocument(`${run.runId}:deletion`) !== undefined,
      canResume: run.snapshotId === context.snapshotId && db.getDocument<RunMetadata>(run.runId)?.promptVersion === PROMPT_VERSION
        && !db.getDocument(`${run.runId}:deletion`) && !this.#active.has(run.runId) && run.state !== "completed" })) };
    if (method === "runs.start") {
      const profile = parseModelProfile(input.profile);
      const listing = await this.entries(context);
      const selected = Array.isArray(input.componentIds) ? new Set(input.componentIds) : new Set<string>();
      const components = listing.components.filter(component => selected.has(component.componentId));
      if (!components.length || components.length !== selected.size || components.length > 64) throw new PluginError("INVALID_ARGUMENT", "请选择 1–64 个当前应用暴露或待确认的组件");
      if ([...this.#active.values()].some(active => active.context.projectHandle === context.projectHandle)) throw new PluginError("PROJECT_BUSY", "当前项目已有安全分析正在运行");
      const maxRounds = integer(input.maxRounds ?? 12, 1, 50, "最大轮次");
      const concurrency = Math.min(integer(input.concurrency ?? 2, 1, 8, "组件并行数"), profile.limits.concurrency);
      const runId = randomUUID();
      const configHash = digestOf({ profile, maxRounds, concurrency, promptVersion: PROMPT_VERSION });
      const metadata: RunMetadata = { runId, snapshotId: context.snapshotId, profile, components, entryGaps: listing.gaps,
        promptVersion: PROMPT_VERSION,
        maxRounds, concurrency, configHash, createdAt: new Date().toISOString() };
      createRun(db, { runId, projectId: context.projectHandle, snapshotId: context.snapshotId, runConfigHash: configHash,
        components: components.map((entry, index) => ({ taskId: `${runId}:${index}`, componentId: entry.componentId })) });
      db.setDocument(runId, metadata);
      this.#launch(context, db, metadata);
      return { runId };
    }
    const runId = typeof input.runId === "string" ? input.runId : "";
    if (method === "runs.delete") {
      if (!runId) throw new PluginError("INVALID_ARGUMENT", "请选择要删除的分析记录");
      return this.#deleteRun(db, context, runId);
    }
    const run = db.getRun(runId), metadata = db.getDocument<RunMetadata>(runId);
    if (!run || !metadata) throw new PluginError("INVALID_ARGUMENT", "分析记录不存在于当前项目");
    if (method === "runs.activity") {
      this.#backfillActivity(db, runId);
      const page = db.activityPage(runId, integer(input.after ?? 0, 0, Number.MAX_SAFE_INTEGER, "对话游标"), integer(input.limit ?? 200, 1, 200, "对话页大小"));
      return { ...page, state: this.#state(runId, run.state) };
    }
    if (method === "runs.cancel") {
      const active = this.#active.get(runId);
      active?.controller.abort();
      if (active) await active.done;
      return { cancelled: true };
    }
    if (method === "runs.resume") {
      if (db.getDocument(`${runId}:deletion`) || this.#deleting.has(`${context.projectHandle}\0${runId}`)) throw new PluginError("PROJECT_BUSY", "该记录正在删除，请刷新分析列表");
      if (metadata.promptVersion !== PROMPT_VERSION) throw new PluginError("REVISION_CONFLICT", "分析规则版本已更新，请新建分析；旧报告仍可查看");
      if (run.snapshotId !== context.snapshotId) throw new PluginError("SNAPSHOT_CHANGED", "项目快照已变化，请新建分析，原报告仍可查看");
      if (this.#active.has(runId)) throw new PluginError("PROJECT_BUSY", "任务仍在运行或停止中");
      if ([...this.#active.values()].some(active => active.context.projectHandle === context.projectHandle)) throw new PluginError("PROJECT_BUSY", "请先停止当前项目的其他分析");
      if (run.state === "completed") throw new PluginError("INVALID_ARGUMENT", "任务已经完成，请新建分析以更换参数");
      for (const component of db.listComponents(runId)) if (["partial", "failed", "discovering", "tracing", "committing"].includes(component.state)) db.setComponentState(component.taskId, "queued");
      this.#launch(context, db, metadata);
      return { runId };
    }
    if (method === "runs.get") return { ...run, state: this.#state(runId, run.state), metadata,
      deletionPending: db.getDocument(`${runId}:deletion`) !== undefined,
      canResume: run.snapshotId === context.snapshotId && metadata.promptVersion === PROMPT_VERSION && !db.getDocument(`${runId}:deletion`) && !this.#active.has(runId) && run.state !== "completed",
      resumeBlockedReason: metadata.promptVersion !== PROMPT_VERSION ? "分析规则已更新，请新建分析；旧报告仍可查看。"
        : run.snapshotId !== context.snapshotId ? "项目快照已变化，请新建分析。" : null,
      components: db.listComponents(runId).map(component => ({ ...component, name: metadata.components.find(item => item.componentId === component.componentId)?.name,
        error: db.getDocument<string>(`${component.taskId}:error`) ?? (["partial", "failed"].includes(component.state) ? db.latestAttemptError(component.taskId) : null),
        progress: db.getDocument(`${component.taskId}:progress`) ?? null,
        context: this.#contextStatus(db, component.taskId, runId),
        rounds: Array.from({ length: component.roundsCompleted }, (_, i) => db.getRound(component.taskId, i + 1)),
        pendingWork: [...db.getPendingWork(component.taskId, "discover"), ...db.getPendingWork(component.taskId, "trace")],
        ...db.listAnalysis(component.taskId) })),
      risks: db.listRisks(runId).map(risk => ({ ...risk, ...db.getDocument<{ displayName: string; logicalPath: string }>(`${runId}:function:${risk.functionEntityKey}`) })),
      usage: db.getDocument<RunUsage>(`${runId}:usage`) ?? null,
      error: db.getDocument<string>(`${runId}:error`) ?? null,
      reportReady: db.getDocument(`${runId}:report`) !== undefined,
      groups: db.getDocument(`${runId}:groups`) ?? [], verification: db.getDocument(`${runId}:verification`) ?? [],
      evidence: db.evidenceSummary(runId).map(({ args, ...item }) => ({ ...item, args })) };
    if (method === "runs.context") {
      const taskId = String(input.taskId), component = db.getComponent(taskId);
      // Verifiers are independent sessions rather than component rows. Their
      // execution and the selected audit must both belong to this run.
      const verifier = taskId.startsWith(`${runId}:verify:`) && db.getExecution(taskId) !== undefined;
      if (component?.runId !== runId && !verifier) throw new PluginError("INVALID_ARGUMENT", "上下文不属于当前分析组件");
      const status = this.#contextStatus(db, taskId, runId);
      const kind = input.kind === "summary" ? "summary" : input.kind === "response" ? "response" : "request";
      const ref = typeof input.ref === "string" ? input.ref : kind === "summary" ? status?.activeSummaryId
        : kind === "response" ? status?.lastResponseRef ?? status?.contextId : status?.contextId;
      const record = ref ? db.getDocument<Record<string, unknown>>(`context:${ref}`) : undefined;
      const summary = ref ? db.getDocument<Record<string, unknown>>(ref) : undefined;
      if (kind === "summary" ? summary?.taskId !== taskId || summary?.runId !== runId : record?.taskId !== taskId || record?.runId !== runId) {
        throw new PluginError("NOT_READY", "尚无可读取的上下文或摘要");
      }
      const content = kind === "summary" ? JSON.stringify(summary, null, 2) : db.getOutput(`${kind === "response" ? "response:" : ""}${ref}`);
      if (content === undefined && kind === "response") {
        let state = record?.requestState ?? (ref === status?.contextId ? status?.requestState : "interrupted");
        if (!this.#active.has(runId) && (state === "pending" || state === "prepared")) state = "interrupted";
        const message = state === "failed" ? "该模型请求失败，没有完整响应。请查看组件错误信息。"
          : state === "cancelled" ? "该模型请求已取消，没有完整响应。"
          : state === "skipped" ? "该输入未发送给模型，已转入上下文压缩或重建。"
          : state === "interrupted" ? "该请求没有保存完整响应，可能在完成前已中断。"
          : "模型正在处理该请求，完整响应尚未返回。";
        return { ref, ready: false, state, tool: "模型响应状态", content: message, total: message.length, nextOffset: null };
      }
      if (content === undefined) throw new PluginError("STORAGE_UNAVAILABLE", "模型请求审计内容缺失");
      const offset = integer(input.offset ?? 0, 0, 100_000_000, "上下文偏移");
      return { ref, ready: true, isLatestRequest: ref === status?.contextId,
        tool: kind === "summary" ? "结构化摘要" : kind === "response" ? "模型原始响应" : "模型输入与工具定义",
        hash: digest(content), content: content.slice(offset, offset + 48_000), total: content.length,
        nextOffset: offset + 48_000 < content.length ? offset + 48_000 : null };
    }
    if (method === "runs.evidence") {
      const record = db.evidence(runId, String(input.evidenceId));
      if (!record) throw new PluginError("INVALID_ARGUMENT", "证据不存在");
      const offset = integer(input.offset ?? 0, 0, 100_000_000, "证据偏移");
      return { ...record, content: record.content.slice(offset, offset + 48_000), total: record.content.length,
        nextOffset: offset + 48_000 < record.content.length ? offset + 48_000 : null };
    }
    if (method === "runs.report") {
      const report = db.getDocument<RenderedReport>(`${runId}:report`);
      if (!report) throw new PluginError("NOT_READY", "报告尚未生成，等待任务结束后重试");
      return { format: input.format === "json" ? "json" : "markdown", content: input.format === "json" ? report.json : report.markdown };
    }
    throw new PluginError("INVALID_ARGUMENT", `Unknown security method ${method}`);
  }

  async testModel(profile: ModelProfile): Promise<unknown> {
    const start = Date.now();
    const model = await this.#model(profile);
    const probe = tool(async () => "ok", { name: "connection_probe", description: "Confirm the model tool-calling connection.",
      schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"], additionalProperties: false } });
    if (!model.bindTools) throw new PluginError("CAPABILITY_DENIED", "该模型适配器不支持工具调用");
    const response = await model.bindTools([probe]).invoke([new HumanMessage("Call connection_probe with ok=true. Do not reply with prose.")],
      { signal: AbortSignal.timeout(Math.min(profile.timeoutMs ?? 60_000, 60_000)) });
    const calls = (response as { tool_calls?: { name: string }[] }).tool_calls;
    if (!calls?.some(call => call.name === "connection_probe")) throw new PluginError("CAPABILITY_DENIED", "模型接口可响应，但未返回工具调用。请检查 Model ID 和工具调用支持");
    return { ok: true, latencyMs: Date.now() - start, providerId: profile.providerId ?? profile.id, modelId: profile.modelId, toolCalling: true };
  }

  async entries(context: SecurityProjectContext): Promise<EntryList> {
    const result = await this.#port.invoke("arkreverse_get_app_info", {}, { ...context, requestId: randomUUID(), signal: AbortSignal.timeout(120_000) });
    const data = object(result.data), modules = Array.isArray(data.modules) ? data.modules : [];
    const gaps = [...result.coverage.gaps];
    const policy = createEntryNormalizationPolicy({ id: "app-info-evidence-v1", version: 1, platform: "HarmonyOS Stage", apiVersion: "manifest",
      exportedDefault: null, permissionsDefault: { value: [], basis: "No component permissions declared in manifest; runtime checks remain to be analyzed" } });
    const components: ExposedComponent[] = [];
    for (const moduleValue of modules) {
      const module = object(moduleValue);
      for (const item of Array.isArray(module.components) ? module.components : []) {
        const component = object(item), evidence = object(component.evidence);
        const raw = evidence.value;
        const pointer = String(evidence.jsonPointer ?? "");
        const normalized = normalizeComponentEntry({ snapshotId: context.snapshotId,
          kind: pointer.includes("extensionAbilities") ? "extension" : "ability",
          raw, source: "parsed", jsonPointer: pointer, contentDigest: digestOf({ fileId: evidence.fileId ?? "", value: raw ?? null }),
          scopeComplete: data.scopeComplete === true, policy });
        if (normalized.entry && normalized.entry.effectiveExposure !== "internal") components.push({ ...normalized.entry,
          moduleName: String(module.name ?? "unknown"), source: component.source ?? null });
        if (!normalized.entry) gaps.push(...normalized.gaps);
      }
    }
    if (data.scopeComplete !== true) gaps.push("entry-enumeration-incomplete");
    return { components, scopeComplete: data.scopeComplete === true && result.coverage.complete, gaps: [...new Set(gaps)] };
  }

  async #database(context: SecurityProjectContext): Promise<StateDatabase> {
    let open = this.#databases.get(context.projectHandle);
    if (!open) {
      open = (async () => { const root = this.#root(context); await mkdir(root, { recursive: true, mode: 0o700 }); return StateDatabase.open(join(root, "state.sqlite")); })();
      this.#databases.set(context.projectHandle, open);
    }
    return open;
  }
  #root(context: SecurityProjectContext): string { return join(this.options.storageRoot, "projects", sha256Hex(context.projectHandle)); }

  #backfillActivity(db: StateDatabase, runId: string): void {
    if (db.getDocument(`${runId}:activity-imported`)) return;
    const components = db.listComponents(runId);
    const owners = new Map(components.map(c => [c.taskId, c.taskId]));
    for (const component of components) for (const finding of db.listAnalysis(component.taskId).findings) {
      owners.set(`${runId}:verify:${sha256Hex(finding.findingId).slice(0, 20)}`, component.taskId);
    }
    for (const audit of db.responseAudits(runId)) {
      const messageId = audit.ref.slice("response:".length);
      if (db.getDocument<{ activityRecorded?: boolean }>(`context:${messageId}`)?.activityRecorded) continue;
      try {
        const serialized = JSON.parse(audit.content) as { data?: unknown };
        const text = visibleModelText(serialized.data ?? serialized);
        const componentTaskId = owners.get(audit.taskId) ?? audit.taskId;
        const details = { phase: audit.stepKey.includes(":verify:") ? "verify" : audit.stepKey.includes(":trace:") ? "trace" : "discover", legacy: true };
        for (const kind of ["reasoning", "assistant"] as const) {
          const parts = text[kind].match(/[\s\S]{1,4000}/gu) ?? [];
          parts.forEach((part, index) => db.appendActivity({ eventId: `legacy:${audit.ref}:${kind}:${index}`, runId, taskId: audit.taskId,
            componentTaskId, messageId, kind, text: part, details }));
        }
        db.appendActivity({ eventId: `legacy:${audit.ref}:end`, runId, taskId: audit.taskId, componentTaskId, messageId,
          kind: "model-end", text: "已保存的模型响应", details });
      } catch { /* Preserve malformed legacy audits for the raw inspector. */ }
    }
    db.setDocument(`${runId}:activity-imported`, true);
  }

  #deleteRun(db: StateDatabase, context: SecurityProjectContext, runId: string): Promise<{ runId: string; deleted: boolean }> {
    const key = `${context.projectHandle}\0${runId}`;
    const pending = this.#deleting.get(key);
    if (pending) return pending;
    if (!db.getRun(runId)) return Promise.resolve({ runId, deleted: false });
    const operation = Promise.resolve().then(async () => {
      // Durable intent makes cleanup retryable after interruption between stores.
      db.setDocument(`${runId}:deletion`, { runId });
      const candidate = this.#active.get(runId);
      const active = candidate?.context.projectHandle === context.projectHandle ? candidate : undefined;
      active?.controller.abort();
      if (active) await active.done;
      const checkpointPath = join(this.#root(context), "sdk.sqlite");
      let checkpointsExist = true;
      try { await access(checkpointPath); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") checkpointsExist = false; else throw error; }
      if (checkpointsExist) await deleteRunCheckpoints(checkpointPath, runId, db.runThreadIds(runId));
      return { runId, deleted: db.deleteRun(runId) };
    }).finally(() => { this.#deleting.delete(key); });
    this.#deleting.set(key, operation);
    return operation;
  }

  #contextStatus(db: StateDatabase, taskId: string, runId: string) {
    const status = db.getDocument<Record<string, unknown>>(`${taskId}:context-status`);
    if (!status) return null;
    const current = typeof status.contextId === "string" ? status.contextId : undefined;
    const record = current ? db.getDocument<Record<string, unknown>>(`context:${current}`) : undefined;
    const currentComplete = current !== undefined && db.getOutput(`response:${current}`) !== undefined;
    const last = typeof status.lastResponseRef === "string" ? status.lastResponseRef : db.latestResponseRequestRef(taskId);
    let requestState = currentComplete ? "complete" : record?.requestState ?? status.requestState ?? "pending";
    if (!this.#active.has(runId) && (requestState === "pending" || requestState === "prepared")) {
      requestState = db.getRun(runId)?.state === "cancelled" ? "cancelled" : "interrupted";
    }
    return { ...status, contextId: current, activeSummaryId: typeof status.activeSummaryId === "string" ? status.activeSummaryId : undefined,
      lastResponseRef: last, responseReady: last !== undefined, requestState };
  }
  #state(runId: string, state: string): string {
    if (this.#active.has(runId) && state === "completed") return "reporting";
    return !this.#active.has(runId) && ["preparing", "analyzing", "correlating", "verifying", "reporting"].includes(state) ? "interrupted" : state;
  }
  async #model(profile: ModelProfile) {
    return (this.options.modelFactory ?? createChatModel)(profile, { resolve: async credentialRef => {
      const value = await this.options.host.requestHost("secrets.resolve", { credentialRef }, { attachmentEpoch: "settings" });
      if (typeof value === "string" && value) this.#secrets.add(value);
      return typeof value === "string" ? value : null;
    } });
  }

  #launch(context: SecurityProjectContext, db: StateDatabase, metadata: RunMetadata): void {
    this.#backfillActivity(db, metadata.runId);
    const active: ActiveRun = { context, controller: new AbortController(), done: Promise.resolve() };
    this.#active.set(metadata.runId, active);
    // Publish the resumed lifecycle before async credential/model initialization.
    // Otherwise the first GUI poll observes the old terminal state and stops polling.
    db.updateRunState(metadata.runId, "preparing", 0);
    db.setDocument(`${metadata.runId}:error`, null);
    for (const component of db.listComponents(metadata.runId)) if (component.state === "queued") db.setDocument(`${component.taskId}:error`, null);
    active.done = Promise.resolve().then(() => this.#execute(context, db, metadata, active.controller.signal)).catch(error => {
      db.setDocument(`${metadata.runId}:error`, this.#error(error));
      db.updateRunState(metadata.runId, "partial", 6);
      const report = this.#report(db, metadata, []);
      db.setDocument(`${metadata.runId}:report`, renderReport(report));
    }).finally(() => { this.#active.delete(metadata.runId); });
  }

  async #execute(context: SecurityProjectContext, db: StateDatabase, metadata: RunMetadata, signal: AbortSignal): Promise<void> {
    const { runId, profile } = metadata;
    const accounting = new UsageAccounting(db, runId);
    const checkpoints = openCheckpointStore(join(this.#root(context), "sdk.sqlite"));
    const outputs = new DatabaseOutputStore(db), registry = new SessionRegistry();
    const inbox = new LeadInbox();
    for (const saved of db.getDocument<Lead[]>(`${runId}:pending-leads`) ?? []) inbox.enqueue(saved);
    const savePendingLeads = () => {
      const allPending = db.listComponents(runId).flatMap(c => inbox.pending(c.taskId));
      db.setDocument(`${runId}:pending-leads`, allPending);
    };
    const dossiers = new Map<string, ComponentAttackDossier>();
    const ensureDossier = async (taskId: string, entry: ExposedComponent): Promise<ComponentAttackDossier> => {
      const cached = dossiers.get(taskId) ?? db.getDocument<ComponentAttackDossier>(`${taskId}:attack-dossier`);
      if (cached) { dossiers.set(taskId, cached); return cached; }
      const dossier = await buildComponentAttackDossier({ port: this.#port, scope: context, entry, signal });
      dossiers.set(taskId, dossier);
      db.setDocument(`${taskId}:attack-dossier`, dossier);
      return dossier;
    };
    const model = await this.#model(profile).catch(error => { checkpoints.close(); throw error; });
    const makeAgent = (
      taskId: string,
      entry?: ExposedComponent,
      componentTaskId = taskId,
      onVerificationVerdict?: NonNullable<ConstructorParameters<typeof AnalysisTools>[0]["onVerificationVerdict"]>,
    ) => {
      const usage = accounting.forAgent(taskId, entry ? "component" : "verifier", componentTaskId);
      const memory = new AnalysisMemory({ database: db, runId, taskId, componentTaskId, snapshotId: metadata.snapshotId,
        runConfigHash: metadata.configHash, profile, promptVersion: PROMPT_VERSION, formatError: error => this.#error(error), ...(entry ? { entry } : {}) });
      const tools = new AnalysisTools({ port: this.#port, database: db, context, runId, taskId, signal,
        memory, ...(entry ? { componentName: entry.name } : {}),
        ...(onVerificationVerdict ? { onVerificationVerdict } : {}),
        ...(entry ? { onCrossComponentLead: lead => {
          const allComponents = db.listComponents(runId);
          const targets = lead.targetComponentName
            ? allComponents.filter(c => metadata.components.find(e => e.componentId === c.componentId)?.name === lead.targetComponentName)
            : allComponents.filter(c => c.taskId !== taskId);
          let queued = false, eventId = "";
          const targetTaskIds: string[] = [];
          for (const target of targets) {
            const res = inbox.enqueue({ sourceTaskId: taskId, targetTaskId: target.taskId, resourceKey: lead.resourceKey,
              readWrite: lead.readWrite, conditions: lead.conditions, evidenceIds: lead.evidenceIds });
            eventId = res.eventId;
            if (res.queued) queued = true;
            targetTaskIds.push(target.taskId);
          }
          if (queued) savePendingLeads();
          return { eventId, queued, targetTaskIds };
        } } : {}) });
      const verifierAllowed = new Set<string>([
        ...PHASE_ANALYSIS_TOOLS.verify,
        "security_read_analysis_memory",
        "security_read_evidence",
        "security_record_verification",
      ]);
      const agentTools = entry ? tools.tools() : tools.tools().filter(item => verifierAllowed.has(item.name));
      const sdk = createSecurityAgent({ model, tools: agentTools, filesystemTools: ["read_file", "ls"], checkpointer: checkpoints.saver, budget: usage, memory,
        ...(profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: profile.maxOutputTokens }),
        systemPrompt: promptText("system") + "\n\n"
          + (entry ? `Your assigned component: ${entry.name} (${entry.kind}). Full component metadata is in the analysis memory snapshot.` : "Independently review the supplied findings.") });
      const runner = new AgentRunner({ database: db, invoker: createDeepAgentInvoker(sdk), outputs, payloadLoader: async ref => {
        const value = await outputs.get(ref); if (value === undefined) throw new PluginError("STORAGE_UNAVAILABLE", "Phase payload is missing"); return value;
      }, prepareTask: (task, payload, options) => memory.begin(task, payload, options) });
      return { tools, runner, memory };
    };
    try {
      const result = await coordinateRun({ database: db, runId, snapshotId: metadata.snapshotId, runConfigHash: metadata.configHash,
        tasks: db.listComponents(runId).map(component => ({ taskId: component.taskId, componentId: component.componentId })),
        limits: { maxRounds: metadata.maxRounds, emptyRoundsToStop: 2, maxAttemptsPerRound: 3 }, concurrency: metadata.concurrency, signal,
        agentFor: task => {
          const entry = metadata.components.find(component => component.componentId === task.componentId)!;
          const { tools, runner, memory } = makeAgent(task.taskId, entry);
          const roundAgent = new JsonRoundAgent({ runner, outputs, registry,
            phaseContext: input => {
              const ids = new Set("riskIds" in input ? input.riskIds : input.knownRiskIds.slice(0, 12));
              const pendingLeads = inbox.pending(task.taskId);
              const dossier = dossiers.get(task.taskId);
              return { ...(dossier ? { attackDossier: dossier } : {}),
                risks: db.listRisks(runId).filter(risk => ids.has(risk.riskId)).map(({ taskIds: _links, ...risk }) => risk),
                ...(pendingLeads.length > 0 ? { pendingLeads } : {}),
                lookup: "Use security_read_analysis_memory for full component risks, traces, counter-evidence, pending work and coverage." };
            },
            identity: { snapshotId: metadata.snapshotId, modelProfileRevision: `${profile.id}:${profile.revision}`, promptVersion: PROMPT_VERSION } });
          const agent: ComponentRoundAgent = {
            discover: async input => {
              await this.#assertAttached(context, runId, signal);
              const dossier = await ensureDossier(task.taskId, entry);
              const stepKey = `${runId}:${task.taskId}:r${input.roundNo}:discover:b1`;
              db.setComponentState(task.taskId, "discovering"); tools.begin("discover", stepKey, input.roundNo);
              const batch = await roundAgent.discover(input).catch(error => { throw this.#safeError(error); });
              inbox.consume(task.taskId);
              savePendingLeads();
              await this.#assertAttached(context, runId, signal);
              const hadSearch = db.getDocument<boolean>(`${stepKey}:searched`) === true;
              const candidates = [];
              for (const candidate of batch.candidates) {
                try { if (await tools.validateLocation(candidate)) candidates.push(candidate); else tools.observedGaps.add("invalid-risk-location"); }
                catch (error) { if (signal.aborted) throw error; tools.observedGaps.add("risk-location-not-verified"); }
              }
              const rejected = batch.candidates.length !== candidates.length;
              const seenCandidates = new Set(candidates.map(c => `${c.artifactId}:${c.functionEntityKey}:${c.pc}:${c.operationKind}:${c.dataRole}`));
              for (const staged of memory.stagedCandidates()) {
                const key = `${staged.artifactId}:${staged.functionEntityKey}:${staged.pc}:${staged.operationKind}:${staged.dataRole}`;
                if (!seenCandidates.has(key)) {
                  seenCandidates.add(key);
                  candidates.push(staged as (typeof candidates)[number]);
                }
              }
              memory.clearStagedCandidates();
              const needEntryProbe = input.roundNo === 1 && candidates.length === 0 && (batch.pendingWork?.length ?? 0) === 0
                && dossier.entryFunctions.length > 0 && !hadSearch;
              return { ...batch, candidates, validSearch: batch.validSearch && (hadSearch || candidates.length > 0),
                pendingWork: [...new Set([...(batch.pendingWork ?? []), ...tools.pendingWork(),
                  ...(needEntryProbe ? dossier.entryFunctions.map(fn => `Inspect entry function ${fn.name} (${fn.functionEntityKey}) for external input handling`) : []),
                  ...(rejected ? ["Revisit risk candidates whose artifact/function/PC could not be verified"] : []),
                  ...(!hadSearch && candidates.length === 0 ? ["No tool search was performed; inspect the assigned component"] : [])])] };
            },
            trace: async input => {
              await this.#assertAttached(context, runId, signal);
              await ensureDossier(task.taskId, entry);
              const stepKey = `${runId}:${task.taskId}:r${input.roundNo}:trace:b${input.batchNo ?? 1}`;
              db.setComponentState(task.taskId, "tracing"); tools.begin("trace", stepKey, input.roundNo, input.riskIds);
              if (!input.riskIds.length && !input.pendingWork?.length) return { candidates: [], completedRiskIds: [], traces: [], findings: [], validSearch: true, pendingWork: [] };
              const batch = await roundAgent.trace(input).catch(error => { throw this.#safeError(error); });
              await this.#assertAttached(context, runId, signal);
              const candidates = [];
              for (const candidate of batch.candidates) {
                try { if (await tools.validateLocation(candidate)) candidates.push(candidate); else tools.observedGaps.add("invalid-risk-location"); }
                catch (error) { if (signal.aborted) throw error; tools.observedGaps.add("risk-location-not-verified"); }
              }
              const rejected = candidates.length !== batch.candidates.length;
              const seenCandidates = new Set(candidates.map(c => `${c.artifactId}:${c.functionEntityKey}:${c.pc}:${c.operationKind}:${c.dataRole}`));
              for (const staged of memory.stagedCandidates()) {
                const key = `${staged.artifactId}:${staged.functionEntityKey}:${staged.pc}:${staged.operationKind}:${staged.dataRole}`;
                if (!seenCandidates.has(key)) {
                  seenCandidates.add(key);
                  candidates.push(staged as (typeof candidates)[number]);
                }
              }
              memory.clearStagedCandidates();
              const live = db.getStepAnalysis(stepKey);
              const traceMap = new Map<string, AnalysisTrace>();
              for (const trace of live.traces) traceMap.set(trace.traceId, trace);
              for (const trace of batch.traces ?? []) traceMap.set(trace.traceId, trace);
              const findingMap = new Map<string, AnalysisFinding>();
              for (const finding of live.findings) findingMap.set(finding.findingId, finding);
              for (const finding of batch.findings ?? []) findingMap.set(finding.findingId, finding);
              const traces = [...traceMap.values()];
              const findings = [...findingMap.values()];
              const assignedRiskSet = new Set(input.riskIds);
              const completedRiskIds = [...new Set([
                ...live.tracedRiskIds.filter(id => assignedRiskSet.has(id)),
                ...(batch.completedRiskIds ?? []).filter(id => assignedRiskSet.has(id)),
              ])];
              const hadSearch = db.getDocument<boolean>(`${stepKey}:searched`) === true;
              const producedWork = traces.length > 0 || findings.length > 0 || completedRiskIds.length > 0 || candidates.length > 0;
              return { ...batch, candidates, traces, findings, completedRiskIds,
                validSearch: batch.validSearch && (hadSearch || producedWork),
                pendingWork: [...new Set([...(batch.pendingWork ?? []), ...tools.pendingWork(),
                  ...(rejected ? ["Revisit unverified risk locations found during tracing"] : []),
                  ...(!hadSearch && !producedWork ? ["Trace requires reading original evidence"] : [])])] };
            },
          };
          return agent;
        },
        hasPendingLeads: taskId => inbox.pending(taskId).length > 0,
        onRequeueForLeads: taskId => {
          db.requeueComponentForLeads(taskId);
        },
        hooks: {
          correlate: analysis => {
            const findings = analysis.components.flatMap(component => component.findings);
            db.setDocument(`${runId}:groups`, mergeFindings(findings).groups);
          },
          verify: async analysis => {
            const verified: ReportFinding[] = db.getDocument<ReportFinding[]>(`${runId}:verification`) ?? [];
            const upsertVerified = (entry: ReportFinding) => {
              const index = verified.findIndex(item => item.findingId === entry.findingId);
              if (index >= 0) verified[index] = entry;
              else verified.push(entry);
              db.setDocument(`${runId}:verification`, verified);
            };
            for (const component of analysis.components) for (const finding of component.findings) {
              if (verified.some(item => item.findingId === finding.findingId)) continue;
              signal.throwIfAborted();
              await this.#assertAttached(context, runId, signal);
              const traces = component.traces.filter(trace => finding.traceIds.includes(trace.traceId));
              const taskId = `${runId}:verify:${sha256Hex(finding.findingId).slice(0, 20)}`;
              const evaluateVerdict = (review: { status?: unknown; reason?: unknown; evidence?: unknown }): ReportFinding => {
                const refs = Array.isArray(review.evidence) ? review.evidence : [];
                const realEvidence = refs.length > 0 && refs.every(value => {
                  const ref = object(value); return typeof ref.evidenceId === "string" && typeof ref.hash === "string" && db.evidence(runId, ref.evidenceId)?.hash === ref.hash;
                });
                const completeProof = traces.length > 0 && traces.every(trace => this.#hasEvidence(db, runId, trace.evidence)) && this.#hasEvidence(db, runId, finding.evidence);
                const reread = db.getDocument<boolean>(`${taskId}:searched`) === true;
                const hasReason = typeof review.reason === "string" && review.reason.trim() !== "";
                const status = reread && realEvidence && hasReason && review.status === "rejected" ? "rejected"
                  : reread && hasReason && review.status === "supported" && realEvidence && completeProof ? "supported-static" : "needs-evidence";
                return { ...finding, status, counterEvidence: [...finding.counterEvidence,
                  ...(!reread ? ["验证阶段未重新读取原始证据"] : []), String(review.reason ?? "验证未返回理由")] };
              };
              let liveVerdict: ReportFinding | undefined;
              const { tools, runner } = makeAgent(taskId, undefined, component.taskId, input => {
                liveVerdict = evaluateVerdict(input);
                upsertVerified(liveVerdict);
                db.setDocument(`${taskId}:live-verdict`, liveVerdict);
                return { persisted: true, status: liveVerdict.status };
              });
              tools.begin("verify", taskId);
              const session = registry.ensure({ sessionKey: taskId, taskId, role: "verifier", snapshotId: metadata.snapshotId,
                modelProfileRevision: `${profile.id}:${profile.revision}`, promptVersion: PROMPT_VERSION });
              const payload = await outputs.put(JSON.stringify({ finding, traces,
                instruction: promptText("verifier") }), { kind: "phase-task", runId, taskId });
              try {
                const result = await runner.execute({ stepKey: taskId, componentTaskId: taskId, snapshotId: metadata.snapshotId,
                  role: "verifier", phase: "verify", payloadRef: payload.ref }, { sessionId: session.sessionId, threadId: session.threadId, signal });
                const rawOutput = await outputs.get(result.outputRef ?? "");
                if (liveVerdict) {
                  try {
                    const finalVerdict = evaluateVerdict(parseAgentJson(rawOutput));
                    if (liveVerdict.status === "needs-evidence" && finalVerdict.status !== "needs-evidence") {
                      upsertVerified(finalVerdict);
                    }
                  } catch {
                    // Keep the live verdict already persisted via security_record_verification.
                  }
                } else {
                  upsertVerified(evaluateVerdict(parseAgentJson(rawOutput)));
                }
              } catch (error) {
                if (signal.aborted) throw error;
                if (!liveVerdict) {
                  upsertVerified({ ...finding, status: "needs-evidence", counterEvidence: [...finding.counterEvidence, this.#error(error)] });
                }
              }
            }
          },
        },
        buildReport: () => this.#report(db, metadata, db.getDocument<ReportFinding[]>(`${runId}:verification`) ?? []),
      });
      if (!signal.aborted) await this.#assertAttached(context, runId, signal);
      if (result.dispatch.stopped) db.setDocument(`${runId}:error`, `已停止启动后续组件（${result.dispatch.stopped.code}）：${result.dispatch.stopped.message}`);
      else if (result.state === "partial" && !signal.aborted) db.setDocument(`${runId}:error`, "部分组件未完成分析，请查看各组件的具体错误；当前结果不能作为未发现漏洞的结论。");
      if (result.dispatch.cancelled || signal.aborted) {
        const invalidated = signal.reason instanceof PluginError;
        db.updateRunState(runId, invalidated ? "partial" : "cancelled", 6);
        if (invalidated) db.setDocument(`${runId}:error`, this.#error(signal.reason));
      }
      // Rebuild partial reports from durable facts, including cancellation and unresolved risks.
      db.setDocument(`${runId}:report`, renderReport(this.#report(db, metadata,
        db.getDocument<ReportFinding[]>(`${runId}:verification`) ?? [])));
    } finally { checkpoints.close(); }
  }

  #hasEvidence(db: StateDatabase, runId: string, refs: readonly { evidenceId: string; hash: string }[]): boolean {
    return refs.length > 0 && refs.every(ref => db.evidence(runId, ref.evidenceId)?.hash === ref.hash);
  }

  async #assertAttached(context: SecurityProjectContext, runId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    try {
      const current = object(await this.options.host.requestHost("project.check", context,
        { attachmentEpoch: context.attachmentEpoch, signal, timeoutMs: 60_000 }));
      if (current.attachmentEpoch !== context.attachmentEpoch || current.snapshotId !== context.snapshotId) {
        throw new PluginError("SNAPSHOT_CHANGED", "项目快照已变化，请新建安全分析");
      }
    } catch (error) {
      this.#active.get(runId)?.controller.abort(this.#safeError(error));
      throw error;
    }
  }

  #report(db: StateDatabase, meta: RunMetadata, verified: readonly ReportFinding[]): ReportInput {
    const components = db.listComponents(meta.runId), rows = db.evidenceSummary(meta.runId);
    const rawFindings = components.flatMap(component => db.listAnalysis(component.taskId).findings);
    const findings = rawFindings.map(finding => verified.find(item => item.findingId === finding.findingId) ?? finding);
    const gaps = new Set(meta.entryGaps);
    const runError = db.getDocument<string>(`${meta.runId}:error`);
    if (runError) gaps.add(runError);
    for (const row of rows) {
      const coverage = object(row.coverage);
      for (const gap of Array.isArray(coverage.gaps) ? coverage.gaps : []) gaps.add(String(gap));
      if (coverage.truncated) gaps.add(`${row.tool}:truncated`);
    }
    const groups = mergeFindings(rawFindings);
    db.setDocument(`${meta.runId}:groups`, groups.groups);
    const merged = groups.groups.map(group => {
      const items = findings.filter(finding => group.findingIds.includes(finding.findingId));
      const first = items.find(item => item.status === "supported-static") ?? items[0]!;
      return { ...first, findingId: group.groupId, traceIds: group.traceIds, preconditions: group.preconditions,
        counterEvidence: [...new Set(items.flatMap(item => item.counterEvidence))] };
    });
    const run = db.getRun(meta.runId)!;
    return { runId: meta.runId, projectId: run.projectId, snapshotId: meta.snapshotId, runConfigHash: meta.configHash,
      stopReason: run.state === "cancelled" ? "cancelled" : run.state === "partial" ? "partial"
        : components.every(component => component.state === "converged") ? "converged" : components.some(component => component.state === "max-rounds") ? "max-rounds" : "partial",
      toolVersion: "0.3.2", modelVersion: `${meta.profile.providerId ?? meta.profile.provider}:${meta.profile.modelId}@${meta.profile.revision}`, ruleVersion: PROMPT_VERSION,
      components: components.map(component => ({ ...component, componentId: meta.components.find(entry => entry.componentId === component.componentId)?.name ?? component.componentId,
        perRoundNew: Array.from({ length: component.roundsCompleted }, (_, i) => db.getRound(component.taskId, i + 1)?.newRiskCount ?? 0), stopReason: component.state,
        coverageGaps: [...db.getPendingWork(component.taskId, "discover"), ...db.getPendingWork(component.taskId, "trace"),
          ...(db.getDocument<string>(`${component.taskId}:error`) ? [db.getDocument<string>(`${component.taskId}:error`)!] : []),
          ...db.getPendingTraceRiskIds(component.taskId, component.roundsCompleted).map(id => `untraced:${id}`)] })),
      risks: db.listRisks(meta.runId).map(risk => ({ ...risk, status: "located", componentIds: risk.taskIds.map(id => components.find(component => component.taskId === id)?.componentId ?? id) })),
      findings: merged,
      usage: db.getDocument<RunUsage>(`${meta.runId}:usage`),
      coverage: { searchedFunctions: new Set(rows.map(row => object(row.args).functionEntityKey).filter(Boolean)).size,
        totalFunctions: null, truncated: gaps.size > 0 || components.some(component => component.state !== "converged"), gaps: [...gaps] } };
  }

  async close(): Promise<void> {
    for (const active of this.#active.values()) active.controller.abort();
    await Promise.allSettled([...this.#active.values()].map(active => active.done));
    await Promise.allSettled([...this.#deleting.values()]);
    for (const db of this.#databases.values()) (await db).close();
    this.#databases.clear();
  }

  #error(error: unknown): string {
    let message = error instanceof Error ? error.message : String(error);
    for (const secret of this.#secrets) message = message.split(secret).join("[redacted]");
    return cleanError(message);
  }
  #safeError(error: unknown): Error {
    return error instanceof PluginError ? new PluginError(error.code, this.#error(error), { retryable: error.retryable }) : new Error(this.#error(error));
  }
}

function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new PluginError("INVALID_ARGUMENT", `${name}应在 ${min}–${max} 之间`);
  return value;
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }
function parseAgentJson(value: string | undefined): Record<string, unknown> {
  const wrapper = JSON.parse(value ?? "{}");
  return object(JSON.parse(String(wrapper.text ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")));
}
function cleanError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/(?:sk-|key-)[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/(bearer\s+)[^\s,;]+/gi, "$1[redacted]").slice(0, 1500);
}
