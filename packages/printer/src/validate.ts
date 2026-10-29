import { canonicalHash, type SirAstV1, type SirProgramV1 } from "@arkreverse/sir";
import type { LowLevelSourceV1, SourcePoint } from "./model.js";

export function validateLowLevelSource(source: LowLevelSourceV1, program?: SirProgramV1,
                                       ast?: SirAstV1): readonly string[] {
  const errors: string[] = [];
  if (source.schemaVersion !== 1 || source.kind !== "low-level-source" || source.language !== "arkir" ||
      source.languageVersion !== 1 || source.encoding !== "utf-8" || source.offsetUnit !== "utf-16-code-unit") {
    errors.push("low-level source envelope is invalid");
  }
  const { sourceId: _id, ...unsigned } = source;
  if (source.sourceId !== canonicalHash(unsigned)) errors.push("sourceId does not match canonical source content");
  const ids = new Set(source.spans.map((item) => item.spanId));
  if (ids.size !== source.spans.length) errors.push("source span IDs are not unique");
  for (const span of source.spans) {
    if (span.start.offset < 0 || span.end.offset < span.start.offset || span.end.offset > source.text.length) {
      errors.push(`span ${span.spanId} is outside the UTF-16 source bounds`); continue;
    }
    if (!samePoint(span.start, pointAt(source.text, span.start.offset)) ||
        !samePoint(span.end, pointAt(source.text, span.end.offset))) errors.push(`span ${span.spanId} has invalid line/column coordinates`);
    if (span.textHash !== canonicalHash(source.text.slice(span.start.offset, span.end.offset))) {
      errors.push(`span ${span.spanId} text hash differs from its source slice`);
    }
    if (span.parentSpanId !== null) {
      const parent = source.spans.find((item) => item.spanId === span.parentSpanId);
      if (parent === undefined || parent.start.offset > span.start.offset || parent.end.offset < span.end.offset) {
        errors.push(`span ${span.spanId} has an invalid parent`);
      }
    }
  }
  const operationSpans = source.spans.filter((item) => item.kind === "operation");
  if (operationSpans.length !== source.coverage.spannedOperations) errors.push("spanned operation coverage differs");
  if (program !== undefined) {
    const operations = new Set(program.functions.flatMap((item) => item.operations.map((op) => op.operationId)));
    const origins = new Set(program.originSets.map((item) => item.originSetId));
    if (source.sirId !== program.sirId || source.artifactId !== program.artifactId ||
        source.coverage.operations !== operations.size || source.coverage.functions !== program.functions.length) {
      errors.push("source identity or coverage differs from SIR");
    }
    if (operationSpans.length !== operations.size || operationSpans.some((item) => !operations.has(item.sourceEntityId))) {
      errors.push("source does not span every SIR operation exactly once");
    }
    if (source.spans.some((span) => span.originSetIds.some((id) => !origins.has(id)))) errors.push("source span has a dangling OriginSet");
  }
  if (ast !== undefined && source.astId !== ast.astId) errors.push("source AST identity differs from input");
  return [...new Set(errors)];
}

function pointAt(text: string, offset: number): SourcePoint {
  const prefix = text.slice(0, offset); const parts = prefix.split("\n");
  return { offset, line: parts.length, column: parts.at(-1)!.length };
}
function samePoint(left: SourcePoint, right: SourcePoint): boolean {
  return left.offset === right.offset && left.line === right.line && left.column === right.column;
}
