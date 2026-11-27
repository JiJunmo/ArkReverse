import * as ts from "typescript";
import type { RecoveredBinaryOperator, RecoveredExpressionV1, RecoveredIntrinsic } from "@arkreverse/recover";

export const CALL_INTRINSIC_HELPER = "__ark_call";
export const APPLY_INTRINSIC_HELPER = "__ark_apply";
export const LOAD_GLOBAL_INTRINSIC_HELPER = "__ark_loadGlobal";
export const CONSTRUCT_INTRINSIC_HELPER = "__ark_construct";
export const DEFINE_OWN_INTRINSIC_HELPER = "__ark_defineOwn";
export const GET_ITERATOR_INTRINSIC_HELPER = "__ark_getIterator";
export const ASSERT_OBJECT_INTRINSIC_HELPER = "__ark_assertObject";
export const LEXICAL_ENVIRONMENT_PARAMETER = "__ark_env";
export const HOLE_INTRINSIC_VALUE = "__ark_hole";
export const PUSH_LEXICAL_ENVIRONMENT_HELPER = "__ark_pushLexicalEnvironment";
export const POP_LEXICAL_ENVIRONMENT_HELPER = "__ark_popLexicalEnvironment";
export const LOAD_LEXICAL_INTRINSIC_HELPER = "__ark_loadLexical";
export const STORE_LEXICAL_INTRINSIC_HELPER = "__ark_storeLexical";
export const DEFINED_LEXICAL_INTRINSIC_HELPER = "__ark_definedLexical";
export const FUNCTION_BODY_REGISTRY = "__ark_functionBodies";
export const CREATE_CLOSURE_INTRINSIC_HELPER = "__ark_createClosure";
export const MODULE_CELL_REGISTRY = "__ark_moduleCells";
export const LOAD_LOCAL_MODULE_INTRINSIC_HELPER = "__ark_loadLocalModule";
export const STORE_LOCAL_MODULE_INTRINSIC_HELPER = "__ark_storeLocalModule";
export const MODULE_IMPORT_REGISTRY = "__ark_moduleImports";
export const EXTERNAL_MODULE_REGISTRY = "__ark_externalModules";
export const LOAD_EXTERNAL_MODULE_INTRINSIC_HELPER = "__ark_loadExternalModule";
export const CREATE_METHOD_INTRINSIC_HELPER = "__ark_createMethod";
export const CREATE_CLASS_INTRINSIC_HELPER = "__ark_createClass";
export const DEFINE_ACCESSOR_INTRINSIC_HELPER = "__ark_defineAccessor";
export const SUPER_CALL_INTRINSIC_HELPER = "__ark_superCall";
export const SUPER_GET_INTRINSIC_HELPER = "__ark_superGet";
export const SUPER_SET_INTRINSIC_HELPER = "__ark_superSet";
export const SUPER_CORRECT_CALL_INTRINSIC_HELPER = "__ark_superCorrectCall";
export const CLASS_OBJECT_REGISTRY = "__ark_classObjects";

export interface ModuleRuntimeImportBinding {
  readonly ownerModuleName: string;
  readonly recordIndex: number;
  readonly moduleRequest: string;
  readonly importedName: string;
  readonly targetModuleName: string | null;
  readonly targetSlot: number | null;
}

export type RecoveredCreationExpression = Extract<RecoveredExpressionV1, {
  readonly kind: "intrinsic-create-closure" | "intrinsic-create-method" | "intrinsic-create-class";
}>;
export interface CreationNodeFactory extends ts.NodeFactory {
  readonly recoveredCreation?: (expression: RecoveredCreationExpression, baseClass?: ts.Expression) => ts.Expression | undefined;
  readonly recoveredEnvironment?: ts.Expression;
  readonly recordRecoveredExpression?: (expression: RecoveredExpressionV1, node: ts.Expression) => void;
}

export function recoveredExpressionToJavaScript(expression: RecoveredExpressionV1,
                                                requiredIntrinsics: Set<RecoveredIntrinsic>,
                                                factory: ts.NodeFactory = ts.factory): ts.Expression {
  const node = emitRecoveredExpression(expression, requiredIntrinsics, factory);
  (factory as CreationNodeFactory).recordRecoveredExpression?.(expression, node);
  return node;
}

