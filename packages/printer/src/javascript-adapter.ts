import * as ts from "typescript";
import { emitNormalControlFlow } from "./normal-control-flow.js";
import { createRestArgumentsHelpers } from "./javascript-expression.js";
import { RECOVERABLE_EXPRESSION_KINDS_V1, recoverOperationExpressionV1,
  FUNCTION_OBJECT_PARAMETER, NEW_TARGET_PARAMETER, THIS_VALUE_PARAMETER, FORWARDED_ARGUMENTS,
  type RecoveredExpressionV1, type RecoveredIntrinsic, type RecoveryContextV1 } from "@arkreverse/recover";
import { canonicalHash, compareText, planNormalRegions, planProtectedRegions, type AstFunctionPlan, type AstRegionNode, type SirAstV1,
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
interface InlineLiteralBuilderPlan {
  readonly rootOperation: SirOperation;
  readonly mutationOperations: readonly SirOperation[];
}
interface InlineCallArgumentPlan {
  readonly operations: readonly SirOperation[];
  readonly literalBuildersByOperationId: ReadonlyMap<string, InlineLiteralBuilderPlan>;
  readonly definedLexicalGuardsByValueId: ReadonlyMap<string, SirOperation>;
}
interface DirectMethodCallPlan {
  readonly receiverValueId: string | null;
  readonly receiverGlobalName: string | null;
  readonly receiverCallOperationId: string | null;
  readonly receiverAliasOperationIds: readonly string[];
  readonly propertyName: string;
  readonly elidedOperationIds: readonly string[];
  readonly inlineArgumentOperationIds: ReadonlySet<string>;
  readonly literalBuildersByOperationId: ReadonlyMap<string, InlineLiteralBuilderPlan>;
  readonly definedLexicalGuardsByValueId: ReadonlyMap<string, SirOperation>;
}

const SUPPORTED_KINDS = new Set([
  ...[...RECOVERABLE_EXPRESSION_KINDS_V1].filter((kind) => !["Literal.Hole", "Binding.LexicalLoad",
    "Binding.LexicalStore", "Guard.DefinedLexical", "Definition.Function", "Binding.LocalModuleLoad",
    "Binding.ModuleStore", "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad", "Definition.Class",
    "Definition.Method", "Dyn.DefineGetterSetterByValue", "Dyn.Supercallthisrange",
    "Dyn.Ldsuperbyname", "Dyn.Stsuperbyname", "Guard.SuperCorrectCall", "Dyn.SuperCallForwardAllArgs"].includes(kind)),
  "Core.Parameter", "Core.Nop", "Control.If",
  "Core.CatchPhi", "Control.Jump", "Control.Return", "Control.ReturnUndefined", "Control.Throw",
]);
const ASYNC_PROTOCOL_KINDS = new Set(["Async.Enter", "Async.AwaitUncaught", "Async.Resolve", "Async.Reject",
  "Generator.Suspend", "Generator.Resume", "Generator.GetResumeMode"]);
for (const kind of ASYNC_PROTOCOL_KINDS) SUPPORTED_KINDS.add(kind);
const APPLICATION_RUNTIME_KINDS = new Set(["Literal.Hole", "Binding.LexicalLoad", "Binding.LexicalStore",
  "Guard.DefinedLexical", "Definition.Function", "Environment.Push", "Environment.Pop",
  "Binding.LocalModuleLoad", "Binding.ModuleStore", "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad"]);
for (const kind of ["Dyn.CopyRestArgs", "Dyn.ArraySpread", "Dyn.SuperCallSpread", "Binding.DynamicImport", "Binding.ModuleNamespace"])
  APPLICATION_RUNTIME_KINDS.add(kind);
for (const kind of APPLICATION_RUNTIME_KINDS) SUPPORTED_KINDS.delete(kind);
for (const kind of ["Definition.Class", "Definition.Method", "Dyn.DefineGetterSetterByValue",
  "Dyn.Supercallthisrange", "Dyn.Ldsuperbyname", "Dyn.Stsuperbyname",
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
const CALL_WITH_RECEIVER_KINDS = new Set(["Dyn.Callthis0", "Dyn.Callthis1", "Dyn.Callthis2", "Dyn.Callthis3",
  "Dyn.Callthisrange", "Dyn.Callthis0withname", "Dyn.Callthis1withname", "Dyn.Callthis2withname",
  "Dyn.Callthis3withname", "Dyn.Callthisrangewithname"]);
const CALL_WITH_UNDEFINED_RECEIVER_KINDS = new Set(["Dyn.Callarg0", "Dyn.Callarg1", "Dyn.Callargs2",
  "Dyn.Callargs3", "Dyn.Callrange"]);
const GLOBAL_LOAD_KINDS = new Set(["Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname"]);
const INLINE_CALL_ARGUMENT_KINDS = new Set([
  "Core.ConstantBits", "Core.Move", "Literal.Integer", "Literal.Float", "Literal.String", "Literal.Null",
  "Literal.Boolean", "Literal.Undefined", "Literal.NaN", "Literal.Infinity", "Definition.EmptyArray",
  "Definition.EmptyObject", "Definition.ArrayFromBuffer", "Definition.ObjectFromBuffer", "Dyn.Add",
  "Dyn.Subtract", "Dyn.Multiply", "Dyn.Divide", "Dyn.Remainder", "Dyn.Exponentiate", "Dyn.LessThan",
  "Dyn.LessThanOrEqual", "Dyn.GreaterThan", "Dyn.GreaterThanOrEqual", "Dyn.Equal", "Dyn.NotEqual",
  "Dyn.StrictEqual", "Dyn.StrictNotEqual", "Dyn.Negate", "Dyn.BitwiseNot", "Dyn.TypeOf", "Dyn.In",
  "Dyn.InstanceOf", "Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname", "Dyn.Ldobjbyname",
  "Dyn.Ldobjbyvalue", "Binding.LexicalLoad", "Guard.DefinedLexical", "Definition.Function",
  "Binding.LocalModuleLoad", "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad",
]);
const LITERAL_BUILDER_ROOT_KINDS = new Set(["Definition.EmptyArray", "Definition.EmptyObject",
  "Definition.ArrayFromBuffer", "Definition.ObjectFromBuffer"]);
const LITERAL_BUILDER_MUTATION_KINDS = new Set(["Dyn.DefinePropertyByName", "Dyn.Stownbyname",
  "Dyn.Stownbyindex"]);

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
  /** Limit generated module-import bindings to the source modules represented by this output chunk. */
  readonly moduleNames?: readonly string[];
  /** Exact user-owned names keyed by raw function identity. This never mutates recovery facts. */
  readonly nameOverlays?: ReadonlyMap<string, string>;
}

export function printJavaScriptApplication(units: readonly JavaScriptApplicationUnit[],
                                           context: RecoveryContextV1,
                                           options: JavaScriptApplicationOptions = {}): JavaScriptApplicationSourceV1 {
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
    "__ark_restArgs", "__ark_copyRestArray", FORWARDED_ARGUMENTS]);
  const attempts: ApplicationAttempt[] = units.flatMap((unit): ApplicationAttempt[] => {
    if (unit.ast.sirId !== unit.program.sirId) throw new Error("Application AST and SIR identities differ.");
    const plans = new Map(unit.ast.functions.map((item) => [item.functionId, item]));
    return unit.program.functions.map((fn) => {
      const plan = plans.get(fn.functionId);
      const asyncProtocol = analyzeAsyncProtocol(fn);
      const reasons = plan === undefined
        ? [`AST is missing function ${fn.functionId}.`] : capabilityReasons(fn, plan, asyncProtocol, true);
      const summary = fn.rawFunctionEntityKey === null ? undefined : summaryByKey.get(fn.rawFunctionEntityKey);
      if (summary === undefined) reasons.push(`Function ${fn.functionId} is absent from the recovery context.`);
      if (plan === undefined || summary === undefined || reasons.length > 0) return { fn, reasons };
      const emittedName = uniqueIdentifier(`__ark_impl_${summary.entityId}`, Number(summary.entityId), usedNames);
      try { return { fn, built: buildFunction(fn, plan, emittedName, context, asyncProtocol, true, options.nameOverlays),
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
  const text = statements.length === 0 ? "" : ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(sourceFile);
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
  const original = (id: string): SirOperation | undefined => {
    const seen = new Set<string>(); let operation = definitions.get(id);
    while (operation?.kind === "Core.Move" && !seen.has(operation.operationId)) {
      seen.add(operation.operationId); operation = definitions.get(operation.operandValueIds[0]!);
    }
    return operation;
  };
  for (const operation of fn.operations.filter(item => item.kind === "Dyn.ArraySpread")) {
    const source = original(roleValue(operation,"source")), destination = original(roleValue(operation,"destination"));
    const index = original(roleValue(operation,"index"));
    const block = fn.blocks.find(block => block.blockId === operation.blockId);
    const start = block?.operationIds.indexOf(source?.operationId ?? "") ?? -1;
    const end = block?.operationIds.indexOf(operation.operationId) ?? -1;
    const intervening = start < 0 || end < start ? [] : block!.operationIds.slice(start + 1, end)
      .map(id => fn.operations.find(item => item.operationId === id)!);
    if (source?.kind !== "Dyn.CopyRestArgs" || destination?.kind !== "Definition.EmptyArray" ||
        index?.kind !== "Literal.Integer" || index.immediates[0]?.value !== "0" || start < 0 || end < start ||
        intervening.some(item => item.effects.mayInvokeUserCode || item.effects.writes.some(location => location === "heap" || location === "unknown")))
      reasons.push(`Array spread ${operation.operationId} is outside the reviewed fresh-rest-array copy pattern.`);
  }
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

interface AsyncProtocolAnalysis {
  readonly isAsync: boolean;
  readonly resumeSourceValueByOperationId: ReadonlyMap<string, string>;
  readonly suspendOperationIdByResumeOperationId: ReadonlyMap<string, string>;
  readonly branchOverridesByBlockId: ReadonlyMap<string, AsyncBranchOverride>;
  readonly elidedOperationIds: ReadonlySet<string>;
  readonly reasons: readonly string[];
}

interface AsyncBranchOverride {
  readonly successEdgeId: string;
  readonly removedBlockIds: readonly string[];
  readonly elidedOperationIds: readonly string[];
}

interface ImplicitAsyncRejectionAnalysis {
  readonly exceptionEdgeIds: ReadonlySet<string>;
  readonly handlerBlockIds: ReadonlySet<string>;
  readonly elidedOperationIds: ReadonlySet<string>;
}

interface AcyclicControlFlowPlan {
  readonly reachableBlockIds: ReadonlySet<string>;
  readonly immediatePostDominatorByBlockId: ReadonlyMap<string, string | null>;
  readonly exceptionGroupsByEntryBlockId: ReadonlyMap<string, AcyclicExceptionGroup>;
  readonly groupedExceptionEdgeIds: ReadonlySet<string>;
}

interface AcyclicExceptionGroup {
  readonly entryBlockId: string;
  readonly handlerBlockId: string;
  readonly exceptionEdgeIds: readonly string[];
  /** A catch-only region emits its handler once inside the catch; legacy finally groups join at the handler. */
  readonly catchOnly?: boolean;
  readonly normalExitBlockId?: string | null;
}

interface NaturalLoopControlFlowPlan {
  readonly reachableBlockIds: ReadonlySet<string>;
  readonly immediatePostDominatorByBlockId: ReadonlyMap<string, string | null>;
  readonly headerBlockId: string;
  readonly memberBlockIds: ReadonlySet<string>;
  readonly backEdgeIds: ReadonlySet<string>;
  readonly joinBlockId: string | null;
}

function analyzeAsyncProtocol(fn: SirFunction): AsyncProtocolAnalysis {
  const protocolOperations = fn.operations.filter((operation) => ASYNC_PROTOCOL_KINDS.has(operation.kind));
  if (protocolOperations.length === 0) return { isAsync: false, resumeSourceValueByOperationId: new Map(),
    suspendOperationIdByResumeOperationId: new Map(), branchOverridesByBlockId: new Map(),
    elidedOperationIds: new Set(), reasons: [] };
  const reasons: string[] = [];
  const enters = protocolOperations.filter((operation) => operation.kind === "Async.Enter");
  if (enters.length !== 1) reasons.push(`Async recovery requires exactly one Async.Enter operation, found ${enters.length}.`);
  const resumeSources = new Map<string, string>(); const suspendIds = new Map<string, string>();
  const resumeByModeOperationId = new Map<string, SirOperation>();
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  // Recovery may split directly after await to preserve its exception edge. Carry
  // the protocol only across a proven one-to-one normal continuation, never a join.
  const awaitPredecessorByBlock = new Map<string, SirOperation>();
  const continuedAwaitIds = new Set<string>();
  for (const block of fn.blocks) {
    const last = operationById.get(block.operationIds.at(-1) ?? "");
    if (last?.kind !== "Async.AwaitUncaught") continue;
    const normal = fn.edges.filter(edge => edge.fromBlockId === block.blockId && edge.kind !== "exception");
    if (normal.length !== 1 || normal[0]!.kind === "resume") continue;
    const target = fn.blocks.find(candidate => candidate.blockId === normal[0]!.toBlockId);
    if (target === undefined || fn.edges.filter(edge => edge.toBlockId === target.blockId).length !== 1) continue;
    const nextProtocol = target.operationIds.map(id => operationById.get(id)).find(operation =>
      operation?.kind.startsWith("Async.") || operation?.kind.startsWith("Generator."));
    if (nextProtocol?.kind !== "Generator.Suspend" || roleValue(nextProtocol, "value") !== last.resultValueIds[0]) continue;
    awaitPredecessorByBlock.set(target.blockId, last); continuedAwaitIds.add(last.operationId);
  }
  for (const block of fn.blocks) {
    let awaited: SirOperation | undefined = awaitPredecessorByBlock.get(block.blockId); let suspended: SirOperation | undefined;
    let resumed: SirOperation | undefined;
    for (const operationId of block.operationIds) {
      const operation = operationById.get(operationId); if (operation === undefined) continue;
      if (operation.kind === "Async.AwaitUncaught") {
        if (awaited !== undefined || suspended !== undefined || resumed !== undefined)
          reasons.push(`Async await protocol overlaps in block ${block.blockId}.`);
        awaited = operation; suspended = undefined; resumed = undefined;
      } else if (operation.kind === "Generator.Suspend") {
        const awaitedResult = awaited?.resultValueIds[0];
        if (awaitedResult === undefined || roleValue(operation, "value") !== awaitedResult)
          reasons.push(`Generator.Suspend ${operation.operationId} is not paired with the preceding async await.`);
        else suspended = operation;
      } else if (operation.kind === "Generator.Resume") {
        const awaitedResult = awaited?.resultValueIds[0];
        if (awaitedResult === undefined || suspended === undefined)
          reasons.push(`Generator.Resume ${operation.operationId} has no preceding async suspension in its block.`);
        else {
          resumeSources.set(operation.operationId, awaitedResult);
          suspendIds.set(operation.operationId, suspended.operationId);
          resumed = operation;
        }
      } else if (operation.kind === "Generator.GetResumeMode") {
        if (resumed === undefined)
          reasons.push(`Generator.GetResumeMode ${operation.operationId} has no preceding async resume in its block.`);
        else resumeByModeOperationId.set(operation.operationId, resumed);
        awaited = undefined; suspended = undefined; resumed = undefined;
      }
    }
    if ((awaited !== undefined && !continuedAwaitIds.has(awaited.operationId)) || suspended !== undefined || resumed !== undefined)
      reasons.push(`Async await protocol is incomplete in block ${block.blockId}.`);
  }
  const resumes = protocolOperations.filter((operation) => operation.kind === "Generator.Resume");
  if (resumes.some((operation) => !resumeSources.has(operation.operationId)))
    reasons.push("At least one generator resume is outside the reviewed async-await protocol.");
  const awaits = protocolOperations.filter((operation) => operation.kind === "Async.AwaitUncaught").length;
  const suspends = protocolOperations.filter((operation) => operation.kind === "Generator.Suspend").length;
  const modes = protocolOperations.filter((operation) => operation.kind === "Generator.GetResumeMode").length;
  if (awaits !== suspends || awaits !== resumes.length || awaits !== modes)
    reasons.push(`Async await protocol counts differ: await=${awaits}, suspend=${suspends}, resume=${resumes.length}, mode=${modes}.`);
  const branchOverrides = new Map<string, AsyncBranchOverride>(); const elided = new Set<string>();
  for (const [modeOperationId, resume] of resumeByModeOperationId) {
    const mode = operationById.get(modeOperationId)!; const override = asyncResumeBranchOverride(fn, mode, resume);
    if (override === undefined) continue;
    branchOverrides.set(mode.blockId, override);
    override.elidedOperationIds.forEach((operationId) => elided.add(operationId));
  }
  return { isAsync: enters.length === 1, resumeSourceValueByOperationId: resumeSources,
    suspendOperationIdByResumeOperationId: suspendIds, branchOverridesByBlockId: branchOverrides,
    elidedOperationIds: elided, reasons: [...new Set(reasons)] };
}

function analyzeImplicitAsyncRejectionHandlers(fn: SirFunction,
                                               isAsync: boolean): ImplicitAsyncRejectionAnalysis {
  const exceptionEdgeIds = new Set<string>(); const handlerBlockIds = new Set<string>();
  const elidedOperationIds = new Set<string>();
  if (!isAsync) return { exceptionEdgeIds, handlerBlockIds, elidedOperationIds };
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const definitions = resultDefinitions(fn); const edgeById = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const rootValue = (valueId: string): string => {
    const seen = new Set<string>(); let current = valueId;
    while (!seen.has(current)) {
      seen.add(current); const definition = definitions.get(current);
      if (definition?.kind === "Core.Move") { current = roleValue(definition, "source"); continue; }
      if (definition?.kind === "Core.Phi" && definition.operandValueIds.length > 0 &&
          definition.operandValueIds.every((value) => value === definition.operandValueIds[0])) {
        current = definition.operandValueIds[0]!; continue;
      }
      break;
    }
    return current;
  };
  const candidates = new Set(fn.edges.filter((edge) => edge.kind === "exception").map((edge) => edge.toBlockId));
  for (const blockId of candidates) {
    const block = fn.blocks.find((item) => item.blockId === blockId); if (block === undefined) continue;
    const incoming = block.predecessorEdgeIds.map((edgeId) => edgeById.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    if (incoming.length === 0 || incoming.some((edge) => edge.kind !== "exception") ||
        block.successorEdgeIds.length !== 0) continue;
    const operations = block.operationIds.map((operationId) => operationById.get(operationId))
      .filter((operation): operation is SirOperation => operation !== undefined);
    if (operations.length !== block.operationIds.length || operations.some((operation) =>
      !["Core.CatchPhi", "Core.Phi", "Core.Move", "Async.Reject", "Control.Return"].includes(operation.kind))) continue;
    const catchPhis = operations.filter((operation) => operation.kind === "Core.CatchPhi");
    const rejects = operations.filter((operation) => operation.kind === "Async.Reject");
    const returns = operations.filter((operation) => operation.kind === "Control.Return");
    if (catchPhis.length !== 1 || rejects.length !== 1 || returns.length !== 1) continue;
    const catchPhi = catchPhis[0]!; const rejected = rejects[0]!; const returned = returns[0]!;
    if (operations.indexOf(catchPhi) > operations.indexOf(rejected) ||
        operations.indexOf(rejected) > operations.indexOf(returned)) continue;
    if (operations.filter((operation) => operation.kind === "Core.Phi").some((operation) =>
      operation.operandValueIds.length === 0 ||
      !operation.operandValueIds.every((value) => value === operation.operandValueIds[0]))) continue;
    const catchValueId = catchPhi.resultValueIds[0]; const rejectValueId = rejected.resultValueIds[0];
    const rejectedErrorId = roleValue(rejected, "value"); const returnedValueId = roleValue(returned, "value");
    if (catchValueId === undefined || rejectValueId === undefined || rootValue(rejectedErrorId) !== catchValueId ||
        rootValue(returnedValueId) !== rejectValueId) continue;
    const throwableOperationIds = new Set(catchPhi.phiOperands.filter((operand) => operand.kind === "throwable")
      .flatMap((operand) => operand.throwableOperationId ?? []));
    if (incoming.some((edge) => {
      const source = fn.blocks.find((item) => item.blockId === edge.fromBlockId);
      const sourceOperationId = source?.operationIds.at(-1);
      return sourceOperationId === undefined || !throwableOperationIds.has(sourceOperationId);
    })) continue;
    incoming.forEach((edge) => exceptionEdgeIds.add(edge.edgeId)); handlerBlockIds.add(blockId);
    operations.forEach((operation) => elidedOperationIds.add(operation.operationId));
  }
  return { exceptionEdgeIds, handlerBlockIds, elidedOperationIds };
}

function asyncResumeBranchOverride(fn: SirFunction, mode: SirOperation,
                                   resume: SirOperation): AsyncBranchOverride | undefined {
  const block = fn.blocks.find((item) => item.blockId === mode.blockId); if (block === undefined) return undefined;
  const operations = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const modeIndex = block.operationIds.indexOf(mode.operationId);
  const controlIndex = block.operationIds.findIndex((operationId, index) => index > modeIndex &&
    operations.get(operationId)?.kind === "Control.If");
  if (modeIndex < 0 || controlIndex < 0) return undefined;
  const allowedSuffixKinds = new Set(["Generator.GetResumeMode", "Core.Move", "Core.ConstantBits",
    "Literal.Integer", "Dyn.Equal", "Dyn.NotEqual", "Dyn.StrictEqual", "Dyn.StrictNotEqual", "Control.If"]);
  const suffix = block.operationIds.slice(modeIndex, controlIndex + 1).map((operationId) => operations.get(operationId)!);
  if (suffix.some((operation) => operation === undefined || !allowedSuffixKinds.has(operation.kind))) return undefined;
  const outgoing = block.successorEdgeIds.map((edgeId) => fn.edges.find((edge) => edge.edgeId === edgeId))
    .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined && edge.kind !== "exception");
  if (outgoing.length !== 2) return undefined;
  const resumeValueId = resume.resultValueIds[0]; if (resumeValueId === undefined) return undefined;
  const definitions = resultDefinitions(fn);
  const derivesFromResume = (valueId: string, seen = new Set<string>()): boolean => {
    if (valueId === resumeValueId) return true;
    if (seen.has(valueId)) return false;
    const definition = definitions.get(valueId); if (definition?.kind !== "Core.Move") return false;
    const source = definition.operandValueIds[0]; if (source === undefined) return false;
    const next = new Set(seen); next.add(valueId); return derivesFromResume(source, next);
  };
  const throwPath = (firstEdge: SirFunction["edges"][number]): string[] | undefined => {
    const path: string[] = []; let edge = firstEdge;
    for (let depth = 0; depth < 4; depth++) {
      const current = fn.blocks.find((item) => item.blockId === edge.toBlockId); if (current === undefined) return undefined;
      const incoming = current.predecessorEdgeIds.map((edgeId) => fn.edges.find((item) => item.edgeId === edgeId))
        .filter((item): item is SirFunction["edges"][number] => item !== undefined && item.kind !== "exception");
      if (incoming.length !== 1 || incoming[0]!.edgeId !== edge.edgeId) return undefined;
      const currentOperations = current.operationIds.map((operationId) => operations.get(operationId)!);
      if (currentOperations.some((operation) => operation === undefined ||
          !["Core.Move", "Core.Phi", "Control.Jump", "Control.Throw"].includes(operation.kind))) return undefined;
      path.push(current.blockId);
      const thrown = currentOperations.find((operation) => operation.kind === "Control.Throw");
      if (thrown !== undefined) return derivesFromResume(roleValue(thrown, "value")) ? path : undefined;
      const next = current.successorEdgeIds.map((edgeId) => fn.edges.find((item) => item.edgeId === edgeId))
        .filter((item): item is SirFunction["edges"][number] => item !== undefined && item.kind !== "exception");
      if (next.length !== 1) return undefined; edge = next[0]!;
    }
    return undefined;
  };
  const failures = outgoing.map((edge) => ({ edge, blocks: throwPath(edge) }))
    .filter((item): item is { edge: SirFunction["edges"][number]; blocks: string[] } => item.blocks !== undefined);
  if (failures.length !== 1) return undefined;
  const failure = failures[0]!; const success = outgoing.find((edge) => edge.edgeId !== failure.edge.edgeId)!;
  const removedOperationIds = failure.blocks.flatMap((blockId) =>
    fn.blocks.find((item) => item.blockId === blockId)?.operationIds ?? []);
  return { successEdgeId: success.edgeId, removedBlockIds: failure.blocks,
    elidedOperationIds: [...suffix.map((operation) => operation.operationId), ...removedOperationIds] };
}

function requiresControlFlowDispatcher(fn: SirFunction, plan: AstFunctionPlan): boolean {
  const structuredTransfers = new Set(["next", "if-true", "if-false", "loop-body", "loop-exit", "continue", "break"]);
  const reachable = reachableFunctionBlocks(fn);
  const blockIdByNodeId = new Map(plan.blockNodes.map((item) => [item.nodeId, item.blockId]));
  const regionIsReachable = (region: AstRegionNode): boolean => region.childNodeIds.some((nodeId) => {
    const blockId = blockIdByNodeId.get(nodeId);
    return blockId !== undefined ? reachable.has(blockId) : true;
  });
  return fn.edges.some(edge => edge.kind === "exception" && reachable.has(edge.fromBlockId)) ||
    plan.regionNodes.some((item) => regionIsReachable(item) &&
      (!["sequence", "if", "loop"].includes(item.kind) || item.status !== "recovered")) ||
    plan.transfers.some((item) => reachable.has(item.fromBlockId) && !structuredTransfers.has(item.kind)) ||
    plan.edgeCopies.some((item) => item.placement === "synthetic-edge-block" &&
      reachable.has(fn.edges.find((edge) => edge.edgeId === item.edgeId)?.fromBlockId ?? "") &&
      !["if-true", "if-false", "loop-body", "loop-exit", "continue", "break"].includes(
        plan.transfers.find((transfer) => transfer.edgeId === item.edgeId)?.kind ?? ""));
}

function planAcyclicControlFlow(fn: SirFunction, plan: AstFunctionPlan,
                                branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                ignoredExceptionEdgeIds: ReadonlySet<string>, onReject: (reason: string) => void): AcyclicControlFlowPlan | null {
  const reject = (reason: string) => { onReject(reason); return null; };
  if (fn.entryBlockId === null) return null;
  // This emitter duplicates terminal handler paths. Bound expansion after exception refinement;
  // the existing block dispatcher preserves the same edges without copying every handler path.
  const reachable = reachableFunctionBlocks(fn, branchOverrides, ignoredExceptionEdgeIds);
  const blocks = new Map(fn.blocks.map((block) => [block.blockId, block]));
  const edges = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const transfers = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  const successors = new Map<string, string[]>();
  for (const blockId of reachable) {
    const block = blocks.get(blockId); if (block === undefined) return null;
    const override = branchOverrides.get(blockId);
    const outgoing = (override === undefined ? block.successorEdgeIds : [override.successEdgeId])
      .filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId)).map((edgeId) => edges.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    const exceptionEdges = outgoing.filter((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception" && edge.kind !== "resume");
    if (outgoing.some((edge) => edge.kind === "resume") || exceptionEdges.length > 1 || normalEdges.length > 2 ||
        (exceptionEdges.length === 1 && normalEdges.length > 1)) return null;
    if (normalEdges.length === 2) {
      const sides = normalEdges.map((edge) => branchSide(edge.kind, transfers.get(edge.edgeId)?.kind));
      if (!sides.includes(true) || !sides.includes(false)) return null;
    }
    successors.set(blockId, normalEdges.map((edge) => edge.toBlockId));
  }
  const visiting = new Set<string>(); const visited = new Set<string>(); let cyclic = false;
  const visit = (blockId: string) => {
    if (visiting.has(blockId)) { cyclic = true; return; }
    if (visited.has(blockId)) return;
    visiting.add(blockId); for (const successor of successors.get(blockId) ?? []) visit(successor);
    visiting.delete(blockId); visited.add(blockId);
  };
  for (const blockId of reachable) visit(blockId);
  if (cyclic) return reject("acyclic-cycle");
  const ordinaryReachable = new Set<string>(); const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!; if (ordinaryReachable.has(blockId)) continue;
    ordinaryReachable.add(blockId); for (const successor of successors.get(blockId) ?? []) pending.push(successor);
  }

  let virtualExit = "__ark_virtual_exit__";
  while (blocks.has(virtualExit)) virtualExit += "_";
  const universe = new Set([...reachable, virtualExit]);
  const postDominators = new Map<string, Set<string>>([[virtualExit, new Set([virtualExit])]]);
  for (const blockId of reachable) postDominators.set(blockId, new Set(universe));
  let changed = true;
  while (changed) {
    changed = false;
    for (const blockId of [...reachable].reverse()) {
      const adjacent = successors.get(blockId)?.length === 0 ? [virtualExit] : successors.get(blockId)!;
      const intersection = new Set(postDominators.get(adjacent[0]!)!);
      for (const successor of adjacent.slice(1)) for (const candidate of [...intersection])
        if (!postDominators.get(successor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = postDominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        postDominators.set(blockId, next); changed = true;
      }
    }
  }
  const immediate = new Map<string, string | null>();
  for (const blockId of reachable) {
    const strict = [...postDominators.get(blockId)!].filter((candidate) => candidate !== blockId)
      .sort((left, right) => postDominators.get(right)!.size - postDominators.get(left)!.size ||
        compareText(left, right));
    immediate.set(blockId, strict[0] === virtualExit ? null : strict[0] ?? null);
  }

  const exceptionGroups = new Map<string, AcyclicExceptionGroup>(); const groupedEdges = new Set<string>();
  const ordinaryOrder = [...ordinaryReachable];
  const predecessors = new Map(ordinaryOrder.map((blockId) => [blockId, ordinaryOrder.filter((candidate) =>
    successors.get(candidate)?.includes(blockId))]));
  const dominators = new Map<string, Set<string>>();
  for (const blockId of ordinaryOrder) dominators.set(blockId,
    blockId === fn.entryBlockId ? new Set([blockId]) : new Set(ordinaryOrder));
  changed = true;
  while (changed) {
    changed = false;
    for (const blockId of ordinaryOrder) {
      if (blockId === fn.entryBlockId) continue;
      const incoming = predecessors.get(blockId) ?? []; const intersection = incoming.length === 0 ? new Set<string>()
        : new Set(dominators.get(incoming[0]!)!);
      for (const predecessor of incoming.slice(1)) for (const candidate of [...intersection])
        if (!dominators.get(predecessor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = dominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        dominators.set(blockId, next); changed = true;
      }
    }
  }
  const exceptionEdges = fn.edges.filter((item) => item.kind === "exception" &&
    !ignoredExceptionEdgeIds.has(item.edgeId) && reachable.has(item.fromBlockId));
  const handlers = [...new Set(exceptionEdges.map((edge) => edge.toBlockId))];
  const copyByEdge = new Map(plan.edgeCopies.map((copy) => [copy.edgeId, copy]));
  // Recover a bounded ordinary catch from the original protection range. A common
  // handler alone is insufficient: wrapping a prefix outside the table would catch
  // exceptions the original program must propagate.
  const region = fn.exceptionRegions?.length === 1 ? fn.exceptionRegions[0] : undefined;
  if (region?.catchAll && region.entryBlockId !== null && region.handlerBlockId !== null &&
      ordinaryReachable.has(region.entryBlockId) && !ordinaryReachable.has(region.handlerBlockId)) {
    const protectedBlocks = new Set(region.protectedBlockIds);
    const handlerEdges = exceptionEdges.filter(edge => edge.toBlockId === region.handlerBlockId);
    const outsideEntries = fn.edges.filter(edge => edge.kind !== "exception" && !protectedBlocks.has(edge.fromBlockId) &&
      protectedBlocks.has(edge.toBlockId) && reachable.has(edge.fromBlockId));
    const exits = [...new Set([...protectedBlocks].flatMap(block => successors.get(block) ?? [])
      .filter(block => !protectedBlocks.has(block)))];
    const copyShapes = new Set(handlerEdges.map(edge => JSON.stringify(copyByEdge.get(edge.edgeId)?.sequentialMoves ?? [])));
    const handlerOperations = new Map(fn.operations.map(operation => [operation.operationId, operation]));
    const catchPhi = blocks.get(region.handlerBlockId)?.operationIds.map(id => handlerOperations.get(id))
      .find(operation => operation?.kind === "Core.CatchPhi");
    const throwableIds = new Set(catchPhi?.phiOperands.filter(operand => operand.kind === "throwable")
      .map(operand => operand.throwableOperationId) ?? []);
    const noReentry = (start: string): boolean => {
      const seen = new Set<string>(), work = [start];
      while (work.length) { const current = work.pop()!; if (seen.has(current)) continue; seen.add(current);
        if (protectedBlocks.has(current)) return false; work.push(...successors.get(current) ?? []); }
      return true;
    };
    if (handlerEdges.length > 0 && exceptionEdges.length === handlerEdges.length && exits.length <= 1 &&
        (exits.length === 0 || postDominators.get(region.entryBlockId)?.has(exits[0]!)) &&
        !protectedBlocks.has(region.handlerBlockId) && outsideEntries.every(edge => edge.toBlockId === region.entryBlockId) &&
        handlerEdges.every(edge => protectedBlocks.has(edge.fromBlockId) &&
          throwableIds.has(blocks.get(edge.fromBlockId)?.operationIds.at(-1) ?? "")) &&
        [...protectedBlocks].every(block => ordinaryReachable.has(block) && dominators.get(block)?.has(region.entryBlockId!)) &&
        copyShapes.size === 1 && catchPhi !== undefined && noReentry(region.handlerBlockId)) {
      const group: AcyclicExceptionGroup = {entryBlockId: region.entryBlockId, handlerBlockId: region.handlerBlockId,
        exceptionEdgeIds: handlerEdges.map(edge => edge.edgeId).sort(compareText), catchOnly: true,
        normalExitBlockId: exits[0] ?? null};
      exceptionGroups.set(group.entryBlockId, group); group.exceptionEdgeIds.forEach(id => groupedEdges.add(id));
    }
  }
  for (const handlerBlockId of handlers.filter((handler) => ordinaryReachable.has(handler))) {
    const handlerEdges = exceptionEdges.filter((edge) => edge.toBlockId === handlerBlockId &&
      ordinaryReachable.has(edge.fromBlockId));
    if (handlerEdges.length === 0) return null;
    let common = new Set(dominators.get(handlerEdges[0]!.fromBlockId)!);
    for (const edge of handlerEdges.slice(1)) for (const candidate of [...common])
      if (!dominators.get(edge.fromBlockId)!.has(candidate)) common.delete(candidate);
    const entryBlockId = [...common].sort((left, right) => dominators.get(right)!.size - dominators.get(left)!.size ||
      compareText(left, right))[0];
    if (entryBlockId === undefined || !postDominators.get(entryBlockId)?.has(handlerBlockId) ||
        exceptionGroups.has(entryBlockId)) return null;
    const protectedBlocks = new Set<string>(); const work = [entryBlockId];
    while (work.length > 0) {
      const blockId = work.pop()!; if (blockId === handlerBlockId || protectedBlocks.has(blockId)) continue;
      protectedBlocks.add(blockId); for (const successor of successors.get(blockId) ?? []) work.push(successor);
    }
    if (handlerEdges.some((edge) => !protectedBlocks.has(edge.fromBlockId)) || exceptionEdges.some((edge) =>
      protectedBlocks.has(edge.fromBlockId) && edge.toBlockId !== handlerBlockId)) return null;
    const copyShapes = new Set(handlerEdges.map((edge) => JSON.stringify(
      copyByEdge.get(edge.edgeId)?.sequentialMoves ?? [])));
    if (copyShapes.size !== 1) return null;
    const handler = blocks.get(handlerBlockId)!; const handlerOperations = new Map(fn.operations.map((op) => [op.operationId, op]));
    const catchPhi = handler.operationIds.map((operationId) => handlerOperations.get(operationId))
      .find((operation) => operation?.kind === "Core.CatchPhi");
    const throwableIds = new Set(catchPhi?.phiOperands.filter((operand) => operand.kind === "throwable")
      .map((operand) => operand.throwableOperationId) ?? []);
    if (catchPhi === undefined || handlerEdges.some((edge) => {
      const source = blocks.get(edge.fromBlockId)?.operationIds.at(-1); return source === undefined || !throwableIds.has(source);
    })) return null;
    const group = { entryBlockId, handlerBlockId,
      exceptionEdgeIds: handlerEdges.map((edge) => edge.edgeId).sort(compareText) };
    exceptionGroups.set(entryBlockId, group); group.exceptionEdgeIds.forEach((edgeId) => groupedEdges.add(edgeId));
  }
  if (exceptionEdges.some((edge) => ordinaryReachable.has(edge.toBlockId) && !groupedEdges.has(edge.edgeId)))
    return reject("acyclic-shared-handler-entry");
  if (exceptionEdges.filter(edge => !groupedEdges.has(edge.edgeId)).length > 8) return reject("acyclic-handler-budget");

  const expansionLimit = Math.max(256, reachable.size * 8); const memo = new Map<string, number>();
  const expansion = (start: string, stop: string | null, active = new Set<string>()): number => {
    const key = `${start}\u0000${stop ?? virtualExit}`; const known = memo.get(key); if (known !== undefined) return known;
    if (active.has(key)) return Number.POSITIVE_INFINITY;
    const nextActive = new Set(active); nextActive.add(key); let count = 0; let current: string | null = start;
    while (current !== null && current !== stop) {
      if (++count > expansionLimit) return Number.POSITIVE_INFINITY;
      const adjacent: readonly string[] = successors.get(current) ?? [];
      if (adjacent.length === 0) { current = null; break; }
      if (adjacent.length === 1) { current = adjacent[0]!; continue; }
      const join: string | null = immediate.get(current) ?? null;
      for (const successor of adjacent) {
        count += successor === join ? 0 : expansion(successor, join, nextActive);
        if (count > expansionLimit) return Number.POSITIVE_INFINITY;
      }
      current = join;
    }
    if (stop !== null && current !== stop) return Number.POSITIVE_INFINITY;
    memo.set(key, count); return count;
  };
  let expandedBlocks = expansion(fn.entryBlockId, null);
  for (const group of exceptionGroups.values()) if (group.catchOnly) expandedBlocks += expansion(group.handlerBlockId, null);
  for (const edge of exceptionEdges.filter((item) => !groupedEdges.has(item.edgeId))) {
    expandedBlocks += expansion(edge.toBlockId, null);
    if (expandedBlocks > expansionLimit) return reject("acyclic-expansion-budget");
  }
  return { reachableBlockIds: reachable, immediatePostDominatorByBlockId: immediate,
    exceptionGroupsByEntryBlockId: exceptionGroups, groupedExceptionEdgeIds: groupedEdges };
}

function planNaturalLoopControlFlow(fn: SirFunction, plan: AstFunctionPlan,
                                    branchOverrides: ReadonlyMap<string, AsyncBranchOverride>,
                                    ignoredExceptionEdgeIds: ReadonlySet<string>, onReject: (reason: string) => void): NaturalLoopControlFlowPlan | null {
  if (fn.entryBlockId === null) return null;
  // Like the acyclic emitter, this emitter expands handler paths recursively.
  // Many protected operations must use the bounded block dispatcher instead.
  if (fn.edges.filter(edge => edge.kind === "exception" && !ignoredExceptionEdgeIds.has(edge.edgeId)).length > 8) {
    onReject("natural-loop-handler-budget");
    return null;
  }
  const reachable = reachableFunctionBlocks(fn, branchOverrides, ignoredExceptionEdgeIds);
  const blocks = new Map(fn.blocks.map((block) => [block.blockId, block]));
  const edges = new Map(fn.edges.map((edge) => [edge.edgeId, edge]));
  const transfers = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  const successors = new Map<string, string[]>(); const activeEdgeIds = new Set<string>();
  for (const blockId of reachable) {
    const block = blocks.get(blockId); if (block === undefined) return null;
    const override = branchOverrides.get(blockId);
    const outgoing = (override === undefined ? block.successorEdgeIds : [override.successEdgeId])
      .filter((edgeId) => !ignoredExceptionEdgeIds.has(edgeId))
      .map((edgeId) => edges.get(edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    outgoing.forEach((edge) => activeEdgeIds.add(edge.edgeId));
    const exceptionEdges = outgoing.filter((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception" && edge.kind !== "resume");
    if (outgoing.some((edge) => edge.kind === "resume") || exceptionEdges.length > 1 || normalEdges.length > 2 ||
        (exceptionEdges.length === 1 && normalEdges.length > 1)) return null;
    if (normalEdges.length === 2) {
      const sides = normalEdges.map((edge) => branchSide(edge.kind, transfers.get(edge.edgeId)?.kind));
      if (!sides.includes(true) || !sides.includes(false)) return null;
    }
    successors.set(blockId, normalEdges.map((edge) => edge.toBlockId));
  }
  const ordinaryReachable = new Set<string>(); const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!; if (ordinaryReachable.has(blockId)) continue;
    ordinaryReachable.add(blockId); for (const successor of successors.get(blockId) ?? []) pending.push(successor);
  }
  const order = [...ordinaryReachable];
  const predecessors = new Map(order.map((blockId) => [blockId,
    order.filter((candidate) => successors.get(candidate)?.includes(blockId))]));
  const dominators = new Map<string, Set<string>>();
  for (const blockId of order) dominators.set(blockId,
    blockId === fn.entryBlockId ? new Set([blockId]) : new Set(order));
  let changed = true;
  while (changed) {
    changed = false;
    for (const blockId of order) {
      if (blockId === fn.entryBlockId) continue;
      const incoming = predecessors.get(blockId) ?? []; const intersection = incoming.length === 0 ? new Set<string>()
        : new Set(dominators.get(incoming[0]!)!);
      for (const predecessor of incoming.slice(1)) for (const candidate of [...intersection])
        if (!dominators.get(predecessor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = dominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        dominators.set(blockId, next); changed = true;
      }
    }
  }
  const backEdges = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) && ordinaryReachable.has(edge.fromBlockId) &&
    dominators.get(edge.fromBlockId)?.has(edge.toBlockId));
  const headers = [...new Set(backEdges.map((edge) => edge.toBlockId))];
  if (headers.length !== 1 || backEdges.length === 0) return null;
  const headerBlockId = headers[0]!; const members = new Set([headerBlockId]); const work = backEdges.map((edge) => edge.fromBlockId);
  while (work.length > 0) {
    const blockId = work.pop()!; if (members.has(blockId)) continue;
    members.add(blockId); for (const predecessor of predecessors.get(blockId) ?? []) work.push(predecessor);
  }
  if (fn.edges.some((edge) => activeEdgeIds.has(edge.edgeId) && ordinaryReachable.has(edge.fromBlockId) &&
      members.has(edge.toBlockId) &&
      !members.has(edge.fromBlockId) && edge.toBlockId !== headerBlockId)) return null;
  const backEdgeIds = new Set(backEdges.map((edge) => edge.edgeId));
  const dagSuccessors = new Map([...successors].map(([blockId, targets]) => [blockId, targets.filter((target) =>
    !fn.edges.some((edge) => edge.fromBlockId === blockId && edge.toBlockId === target && backEdgeIds.has(edge.edgeId)))]));
  const visiting = new Set<string>(); const visited = new Set<string>(); let cyclic = false;
  const visit = (blockId: string) => {
    if (visiting.has(blockId)) { cyclic = true; return; }
    if (visited.has(blockId)) return;
    visiting.add(blockId); for (const successor of dagSuccessors.get(blockId) ?? []) visit(successor);
    visiting.delete(blockId); visited.add(blockId);
  };
  for (const blockId of reachable) visit(blockId);
  if (cyclic) return null;
  let virtualExit = "__ark_virtual_exit__"; while (blocks.has(virtualExit)) virtualExit += "_";
  const universe = new Set([...reachable, virtualExit]);
  const postDominators = new Map<string, Set<string>>([[virtualExit, new Set([virtualExit])]]);
  for (const blockId of reachable) postDominators.set(blockId, new Set(universe));
  changed = true;
  while (changed) {
    changed = false;
    for (const blockId of [...reachable].reverse()) {
      const adjacent = dagSuccessors.get(blockId)?.length === 0 ? [virtualExit] : dagSuccessors.get(blockId)!;
      const intersection = new Set(postDominators.get(adjacent[0]!)!);
      for (const successor of adjacent.slice(1)) for (const candidate of [...intersection])
        if (!postDominators.get(successor)!.has(candidate)) intersection.delete(candidate);
      const next = new Set([blockId, ...intersection]); const previous = postDominators.get(blockId)!;
      if (next.size !== previous.size || [...next].some((candidate) => !previous.has(candidate))) {
        postDominators.set(blockId, next); changed = true;
      }
    }
  }
  const immediate = new Map<string, string | null>();
  for (const blockId of reachable) {
    const strict = [...postDominators.get(blockId)!].filter((candidate) => candidate !== blockId)
      .sort((left, right) => postDominators.get(right)!.size - postDominators.get(left)!.size || compareText(left, right));
    immediate.set(blockId, strict[0] === virtualExit ? null : strict[0] ?? null);
  }
  const exitTargets = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) &&
    members.has(edge.fromBlockId) && !members.has(edge.toBlockId))
    .map((edge) => edge.toBlockId);
  let joinBlockId: string | null = null;
  if (exitTargets.length > 0) {
    const common = new Set(postDominators.get(exitTargets[0]!)!);
    for (const target of exitTargets.slice(1)) for (const candidate of [...common])
      if (!postDominators.get(target)!.has(candidate)) common.delete(candidate);
    const nearest = [...common].filter((candidate) => candidate === virtualExit || !members.has(candidate))
      .sort((left, right) => postDominators.get(right)!.size - postDominators.get(left)!.size || compareText(left, right))[0];
    joinBlockId = nearest === undefined || nearest === virtualExit ? null : nearest;
  }
  const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const terminationMemo = new Map<string, boolean>();
  const terminates = (blockId: string): boolean => {
    const known = terminationMemo.get(blockId); if (known !== undefined) return known;
    const block = blocks.get(blockId); if (block === undefined) return false;
    const terminal = block.operationIds.some((operationId) => {
      const kind = operationById.get(operationId)?.kind;
      return kind === "Control.Return" || kind === "Control.ReturnUndefined" || kind === "Control.Throw";
    });
    if (terminal) { terminationMemo.set(blockId, true); return true; }
    const adjacent = dagSuccessors.get(blockId) ?? [];
    const result = adjacent.length > 0 && adjacent.every(terminates); terminationMemo.set(blockId, result); return result;
  };
  if (joinBlockId === null && exitTargets.some((target) => !terminates(target))) return null;
  const exceptionEdges = fn.edges.filter((edge) => activeEdgeIds.has(edge.edgeId) &&
    reachable.has(edge.fromBlockId) && edge.kind === "exception");
  if (exceptionEdges.some((edge) => ordinaryReachable.has(edge.toBlockId) || !terminates(edge.toBlockId))) return null;
  return { reachableBlockIds: reachable, immediatePostDominatorByBlockId: immediate,
    headerBlockId, memberBlockIds: members, backEdgeIds, joinBlockId };
}

function reachableFunctionBlocks(fn: SirFunction,
                                 branchOverrides: ReadonlyMap<string, AsyncBranchOverride> = new Map(),
                                 ignoredEdgeIds: ReadonlySet<string> = new Set()): Set<string> {
  const reachable = new Set<string>();
  if (fn.entryBlockId === null) return reachable;
  const successors = new Map(fn.blocks.map((block) => [block.blockId,
    (branchOverrides.get(block.blockId) === undefined ? block.successorEdgeIds :
      [branchOverrides.get(block.blockId)!.successEdgeId])
      .filter((edgeId) => !ignoredEdgeIds.has(edgeId))
      .map((edgeId) => fn.edges.find((edge) => edge.edgeId === edgeId)?.toBlockId)
      .filter((blockId): blockId is string => blockId !== undefined)]));
  const pending = [fn.entryBlockId];
  while (pending.length > 0) {
    const blockId = pending.pop()!;
    if (reachable.has(blockId)) continue;
    reachable.add(blockId);
    for (const successor of successors.get(blockId) ?? []) pending.push(successor);
  }
  return reachable;
}

function controlFlowDispatcherReasons(fn: SirFunction, plan: AstFunctionPlan): string[] {
  const reasons: string[] = [];
  if (fn.entryBlockId === null) reasons.push("The control-flow dispatcher requires an entry block.");
  if (plan.unresolvedPhiOperands.some((item) => item.reason !== "catch-phi-throwable"))
    reasons.push("The control-flow dispatcher cannot place unresolved ordinary Phi operands.");
  if (fn.edges.some((edge) => edge.kind === "resume"))
    reasons.push("The control-flow dispatcher does not yet support resume edges.");
  const blockIds = new Set(plan.blockNodes.map((item) => item.blockId));
  if (fn.blocks.some((block) => !blockIds.has(block.blockId)))
    reasons.push("The control-flow dispatcher is missing an AST block.");
  const operations = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  const transfers = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  for (const block of fn.blocks) {
    const outgoing = block.successorEdgeIds.map((edgeId) => fn.edges.find((edge) => edge.edgeId === edgeId))
      .filter((edge): edge is SirFunction["edges"][number] => edge !== undefined);
    const exceptionEdges = outgoing.filter((edge) => edge.kind === "exception");
    const normalEdges = outgoing.filter((edge) => edge.kind !== "exception");
    if (exceptionEdges.length > 1)
      reasons.push(`Block ${block.blockId} has more than one exception handler.`);
    if (normalEdges.length > 2) {
      reasons.push(`Block ${block.blockId} has more than two successors without a recoverable switch selector.`);
      continue;
    }
    if (normalEdges.length !== 2) continue;
    const control = block.operationIds.map((id) => operations.get(id)).find((operation) => operation?.kind === "Control.If");
    const branches = normalEdges.map((edge) => branchSide(edge.kind, transfers.get(edge.edgeId)?.kind));
    if (control === undefined || !branches.includes(true) || !branches.includes(false))
      reasons.push(`Block ${block.blockId} has no reviewed two-way branch mapping.`);
  }
  const exceptionSources = new Set(fn.edges.filter((edge) => edge.kind === "exception").flatMap((edge) => {
    const source = fn.blocks.find((block) => block.blockId === edge.fromBlockId);
    return source?.operationIds.at(-1) ?? [];
  }));
  for (const item of plan.unresolvedPhiOperands.filter((operand) => operand.reason === "catch-phi-throwable")) {
    const operation = operations.get(item.operationId); const phi = operation?.phiOperands[item.operandIndex];
    if (operation?.kind !== "Core.CatchPhi" || phi?.throwableOperationId === null ||
        phi?.throwableOperationId === undefined || !exceptionSources.has(phi.throwableOperationId))
      reasons.push(`CatchPhi ${item.operationId} has no matching exception edge.`);
  }
  return reasons;
}

function branchSide(edgeKind: SirFunction["edges"][number]["kind"], transferKind?: AstFunctionPlan["transfers"][number]["kind"]): boolean | null {
  if (edgeKind === "true" || transferKind === "if-true") return true;
  if (edgeKind === "false" || transferKind === "if-false") return false;
  return null;
}

function planFunctionControlFlow(fn: SirFunction, plan: AstFunctionPlan, asyncProtocol: AsyncProtocolAnalysis,
                                 implicitAsyncRejection: ImplicitAsyncRejectionAnalysis,
                                 sirBlocks: ReadonlyMap<string, SirFunction["blocks"][number]>,
                                 edgesById: ReadonlyMap<string, SirFunction["edges"][number]>,
                                 operationById: ReadonlyMap<string, SirOperation>) {
  const needsDispatcher = requiresControlFlowDispatcher(fn, plan) || asyncProtocol.branchOverridesByBlockId.size > 0;
  const selectedEdges = new Map([...asyncProtocol.branchOverridesByBlockId].map(([id, override]) => [id, override.successEdgeId]));
  const rejected: string[] = [];
  const onReject = (reason: string) => { rejected.push(reason); };
  const tryNormal = needsDispatcher || plan.regionNodes.some(region => region.kind === "loop");
  const normalCandidate = tryNormal ? planNormalRegions(fn, selectedEdges, implicitAsyncRejection.exceptionEdgeIds, "region", onReject) : null;
  const normalControlFlow = normalCandidate && (normalCandidate.loopCount > 0 || normalCandidate.localDispatcherCount > 0 ||
    needsDispatcher) ? normalCandidate : null;
  if (normalCandidate && normalControlFlow === null) onReject("normal-no-new-regions");
  const protectedFlow = normalControlFlow === null && needsDispatcher
    ? planProtectedRegions(fn, implicitAsyncRejection.exceptionEdgeIds,
      selectedEdges, (edgeIds, handler) => {
      const throwableIds = edgeIds.map(id => sirBlocks.get(edgesById.get(id)!.fromBlockId)?.operationIds.at(-1));
      const candidates = sirBlocks.get(handler)?.operationIds.map(id => operationById.get(id)!)
        .filter(operation => operation.kind === "Core.CatchPhi");
      const caught = candidates?.length === 1 ? candidates[0] : undefined;
      const valueId = caught && throwableIds.every(id => id !== undefined && caught.phiOperands.some(operand =>
        operand.kind === "throwable" && operand.throwableOperationId === id)) ? caught.resultValueIds[0] : undefined;
      if (!valueId || !plan.bindings.some(binding => binding.valueId === valueId)) return undefined;
      return valueId;
    }, onReject) : null;
  const dispatch = needsDispatcher || normalControlFlow !== null;
  const acyclicControlFlow = dispatch && normalControlFlow === null && protectedFlow === null ? planAcyclicControlFlow(fn, plan,
    asyncProtocol.branchOverridesByBlockId, implicitAsyncRejection.exceptionEdgeIds, onReject) : null;
  if (dispatch && normalControlFlow === null && protectedFlow === null && acyclicControlFlow === null &&
      !rejected.some(reason => reason.startsWith("acyclic-"))) onReject("acyclic-region-proof");
  const naturalLoopControlFlow = dispatch && normalControlFlow === null && protectedFlow === null && acyclicControlFlow === null
    ? planNaturalLoopControlFlow(fn, plan, asyncProtocol.branchOverridesByBlockId,
      implicitAsyncRejection.exceptionEdgeIds, onReject) : null;
  const strategy = normalControlFlow ? "normal-regions" : protectedFlow ? "protected-regions" :
    acyclicControlFlow ? "acyclic" : naturalLoopControlFlow ? "natural-loop" : dispatch ? "dispatcher" : "sir-regions";
  const localDispatchers = normalControlFlow?.localDispatcherCount ?? (protectedFlow === null ? 0 :
    protectedFlow.flow.localDispatcherCount + [...protectedFlow.regions.values()].reduce((count, region) =>
      count + region.body.localDispatcherCount + region.handler.localDispatcherCount, 0));
  if (strategy === "dispatcher" && !rejected.some(reason => reason.startsWith("natural-loop-"))) onReject("natural-loop-proof");
  const unstructured = strategy === "dispatcher" ? plan.transfers.filter(transfer =>
    transfer.kind === "unclassified" || transfer.kind === "exception" || transfer.kind === "resume") : [];
  const controlFlow: BuiltFunction["controlFlow"] = { strategy, localDispatchers, rejected,
    ...(strategy === "dispatcher" ? { unstructuredTransferCount: unstructured.length,
      unstructuredTransfers: unstructured.slice(0, 32).map(transfer => transfer.edgeId) } : {}) };
  return { normalControlFlow, protectedFlow, acyclicControlFlow, naturalLoopControlFlow, dispatch, controlFlow };
}

function buildFunction(fn: SirFunction, plan: AstFunctionPlan, emittedName: string,
                       context: RecoveryContextV1 | undefined, asyncProtocol: AsyncProtocolAnalysis, applicationRuntime = false,
                       nameOverlays?: ReadonlyMap<string, string>): BuiltFunction {
  const f = ts.factory; const operationById = new Map(fn.operations.map((operation) => [operation.operationId, operation]));
  // buildFunction is reached only after capabilityReasons accepted every copy.
  const reviewedRestArrayCopies = new Set(fn.operations.filter(operation => operation.kind === "Dyn.ArraySpread")
    .map(operation => operation.operationId));
  const recoverExpression = (operation: SirOperation,
                             value: (valueId: string) => RecoveredExpressionV1): RecoveredExpressionV1 =>
    applyRecoveredNameOverlay(recoverOperationExpressionV1(operation, value, context,
      { moduleName: fn.moduleName, reviewedRestArrayCopies }), nameOverlays);
  const definitions = resultDefinitions(fn);
  const implicitAsyncRejection = analyzeImplicitAsyncRejectionHandlers(fn, asyncProtocol.isAsync);
  const astOperationByNode = new Map(plan.operationNodes.map((node) => [node.nodeId, node.operationId]));
  const blockById = new Map(plan.blockNodes.map((block) => [block.blockId, block]));
  const blockByNode = new Map(plan.blockNodes.map((block) => [block.nodeId, block]));
  const regionById = new Map(plan.regionNodes.map((region) => [region.regionId, region]));
  const copyByEdge = new Map(plan.edgeCopies.map((copy) => [copy.edgeId, copy]));
  const transferById = new Map(plan.transfers.map((transfer) => [transfer.edgeId, transfer]));
  const sirBlocks = new Map(fn.blocks.map(block => [block.blockId, block]));
  const edgesById = new Map(fn.edges.map(edge => [edge.edgeId, edge]));
  const { normalControlFlow, protectedFlow, acyclicControlFlow, naturalLoopControlFlow, dispatch, controlFlow } =
    planFunctionControlFlow(fn, plan, asyncProtocol, implicitAsyncRejection, sirBlocks, edgesById, operationById);
  const reachableBlocks = reachableFunctionBlocks(fn, asyncProtocol.branchOverridesByBlockId,
    implicitAsyncRejection.exceptionEdgeIds);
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
  const records: StatementRecord[] = []; const resolving = new Set<string>();
  const requiredIntrinsics = new Set<RecoveredIntrinsic>();
  const localIdentifierNames = new Set([emittedName, "arguments", ...nameByBinding.values(),
    ...(applicationRuntime ? [LEXICAL_ENVIRONMENT_PARAMETER, FUNCTION_OBJECT_PARAMETER, NEW_TARGET_PARAMETER,
      THIS_VALUE_PARAMETER] : []), ...userValues.map((_, index) => `arg${index}`)]);
  const directGlobalIdentifierName = (operation: SirOperation): string | null => {
    if (!applicationRuntime || !GLOBAL_LOAD_KINDS.has(operation.kind)) return null;
    const name = payloadString(operation);
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !name.startsWith("__ark_") &&
      !reserved(name) && !localIdentifierNames.has(name)
      ? name : null;
  };
  const valueInfoById = new Map(fn.values.map((item) => [item.valueId, item]));
  const sirBlockById = sirBlocks;
  const fusedNumericConversions = new Map<string, SirOperation>();
  const elidedNumericConversions = new Set<string>();
  for (const conversion of fn.operations.filter(operation => operation.kind === "Dyn.ToNumeric")) {
    const result = fn.values.find(value => value.valueId === conversion.resultValueIds[0]);
    const update = result?.userOperationIds.length === 1 ? operationById.get(result.userOperationIds[0]!) : undefined;
    const block = sirBlockById.get(conversion.blockId);
    // The update performs the same conversion. Fuse only a single direct use with
    // no intervening operation and no separate observable exception transfer.
    if (!update || !["Dyn.Increment", "Dyn.Decrement"].includes(update.kind) || !block ||
        block.operationIds[block.operationIds.indexOf(conversion.operationId) + 1] !== update.operationId ||
        block.successorEdgeIds.some(id => edgesById.get(id)?.kind === "exception")) continue;
    fusedNumericConversions.set(update.operationId, conversion);
    elidedNumericConversions.add(conversion.operationId);
  }
  const directMethodCalls = new Map<string, DirectMethodCallPlan>();
  const directFunctionCalls = new Map<string, { readonly calleeGlobalName: string;
    readonly elidedOperationIds: readonly string[] }>();
  const fusedCallElidedOperationIds = new Set<string>();
  const transparentSource = (operation: SirOperation): string | null => {
    if (operation.kind === "Core.Move") return roleValue(operation, "source");
    if (operation.kind === "Core.Phi" && operation.operandValueIds.length > 0 &&
        operation.operandValueIds.every((item) => item === operation.operandValueIds[0]))
      return operation.operandValueIds[0]!;
    return null;
  };
  const moveRoot = (valueId: string): string => {
    const seen = new Set<string>(); let current = valueId;
    while (!seen.has(current)) {
      seen.add(current); const definition = definitions.get(current);
      if (definition === undefined) break;
      const source = transparentSource(definition); if (source === null) break;
      current = source;
    }
    return current;
  };
  const planInlineCallArguments = (call: SirOperation, block: SirFunction["blocks"][number],
                                   producerIndex: number, callIndex: number,
                                   fixedOperationIds: ReadonlySet<string>): InlineCallArgumentPlan | null => {
    const interval = block.operationIds.slice(producerIndex + 1, callIndex)
      .map((operationId) => operationById.get(operationId))
      .filter((item): item is SirOperation => item !== undefined);
    const intervalIds = new Set(interval.map((item) => item.operationId));
    const definedLexicalGuardsByValueId = new Map<string, SirOperation>();
    for (const guard of interval.filter((item) => item.kind === "Guard.DefinedLexical")) {
      const guardedValueId = roleValue(guard, "value");
      if ((valueInfoById.get(guard.resultValueIds[0]!)?.userOperationIds.length ?? 0) !== 0 ||
          definedLexicalGuardsByValueId.has(guardedValueId)) return null;
      definedLexicalGuardsByValueId.set(guardedValueId, guard);
    }
    const literalRoots = new Map(interval.filter((item) => LITERAL_BUILDER_ROOT_KINDS.has(item.kind))
      .map((item) => [item.operationId, item]));
    const literalRootForValue = (valueId: string): SirOperation | null => {
      const seen = new Set<string>(); let current = valueId;
      while (!seen.has(current)) {
        seen.add(current); const definition = definitions.get(current);
        if (definition === undefined || !intervalIds.has(definition.operationId)) return null;
        if (LITERAL_BUILDER_ROOT_KINDS.has(definition.kind)) return definition;
        if (definition.kind !== "Core.Move") return null;
        current = roleValue(definition, "source");
      }
      return null;
    };
    const mutationsByRootId = new Map<string, SirOperation[]>();
    for (const mutation of interval.filter((item) => LITERAL_BUILDER_MUTATION_KINDS.has(item.kind))) {
      const root = literalRootForValue(roleValue(mutation, "receiver"));
      if (root === null) return null;
      const mutations = mutationsByRootId.get(root.operationId) ?? []; mutations.push(mutation);
      mutationsByRootId.set(root.operationId, mutations);
    }
    const literalBuildersByOperationId = new Map<string, InlineLiteralBuilderPlan>();
    for (const root of literalRoots.values()) {
      const mutations = mutationsByRootId.get(root.operationId) ?? [];
      const base = recoverExpression(root, () => {
        throw new Error(`Literal builder ${root.operationId} unexpectedly depends on an input value.`);
      });
      if (base.kind === "object-literal") {
        if (mutations.some((item) => item.kind === "Dyn.Stownbyindex")) return null;
        const baseKeys: string[] = [];
        for (const property of base.properties) {
          if (property.key.kind !== "string-literal" || baseKeys.includes(property.key.value)) return null;
          baseKeys.push(property.key.value);
        }
        const mutationKeys = mutations.map(payloadString);
        if (new Set(mutationKeys).size !== mutationKeys.length) return null;
        const finalKeys = [...baseKeys];
        for (const key of mutationKeys) if (!finalKeys.includes(key)) finalKeys.push(key);
        if (finalKeys.filter((key) => mutationKeys.includes(key)).some((key, index) => key !== mutationKeys[index]))
          return null;
      } else if (base.kind === "array-literal") {
        if (mutations.some((item) => item.kind !== "Dyn.Stownbyindex")) return null;
        const indexes = mutations.map((item) => unsignedImmediate(item, item.immediates.length - 1,
          "own-property index"));
        if (new Set(indexes).size !== indexes.length || indexes.some((item, index) => index > 0 &&
            item <= indexes[index - 1]!)) return null;
        const appended = indexes.filter((item) => item >= base.elements.length);
        if (appended.some((item, index) => item !== base.elements.length + index)) return null;
      } else return null;
      literalBuildersByOperationId.set(root.operationId, { rootOperation: root, mutationOperations: mutations });
    }
    const selected: SirOperation[] = []; const selectedIds = new Set<string>(); const visiting = new Set<string>();
    const nestedCallOwnedOperationIds = new Set<string>();
    const emittedObservable: SirOperation[] = [];
    const select = (operation: SirOperation, emitted = true): void => {
      if (selectedIds.has(operation.operationId)) return;
      selectedIds.add(operation.operationId); selected.push(operation);
      if (emitted && observable(operation)) emittedObservable.push(operation);
      for (const valueId of operation.resultValueIds) {
        const guard = definedLexicalGuardsByValueId.get(valueId);
        if (guard !== undefined) select(guard);
      }
    };
    const markBuilderReference = (valueId: string, root: SirOperation): boolean => {
      const seen = new Set<string>(); let current = valueId;
      while (!seen.has(current)) {
        seen.add(current); const definition = definitions.get(current);
        if (definition === undefined || !intervalIds.has(definition.operationId)) return false;
        if (definition.operationId === root.operationId) return true;
        if (definition.kind !== "Core.Move") return false;
        select(definition, false); current = roleValue(definition, "source");
      }
      return false;
    };
    const collectedBuilders = new Set<string>();
    const collectBuilder = (root: SirOperation): boolean => {
      if (collectedBuilders.has(root.operationId)) return true;
      if (visiting.has(root.operationId)) return false;
      visiting.add(root.operationId); collectedBuilders.add(root.operationId); select(root);
      const plan = literalBuildersByOperationId.get(root.operationId)!;
      for (const mutation of plan.mutationOperations) {
        if (!markBuilderReference(roleValue(mutation, "receiver"), root) ||
            !collect(roleValue(mutation, "value"))) {
          visiting.delete(root.operationId); return false;
        }
        select(mutation);
      }
      visiting.delete(root.operationId); return true;
    };
    const collect = (valueId: string): boolean => {
      const definition = definitions.get(valueId);
      if (definition === undefined || !intervalIds.has(definition.operationId)) return true;
      const nestedCall = directMethodCalls.get(definition.operationId);
      if (nestedCall !== undefined) {
        if (visiting.has(definition.operationId) || nestedCall.elidedOperationIds.some((operationId) =>
          !intervalIds.has(operationId) || fixedOperationIds.has(operationId))) return false;
        visiting.add(definition.operationId);
        if (nestedCall.receiverValueId !== null) {
          const receiverDefinition = definitions.get(nestedCall.receiverValueId);
          if (receiverDefinition !== undefined && intervalIds.has(receiverDefinition.operationId) &&
              !selectedIds.has(receiverDefinition.operationId) && !collect(nestedCall.receiverValueId)) {
            visiting.delete(definition.operationId); return false;
          }
          if (receiverDefinition !== undefined && intervalIds.has(receiverDefinition.operationId))
            nestedCallOwnedOperationIds.add(receiverDefinition.operationId);
        }
        for (const operationId of nestedCall.elidedOperationIds) {
          const nestedOperation = operationById.get(operationId); if (nestedOperation === undefined) return false;
          nestedCallOwnedOperationIds.add(operationId); select(nestedOperation);
        }
        for (const argumentValueId of callArgumentValueIds(definition)) {
          const argumentDefinition = definitions.get(argumentValueId);
          if (argumentDefinition !== undefined && intervalIds.has(argumentDefinition.operationId) &&
              !selectedIds.has(argumentDefinition.operationId) && !collect(argumentValueId)) {
            visiting.delete(definition.operationId); return false;
          }
        }
        select(definition); visiting.delete(definition.operationId); return true;
      }
      if (fixedOperationIds.has(definition.operationId) || !INLINE_CALL_ARGUMENT_KINDS.has(definition.kind)) return false;
      if (selectedIds.has(definition.operationId)) return true;
      if (visiting.has(definition.operationId)) return false;
      const literalRoot = literalRootForValue(valueId);
      if (literalRoot !== null) {
        if (!collectBuilder(literalRoot) || !markBuilderReference(valueId, literalRoot)) return false;
        return true;
      }
      visiting.add(definition.operationId);
      if (!definition.operandValueIds.every(collect)) { visiting.delete(definition.operationId); return false; }
      visiting.delete(definition.operationId); select(definition); return true;
    };
    if (!callArgumentValueIds(call).every(collect)) return null;
    const actual = interval.filter((item) => !fixedOperationIds.has(item.operationId));
    if (actual.length !== selected.length) return null;
    const actualObservable = actual.filter(observable);
    if (actualObservable.length !== emittedObservable.length ||
        actualObservable.some((item, index) => item.operationId !== emittedObservable[index]?.operationId)) return null;
    const consumers = new Map([...selected, call].map((item) => [item.operationId, item]));
    for (const item of selected) for (const valueId of item.resultValueIds) {
      const users = valueInfoById.get(valueId)?.userOperationIds ?? [];
      if (users.some((operationId) => !consumers.has(operationId))) return null;
      const useCount = [...consumers.values()].reduce((count, consumer) =>
        count + consumer.operandValueIds.filter((operandValueId) => operandValueId === valueId).length, 0);
      const builderReference = literalRootForValue(valueId) !== null;
      const guardsValue = item.resultValueIds.some((resultValueId) =>
        definedLexicalGuardsByValueId.has(resultValueId));
      if (item.kind === "Guard.DefinedLexical" ? useCount !== 0 :
          LITERAL_BUILDER_MUTATION_KINDS.has(item.kind) ? useCount !== 0 : guardsValue ? useCount !== 2 :
          builderReference || nestedCallOwnedOperationIds.has(item.operationId) || !observable(item)
            ? useCount < 1 : useCount !== 1) return null;
    }
    for (const [rootOperationId, builder] of literalBuildersByOperationId) {
      if (!selectedIds.has(rootOperationId)) continue;
      const rootValues = selected.flatMap((item) => item.resultValueIds.filter((valueId) =>
        literalRootForValue(valueId)?.operationId === rootOperationId));
      let escapes = 0;
      for (const builderValueId of rootValues) for (const consumer of consumers.values()) {
        consumer.operandValueIds.forEach((operandValueId, operandIndex) => {
          if (operandValueId !== builderValueId) return;
          const role = consumer.operandRoles[operandIndex];
          if (consumer.kind === "Core.Move" ||
              (builder.mutationOperations.includes(consumer) && role === "receiver")) return;
          const parentRoot = LITERAL_BUILDER_MUTATION_KINDS.has(consumer.kind) && role === "value"
            ? literalRootForValue(roleValue(consumer, "receiver")) : null;
          if ((consumer.operationId === call.operationId && role?.startsWith("argument")) ||
              (parentRoot !== null && parentRoot.operationId !== rootOperationId)) escapes++;
          else escapes = Number.POSITIVE_INFINITY;
        });
      }
      if (escapes !== 1) return null;
    }
    return { operations: actual, literalBuildersByOperationId: new Map(
      [...literalBuildersByOperationId].filter(([operationId]) => selectedIds.has(operationId))),
      definedLexicalGuardsByValueId: new Map([...definedLexicalGuardsByValueId].filter(([valueId]) =>
        selectedIds.has(definitions.get(valueId)?.operationId ?? ""))) };
  };
  for (const operation of fn.operations.filter((item) => CALL_WITH_RECEIVER_KINDS.has(item.kind))) {
    const calleeValueId = roleValue(operation, "callee"); const receiverValueId = roleValue(operation, "receiver");
    const receiverRoot = moveRoot(receiverValueId);
    const aliases: SirOperation[] = []; let currentValueId = calleeValueId; let consumerId = operation.operationId;
    let definition = definitions.get(currentValueId); let chainIsExclusive = true;
    while (definition?.kind === "Core.Move") {
      const users = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
      if (users.length !== 1 || users[0] !== consumerId) { chainIsExclusive = false; break; }
      aliases.push(definition); consumerId = definition.operationId; currentValueId = roleValue(definition, "source");
      definition = definitions.get(currentValueId);
    }
    if (!chainIsExclusive || definition?.kind !== "Dyn.Ldobjbyname") continue;
    const propertyReceiverValueId = roleValue(definition, "receiver");
    if (moveRoot(propertyReceiverValueId) !== receiverRoot) continue;
    const producerUsers = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
    if (producerUsers.length !== 1 || producerUsers[0] !== consumerId) continue;
    const chain = [definition, ...aliases];
    if (chain.some((item) => item.blockId !== operation.blockId)) continue;
    const block = sirBlockById.get(operation.blockId); const producerIndex = block?.operationIds.indexOf(definition.operationId) ?? -1;
    const callIndex = block?.operationIds.indexOf(operation.operationId) ?? -1;
    if (block === undefined || producerIndex < 0 || callIndex <= producerIndex) continue;
    const receiverAliases = [...new Map([receiverValueId, propertyReceiverValueId].flatMap((valueId) => {
      const result: SirOperation[] = []; let current = valueId;
      while (current !== receiverRoot) {
        const move = definitions.get(current); if (move === undefined) return [];
        const source = transparentSource(move); if (source === null) return [];
        result.push(move); current = source;
      }
      return result;
    }).map((item) => [item.operationId, item])).values()];
    const between = block.operationIds.slice(producerIndex + 1, callIndex)
      .map((operationId) => operationById.get(operationId))
      .filter((item): item is SirOperation => item !== undefined);
    const fixedOperationIds = new Set([...aliases, ...receiverAliases].map((item) => item.operationId));
    const hasObservableArgumentWork = between.some((item) =>
      !fixedOperationIds.has(item.operationId) && observable(item));
    const attemptedInlineArgumentPlan = planInlineCallArguments(operation, block, producerIndex, callIndex,
      fixedOperationIds);
    const inlineArgumentPlan = attemptedInlineArgumentPlan ?? (!hasObservableArgumentWork
      ? { operations: [], literalBuildersByOperationId: new Map<string, InlineLiteralBuilderPlan>(),
          definedLexicalGuardsByValueId: new Map<string, SirOperation>() } : null);
    if (inlineArgumentPlan === null) continue;
    const inlineArgumentOperations = inlineArgumentPlan.operations;
    chain.push(...inlineArgumentOperations);
    let receiverGlobalName: string | null = null;
    let receiverCallOperationId: string | null = null;
    let stableReceiverValueId: string | null = parameterIndex.has(receiverValueId) || nameByValue.has(receiverValueId)
      ? receiverValueId : parameterIndex.has(receiverRoot) || nameByValue.has(receiverRoot) ? receiverRoot : null;
    const receiverRootDefinition = definitions.get(receiverRoot);
    const allowedReceiverConsumers = new Set([operation.operationId, definition.operationId,
      ...aliases.map((item) => item.operationId), ...receiverAliases.map((item) => item.operationId)]);
    const involvedReceiverValues = [receiverRoot, ...receiverAliases.flatMap((item) => item.resultValueIds)];
    const exclusiveReceiver = involvedReceiverValues.every((valueId) =>
      (valueInfoById.get(valueId)?.userOperationIds ?? []).every((operationId) =>
        allowedReceiverConsumers.has(operationId)));
    const exclusiveReceiverAliases = receiverAliases.flatMap((item) => item.resultValueIds).every((valueId) =>
      (valueInfoById.get(valueId)?.userOperationIds ?? []).every((operationId) =>
        allowedReceiverConsumers.has(operationId)));
    const receiverRootIsLocallyAvailable = parameterIndex.has(receiverRoot) ||
      (nameByValue.has(receiverRoot) && receiverRootDefinition?.blockId === operation.blockId);
    if (stableReceiverValueId !== receiverRoot && receiverRootIsLocallyAvailable && exclusiveReceiverAliases &&
        receiverAliases.every((item) => item.blockId === operation.blockId)) stableReceiverValueId = receiverRoot;
    const nestedReceiverCall = receiverRootDefinition === undefined ? undefined :
      directMethodCalls.get(receiverRootDefinition.operationId);
    if (nestedReceiverCall !== undefined && receiverRootDefinition !== undefined && exclusiveReceiver &&
        receiverRootDefinition.blockId === operation.blockId &&
        receiverAliases.every((item) => item.blockId === operation.blockId)) {
      const receiverOperations = [...nestedReceiverCall.elidedOperationIds, receiverRootDefinition.operationId,
        ...receiverAliases.map((item) => item.operationId)];
      const receiverOperationSet = new Set(receiverOperations);
      const receiverIndexes = receiverOperations.map((operationId) => block.operationIds.indexOf(operationId));
      const firstReceiverIndex = Math.min(...receiverIndexes);
      const receiverBetween = firstReceiverIndex < 0 ? [] : block.operationIds.slice(firstReceiverIndex, producerIndex)
        .map((operationId) => operationById.get(operationId))
        .filter((item): item is SirOperation => item !== undefined);
      if (receiverIndexes.every((index) => index >= 0 && index < producerIndex) &&
          !receiverBetween.some((item) => !receiverOperationSet.has(item.operationId) && observable(item))) {
        receiverCallOperationId = receiverRootDefinition.operationId; stableReceiverValueId = null;
        chain.push(...receiverOperations.map((operationId) => operationById.get(operationId))
          .filter((item): item is SirOperation => item !== undefined));
      }
    }
    const globalName = receiverRootDefinition === undefined ? null : directGlobalIdentifierName(receiverRootDefinition);
    if (receiverCallOperationId === null && globalName !== null && receiverRootDefinition !== undefined &&
        receiverRootDefinition.blockId === operation.blockId &&
        receiverAliases.every((item) => item.blockId === operation.blockId)) {
      const globalIndex = block.operationIds.indexOf(receiverRootDefinition.operationId);
      const fusedOperations = new Set([definition.operationId, ...aliases.map((item) => item.operationId),
        ...receiverAliases.map((item) => item.operationId),
        ...inlineArgumentOperations.map((item) => item.operationId)]);
      const globalBetween = globalIndex < 0 ? [] : block.operationIds.slice(globalIndex + 1, callIndex)
        .map((operationId) => operationById.get(operationId))
        .filter((item): item is SirOperation => item !== undefined);
      if (exclusiveReceiver && globalIndex >= 0 && globalIndex < producerIndex &&
          !globalBetween.some((item) => !fusedOperations.has(item.operationId) && observable(item))) {
        receiverGlobalName = globalName; stableReceiverValueId = null; chain.push(receiverRootDefinition, ...receiverAliases);
      }
    }
    if (receiverCallOperationId === null && receiverGlobalName === null &&
        stableReceiverValueId === receiverRoot && exclusiveReceiverAliases &&
        receiverAliases.every((item) => item.blockId === operation.blockId)) chain.push(...receiverAliases);
    if (stableReceiverValueId === null && receiverGlobalName === null && receiverCallOperationId === null) continue;
    const elidedOperationIds = [...new Map(chain.map((item) => [item.operationId, item])).values()]
      .sort((left, right) => block.operationIds.indexOf(left.operationId) - block.operationIds.indexOf(right.operationId))
      .map((item) => item.operationId);
    directMethodCalls.set(operation.operationId,
      { receiverValueId: stableReceiverValueId, receiverGlobalName,
        receiverCallOperationId, receiverAliasOperationIds: receiverAliases.map(item => item.operationId),
        propertyName: payloadString(definition), elidedOperationIds,
        inlineArgumentOperationIds: new Set(inlineArgumentOperations.map((item) => item.operationId)),
        literalBuildersByOperationId: inlineArgumentPlan.literalBuildersByOperationId,
        definedLexicalGuardsByValueId: inlineArgumentPlan.definedLexicalGuardsByValueId });
    elidedOperationIds.forEach((operationId) => fusedCallElidedOperationIds.add(operationId));
  }
  for (const operation of fn.operations.filter((item) => CALL_WITH_UNDEFINED_RECEIVER_KINDS.has(item.kind))) {
    const aliases: SirOperation[] = []; let currentValueId = roleValue(operation, "callee");
    let consumerId = operation.operationId; let definition = definitions.get(currentValueId); let exclusive = true;
    while (definition?.kind === "Core.Move") {
      const users = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
      if (users.length !== 1 || users[0] !== consumerId) { exclusive = false; break; }
      aliases.push(definition); consumerId = definition.operationId; currentValueId = roleValue(definition, "source");
      definition = definitions.get(currentValueId);
    }
    if (!exclusive || definition === undefined) continue;
    const globalName = directGlobalIdentifierName(definition); if (globalName === null || globalName === "eval") continue;
    const users = valueInfoById.get(currentValueId)?.userOperationIds ?? [];
    if (users.length !== 1 || users[0] !== consumerId) continue;
    const block = sirBlockById.get(operation.blockId);
    if (block === undefined || definition.blockId !== operation.blockId ||
        aliases.some((item) => item.blockId !== operation.blockId)) continue;
    const producerIndex = block.operationIds.indexOf(definition.operationId);
    const callIndex = block.operationIds.indexOf(operation.operationId);
    if (producerIndex < 0 || callIndex <= producerIndex) continue;
    const elided = new Set([definition.operationId, ...aliases.map((item) => item.operationId)]);
    const between = block.operationIds.slice(producerIndex + 1, callIndex)
      .map((operationId) => operationById.get(operationId))
      .filter((item): item is SirOperation => item !== undefined);
    if (between.some((item) => !elided.has(item.operationId) && observable(item))) continue;
    const elidedOperationIds = [...elided].sort((left, right) =>
      block.operationIds.indexOf(left) - block.operationIds.indexOf(right));
    directFunctionCalls.set(operation.operationId, { calleeGlobalName: globalName, elidedOperationIds });
    elidedOperationIds.forEach((operationId) => fusedCallElidedOperationIds.add(operationId));
  }
  const conditionProducers = new Set<string>(); const conditionSentinels = new Set<string>();
  for (const operation of fn.operations.filter((item) => item.kind === "Control.If")) {
    const producer = definitions.get(operation.operandValueIds[0]!)!;
    const block = fn.blocks.find(item => item.blockId === operation.blockId)!;
    if (onlyControlAndDeadPhiUses(fn, producer.resultValueIds[0]!, operation.operationId) &&
        block.operationIds[block.operationIds.indexOf(operation.operationId) - 1] === producer.operationId)
      conditionProducers.add(producer.operationId);
    const sentinel = operation.operandValueIds[1] === undefined ? undefined : definitions.get(operation.operandValueIds[1]);
    if (sentinel !== undefined) conditionSentinels.add(sentinel.operationId);
  }
  const edgeReferencedValueIds = new Set(plan.edgeCopies.flatMap((copy) => copy.sequentialMoves.flatMap((move) =>
    move.source.kind === "value" ? [move.source.id] : [])));
  const elidedMoveOperationIds = new Set<string>();
  const moveConsumerByOperationId = new Map<string, string>();
  const stableMoveSource = (valueId: string): boolean => {
    if (parameterIndex.has(valueId) || nameByValue.has(valueId)) return true;
    const definition = definitions.get(valueId);
    return definition?.kind === "Core.Move" && elidedMoveOperationIds.has(definition.operationId);
  };
  for (const move of fn.operations.filter((item) => item.kind === "Core.Move")) {
    if (fusedCallElidedOperationIds.has(move.operationId) || edgeReferencedValueIds.has(move.resultValueIds[0]!)) continue;
    const resultValueId = move.resultValueIds[0]!; const users = valueInfoById.get(resultValueId)?.userOperationIds ?? [];
    if (users.length !== 1 || !stableMoveSource(roleValue(move, "source"))) continue;
    const user = operationById.get(users[0]!);
    if (user === undefined || user.blockId !== move.blockId || fusedCallElidedOperationIds.has(user.operationId) ||
        conditionProducers.has(user.operationId) || conditionSentinels.has(user.operationId)) continue;
    const supportedConsumer = user.kind === "Core.Move" ||
      (!user.kind.startsWith("Core.") && !user.kind.startsWith("Control.") && !user.kind.startsWith("Async.") &&
       !user.kind.startsWith("Generator.") && !user.kind.startsWith("Environment."));
    if (!supportedConsumer) continue;
    elidedMoveOperationIds.add(move.operationId); moveConsumerByOperationId.set(move.operationId, user.operationId);
  }
  const elidedMoveIdsByConsumerOperationId = new Map<string, string[]>();
  for (const moveOperationId of elidedMoveOperationIds) {
    let consumerOperationId = moveConsumerByOperationId.get(moveOperationId)!; const seen = new Set<string>();
    while (elidedMoveOperationIds.has(consumerOperationId) && !seen.has(consumerOperationId)) {
      seen.add(consumerOperationId); consumerOperationId = moveConsumerByOperationId.get(consumerOperationId)!;
    }
    const ids = elidedMoveIdsByConsumerOperationId.get(consumerOperationId) ?? [];
    ids.push(moveOperationId); elidedMoveIdsByConsumerOperationId.set(consumerOperationId, ids);
  }
  const locallyDeclaredValueIds = new Set<string>();
  if (dispatch && (normalControlFlow !== null || protectedFlow !== null || acyclicControlFlow !== null || naturalLoopControlFlow !== null)) {
    const valueById = new Map(fn.values.map((item) => [item.valueId, item]));
    const exceptionSourceBlocks = new Set(fn.edges.filter((edge) => edge.kind === "exception")
      .map((edge) => edge.fromBlockId));
    const edgeReferencedBindingIds = new Set<string>();
    for (const copy of plan.edgeCopies) for (const move of copy.sequentialMoves) {
      edgeReferencedBindingIds.add(move.targetBindingId);
      if (move.source.kind === "binding") edgeReferencedBindingIds.add(move.source.id);
      else edgeReferencedValueIds.add(move.source.id);
    }
    for (const binding of plan.bindings) {
      if (binding.kind !== "temporary" || binding.valueId === null ||
          edgeReferencedBindingIds.has(binding.bindingId) || edgeReferencedValueIds.has(binding.valueId)) continue;
      const valueInfo = valueById.get(binding.valueId); const definition = definitions.get(binding.valueId);
      if (valueInfo === undefined || definition === undefined || exceptionSourceBlocks.has(definition.blockId) ||
          asyncProtocol.elidedOperationIds.has(definition.operationId) ||
          fusedCallElidedOperationIds.has(definition.operationId) ||
          conditionProducers.has(definition.operationId) || conditionSentinels.has(definition.operationId)) continue;
      const usersStayInBlock = valueInfo.userOperationIds.every((operationId) =>
        operationById.get(operationId)?.blockId === definition.blockId);
      if (usersStayInBlock) locallyDeclaredValueIds.add(binding.valueId);
    }
  }
  const expressionOrigins = new WeakMap<ts.Expression, ReadonlySet<string>>();
  let inlineOrigins: Set<string> | undefined;
  const withInlineOrigins = (print: () => ts.Expression): ts.Expression => {
    const outer = inlineOrigins, captured = new Set<string>();
    inlineOrigins = captured;
    try {
      const expression = print();
      if (captured.size > 0) expressionOrigins.set(expression, captured);
      return expression;
    } finally { inlineOrigins = outer; }
  };
  const recoveredValue = (valueId: string, ignoreBinding = false): RecoveredExpressionV1 => {
    const parameter = parameterIndex.get(valueId);
    if (parameter === 2) return applicationRuntime ? { kind: "identifier", name: THIS_VALUE_PARAMETER } : { kind: "this" };
    if (parameter !== undefined) {
      if (parameter === 0 && applicationRuntime) return { kind: "identifier", name: FUNCTION_OBJECT_PARAMETER };
      if (parameter === 1 && applicationRuntime) return { kind: "identifier", name: NEW_TARGET_PARAMETER };
      if (parameter < 3) throw new Error(`Hidden dynamic ABI parameter ${parameter} cannot be represented safely.`);
      return { kind: "identifier", name: userNames.get(valueId)! };
    }
    const elidedMove = definitions.get(valueId);
    if (elidedMove?.kind === "Core.Move" && elidedMoveOperationIds.has(elidedMove.operationId)) {
      inlineOrigins?.add(elidedMove.operationId);
      return recoveredValue(roleValue(elidedMove, "source"), ignoreBinding);
    }
    const binding = nameByValue.get(valueId);
    if (binding !== undefined && !ignoreBinding) return { kind: "identifier", name: binding };
    if (resolving.has(valueId)) throw new Error(`Expression cycle reaches ${valueId}.`);
    const operation = definitions.get(valueId); if (operation === undefined) throw new Error(`Value ${valueId} has no definition.`);
    inlineOrigins?.add(operation.operationId);
    resolving.add(valueId); try { return recoverExpression(operation, recoveredValue); }
    finally { resolving.delete(valueId); }
  };
  const expressionFor = (operation: SirOperation): ts.Expression => withInlineOrigins(() => {
    const recovered = recoverExpression(operation, recoveredValue);
    const globalName = directGlobalIdentifierName(operation);
    return globalName === null ? recoveredExpressionToJavaScript(recovered, requiredIntrinsics, f) :
      f.createIdentifier(globalName);
  });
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
    if (ids.size > 0) records.push({ operationIds: [...ids], statement });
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
  const rejectedReturnIds = new Map<string, string[]>();
  for (const operation of fn.operations.filter((item) => item.kind === "Control.Return")) {
    const producer = definitions.get(roleValue(operation, "value"));
    if (producer?.kind !== "Async.Reject") continue;
    const current = rejectedReturnIds.get(producer.operationId) ?? []; current.push(operation.operationId);
    rejectedReturnIds.set(producer.operationId, current);
  }
  const emitOperation = (operation: SirOperation): ts.Statement[] => {
    if (asyncProtocol.elidedOperationIds.has(operation.operationId) ||
        fusedCallElidedOperationIds.has(operation.operationId) ||
        elidedMoveOperationIds.has(operation.operationId) || elidedNumericConversions.has(operation.operationId)) return [];
    if (["Core.Parameter", "Core.Phi", "Core.CatchPhi", "Control.If", "Control.Jump"].includes(operation.kind) ||
        conditionProducers.has(operation.operationId) || conditionSentinels.has(operation.operationId)) return [];
    if (operation.kind === "Core.Nop") return [record(f.createEmptyStatement(), [operation.operationId])];
    if (operation.kind === "Control.Return") {
      if (definitions.get(roleValue(operation, "value"))?.kind === "Async.Reject") return [];
      return [record(f.createReturnStatement(value(roleValue(operation, "value"))), [operation.operationId])];
    }
    if (operation.kind === "Control.ReturnUndefined") return [record(f.createReturnStatement(), [operation.operationId])];
    if (operation.kind === "Control.Throw") return [record(f.createThrowStatement(value(roleValue(operation, "value"))),
      [operation.operationId])];
    if (operation.kind === "Async.Enter")
      return emitAssigned(operation, f.createVoidZero());
    if (operation.kind === "Async.AwaitUncaught")
      return emitAssigned(operation, f.createAwaitExpression(value(roleValue(operation, "value"))));
    if (operation.kind === "Generator.Suspend") return [];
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
      [operation.operationId, ...(rejectedReturnIds.get(operation.operationId) ?? [])])];
    if (operation.kind === "Environment.Push") {
      if (!applicationRuntime) throw new Error(`Environment push ${operation.operationId} requires application recovery.`);
      requiredIntrinsics.add("lexical-runtime");
      const slotCount = unsignedImmediate(operation, 0, "environment slot count");
      const assignment = f.createAssignment(f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
        f.createCallExpression(f.createIdentifier(PUSH_LEXICAL_ENVIRONMENT_HELPER), undefined,
          [f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER), f.createNumericLiteral(slotCount)]));
      return operation.resultValueIds.some(id => nameByValue.has(id)) ? emitAssigned(operation, assignment)
        : [record(f.createExpressionStatement(assignment), [operation.operationId])];
    }
    if (operation.kind === "Environment.Pop") {
      if (!applicationRuntime) throw new Error(`Environment pop ${operation.operationId} requires application recovery.`);
      requiredIntrinsics.add("lexical-runtime");
      return [record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
        f.createCallExpression(f.createIdentifier(POP_LEXICAL_ENVIRONMENT_HELPER), undefined,
          [f.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER)]))), [operation.operationId])];
    }
    const attachedMoveIds = elidedMoveIdsByConsumerOperationId.get(operation.operationId) ?? [];
    let expression: ts.Expression; let ids = [...attachedMoveIds, operation.operationId];
    const numericConversion = fusedNumericConversions.get(operation.operationId);
    if (numericConversion) {
      expression = withInlineOrigins(() => recoveredExpressionToJavaScript(recoverExpression(operation,
        () => recoveredValue(roleValue(numericConversion, "input"))), requiredIntrinsics, f));
      ids = [...elidedMoveIdsByConsumerOperationId.get(numericConversion.operationId) ?? [], numericConversion.operationId, ...ids];
    } else {
      const directCall = directMethodCalls.get(operation.operationId);
      if (directCall === undefined && CALL_WITH_UNDEFINED_RECEIVER_KINDS.has(operation.kind))
        {
          const directFunctionCall = directFunctionCalls.get(operation.operationId);
          expression = f.createCallExpression(directFunctionCall === undefined
            ? value(roleValue(operation, "callee")) : f.createIdentifier(directFunctionCall.calleeGlobalName), undefined,
          callArgumentValueIds(operation).map((argument) => value(argument)));
          if (directFunctionCall !== undefined)
            ids = [...attachedMoveIds, ...directFunctionCall.elidedOperationIds, operation.operationId];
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
            if (!move.resultValueIds.some(valueId => nameByValue.has(valueId)) || elidedMoveOperationIds.has(id))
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
        ids = [...attachedMoveIds, ...directCall.elidedOperationIds, operation.operationId];
      }
    }
    const target = operation.resultValueIds[0] === undefined ? undefined : nameByValue.get(operation.resultValueIds[0]);
    if (target !== undefined) return dispatch && !locallyDeclaredValueIds.has(operation.resultValueIds[0]!)
      ? [record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(target), expression)), ids)]
      : [declare(target, expression, ts.NodeFlags.Const, ids)];
    return observable(operation) ? [record(f.createExpressionStatement(expression), ids)] : [];
  };
  const emitCopies = (edgeId: string): ts.Statement[] => (copyByEdge.get(edgeId)?.sequentialMoves ?? []).map((move) => {
    const target = nameByBinding.get(move.targetBindingId); if (target === undefined) throw new Error(`Unknown copy target.`);
    const sourceName = move.source.kind === "binding" ? nameByBinding.get(move.source.id) : undefined;
    return record(f.createExpressionStatement(f.createAssignment(f.createIdentifier(target),
      sourceName === undefined ? value(move.source.id) : f.createIdentifier(sourceName))), []);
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
    if (!conditionProducers.has(producer.operationId)) {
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
    (item.valueId === null || (reachableBlocks.has(definitions.get(item.valueId)?.blockId ?? "") &&
      !locallyDeclaredValueIds.has(item.valueId) &&
      !asyncProtocol.elidedOperationIds.has(definitions.get(item.valueId)?.operationId ?? "") &&
      !elidedNumericConversions.has(definitions.get(item.valueId)?.operationId ?? "") &&
      !fusedCallElidedOperationIds.has(definitions.get(item.valueId)?.operationId ?? "")))) :
    plan.bindings.filter((item) => item.kind === "phi" || item.kind === "scratch");
  const declaredNames = new Set<string>();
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
    protectedFlow, nameByValue,
    catchRoutes: edgeIds => {
      const routes = new Map<string, { edgeId: string; blocks: string[] }>();
      for (const edgeId of edgeIds) {
        const shape = JSON.stringify(copyByEdge.get(edgeId)?.sequentialMoves ?? []);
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
  const representedOperationIds = unique([...parameterOperationIds, ...records.flatMap((item) => item.operationIds)]);
  return { functionId: fn.functionId, displayName: displayNameFor(fn, nameOverlays), emittedName,
    declaration: f.createFunctionDeclaration(asyncProtocol.isAsync ? [f.createModifier(ts.SyntaxKind.AsyncKeyword)] : undefined,
      undefined, emittedName, undefined, parameters, undefined,
      f.createBlock(statements, true)), statementRecords: records, parameterOperationIds, representedOperationIds,
    requiredIntrinsics, controlFlow };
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
                                    f: typeof ts.factory): ts.Statement[] {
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
                                   f: typeof ts.factory): ts.Statement[] {
  if (fn.entryBlockId === null) throw new Error("The control-flow dispatcher requires an entry block.");
  let stateName = "__ark_dispatchState"; let suffix = 2;
  while (usedNames.has(stateName)) stateName = `__ark_dispatchState${suffix++}`;
  let errorName = "__ark_dispatchError"; suffix = 2;
  while (usedNames.has(errorName) || errorName === stateName) errorName = `__ark_dispatchError${suffix++}`;
  const state = () => f.createIdentifier(stateName);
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
    const setState = f.createExpressionStatement(f.createAssignment(state(), f.createStringLiteral(edge.toBlockId)));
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
    return f.createCaseClause(f.createStringLiteral(block.blockId), [f.createBlock(guarded, true)]);
  });
  cases.push(f.createDefaultClause([f.createThrowStatement(f.createNewExpression(f.createIdentifier("Error"), undefined,
    [f.createStringLiteral(`Invalid control-flow state in ${fn.functionId}`)]))]));
  return [f.createVariableStatement(undefined, f.createVariableDeclarationList([
    f.createVariableDeclaration(stateName, undefined, undefined, f.createStringLiteral(fn.entryBlockId))], ts.NodeFlags.Let)),
  f.createWhileStatement(f.createTrue(), f.createBlock([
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

function roleValue(operation: SirOperation, role: string): string {
  const index = operation.operandRoles.indexOf(role);
  if (index < 0) throw new Error(`Operation ${operation.operationId} has no ${role} operand.`);
  return operation.operandValueIds[index]!;
}
function callArgumentValueIds(operation: SirOperation): string[] {
  const argumentsByIndex = operation.operandRoles.flatMap((role, operandIndex) => {
    const match = /^argument([0-9]+)$/.exec(role);
    return match === null ? [] : [{ index: Number(match[1]), valueId: operation.operandValueIds[operandIndex]! }];
  }).sort((left, right) => left.index - right.index);
  if (argumentsByIndex.some((item, index) => item.index !== index))
    throw new Error(`Call ${operation.operationId} has a non-contiguous argument role inventory.`);
  return argumentsByIndex.map((item) => item.valueId);
}
function unsignedImmediate(operation: SirOperation, index: number, label: string): number {
  const text = operation.immediates[index]?.value;
  if (text === undefined || !/^[0-9]+$/.test(text)) throw new Error(`${operation.operationId} has no ${label}.`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${operation.operationId} ${label} is too large.`);
  return value;
}
function payloadString(operation: SirOperation): string {
  const payload = operation.payload.values.find((item) => item.kind === "string");
  if (payload === undefined) throw new Error(`Operation ${operation.operationId} has no string payload.`);
  return payload.displayText;
}
function observable(operation: SirOperation): boolean {
  const effect = operation.effects;
  return effect.reads.length > 0 || effect.writes.length > 0 || effect.mayInvokeUserCode || effect.mayThrow ||
    effect.maySuspend || effect.allocatesIdentity || effect.orderBarrier;
}
function resultDefinitions(fn: SirFunction): Map<string, SirOperation> {
  return new Map(fn.operations.flatMap((operation) => operation.resultValueIds.map((id) => [id, operation] as const)));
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
function onlyControlAndDeadPhiUses(fn: SirFunction, valueId: string, controlOperationId: string): boolean {
  const users = fn.values.find((value) => value.valueId === valueId)?.userOperationIds ?? [];
  if (!users.includes(controlOperationId)) return false;
  return users.every((id) => {
    if (id === controlOperationId) return true;
    const operation = fn.operations.find((item) => item.operationId === id);
    return operation?.kind === "Core.Phi" && operation.resultValueIds.every((result) =>
      (fn.values.find((value) => value.valueId === result)?.userOperationIds.length ?? 0) === 0);
  });
}
function isI64Zero(operation: SirOperation): boolean {
  const payload = operation.payload.values.find((item) => item.kind === "constant-bits");
  return operation.kind === "Core.ConstantBits" && payload?.typeId === 11 && /^0+$/.test(payload.bitsHex);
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
    else if (ts.isWhileStatement(statement)) {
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
