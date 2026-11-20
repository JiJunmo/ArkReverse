import assert from "node:assert/strict";
import test from "node:test";
import { canonicalHash, type AstFunctionPlan, type EffectSummary, type SirFunction, type SirOperation } from "@arkreverse/sir";
import { planFunctionEmission, planFunctionExpressions, recoverOperationExpressionV1, validateRecoveredExpressionV1, validateRecoveredSourceV1,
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
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Ldsuperbyvalue",
    ["receiver", "key"], ["owner", "computed"]), reference), { ...load, property: reference("computed") });
  assert.deepEqual(recoverOperationExpressionV1(operation("Dyn.Stsuperbyvalue",
    ["value", "receiver", "key"], ["next", "owner", "computed"]), reference),
  { ...store, property: reference("computed") });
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

test("fuses direct method calls across non-throwing unprotected blocks inside a protected handler, but rejects throwing mismatches", () => {
  const pure: EffectSummary = { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
    maySuspend: false, allocatesIdentity: false, orderBarrier: false };
  const build = (midMayThrow: boolean): SirFunction => {
    const loadOp: SirOperation = {
      ...operation("Dyn.Ldobjbyname", ["receiver"], ["recv"]),
      operationId: "op_load", sourceNodeId: "op_load", blockId: "b0", order: 0, resultValueIds: ["fnVal"],
      payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null, displayText: "log", evidence: "raw-operand" }], unavailableReason: null },
    };
    const moveOp: SirOperation = {
      ...operation("Core.Move", ["source"], ["fnVal"]),
      operationId: "op_move", sourceNodeId: "op_move", blockId: "b1", order: 0, resultValueIds: ["moved"],
      effects: midMayThrow ? { ...pure, mayThrow: true } : pure,
    };
    const callOp: SirOperation = {
      ...operation("Dyn.Callthis0", ["callee", "receiver"], ["moved", "recv"]),
      operationId: "op_call", sourceNodeId: "op_call", blockId: "b2", order: 0, resultValueIds: ["res"],
    };
    const edges = [
      { edgeId: "e01", fromBlockId: "b0", toBlockId: "b1", successorIndex: 0, kind: "fallthrough" as const, evidence: "sir-explicit" as const },
      { edgeId: "e0h", fromBlockId: "b0", toBlockId: "bh", successorIndex: 1, kind: "exception" as const, evidence: "sir-explicit" as const },
      { edgeId: "e12", fromBlockId: "b1", toBlockId: "b2", successorIndex: 0, kind: "fallthrough" as const, evidence: "sir-explicit" as const },
      { edgeId: "e2h", fromBlockId: "b2", toBlockId: "bh", successorIndex: 0, kind: "exception" as const, evidence: "sir-explicit" as const },
    ];
    const mkBlock = (blockId: string, rpoIndex: number, operationIds: readonly string[]) => ({
      blockId, rpoIndex, immediateDominatorBlockId: null,
      flags: { start: rpoIndex === 0, end: false, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: blockId === "bh", catchBody: blockId === "bh" },
      predecessorEdgeIds: edges.filter(e => e.toBlockId === blockId).map(e => e.edgeId),
      successorEdgeIds: edges.filter(e => e.fromBlockId === blockId).map(e => e.edgeId),
      operationIds,
    });
    return {
      functionId: "fn", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "m", name: "f",
      role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete",
      entryBlockId: "b0", endBlockId: "b2", parameterValueIds: ["recv"],
      operations: [loadOp, moveOp, callOp],
      values: [
        { valueId: "recv", sourceNodeId: "recv", typeId: 0, definingOperationId: "op_param", userOperationIds: ["op_load", "op_call"] },
        { valueId: "fnVal", sourceNodeId: "fnVal", typeId: 0, definingOperationId: "op_load", userOperationIds: ["op_move"] },
        { valueId: "moved", sourceNodeId: "moved", typeId: 0, definingOperationId: "op_move", userOperationIds: ["op_call"] },
        { valueId: "res", sourceNodeId: "res", typeId: 0, definingOperationId: "op_call", userOperationIds: [] },
      ],
      edges,
      blocks: [mkBlock("b0", 0, ["op_load"]), mkBlock("b1", 1, ["op_move"]), mkBlock("b2", 2, ["op_call"]), mkBlock("bh", 3, [])],
    };
  };
  const emptyAst: AstFunctionPlan = {
    functionId: "fn", graphRevision: 1, sourceOperationCount: 3, functionScopeId: "s0",
    rootItems: [], rootNodeIds: [], scopes: [], bindings: [], blockNodes: [], regionNodes: [],
    operationNodes: [], transfers: [], edgeCopies: [], unresolvedPhiOperands: [],
  };
  const opts = { applicationRuntime: true, readableExpressions: true, reservedNames: new Set<string>(), recoverLiteral: () => reference("lit") };
  assert.equal(planFunctionExpressions(build(false), emptyAst, { ...opts, readableExpressions: false }).directMethodCalls.has("op_call"), false);
  assert.equal(planFunctionExpressions(build(false), emptyAst, opts).directMethodCalls.has("op_call"), true);
  assert.equal(planFunctionExpressions(build(true), emptyAst, opts).directMethodCalls.has("op_call"), false);

  const emission = planFunctionEmission(build(false), emptyAst, opts);
  assert.deepEqual(emission.emissionPlan.decisions.get("op_load"), {
    mode: "absorbed",
    ownerOperationId: "op_call",
    reason: "direct-method-call",
    sourceOperationIds: ["op_load"],
  });
  assert.deepEqual(emission.emissionPlan.decisions.get("op_move"), {
    mode: "absorbed",
    ownerOperationId: "op_call",
    reason: "direct-method-call",
    sourceOperationIds: ["op_move"],
  });
  assert.deepEqual(emission.emissionPlan.decisions.get("op_call"), { mode: "emit" });
});

