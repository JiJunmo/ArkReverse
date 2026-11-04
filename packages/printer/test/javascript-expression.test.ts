import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";
import { recoverOperationExpressionV1, type RecoveredExpressionV1, type RecoveredIntrinsic } from "@arkreverse/recover";
import type { SirOperation } from "@arkreverse/sir";
import { createApplyIntrinsicHelper, createCallIntrinsicHelper, createConstructIntrinsicHelper,
  createAssertObjectIntrinsicHelper, createClassRuntimeHelpers, createClosureRuntimeHelpers, createDefineOwnIntrinsicHelper,
  createGetIteratorIntrinsicHelper, createLexicalRuntimeHelpers, createLoadGlobalIntrinsicHelper,
  createModuleRuntimeHelpers, recoveredExpressionToJavaScript
} from "../src/javascript-expression.js";

const member = (property: string): RecoveredExpressionV1 => ({ kind: "member",
  object: { kind: "identifier", name: "source" }, property: { kind: "string-literal", value: property } });

test("bitwise recovery preserves signedness, operand roles, coercion order and BigInt exceptions", () => {
  const kinds = new Map([
    ["Dyn.BitAnd", "&"], ["Dyn.BitOr", "|"], ["Dyn.BitXor", "^"],
    ["Dyn.ShiftLeft", "<<"], ["Dyn.ShiftRightSigned", ">>"], ["Dyn.ShiftRight", ">>>"],
  ]);
  for (const [kind, operator] of kinds) {
    // Deliberately reversed storage order: semantics follow roles, including graph input order.
    const operation = { kind, operationId: kind, operandRoles: ["right", "left"], operandValueIds: ["b", "a"] } as unknown as SirOperation;
    const expression = recoverOperationExpressionV1(operation, name => ({ kind: "identifier", name }));
    const rendered = recoveredExpressionToJavaScript(expression, new Set());
    const text = ts.createPrinter().printNode(ts.EmitHint.Expression, rendered,
      ts.createSourceFile("bits.js", "", ts.ScriptTarget.ES2022));
    const expected = (a: unknown, b: unknown) => runInNewContext(`a ${operator} b`, { a, b });
    for (const [a, b] of [[-1, 1], [2147483648, 33], [NaN, -1], [1n, 2n], [1n, 1]]) {
      let value: unknown, failed = false;
      try { value = expected(a, b); } catch { failed = true; }
      if (failed) assert.throws(() => runInNewContext(text, { a, b }), /TypeError|BigInt/);
      else assert.equal(runInNewContext(text, { a, b }), value);
    }
    const order: string[] = [];
    runInNewContext(text, { a: { valueOf() { order.push("left"); return -1; } }, b: { valueOf() { order.push("right"); return 2; } } });
    assert.deepEqual(order, ["left", "right"]);
  }
});

test("super forwarding keeps actual argument count and new.target, including parent replacement and exceptions", () => {
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-super-forward-all", intrinsic: "class-runtime",
    functionObject: { kind: "identifier", name: "__ark_funcObj" }, newTarget: { kind: "identifier", name: "__ark_newTarget" },
    argumentsList: { kind: "identifier", name: "__ark_args" } }, new Set());
  const call = ts.createPrinter().printNode(ts.EmitHint.Expression, expression, ts.createSourceFile("forward.js", "", ts.ScriptTarget.ES2022));
  const helpers = ts.createPrinter().printList(ts.ListFormat.MultiLine, ts.factory.createNodeArray(createClassRuntimeHelpers()),
    ts.createSourceFile("helpers.js", "", ts.ScriptTarget.ES2022));
  const forward = runInNewContext(`${helpers}\n(function body(env, __ark_funcObj, __ark_newTarget, initialThis, declaredArg) {
    const __ark_args = Array.prototype.slice.call(arguments, 4);
    return ${call};
  })`);
  function Parent(this: any, ...args: unknown[]) { this.args = args; this.target = new.target; }
  function Child() {} Object.setPrototypeOf(Child, Parent); Child.prototype = Object.create(Parent.prototype);
  function Grandchild() {} Grandchild.prototype = Object.create(Child.prototype);
  for (const args of [[], [undefined], [1, 2, 3]]) {
    const instance = forward(null, Child, Grandchild, undefined, ...args);
    assert.deepEqual(instance.args, args);
    assert.equal(instance.target, Grandchild);
    assert.equal(Object.getPrototypeOf(instance), Grandchild.prototype);
  }
  const replacement = {}; Object.setPrototypeOf(Child, function() { return replacement; });
  assert.equal(forward(null, Child, Child, undefined, 1), replacement);
  const marker = new Error("parent"); Object.setPrototypeOf(Child, function() { throw marker; });
  assert.throws(() => forward(null, Child, Child, undefined), error => error === marker);
});

