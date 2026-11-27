import * as ts from "typescript";
import type { JavaScriptSourceOrigins } from "./source-origins.js";
import { ASYNC_PROTOCOL_KINDS, CALL_WITH_RECEIVER_KINDS, CALL_WITH_UNDEFINED_RECEIVER_KINDS,
  analyzeAsyncProtocol, planFunctionEmission,
  requiresControlFlowDispatcher, controlFlowDispatcherReasons, reachableFunctionBlocks, branchSide,
  roleValue, callArgumentValueIds, unsignedImmediate, payloadString, observable,
  resultDefinitions, isI64Zero, type AsyncProtocolAnalysis, type AsyncBranchOverride,
  type AcyclicControlFlowPlan, type NaturalLoopControlFlowPlan, type InlineLiteralBuilderPlan,
  type DirectMethodCallPlan } from "@arkreverse/recover";
import { emitNormalControlFlow } from "./normal-control-flow.js";
import { createRestArgumentsHelpers } from "./javascript-expression.js";
import { RECOVERABLE_EXPRESSION_KINDS_V1, recoverOperationExpressionV1,
  FUNCTION_OBJECT_PARAMETER, NEW_TARGET_PARAMETER, THIS_VALUE_PARAMETER, FORWARDED_ARGUMENTS,
  type RecoveredExpressionV1, type RecoveredIntrinsic, type RecoveryContextV1,
  type BindingFacts, type FunctionBindingFacts } from "@arkreverse/recover";
import { canonicalHash, compareText, type AstFunctionPlan, type AstRegionNode, type SirAstV1,
  type SirFunction, type SirOperation, type SirProgramV1 } from "@arkreverse/sir";
import { APPLY_INTRINSIC_HELPER, ASSERT_OBJECT_INTRINSIC_HELPER, CALL_INTRINSIC_HELPER, CONSTRUCT_INTRINSIC_HELPER,
  DEFINE_OWN_INTRINSIC_HELPER, GET_ITERATOR_INTRINSIC_HELPER, LOAD_GLOBAL_INTRINSIC_HELPER,
  CREATE_CLOSURE_INTRINSIC_HELPER, FUNCTION_BODY_REGISTRY, HOLE_INTRINSIC_VALUE,
  LEXICAL_ENVIRONMENT_PARAMETER, POP_LEXICAL_ENVIRONMENT_HELPER, PUSH_LEXICAL_ENVIRONMENT_HELPER,
  LOAD_LOCAL_MODULE_INTRINSIC_HELPER, MODULE_CELL_REGISTRY, STORE_LOCAL_MODULE_INTRINSIC_HELPER,
  EXTERNAL_MODULE_REGISTRY, LOAD_EXTERNAL_MODULE_INTRINSIC_HELPER, MODULE_IMPORT_REGISTRY,
  CLASS_OBJECT_REGISTRY, CREATE_CLASS_INTRINSIC_HELPER, CREATE_METHOD_INTRINSIC_HELPER,
  DEFINE_ACCESSOR_INTRINSIC_HELPER, SUPER_CALL_INTRINSIC_HELPER, SUPER_GET_INTRINSIC_HELPER,
  SUPER_SET_INTRINSIC_HELPER, SUPER_CORRECT_CALL_INTRINSIC_HELPER,
  createApplyIntrinsicHelper, createAssertObjectIntrinsicHelper, createCallIntrinsicHelper,
  createClassRuntimeHelpers, createClosureRuntimeHelpers, createLexicalRuntimeHelpers, createModuleRuntimeHelpers,
  createConstructIntrinsicHelper, createDefineOwnIntrinsicHelper, createGetIteratorIntrinsicHelper,
  createLoadGlobalIntrinsicHelper,
  recoveredExpressionToJavaScript, type ModuleRuntimeImportBinding } from "./javascript-expression.js";
import type { JavaScriptApplicationFunctionResult, JavaScriptApplicationSourceV1, JavaScriptFunctionResult,
  JavaScriptSourceV1, SourcePoint, SourceSpan } from "./model.js";
import { printLowLevelSource } from "./writer.js";
import { validateJavaScriptSource } from "./validate-javascript.js";

interface StatementRecord { readonly operationIds: readonly string[]; readonly statement: ts.Statement }
interface BuiltFunction {
  readonly functionId: string; readonly displayName: string; readonly emittedName: string;
  readonly declaration: ts.FunctionDeclaration; readonly statementRecords: readonly StatementRecord[];
  readonly parameterOperationIds: readonly string[]; readonly representedOperationIds: readonly string[];
  readonly requiredIntrinsics: ReadonlySet<RecoveredIntrinsic>;
  readonly controlFlow: NonNullable<JavaScriptApplicationFunctionResult["controlFlow"]>;
}
interface ApplicationAttempt {
  readonly fn: SirFunction;
  reasons: string[];
  built?: BuiltFunction;
}
const SUPPORTED_KINDS = new Set([
  ...[...RECOVERABLE_EXPRESSION_KINDS_V1].filter((kind) => !["Literal.Hole", "Binding.LexicalLoad",
    "Binding.LexicalStore", "Guard.DefinedLexical", "Definition.Function", "Binding.LocalModuleLoad",
    "Binding.ModuleStore", "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad", "Definition.Class",
    "Definition.Method", "Dyn.DefineGetterSetterByValue", "Dyn.Supercallthisrange",
    "Dyn.Ldsuperbyname", "Dyn.Stsuperbyname", "Dyn.Ldsuperbyvalue", "Dyn.Stsuperbyvalue", "Guard.SuperCorrectCall", "Dyn.SuperCallForwardAllArgs"].includes(kind)),
  "Core.Parameter", "Core.Nop", "Control.If",
  "Core.CatchPhi", "Control.Jump", "Control.Return", "Control.ReturnUndefined", "Control.Throw",
]);
for (const kind of ASYNC_PROTOCOL_KINDS) SUPPORTED_KINDS.add(kind);
const APPLICATION_RUNTIME_KINDS = new Set(["Literal.Hole", "Binding.LexicalLoad", "Binding.LexicalStore",
  "Guard.DefinedLexical", "Definition.Function", "Environment.Push", "Environment.Pop",
  "Binding.LocalModuleLoad", "Binding.ModuleStore", "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad"]);
for (const kind of ["Dyn.CopyRestArgs", "Dyn.ArraySpread", "Dyn.SuperCallSpread", "Binding.DynamicImport", "Binding.ModuleNamespace"])
  APPLICATION_RUNTIME_KINDS.add(kind);
for (const kind of APPLICATION_RUNTIME_KINDS) SUPPORTED_KINDS.delete(kind);
for (const kind of ["Definition.Class", "Definition.Method", "Dyn.DefineGetterSetterByValue",
  "Dyn.Supercallthisrange", "Dyn.Ldsuperbyname", "Dyn.Stsuperbyname", "Dyn.Ldsuperbyvalue", "Dyn.Stsuperbyvalue",
  "Guard.SuperCorrectCall", "Dyn.SuperCallForwardAllArgs"]) APPLICATION_RUNTIME_KINDS.add(kind);
const CONTEXTUAL_JAVASCRIPT_KINDS = new Set(["Core.Phi", "Core.CatchPhi", "Control.If", "Control.Jump",
  ...ASYNC_PROTOCOL_KINDS]);

export type JavaScriptOperationSupport = "direct" | "contextual" | "application-runtime" | "unsupported";

export interface JavaScriptOperationCapability {
  readonly kind: string;
  readonly support: JavaScriptOperationSupport;
  readonly reason: string;
}

/**
 * Reports the JavaScript backend's declared support boundary for one lowered SIR operation kind.
 * This is an inventory API, not a promise that an arbitrary function containing the operation can
 * be emitted: control-flow shape, Phi bindings, operand arity and payload evidence are validated later.
 */
export function getJavaScriptOperationCapability(kind: string,
                                                  applicationRuntime = true): JavaScriptOperationCapability {
  if (CONTEXTUAL_JAVASCRIPT_KINDS.has(kind) && SUPPORTED_KINDS.has(kind)) {
    return { kind, support: "contextual",
      reason: "The operation is emitted only when its reviewed control-flow or adjacent-operation pattern matches." };
  }
  if (SUPPORTED_KINDS.has(kind)) {
    return { kind, support: "direct",
      reason: "The JavaScript backend has a direct reviewed mapping for this lowered operation kind." };
  }
  if (applicationRuntime && APPLICATION_RUNTIME_KINDS.has(kind)) {
    return { kind, support: "application-runtime",
      reason: "The operation is emitted in full-application mode with module, closure, class or lexical runtime context." };
  }
  return { kind, support: "unsupported",
    reason: "The JavaScript backend has no reviewed mapping for this lowered operation kind." };
}
const CONDITION_KINDS = new Set(["Dyn.LessThan", "Dyn.LessThanOrEqual", "Dyn.GreaterThan",
  "Dyn.GreaterThanOrEqual", "Dyn.Equal", "Dyn.NotEqual", "Dyn.StrictEqual", "Dyn.StrictNotEqual"]);
