import { canonicalHash, compareText, dynamicConditionName, type AstFunctionPlan, type SirAstV1,
  type SirFunction, type SirOperation, type SirOriginSet, type SirProgramV1 } from "@arkreverse/sir";
import type { LowLevelSourceV1, SourceDiagnostic, SourcePoint, SourceSpan } from "./model.js";
import { validateLowLevelSource } from "./validate.js";

interface PendingSpan extends Omit<SourceSpan, "textHash"> { readonly textHash?: string }

class TextWriter {
  private chunks: string[] = [];
  private offset = 0;
  private line = 1;
  private column = 0;
  readonly spans: PendingSpan[] = [];

  write(value: string): void {
    this.chunks.push(value);
    this.offset += value.length;
    const lines = value.split("\n");
    if (lines.length === 1) this.column += value.length;
    else { this.line += lines.length - 1; this.column = lines.at(-1)!.length; }
  }
  point(): SourcePoint { return { offset: this.offset, line: this.line, column: this.column }; }
  mark(kind: SourceSpan["kind"], sourceEntityId: string, parentSpanId: string | null,
       originSetIds: readonly string[], emit: () => void): void {
    const start = this.point(); emit(); const end = this.point();
    this.spans.push({ spanId: `span:${kind}:${sourceEntityId}`, kind, sourceEntityId, parentSpanId,
      start, end, originSetIds: [...new Set(originSetIds)].sort(compareText) });
  }
  finish(): string { return this.chunks.join(""); }
}

export function printLowLevelSource(program: SirProgramV1, ast: SirAstV1): LowLevelSourceV1 {
  if (ast.sirId !== program.sirId) throw new Error("Cannot print AST and SIR with different source identities");
  const astFunctions = new Map(ast.functions.map((item) => [item.functionId, item]));
  const origins = new Map(program.originSets.map((item) => [item.originSetId, item]));
  const writer = new TextWriter();
  const diagnostics: SourceDiagnostic[] = [];
  writer.write("arkir 1\n");
  writer.write(`artifact ${quoted(program.artifactId)}\n`);
  writer.write(`sir ${quoted(program.sirId)}\n\n`);
  for (const fn of program.functions) {
    const plan = astFunctions.get(fn.functionId);
    if (plan === undefined) throw new Error(`AST is missing function ${fn.functionId}`);
    printFunction(writer, fn, plan, diagnostics);
  }
  const text = writer.finish();
  const spans: SourceSpan[] = writer.spans.map((span) => ({ ...span, textHash: canonicalHash(
    text.slice(span.start.offset, span.end.offset)) }));
  const operationSpans = spans.filter((item) => item.kind === "operation");
  const exactOriginOperationSpans = operationSpans.filter((span) => span.originSetIds.some(
    (id) => origins.get(id)?.precision === "instruction_exact")).length;
  const coverage = { functions: program.functions.length, operations: program.coverage.operations,
    spannedOperations: operationSpans.length, exactOriginOperationSpans,
    opaqueOperations: program.coverage.opaqueOperations, degradedRegions: ast.coverage.degradedRegions };
  const status = program.status === "complete" && program.semantics === "complete" && diagnostics.length === 0
    ? "reviewable" as const : "analysis_only" as const;
  const unsigned = { schemaVersion: 1 as const, kind: "low-level-source" as const,
    canonicalization: "canonical-json-v1" as const, language: "arkir" as const, languageVersion: 1 as const,
    encoding: "utf-8" as const, offsetUnit: "utf-16-code-unit" as const,
    artifactId: program.artifactId, sirId: program.sirId, astId: ast.astId, status, text, spans,
    diagnostics: diagnostics.sort((a, b) => compareText(a.functionId, b.functionId) ||
      compareText(a.sourceEntityId, b.sourceEntityId) || compareText(a.code, b.code)), coverage };
  const result: LowLevelSourceV1 = { ...unsigned, sourceId: canonicalHash(unsigned) };
  const errors = validateLowLevelSource(result, program, ast);
  if (errors.length > 0) throw new Error(`Low-level source invariant failure: ${errors.join("; ")}`);
  return result;
}

