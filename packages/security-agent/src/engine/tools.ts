import { randomUUID } from "node:crypto";
import { tool, type StructuredToolInterface } from "@langchain/core/tools";
import type { EvidenceRef, SecurityProjectContext } from "@arkreverse/plugin-sdk";
import type { AnalysisToolPort } from "@arkreverse/plugin-sdk/node";
import { digest, digestOf } from "../domain/identity.js";
import {
  CONTRACT_KINDS,
  CONTRACT_TRUST_VERDICTS,
  TRACE_VERDICTS,
  type AnalysisFinding,
  type ContractKind,
  type ContractTrustVerdict,
  type TraceStep,
  type TraceVerdict,
  type VerificationResult,
} from "../domain/analysis-result.js";
import { mergeFindings } from "../application/merge-service.js";
import type { AuditDatabase, ContinuationTarget } from "../storage/database.js";
import { presentToolData } from "../tools/tool-presentation.js";

const str = { type: "string" } as const;
const num = { type: "number" } as const;

type HostToolSpec = readonly [
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: readonly string[],
  maxInlineChars: number,
];

const HOST_TOOL_SPECS: readonly HostToolSpec[] = [
  ["arkreverse_get_app_info", "Read module and component manifest metadata, skills, permissions, and exposure.", {}, [], 12_000],
  ["arkreverse_list_source_files", "List recovered source files with optional filter, offset, and limit.", { query: str, offset: num, limit: num }, [], 8_000],
  ["arkreverse_get_source_file", "Read a recovered source file by fileId or logicalPath. When nextOffset is non-null, paginate with arkreverse_get_source_file({ fileId, offset: nextOffset, limit: 10000 }) instead of security_read_evidence.", { fileId: str, logicalPath: str, offset: num, limit: num }, [], 24_000],
  ["arkreverse_get_function", "Read a single recovered function body by functionEntityKey.", { functionEntityKey: str, offset: num, limit: num }, ["functionEntityKey"], 24_000],
  ["arkreverse_search", "Search recovered symbols, strings, APIs, and source snippets using a SINGLE literal substring token (NO spaces, NO 'new Foo', NO 'Class.method' — search one identifier or constant token like 'TranscodeClientWrapper' or 'initTranscodeSdk').", { query: str, kind: str, cursor: str, limit: num }, ["query"], 8_000],
  ["arkreverse_find_references", "Find callers or references to a function/symbol entityKey.", { entityKey: str, cursor: str, limit: num }, ["entityKey"], 8_000],
  ["arkreverse_get_graph", "Inspect outgoing/incoming call graph around an entityKey.", { entityKey: str, direction: str, depth: num, maxNodes: num }, ["entityKey"], 8_000],
  ["arkreverse_get_disassembly", "Read bytecode instructions with exact numeric PCs. ONLY call when pinpointing exact PCs for an exploitable finding or verifying a finding.", { functionEntityKey: str, offset: num, limit: num }, ["functionEntityKey"], 8_000],
  ["arkreverse_list_resources", "List packaged app resource files (config, JSON, HTML, JS assets).", { prefix: str, cursor: str, limit: num }, [], 8_000],
  ["arkreverse_read_resource", "Read a packaged app resource file by path.", { path: str, offset: num, limit: num }, ["path"], 10_000],
];

const VERIFIER_HOST_TOOLS = new Set([
  "arkreverse_get_app_info",
  "arkreverse_get_source_file",
  "arkreverse_get_function",
  "arkreverse_get_disassembly",
  "arkreverse_find_references",
  "arkreverse_get_graph",
  "arkreverse_read_resource",
]);

export interface AuditToolkitOptions {
  readonly role: "component" | "verifier";
  readonly port: AnalysisToolPort;
  readonly database: AuditDatabase;
  readonly context: SecurityProjectContext;
  readonly runId: string;
  readonly taskId: string;
  readonly componentName?: string;
  readonly allowFollowups?: boolean;
  readonly followupDepth?: number;
  readonly initialVisitedTargets?: readonly string[];
  readonly initialEvidenceCache?: readonly {
    readonly tool: string;
    readonly args: unknown;
    readonly evidence: EvidenceRef;
    readonly chars: number;
  }[];
  readonly signal: AbortSignal;
  readonly onProgress?: (progress: { readonly toolCalls: number; readonly lastTool: string; readonly status: "reading" | "done" | "error" }) => void;
  readonly onVerificationRecorded?: (result: VerificationResult) => void;
}

export interface AuditToolkitState {
  readonly tools: StructuredToolInterface[];
  readonly visitedTargets: Set<string>;
  readonly getToolCallCount: () => number;
  readonly getFollowupsProposed: () => number;
  readonly isFinished: () => boolean;
  readonly getFinishSummary: () => string | null;
  readonly getFinishGaps: () => readonly string[];
  readonly didRereadEvidence: () => boolean;
  readonly getVerificationResult: () => VerificationResult | null;
}

