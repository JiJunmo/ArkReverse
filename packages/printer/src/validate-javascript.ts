import * as ts from "typescript";
import { canonicalHash, type SirAstV1, type SirProgramV1 } from "@arkreverse/sir";
import type { JavaScriptSourceV1, LowLevelSourceV1, SourcePoint } from "./model.js";

export function inspectJavaScriptSyntax(text: string, options: { readonly module?: boolean;readonly parsed?:ts.SourceFile } = {}): readonly string[] {
  if(options.parsed&&options.parsed.text!==text)throw new Error("Source syntax tree belongs to another text revision");
  const parsed = options.parsed??ts.createSourceFile("source.js", text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const diagnostics = (parsed as ts.SourceFile & { readonly parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  const errors = diagnostics.map(value => ts.flattenDiagnosticMessageText(value.messageText, "\n"));
  if (options.module) {
    const locals=new Set<string>(), exported=new Set<string>();
    const add=(name:string)=>{if(locals.has(name))errors.push(`Duplicate module binding: ${name}`);locals.add(name)};
    for(const statement of parsed.statements){
      if((ts.isFunctionDeclaration(statement)||ts.isClassDeclaration(statement))&&statement.name)add(statement.name.text);
      if(ts.isVariableStatement(statement))for(const declaration of statement.declarationList.declarations)if(ts.isIdentifier(declaration.name))add(declaration.name.text);
      if(ts.isImportDeclaration(statement)&&statement.importClause){const clause=statement.importClause;
        if(clause.name)add(clause.name.text);const bindings=clause.namedBindings;
        if(bindings&&ts.isNamespaceImport(bindings))add(bindings.name.text);
        else if(bindings)for(const element of bindings.elements)add(element.name.text);
      }
    }
    for(const statement of parsed.statements)if(ts.isExportDeclaration(statement)&&statement.exportClause&&ts.isNamedExports(statement.exportClause)){
      for(const element of statement.exportClause.elements){
        if(exported.has(element.name.text))errors.push(`Duplicate module export: ${element.name.text}`);exported.add(element.name.text);
        const local=(element.propertyName??element.name).text;
        if(!statement.moduleSpecifier&&!locals.has(local))errors.push(`Export has no local declaration: ${local}`);
      }
    }
  }
  return errors;
}

export function validateJavaScriptSource(source: JavaScriptSourceV1, program?: SirProgramV1,
                                         ast?: SirAstV1, fallback?: LowLevelSourceV1): readonly string[] {
  const errors: string[] = [];
  if (source.schemaVersion !== 1 || source.kind !== "javascript-source" || source.language !== "javascript" ||
      source.languageVersion !== "es2022" || source.encoding !== "utf-8" || source.offsetUnit !== "utf-16-code-unit") {
    errors.push("JavaScript source envelope is invalid");
  }
  const { sourceId: _id, ...unsigned } = source;
  if (source.sourceId !== canonicalHash(unsigned)) errors.push("JavaScript sourceId does not match canonical content");
  const parsed = ts.createSourceFile("recovered.js", source.text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const parseDiagnostics = (parsed as ts.SourceFile & { readonly parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (parseDiagnostics.length > 0 || source.syntax.status !== "valid" || source.syntax.diagnostics.length > 0) {
    errors.push("JavaScript source does not parse cleanly");
  }
  const spans = source.functions.flatMap((item) => [item.functionSpan, ...item.operationSpans].filter(
    (span): span is NonNullable<typeof span> => span !== null));
  if (new Set(spans.map((item) => item.spanId)).size !== spans.length) errors.push("JavaScript span IDs are not unique");
  for (const span of spans) {
    if (span.start.offset < 0 || span.end.offset < span.start.offset || span.end.offset > source.text.length) {
      errors.push(`JavaScript span ${span.spanId} is outside source bounds`); continue;
    }
    if (!samePoint(span.start, pointAt(source.text, span.start.offset)) ||
        !samePoint(span.end, pointAt(source.text, span.end.offset))) errors.push(`JavaScript span ${span.spanId} has invalid coordinates`);
    if (span.textHash !== canonicalHash(source.text.slice(span.start.offset, span.end.offset))) {
      errors.push(`JavaScript span ${span.spanId} text hash differs`);
    }
  }
  const emitted = source.functions.filter((item) => item.status === "emitted");
  const represented = emitted.flatMap((item) => item.representedOperationIds);
  if (parsed.statements.filter(ts.isFunctionDeclaration).length !== emitted.length) {
    errors.push("parsed JavaScript function count differs from emitted results");
  }
  for (const fn of source.functions) {
    if (fn.status === "emitted") {
      if (fn.emittedName === null || fn.functionSpan === null || fn.reasons.length !== 0 ||
          fn.operationSpans.length !== fn.representedOperationIds.length ||
          fn.operationSpans.some((span) => !fn.representedOperationIds.includes(span.sourceEntityId) ||
            span.parentSpanId !== fn.functionSpan?.spanId || span.start.offset < fn.functionSpan.start.offset ||
            span.end.offset > fn.functionSpan.end.offset)) errors.push(`emitted function ${fn.functionId} has inconsistent mappings`);
    } else if (fn.emittedName !== null || fn.functionSpan !== null || fn.operationSpans.length !== 0 ||
        fn.representedOperationIds.length !== 0 || fn.reasons.length === 0) {
      errors.push(`unsupported function ${fn.functionId} has inconsistent fallback state`);
    }
  }
  if (new Set(represented).size !== represented.length) errors.push("a JavaScript operation is represented more than once");
  if (source.coverage.emittedFunctions !== emitted.length ||
      source.coverage.unsupportedFunctions !== source.functions.length - emitted.length ||
      source.coverage.representedOperations !== represented.length) errors.push("JavaScript coverage differs from functions");
  const expectedStatus = emitted.length === 0 ? "none" : emitted.length === source.functions.length ? "complete" : "partial";
  if (source.status !== expectedStatus) errors.push("JavaScript status differs from function results");
  if (program !== undefined) {
    const operations = new Set(program.functions.flatMap((item) => item.operations.map((operation) => operation.operationId)));
    const origins = new Set(program.originSets.map((item) => item.originSetId));
    if (source.sirId !== program.sirId || source.artifactId !== program.artifactId ||
        source.coverage.functions !== program.functions.length || source.coverage.operations !== operations.size) {
      errors.push("JavaScript identity or coverage differs from SIR");
    }
    if (represented.some((id) => !operations.has(id)) || spans.some((span) =>
      span.originSetIds.some((id) => !origins.has(id)))) errors.push("JavaScript mapping has a dangling SIR relation");
  }
  if (ast !== undefined && source.astId !== ast.astId) errors.push("JavaScript AST identity differs from input");
  if (fallback !== undefined && source.fallbackSourceId !== fallback.sourceId) errors.push("JavaScript fallback identity differs");
  return [...new Set(errors)];
}

function pointAt(text: string, offset: number): SourcePoint {
  const prefix = text.slice(0, offset); const lines = prefix.split("\n");
  return { offset, line: lines.length, column: lines.at(-1)!.length };
}
function samePoint(left: SourcePoint, right: SourcePoint): boolean {
  return left.offset === right.offset && left.line === right.line && left.column === right.column;
}
