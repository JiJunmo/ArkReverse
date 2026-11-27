import { canonicalHash, compareText } from "@arkreverse/sir";
import type { RecoveredExpressionV1, RecoveredObjectBufferProperty } from "./model.js";
import { validateRecoveredExpressionV1 } from "./validate.js";

export interface LiteralValueInputV1 {
  readonly tag: string;
  readonly unsignedValue: string;
  readonly signedValue?: string;
  readonly numberText?: string;
  readonly stringValue?: string;
  readonly referenceKind?: string;
  readonly referenceEntityId?: string;
}

export interface LiteralArrayInputV1 {
  readonly rawEntityKey: string;
  readonly status: "decoded" | "partial" | "opaque";
  readonly values: readonly LiteralValueInputV1[];
  readonly classBuffer?: boolean;
}

export interface RecoveryLiteralArrayV1 {
  readonly objectProperties?: readonly RecoveredObjectBufferProperty[];
  readonly rawEntityKey: string;
  readonly status: "decoded" | "unsupported";
  readonly values: readonly RecoveredExpressionV1[];
  readonly reason: string | null;
}

export interface RecoveryClassMethodV1 {
  readonly name: string;
  readonly kind: "method" | "getter" | "setter";
  readonly rawFunctionEntityKey: string;
  readonly length: number;
  readonly static: boolean;
}

export interface RecoveryClassBufferV1 {
  readonly rawEntityKey: string;
  readonly status: "decoded" | "unsupported";
  readonly instanceMethodCount: number | null;
  readonly methods: readonly RecoveryClassMethodV1[];
  readonly reason: string | null;
}

export interface FunctionDefinitionSiteInputV1 {
  readonly ownerRawEntityKey: string;
  readonly operationId: string;
  readonly kind: "function" | "method" | "class-constructor" | "class-method";
  /** Present on class-constructor sites when the SIR records the class's base operand. */
  readonly baseClass?: ClassBaseEvidenceV1;
  readonly member?: ClassMemberEvidenceV1;
}

/** Post-class member definitions are separate from the method-creation event. */
export interface ClassMemberEvidenceV1 {
  readonly constructorKey: string;
  readonly name: string;
  readonly kind: "method" | "getter" | "setter";
  readonly static: boolean;
  readonly definitionOperationId: string;
}

export interface ClassBaseEvidenceV1 {
  readonly importSlot?: number;
  /** `none` is the bytecode hole value: the source class has no extends clause. */
  readonly kind: "none" | "null" | "class" | "named" | "unknown";
  /** Exact compiler-emitted symbol/expression text when it can be recovered without guessing. */
  readonly name: string | null;
  /** Stable constructor/function identity when the base value resolves to a definition in this artifact. */
  readonly rawFunctionEntityKey: string | null;
  readonly valueId: string;
  readonly operationId: string | null;
  readonly certainty: "exact" | "candidate" | "unresolved";
}

export interface FunctionLexicalAccessInputV1 {
  readonly operationId: string;
  readonly kind: "load" | "store";
  readonly environmentLevel: number;
  readonly slot: number;
}

export interface FunctionEnvironmentEventInputV1 {
  readonly operationId: string;
  readonly blockId: string;
  readonly order: number;
  readonly kind: "push" | "pop";
  readonly slotCount: number | null;
}

export interface RecoveryFunctionInputV1 {
  readonly rawEntityKey: string;
  readonly entityId: string;
  readonly functionId: string;
  readonly moduleName: string;
  readonly name: string;
  readonly role: "top-level" | "anonymous" | "namespace" | "method" | "nested";
  readonly target: "dynamic" | "static" | "unsupported" | "unknown";
  readonly parameterCount: number;
  readonly definitionSites: readonly FunctionDefinitionSiteInputV1[];
  readonly lexicalAccesses: readonly FunctionLexicalAccessInputV1[];
  readonly environmentEvents: readonly FunctionEnvironmentEventInputV1[];
}

export type RecoveryFunctionSummaryV1 = RecoveryFunctionInputV1;

export interface RecoveryModuleImportV1 {
  readonly kind: "regular" | "namespace";
  readonly recordIndex: number;
  readonly localName: string;
  readonly importedName: string;
  readonly moduleRequest: string;
  readonly resolvedModuleName: string | null;
}

export interface RecoveryModuleExportV1 {
  readonly kind: "local" | "indirect" | "star";
  readonly recordIndex: number;
  readonly localCellIndex: number | null;
  readonly localName: string | null;
  readonly exportedName: string;
  readonly importedName: string | null;
  readonly moduleRequest: string | null;
  readonly resolvedModuleName: string | null;
}