export function createAuditToolkit(options: AuditToolkitOptions): AuditToolkitState {
  const { port, database: db, context, runId, taskId, signal, role } = options;
  const visitedTargets = new Set<string>(options.initialVisitedTargets ?? []);
  const readCache = new Map<string, { evidence: EvidenceRef; chars: number }>();
  for (const cached of options.initialEvidenceCache ?? []) {
    const cacheKey = `${cached.tool}:${JSON.stringify(cached.args ?? {})}`;
    if (!readCache.has(cacheKey)) {
      readCache.set(cacheKey, { evidence: cached.evidence, chars: cached.chars });
    }
    const label = extractTargetLabel(cached.tool, (cached.args && typeof cached.args === "object" ? cached.args : {}) as Record<string, unknown>);
    if (label) visitedTargets.add(label);
  }
  const disassemblyCache = new Map<string, { artifactId: string; pcs: Set<number> }>();

  let toolCalls = 0;
  let followupsProposed = 0;
  let finished = false;
  let finishSummary: string | null = null;
  let finishGaps: string[] = [];
  let rereadEvidence = false;
  let verificationResult: VerificationResult | null = null;

  const validateEvidenceRefs = (refs: readonly (Partial<EvidenceRef> | string)[] | undefined): EvidenceRef[] => {
    if (!Array.isArray(refs)) return [];
    const validated: EvidenceRef[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const evidenceId = typeof ref === "string"
        ? ref.trim()
        : typeof ref?.evidenceId === "string" ? ref.evidenceId.trim() : "";
      if (!evidenceId || seen.has(evidenceId)) continue;
      const stored = db.getEvidence(runId, evidenceId);
      if (!stored) continue;
      const providedHash = typeof ref === "object" && ref !== null && typeof ref.hash === "string" ? ref.hash.trim() : "";
      if (providedHash && stored.hash !== providedHash) continue;
      seen.add(evidenceId);
      validated.push({ evidenceId: stored.evidenceId, hash: stored.hash });
    }
    return validated;
  };

  const evidenceItemSchema = {
    anyOf: [
      str,
      { type: "object", properties: { evidenceId: str, hash: str }, required: ["evidenceId"] },
    ],
  };

  const verifyDisassemblyPc = async (artifactId: string, functionEntityKey: string, pc: number): Promise<{ readonly ok: boolean; readonly artifactId: string }> => {
    const cached = disassemblyCache.get(functionEntityKey);
    if (cached && cached.pcs.has(pc)) {
      const match = artifactId === "" || cached.artifactId === artifactId;
      return { ok: match, artifactId: cached.artifactId };
    }
    try {
      let actualArtifact = cached?.artifactId ?? "";
      const pcs = cached?.pcs ?? new Set<number>();
      for (let pageOffset = 0; pageOffset < 600; pageOffset += 200) {
        const response = await port.invoke("arkreverse_get_disassembly", { functionEntityKey, offset: pageOffset, limit: 200 }, {
          ...context,
          requestId: randomUUID(),
          signal,
        });
        const data = (response.data && typeof response.data === "object" ? response.data : {}) as Record<string, unknown>;
        if (!actualArtifact && typeof data.artifactId === "string") actualArtifact = data.artifactId;
        const instructions = Array.isArray(data.instructions) ? data.instructions : [];
        for (const insn of instructions) {
          if (insn && typeof insn === "object") {
            const rawPc = (insn as Record<string, unknown>).pc;
            const numeric = typeof rawPc === "number" ? rawPc : typeof rawPc === "string" ? Number(rawPc) : NaN;
            if (Number.isInteger(numeric) && numeric >= 0) pcs.add(numeric);
          }
        }
        if (actualArtifact) disassemblyCache.set(functionEntityKey, { artifactId: actualArtifact, pcs });
        if (pcs.has(pc) || instructions.length < 200) break;
      }
      const match = (artifactId === "" || actualArtifact === artifactId) && Boolean(actualArtifact) && pcs.has(pc);
      return { ok: match, artifactId: actualArtifact };
    } catch (error) {
      if (signal.aborted) throw error;
      return { ok: false, artifactId: "" };
    }
  };

  const tools: StructuredToolInterface[] = [];

  // 1. Host reverse-engineering read tools (Tier 1 cap + dedup + immutable SQLite evidence)
  for (const [name, description, properties, required, maxInlineChars] of HOST_TOOL_SPECS) {
    if (role === "verifier" && !VERIFIER_HOST_TOOLS.has(name)) continue;
    const allowedKeys = new Set(Object.keys(properties));
    tools.push(tool(async (rawArgs: unknown) => {
      const rawRecord = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as Record<string, unknown>;
      const args: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawRecord)) {
        if (allowedKeys.has(key) && value !== undefined) args[key] = value;
      }
      if (name === "arkreverse_read_resource" && !args.path && typeof rawRecord.fileId === "string") {
        args.path = rawRecord.fileId;
      }
      toolCalls += 1;
      options.onProgress?.({ toolCalls, lastTool: name, status: "reading" });

      const cacheKey = `${name}:${JSON.stringify(args)}`;
      const cached = readCache.get(cacheKey);
      if (cached) {
        rereadEvidence = true;
        options.onProgress?.({ toolCalls, lastTool: name, status: "done" });
        return JSON.stringify({
          cached: true,
          evidence: [cached.evidence],
          chars: cached.chars,
          hint: `Identical query already read earlier. Call security_read_evidence({ evidenceId: "${cached.evidence.evidenceId}" }) if you need to re-inspect the text.`,
        });
      }

      try {
        const result = await port.invoke(name, args, { ...context, requestId: randomUUID(), signal });
        const persistedData = stripHeavyEvidenceFields(name, result.data);
        const content = JSON.stringify(persistedData ?? {});
        const hash = digest(content);
        const evidenceId = `ev:${digestOf({ runId, taskId, tool: name, args, hash }).slice(0, 24)}`;
        const evidenceRef: EvidenceRef = { evidenceId, hash };
        db.recordEvidence({
          evidenceId,
          runId,
          taskId,
          tool: name,
          args,
          hash,
          content,
          coverage: result.coverage,
        });
        readCache.set(cacheKey, { evidence: evidenceRef, chars: content.length });
        rereadEvidence = true;

        const targetLabel = extractTargetLabel(name, args);
        if (targetLabel) visitedTargets.add(targetLabel);

        // Cache disassembly PCs if fetched
        if (name === "arkreverse_get_disassembly" && result.data && typeof result.data === "object") {
          const dataObj = result.data as Record<string, unknown>;
          const fnKey = typeof dataObj.functionEntityKey === "string" ? dataObj.functionEntityKey : String(args.functionEntityKey ?? "");
          const artId = typeof dataObj.artifactId === "string" ? dataObj.artifactId : "";
          const insns = Array.isArray(dataObj.instructions) ? dataObj.instructions : [];
          if (fnKey && artId) {
            const entry = disassemblyCache.get(fnKey) ?? { artifactId: artId, pcs: new Set<number>() };
            for (const insn of insns) {
              if (insn && typeof insn === "object") {
                const numeric = Number((insn as Record<string, unknown>).pc);
                if (Number.isInteger(numeric) && numeric >= 0) entry.pcs.add(numeric);
              }
            }
            disassemblyCache.set(fnKey, entry);
          }
        }

        const presented = presentToolData(name, result.data, args, options.componentName);
        options.onProgress?.({ toolCalls, lastTool: name, status: "done" });

        if (name === "arkreverse_get_disassembly") {
          const { clippedData, clipped } = clipDisassemblyPayload(presented);
          return JSON.stringify({
            evidence: [evidenceRef],
            coverage: result.coverage,
            data: clippedData,
            ...(clipped ? { clipped: true, readMore: { tool: "security_read_evidence", evidenceId, offset: 0 } } : {}),
          });
        }
        const serialized = JSON.stringify(presented);
        const searchHint = name === "arkreverse_search"
          && typeof args.query === "string"
          && /[\s.]/.test(args.query.trim())
          && isEmptySearchResult(presented)
          ? "0 matches: arkreverse_search performs literal substring matching on symbols/strings. Retry with a SINGLE identifier or constant token (no spaces, no 'new Foo', no 'Class.method')."
          : undefined;
        const paginationHint = buildPaginationHint(name, presented, result.coverage);
        const combinedHint = [searchHint, paginationHint].filter(Boolean).join(" ") || undefined;
        if (serialized.length > maxInlineChars) {
          return JSON.stringify({
            evidence: [evidenceRef],
            coverage: result.coverage,
            preview: serialized.slice(0, maxInlineChars),
            totalChars: serialized.length,
            clipped: true,
            readMore: { tool: "security_read_evidence", evidenceId, offset: 0 },
            ...(combinedHint ? { hint: combinedHint } : {}),
          });
        }
        return JSON.stringify({
          evidence: [evidenceRef],
          coverage: result.coverage,
          data: presented,
          ...(combinedHint ? { hint: combinedHint } : {}),
        });
      } catch (error) {
        options.onProgress?.({ toolCalls, lastTool: name, status: "error" });
        if (signal.aborted) throw error;
        return JSON.stringify({
          ok: false,
          tool: name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }, {
      name,
      description,
      schema: { type: "object", properties, required: [...required] },
    }));
  }

  // 2. Paged immutable evidence reader (both component and verifier)
  tools.push(tool(async (rawArgs: unknown) => {
    const args = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as { evidenceId: string; offset?: number; limit?: number };
    const record = db.getEvidence(runId, String(args.evidenceId ?? ""));
    if (!record) return JSON.stringify({ ok: false, error: `Evidence ${args.evidenceId} not found in this run.` });
    rereadEvidence = true;
    const offset = Math.max(0, Math.floor(Number(args.offset ?? 0) || 0));
    const limit = Math.max(256, Math.min(Math.floor(Number(args.limit ?? 8_000) || 8_000), 12_000));
    visitedTargets.add(`ev:${record.evidenceId}@${offset}`);
    const extracted = extractReadableEvidenceText(record.tool, record.content);
    const body = extracted.text;
    return JSON.stringify({
      evidence: { evidenceId: record.evidenceId, hash: record.hash },
      tool: record.tool,
      ...(extracted.extractedSource ? { contentKind: "source-text", logicalPath: extracted.logicalPath } : {}),
      text: body.slice(offset, offset + limit),
      totalChars: body.length,
      nextOffset: offset + limit < body.length ? offset + limit : null,
    });
  }, {
    name: "security_read_evidence",
    description: "Read original immutable evidence text by evidenceId in UTF-16 character slices (for clipped outputs or independent verification). For source-file/function evidence, automatically slices the readable source text rather than raw metadata JSON.",
    schema: {
      type: "object",
      properties: { evidenceId: str, offset: num, limit: num },
      required: ["evidenceId"],
      additionalProperties: false,
    },
  }));

  // 3. Component-role domain write tools
  if (role === "component") {
    tools.push(tool(async (rawArgs: unknown) => {
      const raw = rawArgs as {
        functionEntityKey: string;
        symbolName: string;
        logicalPath?: string;
        contractKind: string;
        taintSummary: string;
        enforcedChecks?: readonly string[];
        trustVerdict: string;
        evidence: readonly EvidenceRef[];
      };
      if (!(CONTRACT_KINDS as readonly string[]).includes(raw.contractKind)) {
        return JSON.stringify({ recorded: false, error: `Invalid contractKind; allowed: ${CONTRACT_KINDS.join(", ")}` });
      }
      if (!(CONTRACT_TRUST_VERDICTS as readonly string[]).includes(raw.trustVerdict)) {
        return JSON.stringify({ recorded: false, error: `Invalid trustVerdict; allowed: ${CONTRACT_TRUST_VERDICTS.join(", ")}` });
      }
      const validEvidence = validateEvidenceRefs(raw.evidence);
      if (validEvidence.length === 0) {
        return JSON.stringify({ recorded: false, error: "Contract requires at least one valid {evidenceId, hash} returned by tools in this run." });
      }
      const contract = db.upsertContract({
        runId,
        snapshotId: context.snapshotId,
        functionEntityKey: raw.functionEntityKey.trim(),
        symbolName: raw.symbolName.trim(),
        logicalPath: (raw.logicalPath ?? "").trim(),
        contractKind: raw.contractKind as ContractKind,
        taintSummary: raw.taintSummary.trim(),
        enforcedChecks: [...(raw.enforcedChecks ?? [])],
        trustVerdict: raw.trustVerdict as ContractTrustVerdict,
        evidence: validEvidence,
        createdByTaskId: taskId,
      });
      return JSON.stringify({ recorded: true, contractId: contract.contractId, trustVerdict: contract.trustVerdict });
    }, {
      name: "security_record_contract",
      description: "Persist a reusable security contract for a shared guard, sanitizer, validator, or sink hub so subsequent paths and components reuse it without re-reading the callee subtree.",
      schema: {
        type: "object",
        properties: {
          functionEntityKey: str,
          symbolName: str,
          logicalPath: str,
          contractKind: { type: "string", enum: [...CONTRACT_KINDS] },
          taintSummary: str,
          enforcedChecks: { type: "array", items: str },
          trustVerdict: { type: "string", enum: [...CONTRACT_TRUST_VERDICTS] },
          evidence: {
            type: "array",
            items: evidenceItemSchema,
          },
        },
        required: ["functionEntityKey", "symbolName", "contractKind", "taintSummary", "trustVerdict", "evidence"],
      },
    }));

    tools.push(tool(async (rawArgs: unknown) => {
      const raw = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as {
        targetKey?: string;
        functionEntityKey?: string;
        symbolName?: string;
        artifactId?: string;
        pc?: number | null;
        verdict?: string;
        conclusion?: string;
        taintSummary?: string;
        reason?: string;
        reusedContractIds?: readonly string[];
        steps?: readonly { artifactId?: string; functionEntityKey: string; pc?: number | null; description: string }[];
        evidence?: readonly EvidenceRef[];
        counterEvidence?: readonly string[];
      };
      if (!raw.verdict || !(TRACE_VERDICTS as readonly string[]).includes(raw.verdict)) {
        return JSON.stringify({ recorded: false, error: `Invalid verdict; allowed: ${TRACE_VERDICTS.join(", ")}` });
      }
      const verdict = raw.verdict as TraceVerdict;
      const targetKey = (raw.targetKey ?? raw.symbolName ?? raw.functionEntityKey ?? "").trim();
      const conclusion = (raw.conclusion ?? [raw.taintSummary, raw.reason].filter(Boolean).join(" — ")).trim();
      if (!targetKey || !conclusion) {
        return JSON.stringify({ recorded: false, error: "Verdict requires non-empty targetKey (or symbolName/functionEntityKey) and conclusion (or reason/taintSummary)." });
      }
      const validEvidence = validateEvidenceRefs(raw.evidence);
      if (validEvidence.length === 0) {
        return JSON.stringify({ recorded: false, error: "Verdict requires at least one valid {evidenceId, hash} returned by tools in this run." });
      }
      const rawSteps = Array.isArray(raw.steps) && raw.steps.length > 0
        ? raw.steps
        : raw.functionEntityKey
          ? [{
              ...(raw.artifactId ? { artifactId: raw.artifactId } : {}),
              functionEntityKey: raw.functionEntityKey,
              pc: typeof raw.pc === "number" && Number.isInteger(raw.pc) && raw.pc >= 0 ? raw.pc : null,
              description: conclusion.slice(0, 200),
            }]
          : [];
      const steps: TraceStep[] = rawSteps.map(s => ({
        artifactId: s.artifactId ?? "",
        functionEntityKey: s.functionEntityKey,
        pc: typeof s.pc === "number" && Number.isInteger(s.pc) && s.pc >= 0 ? s.pc : null,
        description: s.description,
      }));
      if (verdict === "exploitable" && (steps.length === 0 || steps.some(s => s.pc === null || !s.artifactId))) {
        return JSON.stringify({
          recorded: false,
          error: "verdict='exploitable' requires at least one step with exact numeric pc and artifactId from arkreverse_get_disassembly.",
        });
      }
      const saved = db.upsertVerdict({
        runId,
        taskId,
        targetKey,
        verdict,
        conclusion,
        reusedContractIds: [...(raw.reusedContractIds ?? [])],
        steps,
        evidence: validEvidence,
        counterEvidence: [...(raw.counterEvidence ?? [])],
      });
      return JSON.stringify({ recorded: true, verdictId: saved.verdictId, verdict: saved.verdict });
    }, {
      name: "security_record_verdict",
      description: "Persist a 4-state verdict for an inspected entry/handler/sink path (guarded, expected-behavior, external-gap, or exploitable). Non-exploitable verdicts allow pc: null without fetching disassembly.",
      schema: {
        type: "object",
        properties: {
          targetKey: str,
          verdict: { type: "string", enum: [...TRACE_VERDICTS] },
          conclusion: str,
          reusedContractIds: { type: "array", items: str },
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: { artifactId: str, functionEntityKey: str, pc: { anyOf: [num, { type: "null" }] }, description: str },
              required: ["functionEntityKey", "description"],
            },
          },
          evidence: {
            type: "array",
            items: evidenceItemSchema,
          },
          counterEvidence: { type: "array", items: str },
        },
        required: ["verdict", "evidence"],
      },
    }));

    tools.push(tool(async (rawArgs: unknown) => {
      const raw = rawArgs as {
        title: string;
        attackerVector: string;
        taintedSource: string;
        sinkOperation: string;
        securityEffect: string;
        exploitScenario: string;
        rootCauseLocation: string;
        missingControl: string;
        impactBoundary: string;
        rootCause: string;
        impact: string;
        preconditions?: readonly string[];
        steps: readonly { artifactId: string; functionEntityKey: string; pc: number; description: string }[];
        evidence: readonly EvidenceRef[];
        counterEvidence?: readonly string[];
      };
      const validEvidence = validateEvidenceRefs(raw.evidence);
      if (validEvidence.length === 0) {
        return JSON.stringify({ recorded: false, error: "Finding requires at least one valid {evidenceId, hash} returned by tools in this run." });
      }
      if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
        return JSON.stringify({ recorded: false, error: "Finding requires at least one concrete bytecode step {artifactId, functionEntityKey, pc, description}." });
      }
      const verifiedSteps: TraceStep[] = [];
      for (const step of raw.steps) {
        if (!Number.isInteger(step.pc) || step.pc < 0 || !step.functionEntityKey) {
          return JSON.stringify({ recorded: false, error: `Invalid step for ${step.functionEntityKey}: functionEntityKey and non-negative integer pc are required.` });
        }
        const verified = await verifyDisassemblyPc(step.artifactId ?? "", step.functionEntityKey, step.pc);
        if (!verified.ok) {
          return JSON.stringify({
            recorded: false,
            error: `Bytecode location ${step.functionEntityKey}@${step.pc} (${step.artifactId || "auto"}) could not be verified in arkreverse_get_disassembly. Fetch exact disassembly PC first.`,
          });
        }
        verifiedSteps.push({
          artifactId: verified.artifactId,
          functionEntityKey: step.functionEntityKey,
          pc: step.pc,
          description: step.description,
        });
      }
      const findingId = `finding:${digestOf({ taskId, rootCauseLocation: raw.rootCauseLocation, sinkOperation: raw.sinkOperation, title: raw.title }).slice(0, 16)}`;
      const verdictRecord = db.upsertVerdict({
        verdictId: `trace:${findingId}`,
        runId,
        taskId,
        targetKey: raw.rootCauseLocation,
        verdict: "exploitable",
        conclusion: `${raw.title}: ${raw.rootCause}`,
        reusedContractIds: [],
        steps: verifiedSteps,
        evidence: validEvidence,
        counterEvidence: [...(raw.counterEvidence ?? [])],
      });
      const finding: AnalysisFinding = {
        findingId,
        title: raw.title.trim(),
        status: "candidate",
        attackerVector: raw.attackerVector,
        taintedSource: raw.taintedSource.trim(),
        sinkOperation: raw.sinkOperation.trim(),
        securityEffect: raw.securityEffect,
        exploitScenario: raw.exploitScenario.trim(),
        rootCauseLocation: raw.rootCauseLocation.trim(),
        missingControl: raw.missingControl.trim(),
        impactBoundary: raw.impactBoundary.trim(),
        rootCause: raw.rootCause.trim(),
        impact: raw.impact.trim(),
        preconditions: [...(raw.preconditions ?? [])],
        traceIds: [verdictRecord.verdictId],
        steps: verifiedSteps,
        evidence: validEvidence,
        counterEvidence: [...(raw.counterEvidence ?? [])],
      };
      db.upsertFinding(runId, taskId, finding);
      const merged = mergeFindings(db.listFindings(runId).map(item => item.finding));
      const groupId = merged.mapping[findingId];
      const group = merged.groups.find(g => g.groupId === groupId);
      const mergedCount = group?.findingIds.length ?? 1;
      return JSON.stringify({
        recorded: true,
        findingId,
        traceId: verdictRecord.verdictId,
        ...(mergedCount > 1 ? {
          mergedIntoGroupId: groupId,
          mergedCount,
          note: "Another task already reported a finding ending at this same sink function; both paths will be merged for a single verification. Focus remaining turns on distinct unaudited sinks or actions.",
        } : {}),
      });
    }, {
      name: "security_record_finding",
      description: "Persist a concrete, externally-exploitable candidate vulnerability. Strictly validates evidence hashes and exact disassembly PCs on every step.",
      schema: {
        type: "object",
        properties: {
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
          steps: {
            type: "array",
            items: {
              type: "object",
              properties: { artifactId: str, functionEntityKey: str, pc: num, description: str },
              required: ["functionEntityKey", "pc", "description"],
            },
          },
          evidence: {
            type: "array",
            items: evidenceItemSchema,
          },
          counterEvidence: { type: "array", items: str },
        },
        required: [
          "title", "attackerVector", "taintedSource", "sinkOperation", "securityEffect", "exploitScenario",
          "rootCauseLocation", "missingControl", "impactBoundary", "rootCause", "impact", "steps", "evidence",
        ],
      },
    }));

    if (options.allowFollowups !== false) {
      tools.push(tool(async (rawArgs: unknown) => {
        const raw = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as {
          kind?: "shared_handler" | "chain_correlation";
          targetName?: string;
          sharedKey?: string;
          entryReachability?: string;
          continuationTargets?: readonly (ContinuationTarget | string)[];
          candidateSinks?: readonly string[];
          evidence?: readonly EvidenceRef[];
        };
        const validEvidence = validateEvidenceRefs(raw.evidence);
        if (validEvidence.length === 0) {
          return JSON.stringify({ enqueued: false, error: "Follow-up requires at least one valid {evidenceId, hash} returned by tools in this run." });
        }
        if (!raw.targetName?.trim() || !raw.sharedKey?.trim() || !raw.entryReachability?.trim()) {
          return JSON.stringify({ enqueued: false, error: "targetName, sharedKey, and entryReachability are required." });
        }
        const targets: ContinuationTarget[] = Array.isArray(raw.continuationTargets)
          ? raw.continuationTargets
            .map((t): ContinuationTarget | null => {
              if (typeof t === "string" && t.trim()) {
                return { symbol: t.trim(), reason: "Referenced continuation target" };
              }
              if (t && typeof t === "object" && typeof t.symbol === "string" && t.symbol.trim()) {
                return {
                  symbol: t.symbol.trim(),
                  ...(typeof t.filePath === "string" && t.filePath.trim() ? { filePath: t.filePath.trim() } : {}),
                  ...(typeof t.functionEntityKey === "string" && t.functionEntityKey.trim() ? { functionEntityKey: t.functionEntityKey.trim() } : {}),
                  reason: typeof t.reason === "string" && t.reason.trim() ? t.reason.trim() : "Referenced continuation target",
                };
              }
              return null;
            })
            .filter((t): t is ContinuationTarget => t !== null)
          : [];
        if (targets.length === 0) {
          return JSON.stringify({ enqueued: false, error: "At least one concrete continuationTarget {symbol, reason} (or symbol string) is required." });
        }
        const res = db.enqueueFollowup({
          runId,
          payload: {
            kind: raw.kind === "shared_handler" ? "shared_handler" : "chain_correlation",
            targetName: raw.targetName.trim(),
            sharedKey: raw.sharedKey.trim(),
            entryReachability: raw.entryReachability.trim(),
            continuationTargets: targets.slice(0, 8),
            candidateSinks: Array.isArray(raw.candidateSinks) ? raw.candidateSinks.map(String).filter(Boolean).slice(0, 8) : [],
            evidence: validEvidence,
            parentTaskId: taskId,
            parentComponentName: options.componentName ?? taskId,
            depth: (options.followupDepth ?? 0) + 1,
          },
        });
        if (res.enqueued) followupsProposed += 1;
        return JSON.stringify(res);
      }, {
        name: "security_propose_followup",
        description: "Enqueue ONE focused follow-up task (shared_handler or chain_correlation) per distinct JSBridge module, IPC/service business module, Router, or downstream Ability. NEVER bundle multiple unrelated modules or handlers into one mega follow-up task—call this tool once per module with a canonical sharedKey (e.g. 'bridge:<moduleName>' or 'ipc-module:<moduleOrHandler>').",
        schema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["shared_handler", "chain_correlation"] },
            targetName: str,
            sharedKey: str,
            entryReachability: str,
            continuationTargets: {
              type: "array",
              items: {
                anyOf: [
                  str,
                  {
                    type: "object",
                    properties: {
                      symbol: str,
                      filePath: str,
                      functionEntityKey: str,
                      reason: str,
                    },
                    required: ["symbol"],
                  },
                ],
              },
            },
            candidateSinks: { type: "array", items: str },
            evidence: {
              type: "array",
              items: evidenceItemSchema,
            },
          },
          required: ["kind", "targetName", "sharedKey", "entryReachability", "continuationTargets", "evidence"],
        },
      }));
    }

    tools.push(tool(async (rawArgs: unknown) => {
      const raw = (rawArgs && typeof rawArgs === "object" ? rawArgs : {}) as { summary: string; gaps?: readonly string[] };
      finished = true;
      finishSummary = String(raw.summary ?? "").trim();
      finishGaps = Array.isArray(raw.gaps) ? raw.gaps.filter((g): g is string => typeof g === "string" && g.trim().length > 0) : [];
      return JSON.stringify({ finished: true, summary: finishSummary, gaps: finishGaps });
    }, {
      name: "security_finish_component",
      description: "Call once all relevant entry hooks, priority hubs, and reachable sinks for this component have been audited and recorded via contracts/verdicts/findings.",
      schema: {
        type: "object",
        properties: {
          summary: str,
          gaps: { type: "array", items: str },
        },
        required: ["summary"],
        additionalProperties: false,
      },
    }));
  }

  // 4. Verifier-role verdict tool
  if (role === "verifier") {
    tools.push(tool(async (rawArgs: unknown) => {
      const raw = rawArgs as { status: "supported-static" | "rejected" | "needs-evidence"; reason: string; evidence: readonly EvidenceRef[] };
      const validEvidence = validateEvidenceRefs(raw.evidence);
      if (validEvidence.length === 0) {
        return JSON.stringify({ persisted: false, error: "Verification requires at least one valid {evidenceId, hash} from this run." });
      }
      if (!rereadEvidence && (raw.status === "supported-static" || raw.status === "rejected")) {
        return JSON.stringify({
          persisted: false,
          error: "You MUST re-read original evidence using security_read_evidence or a host source/disassembly tool before issuing supported-static or rejected.",
        });
      }
      const result: VerificationResult = {
        status: raw.status,
        reason: String(raw.reason ?? "").trim() || "No reason provided",
        evidence: validEvidence,
        verifiedAt: new Date().toISOString(),
        stage: "static",
      };
      verificationResult = result;
      finished = true;
      options.onVerificationRecorded?.(result);
      return JSON.stringify({ persisted: true, status: result.status });
    }, {
      name: "security_record_verification",
      description: "Persist the independent verification verdict for this candidate finding after re-reading original evidence.",
      schema: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["supported-static", "rejected", "needs-evidence"] },
          reason: str,
          evidence: {
            type: "array",
            items: evidenceItemSchema,
          },
        },
        required: ["status", "reason", "evidence"],
      },
    }));
  }

  return {
    tools,
    visitedTargets,
    getToolCallCount: () => toolCalls,
    getFollowupsProposed: () => followupsProposed,
    isFinished: () => finished,
    getFinishSummary: () => finishSummary,
    getFinishGaps: () => finishGaps,
    didRereadEvidence: () => rereadEvidence,
    getVerificationResult: () => verificationResult,
  };
}