function emitRecoveredExpression(expression: RecoveredExpressionV1,
                                 requiredIntrinsics: Set<RecoveredIntrinsic>, factory: ts.NodeFactory): ts.Expression {
  if (expression.kind === "intrinsic-create-closure" || expression.kind === "intrinsic-create-method" || expression.kind === "intrinsic-create-class") {
    const direct = (factory as CreationNodeFactory).recoveredCreation?.(expression,
      expression.kind === 'intrinsic-create-class' ? recoveredExpressionToJavaScript(expression.baseClass, requiredIntrinsics, factory) : undefined);
    if (direct) return direct;
  }
  if (expression.kind === "intrinsic-rest-arguments") {
    requiredIntrinsics.add("rest-arguments");
    return factory.createCallExpression(factory.createIdentifier("__ark_restArgs"), undefined,
      [factory.createIdentifier("__ark_args"), factory.createNumericLiteral(expression.start),
        factory.createArrayLiteralExpression(expression.declaredValues.map(value => recoveredExpressionToJavaScript(value, requiredIntrinsics, factory)))]);
  }
  if (expression.kind === 'intrinsic-import-read') {
    requiredIntrinsics.add('module-runtime');
    return factory.createCallExpression(factory.createIdentifier('__ark_readImport'), undefined, [
    factory.createIdentifier(expression.bindingName), expression.lazy ? factory.createTrue() : factory.createFalse(),
    ...('checkName' in expression ? [expression.checkName === null ? factory.createNull() : factory.createStringLiteral(expression.checkName!)] : []),
  ]);
  }
  if (expression.kind === "intrinsic-rest-array-copy") {
    requiredIntrinsics.add("rest-arguments");
    return factory.createCallExpression(factory.createIdentifier("__ark_copyRestArray"), undefined,
      [recoveredExpressionToJavaScript(expression.source, requiredIntrinsics, factory),
        recoveredExpressionToJavaScript(expression.destination, requiredIntrinsics, factory)]);
  }
  if (expression.kind === "intrinsic-array-spread") {
    requiredIntrinsics.add("rest-arguments");
    return factory.createCallExpression(factory.createIdentifier("__ark_arraySpread"), undefined,
      [recoveredExpressionToJavaScript(expression.destination, requiredIntrinsics, factory),
        recoveredExpressionToJavaScript(expression.index, requiredIntrinsics, factory),
        recoveredExpressionToJavaScript(expression.source, requiredIntrinsics, factory)]);
  }
  if (expression.kind === "intrinsic-dynamic-import") {
    requiredIntrinsics.add("module-runtime");
    return factory.createCallExpression(factory.createIdentifier("__ark_dynamicImport"), undefined, [
      recoveredExpressionToJavaScript(expression.specifier, requiredIntrinsics, factory), factory.createStringLiteral(expression.moduleName)]);
  }
  if (expression.kind === "intrinsic-module-namespace") {
    requiredIntrinsics.add("module-runtime");
    return factory.createCallExpression(factory.createIdentifier("__ark_getModuleNamespace"), undefined,
      [factory.createStringLiteral(expression.moduleName), factory.createStringLiteral(expression.moduleRequest)]);
  }
  if (expression.kind === "intrinsic-object-buffer") {
    requiredIntrinsics.add("class-runtime");
    return factory.createCallExpression(factory.createIdentifier("__ark_objectFromBuffer"), undefined, [
      (factory as CreationNodeFactory).recoveredEnvironment ?? factory.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
      factory.createArrayLiteralExpression(expression.properties.map(property => factory.createObjectLiteralExpression([
        factory.createPropertyAssignment("kind", factory.createStringLiteral(property.kind)),
        factory.createPropertyAssignment("property", recoveredExpressionToJavaScript(property.key, requiredIntrinsics, factory)),
        ...(property.kind === "value"
          ? [factory.createPropertyAssignment("value", recoveredExpressionToJavaScript(property.value, requiredIntrinsics, factory))]
          : property.kind === "accessor" ? [] : [factory.createPropertyAssignment("key", factory.createStringLiteral(property.rawFunctionEntityKey)),
            factory.createPropertyAssignment("name", factory.createStringLiteral(property.name)),
            factory.createPropertyAssignment("length", factory.createNumericLiteral(property.length))]),
      ]))),
    ]);
  }
  if (expression.kind === "intrinsic-super-spread") {
    requiredIntrinsics.add("class-runtime");
    return factory.createCallExpression(factory.createIdentifier("__ark_superSpread"), undefined, [
      recoveredExpressionToJavaScript(expression.functionObject, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.newTarget, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.argumentsList, requiredIntrinsics, factory)]);
  }
  if (expression.kind === "intrinsic-define-field") {
    requiredIntrinsics.add("define-own");
    return factory.createVoidExpression(factory.createCallExpression(factory.createIdentifier(DEFINE_OWN_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.property, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory)]));
  }
  if (expression.kind === "identifier") return factory.createIdentifier(expression.name);
  if (expression.kind === "this") return factory.createThis();
  if (expression.kind === "numeric-literal") {
    if (expression.text.startsWith("-")) return factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken,
      factory.createNumericLiteral(expression.text.slice(1)));
    return factory.createNumericLiteral(expression.text);
  }
  if (expression.kind === "number-property") return factory.createPropertyAccessExpression(
    factory.createIdentifier("Number"), expression.name);
  if (expression.kind === "string-literal") return factory.createStringLiteral(expression.value);
  if (expression.kind === "boolean-literal") return expression.value ? factory.createTrue() : factory.createFalse();
  if (expression.kind === "null-literal") return factory.createNull();
  if (expression.kind === "undefined") return factory.createVoidZero();
  if (expression.kind === "global-object") return factory.createIdentifier("globalThis");
  if (expression.kind === "hole") {
    requiredIntrinsics.add("hole"); return factory.createIdentifier(HOLE_INTRINSIC_VALUE);
  }
  if (expression.kind === "array-literal") return factory.createArrayLiteralExpression(expression.elements.map(
    (element) => recoveredExpressionToJavaScript(element, requiredIntrinsics, factory)));
  if (expression.kind === "object-literal") return factory.createObjectLiteralExpression(expression.properties.map(
    (property) => {
      const key = recoveredExpressionToJavaScript(property.key, requiredIntrinsics, factory);
      const name = (ts.isStringLiteral(key) && key.text !== "__proto__") || ts.isNumericLiteral(key)
        ? key : factory.createComputedPropertyName(key);
      return factory.createPropertyAssignment(name,
        recoveredExpressionToJavaScript(property.value, requiredIntrinsics, factory));
    }));
  if (expression.kind === "binary") return factory.createBinaryExpression(
    recoveredExpressionToJavaScript(expression.left, requiredIntrinsics, factory),
    binaryOperator(expression.operator, factory),
    recoveredExpressionToJavaScript(expression.right, requiredIntrinsics, factory));
  if (expression.kind === "unary") {
    const operand = recoveredExpressionToJavaScript(expression.operand, requiredIntrinsics, factory);
    if (expression.operator === "typeof") return factory.createTypeOfExpression(operand);
    if (expression.operator === "numeric" || expression.operator === "++" || expression.operator === "--") {
      // The bytecode updates the accumulator, never the binding that produced its input.
      // Postfix returns the converted value (including BigInt); prefix returns the update.
      const name = "__ark_numericInput", input = factory.createIdentifier(name);
      const result = expression.operator === "numeric" ? factory.createPostfixUnaryExpression(input, ts.SyntaxKind.PlusPlusToken) :
        factory.createPrefixUnaryExpression(expression.operator === "++" ? ts.SyntaxKind.PlusPlusToken : ts.SyntaxKind.MinusMinusToken, input);
      const convert = factory.createArrowFunction(undefined, undefined,
        [factory.createParameterDeclaration(undefined, undefined, name)], undefined,
        factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), result);
      return factory.createCallExpression(factory.createParenthesizedExpression(convert), undefined, [operand]);
    }
    return factory.createPrefixUnaryExpression(expression.operator === "-" ? ts.SyntaxKind.MinusToken :
      expression.operator === "+" ? ts.SyntaxKind.PlusToken :
      expression.operator === "~" ? ts.SyntaxKind.TildeToken : ts.SyntaxKind.ExclamationToken, operand);
  }
  if (expression.kind === "member") {
    const object = recoveredExpressionToJavaScript(expression.object, requiredIntrinsics, factory);
    const property = recoveredExpressionToJavaScript(expression.property, requiredIntrinsics, factory);
    return ts.isStringLiteral(property) && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(property.text)
      ? factory.createPropertyAccessExpression(object, property.text)
      : factory.createElementAccessExpression(object, property);
  }
  if (expression.kind === "assignment") return factory.createAssignment(
    recoveredExpressionToJavaScript(expression.target, requiredIntrinsics, factory),
    recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory));
  if (expression.kind === "call") return factory.createCallExpression(
    recoveredExpressionToJavaScript(expression.callee, requiredIntrinsics, factory), undefined,
    expression.arguments.map((argument) => recoveredExpressionToJavaScript(argument, requiredIntrinsics, factory)));
  if (expression.kind === "method-call") {
    const receiver = recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory);
    const callee = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expression.property)
      ? factory.createPropertyAccessExpression(receiver, expression.property)
      : factory.createElementAccessExpression(receiver, factory.createStringLiteral(expression.property));
    return factory.createCallExpression(callee, undefined, expression.arguments.map((argument) =>
      recoveredExpressionToJavaScript(argument, requiredIntrinsics, factory)));
  }
  requiredIntrinsics.add(expression.intrinsic);
  if (expression.kind === "intrinsic-load-global") return factory.createCallExpression(
    factory.createIdentifier(LOAD_GLOBAL_INTRINSIC_HELPER), undefined, [factory.createStringLiteral(expression.name)]);
  if (expression.kind === "intrinsic-call") return factory.createCallExpression(
    factory.createIdentifier(CALL_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.callee, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      factory.createArrayLiteralExpression(expression.arguments.map((argument) =>
        recoveredExpressionToJavaScript(argument, requiredIntrinsics, factory))),
    ]);
  if (expression.kind === "intrinsic-apply") return factory.createCallExpression(
    factory.createIdentifier(APPLY_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.callee, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.argumentsList, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-construct") return factory.createCallExpression(
    factory.createIdentifier(CONSTRUCT_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.constructor, requiredIntrinsics, factory),
      factory.createArrayLiteralExpression(expression.arguments.map((argument) =>
        recoveredExpressionToJavaScript(argument, requiredIntrinsics, factory))),
    ]);
  if (expression.kind === "intrinsic-construct-apply") return factory.createCallExpression(
    factory.createIdentifier(CONSTRUCT_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.constructor, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.argumentsList, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-define-own") return factory.createCallExpression(
    factory.createIdentifier(DEFINE_OWN_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.property, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-get-iterator") return factory.createCallExpression(
    factory.createIdentifier(GET_ITERATOR_INTRINSIC_HELPER), undefined,
    [recoveredExpressionToJavaScript(expression.iterable, requiredIntrinsics, factory)]);
  if (expression.kind === "intrinsic-assert-object") return factory.createCallExpression(
    factory.createIdentifier(ASSERT_OBJECT_INTRINSIC_HELPER), undefined,
    [recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory)]);
  if (expression.kind === "intrinsic-lexical-load") return factory.createCallExpression(
    factory.createIdentifier(LOAD_LEXICAL_INTRINSIC_HELPER), undefined, [
      factory.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER), factory.createNumericLiteral(expression.environmentLevel),
      factory.createNumericLiteral(expression.slot)]);
  if (expression.kind === "intrinsic-lexical-store") return factory.createCallExpression(
    factory.createIdentifier(STORE_LEXICAL_INTRINSIC_HELPER), undefined, [
      factory.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER), factory.createNumericLiteral(expression.environmentLevel),
      factory.createNumericLiteral(expression.slot),
      recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory)]);
  if (expression.kind === "intrinsic-defined-lexical") return factory.createCallExpression(
    factory.createIdentifier(DEFINED_LEXICAL_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory),
      expression.name === null ? factory.createNull() : factory.createStringLiteral(expression.name)]);
  if (expression.kind === "intrinsic-create-closure") return factory.createCallExpression(
    factory.createIdentifier(CREATE_CLOSURE_INTRINSIC_HELPER), undefined, [
      factory.createStringLiteral(expression.rawFunctionEntityKey), (factory as CreationNodeFactory).recoveredEnvironment ?? factory.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
      factory.createStringLiteral(expression.name), factory.createNumericLiteral(expression.length)]);
  if (expression.kind === "intrinsic-create-method") return factory.createCallExpression(
    factory.createIdentifier(CREATE_METHOD_INTRINSIC_HELPER), undefined, [
      factory.createStringLiteral(expression.rawFunctionEntityKey), (factory as CreationNodeFactory).recoveredEnvironment ?? factory.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
      factory.createStringLiteral(expression.name), factory.createNumericLiteral(expression.length),
      recoveredExpressionToJavaScript(expression.homeObject, requiredIntrinsics, factory)]);
  if (expression.kind === "intrinsic-create-class") return factory.createCallExpression(
    factory.createIdentifier(CREATE_CLASS_INTRINSIC_HELPER), undefined, [
      factory.createStringLiteral(expression.rawConstructorEntityKey), (factory as CreationNodeFactory).recoveredEnvironment ?? factory.createIdentifier(LEXICAL_ENVIRONMENT_PARAMETER),
      factory.createStringLiteral(expression.name), factory.createNumericLiteral(expression.length),
      recoveredExpressionToJavaScript(expression.baseClass, requiredIntrinsics, factory),
      factory.createArrayLiteralExpression(expression.methods.map((method) => factory.createObjectLiteralExpression([
        factory.createPropertyAssignment("name", factory.createStringLiteral(method.name)),
        factory.createPropertyAssignment("kind", factory.createStringLiteral(method.kind)),
        factory.createPropertyAssignment("key", factory.createStringLiteral(method.rawFunctionEntityKey)),
        factory.createPropertyAssignment("length", factory.createNumericLiteral(method.length)),
        factory.createPropertyAssignment("static", method.static ? factory.createTrue() : factory.createFalse()),
      ]))),
    ]);
  if (expression.kind === "intrinsic-define-accessor") return factory.createCallExpression(
    factory.createIdentifier(DEFINE_ACCESSOR_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.property, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.getter, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.setter, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.setName, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-super-call") return factory.createCallExpression(
    factory.createIdentifier(SUPER_CALL_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.functionObject, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.newTarget, requiredIntrinsics, factory),
      factory.createArrayLiteralExpression(expression.arguments.map((argument) =>
        recoveredExpressionToJavaScript(argument, requiredIntrinsics, factory))),
    ]);
  if (expression.kind === "intrinsic-super-forward-all") return factory.createCallExpression(
    factory.createIdentifier(SUPER_CALL_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.functionObject, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.newTarget, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.argumentsList, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-super-get") return factory.createCallExpression(
    factory.createIdentifier(SUPER_GET_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.functionObject, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.property, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-super-set") return factory.createCallExpression(
    factory.createIdentifier(SUPER_SET_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.functionObject, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.receiver, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.property, requiredIntrinsics, factory),
      recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory),
    ]);
  if (expression.kind === "intrinsic-super-correct-call") return factory.createCallExpression(
    factory.createIdentifier(SUPER_CORRECT_CALL_INTRINSIC_HELPER), undefined, [
      recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory),
      factory.createNumericLiteral(expression.mode),
    ]);
  if (expression.kind === "intrinsic-local-module-load") return factory.createCallExpression(
    factory.createIdentifier(LOAD_LOCAL_MODULE_INTRINSIC_HELPER), undefined,
    [factory.createStringLiteral(expression.moduleName), factory.createNumericLiteral(expression.slot)]);
  if (expression.kind === "intrinsic-external-module-load") return factory.createCallExpression(
    factory.createIdentifier(LOAD_EXTERNAL_MODULE_INTRINSIC_HELPER), undefined,
    [factory.createStringLiteral(expression.moduleName), factory.createNumericLiteral(expression.slot),
      expression.lazy ? factory.createTrue() : factory.createFalse()]);
  return factory.createCallExpression(factory.createIdentifier(STORE_LOCAL_MODULE_INTRINSIC_HELPER), undefined, [
    factory.createStringLiteral(expression.moduleName), factory.createNumericLiteral(expression.slot),
    recoveredExpressionToJavaScript(expression.value, requiredIntrinsics, factory)]);
}

