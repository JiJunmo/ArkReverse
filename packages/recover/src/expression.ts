import type { SirOperation } from "@arkreverse/sir";
import type { RecoveryContextV1 } from "./context.js";
import type { RecoveredBinaryOperator, RecoveredExpressionV1 } from "./model.js";

export type RecoveredValue = (valueId: string, ignoreBinding?: boolean) => RecoveredExpressionV1;
export interface RecoveryScopeV1 {
  readonly moduleName: string;
  readonly reviewedRestArrayCopies?: ReadonlySet<string>;
}
export const FUNCTION_OBJECT_PARAMETER = "__ark_funcObj";
export const NEW_TARGET_PARAMETER = "__ark_newTarget";
export const THIS_VALUE_PARAMETER = "__ark_thisValue";
export const FORWARDED_ARGUMENTS = "__ark_args";

export const RECOVERABLE_EXPRESSION_KINDS_V1 = new Set([
  "Dyn.CopyRestArgs", "Dyn.ArraySpread", "Dyn.SuperCallSpread", "Binding.DynamicImport", "Binding.ModuleNamespace", "Dyn.DefineFieldByName",
  "Core.ConstantBits", "Core.Move", "Core.Phi", "Literal.Integer", "Literal.Float", "Literal.String", "Literal.Null",
  "Literal.Boolean", "Literal.Undefined", "Literal.NaN", "Literal.Infinity", "Dyn.Add", "Dyn.Subtract",
  "Dyn.Multiply", "Dyn.Divide", "Dyn.Remainder", "Dyn.Exponentiate", "Dyn.LessThan", "Dyn.LessThanOrEqual",
  "Dyn.GreaterThan", "Dyn.GreaterThanOrEqual", "Dyn.Equal", "Dyn.NotEqual", "Dyn.StrictEqual",
  "Dyn.StrictNotEqual", "Dyn.ToNumber", "Dyn.ToNumeric", "Dyn.Increment", "Dyn.Decrement", "Dyn.Negate", "Dyn.BitwiseNot", "Dyn.TypeOf", "Dyn.Ldobjbyname", "Dyn.Stobjbyname",
  "Dyn.BitAnd", "Dyn.BitOr", "Dyn.BitXor", "Dyn.ShiftLeft", "Dyn.ShiftRight", "Dyn.ShiftRightSigned",
  "Dyn.IsTrue", "Dyn.IsFalse", "Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname",
  "Dyn.Callarg0", "Dyn.Callarg1", "Dyn.Callargs2", "Dyn.Callargs3", "Dyn.Callrange", "Dyn.Apply",
  "Dyn.Callthis0", "Dyn.Callthis1", "Dyn.Callthis2", "Dyn.Callthis3", "Dyn.Callthisrange",
  "Dyn.Callthis0withname", "Dyn.Callthis1withname", "Dyn.Callthis2withname", "Dyn.Callthis3withname",
  "Dyn.Callthisrangewithname", "Definition.EmptyArray", "Definition.EmptyObject", "Dyn.Ldobjbyvalue",
  "Dyn.Stobjbyvalue", "Dyn.Stownbyname", "Dyn.Stownbyvalue", "Dyn.Stownbyindex",
  "Dyn.DefinePropertyByName", "Dyn.In", "Dyn.InstanceOf", "Dyn.Newobjrange", "Dyn.Newobjapply",
  "Definition.ObjectFromBuffer", "Definition.ArrayFromBuffer",
  "Dyn.Ldglobal", "Dyn.GetIterator", "Guard.Object",
  "Literal.Hole", "Binding.LexicalLoad", "Binding.LexicalStore", "Guard.DefinedLexical", "Definition.Function",
  "Binding.LocalModuleLoad", "Binding.ModuleStore",
  "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad",
  "Definition.Class", "Definition.Method", "Dyn.DefineGetterSetterByValue", "Dyn.Supercallthisrange",
  "Dyn.Ldsuperbyname", "Dyn.Stsuperbyname", "Dyn.Ldsuperbyvalue", "Dyn.Stsuperbyvalue", "Guard.SuperCorrectCall",
  "Dyn.SuperCallForwardAllArgs",
]);