test("call intrinsic preserves callee, receiver, argument order and ignores an overridden call property", () => {
  const required = new Set<RecoveredIntrinsic>();
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-call", intrinsic: "call",
    callee: member("callee"), receiver: member("receiver"), arguments: [member("argument")] }, required);
  const statements = [createCallIntrinsicHelper(), ts.factory.createExpressionStatement(expression)];
  const file = ts.factory.updateSourceFile(ts.createSourceFile("call.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), statements);
  const text = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(file);
  const order: string[] = []; const receiver = { value: 40 };
  const callee = function(this: typeof receiver, argument: number): number { return this.value + argument; };
  Object.defineProperty(callee, "call", { value: () => { throw new Error("overridden call must not run"); } });
  const source = Object.defineProperties({}, {
    callee: { get: () => { order.push("callee"); return callee; } },
    receiver: { get: () => { order.push("receiver"); return receiver; } },
    argument: { get: () => { order.push("argument"); return 2; } },
  });
  assert.equal(runInNewContext(text, { source, Reflect }), 42);
  assert.deepEqual(order, ["callee", "receiver", "argument"]);
  assert.deepEqual([...required], ["call"]);
});

test("call intrinsic propagates the original exception", () => {
  const required = new Set<RecoveredIntrinsic>(); const marker = new Error("marker");
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-call", intrinsic: "call",
    callee: { kind: "identifier", name: "callee" }, receiver: { kind: "undefined" }, arguments: [] }, required);
  const file = ts.factory.updateSourceFile(ts.createSourceFile("throw.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), [createCallIntrinsicHelper(), ts.factory.createExpressionStatement(expression)]);
  const text = ts.createPrinter().printFile(file);
  assert.throws(() => runInNewContext(text, { callee: () => { throw marker; }, Reflect }), (error) => error === marker);
});

test("apply intrinsic passes an existing iterable argument list without nesting it", () => {
  const required = new Set<RecoveredIntrinsic>();
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-apply", intrinsic: "apply",
    callee: { kind: "identifier", name: "callee" }, receiver: { kind: "identifier", name: "receiver" },
    argumentsList: { kind: "identifier", name: "args" } }, required);
  const file = ts.factory.updateSourceFile(ts.createSourceFile("apply.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), [createApplyIntrinsicHelper(), ts.factory.createExpressionStatement(expression)]);
  const text = ts.createPrinter().printFile(file); const receiver = { base: 10 };
  const result = runInNewContext(text, { receiver, args: [1, 2], Reflect,
    callee(this: typeof receiver, left: number, right: number) { return this.base + left + right; } });
  assert.equal(result, 13); assert.deepEqual([...required], ["apply"]);
});

test("global-load intrinsic reads the global object and throws for a missing binding", () => {
  const required = new Set<RecoveredIntrinsic>();
  const present = recoveredExpressionToJavaScript({ kind: "intrinsic-load-global", intrinsic: "load-global",
    name: "present" }, required);
  const missing = recoveredExpressionToJavaScript({ kind: "intrinsic-load-global", intrinsic: "load-global",
    name: "missing" }, required);
  const print = (expression: ts.Expression) => ts.createPrinter().printFile(ts.factory.updateSourceFile(
    ts.createSourceFile("global.js", "", ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS),
    [createLoadGlobalIntrinsicHelper(), ts.factory.createExpressionStatement(expression)]));
  assert.equal(runInNewContext(print(present), { present: 42 }), 42);
  assert.throws(() => runInNewContext(print(missing)), /missing is not defined/);
  assert.deepEqual([...required], ["load-global"]);
});