export interface RecoveryModuleInputV1 {
  readonly declarations?: readonly { readonly slot: number; readonly rawFunctionEntityKey: string }[];
  /** Ordered requested-module table. Absent in legacy contexts; never infer it from import slots. */
  readonly moduleRequests?: readonly string[];
  readonly moduleName: string;
  readonly moduleRecordEntityId: string;
  readonly imports: readonly RecoveryModuleImportV1[];
  readonly exports: readonly RecoveryModuleExportV1[];
}

export type RecoveryModuleSummaryV1 = RecoveryModuleInputV1;

export interface RecoveryContextV1 {
  readonly schemaVersion: 1;
  readonly kind: "recovery-context";
  readonly canonicalization: "canonical-json-v1";
  readonly contextId: string;
  readonly artifactId: string;
  readonly literalArrays: readonly RecoveryLiteralArrayV1[];
  readonly classBuffers: readonly RecoveryClassBufferV1[];
  readonly functions: readonly RecoveryFunctionSummaryV1[];
  readonly modules: readonly RecoveryModuleSummaryV1[];
}

export function buildRecoveryContextV1(artifactId: string,
                                       inputs: readonly LiteralArrayInputV1[],
                                       functionInputs: readonly RecoveryFunctionInputV1[] = [],
                                       moduleInputs: readonly RecoveryModuleInputV1[] = []): RecoveryContextV1 {
  const functions = functionInputs.map(canonicalFunctionSummary).sort((left, right) =>
    compareDecimal(left.entityId, right.entityId) || compareText(left.rawEntityKey, right.rawEntityKey));
  const functionKeysByEntityId = new Map(functions.map((item) => [item.entityId, item.rawEntityKey]));
  const literalArrays = inputs.map(input => buildLiteralArray(input, functionKeysByEntityId)).sort((left, right) =>
    compareText(left.rawEntityKey, right.rawEntityKey));
  const classBuffers = inputs.filter((item) => item.classBuffer === true)
    .map((item) => buildClassBuffer(item, functionKeysByEntityId))
    .sort((left, right) => compareText(left.rawEntityKey, right.rawEntityKey));
  const modules = moduleInputs.map(canonicalModuleSummary).sort((left, right) => compareText(left.moduleName, right.moduleName));
  const unsigned = { schemaVersion: 1 as const, kind: "recovery-context" as const,
    canonicalization: "canonical-json-v1" as const, artifactId, literalArrays, classBuffers, functions, modules };
  const context: RecoveryContextV1 = { ...unsigned, contextId: canonicalHash(unsigned) };
  const errors = validateRecoveryContextV1(context);
  if (errors.length > 0) throw new Error(`Recovery context invariant failure: ${errors.join("; ")}`);
  return context;
}