const CALL_WITH_RECEIVER = new Set(["Dyn.Callthis0", "Dyn.Callthis1", "Dyn.Callthis2", "Dyn.Callthis3",
  "Dyn.Callthisrange", "Dyn.Callthis0withname", "Dyn.Callthis1withname", "Dyn.Callthis2withname",
  "Dyn.Callthis3withname", "Dyn.Callthisrangewithname"]);
const CALL_WITH_UNDEFINED_RECEIVER = new Set(["Dyn.Callarg0", "Dyn.Callarg1", "Dyn.Callargs2",
  "Dyn.Callargs3", "Dyn.Callrange"]);

const BINARY_OPERATORS: Readonly<Record<string, RecoveredBinaryOperator>> = {
  "Dyn.Add": "+", "Dyn.Subtract": "-", "Dyn.Multiply": "*", "Dyn.Divide": "/", "Dyn.Remainder": "%",
  "Dyn.Exponentiate": "**", "Dyn.LessThan": "<", "Dyn.LessThanOrEqual": "<=", "Dyn.GreaterThan": ">",
  "Dyn.GreaterThanOrEqual": ">=", "Dyn.Equal": "==", "Dyn.NotEqual": "!=", "Dyn.StrictEqual": "===",
  "Dyn.StrictNotEqual": "!==",
  "Dyn.In": "in", "Dyn.InstanceOf": "instanceof",
  "Dyn.BitAnd": "&", "Dyn.BitOr": "|", "Dyn.BitXor": "^", "Dyn.ShiftLeft": "<<",
  "Dyn.ShiftRight": ">>>", "Dyn.ShiftRightSigned": ">>",
};