function printFunction(writer: TextWriter, fn: SirFunction, plan: AstFunctionPlan,
                       diagnostics: SourceDiagnostic[]): void {
  const functionSpanId = `span:function:${fn.functionId}`;
  const operationById = new Map(fn.operations.map((item) => [item.operationId, item]));
  const originIdsByValue = new Map(fn.operations.flatMap((item) =>
    item.resultValueIds.map((valueId) => [valueId, item.originSetIds] as const)));
  const bindingByValue = new Map(plan.bindings.flatMap((item) => item.valueId === null ? [] : [[item.valueId, item.name] as const]));
  const bindingById = new Map(plan.bindings.map((item) => [item.bindingId, item.name]));
  const originIds = fn.operations.flatMap((item) => item.originSetIds);
  if (fn.importStatus === "partial") diagnostics.push({ severity: "warning", code: "PARTIAL_FUNCTION",
    functionId: fn.functionId, sourceEntityId: fn.functionId,
    message: "The backend graph is partial; this function is emitted for analysis only." });
  for (const region of plan.regionNodes.filter((item) => item.status === "degraded")) diagnostics.push({
    severity: "warning", code: "DEGRADED_REGION", functionId: fn.functionId, sourceEntityId: region.regionId,
    message: region.reason });
  for (const transfer of plan.transfers.filter((item) => item.kind === "unclassified")) diagnostics.push({
    severity: "warning", code: "UNCLASSIFIED_TRANSFER", functionId: fn.functionId,
    sourceEntityId: transfer.edgeId, message: "The CFG transfer lacks enough evidence for a structured classification." });
  for (const unresolved of plan.unresolvedPhiOperands) diagnostics.push({ severity: "warning", code: "UNRESOLVED_PHI",
    functionId: fn.functionId, sourceEntityId: unresolved.operationId,
    message: `Phi operand ${unresolved.operandIndex} remains unresolved (${unresolved.reason}).` });

  writer.mark("function", fn.functionId, null, originIds, () => {
    writer.write(`function ${quoted(fn.name)} id=${quoted(fn.functionId)} target=${fn.target} ` +
      `graph=${fn.importStatus} semantics=${fn.semantics} {\n`);
    if (plan.bindings.length > 0) {
      writer.write("  bindings ");
      writer.write(plan.bindings.map((item) => `${item.name}:${item.kind}=${item.valueId === null ? "scratch" : valueToken(item.valueId)}`).join(", "));
      writer.write("\n");
    }
    for (const region of plan.regionNodes) {
      writer.write(`  region ${quoted(region.regionId)} kind=${region.kind} status=${region.status}` +
        ` blocks=[${region.childNodeIds.map(quoted).join(",")}] reason=${quoted(region.reason)}\n`);
    }
    for (const block of fn.blocks) {
      const blockOrigins = block.operationIds.flatMap((id) => operationById.get(id)?.originSetIds ?? []);
      writer.mark("block", block.blockId, functionSpanId, blockOrigins, () => {
        writer.write(`  block ${quoted(block.blockId)} rpo=${block.rpoIndex}` +
          ` preds=[${block.predecessorEdgeIds.map(quoted).join(",")}] succs=[${block.successorEdgeIds.map(quoted).join(",")}] {\n`);
        for (const operationId of block.operationIds) {
          const operation = operationById.get(operationId)!;
          if (operation.semanticStatus === "opaque") diagnostics.push({ severity: "warning", code: "OPAQUE_OPERATION",
            functionId: fn.functionId, sourceEntityId: operation.operationId,
            message: `${operation.opcode.name} has no reviewed semantic lowering and remains explicit.` });
          writer.mark("operation", operation.operationId, `span:block:${block.blockId}`, operation.originSetIds, () => {
            writer.write(`    ${formatOperation(operation, bindingByValue)}\n`);
          });
        }
        for (const edgeId of block.successorEdgeIds) {
          const transfer = plan.transfers.find((item) => item.edgeId === edgeId);
          const edge = fn.edges.find((item) => item.edgeId === edgeId)!;
          writer.write(`    transfer ${transfer?.kind ?? "unclassified"} edge=${quoted(edgeId)} to=${quoted(edge.toBlockId)}` +
            ` evidence=${transfer?.evidence ?? edge.evidence}\n`);
          const copies = plan.edgeCopies.find((item) => item.edgeId === edgeId);
          if (copies !== undefined && copies.sequentialMoves.length > 0) {
            const copyOrigins = copies.parallelCopies.flatMap((copy) => [
              ...(originIdsByValue.get(copy.targetValueId) ?? []), ...(originIdsByValue.get(copy.sourceValueId) ?? [])]);
            writer.mark("edge-copy", edgeId, `span:block:${block.blockId}`, copyOrigins, () => {
              for (const move of copies.sequentialMoves) writer.write(`    copy ${bindingById.get(move.targetBindingId) ?? quoted(move.targetBindingId)}` +
                ` <- ${move.source.kind === "binding" ? bindingById.get(move.source.id) ?? quoted(move.source.id) :
                  reference(move.source.id, bindingByValue)} reason=${move.reason}\n`);
            });
          }
        }
        writer.write("  }\n");
      });
    }
    writer.write("}\n\n");
  });
}

