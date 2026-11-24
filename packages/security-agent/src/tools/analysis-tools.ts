import { randomUUID } from "node:crypto";
import { tool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { PluginError, type EvidenceRef, type SecurityProjectContext, type ToolCoverage } from "@arkreverse/plugin-sdk";
import type { AnalysisToolPort } from "@arkreverse/plugin-sdk/node";
import type { StateDatabase } from "../storage/state-database.js";
import { digestOf, digest } from "../domain/identity.js";
import { RISK_DATA_ROLES, RISK_OPERATION_KINDS, riskFingerprint, riskIdFor, type RiskLocation } from "../domain/risk.js";
import type { AnalysisFinding, AnalysisTrace } from "../domain/analysis-result.js";
import { assertAnalysisToolAllowed, type AnalysisPhase } from "../runtime/phase-tool-policy.js";
import { presentToolData } from "./tool-presentation.js";
import { MEMORY_SECTIONS, type AnalysisMemory, type MemorySection } from "../context/analysis-memory.js";

const str = { type: "string" };
const num = { type: "integer", minimum: 0 };
const definitions = [
  ["arkreverse_get_app_info", "Read application manifest, exposed abilities and entry permissions.", {}, []],
  ["arkreverse_list_source_files", "Find source files by logical path substring. Returns compact pages of file IDs; follow nextCursor. Prefer query over enumerating the whole application.", { query: str, cursor: str, limit: num }, []],
  ["arkreverse_get_source_file", "Read a source file by fileId/sourceUnitKey or a unique exact logical path. A class entityKey is NOT a fileId. Source text uses character offset/limit; functionOffset pages the function directory.", { fileId: str, offset: num, limit: num, functionOffset: num }, ["fileId"]],
  ["arkreverse_get_function", "Read function source by functionEntityKey, with character offset/limit for long functions.", { functionEntityKey: str, offset: num, limit: num }, ["functionEntityKey"]],
  ["arkreverse_search", "Search index. Use returned fileId to open a source file; entityKey identifies the entity, including classes. Omit kind if unsure. Follow nextCursor.", { query: str, cursor: str, limit: num, kind: { type: "string", enum: ["function", "class", "string", "field", "module", "module-record", "literal-array", "binding"] }, mode: { type: "string", enum: ["exact", "prefix", "substring", "fulltext"] } }, ["query"]],
  ["arkreverse_find_references", "Find callers and callees for a function/entity. Bounded results may be incomplete.", { entityKey: str, limit: num, direction: { type: "string", enum: ["incoming", "outgoing", "both"] } }, ["entityKey"]],
  ["arkreverse_get_graph", "Read a bounded call graph. Check truncation; investigate omitted paths separately.", { entityKey: str, depth: num, maxNodes: num, direction: { type: "string", enum: ["incoming", "outgoing", "both"] } }, ["entityKey"]],
  ["arkreverse_get_disassembly", "Read instruction PCs and the actual artifactId of a function. Required to locate a risk exactly. Follow numeric nextCursor with offset.", { functionEntityKey: str, offset: num, limit: num }, ["functionEntityKey"]],
  ["arkreverse_list_resources", "Search application resources; follow the opaque cursor.", { query: str, cursor: str, limit: num, type: str }, []],
  ["arkreverse_read_resource", "Read a bounded raw package file as base64 by its fileId.", { fileId: str, maxBytes: num }, ["fileId"]],
] as const;

const CURSOR_CONTINUATION_TOOLS = new Set([
  "arkreverse_search",
  "arkreverse_list_source_files",
  "arkreverse_list_resources",
]);

function sanitizeEvidenceData(tool: string, data: unknown): unknown {
  if (data === null || typeof data !== "object" || Array.isArray(data)) return data;
  const clone: Record<string, unknown> = { ...(data as Record<string, unknown>) };
  if (tool === "arkreverse_get_function") {
    delete clone.navigation;
  } else if (tool === "arkreverse_get_source_file") {
    delete clone.navigation;
    if ("origins" in clone && JSON.stringify(clone.origins).length > 65_536) {
      delete clone.origins;
      clone.originsOmitted = true;
    }
    if ("symbols" in clone && JSON.stringify(clone.symbols).length > 65_536) {
      delete clone.symbols;
      clone.symbolsOmitted = true;
    }
  }
  return clone;
}

function clipDisassemblyPayload(data: unknown): { clippedData: unknown; clipped: boolean } {
  const rawText = JSON.stringify(data);
  if (rawText.length <= 16_000) return { clippedData: data, clipped: false };
  if (data === null || typeof data !== "object" || Array.isArray(data)) return { clippedData: data, clipped: false };
  const record = data as Record<string, unknown>;
  if (!Array.isArray(record.instructions) || record.instructions.length === 0) return { clippedData: data, clipped: false };
  const all = record.instructions;
  let lo = 1;
  let hi = all.length;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = { ...record, instructions: all.slice(0, mid) };
    if (JSON.stringify(candidate).length <= 14_500) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return {
    clipped: true,
    clippedData: {
      ...record,
      instructions: all.slice(0, best),
      returnedInstructions: best,
      totalInstructions: all.length,
      clipHint: "Use a smaller limit or higher offset to inspect remaining instructions.",
    },
  };
}

export class AnalysisTools {
  phase: AnalysisPhase = "discover";
  roundNo = 1;
  successfulQueries = 0;
  stepKey: string | undefined;
  assignedRiskIds: ReadonlySet<string> | undefined;
  readonly #pending: Record<string, { tool: string; args: unknown; coverage: ToolCoverage }>;
  readonly #rawCache = new Map<string, { data: unknown; coverage: ToolCoverage }>();
  readonly #evidenceCache = new Map<string, EvidenceRef>();
  #stepToolCalls = 0;
  #stepDisassemblyCalls = 0;
  readonly #seenViewCalls = new Map<string, number>();
  readonly observedGaps = new Set<string>();
  constructor(readonly options: { port: AnalysisToolPort; database: StateDatabase; context: SecurityProjectContext;
    runId: string; taskId: string; signal: AbortSignal; componentName?: string; memory?: AnalysisMemory;
    onCrossComponentLead?: (lead: { readonly targetComponentName?: string; readonly resourceKey: string;
      readonly readWrite: "read" | "write" | "read-write"; readonly conditions: readonly string[];
      readonly evidenceIds: readonly string[] }) => { readonly eventId: string; readonly queued: boolean; readonly targetTaskIds: readonly string[] };
    onVerificationVerdict?: (verdict: { readonly status: "supported" | "rejected" | "needs-evidence";
      readonly reason: string; readonly evidence: readonly EvidenceRef[] }) => { readonly persisted: boolean; readonly status: string } }) {
    this.#pending = options.database.getDocument(`${options.taskId}:query-continuations`) ?? {};
  }

  begin(phase: AnalysisPhase, stepKey?: string, roundNo?: number, assignedRiskIds?: readonly string[]): void {
    this.phase = phase;
    this.successfulQueries = 0;
    this.stepKey = stepKey;
    if (roundNo !== undefined) this.roundNo = roundNo;
    this.assignedRiskIds = assignedRiskIds ? new Set(assignedRiskIds) : undefined;
    this.#stepToolCalls = 0;
    this.#stepDisassemblyCalls = 0;
    this.#seenViewCalls.clear();
  }

  #buildNudge(toolName: string, repeatCount: number): string | undefined {
    if (repeatCount >= 2) {
      return "Duplicate tool call: you already read this exact view in this step. Reuse prior evidence or move on.";
    }
    if (this.phase === "discover") {
      const stagedCount = this.options.database.getStagedRiskIds(this.options.taskId, this.roundNo).length;
      if (toolName === "arkreverse_get_disassembly" && stagedCount === 0 && this.#stepDisassemblyCalls >= 3) {
        return `You have inspected disassembly ${this.#stepDisassemblyCalls} times in this discover batch with 0 risks recorded. Call security_record_risk immediately for any entry-reachable sensitive/state-changing/IPC/WebView/file/network PC; guard/bypass verification belongs to the trace phase.`;
      }
      if (this.#stepToolCalls >= 25 && this.#stepToolCalls % 10 === 5) {
        return `${this.#stepToolCalls} tool calls in this discover batch (${stagedCount} risks recorded). Record remaining located risks via security_record_risk and return your discover JSON promptly so tracing can begin.`;
      }
    } else if (this.phase === "trace" && this.#stepToolCalls >= 25 && this.#stepToolCalls % 10 === 5) {
      const live = this.stepKey ? this.options.database.getStepAnalysis(this.stepKey) : { traces: [], findings: [], tracedRiskIds: [] };
      return `${this.#stepToolCalls} tool calls in this trace batch (${live.traces.length} traces, ${live.findings.length} findings recorded). Call security_record_trace / security_record_finding as each risk resolves and return your trace JSON promptly.`;
    }
    return undefined;
  }

  #persistStagedRisk(candidate: RiskLocation): { readonly riskId: string; readonly alreadyKnown: boolean; readonly totalStagedInRound: number } {
    const fingerprint = riskFingerprint(candidate);
    const riskId = riskIdFor(fingerprint);
    const known = new Set([
      ...this.options.database.getComponentRiskIds(this.options.taskId),
      ...this.options.database.getStagedRiskIds(this.options.taskId, this.roundNo),
    ]);
    const alreadyKnown = known.has(riskId);
    this.options.database.stageRisk({
      runId: this.options.runId,
      taskId: this.options.taskId,
      roundNo: this.roundNo,
      riskId,
      fingerprint,
      artifactId: candidate.artifactId,
      functionEntityKey: candidate.functionEntityKey,
      pc: candidate.pc,
      operationKind: candidate.operationKind,
      dataRole: candidate.dataRole,
    });
    const totalStagedInRound = this.options.database.getStagedRiskIds(this.options.taskId, this.roundNo).length;
    return { riskId, alreadyKnown, totalStagedInRound };
  }
  #progress(tool: string, status: "reading" | "complete" | "error"): void {
    const key = `${this.options.taskId}:progress`;
    const previous = this.options.database.getDocument<{ toolCalls: number }>(key);
    this.options.database.setDocument(key, { toolCalls: (previous?.toolCalls ?? 0) + (status === "reading" ? 1 : 0),
      lastTool: tool, status, phase: this.phase, updatedAt: new Date().toISOString() });
  }
  #searched(tool: string): void {
    if (!["arkreverse_get_source_file", "arkreverse_get_function", "arkreverse_get_disassembly", "arkreverse_search",
      "arkreverse_find_references", "arkreverse_get_graph", "arkreverse_read_resource"].includes(tool)) return;
    this.successfulQueries++;
    this.options.memory?.noteEvidenceRead(tool);
    if (this.stepKey) this.options.database.setDocument(`${this.stepKey}:searched`, true);
  }
  pendingWork(): string[] { return [...(this.options.memory?.recoveryWork() ?? []), ...Object.values(this.#pending).map(item => `Continue ${item.tool} ${JSON.stringify(item.args)}; nextCursor=${item.coverage.nextCursor ?? "none"}; gaps=${item.coverage.gaps.join(",")}`)]; }

  tools() {
    const tools: StructuredToolInterface[] = definitions.map(([name, description, properties, required]) => tool(async (args: unknown) => {
      const viewArgs = args as Record<string, unknown>, hostArgs = { ...viewArgs };
      if (name === "arkreverse_list_source_files" && viewArgs.query === undefined && this.options.componentName) hostArgs.query = this.options.componentName;
      if (name === "arkreverse_get_source_file" || name === "arkreverse_get_function") { delete hostArgs.offset; delete hostArgs.limit; delete hostArgs.functionOffset; }
      if (name === "arkreverse_get_disassembly") hostArgs.limit = Math.min(Number(hostArgs.limit ?? 120), 240);
      this.#stepToolCalls++;
      if (name === "arkreverse_get_disassembly") this.#stepDisassemblyCalls++;
      const viewKey = `${name}:${JSON.stringify(viewArgs)}`;
      const repeatCount = (this.#seenViewCalls.get(viewKey) ?? 0) + 1;
      this.#seenViewCalls.set(viewKey, repeatCount);
      let result: Awaited<ReturnType<AnalysisTools["query"]>>;
      try { result = await this.query(name, hostArgs); }
      catch (error) {
        if (!(error instanceof PluginError) || ["CANCELLED", "PROJECT_DETACHED", "SNAPSHOT_CHANGED", "BUDGET_EXHAUSTED", "STORAGE_UNAVAILABLE", "TIMEOUT", "PLUGIN_CRASHED"].includes(error.code)) throw error;
        return JSON.stringify({ error: { code: error.code, message: error.message },
          guidance: "Correct the tool arguments. Resolve fileId using arkreverse_list_source_files(query=logicalPath) or the search result fileId; never substitute a class entityKey. No evidence was obtained by this call." });
      }
      const data = presentToolData(name, result.data, viewArgs, this.options.componentName);
      const note = this.#buildNudge(name, repeatCount);
      if (name === "arkreverse_get_disassembly") {
        const { clippedData, clipped } = clipDisassemblyPayload(data);
        return JSON.stringify({
          evidence: [result.evidence],
          coverage: result.coverage,
          data: clippedData,
          ...(clipped ? { clipped: true } : {}),
          ...(note ? { note } : {}),
        });
      }
      const text = JSON.stringify(data);
      return JSON.stringify({ evidence: [result.evidence], coverage: result.coverage,
        ...(text.length > 16_000 ? { preview: text.slice(0, 16_000), clipped: true,
          readMore: { tool: "security_read_evidence", evidenceId: result.evidence.evidenceId, offset: 0 } } : { data }),
        ...(note ? { note } : {}) });
    }, { name, description, schema: { type: "object", properties, required: [...required], additionalProperties: false } }));
    if (this.options.memory) tools.push(tool(async (args: unknown) => {
      const { section, offset, limit, id } = args as { section: MemorySection; offset?: number; limit?: number; id?: string };
      return JSON.stringify(this.options.memory!.read(section, offset, limit, id));
    }, { name: "security_read_analysis_memory",
      description: "Read this assigned component's durable risks, traces, counter-evidence, pending work, coverage and versioned summaries. Page with offset; use id for an exact risk/trace/finding. Does not count as a new source search.",
      schema: { type: "object", properties: { section: { type: "string", enum: [...MEMORY_SECTIONS] }, offset: num, limit: num, id: str },
        required: ["section"], additionalProperties: false } }));
    if (this.options.memory) tools.push(tool(async (args: unknown) => {
      if (this.phase !== "discover" && this.phase !== "trace") {
        throw new PluginError("CAPABILITY_DENIED", `Recording risks is only allowed during discover/trace, not ${this.phase}`);
      }
      const raw = args as {
        artifactId: string;
        functionEntityKey: string;
        pc: number;
        operationKind: string;
        dataRole: string;
        summary?: string;
        evidenceIds?: readonly string[];
      };
      if (!(RISK_OPERATION_KINDS as readonly string[]).includes(raw.operationKind)
        || !(RISK_DATA_ROLES as readonly string[]).includes(raw.dataRole)) {
        return JSON.stringify({ recorded: false, reason: "Invalid operationKind or dataRole" });
      }
      const candidate: RiskLocation = {
        snapshotId: this.options.context.snapshotId,
        artifactId: raw.artifactId,
        functionEntityKey: raw.functionEntityKey,
        pc: raw.pc,
        operationKind: raw.operationKind as RiskLocation["operationKind"],
        dataRole: raw.dataRole as RiskLocation["dataRole"],
      };
      try {
        if (!(await this.validateLocation(candidate))) {
          this.observedGaps.add("invalid-risk-location");
          return JSON.stringify({ recorded: false, reason: "artifactId/functionEntityKey/pc could not be verified in disassembly" });
        }
      } catch (error) {
        if (this.options.signal.aborted) throw error;
        this.observedGaps.add("risk-location-not-verified");
        return JSON.stringify({ recorded: false, reason: "Failed to verify disassembly location" });
      }
      const persisted = this.#persistStagedRisk(candidate);
      this.options.memory!.stageProgress({
        candidates: [candidate],
        ...(raw.summary && raw.evidenceIds?.length ? { notes: [{ claim: raw.summary, evidenceIds: raw.evidenceIds, scope: persisted.riskId }] } : {}),
      });
      return JSON.stringify({ recorded: true, ...persisted });
    }, { name: "security_record_risk",
      description: "Immediately verify and persist a discovered risk location (artifactId, functionEntityKey, pc, operationKind, dataRole) directly into the SQLite risk_sites table so it is visible in the UI and survives context compaction. Call this as soon as you pinpoint a concrete risk site.",
      schema: {
        type: "object",
        properties: {
          artifactId: str,
          functionEntityKey: str,
          pc: num,
          operationKind: { type: "string", enum: [...RISK_OPERATION_KINDS] },
          dataRole: { type: "string", enum: [...RISK_DATA_ROLES] },
          summary: str,
          evidenceIds: { type: "array", items: str },
        },
        required: ["artifactId", "functionEntityKey", "pc", "operationKind", "dataRole"],
        additionalProperties: false,
      } }));
    if (this.options.memory) tools.push(tool(async (args: unknown) => {
      if (this.phase !== "trace") {
        return JSON.stringify({ recorded: false, reason: `Recording traces is only allowed during trace, not ${this.phase}. During discover, call security_record_risk and return your discover JSON to proceed to trace.` });
      }
      const raw = args as {
        traceId: string;
        riskIds: readonly string[];
        steps: readonly { artifactId: string; functionEntityKey: string; pc: number; description: string }[];
        conclusion: string;
        evidence: readonly EvidenceRef[];
        counterEvidence?: readonly string[];
        completedRiskIds?: readonly string[];
      };
      const validEvidence = (raw.evidence ?? []).filter(ref =>
        typeof ref?.evidenceId === "string" && typeof ref?.hash === "string"
        && this.options.database.evidence(this.options.runId, ref.evidenceId)?.hash === ref.hash);
      if (validEvidence.length === 0) {
        return JSON.stringify({ recorded: false, reason: "Trace requires at least one valid {evidenceId, hash} returned by tools in this run" });
      }
      const trace: AnalysisTrace = {
        traceId: raw.traceId,
        riskIds: [...raw.riskIds],
        steps: raw.steps.map(s => ({ artifactId: s.artifactId, functionEntityKey: s.functionEntityKey, pc: s.pc, description: s.description })),
        conclusion: raw.conclusion,
        evidence: validEvidence,
        counterEvidence: [...(raw.counterEvidence ?? [])],
      };
      const stepKey = this.stepKey ?? `${this.options.runId}:${this.options.taskId}:r${this.roundNo}:trace:live`;
      const acceptedCompletedRiskIds = (raw.completedRiskIds ?? []).filter(id =>
        !this.assignedRiskIds || this.assignedRiskIds.has(id));
      const ignoredCompletedRiskIds = (raw.completedRiskIds ?? []).filter(id =>
        this.assignedRiskIds !== undefined && !this.assignedRiskIds.has(id));
      const result = this.options.database.recordLiveTrace({
        stepKey,
        taskId: this.options.taskId,
        trace,
        ...(acceptedCompletedRiskIds.length ? { completedRiskIds: acceptedCompletedRiskIds } : {}),
      });
      return JSON.stringify({
        recorded: true,
        traceId: trace.traceId,
        ...result,
        completedRiskIds: acceptedCompletedRiskIds,
        ...(ignoredCompletedRiskIds.length ? { ignoredCompletedRiskIds } : {}),
      });
    }, { name: "security_record_trace",
      description: "Immediately persist a completed call/data-flow trace (and optionally mark its resolved completedRiskIds) directly into SQLite phase_analysis/traced_risks so it is visible in the UI and survives compaction.",
      schema: {
        type: "object",
        properties: {
          traceId: str,
          riskIds: { type: "array", items: str },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: { artifactId: str, functionEntityKey: str, pc: num, description: str },
              required: ["artifactId", "functionEntityKey", "pc", "description"],
              additionalProperties: false,
            },
          },
          conclusion: str,
          evidence: {
            type: "array",
            items: { type: "object", properties: { evidenceId: str, hash: str }, required: ["evidenceId", "hash"], additionalProperties: false },
          },
          counterEvidence: { type: "array", items: str },
          completedRiskIds: { type: "array", items: str },
        },
        required: ["traceId", "riskIds", "steps", "conclusion", "evidence"],
        additionalProperties: false,
      } }));
    if (this.options.memory) tools.push(tool(async (args: unknown) => {
      if (this.phase !== "trace") {
        return JSON.stringify({ recorded: false, reason: `Recording findings is only allowed during trace, not ${this.phase}. During discover, call security_record_risk and return your discover JSON to proceed to trace.` });
      }
      const raw = args as {
        findingId: string;
        title: string;
        attackerVector?: string;
        taintedSource?: string;
        sinkOperation?: string;
        securityEffect?: string;
        exploitScenario?: string;
        rootCauseLocation: string;
        missingControl: string;
        impactBoundary: string;
        rootCause: string;
        impact: string;
        preconditions?: readonly string[];
        traceIds: readonly string[];
        evidence: readonly EvidenceRef[];
        counterEvidence?: readonly string[];
      };
      const validEvidence = (raw.evidence ?? []).filter(ref =>
        typeof ref?.evidenceId === "string" && typeof ref?.hash === "string"
        && this.options.database.evidence(this.options.runId, ref.evidenceId)?.hash === ref.hash);
      if (validEvidence.length === 0) {
        return JSON.stringify({ recorded: false, reason: "Finding requires at least one valid {evidenceId, hash} returned by tools in this run" });
      }
      const finding: AnalysisFinding = {
        findingId: raw.findingId,
        title: raw.title,
        status: "candidate",
        ...(raw.attackerVector ? { attackerVector: raw.attackerVector } : {}),
        ...(raw.taintedSource ? { taintedSource: raw.taintedSource } : {}),
        ...(raw.sinkOperation ? { sinkOperation: raw.sinkOperation } : {}),
        ...(raw.securityEffect ? { securityEffect: raw.securityEffect } : {}),
        ...(raw.exploitScenario ? { exploitScenario: raw.exploitScenario } : {}),
        rootCauseLocation: raw.rootCauseLocation,
        missingControl: raw.missingControl,
        impactBoundary: raw.impactBoundary,
        rootCause: raw.rootCause,
        impact: raw.impact,
        preconditions: [...(raw.preconditions ?? [])],
        traceIds: [...raw.traceIds],
        evidence: validEvidence,
        counterEvidence: [...(raw.counterEvidence ?? [])],
      };
      const stepKey = this.stepKey ?? `${this.options.runId}:${this.options.taskId}:r${this.roundNo}:trace:live`;
      const result = this.options.database.recordLiveFinding({ stepKey, taskId: this.options.taskId, finding });
      return JSON.stringify({ recorded: true, findingId: finding.findingId, ...result });
    }, { name: "security_record_finding",
      description: "Immediately persist an externally-exploitable candidate vulnerability finding directly into SQLite phase_analysis so it is visible in the UI and survives compaction.",
      schema: {
        type: "object",
        properties: {
          findingId: str,
          title: str,
          attackerVector: { type: "string", enum: ["malicious-app", "malicious-webpage", "untrusted-h5-js", "ipc-caller", "other"] },
          taintedSource: str,
          sinkOperation: str,
          securityEffect: { type: "string", enum: ["sensitive-data-leak", "privileged-action-execution", "arbitrary-file-access", "intent-redirection", "arbitrary-js-execution", "other"] },
          exploitScenario: str,
          rootCauseLocation: str,
          missingControl: str,
          impactBoundary: str,
          rootCause: str,
          impact: str,
          preconditions: { type: "array", items: str },
          traceIds: { type: "array", items: str },
          evidence: {
            type: "array",
            items: { type: "object", properties: { evidenceId: str, hash: str }, required: ["evidenceId", "hash"], additionalProperties: false },
          },
          counterEvidence: { type: "array", items: str },
        },
        required: ["findingId", "title", "rootCauseLocation", "missingControl", "impactBoundary", "rootCause", "impact", "traceIds", "evidence"],
        additionalProperties: false,
      } }));
    if (this.options.onVerificationVerdict) tools.push(tool(async (args: unknown) => {
      if (this.phase !== "verify") {
        throw new PluginError("CAPABILITY_DENIED", `Recording verification verdicts is only allowed during verify, not ${this.phase}`);
      }
      const raw = args as { status: "supported" | "rejected" | "needs-evidence"; reason: string; evidence: readonly EvidenceRef[] };
      const validEvidence = (raw.evidence ?? []).filter(ref =>
        typeof ref?.evidenceId === "string" && typeof ref?.hash === "string"
        && this.options.database.evidence(this.options.runId, ref.evidenceId)?.hash === ref.hash);
      if (validEvidence.length === 0) {
        return JSON.stringify({ persisted: false, reason: "Verification requires at least one valid {evidenceId, hash} from re-read evidence" });
      }
      const res = this.options.onVerificationVerdict!({ status: raw.status, reason: raw.reason, evidence: validEvidence });
      return JSON.stringify(res);
    }, { name: "security_record_verification",
      description: "Immediately persist the independent verification verdict for the assigned finding into SQLite after re-reading original evidence.",
      schema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["supported", "rejected", "needs-evidence"] },
          reason: str,
          evidence: {
            type: "array",
            items: { type: "object", properties: { evidenceId: str, hash: str }, required: ["evidenceId", "hash"], additionalProperties: false },
          },
        },
        required: ["status", "reason", "evidence"],
        additionalProperties: false,
      } }));
    if (this.options.memory) tools.push(tool(async (args: unknown) => {
      if (this.phase !== "discover" && this.phase !== "trace") {
        throw new PluginError("CAPABILITY_DENIED", `Staging progress is only allowed during discover/trace, not ${this.phase}`);
      }
      const input = args as {
        candidates?: readonly { artifactId: string; functionEntityKey: string; pc: number; operationKind: string; dataRole: string }[];
        notes?: readonly { claim: string; evidenceIds: readonly string[]; scope?: string }[];
        completedTargets?: readonly string[];
        pendingWork?: readonly string[];
      };
      const stagedCandidates: RiskLocation[] = [];
      let rejectedCandidates = 0;
      for (const raw of input.candidates ?? []) {
        if (!(RISK_OPERATION_KINDS as readonly string[]).includes(raw.operationKind)
          || !(RISK_DATA_ROLES as readonly string[]).includes(raw.dataRole)) {
          rejectedCandidates++;
          continue;
        }
        const candidate: RiskLocation = {
          snapshotId: this.options.context.snapshotId,
          artifactId: raw.artifactId,
          functionEntityKey: raw.functionEntityKey,
          pc: raw.pc,
          operationKind: raw.operationKind as RiskLocation["operationKind"],
          dataRole: raw.dataRole as RiskLocation["dataRole"],
        };
        try {
          if (await this.validateLocation(candidate)) {
            this.#persistStagedRisk(candidate);
            stagedCandidates.push(candidate);
          } else rejectedCandidates++;
        } catch (error) {
          if (this.options.signal.aborted) throw error;
          rejectedCandidates++;
        }
      }
      const counts = this.options.memory!.stageProgress({
        candidates: stagedCandidates,
        ...(input.notes ? { notes: input.notes } : {}),
        ...(input.completedTargets ? { completedTargets: input.completedTargets } : {}),
        ...(input.pendingWork ? { pendingWork: input.pendingWork } : {}),
      });
      return JSON.stringify({
        stagedThisCall: stagedCandidates.length,
        rejectedCandidates,
        ...counts,
      });
    }, { name: "security_stage_progress",
      description: "Persist verified risk candidates, intermediate findings/notes (with evidenceIds), completed targets, and remaining pendingWork into SQLite immediately so progress survives context compaction and avoids re-reading.",
      schema: {
        type: "object",
        properties: {
          candidates: {
            type: "array",
            items: {
              type: "object",
              properties: {
                artifactId: str,
                functionEntityKey: str,
                pc: num,
                operationKind: { type: "string", enum: [...RISK_OPERATION_KINDS] },
                dataRole: { type: "string", enum: [...RISK_DATA_ROLES] },
              },
              required: ["artifactId", "functionEntityKey", "pc", "operationKind", "dataRole"],
              additionalProperties: false,
            },
          },
          notes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                claim: str,
                evidenceIds: { type: "array", items: str },
                scope: str,
              },
              required: ["claim", "evidenceIds"],
              additionalProperties: false,
            },
          },
          completedTargets: { type: "array", items: str },
          pendingWork: { type: "array", items: str },
        },
        additionalProperties: false,
      } }));
    if (this.options.onCrossComponentLead) tools.push(tool(async (args: unknown) => {
      if (this.phase !== "discover" && this.phase !== "trace") {
        throw new PluginError("CAPABILITY_DENIED", `Cross-component leads can only be emitted during discover/trace, not ${this.phase}`);
      }
      const input = args as { targetComponentName?: string; resourceKey: string; readWrite: "read" | "write" | "read-write";
        conditions?: readonly string[]; evidenceIds?: readonly string[] };
      return JSON.stringify(this.options.onCrossComponentLead!({
        ...(input.targetComponentName ? { targetComponentName: input.targetComponentName } : {}),
        resourceKey: input.resourceKey,
        readWrite: input.readWrite,
        conditions: input.conditions ?? [],
        evidenceIds: input.evidenceIds ?? [],
      }));
    }, { name: "security_emit_cross_component_lead",
      description: "Emit a cross-component data/IPC lead when this component reads, writes, or invokes a shared resource or another exposed component. Only use when supported by evidence.",
      schema: { type: "object", properties: {
        targetComponentName: str,
        resourceKey: str,
        readWrite: { type: "string", enum: ["read", "write", "read-write"] },
        conditions: { type: "array", items: str },
        evidenceIds: { type: "array", items: str },
      }, required: ["resourceKey", "readWrite"], additionalProperties: false } }));
    tools.push(tool(async (args: unknown) => {
      const input = args as { evidenceId: string; offset?: number; limit?: number };
      const record = this.options.database.evidence(this.options.runId, input.evidenceId);
      if (!record) throw new PluginError("INVALID_ARGUMENT", "Evidence does not exist in this run");
      this.#searched(record.tool);
      const offset = Math.max(0, input.offset ?? 0), limit = Math.max(1, Math.min(input.limit ?? 6_000, 12_000));
      return JSON.stringify({ evidence: { evidenceId: record.evidenceId, hash: record.hash }, text: record.content.slice(offset, offset + limit),
        nextOffset: offset + limit < record.content.length ? offset + limit : null, total: record.content.length, coverage: record.coverage });
    }, { name: "security_read_evidence", description: "Read original, immutable tool evidence in UTF-16 character ranges. Use this for clipped results or independent verification.",
      schema: { type: "object", properties: { evidenceId: str, offset: num, limit: num }, required: ["evidenceId"], additionalProperties: false } }));
    return tools;
  }

  async query(name: string, args: unknown, countSearch = true, persistEvidence = true): Promise<{ data: unknown; coverage: ToolCoverage; evidence: EvidenceRef }> {
    assertAnalysisToolAllowed(this.phase, name);
    const o = this.options;
    o.signal.throwIfAborted();
    const cacheKey = `${name}:${JSON.stringify(args)}`;
    let raw = this.#rawCache.get(cacheKey);
    if (!raw) {
      this.#progress(name, "reading");
      const envelope = await o.port.invoke(name, args, { ...o.context, requestId: randomUUID(), signal: o.signal })
        .catch(error => { this.#progress(name, "error"); throw error; });
      this.#progress(name, "complete");
      if (name === "arkreverse_get_disassembly") {
        const value = envelope.data as { functionEntityKey?: string; displayName?: string; logicalPath?: string };
        if (value.functionEntityKey && value.displayName) o.database.setDocument(`${o.runId}:function:${value.functionEntityKey}`, { displayName: value.displayName, logicalPath: value.logicalPath ?? "" });
      }
      raw = { data: envelope.data, coverage: envelope.coverage };
      this.#rawCache.set(cacheKey, raw);
    }
    let evidence = this.#evidenceCache.get(cacheKey);
    if (persistEvidence && !evidence) {
      const content = JSON.stringify(sanitizeEvidenceData(name, raw.data));
      const hash = digest(content);
      const evidenceId = `evidence:${digestOf({ runId: o.runId, taskId: o.taskId, tool: name, args, hash })}`;
      o.database.recordEvidence({ evidenceId, runId: o.runId, taskId: o.taskId, phase: this.phase, tool: name, args,
        hash, content, coverage: raw.coverage });
      evidence = { evidenceId, hash };
      this.#evidenceCache.set(cacheKey, evidence);
    }
    if (countSearch && CURSOR_CONTINUATION_TOOLS.has(name)) {
      const queryArgs = { ...(args as Record<string, unknown>) };
      delete queryArgs.cursor; delete queryArgs.offset; delete queryArgs.limit;
      const family = digestOf({ tool: name, args: queryArgs });
      if (raw.coverage.nextCursor === null) delete this.#pending[family];
      else this.#pending[family] = { tool: name, args, coverage: raw.coverage };
      o.database.setDocument(`${o.taskId}:query-continuations`, this.#pending);
    }
    if (countSearch) {
      this.#searched(name);
      const rawArgs = (args ?? {}) as Record<string, unknown>;
      const target = typeof rawArgs.functionEntityKey === "string" ? rawArgs.functionEntityKey
        : typeof rawArgs.fileId === "string" ? rawArgs.fileId
          : undefined;
      if (target && ["arkreverse_get_source_file", "arkreverse_get_function", "arkreverse_get_disassembly", "arkreverse_read_resource"].includes(name)) {
        const offset = typeof rawArgs.offset === "number" ? rawArgs.offset : undefined;
        o.memory?.recordVisitedTarget({ tool: name, target, ...(offset !== undefined ? { offset } : {}) });
      }
    }
    for (const gap of raw.coverage.gaps) this.observedGaps.add(gap);
    if (raw.coverage.truncated) this.observedGaps.add(`${name}:truncated`);
    return { data: raw.data, coverage: raw.coverage, evidence: evidence ?? { evidenceId: "", hash: "" } };
  }

  async validateLocation(location: RiskLocation): Promise<boolean> {
    // Reject hallucinated function/artifact/PC triples before they affect the risk ledger.
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const { data } = await this.query("arkreverse_get_disassembly", { functionEntityKey: location.functionEntityKey, offset, limit: 500 }, false, false);
      const value = data as { artifactId?: string; functionEntityKey?: string; instructions?: { pc?: number | string }[];
        page?: { hasMore?: boolean; offset: number; returned: number } };
      if (value.artifactId !== location.artifactId || value.functionEntityKey !== location.functionEntityKey) return false;
      if (value.instructions?.some(instruction => {
        const raw = instruction.pc;
        return (typeof raw === "number" || typeof raw === "string" && /^\d+$/.test(raw))
          && Number.isSafeInteger(Number(raw)) && Number(raw) === location.pc;
      })) return true;
      if (!value.page?.hasMore || value.page.returned === 0) return false;
      offset = value.page.offset + value.page.returned;
    }
    return false;
  }
}