export function recoverOperationExpressionV1(operation: SirOperation, value: RecoveredValue,
                                             context?: RecoveryContextV1,
                                             scope?: RecoveryScopeV1): RecoveredExpressionV1 {
  if (operation.kind === "Dyn.CopyRestArgs") return { kind: "intrinsic-rest-arguments", intrinsic: "rest-arguments",
    start: unsignedImmediate(operation, 0, "rest argument index"), declaredValues: operation.operandValueIds.map(id => value(id)) };
  if (operation.kind === "Dyn.ArraySpread") {
    if (scope?.reviewedRestArrayCopies?.has(operation.operationId)) {
      return { kind: "intrinsic-rest-array-copy", intrinsic: "rest-arguments",
        source: value(roleValue(operation, "source")), destination: value(roleValue(operation, "destination")) };
    }
    return { kind: "intrinsic-array-spread", intrinsic: "rest-arguments",
      source: value(roleValue(operation, "source")),
      destination: value(roleValue(operation, "destination")),
      index: value(roleValue(operation, "index")) };
  }
  if (operation.kind === "Dyn.SuperCallSpread") return { kind: "intrinsic-super-spread", intrinsic: "class-runtime",
    functionObject: value(roleValue(operation, "functionObject")),
    newTarget: { kind: "identifier", name: NEW_TARGET_PARAMETER }, argumentsList: value(roleValue(operation, "argumentsList")) };
  if (operation.kind === "Binding.DynamicImport") return { kind: "intrinsic-dynamic-import", intrinsic: "module-runtime",
    moduleName: requiredModuleName(operation, scope), specifier: value(roleValue(operation, "specifier")) };
  if (operation.kind === "Binding.ModuleNamespace") {
    const moduleName = requiredModuleName(operation, scope);
    const index = unsignedImmediate(operation, 0, "requested-module index");
    const request = context?.modules.find(module => module.moduleName === moduleName)?.moduleRequests?.[index];
    if (request === undefined) throw new Error(`Module namespace ${operation.operationId} lacks requested-module index ${index}; legacy import slots cannot substitute for this table.`);
    return { kind: "intrinsic-module-namespace", intrinsic: "module-runtime", moduleName, moduleRequest: request };
  }
  if (operation.kind === "Dyn.DefineFieldByName") return { kind: "intrinsic-define-field", intrinsic: "define-own",
    receiver: value(roleValue(operation, "receiver")), property: { kind: "string-literal", value: payloadString(operation) },
    value: value(roleValue(operation, "value")) };
  if (operation.kind === "Core.ConstantBits") return constantExpression(operation);
  if (operation.kind === "Core.Move") return value(roleValue(operation, "source"));
  if (operation.kind === "Core.Phi" && operation.operandValueIds.length > 0 &&
      operation.operandValueIds.every((item) => item === operation.operandValueIds[0])) {
    return value(operation.operandValueIds[0]!);
  }
  if (operation.kind === "Literal.Integer") return immediateInteger(operation);
  if (operation.kind === "Literal.Float") return immediateFloat(operation);
  if (operation.kind === "Literal.String") return { kind: "string-literal", value: payloadString(operation) };
  if (operation.kind === "Literal.Null") return { kind: "null-literal" };
  if (operation.kind === "Literal.Boolean") return { kind: "boolean-literal", value: operation.opcode.name === "LDTRUE" };
  if (operation.kind === "Literal.Undefined") return { kind: "undefined" };
  if (operation.kind === "Literal.NaN") return { kind: "number-property", name: "NaN" };
  if (operation.kind === "Literal.Infinity") return { kind: "number-property", name: "POSITIVE_INFINITY" };
  if (operation.kind === "Literal.Hole") return { kind: "hole" };
  if (operation.kind === "Dyn.Ldglobal") return { kind: "global-object" };
  if (operation.kind === "Definition.EmptyArray") return { kind: "array-literal", elements: [] };
  if (operation.kind === "Definition.EmptyObject") return { kind: "object-literal", properties: [] };
  if (operation.kind === "Definition.ArrayFromBuffer") return { kind: "array-literal",
    elements: literalArrayValues(operation, context) };
  if (operation.kind === "Definition.ObjectFromBuffer") {
    const key = operation.payload.values.find(item => item.kind === "literal-array")?.rawEntityKey;
    const buffer = context?.literalArrays.find(item => item.rawEntityKey === key);
    if (buffer?.status === "decoded" && buffer.objectProperties !== undefined)
      return { kind: "intrinsic-object-buffer", intrinsic: "class-runtime", properties: buffer.objectProperties };
    const values = literalArrayValues(operation, context);
    if (values.length % 2 !== 0) throw new Error(`Object literal ${operation.operationId} has an odd component count.`);
    return { kind: "object-literal", properties: Array.from({ length: values.length / 2 }, (_, index) => ({
      key: values[index * 2]!, value: values[index * 2 + 1]!,
    })) };
  }
  const binary = BINARY_OPERATORS[operation.kind];
  if (binary !== undefined) return { kind: "binary", operator: binary,
    left: value(roleValue(operation, "left")), right: value(roleValue(operation, "right")) };
  if (operation.kind === "Dyn.ToNumber" || operation.kind === "Dyn.ToNumeric" ||
      operation.kind === "Dyn.Increment" || operation.kind === "Dyn.Decrement") return { kind: "unary",
    operator: operation.kind === "Dyn.ToNumber" ? "+" : operation.kind === "Dyn.ToNumeric" ? "numeric" :
      operation.kind === "Dyn.Increment" ? "++" : "--", operand: value(roleValue(operation, "input")) };
  if (operation.kind === "Dyn.Negate" || operation.kind === "Dyn.BitwiseNot") return { kind: "unary",
    operator: operation.kind === "Dyn.Negate" ? "-" : "~", operand: value(roleValue(operation, "input")) };
  if (operation.kind === "Dyn.TypeOf") return { kind: "unary", operator: "typeof",
    operand: value(roleValue(operation, "input")) };
  if (operation.kind === "Dyn.IsTrue") return { kind: "unary", operator: "!",
    operand: { kind: "unary", operator: "!", operand: value(roleValue(operation, "input")) } };
  if (operation.kind === "Dyn.IsFalse") return { kind: "unary", operator: "!",
    operand: value(roleValue(operation, "input")) };
  if (["Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname"].includes(operation.kind)) {
    return { kind: "intrinsic-load-global", intrinsic: "load-global", name: payloadString(operation) };
  }
  if (operation.kind === "Dyn.Ldobjbyname") return { kind: "member", object: value(roleValue(operation, "receiver")),
    property: { kind: "string-literal", value: payloadString(operation) } };
  if (operation.kind === "Dyn.Ldobjbyvalue") return { kind: "member",
    object: value(roleValue(operation, "receiver")), property: value(roleValue(operation, "key")) };
  if (operation.kind === "Dyn.Stobjbyname") return { kind: "assignment", target: { kind: "member",
    object: value(roleValue(operation, "receiver")), property: { kind: "string-literal", value: payloadString(operation) } },
    value: value(roleValue(operation, "value")) };
  if (operation.kind === "Dyn.Stobjbyvalue") return { kind: "assignment", target: { kind: "member",
    object: value(roleValue(operation, "receiver")), property: value(roleValue(operation, "key")) },
    value: value(roleValue(operation, "value")) };
  if (operation.kind === "Dyn.Stownbyname" || operation.kind === "Dyn.DefinePropertyByName") return {
    kind: "intrinsic-define-own", intrinsic: "define-own", receiver: value(roleValue(operation, "receiver")),
    property: { kind: "string-literal", value: payloadString(operation) }, value: value(roleValue(operation, "value")),
  };
  if (operation.kind === "Dyn.Stownbyvalue") return { kind: "intrinsic-define-own", intrinsic: "define-own",
    receiver: value(roleValue(operation, "receiver")), property: value(roleValue(operation, "key")),
    value: value(roleValue(operation, "value")) };
  if (operation.kind === "Dyn.Stownbyindex") return { kind: "intrinsic-define-own", intrinsic: "define-own",
    receiver: value(roleValue(operation, "receiver")), property: ownIndex(operation),
    value: value(roleValue(operation, "value")) };
  if (CALL_WITH_RECEIVER.has(operation.kind)) return {
    kind: "intrinsic-call", intrinsic: "call", callee: value(roleValue(operation, "callee")),
    receiver: value(roleValue(operation, "receiver")), arguments: callArguments(operation, value),
  };
  if (CALL_WITH_UNDEFINED_RECEIVER.has(operation.kind)) return {
    kind: "intrinsic-call", intrinsic: "call", callee: value(roleValue(operation, "callee")),
    receiver: { kind: "undefined" }, arguments: callArguments(operation, value),
  };
  if (operation.kind === "Dyn.Apply") return { kind: "intrinsic-apply", intrinsic: "apply",
    callee: value(roleValue(operation, "callee")), receiver: value(roleValue(operation, "argument0")),
    argumentsList: value(roleValue(operation, "argument1")) };
  if (operation.kind === "Dyn.Newobjrange") return { kind: "intrinsic-construct", intrinsic: "construct",
    constructor: value(roleValue(operation, "constructor")), arguments: callArguments(operation, value) };
  if (operation.kind === "Dyn.Newobjapply") return { kind: "intrinsic-construct-apply", intrinsic: "construct",
    constructor: value(roleValue(operation, "constructor")), argumentsList: value(roleValue(operation, "argumentsList")) };
  if (operation.kind === "Dyn.GetIterator") return { kind: "intrinsic-get-iterator", intrinsic: "get-iterator",
    iterable: value(roleValue(operation, "iterable")) };
  if (operation.kind === "Guard.Object") return { kind: "intrinsic-assert-object", intrinsic: "assert-object",
    value: value(roleValue(operation, "value")) };
  if (operation.kind === "Binding.LexicalLoad") return { kind: "intrinsic-lexical-load", intrinsic: "lexical-runtime",
    environmentLevel: unsignedImmediate(operation, 0, "environment level"),
    slot: unsignedImmediate(operation, 1, "lexical slot") };
  if (operation.kind === "Binding.LexicalStore") return { kind: "intrinsic-lexical-store", intrinsic: "lexical-runtime",
    environmentLevel: unsignedImmediate(operation, 0, "environment level"),
    slot: unsignedImmediate(operation, 1, "lexical slot"), value: value(roleValue(operation, "value")) };
  if (operation.kind === "Guard.DefinedLexical") return { kind: "intrinsic-defined-lexical", intrinsic: "lexical-runtime",
    value: value(roleValue(operation, "value")), name: operation.payload.values.find((item) => item.kind === "string")?.displayText ?? null };
  if (operation.kind === "Definition.Function") {
    const payload = operation.payload.values.find((item) => item.kind === "function");
    if (payload === undefined || payload.rawEntityKey === null)
      throw new Error(`Function definition ${operation.operationId} has no stable target key.`);
    return { kind: "intrinsic-create-closure", intrinsic: "create-closure", rawFunctionEntityKey: payload.rawEntityKey,
      name: payload.backendRawName, length: unsignedImmediate(operation, operation.immediates.length - 1, "function length") };
  }
  if (operation.kind === "Definition.Method") {
    const payload = operation.payload.values.find((item) => item.kind === "function");
    if (payload === undefined || payload.rawEntityKey === null)
      throw new Error(`Method definition ${operation.operationId} has no stable target key.`);
    return { kind: "intrinsic-create-method", intrinsic: "class-runtime",
      rawFunctionEntityKey: payload.rawEntityKey, name: payload.backendRawName,
      length: unsignedImmediate(operation, operation.immediates.length - 1, "method length"),
      homeObject: value(roleValue(operation, "homeObject")) };
  }
  if (operation.kind === "Definition.Class") {
    const constructor = operation.payload.values.find((item) => item.kind === "function");
    const buffer = operation.payload.values.find((item) => item.kind === "literal-array");
    if (constructor === undefined || constructor.rawEntityKey === null || buffer === undefined || buffer.rawEntityKey === null)
      throw new Error(`Class definition ${operation.operationId} has incomplete stable payload.`);
    const classBuffer = context?.classBuffers.find((item) => item.rawEntityKey === buffer.rawEntityKey);
    if (classBuffer === undefined)
      throw new Error(`Class definition ${operation.operationId} requires class buffer ${buffer.rawEntityKey}.`);
    if (classBuffer.status !== "decoded")
      throw new Error(`Class buffer ${buffer.rawEntityKey} is unavailable: ${classBuffer.reason}.`);
    return { kind: "intrinsic-create-class", intrinsic: "class-runtime",
      rawConstructorEntityKey: constructor.rawEntityKey, name: constructor.backendRawName,
      length: unsignedImmediate(operation, operation.immediates.length - 1, "constructor length"),
      baseClass: value(roleValue(operation, "baseClass")), methods: classBuffer.methods };
  }
  if (operation.kind === "Dyn.DefineGetterSetterByValue") return {
    kind: "intrinsic-define-accessor", intrinsic: "class-runtime",
    receiver: value(roleValue(operation, "receiver")), property: value(roleValue(operation, "key")),
    getter: value(roleValue(operation, "getter")), setter: value(roleValue(operation, "setter")),
    setName: value(roleValue(operation, operation.operandRoles.includes("setName") ? "setName" : "enumerable")),
  };
  if (operation.kind === "Dyn.Supercallthisrange") return {
    kind: "intrinsic-super-call", intrinsic: "class-runtime",
    functionObject: { kind: "identifier", name: FUNCTION_OBJECT_PARAMETER },
    newTarget: { kind: "identifier", name: NEW_TARGET_PARAMETER },
    arguments: callArguments(operation, value),
  };
  if (operation.kind === "Dyn.SuperCallForwardAllArgs") return {
    kind: "intrinsic-super-forward-all", intrinsic: "class-runtime",
    functionObject: value(roleValue(operation, "functionObject")),
    newTarget: { kind: "identifier", name: NEW_TARGET_PARAMETER },
    argumentsList: { kind: "identifier", name: FORWARDED_ARGUMENTS },
  };
  if (["Dyn.Ldsuperbyname", "Dyn.Ldsuperbyvalue"].includes(operation.kind)) return {
    kind: "intrinsic-super-get", intrinsic: "class-runtime",
    functionObject: { kind: "identifier", name: FUNCTION_OBJECT_PARAMETER },
    receiver: value(roleValue(operation, "receiver")),
    property: operation.kind.endsWith("byvalue") ? value(roleValue(operation, "key")) :
      { kind: "string-literal", value: payloadString(operation) },
  };
  if (["Dyn.Stsuperbyname", "Dyn.Stsuperbyvalue"].includes(operation.kind)) return {
    kind: "intrinsic-super-set", intrinsic: "class-runtime",
    functionObject: { kind: "identifier", name: FUNCTION_OBJECT_PARAMETER },
    receiver: value(roleValue(operation, "receiver")),
    property: operation.kind.endsWith("byvalue") ? value(roleValue(operation, "key")) :
      { kind: "string-literal", value: payloadString(operation) },
    value: value(roleValue(operation, "value")),
  };
  if (operation.kind === "Guard.SuperCorrectCall") {
    const mode = unsignedImmediate(operation, 0, "super-call check mode");
    if (mode !== 0 && mode !== 1)
      throw new Error(`Guard ${operation.operationId} has unsupported super-call check mode ${mode}.`);
    return { kind: "intrinsic-super-correct-call", intrinsic: "class-runtime",
      value: value(roleValue(operation, "value")), mode };
  }
  if (operation.kind === "Binding.LocalModuleLoad") return { kind: "intrinsic-local-module-load",
    intrinsic: "module-runtime", moduleName: requiredModuleName(operation, scope),
    slot: unsignedImmediate(operation, 0, "local module slot") };
  if (operation.kind === "Binding.ModuleStore") return { kind: "intrinsic-local-module-store",
    intrinsic: "module-runtime", moduleName: requiredModuleName(operation, scope),
    slot: unsignedImmediate(operation, 0, "local module slot"), value: value(roleValue(operation, "value")) };
  if (operation.kind === "Binding.ExternalModuleLoad" || operation.kind === "Binding.LazyModuleLoad") return {
    kind: "intrinsic-external-module-load", intrinsic: "module-runtime",
    moduleName: requiredModuleName(operation, scope),
    slot: unsignedImmediate(operation, 0, "external module slot"),
    lazy: operation.kind === "Binding.LazyModuleLoad",
  };
  throw new Error(`Operation ${operation.operationId} (${operation.kind}) is outside recovered expression V1.`);
}