export function createLexicalRuntimeHelpers(): readonly ts.Statement[] {
  const parse = (source: string): readonly ts.Statement[] => ts.createSourceFile("lexical-runtime.js", source,
    ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements;
  return parse(`
const ${HOLE_INTRINSIC_VALUE} = Symbol("Ark lexical hole");
const ${PUSH_LEXICAL_ENVIRONMENT_HELPER} = (parent, size) => ({ parent, slots: Array(size).fill(${HOLE_INTRINSIC_VALUE}) });
const ${POP_LEXICAL_ENVIRONMENT_HELPER} = env => {
  if (env === null || typeof env !== "object") throw new TypeError("Missing lexical environment");
  return env.parent;
};
const __ark_lexicalFrame = (env, level) => {
  let frame = env;
  for (let index = 0; index < level; index++) {
    if (frame === null || typeof frame !== "object") throw new TypeError("Missing lexical environment");
    frame = frame.parent;
  }
  if (frame === null || typeof frame !== "object") throw new TypeError("Missing lexical environment");
  return frame;
};
const ${LOAD_LEXICAL_INTRINSIC_HELPER} = (env, level, slot) => {
  const frame = __ark_lexicalFrame(env, level);
  if (!Number.isSafeInteger(slot) || slot < 0 || slot >= frame.slots.length) throw new RangeError("Invalid lexical slot");
  return frame.slots[slot];
};
const ${STORE_LEXICAL_INTRINSIC_HELPER} = (env, level, slot, value) => {
  const frame = __ark_lexicalFrame(env, level);
  if (!Number.isSafeInteger(slot) || slot < 0 || slot >= frame.slots.length) throw new RangeError("Invalid lexical slot");
  frame.slots[slot] = value;
  return value;
};
const ${DEFINED_LEXICAL_INTRINSIC_HELPER} = (value, name) => {
  if (value === ${HOLE_INTRINSIC_VALUE}) throw new ReferenceError((name ?? "binding") + " is not defined");
  return value;
};
`);
}

export function createClosureRuntimeHelpers(): readonly ts.Statement[] {
  const source = `
const ${FUNCTION_BODY_REGISTRY} = Object.create(null);
const ${CREATE_CLOSURE_INTRINSIC_HELPER} = (key, env, name, length) => {
  const body = ${FUNCTION_BODY_REGISTRY}[key];
  if (typeof body !== "function") throw new TypeError("Missing recovered function body: " + key);
  const closure = function (...args) { return Reflect.apply(body, undefined, [env, closure, new.target, this, ...args]); };
  Object.defineProperty(closure, "name", { value: name, configurable: true });
  Object.defineProperty(closure, "length", { value: length, configurable: true });
  return closure;
};
`;
  return ts.createSourceFile("closure-runtime.js", source, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements;
}

export function createClassRuntimeHelpers(): readonly ts.Statement[] {
  const source = `
const ${CLASS_OBJECT_REGISTRY} = new WeakSet();
const __ark_classConstructors = new WeakSet();
const __ark_homeObjects = new WeakMap();
const __ark_nativeMethods = new WeakMap();
const __ark_nativeDescriptor = Object.getOwnPropertyDescriptor;
const __ark_nativeHomeSet = Function.prototype.call.bind(WeakMap.prototype.set);
const __ark_nativeHomeGet = Function.prototype.call.bind(WeakMap.prototype.get);
const __ark_nativeClassAdd = Function.prototype.call.bind(WeakSet.prototype.add);
const __ark_nativeMethod = (constructor, key) => __ark_nativeHomeGet(__ark_nativeMethods, constructor)[key];
const __ark_registerNativeClass = (constructor, methods) => {
  const originals = { __proto__: null };
  for (let i = 0; i < methods.length; i++) {
    const metadata = methods[i], home = metadata[3] ? constructor : constructor.prototype;
    const descriptor = __ark_nativeDescriptor(home, metadata[1]);
    const method = metadata[2] === "getter" ? descriptor.get : metadata[2] === "setter" ? descriptor.set : descriptor.value;
    if (typeof method === "function") {
      originals[metadata[0]] = method;
      __ark_nativeHomeSet(__ark_homeObjects, method, home);
    }
  }
  __ark_nativeHomeSet(__ark_nativeMethods, constructor, originals);
  __ark_nativeHomeSet(__ark_homeObjects, constructor, constructor.prototype);
  __ark_nativeClassAdd(${CLASS_OBJECT_REGISTRY}, constructor); __ark_nativeClassAdd(${CLASS_OBJECT_REGISTRY}, constructor.prototype);
  __ark_nativeClassAdd(__ark_classConstructors, constructor);
  return constructor;
};
const __ark_setFunctionName = (fn, name) => {
  Object.defineProperty(fn, "name", { value: name, configurable: true });
  return fn;
};
const ${CREATE_METHOD_INTRINSIC_HELPER} = (key, env, name, length, homeObject) => {
  const body = ${FUNCTION_BODY_REGISTRY}[key];
  if (typeof body !== "function") throw new TypeError("Missing recovered method body: " + key);
  const method = { invoke(...args) {
    return Reflect.apply(body, undefined, [env, method, undefined, this, ...args]);
  } }.invoke;
  __ark_setFunctionName(method, name);
  Object.defineProperty(method, "length", { value: length, configurable: true });
  __ark_homeObjects.set(method, homeObject);
  return method;
};
const __ark_objectFromBuffer = (env, properties) => {
  const object = {};
  for (const metadata of properties) {
    if (metadata.kind === "value") {
      Object.defineProperty(object, metadata.property, { value: metadata.value,
        writable: true, enumerable: true, configurable: true });
      continue;
    }
    if (metadata.kind === "accessor") {
      Object.defineProperty(object, metadata.property, { get: undefined, set: undefined,
        enumerable: true, configurable: true });
      continue;
    }
    const prefix = metadata.kind === "getter" ? "get " : metadata.kind === "setter" ? "set " : "";
    const method = ${CREATE_METHOD_INTRINSIC_HELPER}(metadata.key, env, prefix + metadata.name,
      metadata.length, object);
    if (metadata.kind === "method") {
      Object.defineProperty(object, metadata.property, { value: method,
        writable: true, enumerable: true, configurable: true });
    } else {
      const previous = Object.getOwnPropertyDescriptor(object, metadata.property);
      const descriptor = { enumerable: true, configurable: true };
      descriptor.get = metadata.kind === "getter" ? method : previous?.get;
      descriptor.set = metadata.kind === "setter" ? method : previous?.set;
      Object.defineProperty(object, metadata.property, descriptor);
    }
  }
  return object;
};
const ${DEFINE_ACCESSOR_INTRINSIC_HELPER} = (receiver, property, getter, setter, setName) => {
  const key = typeof property === "symbol" ? property : String(property);
  if (__ark_classConstructors.has(receiver) && key === "prototype") {
    throw new TypeError("A static class accessor cannot be named prototype");
  }
  if (setName) {
    if (getter !== undefined) __ark_setFunctionName(getter, "get " + String(key));
    if (setter !== undefined) __ark_setFunctionName(setter, "set " + String(key));
  }
  Object.defineProperty(receiver, key, {
    ...(getter === undefined ? {} : { get: getter }), ...(setter === undefined ? {} : { set: setter }),
    enumerable: !${CLASS_OBJECT_REGISTRY}.has(receiver), configurable: true });
  return receiver;
};
const ${CREATE_CLASS_INTRINSIC_HELPER} = (key, env, name, length, baseClass, methods) => {
  const body = ${FUNCTION_BODY_REGISTRY}[key];
  if (typeof body !== "function") throw new TypeError("Missing recovered class constructor body: " + key);
  const noExtends = baseClass === ${HOLE_INTRINSIC_VALUE};
  if (!noExtends && baseClass !== null && typeof baseClass !== "function") {
    throw new TypeError("Class extends value is not a constructor or null");
  }
  const constructor = function (...args) {
    if (new.target === undefined) throw new TypeError("Class constructor cannot be invoked without new");
    const initialThis = noExtends ? this : undefined;
    const result = Reflect.apply(body, undefined, [env, constructor, new.target, initialThis, ...args]);
    if (result !== null && (typeof result === "object" || typeof result === "function")) return result;
    if (!noExtends) throw new ReferenceError("Derived constructor did not initialize this");
    return this;
  };
  __ark_setFunctionName(constructor, name);
  Object.defineProperty(constructor, "length", { value: length, configurable: true });
  Object.setPrototypeOf(constructor, typeof baseClass === "function" ? baseClass : Function.prototype);
  const parentPrototype = noExtends ? Object.prototype : baseClass === null ? null : baseClass.prototype;
  const prototype = Object.create(parentPrototype);
  Object.defineProperty(prototype, "constructor", { value: constructor, writable: true, configurable: true });
  Object.defineProperty(constructor, "prototype", { value: prototype, writable: false });
  ${CLASS_OBJECT_REGISTRY}.add(constructor); ${CLASS_OBJECT_REGISTRY}.add(prototype);
  __ark_classConstructors.add(constructor);
  for (const metadata of methods) {
    const homeObject = metadata.static ? constructor : prototype;
    const method = ${CREATE_METHOD_INTRINSIC_HELPER}(metadata.key, env, metadata.name, metadata.length, homeObject);
    if (metadata.kind === "method") {
      Object.defineProperty(homeObject, metadata.name, { value: method, writable: true,
        enumerable: false, configurable: true });
    } else {
      const current = Object.getOwnPropertyDescriptor(homeObject, metadata.name);
      Object.defineProperty(homeObject, metadata.name, {
        get: metadata.kind === "getter" ? method : current?.get,
        set: metadata.kind === "setter" ? method : current?.set,
        enumerable: false, configurable: true,
      });
    }
  }
  return constructor;
};
const ${SUPER_CALL_INTRINSIC_HELPER} = (functionObject, newTarget, args) => {
  const superConstructor = Object.getPrototypeOf(functionObject);
  return Reflect.construct(superConstructor, args, newTarget);
};
const __ark_superSpread = (functionObject, newTarget, args) => {
  const superConstructor = Object.getPrototypeOf(functionObject);
  if (typeof superConstructor !== "function") throw new TypeError("Super constructor is not a function");
  // Obtain the superclass before invoking the user-observable array iterator.
  // Reflect.construct consumes an array-like; the bytecode consumes the iterator.
  const values = [...args];
  return Reflect.construct(superConstructor, values, newTarget);
};
const __ark_superBase = functionObject => {
  const homeObject = __ark_homeObjects.get(functionObject);
  if (homeObject === undefined) throw new TypeError("Missing method home object");
  return Object.getPrototypeOf(homeObject);
};
const ${SUPER_GET_INTRINSIC_HELPER} = (functionObject, receiver, property) =>
  Reflect.get(__ark_superBase(functionObject), property, receiver);
const ${SUPER_SET_INTRINSIC_HELPER} = (functionObject, receiver, property, value) => {
  if (!Reflect.set(__ark_superBase(functionObject), property, value, receiver)) {
    throw new TypeError("Cannot assign to super property " + String(property));
  }
  return value;
};
const ${SUPER_CORRECT_CALL_INTRINSIC_HELPER} = (value, mode) => {
  const uninitialized = value === undefined || value === ${HOLE_INTRINSIC_VALUE};
  if (mode === 0 && uninitialized) throw new ReferenceError("sub-class must call super before use 'this'");
  if (mode === 1 && !uninitialized) throw new ReferenceError("super() forbidden re-bind 'this'");
  if (mode !== 0 && mode !== 1) throw new RangeError("Invalid super-call check mode");
  return true;
};
`;
  return ts.createSourceFile("class-runtime.js", source, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements;
}

export function createModuleRuntimeHelpers(bindings: readonly ModuleRuntimeImportBinding[] = []): readonly ts.Statement[] {
  const table: Record<string, Array<Omit<ModuleRuntimeImportBinding, "ownerModuleName" | "recordIndex"> | null>> = {};
  for (const binding of bindings) {
    const slots = table[binding.ownerModuleName] ??= [];
    slots[binding.recordIndex] = { moduleRequest: binding.moduleRequest, importedName: binding.importedName,
      targetModuleName: binding.targetModuleName, targetSlot: binding.targetSlot };
  }
  const source = `
const ${MODULE_CELL_REGISTRY} = Object.create(null);
const ${MODULE_IMPORT_REGISTRY} = Object.assign(Object.create(null), ${JSON.stringify(table)});
const ${EXTERNAL_MODULE_REGISTRY} = Object.create(null);
// Runtime dependencies are explicit. No host-relative import or fabricated namespace.
const __ark_moduleNamespaces = Object.create(null);
const __ark_getModuleNamespace = (owner, request) => {
  const scoped = __ark_moduleNamespaces[owner];
  if (scoped && Object.prototype.hasOwnProperty.call(scoped, request)) return scoped[request];
  if (Object.prototype.hasOwnProperty.call(${EXTERNAL_MODULE_REGISTRY}, request)) return ${EXTERNAL_MODULE_REGISTRY}[request];
  throw new ReferenceError("Module namespace is not supplied for " + owner + ":" + request);
};
const __ark_dynamicImport = (specifier, owner) => Promise.resolve().then(() => {
  const request = \`\${specifier}\`;
  if (typeof globalThis.__ark_importModule !== "function")
    throw new ReferenceError("Dynamic module loader is not supplied for " + owner);
  return globalThis.__ark_importModule(request, owner);
});
const __ark_localModuleSlots = moduleName => ${MODULE_CELL_REGISTRY}[moduleName] ??= [];
const ${LOAD_LOCAL_MODULE_INTRINSIC_HELPER} = (moduleName, slot) => {
  const slots = __ark_localModuleSlots(moduleName);
  return Object.prototype.hasOwnProperty.call(slots, slot) ? slots[slot] : ${HOLE_INTRINSIC_VALUE};
};
const ${STORE_LOCAL_MODULE_INTRINSIC_HELPER} = (moduleName, slot, value) => {
  __ark_localModuleSlots(moduleName)[slot] = value;
  return value;
};
const ${LOAD_EXTERNAL_MODULE_INTRINSIC_HELPER} = (moduleName, slot, lazy) => {
  const binding = ${MODULE_IMPORT_REGISTRY}[moduleName]?.[slot];
  if (binding == null) throw new RangeError("Unknown external module slot " + moduleName + ":" + slot);
  if (binding.targetModuleName !== null && binding.targetSlot !== null) {
    return ${LOAD_LOCAL_MODULE_INTRINSIC_HELPER}(binding.targetModuleName, binding.targetSlot);
  }
  let namespace = ${EXTERNAL_MODULE_REGISTRY}[binding.moduleRequest];
  if (lazy && typeof namespace === "function") {
    namespace = namespace();
    ${EXTERNAL_MODULE_REGISTRY}[binding.moduleRequest] = namespace;
  }
  if (namespace == null) return ${HOLE_INTRINSIC_VALUE};
  return binding.importedName === "*" ? namespace : namespace[binding.importedName];
};
`;
  return ts.createSourceFile("module-runtime.js", source, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements;
}

export function createRestArgumentsHelpers(): readonly ts.Statement[] {
  const source = `
const __ark_restArgs = (actual, start, declared) => {
  const result = [];
  for (let i = start; i < actual.length; i++) Object.defineProperty(result, i - start, {
    value: i - start < declared.length ? declared[i - start] : actual[i],
    writable: true, enumerable: true, configurable: true
  });
  return result;
};
// Only emitted for a proven unobserved rest array and a fresh empty destination.
const __ark_copyRestArray = (source, destination) => {
  for (let i = 0; i < source.length; i++) Object.defineProperty(destination, i, {
    value: source[i], writable: true, enumerable: true, configurable: true
  });
  return source.length;
};
const __ark_arraySpread = (destination, index, source) => {
  let i = index;
  for (const item of source) Object.defineProperty(destination, i++, {
    value: item, writable: true, enumerable: true, configurable: true
  });
  return i;
};`;
  return ts.createSourceFile("rest-arguments.js", source, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS).statements;
}

export function createCallIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const callee = factory.createIdentifier("callee"); const receiver = factory.createIdentifier("receiver");
  const args = factory.createIdentifier("args");
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(CALL_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [
        factory.createParameterDeclaration(undefined, undefined, callee),
        factory.createParameterDeclaration(undefined, undefined, receiver),
        factory.createParameterDeclaration(undefined, undefined, args),
      ], undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      factory.createCallExpression(factory.createPropertyAccessExpression(factory.createIdentifier("Reflect"), "apply"),
        undefined, [callee, receiver, args]))),
  ], ts.NodeFlags.Const));
}