export function validateRecoveryContextV1(context: RecoveryContextV1): readonly string[] {
  const errors: string[] = [];
  const { contextId: _contextId, ...unsigned } = context;
  if (context.schemaVersion !== 1 || context.kind !== "recovery-context" ||
      context.canonicalization !== "canonical-json-v1") errors.push("Recovery context envelope is invalid");
  if (context.contextId !== canonicalHash(unsigned)) errors.push("Recovery context ID does not match canonical content");
  if (new Set(context.literalArrays.map((item) => item.rawEntityKey)).size !== context.literalArrays.length)
    errors.push("Recovery context literal-array keys are not unique");
  if (context.literalArrays.some((item, index) => index > 0 &&
      compareText(context.literalArrays[index - 1]!.rawEntityKey, item.rawEntityKey) >= 0))
    errors.push("Recovery context literal arrays are not in canonical order");
  if (new Set(context.classBuffers.map((item) => item.rawEntityKey)).size !== context.classBuffers.length)
    errors.push("Recovery context class-buffer keys are not unique");
  if (context.classBuffers.some((item, index) => index > 0 &&
      compareText(context.classBuffers[index - 1]!.rawEntityKey, item.rawEntityKey) >= 0))
    errors.push("Recovery context class buffers are not in canonical order");
  if (new Set(context.functions.map((item) => item.rawEntityKey)).size !== context.functions.length)
    errors.push("Recovery context function keys are not unique");
  if (new Set(context.functions.map((item) => item.entityId)).size !== context.functions.length)
    errors.push("Recovery context function entity IDs are not unique");
  if (context.functions.some((item, index) => index > 0 &&
      compareDecimal(context.functions[index - 1]!.entityId, item.entityId) >= 0))
    errors.push("Recovery context functions are not in canonical entity order");
  if (new Set(context.modules.map((item) => item.moduleName)).size !== context.modules.length)
    errors.push("Recovery context module names are not unique");
  if (context.modules.some((item, index) => index > 0 &&
      compareText(context.modules[index - 1]!.moduleName, item.moduleName) >= 0))
    errors.push("Recovery context modules are not in canonical order");
  for (const entry of context.literalArrays) {
    if ((entry.status === "decoded" && entry.reason !== null) ||
        (entry.status === "unsupported" && (entry.reason === null || entry.values.length !== 0)))
      errors.push(`Recovery literal array ${entry.rawEntityKey} has inconsistent status`);
    for (const value of entry.values) errors.push(...validateRecoveredExpressionV1(value));
  }
  const functionKeys = new Set(context.functions.map((item) => item.rawEntityKey));
  for (const literal of context.literalArrays) if (literal.objectProperties !== undefined) {
    errors.push(...validateRecoveredExpressionV1({ kind: "intrinsic-object-buffer", intrinsic: "class-runtime", properties: literal.objectProperties }));
    if (literal.status !== "decoded" || literal.values.length !== 0 || literal.objectProperties.some(property =>
      property.kind !== "value" && property.kind !== "accessor" && !functionKeys.has(property.rawFunctionEntityKey)))
      errors.push(`Recovery literal ${literal.rawEntityKey} has inconsistent method-buffer metadata`);
  }
  for (const entry of context.classBuffers) {
    if ((entry.status === "decoded" && (entry.reason !== null || entry.instanceMethodCount === null)) ||
        (entry.status === "unsupported" && (entry.reason === null || entry.instanceMethodCount !== null ||
          entry.methods.length !== 0))) errors.push(`Recovery class buffer ${entry.rawEntityKey} has inconsistent status`);
    if (entry.instanceMethodCount !== null &&
        (!nonnegative(entry.instanceMethodCount) || entry.instanceMethodCount > entry.methods.length))
      errors.push(`Recovery class buffer ${entry.rawEntityKey} has an invalid instance-method count`);
    if (entry.methods.some((item) => item.name.length === 0 || !functionKeys.has(item.rawFunctionEntityKey) ||
        !nonnegative(item.length))) errors.push(`Recovery class buffer ${entry.rawEntityKey} has invalid method metadata`);
  }
  for (const fn of context.functions) {
    if (!/^[0-9]+$/.test(fn.entityId) || fn.moduleName.length === 0 ||
        fn.parameterCount < 0 || !Number.isSafeInteger(fn.parameterCount))
      errors.push(`Recovery function ${fn.rawEntityKey} has invalid numeric metadata`);
    if (new Set(fn.definitionSites.map((item) => item.operationId)).size !== fn.definitionSites.length)
      errors.push(`Recovery function ${fn.rawEntityKey} has duplicate definition sites`);
    if (fn.definitionSites.some((item) => !functionKeys.has(item.ownerRawEntityKey)))
      errors.push(`Recovery function ${fn.rawEntityKey} has a definition site outside the context`);
    for (const site of fn.definitionSites) {
      if (site.member && (site.kind !== "class-method" || !functionKeys.has(site.member.constructorKey) ||
          !["method", "getter", "setter"].includes(site.member.kind) || typeof site.member.name !== "string" ||
          typeof site.member.static !== "boolean" || !site.member.definitionOperationId))
        errors.push(`Recovery function ${fn.rawEntityKey} has invalid member evidence`);
      if (site.baseClass !== undefined) {
        const base = site.baseClass;
        if (site.kind !== "class-constructor" || base.valueId.length === 0 ||
            (base.kind === "class" && (base.rawFunctionEntityKey === null || !functionKeys.has(base.rawFunctionEntityKey))) ||
            (base.kind === "named" && (base.name === null || base.name.length === 0)) ||
            ((base.kind === "none" || base.kind === "null") && base.certainty !== "exact") ||
            (base.kind === "unknown" && base.certainty !== "unresolved")) {
          errors.push(`Recovery function ${fn.rawEntityKey} has invalid base-class evidence`);
        }
      }
    }
    if (fn.lexicalAccesses.some((item) => !nonnegative(item.environmentLevel) || !nonnegative(item.slot)))
      errors.push(`Recovery function ${fn.rawEntityKey} has an invalid lexical access`);
    if (fn.environmentEvents.some((item) => !nonnegative(item.order) ||
        (item.kind === "push" ? item.slotCount === null || !nonnegative(item.slotCount) : item.slotCount !== null)))
      errors.push(`Recovery function ${fn.rawEntityKey} has an invalid environment event`);
    if (!sorted(fn.definitionSites, definitionSiteKey) || !sorted(fn.lexicalAccesses, (item) => item.operationId) ||
        !sorted(fn.environmentEvents, environmentEventKey))
      errors.push(`Recovery function ${fn.rawEntityKey} details are not in canonical order`);
  }
  for (const module of context.modules) {
    if (module.declarations && (new Set(module.declarations.map(item => item.slot)).size !== module.declarations.length ||
      module.declarations.some(item => !nonnegative(item.slot) || !item.rawFunctionEntityKey)))
      errors.push(`Recovery module ${module.moduleName} has invalid declaration identities`);
    if (module.moduleRequests !== undefined && (!Array.isArray(module.moduleRequests) ||
        module.moduleRequests.some(request => typeof request !== "string" || request.length === 0)))
      errors.push(`Recovery module ${module.moduleName} has an invalid requested-module table`);
    if (module.moduleName.length === 0 || !/^[0-9]+$/.test(module.moduleRecordEntityId))
      errors.push("Recovery context module has invalid identity metadata");
    const importKeys = module.imports.map((item) => `${item.kind}:${item.recordIndex}`);
    const exportKeys = module.exports.map((item) => `${item.kind}:${item.recordIndex}`);
    if (new Set(importKeys).size !== importKeys.length || new Set(exportKeys).size !== exportKeys.length)
      errors.push(`Recovery module ${module.moduleName} has duplicate descriptor indexes`);
    if (module.imports.some((item) => !nonnegative(item.recordIndex) || item.localName.length === 0 ||
        item.importedName.length === 0 || item.moduleRequest.length === 0))
      errors.push(`Recovery module ${module.moduleName} has an invalid import descriptor`);
    if (module.exports.some((item) => !nonnegative(item.recordIndex) || item.exportedName.length === 0 ||
        (item.kind === "local" ? item.localCellIndex === null || !nonnegative(item.localCellIndex) ||
          item.localName === null || item.importedName !== null || item.moduleRequest !== null ||
          item.resolvedModuleName !== module.moduleName : item.localCellIndex !== null || item.localName !== null ||
          item.importedName === null || item.moduleRequest === null)))
      errors.push(`Recovery module ${module.moduleName} has an invalid export descriptor`);
    if (!sorted(module.imports, moduleImportKey) || !sorted(module.exports, moduleExportKey))
      errors.push(`Recovery module ${module.moduleName} descriptors are not in canonical order`);
  }
  return [...new Set(errors)];
}