CONDITION_KINDS.add("Dyn.IsTrue"); CONDITION_KINDS.add("Dyn.IsFalse");
export function printJavaScriptSource(program: SirProgramV1, ast: SirAstV1,
                                      context?: RecoveryContextV1): JavaScriptSourceV1 {
  if (ast.sirId !== program.sirId) throw new Error("Cannot adapt AST and SIR with different source identities");
  if (context !== undefined && context.artifactId !== program.artifactId)
    throw new Error("Cannot adapt SIR with recovery context from a different artifact");
  const fallback = printLowLevelSource(program, ast);
  const plans = new Map(ast.functions.map((item) => [item.functionId, item]));
  const usedNames = new Set<string>([APPLY_INTRINSIC_HELPER, ASSERT_OBJECT_INTRINSIC_HELPER, CALL_INTRINSIC_HELPER,
    CONSTRUCT_INTRINSIC_HELPER, DEFINE_OWN_INTRINSIC_HELPER, GET_ITERATOR_INTRINSIC_HELPER,
    LOAD_GLOBAL_INTRINSIC_HELPER]);
  const attempts = program.functions.map((fn, index) => {
    const plan = plans.get(fn.functionId);
    if (plan === undefined) return { fn, reasons: [`AST is missing function ${fn.functionId}.`] };
    const asyncProtocol = analyzeAsyncProtocol(fn);
    const reasons = capabilityReasons(fn, plan, asyncProtocol);
    if (reasons.length > 0) return { fn, reasons };
    const emittedName = uniqueIdentifier(fn.name, index, usedNames);
    try { return { fn, built: buildFunction(fn, plan, emittedName, context, asyncProtocol), reasons: [] as string[] }; }
    catch (error) { return { fn, reasons: [error instanceof Error ? error.message : String(error)] }; }
  });
  const built = attempts.flatMap((item) => item.built ?? []);
  const helperStatements = [
    ...(built.some((item) => item.requiredIntrinsics.has("call")) ? [createCallIntrinsicHelper()] : []),
    ...(built.some((item) => item.requiredIntrinsics.has("apply")) ? [createApplyIntrinsicHelper()] : []),
    ...(built.some((item) => item.requiredIntrinsics.has("load-global")) ? [createLoadGlobalIntrinsicHelper()] : []),
    ...(built.some((item) => item.requiredIntrinsics.has("construct")) ? [createConstructIntrinsicHelper()] : []),
    ...(built.some((item) => item.requiredIntrinsics.has("define-own")) ? [createDefineOwnIntrinsicHelper()] : []),
    ...(built.some((item) => item.requiredIntrinsics.has("assert-object") ||
      item.requiredIntrinsics.has("get-iterator")) ? [createAssertObjectIntrinsicHelper()] : []),
    ...(built.some((item) => item.requiredIntrinsics.has("get-iterator")) ? [createGetIteratorIntrinsicHelper()] : []),
  ];
  const sourceFile = ts.factory.updateSourceFile(ts.createSourceFile("recovered.js", "", ts.ScriptTarget.ES2022,
    false, ts.ScriptKind.JS), [...helperStatements, ...built.map((item) => item.declaration)]);
  const text = built.length === 0 ? "" : ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(sourceFile);
  const parsed = ts.createSourceFile("recovered.js", text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const parseDiagnostics = getParseDiagnostics(parsed);
  const parsedFunctions = new Map(parsed.statements.filter(ts.isFunctionDeclaration)
    .flatMap((node) => node.name === undefined ? [] : [[node.name.text, node] as const]));
  const originsByOperation = new Map(program.functions.flatMap((fn) =>
    fn.operations.map((operation) => [operation.operationId, operation.originSetIds] as const)));
  const emittedResults = new Map<string, JavaScriptFunctionResult>();
  built.forEach((item) => {
    const node = parsedFunctions.get(item.emittedName);
    if (node === undefined || node.body === undefined || item.declaration.body === undefined) return;
    const functionSpan = spanFromNode(parsed, node, "function", item.functionId, null,
      item.representedOperationIds.flatMap((id) => originsByOperation.get(id) ?? []), text);
    const operationSpans: SourceSpan[] = [];
    item.parameterOperationIds.forEach((operationId, parameterIndex) => {
      const parameter = node.parameters[parameterIndex];
      if (parameter !== undefined) operationSpans.push(spanFromNode(parsed, parameter, "operation", operationId,
        functionSpan.spanId, originsByOperation.get(operationId) ?? [], text));
    });
    const originals = collectStatements(item.declaration.body);
    const emitted = collectStatements(node.body);
    const indexes = new Map(originals.map((statement, statementIndex) => [statement, statementIndex]));
    for (const record of item.statementRecords) {
      const statementIndex = indexes.get(record.statement);
      const statement = statementIndex === undefined ? undefined : emitted[statementIndex];
      if (statement === undefined || statement.kind !== record.statement.kind) continue;
      for (const operationId of record.operationIds) operationSpans.push(spanFromNode(parsed, statement, "operation",
        operationId, functionSpan.spanId, originsByOperation.get(operationId) ?? [], text));
    }
    const uniqueOperationSpans = [...new Map(operationSpans.map((span) => [span.sourceEntityId, span])).values()];
    emittedResults.set(item.functionId, { functionId: item.functionId, displayName: item.displayName,
      emittedName: item.emittedName, status: "emitted", reasons: [], functionSpan,
      operationSpans: uniqueOperationSpans.sort((a, b) => a.start.offset - b.start.offset || compareText(a.spanId, b.spanId)),
      representedOperationIds: item.representedOperationIds });
  });
  const functions = attempts.map(({ fn, reasons }) => emittedResults.get(fn.functionId) ?? {
    functionId: fn.functionId, displayName: fn.name, emittedName: null, status: "unsupported" as const,
    reasons, functionSpan: null, operationSpans: [], representedOperationIds: [] });
  const emittedFunctions = functions.filter((item) => item.status === "emitted").length;
  const representedOperations = functions.reduce((count, item) => count + item.representedOperationIds.length, 0);
  const coverage = { functions: program.functions.length, emittedFunctions,
    unsupportedFunctions: program.functions.length - emittedFunctions, operations: program.coverage.operations,
    representedOperations };
  const status = emittedFunctions === 0 ? "none" as const : emittedFunctions === program.functions.length
    ? "complete" as const : "partial" as const;
  const syntax = { status: parseDiagnostics.length === 0 ? "valid" as const : "invalid" as const,
    diagnostics: parseDiagnostics };
  const unsigned = { schemaVersion: 1 as const, kind: "javascript-source" as const,
    canonicalization: "canonical-json-v1" as const, language: "javascript" as const,
    languageVersion: "es2022" as const, encoding: "utf-8" as const, offsetUnit: "utf-16-code-unit" as const,
    artifactId: program.artifactId, sirId: program.sirId, astId: ast.astId, fallbackSourceId: fallback.sourceId,
    status, syntax, text, functions, coverage };
  const result: JavaScriptSourceV1 = { ...unsigned, sourceId: canonicalHash(unsigned) };
  const errors = validateJavaScriptSource(result, program, ast, fallback);
  if (errors.length > 0) throw new Error(`JavaScript source invariant failure: ${errors.join("; ")}`);
  return result;
}

export interface JavaScriptApplicationUnit {
  readonly program: SirProgramV1;
  readonly ast: Pick<SirAstV1, "sirId" | "functions">;
}

export interface JavaScriptApplicationOptions {
  readonly functionBodiesOnly?: boolean;
  readonly creationExpression?: (ownerKey: string, expression: import("./javascript-expression.js").RecoveredCreationExpression, baseClass?: ts.Expression) => ts.Expression | undefined;
  readonly structuredMemberOperationIds?: ReadonlySet<string>;
  readonly moduleInitDeclarationTargets?: ReadonlyMap<string, string>;
  readonly sourceOrigins?: JavaScriptSourceOrigins;
  readonly bindingFacts?: BindingFacts;
  /** Limit generated module-import bindings to the source modules represented by this output chunk. */
  readonly moduleNames?: readonly string[];
  /** Exact user-owned names keyed by raw function identity. This never mutates recovery facts. */
  readonly nameOverlays?: ReadonlyMap<string, string>;
}

function buildJavaScriptApplication(units: readonly JavaScriptApplicationUnit[],
                                           context: RecoveryContextV1,
                                           options: JavaScriptApplicationOptions): { sourceFile: ts.SourceFile; attempts: ApplicationAttempt[] } {
  const artifactIds = new Set(units.map((item) => item.program.artifactId));
  if (artifactIds.size > 1 || (artifactIds.size === 1 && !artifactIds.has(context.artifactId)))
    throw new Error("Application SIR and recovery context do not describe the same artifact.");
  const summaryByKey = new Map(context.functions.map((item) => [item.rawEntityKey, item]));
  const usedNames = new Set<string>([APPLY_INTRINSIC_HELPER, ASSERT_OBJECT_INTRINSIC_HELPER,
    CALL_INTRINSIC_HELPER, CONSTRUCT_INTRINSIC_HELPER, CREATE_CLOSURE_INTRINSIC_HELPER,
    DEFINE_OWN_INTRINSIC_HELPER, FUNCTION_BODY_REGISTRY, GET_ITERATOR_INTRINSIC_HELPER,
    HOLE_INTRINSIC_VALUE, LEXICAL_ENVIRONMENT_PARAMETER, LOAD_GLOBAL_INTRINSIC_HELPER,
    LOAD_LOCAL_MODULE_INTRINSIC_HELPER, MODULE_CELL_REGISTRY, POP_LEXICAL_ENVIRONMENT_HELPER,
    PUSH_LEXICAL_ENVIRONMENT_HELPER, STORE_LOCAL_MODULE_INTRINSIC_HELPER, EXTERNAL_MODULE_REGISTRY,
    LOAD_EXTERNAL_MODULE_INTRINSIC_HELPER, MODULE_IMPORT_REGISTRY, FUNCTION_OBJECT_PARAMETER,
    NEW_TARGET_PARAMETER, THIS_VALUE_PARAMETER, CLASS_OBJECT_REGISTRY, CREATE_CLASS_INTRINSIC_HELPER,
    CREATE_METHOD_INTRINSIC_HELPER, DEFINE_ACCESSOR_INTRINSIC_HELPER, SUPER_CALL_INTRINSIC_HELPER,
    SUPER_GET_INTRINSIC_HELPER, SUPER_SET_INTRINSIC_HELPER, SUPER_CORRECT_CALL_INTRINSIC_HELPER,
    "__ark_objectFromBuffer", "__ark_dynamicImport", "__ark_getModuleNamespace", "__ark_moduleNamespaces", "__ark_superSpread",
    "__ark_restArgs", "__ark_copyRestArray", "__ark_arraySpread", "__ark_registerNativeClass", "__ark_nativeMethods", "__ark_nativeMethod", "__ark_nativeDescriptor",
    "__ark_nativeHomeSet", "__ark_nativeHomeGet", "__ark_nativeClassAdd", FORWARDED_ARGUMENTS]);
  const holeCheckedCells = new Set<string>();
  if (options.bindingFacts) {
    for (const unit of units) for (const fn of unit.program.functions) {
      const fnBindings = options.bindingFacts.functions.get(fn.functionId);
      if (!fnBindings) continue;
      const defs = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
      const resolve = (id: string | undefined, seen = new Set<string>()): SirOperation | undefined => {
        if (!id || seen.has(id)) return;
        seen.add(id);
        const op = defs.get(id);
        return op?.kind === "Core.Move" ? resolve(op.operandValueIds[0], seen) : op;
      };
      for (const op of fn.operations) {
        if (op.kind !== "Guard.DefinedLexical" || fnBindings.initializedGuards.has(op.operationId)) continue;
        const load = resolve(roleValue(op, "value"));
        const read = load && fnBindings.reads.get(load.operationId);
        const cellId = read?.kind === "identifier" ? read.cellId : undefined;
        if (cellId) holeCheckedCells.add(cellId);
      }
    }
  }
  const attempts: ApplicationAttempt[] = units.flatMap((unit): ApplicationAttempt[] => {
    if (unit.ast.sirId !== unit.program.sirId) throw new Error("Application AST and SIR identities differ.");
    const plans = new Map(unit.ast.functions.map((item) => [item.functionId, item]));
    return unit.program.functions.map((fn) => {
      const plan = plans.get(fn.functionId);
      const asyncProtocol = options.bindingFacts?.functions.get(fn.functionId)?.protocol ?? analyzeAsyncProtocol(fn);
      const reasons = plan === undefined
        ? [`AST is missing function ${fn.functionId}.`] : capabilityReasons(fn, plan, asyncProtocol, true);
      const summary = fn.rawFunctionEntityKey === null ? undefined : summaryByKey.get(fn.rawFunctionEntityKey);
      if (summary === undefined) reasons.push(`Function ${fn.functionId} is absent from the recovery context.`);
      if (plan === undefined || summary === undefined || reasons.length > 0) return { fn, reasons };
      const emittedName = uniqueIdentifier(`__ark_impl_${summary.entityId}`, Number(summary.entityId), usedNames);
      try { return { fn, built: buildFunction(fn, plan, emittedName, context, asyncProtocol, true, options.nameOverlays,
        options.bindingFacts?.functions.get(fn.functionId), options.sourceOrigins, options.creationExpression, options.structuredMemberOperationIds, holeCheckedCells, options.moduleInitDeclarationTargets),
        reasons: [] as string[] }; }
      catch (error) { return { fn, reasons: [error instanceof Error ? error.message : String(error)] }; }
    });
  });
  let changed = true;
  while (changed) {
    changed = false; const available = new Set(attempts.flatMap((item) => item.built === undefined ||
      item.fn.rawFunctionEntityKey === null ? [] : [item.fn.rawFunctionEntityKey]));
    for (const attempt of attempts) {
      if (attempt.built === undefined) continue;
      const missing = referencedFunctionKeys(attempt.fn, context)
        .find((key) => key === null || key === undefined || !available.has(key));
      if (missing !== undefined) {
        delete attempt.built; attempt.reasons = [`Referenced function body ${String(missing)} cannot be emitted.`]; changed = true;
      }
    }
  }
  const built = attempts.flatMap((item) => item.built ?? []);
  if (options.functionBodiesOnly) return {
    sourceFile: ts.factory.updateSourceFile(ts.createSourceFile("readable-bodies.js", "", ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS), built.map(b => b.declaration)), attempts,
  };
  const needs = (intrinsic: RecoveredIntrinsic) => built.some((item) => item.requiredIntrinsics.has(intrinsic));
  const statements: ts.Statement[] = built.length === 0 ? [] : [
    ...(needs("lexical-runtime") || needs("hole") || needs("module-runtime") || needs("class-runtime")
      ? createLexicalRuntimeHelpers() : []),
    ...(needs("call") ? [createCallIntrinsicHelper()] : []),
    ...(needs("apply") ? [createApplyIntrinsicHelper()] : []),
    ...(needs("load-global") ? [createLoadGlobalIntrinsicHelper()] : []),
    ...(needs("construct") ? [createConstructIntrinsicHelper()] : []),
    ...(needs("define-own") ? [createDefineOwnIntrinsicHelper()] : []),
    ...(needs("assert-object") || needs("get-iterator") ? [createAssertObjectIntrinsicHelper()] : []),
    ...(needs("get-iterator") ? [createGetIteratorIntrinsicHelper()] : []),
    ...(needs("module-runtime") ? createModuleRuntimeHelpers(resolveModuleImportBindings(context, options.moduleNames)) : []),
    ...(needs("rest-arguments") ? createRestArgumentsHelpers() : []),
    ...createClosureRuntimeHelpers(), ...(needs("class-runtime") ? createClassRuntimeHelpers() : []),
    ...built.map((item) => item.declaration),
  ];
  for (const attempt of attempts) {
    if (attempt.built === undefined || attempt.fn.rawFunctionEntityKey === null) continue;
    statements.push(ts.factory.createExpressionStatement(ts.factory.createAssignment(
      ts.factory.createElementAccessExpression(ts.factory.createIdentifier(FUNCTION_BODY_REGISTRY),
        ts.factory.createStringLiteral(attempt.fn.rawFunctionEntityKey)),
      ts.factory.createIdentifier(attempt.built.emittedName))));
  }
  if (built.length > 0) {
    const entries = "__ark_entryFunctions";
    statements.push(ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList([
      ts.factory.createVariableDeclaration(entries, undefined, undefined, ts.factory.createCallExpression(
        ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("Object"), "create"), undefined,
        [ts.factory.createNull()]))], ts.NodeFlags.Const)));
    for (const attempt of attempts) {
      if (attempt.built === undefined || attempt.fn.rawFunctionEntityKey === null) continue;
      const summary = summaryByKey.get(attempt.fn.rawFunctionEntityKey)!;
      if (summary.definitionSites.length !== 0) continue;
      statements.push(ts.factory.createExpressionStatement(ts.factory.createAssignment(
        ts.factory.createElementAccessExpression(ts.factory.createIdentifier(entries),
          ts.factory.createStringLiteral(attempt.fn.rawFunctionEntityKey)),
        ts.factory.createCallExpression(ts.factory.createIdentifier(CREATE_CLOSURE_INTRINSIC_HELPER), undefined, [
          ts.factory.createStringLiteral(attempt.fn.rawFunctionEntityKey), ts.factory.createNull(),
          ts.factory.createStringLiteral(options.nameOverlays?.get(summary.rawEntityKey) ?? summary.name),
          ts.factory.createNumericLiteral(Math.max(0, summary.parameterCount - 3)),
        ]))));
    }
  }
  const sourceFile = ts.factory.updateSourceFile(ts.createSourceFile("recovered-application.js", "",
    ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS), statements);
  return { sourceFile, attempts };
}

/** Transient AST entry used by readable generation before any intermediate text is printed. */
export function createJavaScriptApplicationAst(units: readonly JavaScriptApplicationUnit[], context: RecoveryContextV1,
                                              options: JavaScriptApplicationOptions = {}): {
  readonly sourceFile: ts.SourceFile; readonly bodies: ReadonlyMap<string, ts.FunctionDeclaration>; readonly functions: readonly JavaScriptApplicationFunctionResult[];
} {
  const { sourceFile, attempts } = buildJavaScriptApplication(units, context, options);
  return { sourceFile, bodies: new Map(attempts.flatMap(item => item.built && item.fn.rawFunctionEntityKey ? [[item.fn.rawFunctionEntityKey, item.built.declaration] as const] : [])), functions: attempts.map(item => ({
    functionId: item.fn.functionId, rawFunctionEntityKey: item.fn.rawFunctionEntityKey,
    displayName: displayNameFor(item.fn, options.nameOverlays), emittedName: item.built?.emittedName ?? null,
    status: item.built ? "emitted" as const : "unsupported" as const, reasons: item.reasons,
    ...(item.built ? { controlFlow: item.built.controlFlow } : {}),
    functionSpan: null, operationSpans: [], representedOperationIds: item.built?.representedOperationIds ?? [],
  })) };
}