export function createApplyIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const callee = factory.createIdentifier("callee"); const receiver = factory.createIdentifier("receiver");
  const args = factory.createIdentifier("args");
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(APPLY_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [
        factory.createParameterDeclaration(undefined, undefined, callee),
        factory.createParameterDeclaration(undefined, undefined, receiver),
        factory.createParameterDeclaration(undefined, undefined, args),
      ], undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      factory.createCallExpression(factory.createPropertyAccessExpression(factory.createIdentifier("Reflect"), "apply"),
        undefined, [callee, receiver, args]))),
  ], ts.NodeFlags.Const));
}

export function createLoadGlobalIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const name = factory.createIdentifier("name"); const global = factory.createIdentifier("globalThis");
  const present = factory.createBinaryExpression(name, factory.createToken(ts.SyntaxKind.InKeyword), global);
  const read = factory.createElementAccessExpression(global, name);
  const message = factory.createBinaryExpression(name, factory.createToken(ts.SyntaxKind.PlusToken),
    factory.createStringLiteral(" is not defined"));
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(LOAD_GLOBAL_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [factory.createParameterDeclaration(undefined, undefined, name)],
        undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), factory.createBlock([
          factory.createIfStatement(present, factory.createBlock([factory.createReturnStatement(read)], true)),
          factory.createThrowStatement(factory.createNewExpression(factory.createIdentifier("ReferenceError"), undefined,
            [message])),
        ], true))),
  ], ts.NodeFlags.Const));
}