function requiredModuleName(operation: SirOperation, scope: RecoveryScopeV1 | undefined): string {
  if (scope === undefined || scope.moduleName.length === 0)
    throw new Error(`${operation.kind} ${operation.operationId} requires a module recovery scope.`);
  return scope.moduleName;
}

function literalArrayValues(operation: SirOperation, context: RecoveryContextV1 | undefined): readonly RecoveredExpressionV1[] {
  const payload = operation.payload.values.find((item) => item.kind === "literal-array");
  if (payload === undefined || payload.rawEntityKey === null) {
    throw new Error(`Literal buffer ${operation.operationId} has no stable literal-array key.`);
  }
  const entry = context?.literalArrays.find((item) => item.rawEntityKey === payload.rawEntityKey);
  if (entry === undefined) throw new Error(`Literal buffer ${operation.operationId} requires recovery context ${payload.rawEntityKey}.`);
  if (entry.status !== "decoded") throw new Error(`Literal buffer ${operation.operationId} is unavailable: ${entry.reason}.`);
  if (entry.objectProperties !== undefined) throw new Error(`Literal buffer ${operation.operationId} contains object methods and cannot be used as an array.`);
  return entry.values;
}

function immediateFloat(operation: SirOperation): RecoveredExpressionV1 {
  const immediate = operation.immediates[0];
  if (immediate === undefined || immediate.bitWidth !== 64 || !/^-?[0-9]+$/.test(immediate.value)) {
    throw new Error(`Float literal ${operation.operationId} has no 64-bit decimal immediate.`);
  }
  const bytes = new Uint8Array(8); const view = new DataView(bytes.buffer);
  view.setBigUint64(0, BigInt.asUintN(64, BigInt(immediate.value)), false);
  return numeric(view.getFloat64(0, false));
}