/** Compatibility for contexts written with locale-sensitive outer-array sorting.
 * Verify the original hash and all other invariants before changing only order.
 * The caller must also update any catalog identity that names the old context. */
export function restoreRecoveryContextOrderV1(context: RecoveryContextV1): RecoveryContextV1 {
  const errors = validateRecoveryContextV1(context);
  if (!errors.length) return context;
  const orderErrors = new Set([
    "Recovery context literal arrays are not in canonical order",
    "Recovery context class buffers are not in canonical order",
    "Recovery context functions are not in canonical entity order",
    "Recovery context modules are not in canonical order",
  ]);
  if (errors.some(error => !orderErrors.has(error)))
    throw new Error(`Invalid recovery context: ${errors.join("; ")}`);
  const { contextId: _old, ...unsigned } = { ...context,
    literalArrays: [...context.literalArrays].sort((a, b) => compareText(a.rawEntityKey, b.rawEntityKey)),
    classBuffers: [...context.classBuffers].sort((a, b) => compareText(a.rawEntityKey, b.rawEntityKey)),
    functions: [...context.functions].sort((a, b) => compareDecimal(a.entityId, b.entityId)),
    modules: [...context.modules].sort((a, b) => compareText(a.moduleName, b.moduleName)),
  };
  const restored = { ...unsigned, contextId: canonicalHash(unsigned) };
  const remaining = validateRecoveryContextV1(restored);
  if (remaining.length) throw new Error(`Invalid recovery context: ${remaining.join("; ")}`);
  return restored;
}