export function createConstructIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const constructor = factory.createIdentifier("constructor"); const args = factory.createIdentifier("args");
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(CONSTRUCT_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [
        factory.createParameterDeclaration(undefined, undefined, constructor),
        factory.createParameterDeclaration(undefined, undefined, args),
      ], undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      factory.createCallExpression(factory.createPropertyAccessExpression(factory.createIdentifier("Reflect"), "construct"),
        undefined, [constructor, args, constructor]))),
  ], ts.NodeFlags.Const));
}

export function createDefineOwnIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const receiver = factory.createIdentifier("receiver"); const property = factory.createIdentifier("property");
  const value = factory.createIdentifier("value");
  const descriptor = factory.createObjectLiteralExpression([
    factory.createShorthandPropertyAssignment(value),
    factory.createPropertyAssignment("writable", factory.createTrue()),
    factory.createPropertyAssignment("enumerable", factory.createTrue()),
    factory.createPropertyAssignment("configurable", factory.createTrue()),
  ], false);
  const defined = factory.createCallExpression(
    factory.createPropertyAccessExpression(factory.createIdentifier("Reflect"), "defineProperty"), undefined,
    [receiver, property, descriptor]);
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(DEFINE_OWN_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [
        factory.createParameterDeclaration(undefined, undefined, receiver),
        factory.createParameterDeclaration(undefined, undefined, property),
        factory.createParameterDeclaration(undefined, undefined, value),
      ], undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), factory.createBlock([
        factory.createIfStatement(factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, defined),
          factory.createBlock([factory.createThrowStatement(factory.createNewExpression(
            factory.createIdentifier("TypeError"), undefined, [factory.createStringLiteral("Cannot define property")]))], true)),
        factory.createReturnStatement(value),
      ], true))),
  ], ts.NodeFlags.Const));
}