function extractReadableEvidenceText(toolName: string, rawContent: string): {
  readonly text: string;
  readonly extractedSource: boolean;
  readonly logicalPath?: string;
} {
  if (toolName === "arkreverse_get_source_file" || toolName === "arkreverse_get_function") {
    try {
      const parsed = JSON.parse(rawContent) as { text?: unknown; content?: unknown; logicalPath?: unknown; filename?: unknown };
      const sourceText = typeof parsed.text === "string" ? parsed.text : typeof parsed.content === "string" ? parsed.content : null;
      if (sourceText !== null) {
        const logicalPath = typeof parsed.logicalPath === "string" ? parsed.logicalPath : typeof parsed.filename === "string" ? parsed.filename : undefined;
        return { text: sourceText, extractedSource: true, ...(logicalPath ? { logicalPath } : {}) };
      }
    } catch {
      // Fall back to raw content
    }
  }
  return { text: rawContent, extractedSource: false };
}

function stripHeavyEvidenceFields(toolName: string, data: unknown): unknown {
  if ((toolName !== "arkreverse_get_function" && toolName !== "arkreverse_get_source_file") || !data || typeof data !== "object" || Array.isArray(data)) {
    return data;
  }
  const record = data as Record<string, unknown>;
  if (!("navigation" in record)) return data;
  const { navigation: _omittedNavigation, ...rest } = record;
  return rest;
}