function canonicalModuleSummary(input: RecoveryModuleInputV1): RecoveryModuleSummaryV1 {
  return { ...input,
    ...(input.declarations ? { declarations: [...input.declarations].sort((a,b) => a.slot-b.slot) } : {}),
    imports: [...input.imports].sort((left, right) => compareText(moduleImportKey(left), moduleImportKey(right))),
    exports: [...input.exports].sort((left, right) => compareText(moduleExportKey(left), moduleExportKey(right))),
  };
}

function moduleImportKey(value: RecoveryModuleImportV1): string {
  return `${value.kind === "regular" ? "0" : "1"}:${String(value.recordIndex).padStart(12, "0")}`;
}

function moduleExportKey(value: RecoveryModuleExportV1): string {
  const kind = value.kind === "local" ? "0" : value.kind === "indirect" ? "1" : "2";
  return `${kind}:${String(value.recordIndex).padStart(12, "0")}`;
}

function canonicalFunctionSummary(input: RecoveryFunctionInputV1): RecoveryFunctionSummaryV1 {
  return { ...input,
    definitionSites: [...input.definitionSites].sort((left, right) => compareText(definitionSiteKey(left), definitionSiteKey(right))),
    lexicalAccesses: [...input.lexicalAccesses].sort((left, right) => compareText(left.operationId, right.operationId)),
    environmentEvents: [...input.environmentEvents].sort((left, right) =>
      left.order - right.order || compareText(environmentEventKey(left), environmentEventKey(right))),
  };
}

function definitionSiteKey(value: FunctionDefinitionSiteInputV1): string {
  return `${value.ownerRawEntityKey}\u0000${value.operationId}\u0000${value.kind}`;
}

function environmentEventKey(value: FunctionEnvironmentEventInputV1): string {
  return `${String(value.order).padStart(12, "0")}\u0000${value.blockId}\u0000${value.operationId}`;
}

function sorted<T>(values: readonly T[], key: (value: T) => string): boolean {
  return values.every((value, index) => index === 0 || compareText(key(values[index - 1]!), key(value)) < 0);
}

function nonnegative(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }

function compareDecimal(left: string, right: string): number {
  if (!/^[0-9]+$/.test(left) || !/^[0-9]+$/.test(right)) return compareText(left, right);
  const a = left.replace(/^0+(?=[0-9])/, ""); const b = right.replace(/^0+(?=[0-9])/, "");
  return a.length - b.length || compareText(a, b);
}

function buildLiteralArray(input: LiteralArrayInputV1, functions: ReadonlyMap<string,string>): RecoveryLiteralArrayV1 {
  if (input.status !== "decoded") return { rawEntityKey: input.rawEntityKey, status: "unsupported", values: [],
    reason: `Raw literal array status is ${input.status}.` };
  try {
    if (!input.classBuffer && input.values.some(value => ["METHOD", "GETTER", "SETTER", "ACCESSOR"].includes(value.tag))) {
      const properties: RecoveredObjectBufferProperty[] = [];
      for (let index = 0; index < input.values.length;) {
        const key = literalValue(input.values[index++]!); const value = input.values[index++];
        if ((key.kind !== "string-literal" && key.kind !== "numeric-literal") || value === undefined)
          throw new Error("Object method buffer has no complete static property pair.");
        if (value.tag === "ACCESSOR") { properties.push({ kind: "accessor", key }); continue; }
        if (!["METHOD", "GETTER", "SETTER"].includes(value.tag)) {
          properties.push({ kind: "value", key, value: literalValue(value) }); continue;
        }
        const affiliate = input.values[index++]; const target = value.referenceKind === "method" && value.referenceEntityId !== undefined
          ? functions.get(value.referenceEntityId) : undefined;
        if (target === undefined || affiliate?.tag !== "METHODAFFILIATE" || !/^[0-9]+$/.test(affiliate.unsignedValue) ||
            !Number.isSafeInteger(Number(affiliate.unsignedValue))) throw new Error("Object method buffer has no resolved method/length evidence.");
        properties.push({ kind: value.tag === "GETTER" ? "getter" : value.tag === "SETTER" ? "setter" : "method",
          key, name: key.kind === "string-literal" ? key.value : key.text, rawFunctionEntityKey: target, length: Number(affiliate.unsignedValue) });
      }
      return { rawEntityKey: input.rawEntityKey, status: "decoded", values: [], objectProperties: properties, reason: null };
    }
    return { rawEntityKey: input.rawEntityKey, status: "decoded", values: input.values.map(literalValue), reason: null };
  } catch (error) {
    return { rawEntityKey: input.rawEntityKey, status: "unsupported", values: [],
      reason: error instanceof Error ? error.message : String(error) };
  }
}