test("standalone literal builder assembles unescaped objects and rejects duplicate or try-catch-escaped builders", () => {
  const mkOp = (
    operationId: string,
    blockId: string,
    kind: string,
    operandRoles: readonly string[],
    operandValueIds: readonly string[],
    resultValueIds: readonly string[],
    mayThrow: boolean,
    key?: string,
  ): SirOperation => ({
    ...operation(kind, operandRoles, operandValueIds),
    operationId,
    blockId,
    resultValueIds,
    effects: { ...effects, mayThrow, mayInvokeUserCode: mayThrow, orderBarrier: mayThrow },
    ...(key === undefined ? {} : {
      payload: {
        status: "complete" as const,
        values: [{ kind: "string" as const, rawEntityKey: null, displayText: key, evidence: "abckit-getter" as const }],
        unavailableReason: null,
      },
    }),
  });
  const build = (variant: "clean" | "duplicate" | "catch-escape"): { fn: SirFunction; ast: AstFunctionPlan } => {
    const rootOp = mkOp("op_root", "b0", "Definition.EmptyObject", [], [], ["v_obj"], false);
    const valA = mkOp("op_va", "b0", "Dyn.Ldobjbyname", ["receiver"], ["p0"], ["v_a"], true, "a");
    const storeA = mkOp("op_sa", "b0", "Dyn.Stownbyname", ["receiver", "value"], ["v_obj", "v_a"], [], true, "a");
    const valB = mkOp("op_vb", "b0", "Dyn.Ldobjbyname", ["receiver"], ["p0"], ["v_b"], true, "b");
    const storeB = mkOp("op_sb", "b0", "Dyn.Stownbyname", ["receiver", "value"], ["v_obj", "v_b"], [], true, variant === "duplicate" ? "a" : "b");
    const retOp = mkOp("op_ret", "b0", "Control.Return", ["value"], ["v_obj"], [], false);
    const catchRet = mkOp("op_catch", "bh", "Control.Return", ["value"], ["v_obj"], [], false);
    const ops = variant === "catch-escape"
      ? [rootOp, valA, storeA, valB, storeB, retOp, catchRet]
      : [rootOp, valA, storeA, valB, storeB, retOp];
    const edges = variant === "catch-escape"
      ? [{ edgeId: "e0h", fromBlockId: "b0", toBlockId: "bh", successorIndex: 0, kind: "exception" as const, evidence: "sir-explicit" as const }]
      : [];
    const blocks: SirFunction["blocks"] = [
      {
        blockId: "b0", rpoIndex: 0, immediateDominatorBlockId: null,
        flags: { start: true, end: variant !== "catch-escape", loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
        predecessorEdgeIds: [],
        successorEdgeIds: edges.map(e => e.edgeId),
        operationIds: ["op_root", "op_va", "op_sa", "op_vb", "op_sb", "op_ret"],
      },
      ...(variant === "catch-escape" ? [{
        blockId: "bh", rpoIndex: 1, immediateDominatorBlockId: null,
        flags: { start: false, end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: true, catchBody: true },
        predecessorEdgeIds: ["e0h"],
        successorEdgeIds: [],
        operationIds: ["op_catch"],
      }] : []),
    ];
    const fn: SirFunction = {
      functionId: "fn_lit", graphRevision: 1, rawFunctionEntityKey: null, moduleName: "m", name: "f",
      role: "top-level", target: "dynamic", importStatus: "complete", semantics: "complete",
      entryBlockId: "b0", endBlockId: "b0", parameterValueIds: ["p0"],
      operations: ops,
      values: [
        { valueId: "p0", sourceNodeId: "p0", typeId: 0, definingOperationId: "op_p0", userOperationIds: ["op_va", "op_vb"] },
        { valueId: "v_obj", sourceNodeId: "v_obj", typeId: 0, definingOperationId: "op_root", userOperationIds: variant === "catch-escape" ? ["op_sa", "op_sb", "op_ret", "op_catch"] : ["op_sa", "op_sb", "op_ret"] },
        { valueId: "v_a", sourceNodeId: "v_a", typeId: 0, definingOperationId: "op_va", userOperationIds: ["op_sa"] },
        { valueId: "v_b", sourceNodeId: "v_b", typeId: 0, definingOperationId: "op_vb", userOperationIds: ["op_sb"] },
      ],
      edges,
      blocks,
    };
    const ast: AstFunctionPlan = {
      functionId: "fn_lit", graphRevision: 1, sourceOperationCount: ops.length, functionScopeId: "s0",
      rootItems: [], rootNodeIds: [], scopes: [],
      bindings: [
        { bindingId: "b:obj", name: "tmp0", valueId: "v_obj", kind: "temporary", declarationScopeId: "s0" },
        { bindingId: "b:a", name: "tmp1", valueId: "v_a", kind: "temporary", declarationScopeId: "s0" },
        { bindingId: "b:b", name: "tmp2", valueId: "v_b", kind: "temporary", declarationScopeId: "s0" },
      ],
      blockNodes: [], regionNodes: [], operationNodes: [], transfers: [], edgeCopies: [], unresolvedPhiOperands: [],
    };
    return { fn, ast };
  };
  const opts = {
    applicationRuntime: true,
    readableExpressions: true,
    reservedNames: new Set<string>(),
    recoverLiteral: (op: SirOperation, val: (id: string) => RecoveredExpressionV1) => recoverOperationExpressionV1(op, val),
  };

  const clean = build("clean");
  const cleanEmission = planFunctionEmission(clean.fn, clean.ast, opts);
  assert.equal(cleanEmission.expressions.standaloneLiteralBuildersByOwnerId.has("op_sb"), true);
  assert.deepEqual(cleanEmission.emissionPlan.decisions.get("op_root"), {
    mode: "absorbed", ownerOperationId: "op_sb", reason: "standalone-literal-builder", sourceOperationIds: ["op_root"],
  });
  assert.deepEqual(cleanEmission.emissionPlan.decisions.get("op_sa"), {
    mode: "absorbed", ownerOperationId: "op_sb", reason: "standalone-literal-builder", sourceOperationIds: ["op_sa"],
  });
  assert.deepEqual(cleanEmission.emissionPlan.decisions.get("op_sb"), { mode: "emit" });

  const dup = build("duplicate");
  assert.equal(planFunctionExpressions(dup.fn, dup.ast, opts).standaloneLiteralBuildersByOwnerId.size, 0);

  const catchEsc = build("catch-escape");
  assert.equal(planFunctionExpressions(catchEsc.fn, catchEsc.ast, opts).standaloneLiteralBuildersByOwnerId.size, 0);
});