export function printJavaScriptApplication(units: readonly JavaScriptApplicationUnit[], context: RecoveryContextV1,
                                           options: JavaScriptApplicationOptions = {}): JavaScriptApplicationSourceV1 {
  const { sourceFile, attempts } = buildJavaScriptApplication(units, context, options);
  const text = sourceFile.statements.length === 0 ? "" : ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(sourceFile);
  const parsed = ts.createSourceFile("recovered-application.js", text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const diagnostics = getParseDiagnostics(parsed);
  const parsedFunctions = new Map(parsed.statements.filter(ts.isFunctionDeclaration)
    .flatMap((node) => node.name === undefined ? [] : [[node.name.text, node] as const]));
  const originsByOperation = new Map(units.flatMap((unit) => unit.program.functions.flatMap((fn) =>
    fn.operations.map((operation) => [operation.operationId, operation.originSetIds] as const))));
  const functions: JavaScriptApplicationFunctionResult[] = attempts.map((item) => {
    if (item.built === undefined) return {
      functionId: item.fn.functionId, rawFunctionEntityKey: item.fn.rawFunctionEntityKey,
      displayName: displayNameFor(item.fn, options.nameOverlays),
      emittedName: null, status: "unsupported" as const, reasons: item.reasons, functionSpan: null,
      operationSpans: [], representedOperationIds: [],
    };
    const node = parsedFunctions.get(item.built.emittedName);
    if (node === undefined || node.body === undefined || item.built.declaration.body === undefined) throw new Error(
      `Printed application is missing emitted function ${item.built.emittedName}.`);
    const functionSpan = spanFromNode(parsed, node, "function", item.fn.functionId, null,
      item.built.representedOperationIds.flatMap((id) => originsByOperation.get(id) ?? []), text);
    const operationSpans: SourceSpan[] = [];
    item.built.parameterOperationIds.forEach((operationId, parameterIndex) => {
      const parameter = node.parameters[parameterIndex];
      if (parameter !== undefined) operationSpans.push(spanFromNode(parsed, parameter, "operation", operationId,
        functionSpan.spanId, originsByOperation.get(operationId) ?? [], text));
    });
    const originals = collectStatements(item.built.declaration.body);
    const emitted = collectStatements(node.body);
    const indexes = new Map(originals.map((statement, statementIndex) => [statement, statementIndex]));
    for (const record of item.built.statementRecords) {
      const statementIndex = indexes.get(record.statement);
      const statement = statementIndex === undefined ? undefined : emitted[statementIndex];
      if (statement === undefined || statement.kind !== record.statement.kind) continue;
      for (const operationId of record.operationIds) operationSpans.push(spanFromNode(parsed, statement, "operation",
        operationId, functionSpan.spanId, originsByOperation.get(operationId) ?? [], text));
    }
    const uniqueOperationSpans = [...new Map(operationSpans.map((span) => [span.sourceEntityId, span])).values()]
      .sort((a, b) => a.start.offset - b.start.offset || compareText(a.spanId, b.spanId));
    return { functionId: item.fn.functionId, rawFunctionEntityKey: item.fn.rawFunctionEntityKey,
      displayName: displayNameFor(item.fn, options.nameOverlays), emittedName: item.built.emittedName,
      status: "emitted" as const, reasons: [], controlFlow: item.built.controlFlow,
      functionSpan, operationSpans: uniqueOperationSpans,
      representedOperationIds: item.built.representedOperationIds };
  });
  const emittedFunctions = functions.filter((item) => item.status === "emitted").length;
  const status = emittedFunctions === 0 ? "none" as const : emittedFunctions === functions.length ? "complete" as const : "partial" as const;
  const unsigned = { schemaVersion: 1 as const, kind: "javascript-application-source" as const,
    canonicalization: "canonical-json-v1" as const, language: "javascript" as const, languageVersion: "es2022" as const,
    artifactId: context.artifactId, recoveryContextId: context.contextId,
    sourceSirIds: units.map((item) => item.program.sirId), status,
    syntax: { status: diagnostics.length === 0 ? "valid" as const : "invalid" as const, diagnostics }, text, functions,
    coverage: { functions: functions.length, emittedFunctions, unsupportedFunctions: functions.length - emittedFunctions,
      operations: units.reduce((count, item) => count + item.program.coverage.operations, 0),
      representedOperations: functions.reduce((count, item) => count + item.representedOperationIds.length, 0) } };
  return { ...unsigned, sourceId: canonicalHash(unsigned) };
}

const moduleMapCache = new WeakMap<object, ReadonlyMap<string, RecoveryContextV1["modules"][number]>>();

function resolveModuleImportBindings(context: RecoveryContextV1,
                                     ownerModuleNames?: readonly string[]): readonly ModuleRuntimeImportBinding[] {
  let modules = moduleMapCache.get(context.modules);
  if (modules === undefined) {
    modules = new Map(context.modules.map((item) => [item.moduleName, item]));
    moduleMapCache.set(context.modules, modules);
  }
  const owners = ownerModuleNames === undefined ? null : new Set(ownerModuleNames);
  const resolveExport = (moduleName: string, exportedName: string, visited: Set<string>):
    { moduleName: string; slot: number } | null => {
    const visitKey = `${moduleName}\u0000${exportedName}`;
    if (visited.has(visitKey)) return null;
    const nextVisited = new Set(visited); nextVisited.add(visitKey);
    const module = modules.get(moduleName); if (module === undefined) return null;
    const local = module.exports.find((item) => item.kind === "local" && item.exportedName === exportedName);
    if (local?.localCellIndex !== null && local?.localCellIndex !== undefined)
      return { moduleName, slot: local.localCellIndex };
    const indirect = module.exports.find((item) => item.kind === "indirect" && item.exportedName === exportedName);
    if (indirect?.resolvedModuleName !== null && indirect?.resolvedModuleName !== undefined &&
        indirect.importedName !== null) return resolveExport(indirect.resolvedModuleName, indirect.importedName, nextVisited);
    if (exportedName === "default") return null;
    const starTargets = module.exports.filter((item) => item.kind === "star" && item.resolvedModuleName !== null)
      .flatMap((item) => resolveExport(item.resolvedModuleName!, exportedName, nextVisited) ?? []);
    const unique = new Map(starTargets.map((item) => [`${item.moduleName}\u0000${item.slot}`, item]));
    return unique.size === 1 ? [...unique.values()][0]! : null;
  };
  return context.modules.filter((module) => owners === null || owners.has(module.moduleName))
    .flatMap((module) => module.imports.filter((item) => item.kind === "regular").map((item) => {
    const target = item.resolvedModuleName === null ? null : resolveExport(item.resolvedModuleName, item.importedName, new Set());
    return { ownerModuleName: module.moduleName, recordIndex: item.recordIndex, moduleRequest: item.moduleRequest,
      importedName: item.importedName, targetModuleName: target?.moduleName ?? null, targetSlot: target?.slot ?? null };
  }));
}

function capabilityReasons(fn: SirFunction, plan: AstFunctionPlan, asyncProtocol: AsyncProtocolAnalysis,
                           applicationRuntime = false): string[] {
  const reasons: string[] = [];
  if (fn.target !== "dynamic") reasons.push(`Target ${fn.target} is not the reviewed dynamic ABI.`);
  if (fn.importStatus !== "complete") reasons.push("The backend function graph is partial.");
  if (fn.semantics !== "complete") reasons.push("At least one operation lacks reviewed semantics.");
  const dispatch = requiresControlFlowDispatcher(fn, plan) || asyncProtocol.branchOverridesByBlockId.size > 0;
  if (dispatch) reasons.push(...controlFlowDispatcherReasons(fn, plan));
  if (!dispatch && plan.unresolvedPhiOperands.length > 0)
    reasons.push("The function requires an unsupported critical-edge copy or has unresolved Phi operands.");
  const unsupported = [...new Set(fn.operations.filter((item) => !SUPPORTED_KINDS.has(item.kind) &&
    !(applicationRuntime && APPLICATION_RUNTIME_KINDS.has(item.kind))).map((item) => item.kind))];
  if (unsupported.length > 0) reasons.push(`Unsupported JavaScript operation kinds: ${unsupported.sort(compareText).join(", ")}.`);
  reasons.push(...asyncProtocol.reasons);
  const parameterValues = new Map(fn.parameterValueIds.map((id, index) => [id, index]));
  for (const value of fn.values) {
    const index = parameterValues.get(value.valueId);
    if (!applicationRuntime && (index === 0 || index === 1) && value.userOperationIds.length > 0)
      reasons.push(`Hidden dynamic ABI parameter ${index === 0 ? "funcObj" : "newTarget"} is used.`);
  }
  const definitions = resultDefinitions(fn); const sentinels = new Set<string>();
  for (const operation of fn.operations.filter((item) => item.kind === "Control.If")) {
    const left = definitions.get(operation.operandValueIds[0]!);
    const right = operation.operandValueIds[1] === undefined ? undefined : definitions.get(operation.operandValueIds[1]);
    const block = fn.blocks.find((item) => item.blockId === operation.blockId);
    const controlIndex = block?.operationIds.indexOf(operation.operationId) ?? -1;
    const rawUnaryCondition = operation.operandValueIds.length === 1;
    if ((operation.conditionCode !== 1 && operation.conditionCode !== 2) || left === undefined ||
        !CONDITION_KINDS.has(left.kind) || (!rawUnaryCondition && (right === undefined || !isI64Zero(right))) ||
        block === undefined || controlIndex < 0)
      reasons.push(`Control.If ${operation.operationId} is not the reviewed comparison-versus-zero pattern.`);
    else if (right !== undefined) sentinels.add(right.operationId);
  }
  for (const operation of fn.operations.filter((item) => item.kind === "Core.ConstantBits")) {
    const payload = operation.payload.values.find((item) => item.kind === "constant-bits");
    if (payload !== undefined && ![7, 8, 10].includes(payload.typeId) && !sentinels.has(operation.operationId) &&
        operation.resultValueIds.some((id) => fn.values.find((value) => value.valueId === id)?.userOperationIds.length !== 0))
      reasons.push(`Used constant type ${payload.typeId} has no reviewed JavaScript literal mapping.`);
  }
  return [...new Set(reasons)];
}

function buildFunction(fn: SirFunction, plan: AstFunctionPlan, emittedName: string,
                       context: RecoveryContextV1 | undefined, asyncProtocol: AsyncProtocolAnalysis, applicationRuntime = false,
                       nameOverlays?: ReadonlyMap<string, string>, bindings?: FunctionBindingFacts, origins?: JavaScriptSourceOrigins,
                       creation?: JavaScriptApplicationOptions["creationExpression"], structuredMembers?: ReadonlySet<string>,
                       holeCheckedCells?: ReadonlySet<string>, moduleInitDeclarationTargets?: ReadonlyMap<string, string>): BuiltFunction {
  const evaluatedExpressions = new WeakMap<RecoveredExpressionV1, string>();
  const markOrigin = origins?.recorder(fn, plan, bindings);
  const f: ts.NodeFactory = Object.assign(Object.create(ts.factory), {
    ...(creation && fn.rawFunctionEntityKey ? {
      recoveredCreation: (expression: import("./javascript-expression.js").RecoveredCreationExpression, baseClass?: ts.Expression) => creation(fn.rawFunctionEntityKey!, expression, baseClass),
    } : {}),
    ...(bindings?.runtimeEnvironmentRequired === false ? { recoveredEnvironment: ts.factory.createNull() } : {}),
    ...(markOrigin ? {
      recordRecoveredExpression: (expression: RecoveredExpressionV1, node: ts.Expression) => {
        const operationId = evaluatedExpressions.get(expression);
        if (operationId) markOrigin(node, [operationId]);
      },
    } : {}),
  });
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  if (bindings && (bindings.functionId !== fn.functionId || bindings.graphRevision !== fn.graphRevision))
    throw new Error("Binding facts belong to another function revision");
  const definitionsForSpread = resultDefinitions(fn);
  const originalForSpread = (id: string): SirOperation | undefined => {
    const seen = new Set<string>(); let current = definitionsForSpread.get(id);
    while (current?.kind === "Core.Move" && !seen.has(current.operationId)) {
      seen.add(current.operationId); current = definitionsForSpread.get(current.operandValueIds[0]!);
    }
    return current;
  };
  const reviewedRestArrayCopies = new Set(fn.operations.filter(operation => {
    if (operation.kind !== "Dyn.ArraySpread") return false;
    const source = originalForSpread(roleValue(operation, "source"));
    const destination = originalForSpread(roleValue(operation, "destination"));
    const index = originalForSpread(roleValue(operation, "index"));
    const block = fn.blocks.find(b => b.blockId === operation.blockId);
    const start = block?.operationIds.indexOf(source?.operationId ?? "") ?? -1;
    const end = block?.operationIds.indexOf(operation.operationId) ?? -1;
    if (source?.kind !== "Dyn.CopyRestArgs" || destination?.kind !== "Definition.EmptyArray" ||
        index?.kind !== "Literal.Integer" || index.immediates[0]?.value !== "0" || start < 0 || end < start) return false;
    return !block!.operationIds.slice(start + 1, end).map(id => operationById.get(id)!)
      .some(item => item.effects.mayInvokeUserCode || item.effects.writes.some(loc => loc === "heap" || loc === "unknown"));
  }).map(operation => operation.operationId));
  let inlineOrigins: Set<string> | undefined;
  let emissionPlan: import("@arkreverse/recover").OperationEmissionPlan | undefined;
  const recover = (operation: SirOperation,
                             value: (valueId: string) => RecoveredExpressionV1): RecoveredExpressionV1 => {
    const subst = emissionPlan?.expressionSubstitutions.get(operation.operationId);
    if (subst) {
      if (subst.kind === "undefined") return { kind: "undefined" };
      if (subst.targetValueId !== null) return value(subst.targetValueId);
    }
    const read = bindings?.reads.get(operation.operationId);
    if (read) {
      inlineOrigins?.add(operation.operationId);
      for (const check of bindings?.elidedChecks.get(operation.operationId) ?? []) inlineOrigins?.add(check);
      return read;
    }
    const write = bindings?.writes.get(operation.operationId);
    if (write) return { kind: "assignment", target: { kind: "identifier", name: write.name,
      bindingId: write.bindingId, cellId: write.cellId }, value: value(roleValue(operation, "value")) };
    return applyRecoveredNameOverlay(recoverOperationExpressionV1(operation, value, context,
      { moduleName: fn.moduleName, reviewedRestArrayCopies }), nameOverlays);
  };
  const recoverExpression = (operation: SirOperation,
                             value: (valueId: string) => RecoveredExpressionV1): RecoveredExpressionV1 => {
    const expression = recover(operation, value);
    if (markOrigin && !emissionPlan?.expressionSubstitutions.has(operation.operationId)) {
      // Binding replacements may share one expression object across multiple sites.
      const occurrence = { ...expression };
      evaluatedExpressions.set(occurrence, operation.operationId);
      return occurrence;
    }
    return expression;
  };
  const definitions = resultDefinitions(fn);
  const astOperationByNode = new Map(plan.operationNodes.map((node) => [node.nodeId, node.operationId]));
  const blockById = new Map(plan.blockNodes.map((block) => [block.blockId, block]));
  const blockByNode = new Map(plan.blockNodes.map((block) => [block.nodeId, block]));
  const regionById = new Map(plan.regionNodes.map((region) => [region.regionId, region]));
  const copyByEdge = new Map(plan.edgeCopies.map((copy) => [copy.edgeId, copy]));
  const transferById = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  const sirBlocks = new Map(fn.blocks.map(block => [block.blockId, block]));
  const edgesById = new Map(fn.edges.map(edge => [edge.edgeId, edge]));
  const parameterIndex = new Map(fn.parameterValueIds.map((id, index) => [id, index]));
  const bindingName = (binding: AstFunctionPlan["bindings"][number]): string => {
    const index = binding.valueId === null ? undefined : parameterIndex.get(binding.valueId);
    if (index !== undefined && applicationRuntime && index < 3)
      return [FUNCTION_OBJECT_PARAMETER, NEW_TARGET_PARAMETER, THIS_VALUE_PARAMETER][index]!;
    return index !== undefined && index >= 3 ? `arg${index - 3}` : safeIdentifier(binding.name, "value");
  };
  const nameByBinding = new Map(plan.bindings.map((binding) => [binding.bindingId, bindingName(binding)]));
  const nameByValue = new Map(plan.bindings.flatMap((binding) => binding.valueId === null ? [] :
    [[binding.valueId, bindingName(binding)] as const]));
  const userValues = fn.parameterValueIds.slice(3); const userNames = new Map(userValues.map((id, i) => [id, `arg${i}`]));
  const parameters = [
    ...(applicationRuntime ? [LEXICAL_ENVIRONMENT_PARAMETER, FUNCTION_OBJECT_PARAMETER, NEW_TARGET_PARAMETER,
      THIS_VALUE_PARAMETER].map((name) => f.createParameterDeclaration(undefined, undefined, name)) : []),
    ...userValues.map((_, i) => f.createParameterDeclaration(undefined, undefined, `arg${i}`)),
  ];
  const parameterOperationIds = userValues.map((id) => definitions.get(id)!.operationId);
  parameters.slice(applicationRuntime ? 4 : 0).forEach((parameter, index) => markOrigin?.(parameter, [parameterOperationIds[index]!]));
  const records: StatementRecord[] = []; const resolving = new Set<string>();
  const requiredIntrinsics = new Set<RecoveredIntrinsic>();
  const localIdentifierNames = new Set([emittedName, "arguments", ...nameByBinding.values(),
    ...(applicationRuntime ? [LEXICAL_ENVIRONMENT_PARAMETER, FUNCTION_OBJECT_PARAMETER, NEW_TARGET_PARAMETER,
      THIS_VALUE_PARAMETER] : []), ...userValues.map((_, index) => `arg${index}`)]);
  const emission = planFunctionEmission(fn, plan, { applicationRuntime, reservedNames: localIdentifierNames,
    readableExpressions: !!bindings,
    recoverLiteral: recoverExpression, asyncProtocol, regionRecovery: !!bindings, readableConstants: !!bindings,
    ...(bindings ? { bindings } : {}), ...(structuredMembers ? { structuredMembers } : {}),
    ...(moduleInitDeclarationTargets ? { moduleInitDeclarationTargets } : {}) });
  emissionPlan = emission.emissionPlan;
  const { normalControlFlow, protectedFlow, acyclicControlFlow, naturalLoopControlFlow, dispatch, controlFlow,
    implicitAsyncRejection, reachableBlockIds: reachableBlocks } = emission.flow;
  const expressionPlan = emission.expressions;
  const reducedFlow = controlFlow.strategy === 'region-reduction' ? protectedFlow : null;
  const absorbedByOwner = new Map<string, string[]>();
  for (const decision of emissionPlan.decisions.values()) {
    if (decision.mode !== "absorbed") continue;
    const sources = absorbedByOwner.get(decision.ownerOperationId) ?? [];
    sources.push(...decision.sourceOperationIds);
    absorbedByOwner.set(decision.ownerOperationId, sources);
  }
  const suppressedValues = emissionPlan.suppressedValueIds;
  const locallyDeclaredValueIds = emissionPlan.locallyDeclaredValueIds;
  const iterationValues = new Set([...(reducedFlow?.iterators?.values() ?? [])].map(i => i.candidate.iterationValueId));
  for (const id of iterationValues) if (!nameByValue.has(id)) {
    let serial = 0, name = '__ark_item'; while (localIdentifierNames.has(name)) name = '__ark_item_' + ++serial;
    localIdentifierNames.add(name); nameByValue.set(id, name);
  }

  const { fusedNumericConversions, directMethodCalls, directFunctionCalls } = expressionPlan;
  const directGlobalIdentifierName = (op: SirOperation) => expressionPlan.globalIdentifierNames.get(op.operationId) ?? null;
  const expressionOrigins = new WeakMap<ts.Expression, ReadonlySet<string>>();
  const withInlineOrigins = (print: () => ts.Expression, semanticOperationIds?: readonly string[]): ts.Expression => {
    const outer = inlineOrigins, captured = new Set<string>();
    inlineOrigins = captured;
    try {
      const expression = print();
      if (captured.size > 0) { expressionOrigins.set(expression, captured); markOrigin?.(expression, [...captured], [], semanticOperationIds); }
      return expression;
    } finally { inlineOrigins = outer; }
  };
  const recoveredValue = (initialValueId: string, initialIgnoreBinding = false): RecoveredExpressionV1 => {
    let valueId = initialValueId;
    let ignoreBinding = initialIgnoreBinding;
    const stepped: string[] = [];
    try {
      for (;;) {
        if (resolving.has(valueId)) {
          const fallbackBinding = nameByValue.get(valueId);
          if (fallbackBinding !== undefined) return { kind: "identifier", name: fallbackBinding };
          throw new Error(`Expression cycle reaches ${valueId}.`);
        }
        const constant = expressionPlan.immutableValueRoots.get(valueId);
        if (constant && constant !== valueId && !resolving.has(constant)) {
          resolving.add(valueId); stepped.push(valueId);
          const op = definitions.get(valueId);
          if (op) inlineOrigins?.add(op.operationId);
          valueId = constant;
          ignoreBinding = true;
          continue;
        }
        if (iterationValues.has(valueId)) return { kind: "identifier", name: nameByValue.get(valueId)! };
        const parameter = parameterIndex.get(valueId);
        if (parameter === 2) return applicationRuntime ? { kind: "identifier", name: THIS_VALUE_PARAMETER } : { kind: "this" };
        if (parameter !== undefined) {
          if (parameter === 0 && applicationRuntime) return { kind: "identifier", name: FUNCTION_OBJECT_PARAMETER };
          if (parameter === 1 && applicationRuntime) return { kind: "identifier", name: NEW_TARGET_PARAMETER };
          if (parameter < 3) throw new Error(`Hidden dynamic ABI parameter ${parameter} cannot be represented safely.`);
          return { kind: "identifier", name: userNames.get(valueId)! };
        }
        const operation = definitions.get(valueId);
        if (operation && emissionPlan.forwardedMoveOperationIds.has(operation.operationId)) {
          const nextId = roleValue(operation, "source");
          if (!resolving.has(nextId)) {
            resolving.add(valueId); stepped.push(valueId);
            inlineOrigins?.add(operation.operationId);
            valueId = nextId;
            continue;
          }
        }
        const binding = nameByValue.get(valueId);
        if (binding !== undefined && !ignoreBinding) {
          if (origins && operation) inlineOrigins?.add(operation.operationId);
          return { kind: "identifier", name: binding };
        }
        if (operation === undefined) throw new Error(`Value ${valueId} has no definition.`);
        const subst = emissionPlan?.expressionSubstitutions.get(operation.operationId);
        if (subst) {
          if (subst.kind === "undefined") return { kind: "undefined" };
          if (subst.targetValueId !== null && !resolving.has(subst.targetValueId)) {
            resolving.add(valueId); stepped.push(valueId);
            valueId = subst.targetValueId;
            ignoreBinding = false;
            continue;
          }
        }
        if (operation.kind === "Core.Move" && !bindings?.reads.has(operation.operationId) && !bindings?.writes.has(operation.operationId)) {
          const nextId = roleValue(operation, "source");
          if (!resolving.has(nextId)) {
            resolving.add(valueId); stepped.push(valueId);
            inlineOrigins?.add(operation.operationId);
            valueId = nextId;
            ignoreBinding = false;
            continue;
          }
        }
        inlineOrigins?.add(operation.operationId);
        resolving.add(valueId); stepped.push(valueId);
        return recoverExpression(operation, recoveredValue);
      }
    } finally {
      for (const id of stepped) resolving.delete(id);
    }
  };
  const expressionFor = (operation: SirOperation): ts.Expression => withInlineOrigins(() => {
    inlineOrigins?.add(operation.operationId);
    const recovered = recoverExpression(operation, recoveredValue);
    const globalName = directGlobalIdentifierName(operation);
    return globalName === null ? recoveredExpressionToJavaScript(recovered, requiredIntrinsics, f) :
      f.createIdentifier(globalName);
  }, [operation.operationId]);
  const value = (valueId: string, ignoreBinding = false): ts.Expression => withInlineOrigins(() => recoveredExpressionToJavaScript(
    recoveredValue(valueId, ignoreBinding), requiredIntrinsics, f));
  const record = (statement: ts.Statement, operationIds: readonly string[]): ts.Statement => {
    const ids = new Set(operationIds);
    const collect = (node: ts.Node): void => {
      if (ts.isStatement(node)) return; // Nested statements record their own operations.
      expressionOrigins.get(node as ts.Expression)?.forEach(id => ids.add(id));
      ts.forEachChild(node, collect);
    };
    ts.forEachChild(statement, collect);
    // Set iteration follows newly appended IDs, including nested absorptions.
    for (const id of ids) for (const source of absorbedByOwner.get(id) ?? []) ids.add(source);
    if (ids.size > 0) {
      const semIds = operationIds.length > 0 ? operationIds : undefined;
      records.push({ operationIds: [...ids], statement }); markOrigin?.(statement, [...ids], [], semIds);
      if (ts.isIfStatement(statement) || ts.isWhileStatement(statement)) {
        markOrigin?.(statement.expression, [...ids], [], semIds);
      } else if (ts.isExpressionStatement(statement)) {
        markOrigin?.(statement.expression, [...ids], [], semIds);
        if (ts.isBinaryExpression(statement.expression) &&
            statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          markOrigin?.(statement.expression.right, [...ids], [], semIds);
        }
      } else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
        const init = statement.declarationList.declarations[0]!.initializer;
        if (init) markOrigin?.(init, [...ids], [], semIds);
      } else if (ts.isReturnStatement(statement) && statement.expression) {
        markOrigin?.(statement.expression, [...ids], [], semIds);
      }
    }
    return statement;
  };
  const declare = (name: string, initializer: ts.Expression | undefined, flags: ts.NodeFlags, ids: readonly string[]) =>
    record(f.createVariableStatement(undefined, f.createVariableDeclarationList([
      f.createVariableDeclaration(name, undefined, undefined, initializer)], flags)), ids);
  const emitAssigned = (operation: SirOperation, expression: ts.Expression, ids: readonly string[] =
    [operation.operationId]): ts.Statement[] => {
    const resultValueId = operation.resultValueIds[0];
    const target = resultValueId === undefined ? undefined : nameByValue.get(resultValueId);
    if (target === undefined) throw new Error(`${operation.kind} ${operation.operationId} has no materialized result binding.`);
    return dispatch && !locallyDeclaredValueIds.has(resultValueId!)
      ? [record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), expression)), ids)]
      : [declare(target, expression, ts.NodeFlags.Const, ids)];
  };
  const emitOperation = (operation: SirOperation): ts.Statement[] => {
    const decision = emissionPlan!.decisions.get(operation.operationId);
    if (decision && decision.mode !== "emit") {
      if (decision.mode === "declaration-only") {
        return [record(f.createVariableStatement(undefined, f.createVariableDeclarationList(decision.declarations.map(cell =>
          f.createVariableDeclaration(cell.name, undefined, undefined, holeCheckedCells?.has(cell.cellId) ? f.createIdentifier(HOLE_INTRINSIC_VALUE) : undefined)), ts.NodeFlags.Let)),
          decision.sourceOperationIds)];
      }
      return [];
    }
    const declarations = bindings?.declarations.get(operation.operationId);
    if (operation.kind === "Core.Nop") return [record(f.createEmptyStatement(), [operation.operationId])];
    if (operation.kind === "Control.Return") {
      return [record(f.createReturnStatement(value(roleValue(operation, "value"))), [operation.operationId])];
    }
    if (operation.kind === "Control.ReturnUndefined") return [record(f.createReturnStatement(), [operation.operationId])];
    if (operation.kind === "Control.Throw") return [record(f.createThrowStatement(value(roleValue(operation, "value"))),
      [operation.operationId])];
    if (operation.kind === "Async.Enter")
      return emitAssigned(operation, f.createVoidZero());
    if (operation.kind === "Async.AwaitUncaught")
      return emitAssigned(operation, f.createAwaitExpression(value(roleValue(operation, "value"))));
    if (operation.kind === "Generator.Resume") {
      const sourceValueId = asyncProtocol.resumeSourceValueByOperationId.get(operation.operationId);
      const suspendOperationId = asyncProtocol.suspendOperationIdByResumeOperationId.get(operation.operationId);
      if (sourceValueId === undefined || suspendOperationId === undefined)
        throw new Error(`Generator.Resume ${operation.operationId} has no reviewed async source.`);
      return emitAssigned(operation, value(sourceValueId), [suspendOperationId, operation.operationId]);
    }
    if (operation.kind === "Generator.GetResumeMode")
      return emitAssigned(operation, f.createNumericLiteral(2));
    if (operation.kind === "Async.Resolve")
      return emitAssigned(operation, value(roleValue(operation, "value")));
    if (operation.kind === "Async.Reject") return [record(
      f.createThrowStatement(value(roleValue(operation, "value"))),
      [operation.operationId])];
    if (operation.kind === "Environment.Push") {
      if (!applicationRuntime) throw new Error(`Environment push ${operation.operationId} requires application recovery.`);
      requiredIntrinsics.add("lexical-runtime");
      const slotCount = unsignedImmediate(operation, 0, "environment slot count");
      const assignment = f.createAssignment(f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
        f.createCallExpression(f.createIdentifier(PUSH_LEXICAL_ENVIRONMENT_HELPER), undefined,
          [f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER), f.createNumericLiteral(slotCount)]));
      const pushed = operation.resultValueIds.some(id => nameByValue.has(id)) ? emitAssigned(operation, assignment)
        : [record(f.createExpressionStatement(assignment), [operation.operationId])];
      if (bindings && ['func_main_0', '#*#'].includes(fn.name)) pushed.push(record(f.createExpressionStatement(
        f.createAssignment(f.createIdentifier('__ark_moduleEnvironment'), f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER))), [operation.operationId]));
      if (declarations?.length) pushed.push(record(f.createVariableStatement(undefined, f.createVariableDeclarationList(
        declarations.map(cell => f.createVariableDeclaration(cell.name, undefined, undefined,
          holeCheckedCells?.has(cell.cellId) ? f.createIdentifier(HOLE_INTRINSIC_VALUE) : undefined)), ts.NodeFlags.Let)), [operation.operationId]));
      for (const cell of bindings?.bridges.get(operation.operationId) ?? []) pushed.push(record(f.createExpressionStatement(
        f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier('Object'), 'defineProperty'), undefined, [
          f.createPropertyAccessExpression(f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER), 'slots'), f.createNumericLiteral(cell.slot),
          f.createObjectLiteralExpression([
            f.createPropertyAssignment('get', f.createArrowFunction(undefined, undefined, [], undefined, undefined, f.createIdentifier(cell.name))),
            f.createPropertyAssignment('set', f.createArrowFunction(undefined, undefined, [f.createParameterDeclaration(undefined, undefined, '__ark_value')], undefined, undefined,
              f.createAssignment(f.createIdentifier(cell.name), f.createIdentifier('__ark_value')))),
            f.createPropertyAssignment('enumerable', f.createTrue()), f.createPropertyAssignment('configurable', f.createTrue()),
          ], false),
        ])), [operation.operationId]));
      return pushed;
    }
    if (operation.kind === "Environment.Pop") {
      if (!applicationRuntime) throw new Error(`Environment pop ${operation.operationId} requires application recovery.`);
      requiredIntrinsics.add("lexical-runtime");
      return [record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
        f.createCallExpression(f.createIdentifier(POP_LEXICAL_ENVIRONMENT_HELPER), undefined,
          [f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER)]))), [operation.operationId])];
    }
    let expression: ts.Expression;
    const ids = [operation.operationId];
    const standaloneBuilder = expressionPlan.standaloneLiteralBuildersByOwnerId.get(operation.operationId);
    if (standaloneBuilder) {
      const base = recoverExpression(standaloneBuilder.rootOperation, () => {
        throw new Error(`Literal builder ${standaloneBuilder.rootOperation.operationId} unexpectedly depends on an input value.`);
      });
      let assembled: RecoveredExpressionV1;
      if (base.kind === "object-literal") {
        const properties = [...base.properties];
        for (const mutation of standaloneBuilder.mutationOperations) {
          const key = payloadString(mutation);
          const replacement = {
            key: { kind: "string-literal", value: key } as RecoveredExpressionV1,
            value: recoveredValue(roleValue(mutation, "value")),
          };
          const propertyIndex = properties.findIndex((item) =>
            item.key.kind === "string-literal" && item.key.value === key);
          if (propertyIndex < 0) properties.push(replacement); else properties[propertyIndex] = replacement;
        }
        assembled = { kind: "object-literal", properties };
      } else if (base.kind === "array-literal") {
        const elements = [...base.elements];
        for (const mutation of standaloneBuilder.mutationOperations) {
          const index = unsignedImmediate(mutation, mutation.immediates.length - 1, "own-property index");
          elements[index] = recoveredValue(roleValue(mutation, "value"));
        }
        assembled = { kind: "array-literal", elements };
      } else {
        throw new Error(`Literal builder ${standaloneBuilder.rootOperation.operationId} has no literal expression.`);
      }
      expression = withInlineOrigins(() => recoveredExpressionToJavaScript(assembled, requiredIntrinsics, f));
      const outputValueId = standaloneBuilder.outputValueId;
      const target = nameByValue.get(outputValueId);
      if (target !== undefined) return dispatch && !locallyDeclaredValueIds.has(outputValueId)
        ? [record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), expression)), ids)]
        : [declare(target, expression, ts.NodeFlags.Const, ids)];
      return [record(f.createExpressionStatement(expression), ids)];
    }
    const numericConversion = fusedNumericConversions.get(operation.operationId);
    if (numericConversion) {
      expression = withInlineOrigins(() => recoveredExpressionToJavaScript(recoverExpression(operation,
        () => recoveredValue(roleValue(numericConversion, "input"))), requiredIntrinsics, f));
    } else {
      const directCall = directMethodCalls.get(operation.operationId);
      if (directCall === undefined && CALL_WITH_UNDEFINED_RECEIVER_KINDS.has(operation.kind))
        {
          const directFunctionCall = directFunctionCalls.get(operation.operationId);
          expression = f.createCallExpression(directFunctionCall === undefined
            ? value(roleValue(operation, "callee")) : f.createIdentifier(directFunctionCall.calleeGlobalName), undefined,
          callArgumentValueIds(operation).map((argument) => value(argument)));
        }
      else if (directCall === undefined) expression = expressionFor(operation);
      else {
        const buildInlineLiteral = (builder: InlineLiteralBuilderPlan,
                                    callPlan: DirectMethodCallPlan): RecoveredExpressionV1 => {
          const base = recoverExpression(builder.rootOperation, () => {
            throw new Error(`Literal builder ${builder.rootOperation.operationId} unexpectedly depends on an input value.`);
          });
          if (base.kind === "object-literal") {
            const properties = [...base.properties];
            for (const mutation of builder.mutationOperations) {
              const key = payloadString(mutation); const replacement = {
                key: { kind: "string-literal", value: key } as RecoveredExpressionV1,
                value: inlineValue(roleValue(mutation, "value"), callPlan),
              };
              const propertyIndex = properties.findIndex((item) =>
                item.key.kind === "string-literal" && item.key.value === key);
              if (propertyIndex < 0) properties.push(replacement); else properties[propertyIndex] = replacement;
            }
            return { kind: "object-literal", properties };
          }
          if (base.kind === "array-literal") {
            const elements = [...base.elements];
            for (const mutation of builder.mutationOperations) {
              const index = unsignedImmediate(mutation, mutation.immediates.length - 1, "own-property index");
              elements[index] = inlineValue(roleValue(mutation, "value"), callPlan);
            }
            return { kind: "array-literal", elements };
          }
          throw new Error(`Literal builder ${builder.rootOperation.operationId} has no literal expression.`);
        };
        const recoverDirectCall = (callOperation: SirOperation, callPlan: DirectMethodCallPlan,
                                   inheritedPlan?: DirectMethodCallPlan): RecoveredExpressionV1 => {
          // The member lookup and call may have used separate register aliases of the same
          // receiver. Record those folded aliases only when they have no surviving assignment.
          for (const id of callPlan.receiverAliasOperationIds) {
            const move = operationById.get(id)!;
            if (!move.resultValueIds.some(valueId => nameByValue.has(valueId)) || emissionPlan!.forwardedMoveOperationIds.has(id))
              inlineOrigins?.add(id);
          }
          const operand = (valueId: string): RecoveredExpressionV1 => {
            const definition = definitions.get(valueId);
            if (definition !== undefined && callPlan.inlineArgumentOperationIds.has(definition.operationId))
              return inlineValue(valueId, callPlan);
            if (definition !== undefined && inheritedPlan?.inlineArgumentOperationIds.has(definition.operationId))
              return inlineValue(valueId, inheritedPlan);
            return recoveredValue(valueId);
          };
          let receiver: RecoveredExpressionV1;
          if (callPlan.receiverCallOperationId !== null) {
            const receiverOperation = operationById.get(callPlan.receiverCallOperationId);
            const receiverPlan = directMethodCalls.get(callPlan.receiverCallOperationId);
            if (receiverOperation === undefined || receiverPlan === undefined)
              throw new Error(`Direct method call ${callOperation.operationId} has no receiver call plan.`);
            receiver = recoverDirectCall(receiverOperation, receiverPlan, inheritedPlan);
          } else receiver = callPlan.receiverGlobalName === null
            ? operand(callPlan.receiverValueId!)
            : { kind: "identifier", name: callPlan.receiverGlobalName };
          return { kind: "method-call", receiver, property: callPlan.propertyName,
            arguments: callArgumentValueIds(callOperation).map(operand) };
        };
        const inlineValue = (valueId: string, callPlan: DirectMethodCallPlan): RecoveredExpressionV1 => {
          const definition = definitions.get(valueId);
          if (definition === undefined || !callPlan.inlineArgumentOperationIds.has(definition.operationId))
            return recoveredValue(valueId);
          const lexicalGuard = callPlan.definedLexicalGuardsByValueId.get(valueId);
          if (lexicalGuard !== undefined) {
            const unguarded = recoverExpression(definition,
              (inputValueId) => inlineValue(inputValueId, callPlan));
            return recoverExpression(lexicalGuard,
              (inputValueId) => inputValueId === valueId ? unguarded : inlineValue(inputValueId, callPlan));
          }
          const builder = callPlan.literalBuildersByOperationId.get(definition.operationId);
          if (builder !== undefined) return buildInlineLiteral(builder, callPlan);
          const nestedCall = directMethodCalls.get(definition.operationId);
          if (nestedCall !== undefined) return recoverDirectCall(definition, nestedCall, callPlan);
          const globalName = directGlobalIdentifierName(definition);
          return globalName === null
            ? recoverExpression(definition, (inputValueId) => inlineValue(inputValueId, callPlan))
            : { kind: "identifier", name: globalName };
        };
        expression = withInlineOrigins(() => recoveredExpressionToJavaScript(recoverDirectCall(operation, directCall), requiredIntrinsics, f));
      }
    }
    const target = operation.resultValueIds[0] === undefined ? undefined : nameByValue.get(operation.resultValueIds[0]);
    if (target !== undefined) return dispatch && !locallyDeclaredValueIds.has(operation.resultValueIds[0]!)
      ? [record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), expression)), ids)]
      : [declare(target, expression, ts.NodeFlags.Const, ids)];
    return observable(operation) ? [record(f.createExpressionStatement(expression), ids)] : [];
  };
  const emitCopies = (edgeId: string): ts.Statement[] => (copyByEdge.get(edgeId)?.sequentialMoves ?? []).filter(move => {
    const binding = plan.bindings.find(b => b.bindingId === move.targetBindingId);
    return !binding?.valueId || !suppressedValues.has(binding.valueId);
  }).map((move) => {
    const target = nameByBinding.get(move.targetBindingId); if (target === undefined) throw new Error(`Unknown copy target.`);
    const sourceBinding = move.source.kind === 'binding' ? plan.bindings.find(b=>b.bindingId===move.source.id) : undefined;
    const sourceValue = sourceBinding?.valueId;
    const sourceDefinition = sourceValue ? definitions.get(sourceValue) : undefined;
    const foldedSource = sourceValue!==null&&sourceValue!==undefined&&expressionPlan.immutableValueRoots.has(sourceValue)||
      sourceDefinition?.kind==='Core.Move' && emissionPlan!.forwardedMoveOperationIds.has(sourceDefinition.operationId);
    const sourceName = move.source.kind === "binding" && !foldedSource ? nameByBinding.get(move.source.id) : undefined;
    return record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(target),
      sourceName === undefined ? value(foldedSource ? sourceValue! : move.source.id) : f.createIdentifier(sourceName))), []);
  });
  const emitBlock = (blockId: string, copyKinds = new Set<string>()): ts.Statement[] => {
    const block = blockById.get(blockId); if (block === undefined) throw new Error(`AST block ${blockId} is missing.`);
    const statements = block.operationNodeIds.flatMap((nodeId) => {
      const operation = operationById.get(astOperationByNode.get(nodeId)!);
      if (operation === undefined) throw new Error(`AST operation node ${nodeId} is missing.`); return emitOperation(operation);
    });
    for (const edgeId of block.outgoingTransferIds) {
      const transfer = transferById.get(edgeId); if (transfer === undefined) continue;
      const terminal = transfer.kind === "continue" || transfer.kind === "break";
      if (copyKinds.has(transfer.kind) || terminal) statements.push(...emitCopies(edgeId));
      if (transfer.kind === "continue") statements.push(f.createContinueStatement());
      if (transfer.kind === "break") statements.push(f.createBreakStatement());
    }
    return statements;
  };
  const controlFor = (region: AstRegionNode): SirOperation => {
    const block = region.headerBlockNodeId === null ? undefined : blockByNode.get(region.headerBlockNodeId);
    const control = block?.operationNodeIds.map((id) => operationById.get(astOperationByNode.get(id)!))
      .find((operation) => operation?.kind === "Control.If");
    if (control === undefined) throw new Error(`Region ${region.regionId} has no Control.If.`); return control;
  };
  const conditionFor = (control: SirOperation, trueEdge: boolean) => {
    const producer = definitions.get(control.operandValueIds[0]!)!;
    const sentinel = control.operandValueIds[1] === undefined ? undefined : definitions.get(control.operandValueIds[1]);
    const conditionalEdges = fn.edges.filter((edge) => edge.fromBlockId === control.blockId &&
      (edge.kind === "true" || edge.kind === "false"));
    // Raw-CFG import has already normalized JEQZ/JNEZ branch directions to the
    // semantic truth value. Abckit graph edges still describe the IF condition
    // against zero, so CC_EQ needs the historical inversion there.
    const comparisonSelectsTrue = conditionalEdges.length === 2 && conditionalEdges.every((edge) =>
      edge.evidence === "raw-cfg-fallthrough" || edge.evidence === "raw-cfg-branch") ? true :
      control.conditionCode === 2;
    const selectProducerTruth = trueEdge === comparisonSelectsTrue;
    let expression: ts.Expression;
    const producerDecision = emissionPlan!.decisions.get(producer.operationId);
    if (producerDecision?.mode !== "absorbed" || producerDecision.reason !== "branch-condition") {
      // Keep shared/non-adjacent boolean results at their original scheduled location.
      // Recomputing a comparison here could repeat coercion, getters or exceptions.
      const input = value(control.operandValueIds[0]!);
      expression = selectProducerTruth ? input : f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, input);
      return { expression, ids: [...(sentinel === undefined ? [] : [sentinel.operationId]), control.operationId] };
    }
    if (producer.kind === "Dyn.IsTrue" || producer.kind === "Dyn.IsFalse") {
      const input = value(roleValue(producer, "input"));
      const negateInput = producer.kind === "Dyn.IsFalse" ? selectProducerTruth : !selectProducerTruth;
      expression = negateInput ? f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, input) : input;
    } else {
      const comparison = expressionFor(producer);
      expression = selectProducerTruth ? comparison
        : f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createParenthesizedExpression(comparison));
    }
    return { expression, ids: [producer.operationId, ...(sentinel === undefined ? [] : [sentinel.operationId]),
      control.operationId] };
  };
  const regionBlocks = (region: AstRegionNode, visiting = new Set<string>()): Set<string> => {
    if (visiting.has(region.regionId)) throw new Error(`Nested region cycle reaches ${region.regionId}.`);
    const next = new Set(visiting).add(region.regionId); const result = new Set<string>();
    for (const id of region.childNodeIds) {
      if (blockByNode.has(id)) result.add(id);
      else { const child = regionById.get(id.replace(/:ast-region$/, ""));
        if (child === undefined) throw new Error(`Unknown nested region child ${id}.`);
        regionBlocks(child, next).forEach((blockId) => result.add(blockId)); }
    }
    return result;
  };
  const emitChildren = (region: AstRegionNode, allowed?: ReadonlySet<string>): ts.Statement[] =>
    region.childNodeIds.flatMap((id) => {
      const block = blockByNode.get(id);
      if (block !== undefined) return reachableBlocks.has(block.blockId) &&
        (allowed === undefined || allowed.has(id))
        ? emitBlock(block.blockId, new Set(["next"])) : [];
      const child = regionById.get(id.replace(/:ast-region$/, ""));
      if (child === undefined) throw new Error(`Unknown nested region child ${id}.`);
      const blocks = regionBlocks(child); const included = [...blocks].filter((blockId) => allowed?.has(blockId));
      if (allowed !== undefined && included.length === 0) return [];
      if (allowed !== undefined && included.length !== blocks.size)
        throw new Error(`Nested region ${child.regionId} crosses an outer region arm.`);
      return emitRegion(child);
    });
  const emitRegion = (region: AstRegionNode): ts.Statement[] => {
    if (region.kind === "sequence") return emitChildren(region);
    const header = region.headerBlockNodeId === null ? undefined : blockByNode.get(region.headerBlockNodeId);
    if (header === undefined) throw new Error(`Region ${region.regionId} has no header.`);
    const prefix = emitBlock(header.blockId); const control = controlFor(region);
    const armBody = (arm: AstRegionNode["arms"][number]): ts.Statement[] => [
      ...arm.edgeIds.flatMap((edgeId) => emitCopies(edgeId)),
      ...emitChildren(region, new Set(arm.blockNodeIds)),
    ];
    if (region.kind === "if") {
      const trueArm = region.arms.find((arm) => arm.kind === "true")!;
      const falseArm = region.arms.find((arm) => arm.kind === "false")!;
      const yes = armBody(trueArm); const no = armBody(falseArm); const selectTrue = yes.length > 0 || no.length === 0;
      const condition = conditionFor(control, selectTrue); const thenBody = selectTrue ? yes : no; const elseBody = selectTrue ? no : yes;
      return [...prefix, record(f.createIfStatement(condition.expression, f.createBlock(thenBody, true),
        elseBody.length === 0 ? undefined : f.createBlock(elseBody, true)), condition.ids)];
    }
    if (region.kind === "loop") {
      const arm = region.arms.find((item) => item.kind === "loop-body");
      if (arm === undefined || arm.edgeIds.length !== 1) throw new Error(`Loop ${region.regionId} has no single body edge.`);
      // Structuring classifies this transfer as loop-body, not if-true/if-false.
      // Its original CFG edge retains the branch polarity (raw edges are already
      // normalized; graph condition-code inversion remains in conditionFor).
      const bodyEdge = fn.edges.find((edge) => edge.edgeId === arm.edgeIds[0]);
      if (bodyEdge?.fromBlockId !== control.blockId || (bodyEdge.kind !== "true" && bodyEdge.kind !== "false"))
        throw new Error(`Loop ${region.regionId} has no proven conditional body edge.`);
      const condition = conditionFor(control, bodyEdge.kind === "true");
      const exitCopies = region.arms.flatMap((item) => item.edgeIds).filter((edgeId) =>
        transferById.get(edgeId)?.kind === "loop-exit").flatMap((edgeId) => emitCopies(edgeId));
      return [...prefix, record(f.createWhileStatement(condition.expression, f.createBlock(armBody(arm), true)),
        condition.ids), ...exitCopies];
    }
    throw new Error(`Region ${region.regionId} is outside the JavaScript adapter.`);
  };
  const statements: ts.Statement[] = [];
  if (fn.operations.some(operation => operation.kind === "Dyn.SuperCallForwardAllArgs" || operation.kind === "Dyn.CopyRestArgs")) {
    // The implementation ABI has four extra arguments; never forward these or pad
    // missing user arguments to the bytecode's declared parameter count.
    statements.push(declare(FORWARDED_ARGUMENTS, f.createCallExpression(
      f.createPropertyAccessExpression(f.createPropertyAccessExpression(
        f.createPropertyAccessExpression(f.createIdentifier("Array"), "prototype"), "slice"), "call"),
      undefined, [f.createIdentifier("arguments"), f.createNumericLiteral(4)]), ts.NodeFlags.Const, []));
  }
  const declaredBindings = dispatch ? plan.bindings.filter((item) => item.kind !== "parameter" &&
    (item.valueId === null || !suppressedValues.has(item.valueId)) &&
    (item.valueId === null || (reachableBlocks.has(definitions.get(item.valueId)?.blockId ?? "") &&
      !locallyDeclaredValueIds.has(item.valueId) &&
      !emissionPlan!.suppressDispatchDeclarationOperationIds.has(definitions.get(item.valueId)?.operationId ?? "")))) :
    plan.bindings.filter((item) => item.kind === "phi" || item.kind === "scratch");
  const declaredNames = new Set<string>();
  for (const id of iterationValues) if (!declaredBindings.some(b => b.valueId === id))
    statements.push(declare(nameByValue.get(id)!, undefined, ts.NodeFlags.Let, []));
  for (const binding of declaredBindings) {
    const name = nameByBinding.get(binding.bindingId)!;
    if (declaredNames.has(name)) continue;
    declaredNames.add(name);
    const operation = binding.valueId === null ? undefined : definitions.get(binding.valueId);
    statements.push(declare(name, undefined, ts.NodeFlags.Let,
      operation?.kind === "Core.Phi" || operation?.kind === "Core.CatchPhi" ? [operation.operationId] : []));
  }
  const structured = protectedFlow?.flow ?? normalControlFlow;
  const emitProtectedCopies = (edgeId: string): ts.Statement[] => {
    const statements = emitCopies(edgeId);
    const edge = edgesById.get(edgeId);
    if (!edge || edge.kind === "exception") return statements;
    const lastOperation = sirBlocks.get(edge.fromBlockId)?.operationIds.at(-1);
    if (!lastOperation || operationById.get(lastOperation)?.kind !== "Control.Jump") return statements;
    // The structured edge implements this jump implicitly. Its copy, or a
    // harmless anchor in the low-level view, keeps the original PC navigable.
    if (statements.length) record(statements[0]!, [lastOperation]);
    else statements.push(record(f.createEmptyStatement(), [lastOperation]));
    return statements;
  };
  if (structured !== null) statements.push(...emitNormalControlFlow(structured, {
    operations: blockId => blockById.get(blockId)!.operationNodeIds.map(id => operationById.get(astOperationByNode.get(id)!)!),
    emitOperation, emitCopies: protectedFlow ? emitProtectedCopies : emitCopies,
    conditionFor, record, usedNames: new Set(nameByBinding.values()),
    protectedFlow, nameByValue, value, hasValue: id=>!suppressedValues.has(id),
    retained(entry,exit,blocks) {
      const members=new Set(blocks),fragment={...fn,entryBlockId:entry,blocks:fn.blocks.filter(b=>members.has(b.blockId)),
        edges:fn.edges.filter(e=>members.has(e.fromBlockId))};
      return [f.createBlock(emitControlFlowDispatcher(fragment,blockById,astOperationByNode,operationById,transferById,nameByValue,
        emitOperation,emitCopies,conditionFor,record,new Set(nameByBinding.values()),asyncProtocol.branchOverridesByBlockId,
        implicitAsyncRejection.exceptionEdgeIds,f,exit),true)];
    },
    catchRoutes: edgeIds => {
      const routes = new Map<string, { edgeId: string; blocks: string[] }>();
      for (const edgeId of edgeIds) {
        const activeMoves = (copyByEdge.get(edgeId)?.sequentialMoves ?? []).filter(move => {
          const binding = plan.bindings.find(b => b.bindingId === move.targetBindingId);
          return !binding?.valueId || !suppressedValues.has(binding.valueId);
        });
        const shape = JSON.stringify(activeMoves);
        let route = routes.get(shape);
        if (!route) { route = { edgeId, blocks: [] }; routes.set(shape, route); }
        route.blocks.push(edgesById.get(edgeId)!.fromBlockId);
      }
      return [...routes.values()];
    },
  }));
  else if (acyclicControlFlow !== null) statements.push(...emitAcyclicControlFlow(fn, blockById,
    astOperationByNode, operationById, transferById, nameByValue, emitOperation, emitCopies, conditionFor, record,
    declaredNames, asyncProtocol.branchOverridesByBlockId, implicitAsyncRejection.exceptionEdgeIds,
    acyclicControlFlow, f));
  else if (naturalLoopControlFlow !== null) statements.push(...emitNaturalLoopControlFlow(fn, blockById,
    astOperationByNode, operationById, transferById, nameByValue, emitOperation, emitCopies, conditionFor, record,
    declaredNames, asyncProtocol.branchOverridesByBlockId, implicitAsyncRejection.exceptionEdgeIds,
    naturalLoopControlFlow, f));
  else if (dispatch) statements.push(...emitControlFlowDispatcher(fn, blockById, astOperationByNode, operationById,
    transferById, nameByValue, emitOperation, emitCopies, conditionFor, record, declaredNames,
    asyncProtocol.branchOverridesByBlockId, implicitAsyncRejection.exceptionEdgeIds, f));
  else for (const item of plan.rootItems) {
      if (item.kind === "block") {
        if (reachableBlocks.has(item.id)) statements.push(...emitBlock(item.id, new Set(["next"])));
      }
      else { const region = regionById.get(item.id); if (region === undefined) throw new Error(`AST region ${item.id} is missing.`);
        if ([...regionBlocks(region)].some((nodeId) => {
          const block = blockByNode.get(nodeId); return block !== undefined && reachableBlocks.has(block.blockId);
        })) statements.push(...emitRegion(region)); }
    }
  const mappedOperationIds = new Set([...parameterOperationIds, ...records.flatMap((item) => item.operationIds)]);
  const elidedProtocolOperationIds = unique([...asyncProtocol.elidedOperationIds,
    ...implicitAsyncRejection.elidedOperationIds]).filter((operationId) => !mappedOperationIds.has(operationId));
  if (elidedProtocolOperationIds.length > 0) {
    const awaitRecord = records.find((item) => item.operationIds.some((operationId) =>
      operationById.get(operationId)?.kind === "Async.AwaitUncaught"));
    const representative = awaitRecord ?? records[0];
    if (representative === undefined) throw new Error("Elided async protocol has no emitted statement mapping.");
    records.push({ statement: representative.statement, operationIds: elidedProtocolOperationIds });
  }
  const declarationSources: string[] = [];
  if (origins && markOrigin) for (const decision of emissionPlan.decisions.values()) {
    if (decision.mode !== "declaration-absorbed") continue;
    markOrigin(origins.declarationAnchor(decision.targetEntityKey), decision.sourceOperationIds);
    declarationSources.push(...decision.sourceOperationIds);
  }
  const representedOperationIds = unique([...parameterOperationIds, ...records.flatMap((item) => item.operationIds), ...declarationSources]);
  return { functionId: fn.functionId, displayName: displayNameFor(fn, nameOverlays), emittedName,
    declaration: f.createFunctionDeclaration(asyncProtocol.isAsync ? [f.createModifier(ts.SyntaxKind.AsyncKeyword)] : undefined,
      undefined, emittedName, undefined, parameters, undefined,
      f.createBlock(statements, true)), statementRecords: records, parameterOperationIds, representedOperationIds,
    requiredIntrinsics, controlFlow: controlFlow.reductions ? {
      strategy:controlFlow.strategy,localDispatchers:controlFlow.localDispatchers,rejected:controlFlow.rejected,
      reductionCounts:controlFlow.reductions.reduce<Record<string,number>>((counts,step)=>{
        counts[step.operator]=(counts[step.operator]??0)+1;return counts;
      },{}),
    } : controlFlow };
}