function buildPaginationHint(toolName: string, presented: unknown, coverage: unknown): string | undefined {
  const cov = (coverage && typeof coverage === "object" ? coverage : {}) as Record<string, unknown>;
  const data = (presented && typeof presented === "object" ? presented : {}) as Record<string, unknown>;
  const nextCursor = typeof cov.nextCursor === "string" && cov.nextCursor.trim()
    ? cov.nextCursor.trim()
    : typeof data.nextCursor === "string" && data.nextCursor.trim()
      ? data.nextCursor.trim()
      : null;
  const nextOffset = typeof data.nextOffset === "number" && Number.isFinite(data.nextOffset) ? data.nextOffset : null;
  const truncated = cov.truncated === true;

  if (toolName === "arkreverse_search" || toolName === "arkreverse_find_references" || toolName === "arkreverse_list_resources") {
    if (nextCursor) {
      return `Pagination required: more matches exist (nextCursor="${nextCursor}"). Call ${toolName} again with cursor: "${nextCursor}" (or narrow your query) before concluding all handlers/matches have been inspected.`;
    }
    if (truncated) {
      return `Results truncated at page limit. Narrow your query or paginate before concluding full coverage.`;
    }
  }
  if (toolName === "arkreverse_list_source_files") {
    if (nextOffset !== null) {
      return `Pagination required: more source files exist (nextOffset=${nextOffset}). Call arkreverse_list_source_files with offset: ${nextOffset} before concluding all module files have been inspected.`;
    }
    if (nextCursor) {
      return `Pagination required: more source files exist (nextCursor="${nextCursor}"). Continue paginating before concluding all module files have been inspected.`;
    }
    if (truncated) {
      return `File list truncated at page limit. Narrow the query prefix or paginate with offset before concluding full coverage.`;
    }
  }
  return undefined;
}