function buildClassBuffer(input: LiteralArrayInputV1,
                          functionKeysByEntityId: ReadonlyMap<string, string>): RecoveryClassBufferV1 {
  const unsupported = (reason: string): RecoveryClassBufferV1 => ({ rawEntityKey: input.rawEntityKey,
    status: "unsupported", instanceMethodCount: null, methods: [], reason });
  if (input.status !== "decoded") return unsupported(`Raw literal array status is ${input.status}.`);
  if (input.values.length === 0 || (input.values.length - 1) % 3 !== 0)
    return unsupported("Class method buffer does not contain method triples followed by an instance-method count.");
  const tail = input.values.at(-1)!;
  if (tail.tag !== "INTEGER" || tail.signedValue === undefined || !/^[0-9]+$/.test(tail.signedValue))
    return unsupported("Class method buffer has no nonnegative instance-method count.");
  const instanceMethodCount = Number(tail.signedValue);
  if (!Number.isSafeInteger(instanceMethodCount)) return unsupported("Class instance-method count is too large.");
  const methods: RecoveryClassMethodV1[] = [];
  for (let index = 0; index < input.values.length - 1; index += 3) {
    const name = input.values[index]!; const method = input.values[index + 1]!; const affiliate = input.values[index + 2]!;
    if (name.tag !== "STRING" || name.stringValue === undefined)
      return unsupported(`Class method ${index / 3} has no decoded name.`);
    if (!["METHOD", "GETTER", "SETTER"].includes(method.tag) || method.referenceKind !== "method" ||
        method.referenceEntityId === undefined)
      return unsupported(`Class method ${index / 3} has no method reference.`);
    const rawFunctionEntityKey = functionKeysByEntityId.get(method.referenceEntityId);
    if (rawFunctionEntityKey === undefined)
      return unsupported(`Class method ${index / 3} references missing function ${method.referenceEntityId}.`);
    if (affiliate.tag !== "METHODAFFILIATE" || !/^[0-9]+$/.test(affiliate.unsignedValue))
      return unsupported(`Class method ${index / 3} has no declared length.`);
    const length = Number(affiliate.unsignedValue);
    if (!Number.isSafeInteger(length)) return unsupported(`Class method ${index / 3} length is too large.`);
    methods.push({ name: name.stringValue, kind: method.tag === "GETTER" ? "getter" :
      method.tag === "SETTER" ? "setter" : "method", rawFunctionEntityKey, length,
      static: methods.length >= instanceMethodCount });
  }
  if (instanceMethodCount > methods.length)
    return unsupported("Class instance-method count exceeds the method inventory.");
  return { rawEntityKey: input.rawEntityKey, status: "decoded", instanceMethodCount, methods, reason: null };
}

function literalValue(input: LiteralValueInputV1): RecoveredExpressionV1 {
  if (input.tag === "STRING") {
    if (input.stringValue === undefined) throw new Error("String literal has no decoded text.");
    return { kind: "string-literal", value: input.stringValue };
  }
  if (input.tag === "NULLVALUE") return { kind: "null-literal" };
  if (input.tag === "BOOL") {
    if (input.unsignedValue !== "0" && input.unsignedValue !== "1") throw new Error("Boolean literal is not zero or one.");
    return { kind: "boolean-literal", value: input.unsignedValue === "1" };
  }
  if (input.tag === "INTEGER") {
    if (input.signedValue === undefined || !/^-?[0-9]+$/.test(input.signedValue))
      throw new Error("Integer literal has no signed decimal value.");
    const value = BigInt(input.signedValue);
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error("Integer literal exceeds exact JavaScript Number range.");
    return numeric(Number(value));
  }
  if (input.tag === "DOUBLE") {
    if (input.numberText === undefined) throw new Error("Double literal has no exact number text.");
    const value = Number(input.numberText);
    if (Number.isNaN(value) && input.numberText !== "NaN") throw new Error("Double literal number text is invalid.");
    return numeric(value);
  }
  throw new Error(`Literal tag ${input.tag} has no reviewed source mapping.`);
}

function numeric(value: number): RecoveredExpressionV1 {
  if (Number.isNaN(value)) return { kind: "number-property", name: "NaN" };
  if (value === Infinity) return { kind: "number-property", name: "POSITIVE_INFINITY" };
  if (value === -Infinity) return { kind: "number-property", name: "NEGATIVE_INFINITY" };
  return { kind: "numeric-literal", text: Object.is(value, -0) ? "-0" : String(value) };
}
