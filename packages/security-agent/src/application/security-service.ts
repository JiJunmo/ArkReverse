import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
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
import { openCheckpointStore } from "../agents/checkpoint-factory.js";
import { JsonRoundAgent } from "../agents/json-round-agent.js";
import { AgentRunner, createDeepAgentInvoker } from "../runtime/agent-runner.js";
import { DatabaseOutputStore } from "../runtime/output-store.js";
import { UsageAccounting, type RunUsage } from "../runtime/usage-accounting.js";
import { SessionRegistry } from "../runtime/session-registry.js";
import { PROMPT_VERSION, promptText } from "../runtime/prompts.js";
import { createRun } from "./create-run.js";
import { coordinateRun, type RunAnalysis } from "./run-coordinator.js";
import { mergeFindings } from "./merge-service.js";
import { renderReport, type ReportFinding, type ReportInput, type RenderedReport } from "./report-service.js";
import type { ComponentRoundAgent } from "./component-loop.js";
import type { AnalysisFinding, AnalysisTrace } from "../domain/analysis-result.js";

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
    if (method === "runs.list") return { runs: db.listRuns().map(run => ({ ...run,
      state: this.#state(run.runId, run.state), model: db.getDocument<RunMetadata>(run.runId)?.profile.modelId,
      error: db.getDocument<string>(`${run.runId}:error`) ?? null,
      canResume: run.snapshotId === context.snapshotId && !this.#active.has(run.runId) && run.state !== "completed" })) };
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
    const run = db.getRun(runId), metadata = db.getDocument<RunMetadata>(runId);
    if (!run || !metadata) throw new PluginError("INVALID_ARGUMENT", "分析记录不存在于当前项目");
    if (method === "runs.cancel") {
      const active = this.#active.get(runId);
      active?.controller.abort();
      if (active) await active.done;
      return { cancelled: true };
    }
    if (method === "runs.resume") {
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
      components: db.listComponents(runId).map(component => ({ ...component, name: metadata.components.find(item => item.componentId === component.componentId)?.name,
        error: db.getDocument<string>(`${component.taskId}:error`) ?? (["partial", "failed"].includes(component.state) ? db.latestAttemptError(component.taskId) : null),
        progress: db.getDocument(`${component.taskId}:progress`) ?? null,
        rounds: Array.from({ length: component.roundsCompleted }, (_, i) => db.getRound(component.taskId, i + 1)),
        pendingWork: [...db.getPendingWork(component.taskId, "discover"), ...db.getPendingWork(component.taskId, "trace")],
        ...db.listAnalysis(component.taskId) })),
      risks: db.listRisks(runId).map(risk => ({ ...risk, ...db.getDocument<{ displayName: string; logicalPath: string }>(`${runId}:function:${risk.functionEntityKey}`) })),
      usage: db.getDocument<RunUsage>(`${runId}:usage`) ?? null,
      error: db.getDocument<string>(`${runId}:error`) ?? null,
      reportReady: db.getDocument(`${runId}:report`) !== undefined,
      groups: db.getDocument(`${runId}:groups`) ?? [], verification: db.getDocument(`${runId}:verification`) ?? [],
      evidence: db.evidenceSummary(runId).map(({ args, ...item }) => ({ ...item, args })) };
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
    const model = await this.#model({ ...profile, maxOutputTokens: Math.min(profile.maxOutputTokens, 128) });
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
    const model = await this.#model(profile).catch(error => { checkpoints.close(); throw error; });
    const makeAgent = (taskId: string, entry?: ExposedComponent, componentTaskId = taskId) => {
      const usage = accounting.forAgent(taskId, entry ? "component" : "verifier", componentTaskId);
      const tools = new AnalysisTools({ port: this.#port, database: db, context, runId, taskId, signal, ...(entry ? { componentName: entry.name } : {}) });
      const sdk = createSecurityAgent({ model, tools: tools.tools(), checkpointer: checkpoints.saver, budget: usage, maxOutputTokens: profile.maxOutputTokens,
        systemPrompt: promptText("system") + "\n\n"
          + (entry ? `Your assigned component and source candidates: ${JSON.stringify(entry)}` : "Independently review the supplied findings.") });
      const runner = new AgentRunner({ database: db, invoker: createDeepAgentInvoker(sdk), outputs, payloadLoader: async ref => {
        const value = await outputs.get(ref); if (value === undefined) throw new PluginError("STORAGE_UNAVAILABLE", "Phase payload is missing"); return value;
      }, recursionLimit: 80 });
      return { tools, runner };
    };
    try {
      const result = await coordinateRun({ database: db, runId, snapshotId: metadata.snapshotId, runConfigHash: metadata.configHash,
        tasks: db.listComponents(runId).map(component => ({ taskId: component.taskId, componentId: component.componentId })),
        limits: { maxRounds: metadata.maxRounds, emptyRoundsToStop: 2, maxAttemptsPerRound: 3 }, concurrency: metadata.concurrency, signal,
        agentFor: task => {
          const entry = metadata.components.find(component => component.componentId === task.componentId)!;
          const { tools, runner } = makeAgent(task.taskId, entry);
          const roundAgent = new JsonRoundAgent({ runner, outputs, registry,
            phaseContext: input => {
              const ids = new Set("riskIds" in input ? input.riskIds : input.knownRiskIds);
              return { entry, risks: db.listRisks(runId).filter(risk => ids.has(risk.riskId)).map(({ taskIds: _links, ...risk }) => risk) };
            },
            identity: { snapshotId: metadata.snapshotId, modelProfileRevision: `${profile.id}:${profile.revision}`, promptVersion: PROMPT_VERSION } });
          const agent: ComponentRoundAgent = {
            discover: async input => {
              await this.#assertAttached(context, runId, signal);
              const stepKey = `${runId}:${task.taskId}:r${input.roundNo}:discover:b1`;
              db.setComponentState(task.taskId, "discovering"); tools.begin("discover", stepKey);
              const batch = await roundAgent.discover(input).catch(error => { throw this.#safeError(error); });
              await this.#assertAttached(context, runId, signal);
              const hadSearch = db.getDocument<boolean>(`${stepKey}:searched`) === true;
              const candidates = [];
              for (const candidate of batch.candidates) {
                try { if (await tools.validateLocation(candidate)) candidates.push(candidate); else tools.observedGaps.add("invalid-risk-location"); }
                catch (error) { if (signal.aborted) throw error; tools.observedGaps.add("risk-location-not-verified"); }
              }
              const rejected = batch.candidates.length !== candidates.length;
              return { ...batch, candidates, validSearch: batch.validSearch && hadSearch && !rejected,
                pendingWork: [...new Set([...(batch.pendingWork ?? []), ...tools.pendingWork(),
                  ...(rejected ? ["Revisit risk candidates whose artifact/function/PC could not be verified"] : []),
                  ...(!hadSearch ? ["No tool search was performed; inspect the assigned component"] : [])])] };
            },
            trace: async input => {
              await this.#assertAttached(context, runId, signal);
              const stepKey = `${runId}:${task.taskId}:r${input.roundNo}:trace:b1`;
              db.setComponentState(task.taskId, "tracing"); tools.begin("trace", stepKey);
              if (!input.riskIds.length && !input.pendingWork?.length) return { candidates: [], completedRiskIds: [], traces: [], findings: [], validSearch: true, pendingWork: [] };
              const batch = await roundAgent.trace(input).catch(error => { throw this.#safeError(error); });
              await this.#assertAttached(context, runId, signal);
              const candidates = [];
              for (const candidate of batch.candidates) if (await tools.validateLocation(candidate)) candidates.push(candidate);
              const hadSearch = db.getDocument<boolean>(`${stepKey}:searched`) === true;
              const rejected = candidates.length !== batch.candidates.length;
              return { ...batch, candidates, validSearch: batch.validSearch && hadSearch && !rejected,
                pendingWork: [...new Set([...(batch.pendingWork ?? []), ...tools.pendingWork(),
                  ...(rejected ? ["Revisit unverified risk locations found during tracing"] : []),
                  ...(!hadSearch ? ["Trace requires reading original evidence"] : [])])] };
            },
          };
          return agent;
        },
        hooks: {
          correlate: analysis => {
            const findings = analysis.components.flatMap(component => component.findings);
            db.setDocument(`${runId}:groups`, mergeFindings(findings).groups);
          },
          verify: async analysis => {
            const verified: ReportFinding[] = db.getDocument<ReportFinding[]>(`${runId}:verification`) ?? [];
            for (const component of analysis.components) for (const finding of component.findings) {
              if (verified.some(item => item.findingId === finding.findingId)) continue;
              signal.throwIfAborted();
              await this.#assertAttached(context, runId, signal);
              const { tools, runner } = makeAgent(`${runId}:verify:${sha256Hex(finding.findingId).slice(0, 20)}`, undefined, component.taskId);
              const traces = component.traces.filter(trace => finding.traceIds.includes(trace.traceId));
              const taskId = `${runId}:verify:${sha256Hex(finding.findingId).slice(0, 20)}`;
              tools.begin("verify", taskId);
              const session = registry.ensure({ sessionKey: taskId, taskId, role: "verifier", snapshotId: metadata.snapshotId,
                modelProfileRevision: `${profile.id}:${profile.revision}`, promptVersion: PROMPT_VERSION });
              const payload = await outputs.put(JSON.stringify({ finding, traces,
                instruction: promptText("verifier") }), {});
              try {
                const result = await runner.execute({ stepKey: taskId, componentTaskId: taskId, snapshotId: metadata.snapshotId,
                  role: "verifier", phase: "verify", payloadRef: payload.ref }, { sessionId: session.sessionId, threadId: session.threadId, signal });
                const review = parseAgentJson(await outputs.get(result.outputRef ?? ""));
                const refs = Array.isArray(review.evidence) ? review.evidence : [];
                const realEvidence = refs.length > 0 && refs.every(value => {
                  const ref = object(value); return typeof ref.evidenceId === "string" && typeof ref.hash === "string" && db.evidence(runId, ref.evidenceId)?.hash === ref.hash;
                });
                const completeProof = traces.length > 0 && traces.every(trace => this.#hasEvidence(db, runId, trace.evidence)) && this.#hasEvidence(db, runId, finding.evidence);
                const reread = db.getDocument<boolean>(`${taskId}:searched`) === true;
                const hasReason = typeof review.reason === "string" && review.reason.trim() !== "";
                const status = reread && realEvidence && hasReason && review.status === "rejected" ? "rejected"
                  : reread && hasReason && review.status === "supported" && realEvidence && completeProof ? "supported-static" : "needs-evidence";
                verified.push({ ...finding, status, counterEvidence: [...finding.counterEvidence,
                  ...(!reread ? ["验证阶段未重新读取原始证据"] : []), String(review.reason ?? "验证未返回理由")] });
              } catch (error) {
                if (signal.aborted) throw error;
                verified.push({ ...finding, status: "needs-evidence", counterEvidence: [...finding.counterEvidence, this.#error(error)] });
              }
              db.setDocument(`${runId}:verification`, verified);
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
        { attachmentEpoch: context.attachmentEpoch, signal, timeoutMs: 15_000 }));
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