function isEmptySearchResult(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const items = (data as { items?: unknown }).items;
  return Array.isArray(items) && items.length === 0;
}

function extractTargetLabel(toolName: string, args: Record<string, unknown>): string | null {
  const page = typeof args.offset === "number" ? `@${args.offset}`
    : typeof args.cursor === "string" && args.cursor ? `@${args.cursor}` : "";
  if (typeof args.functionEntityKey === "string") return `${toolName}:${args.functionEntityKey}${page}`;
  if (typeof args.entityKey === "string") return `${toolName}:${args.entityKey}${page}`;
  if (typeof args.logicalPath === "string") return `${toolName}:${args.logicalPath}${page}`;
  if (typeof args.fileId === "string") return `${toolName}:file:${args.fileId}${page}`;
  if (typeof args.path === "string") return `${toolName}:res:${args.path}${page}`;
  if (typeof args.query === "string") return `${toolName}:${args.query}${page}`;
  return null;
}

function clipDisassemblyPayload(data: unknown, maxChars = 10_000): { readonly clippedData: unknown; readonly clipped: boolean } {
  const full = JSON.stringify(data);
  if (full.length <= maxChars || !data || typeof data !== "object") return { clippedData: data, clipped: false };
  const record = data as Record<string, unknown>;
  const instructions = Array.isArray(record.instructions) ? record.instructions : [];
  if (instructions.length === 0) return { clippedData: data, clipped: false };
  const kept: unknown[] = [];
  let budget = maxChars - 800;
  for (const insn of instructions) {
    const size = JSON.stringify(insn).length + 1;
    if (size > budget && kept.length > 0) break;
    kept.push(insn);
    budget -= size;
  }
  return {
    clippedData: { ...record, instructions: kept, clippedInstructions: instructions.length - kept.length },
    clipped: kept.length < instructions.length,
  };
}
