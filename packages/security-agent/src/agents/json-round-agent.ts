import { PluginError, SHA256_DIGEST_PATTERN, type EvidenceRef, type PhaseTask } from "@arkreverse/plugin-sdk";
import type { AgentPort } from "@arkreverse/plugin-sdk/node";
import type { ComponentRoundAgent, DiscoverBatchInput, DiscoverBatchResult, TraceBatchInput, TraceBatchResult } from "../application/component-loop.js";
import { RISK_DATA_ROLES, RISK_OPERATION_KINDS, type RiskLocation } from "../domain/risk.js";
import type { OutputStore } from "../runtime/output-store.js";
import type { SessionIdentity, SessionRegistry } from "../runtime/session-registry.js";
import type { AnalysisTrace, AnalysisFinding } from "../domain/analysis-result.js";
import { promptText } from "../runtime/prompts.js";

export interface JsonRoundAgentOptions {
  readonly runner: AgentPort;
  readonly registry: SessionRegistry;
  readonly outputs: OutputStore;
  readonly identity: SessionIdentity;
  readonly phaseContext?: (input: DiscoverBatchInput | TraceBatchInput) => unknown;
}

const DISCOVER_INSTRUCTIONS = promptText("discover");
const TRACE_INSTRUCTIONS = promptText("trace");

interface ModelRoundOutput {
  readonly candidates: readonly RiskLocation[];
  readonly validSearch: boolean;
  readonly pendingWork: readonly string[];
  readonly traces?: readonly AnalysisTrace[];
  readonly findings?: readonly AnalysisFinding[];
  readonly completedRiskIds?: readonly string[];
}

export class JsonRoundAgent implements ComponentRoundAgent {
  readonly #options: JsonRoundAgentOptions;

  constructor(options: JsonRoundAgentOptions) {
    this.#options = options;
  }

  async discover(input: DiscoverBatchInput): Promise<DiscoverBatchResult> {
    const result = await this.#run(input, "discover", {
      instruction: DISCOVER_INSTRUCTIONS,
      knownRiskIds: input.knownRiskIds.slice(0, 12),
      knownRiskCount: input.knownRiskIds.length,
      pendingWork: input.pendingWork.slice(0, 12),
      pendingWorkCount: input.pendingWork.length,
    });
    return { ...result, pendingWork: [...new Set([...result.pendingWork, ...input.pendingWork.slice(12)])] };
  }

  async trace(input: TraceBatchInput): Promise<TraceBatchResult> {
    const result = await this.#run(input, "trace", {
      instruction: TRACE_INSTRUCTIONS,
      riskIds: input.riskIds,
      batchNo: input.batchNo ?? 1,
      batchCount: input.batchCount ?? 1,
      pendingWork: (input.pendingWork ?? []).slice(0, 12),
      pendingWorkCount: input.pendingWork?.length ?? 0,
    });
    return { ...result, pendingWork: [...new Set([...result.pendingWork, ...(input.pendingWork ?? []).slice(12)])] };
  }

  async #run(
    input: DiscoverBatchInput | TraceBatchInput,
    phase: "discover" | "trace",
    task: Readonly<Record<string, unknown>>,
  ): Promise<ModelRoundOutput & { execution: { outputRef: string; checkpointRef?: string; startCheckpointRef?: string } }> {
    const session = this.#options.registry.ensure({
      ...this.#options.identity,
      sessionKey: `${input.taskId}:component`,
      taskId: input.taskId,
      role: "component",
    });
    const prompt = JSON.stringify({
      phase,
      taskId: input.taskId,
      roundNo: input.roundNo,
      snapshotId: input.snapshotId,
      ...(this.#options.phaseContext === undefined ? {} : { durableFacts: this.#options.phaseContext(input) }),
      ...task,
    });
    let payload = await this.#options.outputs.put(prompt, {
      kind: "phase-task",
      runId: input.runId,
      taskId: input.taskId,
      roundNo: input.roundNo,
      phase,
    });
    const batchNo = "batchNo" in input ? input.batchNo ?? 1 : 1;
    const baseStep = `${input.runId}:${input.taskId}:r${input.roundNo}:${phase}:b${batchNo}`;
    let repairError: string | undefined;
    for (let repair = 0; repair <= 2; repair++) {
      if (repair > 0) payload = await this.#options.outputs.put(JSON.stringify({ ...JSON.parse(prompt),
        correction: `The previous response failed validation: ${repairError}. Correct its JSON using the supplied schema and exact allowed enums. Keep evidence-backed locations and pending work. Return JSON only.` }),
        { kind: "phase-correction", runId: input.runId, taskId: input.taskId, repair });
      const phaseTask: PhaseTask = {
        stepKey: repair === 0 ? baseStep : `${baseStep}:repair:${repair}`,
        componentTaskId: input.taskId,
        snapshotId: input.snapshotId,
        role: "component",
        phase,
        payloadRef: payload.ref,
      };
      const result = await this.#options.runner.execute(phaseTask, {
        sessionId: session.sessionId,
        threadId: session.threadId,
        signal: input.signal ?? new AbortController().signal,
      });
      if (result.status === "interrupted" || input.signal?.aborted === true) {
        throw new PluginError("CANCELLED", `Agent was cancelled during ${phase}`);
      }
      if (result.status !== "complete" || result.outputRef === undefined) {
        throw new PluginError("PROVIDER_RATE_LIMIT", `Agent did not complete ${phase} for ${input.taskId}`, {
          details: { status: result.status },
        });
      }
      const stored = await this.#options.outputs.get(result.outputRef);
      if (stored === undefined) {
        throw new PluginError("STORAGE_UNAVAILABLE", `Agent output ${result.outputRef} is missing`);
      }
      if (result.checkpointRef !== undefined) this.#options.registry.setCheckpoint(session.sessionId, result.checkpointRef);
      let parsed: ModelRoundOutput;
      try { parsed = parseModelOutput(stored, input.snapshotId, phase); }
      catch (error) {
        if (!(error instanceof PluginError) || error.code !== "INVALID_ARGUMENT") throw error;
        repairError = error.message;
        if (repair < 2) continue;
        throw new PluginError("INVALID_ARGUMENT", `Agent JSON remains invalid after 2 correction turns: ${repairError}`, { retryable: false });
      }
      // Model-local IDs can collide across parallel component agents and rounds.
      const prefix = `${input.runId}:${input.taskId}:r${input.roundNo}:b${batchNo}:`;
      return { ...parsed,
        ...(parsed.traces === undefined ? {} : { traces: parsed.traces.map(trace => ({ ...trace, traceId: prefix + trace.traceId })) }),
        ...(parsed.findings === undefined ? {} : { findings: parsed.findings.map(finding => ({ ...finding,
          findingId: prefix + finding.findingId, traceIds: finding.traceIds.map(id => prefix + id) })) }),
        execution: {
          outputRef: result.outputRef,
          ...(result.checkpointRef === undefined ? {} : { checkpointRef: result.checkpointRef }),
          ...(result.startCheckpointRef === undefined ? {} : { startCheckpointRef: result.startCheckpointRef }),
        },
      };
    }
    throw new PluginError("INVALID_ARGUMENT", "Agent output validation did not finish");
  }
}