export function createGetIteratorIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const iterable = factory.createIdentifier("iterable"); const iterator = factory.createIdentifier("iterator");
  const method = factory.createElementAccessExpression(iterable,
    factory.createPropertyAccessExpression(factory.createIdentifier("Symbol"), "iterator"));
  const call = factory.createCallExpression(factory.createPropertyAccessExpression(factory.createIdentifier("Reflect"), "apply"),
    undefined, [method, iterable, factory.createArrayLiteralExpression()]);
  const assert = factory.createCallExpression(factory.createIdentifier(ASSERT_OBJECT_INTRINSIC_HELPER), undefined, [iterator]);
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(GET_ITERATOR_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [factory.createParameterDeclaration(undefined, undefined, iterable)],
        undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), factory.createBlock([
          factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
            factory.createVariableDeclaration(iterator, undefined, undefined, call)], ts.NodeFlags.Const)),
          factory.createReturnStatement(assert),
        ], true))),
  ], ts.NodeFlags.Const));
}

export function createAssertObjectIntrinsicHelper(factory: ts.NodeFactory = ts.factory): ts.VariableStatement {
  const value = factory.createIdentifier("value");
  const notNull = factory.createBinaryExpression(value, factory.createToken(ts.SyntaxKind.ExclamationEqualsEqualsToken),
    factory.createNull());
  const type = factory.createTypeOfExpression(value);
  const object = factory.createBinaryExpression(type, factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
    factory.createStringLiteral("object"));
  const fn = factory.createBinaryExpression(type, factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
    factory.createStringLiteral("function"));
  const valid = factory.createBinaryExpression(notNull, factory.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
    factory.createParenthesizedExpression(factory.createBinaryExpression(object,
      factory.createToken(ts.SyntaxKind.BarBarToken), fn)));
  return factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(ASSERT_OBJECT_INTRINSIC_HELPER, undefined, undefined,
      factory.createArrowFunction(undefined, undefined, [factory.createParameterDeclaration(undefined, undefined, value)],
        undefined, factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), factory.createBlock([
          factory.createIfStatement(factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken,
            factory.createParenthesizedExpression(valid)), factory.createBlock([factory.createThrowStatement(
              factory.createNewExpression(factory.createIdentifier("TypeError"), undefined,
                [factory.createStringLiteral("Iterator result is not an object")]))], true)),
          factory.createReturnStatement(value),
        ], true))),
  ], ts.NodeFlags.Const));
}