function emitAcyclicControlFlow(fn: SirFunction,
                                blockById: ReadonlyMap<string, AstFunctionPlan["blockNodes"][number]>,
                                astOperationByNode: ReadonlyMap<string, string>,
                                operationById: ReadonlyMap<string, SirOperation>,
                                transferById: ReadonlyMap<string, AstFunctionPlan["transfers"][number]>,
                                nameByValue: ReadonlyMap<string, string>,
                                emitOperation: (operation: SirOperation) => ts.Statement[],
                                emitCopies: (edgeId: string) => ts.Statement[],
                                conditionFor: (control: SirOperation, trueEdge: boolean) =>
                                  { expression: ts.Expression; ids: string[] },
                                record: (statement: ts.Statement, operationIds: readonly string[]) => ts.Statement,
                                usedNames: ReadonlySet<string>,
                                branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                ignoredExceptionEdgeIds: ReadonlySet<string>,
                                flow: AcyclicControlFlowPlan,
                                f: typeof ts.factory): ts.Statement[] {
  if (fn.entryBlockId === null) throw new Error("Acyclic control-flow recovery requires an entry block.");
  const edgeById = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  let errorName = "__ark_recoveredError"; let suffix = 2;
  while (usedNames.has(errorName)) errorName = `__ark_recoveredError${suffix++}`;
  const operations = (blockId: string): SirOperation[] => {
    const block = blockById.get(blockId); if (block === undefined) throw new Error(`AST block ${blockId} is missing.`);
    return block.operationNodeIds.map((nodeId) => {
      const operation = operationById.get(astOperationByNode.get(nodeId)!);
      if (operation === undefined) throw new Error(`AST operation node ${nodeId} is missing.`);
      return operation;
    });
  };
  const bindThrowable = (edge: SirFunction["edges"][number]): ts.Statement[] => {
    const sourceOperations = operations(edge.fromBlockId); const throwable = sourceOperations.at(-1);
    if (throwable === undefined) throw new Error(`Exception edge ${edge.edgeId} has no throwable operation.`);
    const catchPhi = operations(edge.toBlockId).find((operation) => operation.kind === "Core.CatchPhi" &&
      operation.phiOperands.some((operand) => operand.kind === "throwable" &&
        operand.throwableOperationId === throwable.operationId));
    const valueId = catchPhi?.resultValueIds[0] ?? throwable.resultValueIds[0];
    const target = valueId === undefined ? undefined : nameByValue.get(valueId);
    if (target === undefined) throw new Error(`Exception edge ${edge.edgeId} has no materialized throwable binding.`);
    return [f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), f.createIdentifier(errorName)))];
  };
  const emitPath = (startBlockId: string, stopBlockId: string | null,
                    ignoredExceptionEdges = new Set<string>()): ts.Statement[] => {
    const statements: ts.Statement[] = []; let blockId: string | null = startBlockId;
    while (blockId !== null && blockId !== stopBlockId) {
      const group = flow.exceptionGroupsByEntryBlockId.get(blockId);
      if (group !== undefined && group.exceptionEdgeIds.every((edgeId) => !ignoredExceptionEdges.has(edgeId))) {
        const representative = edgeById.get(group.exceptionEdgeIds[0]!);
        if (representative === undefined) throw new Error(`Exception group at ${blockId} has no source edge.`);
        const ignored = new Set(ignoredExceptionEdges); group.exceptionEdgeIds.forEach((edgeId) => ignored.add(edgeId));
        const tryBody = emitPath(blockId, group.catchOnly ? group.normalExitBlockId ?? null : group.handlerBlockId, ignored);
        const handler = [...bindThrowable(representative), ...emitCopies(representative.edgeId),
          ...(group.catchOnly ? emitPath(group.handlerBlockId, null, ignored) : [])];
        statements.push(f.createTryStatement(f.createBlock(tryBody, true),
          f.createCatchClause(f.createVariableDeclaration(errorName), f.createBlock(handler, true)), undefined));
        blockId = group.catchOnly ? group.normalExitBlockId ?? null : group.handlerBlockId; continue;
      }
      const block = blockById.get(blockId); if (block === undefined) throw new Error(`AST block ${blockId} is missing.`);
      const blockOperations = operations(blockId); const emitted = blockOperations.flatMap(emitOperation);
      const terminal = blockOperations.some((operation) => operation.kind === "Control.Return" ||
        operation.kind === "Control.ReturnUndefined" || operation.kind === "Control.Throw");
      const override = branchOverrides.get(blockId);
      const outgoing = (override === undefined ? block.outgoingTransferIds : [override.successEdgeId])
        .filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId)).map((edgeId) => edgeById.get(edgeId))
        .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
      const exceptionEdge = outgoing.find((edge) => edge.kind === "exception" &&
        !ignoredExceptionEdges.has(edge.edgeId));
      const normalEdges = outgoing.filter((edge) => edge.kind !== "exception");
      if (exceptionEdge !== undefined) {
        const handler = [...bindThrowable(exceptionEdge), ...emitCopies(exceptionEdge.edgeId),
          ...emitPath(exceptionEdge.toBlockId, null)];
        statements.push(f.createTryStatement(f.createBlock(emitted, true),
          f.createCatchClause(f.createVariableDeclaration(errorName), f.createBlock(handler, true)), undefined));
      } else statements.push(...emitted);
      if (terminal) break;
      if (normalEdges.length === 0) break;
      if (normalEdges.length === 1) {
        statements.push(...emitCopies(normalEdges[0]!.edgeId)); blockId = normalEdges[0]!.toBlockId; continue;
      }
      if (normalEdges.length !== 2) throw new Error(`Block ${blockId} is not an acyclic two-way branch.`);
      const trueEdge = normalEdges.find((edge) => branchSide(edge.kind, transferById.get(edge.edgeId)?.kind) === true);
      const falseEdge = normalEdges.find((edge) => branchSide(edge.kind, transferById.get(edge.edgeId)?.kind) === false);
      const control = blockOperations.find((operation) => operation.kind === "Control.If");
      if (trueEdge === undefined || falseEdge === undefined || control === undefined)
        throw new Error(`Block ${blockId} has no reviewed acyclic branch mapping.`);
      const join: string | null = flow.immediatePostDominatorByBlockId.get(blockId) ?? null;
      const arm = (edge: SirFunction["edges"][number]): ts.Statement[] => [
        ...emitCopies(edge.edgeId), ...(edge.toBlockId === join ? [] :
          emitPath(edge.toBlockId, join, ignoredExceptionEdges)),
      ];
      const yes = arm(trueEdge); const no = arm(falseEdge); const selectTrue = yes.length > 0 || no.length === 0;
      const condition = conditionFor(control, selectTrue); const thenBody = selectTrue ? yes : no;
      const elseBody = selectTrue ? no : yes;
      statements.push(record(f.createIfStatement(condition.expression, f.createBlock(thenBody, true),
        elseBody.length === 0 ? undefined : f.createBlock(elseBody, true)), condition.ids));
      blockId = join;
    }
    if (stopBlockId !== null && blockId !== stopBlockId)
      throw new Error(`Acyclic path from ${startBlockId} does not reach its proven join ${stopBlockId}.`);
    return statements;
  };
  return emitPath(fn.entryBlockId, null);
}

