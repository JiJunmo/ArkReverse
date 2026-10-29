import assert from "node:assert/strict";
import test from "node:test";
import { canonicalHash, type EffectSummary, type SirOperation } from "@arkreverse/sir";
import { recoverOperationExpressionV1, validateRecoveredExpressionV1, validateRecoveredSourceV1,
  type RecoveredExpressionV1, type RecoveredSourceV1 } from "../src/index.js";

const effects: EffectSummary = { reads: ["unknown"], writes: ["unknown"], mayInvokeUserCode: true, mayThrow: true,
  maySuspend: false, allocatesIdentity: false, orderBarrier: true };
const reference = (id: string): RecoveredExpressionV1 => ({ kind: "identifier", name: id });

test("recovers Callthis0 without losing its explicit receiver", () => {
  const expression = recoverOperationExpressionV1(operation("Dyn.Callthis0", ["callee", "receiver"],
    ["callee", "receiver"]), reference);
  assert.deepEqual(expression, { kind: "intrinsic-call", intrinsic: "call", callee: reference("callee"),
    receiver: reference("receiver"), arguments: [] });
  assert.deepEqual(validateRecoveredExpressionV1(expression), []);
});

test("recovers Callthis1 using semantic operand roles instead of operand positions", () => {
  const expression = recoverOperationExpressionV1(operation("Dyn.Callthis1", ["argument0", "receiver", "callee"],
    ["argument", "owner", "method"]), reference);
  assert.deepEqual(expression, { kind: "intrinsic-call", intrinsic: "call", callee: reference("method"),
    receiver: reference("owner"), arguments: [reference("argument")] });
  assert.deepEqual(validateRecoveredExpressionV1(expression), []);
});

test("recovers every fixed and range ordinary-call spelling through one role-driven rule", () => {
  const receiverKinds = new Map<string, number>([
    ["Dyn.Callthis0", 0], ["Dyn.Callthis1", 1], ["Dyn.Callthis2", 2], ["Dyn.Callthis3", 3],
    ["Dyn.Callthisrange", 5], ["Dyn.Callthis0withname", 0], ["Dyn.Callthis1withname", 1],
    ["Dyn.Callthis2withname", 2], ["Dyn.Callthis3withname", 3], ["Dyn.Callthisrangewithname", 4],
  ]);
  for (const [kind, count] of receiverKinds) {
    const roles = ["callee", "receiver", ...Array.from({ length: count }, (_, index) => `argument${index}`)];
    const values = ["fn", "owner", ...Array.from({ length: count }, (_, index) => `arg${index}`)];
    const expression = recoverOperationExpressionV1(operation(kind, roles, values), reference);
    assert.equal(expression.kind, "intrinsic-call", kind);
    if (expression.kind !== "intrinsic-call") continue;
    assert.deepEqual(expression.receiver, reference("owner"), kind);
    assert.deepEqual(expression.arguments, values.slice(2).map(reference), kind);
  }
  const plainKinds = new Map<string, number>([
    ["Dyn.Callarg0", 0], ["Dyn.Callarg1", 1], ["Dyn.Callargs2", 2], ["Dyn.Callargs3", 3],
    ["Dyn.Callrange", 6],
  ]);
  for (const [kind, count] of plainKinds) {
    const roles = ["callee", ...Array.from({ length: count }, (_, index) => `argument${index}`)];
    const values = ["fn", ...Array.from({ length: count }, (_, index) => `arg${index}`)];
    const expression = recoverOperationExpressionV1(operation(kind, roles, values), reference);
    assert.equal(expression.kind, "intrinsic-call", kind);
    if (expression.kind !== "intrinsic-call") continue;
    assert.deepEqual(expression.receiver, { kind: "undefined" }, kind);
    assert.deepEqual(expression.arguments, values.slice(1).map(reference), kind);
  }
});

test("recovers Apply as a receiver call with an existing argument list", () => {
  const expression = recoverOperationExpressionV1(operation("Dyn.Apply", ["callee", "argument0", "argument1"],
    ["fn", "owner", "args"]), reference);
  assert.deepEqual(expression, { kind: "intrinsic-apply", intrinsic: "apply", callee: reference("fn"),
    receiver: reference("owner"), argumentsList: reference("args") });
  assert.deepEqual(validateRecoveredExpressionV1(expression), []);
});

test("rejects a range call whose semantic argument roles are not contiguous", () => {
  assert.throws(() => recoverOperationExpressionV1(operation("Dyn.Callrange", ["callee", "argument1"],
    ["fn", "arg"]), reference), /non-contiguous argument role inventory/);
});

test("recovers truth tests and global reads without inventing local bindings", () => {
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.IsFalse", ["input"], ["input"]), reference),
    { kind: "unary", operator: "!", operand: reference("input") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.IsTrue", ["input"], ["input"]), reference),
    { kind: "unary", operator: "!", operand: { kind: "unary", operator: "!", operand: reference("input") } });
  const global = { ...operation("Dyn.Tryldglobalbyname", [], []), payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "ViewPU",
      evidence: "abckit-getter" as const }], unavailableReason: null } };
  assert.deepEqual(recoverOperationExpressionV1(global, reference),
    { kind: "intrinsic-load-global", intrinsic: "load-global", name: "ViewPU" });
});