function ownIndex(operation: SirOperation): RecoveredExpressionV1 {
  const immediate = operation.immediates.at(-1);
  if (immediate === undefined || !/^[0-9]+$/.test(immediate.value)) {
    throw new Error(`Own-property index ${operation.operationId} has no unsigned decimal immediate.`);
  }
  const index = BigInt(immediate.value);
  if (index > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Own-property index ${operation.operationId} exceeds exact JavaScript Number range.`);
  }
  return numeric(Number(index));
}

function unsignedImmediate(operation: SirOperation, index: number, label: string): number {
  const immediate = operation.immediates[index];
  if (immediate === undefined || !/^[0-9]+$/.test(immediate.value))
    throw new Error(`${operation.kind} ${operation.operationId} has no ${label}.`);
  const value = Number(immediate.value);
  if (!Number.isSafeInteger(value)) throw new Error(`${operation.kind} ${operation.operationId} ${label} is too large.`);
  return value;
}

function callArguments(operation: SirOperation, value: RecoveredValue): readonly RecoveredExpressionV1[] {
  const argumentsByIndex = operation.operandRoles.flatMap((role, operandIndex) => {
    const match = /^argument([0-9]+)$/.exec(role);
    return match === null ? [] : [{ index: Number(match[1]), valueId: operation.operandValueIds[operandIndex]! }];
  }).sort((left, right) => left.index - right.index);
  for (let index = 0; index < argumentsByIndex.length; index++) {
    if (argumentsByIndex[index]?.index !== index) {
      throw new Error(`Call ${operation.operationId} has a non-contiguous argument role inventory.`);
    }
  }
  return argumentsByIndex.map((argument) => value(argument.valueId));
}

function immediateInteger(operation: SirOperation): RecoveredExpressionV1 {
  const immediate = operation.immediates[0];
  if (immediate === undefined || !/^-?[0-9]+$/.test(immediate.value)) {
    throw new Error(`Integer literal ${operation.operationId} has no decimal immediate.`);
  }
  const value = BigInt(immediate.value);
  if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Integer literal ${operation.operationId} exceeds exact JavaScript Number range.`);
  }
  return numeric(Number(value));
}