function emitNaturalLoopControlFlow(fn: SirFunction,
                                    blockById: ReadonlyMap<string, AstFunctionPlan["blockNodes"][number]>,
                                    astOperationByNode: ReadonlyMap<string, string>,
                                    operationById: ReadonlyMap<string, SirOperation>,
                                    transferById: ReadonlyMap<string, AstFunctionPlan["transfers"][number]>,
                                    nameByValue: ReadonlyMap<string, string>,
                                    emitOperation: (operation: SirOperation) => ts.Statement[],
                                    emitCopies: (edgeId: string) => ts.Statement[],
                                    conditionFor: (control: SirOperation, trueEdge: boolean) =>
                                      { expression: ts.Expression; ids: string[] },
                                    record: (statement: ts.Statement, operationIds: readonly string[]) => ts.Statement,
                                    usedNames: ReadonlySet<string>,
                                    branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                    ignoredExceptionEdgeIds: ReadonlySet<string>,
                                    flow: NaturalLoopControlFlowPlan,
                                    f: typeof ts.factory, localExit?: string): ts.Statement[] {
  if (fn.entryBlockId === null) throw new Error("Natural-loop recovery requires an entry block.");
  const edgeById = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  let errorName = "__ark_recoveredError"; let suffix = 2;
  while (usedNames.has(errorName)) errorName = `__ark_recoveredError${suffix++}`;
  const operations = (blockId: string): SirOperation[] => {
    const block = blockById.get(blockId); if (block === undefined) throw new Error(`AST block ${blockId} is missing.`);
    return block.operationNodeIds.map((nodeId) => {
      const operation = operationById.get(astOperationByNode.get(nodeId)!);
      if (operation === undefined) throw new Error(`AST operation node ${nodeId} is missing.`);
      return operation;
    });
  };
  const bindThrowable = (edge: SirFunction["edges"][number]): ts.Statement[] => {
    const sourceOperations = operations(edge.fromBlockId); const throwable = sourceOperations.at(-1);
    if (throwable === undefined) throw new Error(`Exception edge ${edge.edgeId} has no throwable operation.`);
    const catchPhi = operations(edge.toBlockId).find((operation) => operation.kind === "Core.CatchPhi" &&
      operation.phiOperands.some((operand) => operand.kind === "throwable" &&
        operand.throwableOperationId === throwable.operationId));
    const valueId = catchPhi?.resultValueIds[0] ?? throwable.resultValueIds[0];
    const target = valueId === undefined ? undefined : nameByValue.get(valueId);
    if (target === undefined) throw new Error(`Exception edge ${edge.edgeId} has no materialized throwable binding.`);
    return [f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), f.createIdentifier(errorName)))];
  };
  const outgoing = (blockId: string): SirFunction["edges"] => {
    const block = blockById.get(blockId); if (block === undefined) throw new Error(`AST block ${blockId} is missing.`);
    const override = branchOverrides.get(blockId);
    return (override === undefined ? block.outgoingTransferIds : [override.successEdgeId])
      .filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId))
      .map((edgeId) => edgeById.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
  };
  const terminal = (items: readonly SirOperation[]) => items.some((operation) => operation.kind === "Control.Return" ||
    operation.kind === "Control.ReturnUndefined" || operation.kind === "Control.Throw");
  const conditionStatement = (blockId: string, edges: SirFunction["edges"],
                              arm: (edge: SirFunction["edges"][number]) => ts.Statement[]): ts.Statement => {
    const blockOperations = operations(blockId); const control = blockOperations.find((operation) => operation.kind === "Control.If");
    const trueEdge = edges.find((edge) => branchSide(edge.kind, transferById.get(edge.edgeId)?.kind) === true);
    const falseEdge = edges.find((edge) => branchSide(edge.kind, transferById.get(edge.edgeId)?.kind) === false);
    if (control === undefined || trueEdge === undefined || falseEdge === undefined)
      throw new Error(`Block ${blockId} has no reviewed loop branch mapping.`);
    const condition = conditionFor(control, true);
    return record(f.createIfStatement(condition.expression, f.createBlock(arm(trueEdge), true),
      f.createBlock(arm(falseEdge), true)), condition.ids);
  };
  function emitOuterPath(startBlockId: string, stopBlockId: string | null): ts.Statement[] {
    const statements: ts.Statement[] = []; let blockId: string | null = startBlockId;
    while (blockId !== null && blockId !== stopBlockId) {
      if (blockId === flow.headerBlockId) {
        statements.push(f.createWhileStatement(f.createTrue(), f.createBlock(emitLoopPath(blockId, null), true)));
        blockId = flow.joinBlockId; continue;
      }
      const blockOperations = operations(blockId); const emitted = blockOperations.flatMap(emitOperation);
      const allEdges = outgoing(blockId); const exceptionEdge = allEdges.find((edge) => edge.kind === "exception");
      const edges = allEdges.filter((edge) => edge.kind !== "exception");
      if (exceptionEdge === undefined) statements.push(...emitted);
      else statements.push(f.createTryStatement(f.createBlock(emitted, true),
        f.createCatchClause(f.createVariableDeclaration(errorName), f.createBlock([
          ...bindThrowable(exceptionEdge), ...emitCopies(exceptionEdge.edgeId),
          ...emitOuterPath(exceptionEdge.toBlockId, null),
        ], true)), undefined));
      if (terminal(blockOperations)) break;
      if (edges.length === 0) break;
      if (edges.length === 1) {
        statements.push(...emitCopies(edges[0]!.edgeId)); blockId = edges[0]!.toBlockId; continue;
      }
      if (edges.length !== 2) throw new Error(`Block ${blockId} is not an outer two-way branch.`);
      const join = flow.immediatePostDominatorByBlockId.get(blockId) ?? null;
      statements.push(conditionStatement(blockId, edges, (edge) => [
        ...emitCopies(edge.edgeId), ...(edge.toBlockId === join ? [] : emitOuterPath(edge.toBlockId, join)),
      ]));
      blockId = join;
    }
    if (stopBlockId !== null && blockId !== stopBlockId)
      throw new Error(`Outer loop path from ${startBlockId} does not reach ${stopBlockId}.`);
    return statements;
  }
  function emitLoopExit(edge: SirFunction["edges"][number]): ts.Statement[] {
    const statements = [...emitCopies(edge.edgeId)];
    if (edge.toBlockId !== flow.joinBlockId) statements.push(...emitOuterPath(edge.toBlockId, flow.joinBlockId));
    if (flow.joinBlockId !== null) statements.push(f.createBreakStatement());
    return statements;
  }
  function emitLoopPath(startBlockId: string, stopBlockId: string | null): ts.Statement[] {
    const statements: ts.Statement[] = []; let blockId: string | null = startBlockId;
    while (blockId !== null && blockId !== stopBlockId) {
      if (!flow.memberBlockIds.has(blockId)) throw new Error(`Loop path escaped through ${blockId}.`);
      const blockOperations = operations(blockId); const emitted = blockOperations.flatMap(emitOperation);
      const allEdges = outgoing(blockId); const exceptionEdge = allEdges.find((edge) => edge.kind === "exception");
      const edges = allEdges.filter((edge) => edge.kind !== "exception");
      if (exceptionEdge === undefined) statements.push(...emitted);
      else statements.push(f.createTryStatement(f.createBlock(emitted, true),
        f.createCatchClause(f.createVariableDeclaration(errorName), f.createBlock([
          ...bindThrowable(exceptionEdge), ...emitCopies(exceptionEdge.edgeId),
          ...emitOuterPath(exceptionEdge.toBlockId, null),
        ], true)), undefined));
      if (terminal(blockOperations)) break;
      const transition = (edge: SirFunction["edges"][number]): ts.Statement[] => {
        if (flow.backEdgeIds.has(edge.edgeId)) return [...emitCopies(edge.edgeId), f.createContinueStatement()];
        if (!flow.memberBlockIds.has(edge.toBlockId)) return emitLoopExit(edge);
        return [...emitCopies(edge.edgeId), ...emitLoopPath(edge.toBlockId, null)];
      };
      if (edges.length === 0) break;
      if (edges.length === 1) {
        const edge = edges[0]!;
        if (flow.backEdgeIds.has(edge.edgeId)) { statements.push(...emitCopies(edge.edgeId), f.createContinueStatement()); return statements; }
        if (!flow.memberBlockIds.has(edge.toBlockId)) { statements.push(...emitLoopExit(edge)); return statements; }
        statements.push(...emitCopies(edge.edgeId)); blockId = edge.toBlockId; continue;
      }
      if (edges.length !== 2) throw new Error(`Loop block ${blockId} has more than two successors.`);
      const candidate: string | null = flow.immediatePostDominatorByBlockId.get(blockId) ?? null;
      const join: string | null = candidate !== null && flow.memberBlockIds.has(candidate) ? candidate : null;
      statements.push(conditionStatement(blockId, edges, (edge) => {
        if (flow.backEdgeIds.has(edge.edgeId) || !flow.memberBlockIds.has(edge.toBlockId)) return transition(edge);
        return [...emitCopies(edge.edgeId), ...(edge.toBlockId === join ? [] : emitLoopPath(edge.toBlockId, join))];
      }));
      if (join === null) return statements;
      blockId = join;
    }
    if (stopBlockId !== null && blockId !== stopBlockId)
      throw new Error(`Loop path from ${startBlockId} does not reach ${stopBlockId}.`);
    return statements;
  }
  return emitOuterPath(fn.entryBlockId, null);
}