function formatOperation(operation: SirOperation, bindings: ReadonlyMap<string, string>): string {
  const result = operation.resultValueIds.map((id) => reference(id, bindings)).join(", ");
  const operands = operation.operandValueIds.map((id, index) =>
    `${operation.operandRoles[index] ?? `input${index}`}=${reference(id, bindings)}`);
  const condition = operation.conditionCode === null ? "" :
    ` cc.${dynamicConditionName(operation.conditionCode) ?? "unknown"}#${operation.conditionCode}`;
  const immediates = operation.immediates.map((item) => `imm${item.index}=u${item.bitWidth}(${item.value})`);
  const payload = operation.payload.values.map(formatPayload);
  const phi = operation.phiOperands.map((item) => `phi${item.operandIndex}={value:${reference(item.valueId, bindings)},` +
    `kind:${item.kind},edge:${item.edgeId === null ? "null" : quoted(item.edgeId)},status:${item.status}}`);
  const flags = Object.entries(operation.effects).filter(([, value]) => value === true).map(([name]) => name);
  return `${result} = ${operation.kind}${condition}(${[...operands, ...immediates, ...payload, ...phi].join(", ")}) ` +
    `[${operation.opcode.isa}:${operation.opcode.name}#${operation.opcode.value}] semantic=${operation.semanticStatus} ` +
    `effects(reads=[${operation.effects.reads.join(",")}],writes=[${operation.effects.writes.join(",")}],flags=[${flags.join(",")}])`;
}

function formatPayload(value: SirOperation["payload"]["values"][number]): string {
  if (value.kind === "string") return `string=${quoted(value.displayText)}`;
  if (value.kind === "function") return `function=${quoted(value.backendRawName)}`;
  if (value.kind === "literal-array") return `literal_array=${quoted(value.rawEntityKey ?? "unbound")}`;
  if (value.kind === "class") return `class=${quoted(value.displayName ?? value.rawEntityKey ?? "unbound")}`;
  return `constant=type${value.typeId}bits(0x${value.bitsHex})`;
}

function reference(valueId: string, bindings: ReadonlyMap<string, string>): string {
  return bindings.get(valueId) ?? valueToken(valueId);
}
function valueToken(valueId: string): string { return `%${quoted(valueId)}`; }
function quoted(value: string): string { return JSON.stringify(value); }

export function originSetsForSpan(span: SourceSpan, program: SirProgramV1): readonly SirOriginSet[] {
  const origins = new Map(program.originSets.map((item) => [item.originSetId, item]));
  return span.originSetIds.flatMap((id) => origins.get(id) ?? []);
}
