import { randomUUID } from "node:crypto";
import { tool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { PluginError, type EvidenceRef, type SecurityProjectContext, type ToolCoverage } from "@arkreverse/plugin-sdk";
import type { AnalysisToolPort } from "@arkreverse/plugin-sdk/node";
import type { StateDatabase } from "../storage/state-database.js";
import { digestOf, digest } from "../domain/identity.js";
import type { RiskLocation } from "../domain/risk.js";
import { assertAnalysisToolAllowed, type AnalysisPhase } from "../runtime/phase-tool-policy.js";
import { presentToolData } from "./tool-presentation.js";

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

export class AnalysisTools {
  phase: AnalysisPhase = "discover";
  successfulQueries = 0;
  stepKey: string | undefined;
  readonly #pending: Record<string, { tool: string; args: unknown; coverage: ToolCoverage }>;
  readonly observedGaps = new Set<string>();
  constructor(readonly options: { port: AnalysisToolPort; database: StateDatabase; context: SecurityProjectContext;
    runId: string; taskId: string; signal: AbortSignal; componentName?: string }) {
    this.#pending = options.database.getDocument(`${options.taskId}:query-continuations`) ?? {};
  }

  begin(phase: AnalysisPhase, stepKey?: string): void { this.phase = phase; this.successfulQueries = 0; this.stepKey = stepKey; }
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
    if (this.stepKey) this.options.database.setDocument(`${this.stepKey}:searched`, true);
  }
  pendingWork(): string[] { return Object.values(this.#pending).map(item => `Continue ${item.tool} ${JSON.stringify(item.args)}; nextCursor=${item.coverage.nextCursor ?? "none"}; gaps=${item.coverage.gaps.join(",")}`); }

  tools() {
    const tools: StructuredToolInterface[] = definitions.map(([name, description, properties, required]) => tool(async (args: unknown) => {
      const viewArgs = args as Record<string, unknown>, hostArgs = { ...viewArgs };
      if (name === "arkreverse_list_source_files" && viewArgs.query === undefined && this.options.componentName) hostArgs.query = this.options.componentName;
      if (name === "arkreverse_get_source_file" || name === "arkreverse_get_function") { delete hostArgs.offset; delete hostArgs.limit; delete hostArgs.functionOffset; }
      if (name === "arkreverse_get_disassembly") hostArgs.limit = Math.min(Number(hostArgs.limit ?? 40), 80);
      let result: Awaited<ReturnType<AnalysisTools["query"]>>;
      try { result = await this.query(name, hostArgs); }
      catch (error) {
        if (!(error instanceof PluginError) || ["CANCELLED", "PROJECT_DETACHED", "SNAPSHOT_CHANGED", "BUDGET_EXHAUSTED", "STORAGE_UNAVAILABLE", "TIMEOUT", "PLUGIN_CRASHED"].includes(error.code)) throw error;
        return JSON.stringify({ error: { code: error.code, message: error.message },
          guidance: "Correct the tool arguments. Resolve fileId using arkreverse_list_source_files(query=logicalPath) or the search result fileId; never substitute a class entityKey. No evidence was obtained by this call." });
      }
      const data = presentToolData(name, result.data, viewArgs, this.options.componentName), text = JSON.stringify(data);
      return JSON.stringify({ evidence: [result.evidence], coverage: result.coverage,
        ...(text.length > 24_000 ? { preview: text.slice(0, 24_000), clipped: true,
          readMore: { tool: "security_read_evidence", evidenceId: result.evidence.evidenceId, offset: 0 } } : { data }) });
    }, { name, description, schema: { type: "object", properties, required: [...required], additionalProperties: false } }));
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

  async query(name: string, args: unknown, countSearch = true): Promise<{ data: unknown; coverage: ToolCoverage; evidence: EvidenceRef }> {
    assertAnalysisToolAllowed(this.phase, name);
    const o = this.options;
    o.signal.throwIfAborted();
    this.#progress(name, "reading");
    const envelope = await o.port.invoke(name, args, { ...o.context, requestId: randomUUID(), signal: o.signal })
      .catch(error => { this.#progress(name, "error"); throw error; });
    this.#progress(name, "complete");
    const content = JSON.stringify(envelope.data);
    if (name === "arkreverse_get_disassembly") {
      const value = envelope.data as { functionEntityKey?: string; displayName?: string; logicalPath?: string };
      if (value.functionEntityKey && value.displayName) o.database.setDocument(`${o.runId}:function:${value.functionEntityKey}`, { displayName: value.displayName, logicalPath: value.logicalPath ?? "" });
    }
    const hash = digest(content);
    const evidenceId = `evidence:${digestOf({ runId: o.runId, tool: name, args, hash })}`;
    o.database.recordEvidence({ evidenceId, runId: o.runId, taskId: o.taskId, phase: this.phase, tool: name, args,
      hash, content, coverage: envelope.coverage });
    if (countSearch) {
      const queryArgs = { ...(args as Record<string, unknown>) };
      delete queryArgs.cursor; delete queryArgs.offset; delete queryArgs.limit;
      const family = digestOf({ tool: name, args: queryArgs });
      if (envelope.coverage.nextCursor === null) delete this.#pending[family];
      else this.#pending[family] = { tool: name, args, coverage: envelope.coverage };
      o.database.setDocument(`${o.taskId}:query-continuations`, this.#pending);
    }
    if (countSearch) this.#searched(name);
    for (const gap of envelope.coverage.gaps) this.observedGaps.add(gap);
    if (envelope.coverage.truncated) this.observedGaps.add(`${name}:truncated`);
    return { data: envelope.data, coverage: envelope.coverage, evidence: { evidenceId, hash } };
  }

  async validateLocation(location: RiskLocation): Promise<boolean> {
    // Reject hallucinated function/artifact/PC triples before they affect the risk ledger.
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const { data } = await this.query("arkreverse_get_disassembly", { functionEntityKey: location.functionEntityKey, offset, limit: 500 }, false);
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