function emitControlFlowDispatcher(fn: SirFunction,
                                   blockById: ReadonlyMap<string, AstFunctionPlan["blockNodes"][number]>,
                                   astOperationByNode: ReadonlyMap<string, string>,
                                   operationById: ReadonlyMap<string, SirOperation>,
                                   transferById: ReadonlyMap<string, AstFunctionPlan["transfers"][number]>,
                                   nameByValue: ReadonlyMap<string, string>,
                                   emitOperation: (operation: SirOperation) => ts.Statement[],
                                   emitCopies: (edgeId: string) => ts.Statement[],
                                   conditionFor: (control: SirOperation, trueEdge: boolean) =>
                                     { expression: ts.Expression; ids: string[] },
                                   record: (statement: ts.Statement, operationIds: readonly string[]) => ts.Statement,
                                   usedNames: ReadonlySet<string>,
                                   branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                   ignoredExceptionEdgeIds: ReadonlySet<string>,
                                   f: typeof ts.factory, localExit?: string): ts.Statement[] {
  if (fn.entryBlockId === null) throw new Error("The control-flow dispatcher requires an entry block.");
  let stateName = "__ark_dispatchState"; let suffix = 2;
  while (usedNames.has(stateName)) stateName = `__ark_dispatchState${suffix++}`;
  let errorName = "__ark_dispatchError"; suffix = 2;
  while (usedNames.has(errorName) || errorName === stateName) errorName = `__ark_dispatchError${suffix++}`;
  const state = () => f.createIdentifier(stateName);
  const labelByBlockId = new Map<string, string>();
  const usedLabels = new Set<string>();
  const blockLabel = (blockId: string): string => {
    const cached = labelByBlockId.get(blockId);
    if (cached !== undefined) return cached;
    const hashBlock = /^sha256:[0-9a-f]+@block:(.+)$/i.exec(blockId);
    let candidate = hashBlock ? `block_${hashBlock[1]}` : blockId;
    if (/^sha256:[0-9a-f]{16,}/i.test(candidate)) candidate = `block_${labelByBlockId.size + 1}`;
    let unique = candidate;
    let suffixIndex = 2;
    while (usedLabels.has(unique)) unique = `${candidate}_${suffixIndex++}`;
    usedLabels.add(unique);
    labelByBlockId.set(blockId, unique);
    return unique;
  };
  const edgeById = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const operations = (blockId: string): SirOperation[] => {
    const block = blockById.get(blockId); if (block === undefined) throw new Error(`AST block ${blockId} is missing.`);
    return block.operationNodeIds.map((nodeId) => {
      const operation = operationById.get(astOperationByNode.get(nodeId)!);
      if (operation === undefined) throw new Error(`AST operation node ${nodeId} is missing.`);
      return operation;
    });
  };
  const transition = (edgeId: string, operationIds: readonly string[] = []): ts.Statement[] => {
    const edge = edgeById.get(edgeId); if (edge === undefined) throw new Error(`CFG edge ${edgeId} is missing.`);
    const jump = operations(edge.fromBlockId).find((operation) => operation.kind === "Control.Jump");
    const setState = f.createExpressionStatement(f.createAssignment(state(), f.createStringLiteral(blockLabel(edge.toBlockId))));
    return [...emitCopies(edgeId), record(setState, [...operationIds, ...(jump === undefined ? [] : [jump.operationId])]),
      f.createContinueStatement()];
  };
  const bindThrowable = (edgeId: string): ts.Statement[] => {
    const edge = edgeById.get(edgeId); if (edge === undefined) throw new Error(`CFG edge ${edgeId} is missing.`);
    const sourceOperations = operations(edge.fromBlockId); const throwable = sourceOperations.at(-1);
    if (throwable === undefined) throw new Error(`Exception edge ${edgeId} has no throwable operation.`);
    const targetOperations = operations(edge.toBlockId);
    const catchPhi = targetOperations.find((operation) => operation.kind === "Core.CatchPhi" &&
      operation.phiOperands.some((operand) => operand.kind === "throwable" &&
        operand.throwableOperationId === throwable.operationId));
    const valueId = catchPhi?.resultValueIds[0] ?? throwable.resultValueIds[0];
    const target = valueId === undefined ? undefined : nameByValue.get(valueId);
    if (target === undefined) throw new Error(`Exception edge ${edgeId} has no materialized throwable binding.`);
    return [f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), f.createIdentifier(errorName)))];
  };
  const reachable = dispatcherReachableBlocks(fn, branchOverrides, ignoredExceptionEdgeIds);
  const cases: ts.CaseOrDefaultClause[] = fn.blocks.filter((block) => reachable.has(block.blockId)).slice()
    .sort((left, right) => left.rpoIndex - right.rpoIndex ||
    compareText(left.blockId, right.blockId)).map((block) => {
    const blockOperations = operations(block.blockId);
    const body = blockOperations.flatMap(emitOperation);
    const outgoing = block.successorEdgeIds.filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId))
      .map((edgeId) => edgeById.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    const exceptionEdge = outgoing.find((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception");
    const terminal = blockOperations.some((operation) =>
      operation.kind === "Control.Return" || operation.kind === "Control.ReturnUndefined" || operation.kind === "Control.Throw");
    const branchOverride = branchOverrides.get(block.blockId);
    if (!terminal && branchOverride !== undefined)
      body.push(...transition(branchOverride.successEdgeId, branchOverride.elidedOperationIds));
    else if (!terminal && normalEdges.length === 0 && exceptionEdge === undefined) body.push(f.createReturnStatement());
    else if (!terminal && normalEdges.length === 1) body.push(...transition(normalEdges[0]!.edgeId));
    else if (!terminal && normalEdges.length === 2) {
      const control = blockOperations.find((operation) => operation.kind === "Control.If");
      if (control === undefined) throw new Error(`Block ${block.blockId} has no Control.If.`);
      const trueEdge = normalEdges.find((edge) => branchSide(edge.kind, transferById.get(edge.edgeId)?.kind) === true);
      const falseEdge = normalEdges.find((edge) => branchSide(edge.kind, transferById.get(edge.edgeId)?.kind) === false);
      if (trueEdge === undefined || falseEdge === undefined)
        throw new Error(`Block ${block.blockId} has no reviewed two-way branch mapping.`);
      const condition = conditionFor(control, true);
      body.push(record(f.createIfStatement(condition.expression, f.createBlock(transition(trueEdge.edgeId), true),
        f.createBlock(transition(falseEdge.edgeId), true)), condition.ids));
    }
    const guarded = exceptionEdge === undefined ? body : [f.createTryStatement(f.createBlock(body, true),
      f.createCatchClause(f.createVariableDeclaration(errorName), f.createBlock([
        ...bindThrowable(exceptionEdge.edgeId), ...transition(exceptionEdge.edgeId),
      ], true)), undefined)];
    return f.createCaseClause(f.createStringLiteral(blockLabel(block.blockId)), [f.createBlock(guarded, true)]);
  });
  cases.push(f.createDefaultClause([f.createThrowStatement(f.createNewExpression(f.createIdentifier("Error"), undefined,
    [f.createStringLiteral(`Invalid control-flow state in ${fn.name || "function"}`)]))]));
  return [f.createVariableStatement(undefined, f.createVariableDeclarationList([
    f.createVariableDeclaration(stateName, undefined, undefined, f.createStringLiteral(blockLabel(fn.entryBlockId)))], ts.NodeFlags.Let)),
  f.createWhileStatement(localExit ? f.createStrictInequality(state(), f.createStringLiteral(blockLabel(localExit))) : f.createTrue(), f.createBlock([
    f.createSwitchStatement(state(), f.createCaseBlock(cases)),
  ], true))];
}