test("construct intrinsic preserves argument order, prototype and constructor return behavior", () => {
  const required = new Set<RecoveredIntrinsic>(); const order: string[] = [];
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-construct", intrinsic: "construct",
    constructor: member("constructor"), arguments: [member("left"), member("right")] }, required);
  const file = ts.factory.updateSourceFile(ts.createSourceFile("construct.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), [createConstructIntrinsicHelper(), ts.factory.createExpressionStatement(expression)]);
  const text = ts.createPrinter().printFile(file);
  function Constructor(this: { total: number }, left: number, right: number) { this.total = left + right; }
  const source = Object.defineProperties({}, {
    constructor: { get: () => { order.push("constructor"); return Constructor; } },
    left: { get: () => { order.push("left"); return 20; } },
    right: { get: () => { order.push("right"); return 22; } },
  });
  const result = runInNewContext(text, { source, Reflect }) as { total: number };
  assert.equal(result.total, 42); assert.equal(result instanceof Constructor, true);
  assert.deepEqual(order, ["constructor", "left", "right"]); assert.deepEqual([...required], ["construct"]);

  const replacement = { replacement: true };
  const applyExpression = recoveredExpressionToJavaScript({ kind: "intrinsic-construct-apply", intrinsic: "construct",
    constructor: { kind: "identifier", name: "Replacing" },
    argumentsList: { kind: "identifier", name: "args" } }, new Set());
  const applyFile = ts.factory.updateSourceFile(ts.createSourceFile("construct-apply.js", "", ts.ScriptTarget.ES2022,
    false, ts.ScriptKind.JS), [createConstructIntrinsicHelper(), ts.factory.createExpressionStatement(applyExpression)]);
  assert.equal(runInNewContext(ts.createPrinter().printFile(applyFile), {
    Replacing: function() { return replacement; }, args: [], Reflect,
  }), replacement);
});

test("own-property intrinsic bypasses inherited setters and creates the reviewed data descriptor", () => {
  const required = new Set<RecoveredIntrinsic>(); let setterCalls = 0;
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-define-own", intrinsic: "define-own",
    receiver: { kind: "identifier", name: "receiver" }, property: { kind: "string-literal", value: "field" },
    value: { kind: "numeric-literal", text: "42" } }, required);
  const file = ts.factory.updateSourceFile(ts.createSourceFile("define-own.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), [createDefineOwnIntrinsicHelper(), ts.factory.createExpressionStatement(expression)]);
  const prototype = Object.defineProperty({}, "field", { set: () => { setterCalls++; } });
  const receiver = Object.create(prototype);
  assert.equal(runInNewContext(ts.createPrinter().printFile(file), { receiver, Reflect, TypeError }), 42);
  assert.equal(setterCalls, 0);
  assert.deepEqual(Object.getOwnPropertyDescriptor(receiver, "field"), {
    value: 42, writable: true, enumerable: true, configurable: true,
  });
  assert.deepEqual([...required], ["define-own"]);
});

test("simple recovered literals and relation operators produce executable JavaScript", () => {
  const required = new Set<RecoveredIntrinsic>();
  const relation = recoveredExpressionToJavaScript({ kind: "binary", operator: "in",
    left: { kind: "string-literal", value: "field" }, right: { kind: "object-literal", properties: [] } }, required);
  const array = recoveredExpressionToJavaScript({ kind: "array-literal", elements: [
    { kind: "numeric-literal", text: "42" }] }, required);
  const print = (expression: ts.Expression) => ts.createPrinter().printFile(ts.factory.updateSourceFile(
    ts.createSourceFile("simple.js", "", ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS),
    [ts.factory.createExpressionStatement(expression)]));
  assert.equal(runInNewContext(print(relation)), false);
  assert.deepEqual(Array.from(runInNewContext(print(array)) as number[]), [42]);
});