export function parseModelOutput(stored: string, snapshotId: string, phase: "discover" | "trace" = "discover"): ModelRoundOutput {
  let envelope: unknown;
  try {
    envelope = JSON.parse(stored);
  } catch (error) {
    throw new PluginError("INVALID_ARGUMENT", "Agent output wrapper is not JSON", { cause: error });
  }
  if (typeof envelope !== "object" || envelope === null) {
    throw new PluginError("INVALID_ARGUMENT", "Agent output wrapper is invalid");
  }
  const text = (envelope as { text?: unknown }).text;
  if (typeof text !== "string") throw new PluginError("INVALID_ARGUMENT", "Agent output has no text");
  const json = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    const extracted = extractOutermostJsonObject(json);
    if (extracted === undefined) throw new PluginError("INVALID_ARGUMENT", "Agent response is not JSON", { cause: error });
    try { parsed = JSON.parse(extracted); }
    catch { throw new PluginError("INVALID_ARGUMENT", "Agent response is not JSON", { cause: error }); }
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new PluginError("INVALID_ARGUMENT", "Agent response must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.validSearch !== "boolean" || !Array.isArray(record.candidates)) {
    throw new PluginError("INVALID_ARGUMENT", "Agent response lacks validSearch or candidates");
  }
  const candidates = record.candidates.map((candidate, index) => parseCandidate(candidate, snapshotId, index));
  const pendingWork = stringArray(record.pendingWork, "pendingWork");
  if (phase === "trace") {
    const traces = requiredArray(record.traces, "traces").map(parseTrace);
    const findings = requiredArray(record.findings, "findings").map(parseFinding);
    const rawCompleted = stringArray(record.completedRiskIds, "completedRiskIds");
    const traceIds = new Set(traces.map(trace => trace.traceId));
    if (traceIds.size !== traces.length || new Set(findings.map(finding => finding.findingId)).size !== findings.length) {
      throw new PluginError("INVALID_ARGUMENT", "Duplicate trace or finding IDs in one batch");
    }
    const validTraces = traces.filter(trace => trace.steps.length > 0 && trace.riskIds.length > 0);
    const validTraceIds = new Set(validTraces.map(trace => trace.traceId));
    const completedRiskIds = rawCompleted.filter(id => validTraces.some(trace => trace.riskIds.includes(id)));
    if ((traces.length > 0 && validTraces.length === 0)
      || (rawCompleted.length > 0 && validTraces.length === 0)
      || findings.some(finding => finding.traceIds.length === 0 || finding.traceIds.some(id => !validTraceIds.has(id)))) {
      throw new PluginError("INVALID_ARGUMENT", "Trace output has missing chains or unresolved references");
    }
    return { candidates, validSearch: record.validSearch, pendingWork, traces: validTraces, findings, completedRiskIds };
  }
  return {
    candidates,
    validSearch: record.validSearch,
    pendingWork,
  };
}