function binaryOperator(operator: RecoveredBinaryOperator, factory: ts.NodeFactory): ts.BinaryOperatorToken {
  if (operator === "+") return factory.createToken(ts.SyntaxKind.PlusToken);
  if (operator === "-") return factory.createToken(ts.SyntaxKind.MinusToken);
  if (operator === "*") return factory.createToken(ts.SyntaxKind.AsteriskToken);
  if (operator === "/") return factory.createToken(ts.SyntaxKind.SlashToken);
  if (operator === "%") return factory.createToken(ts.SyntaxKind.PercentToken);
  if (operator === "**") return factory.createToken(ts.SyntaxKind.AsteriskAsteriskToken);
  if (operator === "<") return factory.createToken(ts.SyntaxKind.LessThanToken);
  if (operator === "<=") return factory.createToken(ts.SyntaxKind.LessThanEqualsToken);
  if (operator === ">") return factory.createToken(ts.SyntaxKind.GreaterThanToken);
  if (operator === ">=") return factory.createToken(ts.SyntaxKind.GreaterThanEqualsToken);
  if (operator === "==") return factory.createToken(ts.SyntaxKind.EqualsEqualsToken);
  if (operator === "!=") return factory.createToken(ts.SyntaxKind.ExclamationEqualsToken);
  if (operator === "===") return factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken);
  if (operator === "!==") return factory.createToken(ts.SyntaxKind.ExclamationEqualsEqualsToken);
  if (operator === "in") return factory.createToken(ts.SyntaxKind.InKeyword);
  if (operator === "&") return factory.createToken(ts.SyntaxKind.AmpersandToken);
  if (operator === "|") return factory.createToken(ts.SyntaxKind.BarToken);
  if (operator === "^") return factory.createToken(ts.SyntaxKind.CaretToken);
  if (operator === "<<") return factory.createToken(ts.SyntaxKind.LessThanLessThanToken);
  if (operator === ">>") return factory.createToken(ts.SyntaxKind.GreaterThanGreaterThanToken);
  if (operator === ">>>") return factory.createToken(ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken);
  return factory.createToken(ts.SyntaxKind.InstanceOfKeyword);
}

/** One executable definition shared by readable generation and runtime tests. */
export function createImportReadRuntimeHelper(): ts.FunctionDeclaration {
  const f = ts.factory;
  const property = (object: string, name: string) => f.createPropertyAccessExpression(f.createIdentifier(object), name);
  return f.createFunctionDeclaration(undefined, undefined, '__ark_readImport', undefined,
    ['binding', 'lazy', 'checkName'].map(name => f.createParameterDeclaration(undefined, undefined, name)), undefined, f.createBlock([
      f.createVariableStatement(undefined, f.createVariableDeclarationList([f.createVariableDeclaration('value', undefined, undefined,
        f.createCallExpression(f.createIdentifier('__ark_loadExternalModule'), undefined, [property('binding','owner'), property('binding','slot'), f.createIdentifier('lazy')]))], ts.NodeFlags.Const)),
      f.createReturnStatement(f.createConditionalExpression(f.createBinaryExpression(property('arguments','length'), ts.SyntaxKind.GreaterThanToken, f.createNumericLiteral(2)), undefined,
        f.createCallExpression(f.createIdentifier('__ark_definedLexical'), undefined, [f.createIdentifier('value'), f.createIdentifier('checkName')]), undefined, f.createIdentifier('value'))),
    ], true));
}