test("iterator helpers preserve iterator lookup, receiver binding and object checks", () => {
  const required = new Set<RecoveredIntrinsic>(); const receiverChecks: boolean[] = [];
  const expression = recoveredExpressionToJavaScript({ kind: "intrinsic-get-iterator", intrinsic: "get-iterator",
    iterable: { kind: "identifier", name: "iterable" } }, required);
  const file = ts.factory.updateSourceFile(ts.createSourceFile("iterator.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), [createAssertObjectIntrinsicHelper(), createGetIteratorIntrinsicHelper(),
    ts.factory.createExpressionStatement(expression)]);
  const iterable = { [Symbol.iterator]() { receiverChecks.push(this === iterable); return { next() { return { done: true }; } }; } };
  const result = runInNewContext(ts.createPrinter().printFile(file), { iterable, Reflect, Symbol, TypeError });
  assert.equal(typeof result.next, "function"); assert.deepEqual(receiverChecks, [true]);
  assert.deepEqual([...required], ["get-iterator"]);
  const invalid = { [Symbol.iterator]() { return 1; } };
  assert.throws(() => runInNewContext(ts.createPrinter().printFile(file),
    { iterable: invalid, Reflect, Symbol, TypeError }), /Iterator result is not an object/);

  const guard = recoveredExpressionToJavaScript({ kind: "intrinsic-assert-object", intrinsic: "assert-object",
    value: { kind: "identifier", name: "candidate" } }, new Set());
  const guardFile = ts.factory.updateSourceFile(ts.createSourceFile("guard.js", "", ts.ScriptTarget.ES2022, false,
    ts.ScriptKind.JS), [createAssertObjectIntrinsicHelper(), ts.factory.createExpressionStatement(guard)]);
  const print = ts.createPrinter().printFile(guardFile); const fn = () => undefined;
  assert.equal(runInNewContext(print, { candidate: fn, TypeError }), fn);
  assert.throws(() => runInNewContext(print, { candidate: null, TypeError }), TypeError);
});

test("lexical and closure runtime preserves captured cells, this, function name and length", () => {
  const helpers = [...createLexicalRuntimeHelpers(), ...createClosureRuntimeHelpers()];
  const prefix = ts.createPrinter().printFile(ts.factory.updateSourceFile(ts.createSourceFile("runtime.js", "",
    ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS), helpers));
  const source = `${prefix}
function body(__ark_env, __ark_funcObj, __ark_newTarget, __ark_thisValue, arg0) {
  return __ark_thisValue.base + __ark_definedLexical(__ark_loadLexical(__ark_env, 0, 0), "captured") + arg0;
}
__ark_functionBodies.child = body;
let env = __ark_pushLexicalEnvironment(null, 1);
__ark_storeLexical(env, 0, 0, 40);
const closure = __ark_createClosure("child", env, "named", 1);
({ value: closure.call({ base: 1 }, 1), name: closure.name, length: closure.length });`;
  assert.equal(JSON.stringify(runInNewContext(source)), JSON.stringify({ value: 42, name: "named", length: 1 }));
  assert.throws(() => runInNewContext(`${prefix}\n__ark_definedLexical(__ark_hole, "missing");`),
    /missing is not defined/);
});