function constantExpression(operation: SirOperation): RecoveredExpressionV1 {
  const payload = operation.payload.values.find((item) => item.kind === "constant-bits");
  if (payload === undefined) throw new Error(`Constant ${operation.operationId} has no exact bits.`);
  const bits = BigInt(`0x${payload.bitsHex}`);
  if (payload.typeId === 7) return numeric(Number(BigInt.asIntN(32, bits)));
  if (payload.typeId === 8) return numeric(Number(BigInt.asUintN(32, bits)));
  if (payload.typeId === 10) {
    const bytes = new Uint8Array(8); const view = new DataView(bytes.buffer); view.setBigUint64(0, bits, false);
    return numeric(view.getFloat64(0, false));
  }
  throw new Error(`Constant type ${payload.typeId} has no reviewed JavaScript literal mapping.`);
}

function numeric(value: number): RecoveredExpressionV1 {
  if (Number.isNaN(value)) return { kind: "number-property", name: "NaN" };
  if (value === Infinity) return { kind: "number-property", name: "POSITIVE_INFINITY" };
  if (value === -Infinity) return { kind: "number-property", name: "NEGATIVE_INFINITY" };
  return { kind: "numeric-literal", text: Object.is(value, -0) ? "-0" : String(value) };
}

function roleValue(operation: SirOperation, role: string): string {
  const index = operation.operandRoles.indexOf(role);
  if (index < 0) throw new Error(`Operation ${operation.operationId} has no ${role} operand.`);
  return operation.operandValueIds[index]!;
}

function payloadString(operation: SirOperation): string {
  const payload = operation.payload.values.find((item) => item.kind === "string");
  if (payload === undefined) throw new Error(`Operation ${operation.operationId} has no string payload.`);
  return payload.displayText;
}