function dispatcherReachableBlocks(fn: SirFunction,
                                   branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                   ignoredEdgeIds: ReadonlySet<string>): Set<string> {
  const reachable = new Set<string>(); if (fn.entryBlockId === null) return reachable;
  const edgeById = new Map(fn.edges.map((edge) => [edge.edgeId, edge])); const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!; if (reachable.has(blockId)) continue; reachable.add(blockId);
    const block = fn.blocks.find((item) => item.blockId === blockId); if (block === undefined) continue;
    const override = branchOverrides.get(blockId);
    const edges = block.successorEdgeIds.filter((edgeId) => !ignoredEdgeIds.has(edgeId))
      .map((edgeId) => edgeById.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined)
      .filter((edge) => override === undefined || edge.kind === "exception" || edge.edgeId === override.successEdgeId);
    for (const edge of edges) if (!reachable.has(edge.toBlockId)) pending.push(edge.toBlockId);
  }
  return reachable;
}

function referencedFunctionKeys(fn: SirFunction, context: RecoveryContextV1): Array<string | null | undefined> {
  return fn.operations.flatMap((operation) => {
    if (operation.kind === "Definition.ObjectFromBuffer") {
      const bufferKey = operation.payload.values.find(item => item.kind === "literal-array")?.rawEntityKey;
      const buffer = context.literalArrays.find(item => item.rawEntityKey === bufferKey);
      return buffer?.objectProperties?.flatMap(property => property.kind === "value" || property.kind === "accessor" ? [] : [property.rawFunctionEntityKey]) ?? [];
    }
    if (!["Definition.Function", "Definition.Method", "Definition.Class"].includes(operation.kind)) return [];
    const direct = operation.payload.values.find((item) => item.kind === "function")?.rawEntityKey;
    if (operation.kind !== "Definition.Class") return [direct];
    const bufferKey = operation.payload.values.find((item) => item.kind === "literal-array")?.rawEntityKey;
    const buffer = context.classBuffers.find((item) => item.rawEntityKey === bufferKey);
    return [direct, ...(buffer?.status === "decoded" ? buffer.methods.map((method) => method.rawFunctionEntityKey) : [])];
  });
}
function collectStatements(block: ts.Block): ts.Statement[] {
  const result: ts.Statement[] = [];
  const visit = (statement: ts.Statement): void => {
    result.push(statement);
    if (ts.isBlock(statement)) statement.statements.forEach(visit);
    else if (ts.isIfStatement(statement)) {
      if (ts.isBlock(statement.thenStatement)) statement.thenStatement.statements.forEach(visit);
      else visit(statement.thenStatement);
      if (statement.elseStatement !== undefined) {
        if (ts.isBlock(statement.elseStatement)) statement.elseStatement.statements.forEach(visit);
        else visit(statement.elseStatement);
      }
    } else if (ts.isLabeledStatement(statement)) visit(statement.statement);
    else if (ts.isIterationStatement(statement, false)) {
      if (ts.isBlock(statement.statement)) statement.statement.statements.forEach(visit); else visit(statement.statement);
    } else if (ts.isSwitchStatement(statement)) statement.caseBlock.clauses.forEach((clause) =>
      clause.statements.forEach(visit));
    else if (ts.isTryStatement(statement)) {
      statement.tryBlock.statements.forEach(visit);
      statement.catchClause?.block.statements.forEach(visit);
      statement.finallyBlock?.statements.forEach(visit);
    }
  };
  block.statements.forEach(visit); return result;
}
function displayNameFor(fn: SirFunction, overlays?: ReadonlyMap<string, string>): string {
  return fn.rawFunctionEntityKey === null ? fn.name : overlays?.get(fn.rawFunctionEntityKey) ?? fn.name;
}
function applyRecoveredNameOverlay(expression: RecoveredExpressionV1,
                                   overlays?: ReadonlyMap<string, string>): RecoveredExpressionV1 {
  if (overlays === undefined || overlays.size === 0) return expression;
  if (expression.kind === "intrinsic-create-closure" || expression.kind === "intrinsic-create-method") {
    const name = overlays.get(expression.rawFunctionEntityKey);
    return name === undefined ? expression : { ...expression, name };
  }
  if (expression.kind === "intrinsic-create-class") {
    const name = overlays.get(expression.rawConstructorEntityKey) ?? expression.name;
    const methods = expression.methods.map((method) => {
      const methodName = overlays.get(method.rawFunctionEntityKey);
      return methodName === undefined ? method : { ...method, name: methodName };
    });
    if (name === expression.name && methods.every((method, index) => method === expression.methods[index]))
      return expression;
    return { ...expression, name, methods };
  }
  return expression;
}
function unique(values: readonly string[]): string[] { return [...new Set(values)]; }
function uniqueIdentifier(displayName: string, index: number, used: Set<string>): string {
  let base = safeIdentifier(displayName, `recoveredFunction${index}`);
  if (reserved(base)) base = `recovered_${base}`;
  let candidate = base; let suffix = 2;
  while (used.has(candidate)) candidate = `${base}_${suffix++}`;
  used.add(candidate); return candidate;
}
function safeIdentifier(value: string, fallback: string): string {
  const normalized = value.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(normalized) && normalized.length > 0 ? normalized : fallback;
}
function reserved(value: string): boolean {
  return new Set(["await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
    "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
    "import", "in", "instanceof", "let", "new", "null", "return", "static", "super", "switch", "this",
    "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield"]).has(value);
}
function spanFromNode(sourceFile: ts.SourceFile, node: ts.Node, kind: SourceSpan["kind"], sourceEntityId: string,
                      parentSpanId: string | null, originSetIds: readonly string[], text: string): SourceSpan {
  const startOffset = node.getStart(sourceFile); const endOffset = node.end;
  const start = point(sourceFile, startOffset); const end = point(sourceFile, endOffset);
  return { spanId: `span:javascript:${kind}:${sourceEntityId}`, kind, sourceEntityId, parentSpanId, start, end,
    textHash: canonicalHash(text.slice(startOffset, endOffset)), originSetIds: [...new Set(originSetIds)].sort(compareText) };
}
function point(sourceFile: ts.SourceFile, offset: number): SourcePoint {
  const location = sourceFile.getLineAndCharacterOfPosition(offset);
  return { offset, line: location.line + 1, column: location.character };
}
function getParseDiagnostics(sourceFile: ts.SourceFile): string[] {
  const diagnostics = (sourceFile as ts.SourceFile & { readonly parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
  return diagnostics.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n"));
}