function requiredArray(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new PluginError("INVALID_ARGUMENT", `Agent response lacks ${field}`);
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  return requiredArray(value, field).map(item => {
    if (typeof item !== "string" || item.length === 0) throw new PluginError("INVALID_ARGUMENT", `Invalid ${field} entry`);
    return item;
  });
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null) throw new PluginError("INVALID_ARGUMENT", "Invalid trace/finding");
  return value as Record<string, unknown>;
}

function evidenceRefs(value: unknown): EvidenceRef[] {
  return requiredArray(value, "evidence").map(item => {
    const entry = object(item);
    const evidenceId = requireString(entry, "evidenceId", 0);
    const hash = requireString(entry, "hash", 0);
    if (!SHA256_DIGEST_PATTERN.test(hash)) throw new PluginError("INVALID_ARGUMENT", "Invalid evidence hash");
    return { evidenceId, hash };
  });
}

function parseTrace(value: unknown): AnalysisTrace {
  const entry = object(value);
  return {
    traceId: requireString(entry, "traceId", 0), riskIds: stringArray(entry.riskIds, "riskIds"),
    steps: requiredArray(entry.steps, "steps").map(value => {
      const step = object(value);
      const pc = instructionPc(step.pc);
      return { artifactId: requireString(step, "artifactId", 0), functionEntityKey: requireString(step, "functionEntityKey", 0),
        pc, description: requireString(step, "description", 0) };
    }),
    conclusion: requireString(entry, "conclusion", 0), evidence: evidenceRefs(entry.evidence),
    counterEvidence: stringArray(entry.counterEvidence, "counterEvidence"),
  };
}

function optionalNonEmptyString(entry: Record<string, unknown>, field: string): string | undefined {
  const value = entry[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function parseFinding(value: unknown): AnalysisFinding {
  const entry = object(value);
  const attackerVector = optionalNonEmptyString(entry, "attackerVector");
  const taintedSource = optionalNonEmptyString(entry, "taintedSource");
  const sinkOperation = optionalNonEmptyString(entry, "sinkOperation");
  const securityEffect = optionalNonEmptyString(entry, "securityEffect");
  const exploitScenario = optionalNonEmptyString(entry, "exploitScenario");
  return {
    findingId: requireString(entry, "findingId", 0), title: requireString(entry, "title", 0), status: "candidate",
    ...(attackerVector ? { attackerVector } : {}),
    ...(taintedSource ? { taintedSource } : {}),
    ...(sinkOperation ? { sinkOperation } : {}),
    ...(securityEffect ? { securityEffect } : {}),
    ...(exploitScenario ? { exploitScenario } : {}),
    rootCauseLocation: requireString(entry, "rootCauseLocation", 0), missingControl: requireString(entry, "missingControl", 0),
    impactBoundary: requireString(entry, "impactBoundary", 0), rootCause: requireString(entry, "rootCause", 0),
    impact: requireString(entry, "impact", 0), preconditions: stringArray(entry.preconditions, "preconditions"),
    traceIds: stringArray(entry.traceIds, "traceIds"), evidence: evidenceRefs(entry.evidence),
    counterEvidence: stringArray(entry.counterEvidence, "counterEvidence"),
  };
}

function parseCandidate(value: unknown, snapshotId: string, index: number): RiskLocation {
  if (typeof value !== "object" || value === null) {
    throw new PluginError("INVALID_ARGUMENT", `Candidate ${index} must be an object`);
  }
  const record = value as Record<string, unknown>;
  const artifactId = requireString(record, "artifactId", index);
  const functionEntityKey = requireString(record, "functionEntityKey", index);
  const pc = instructionPc(record.pc);
  const operationKind = requireString(record, "operationKind", index);
  if (!(RISK_OPERATION_KINDS as readonly string[]).includes(operationKind)) {
    throw new PluginError("INVALID_ARGUMENT", `Candidate ${index} has an unknown operationKind`);
  }
  const dataRole = requireString(record, "dataRole", index);
  if (!(RISK_DATA_ROLES as readonly string[]).includes(dataRole)) {
    throw new PluginError("INVALID_ARGUMENT", `Candidate ${index} has an unknown dataRole`);
  }
  return {
    snapshotId,
    artifactId,
    functionEntityKey,
    pc,
    operationKind: operationKind as RiskLocation["operationKind"],
    dataRole: dataRole as RiskLocation["dataRole"],
  };
}

function instructionPc(value: unknown): number {
  const pc = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof pc !== "number" || !Number.isSafeInteger(pc) || pc < 0) throw new PluginError("INVALID_ARGUMENT", "Invalid instruction pc");
  return pc;
}

function requireString(record: Record<string, unknown>, field: string, index: number): string {
  const value = record[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", `Candidate ${index} is missing ${field}`);
  }
  return value;
}

function extractOutermostJsonObject(text: string): string | undefined {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === "\\") { escaped = true; continue; }
      if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; continue; }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}