test("recovers simple allocations, floating literals, dynamic properties and relation tests", () => {
  assert.deepEqual(recoverOperationExpressionV1(operation("Definition.EmptyArray", [], []), reference),
    { kind: "array-literal", elements: [] });
  assert.deepEqual(recoverOperationExpressionV1(operation("Definition.EmptyObject", [], []), reference),
    { kind: "object-literal", properties: [] });
  const floating = { ...operation("Literal.Float", [], []),
    immediates: [{ bitWidth: 64, index: 0, value: "4609884578576439706" }] };
  assert.deepEqual(recoverOperationExpressionV1(floating, reference), { kind: "numeric-literal", text: "1.6" });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Ldobjbyvalue", ["key", "receiver"],
    ["key", "owner"]), reference), { kind: "member", object: reference("owner"), property: reference("key") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Stobjbyvalue", ["value", "receiver", "key"],
    ["next", "owner", "key"]), reference), { kind: "assignment",
    target: { kind: "member", object: reference("owner"), property: reference("key") }, value: reference("next") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.In", ["right", "left"],
    ["owner", "key"]), reference), { kind: "binary", operator: "in", left: reference("key"),
    right: reference("owner") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.InstanceOf", ["right", "left"],
    ["type", "candidate"]), reference), { kind: "binary", operator: "instanceof", left: reference("candidate"),
    right: reference("type") });
});

test("recovers own-property definitions and constructor calls without ordinary-assignment semantics", () => {
  const named = { ...operation("Dyn.DefinePropertyByName", ["receiver", "value"], ["owner", "next"]),
    payload: { status: "complete" as const, values: [{ kind: "string" as const, rawEntityKey: null,
      displayText: "field", evidence: "abckit-getter" as const }], unavailableReason: null } };
  assert.deepEqual(recoverOperationExpressionV1(named, reference), { kind: "intrinsic-define-own",
    intrinsic: "define-own", receiver: reference("owner"), property: { kind: "string-literal", value: "field" },
    value: reference("next") });
  const indexed = { ...operation("Dyn.Stownbyindex", ["value", "receiver"], ["next", "owner"]),
    immediates: [{ bitWidth: 8, index: 0, value: "9" }, { bitWidth: 16, index: 1, value: "3" }] };
  assert.deepEqual(recoverOperationExpressionV1(indexed, reference), { kind: "intrinsic-define-own",
    intrinsic: "define-own", receiver: reference("owner"), property: { kind: "numeric-literal", text: "3" },
    value: reference("next") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Newobjrange",
    ["constructor", "argument0", "argument1"], ["Type", "left", "right"]), reference),
  { kind: "intrinsic-construct", intrinsic: "construct", constructor: reference("Type"),
    arguments: [reference("left"), reference("right")] });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Newobjapply", ["argumentsList", "constructor"],
    ["args", "Type"]), reference), { kind: "intrinsic-construct-apply", intrinsic: "construct",
    constructor: reference("Type"), argumentsList: reference("args") });
});

test("recovers named super property reads and writes with the current function home object", () => {
  const named = (kind: string, roles: readonly string[], values: readonly string[], name: string): SirOperation => ({
    ...operation(kind, roles, values), payload: { status: "complete", values: [{ kind: "string",
      rawEntityKey: null, displayText: name, evidence: "raw-operand" }], unavailableReason: null },
  });
  const load = recoverOperationExpressionV1(named("Dyn.Ldsuperbyname", ["receiver"], ["owner"], "run"), reference);
  assert.deepEqual(load, { kind: "intrinsic-super-get", intrinsic: "class-runtime",
    functionObject: reference("__ark_funcObj"), receiver: reference("owner"),
    property: { kind: "string-literal", value: "run" } });
  assert.deepEqual(validateRecoveredExpressionV1(load), []);
  const store = recoverOperationExpressionV1(named("Dyn.Stsuperbyname", ["value", "receiver"],
    ["next", "owner"], "state"), reference);
  assert.deepEqual(store, { kind: "intrinsic-super-set", intrinsic: "class-runtime",
    functionObject: reference("__ark_funcObj"), receiver: reference("owner"),
    property: { kind: "string-literal", value: "state" }, value: reference("next") });
  assert.deepEqual(validateRecoveredExpressionV1(store), []);
});

test("recovers the global object and iterator protocol checks", () => {
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Ldglobal", [], []), reference),
    { kind: "global-object" });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.GetIterator", ["iterable"], ["source"]), reference),
    { kind: "intrinsic-get-iterator", intrinsic: "get-iterator", iterable: reference("source") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Guard.Object", ["value"], ["result"]), reference),
    { kind: "intrinsic-assert-object", intrinsic: "assert-object", value: reference("result") });
});

test("validates the serializable recovered-source boundary", () => {
  const unsigned = { schemaVersion: 1 as const, kind: "recovered-source" as const,
    canonicalization: "canonical-json-v1" as const, sirId: "sir", astId: "ast", status: "complete" as const,
    functions: [{ functionId: "fn", status: "recovered" as const, reasons: [], body: [{ kind: "return" as const,
      sourceOperationIds: ["return"], value: { kind: "numeric-literal" as const, text: "42" } }] }] };
  const source: RecoveredSourceV1 = { ...unsigned, recoveredSourceId: canonicalHash(unsigned) };
  assert.deepEqual(validateRecoveredSourceV1(source), []);
  assert.deepEqual(validateRecoveredSourceV1({ ...source, status: "none" }), [
    "Recovered source ID does not match canonical content", "Recovered source status differs from function results",
  ]);
});

function operation(kind: string, roles: readonly string[], values: readonly string[]): SirOperation {
  return { operationId: "call", sourceNodeId: "call", blockId: "block", order: 0, kind,
    opcode: { isa: "dynamic", value: 0, name: kind.toUpperCase() }, conditionCode: null,
    operandValueIds: values, operandRoles: roles, resultValueIds: ["result"], immediates: [],
    payload: { status: "none", values: [], unavailableReason: null }, phiOperands: [], semanticStatus: "lowered",
    effects, lowering: { ruleId: "test", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "fixture" },
    originSetIds: [] };
}