test("class runtime preserves inheritance, constructor ABI, methods, accessors and super checks", () => {
  const helpers = [...createLexicalRuntimeHelpers(), ...createClosureRuntimeHelpers(), ...createClassRuntimeHelpers()];
  const prefix = ts.createPrinter().printFile(ts.factory.updateSourceFile(ts.createSourceFile("classes.js", "",
    ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS), helpers));
  const source = `${prefix}
__ark_functionBodies.base = function(env, funcObj, newTarget, thisValue, value) {
  thisValue.value = value; return thisValue;
};
__ark_functionBodies.derived = function(env, funcObj, newTarget, thisValue, value) {
  __ark_superCorrectCall(thisValue, 1);
  const instance = __ark_superCall(funcObj, newTarget, [value]);
  __ark_superCorrectCall(instance, 0);
  instance.extra = 1; return instance;
};
__ark_functionBodies.answer = function(env, funcObj, newTarget, thisValue) {
  const inherited = __ark_superGet(funcObj, thisValue, "answer");
  __ark_superSet(funcObj, thisValue, "tag", "derived");
  return Reflect.apply(inherited, thisValue, []) + thisValue.extra;
};
__ark_functionBodies.baseAnswer = function(env, funcObj, newTarget, thisValue) {
  return thisValue.value;
};
const Base = __ark_createClass("base", null, "Base", 1, __ark_hole,
  [{ name: "answer", kind: "method", key: "baseAnswer", length: 0, static: false }]);
Object.defineProperty(Base.prototype, "tag", { set(value) { this.assignedTag = value; }, configurable: true });
const Derived = __ark_createClass("derived", null, "Derived", 1, Base,
  [{ name: "answer", kind: "method", key: "answer", length: 0, static: false }]);
const instance = new Derived(41);
const plain = {};
__ark_defineAccessor(plain, "value", () => 7, undefined, true);
({ answer: instance.answer(), assignedTag: instance.assignedTag, inherited: instance instanceof Base,
  constructorParent: Object.getPrototypeOf(Derived) === Base,
  name: Derived.name, length: Derived.length, plainValue: plain.value,
  methodEnumerable: Object.prototype.propertyIsEnumerable.call(Derived.prototype, "answer"),
  accessorEnumerable: Object.prototype.propertyIsEnumerable.call(plain, "value") });`;
  assert.equal(JSON.stringify(runInNewContext(source, { Reflect, Object, Function, Symbol, WeakMap, WeakSet,
    TypeError, ReferenceError, RangeError })), JSON.stringify({ answer: 42, assignedTag: "derived",
    inherited: true, constructorParent: true,
    name: "Derived", length: 1, plainValue: 7, methodEnumerable: false, accessorEnumerable: true }));
  assert.throws(() => runInNewContext(`${prefix}\n__ark_superCorrectCall(undefined, 0);`, {
    Reflect, Object, Function, Symbol, WeakMap, WeakSet, TypeError, ReferenceError, RangeError }), /call super/);
});

test("local module runtime keeps one live cell per module and slot", () => {
  const helpers = [...createLexicalRuntimeHelpers(), ...createModuleRuntimeHelpers()];
  const prefix = ts.createPrinter().printFile(ts.factory.updateSourceFile(ts.createSourceFile("module.js", "",
    ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS), helpers));
  const source = `${prefix}
__ark_storeLocalModule("module-a", 0, 40);
const before = __ark_loadLocalModule("module-a", 0);
__ark_storeLocalModule("module-a", 0, before + 2);
({ current: __ark_loadLocalModule("module-a", 0), isolated: __ark_loadLocalModule("module-b", 0) === __ark_hole });`;
  assert.equal(JSON.stringify(runInNewContext(source)), JSON.stringify({ current: 42, isolated: true }));
});

test("external module runtime links local live cells and initializes lazy providers once", () => {
  const helpers = [...createLexicalRuntimeHelpers(), ...createModuleRuntimeHelpers([
    { ownerModuleName: "owner", recordIndex: 0, moduleRequest: "target", importedName: "answer",
      targetModuleName: "target", targetSlot: 1 },
    { ownerModuleName: "owner", recordIndex: 1, moduleRequest: "external", importedName: "answer",
      targetModuleName: null, targetSlot: null },
  ])];
  const prefix = ts.createPrinter().printFile(ts.factory.updateSourceFile(ts.createSourceFile("modules.js", "",
    ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS), helpers));
  const source = `${prefix}
let loads = 0;
__ark_storeLocalModule("target", 1, 40);
const before = __ark_loadExternalModule("owner", 0, false);
__ark_storeLocalModule("target", 1, 42);
const after = __ark_loadExternalModule("owner", 0, false);
__ark_externalModules.external = () => { loads++; return { answer: 7 }; };
const lazyFirst = __ark_loadExternalModule("owner", 1, true);
const lazySecond = __ark_loadExternalModule("owner", 1, true);
({ before, after, lazyFirst, lazySecond, loads });`;
  assert.equal(JSON.stringify(runInNewContext(source)), JSON.stringify({
    before: 40, after: 42, lazyFirst: 7, lazySecond: 7, loads: 1,
  }));
});
