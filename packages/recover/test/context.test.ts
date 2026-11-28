import assert from "node:assert/strict";
import test from "node:test";
import { canonicalHash, type EffectSummary, type SirFunction, type SirOperation, type SirProgramV1 } from "@arkreverse/sir";
import { buildRecoveryContextV1, planUnitCreations, recoverBindingFacts, recoverClassBaseEvidenceV1, recoverOperationExpressionV1,
  resolveClassBaseEvidenceV1, restoreRecoveryContextOrderV1, validateRecoveryContextV1,
  type RecoveredExpressionV1 } from "../src/index.js";

const key = `sha256:${"a".repeat(64)}`;
const effects: EffectSummary = { reads: ["heap"], writes: [], mayInvokeUserCode: false, mayThrow: true,
  maySuspend: false, allocatesIdentity: true, orderBarrier: true };
const reference = (id: string): RecoveredExpressionV1 => ({ kind: "identifier", name: id });

test("restores legacy locale ordering without accepting corrupt hashes or duplicate modules", () => {
  const canonical = buildRecoveryContextV1(key, [], [], ["L_a;", "La;", "LA;"].map((moduleName, index) =>
    ({ moduleName, moduleRecordEntityId: String(index), imports: [], exports: [] })));
  assert.equal(restoreRecoveryContextOrderV1(canonical), canonical);
  const { contextId: _old, ...unsigned } = { ...canonical, modules: [...canonical.modules].reverse() };
  const legacy = { ...unsigned, contextId: canonicalHash(unsigned) };
  assert.deepEqual(validateRecoveryContextV1(legacy), ["Recovery context modules are not in canonical order"]);
  assert.deepEqual(restoreRecoveryContextOrderV1(legacy), canonical);
  assert.equal(legacy.modules[0], unsigned.modules[0], "the persisted input is never mutated");
  assert.throws(() => restoreRecoveryContextOrderV1({ ...legacy, contextId: key }), /ID does not match/);
  const duplicate = { ...unsigned, modules: [unsigned.modules[0]!, unsigned.modules[0]!] };
  assert.throws(() => restoreRecoveryContextOrderV1({ ...duplicate, contextId: canonicalHash(duplicate) }), /not unique/);
});

test("builds a canonical primitive literal context and reports unsupported literal tags", () => {
  const context = buildRecoveryContextV1(`sha256:${"b".repeat(64)}`, [
    { rawEntityKey: key, status: "decoded", values: [
      { tag: "STRING", unsignedValue: "1", stringValue: "field" },
      { tag: "INTEGER", unsignedValue: "42", signedValue: "42" },
      { tag: "BOOL", unsignedValue: "0" },
      { tag: "NULLVALUE", unsignedValue: "0" },
      { tag: "DOUBLE", unsignedValue: "0", numberText: "1.5" },
    ] },
    { rawEntityKey: `sha256:${"c".repeat(64)}`, status: "decoded",
      values: [{ tag: "METHOD", unsignedValue: "7" }] },
  ]);
  assert.deepEqual(validateRecoveryContextV1(context), []);
  assert.equal(context.literalArrays[0]?.status, "decoded");
  assert.deepEqual(context.literalArrays[0]?.values, [
    { kind: "string-literal", value: "field" }, { kind: "numeric-literal", text: "42" },
    { kind: "boolean-literal", value: false }, { kind: "null-literal" },
    { kind: "numeric-literal", text: "1.5" },
  ]);
  assert.equal(context.literalArrays[1]?.status, "unsupported");
  assert.match(context.literalArrays[1]?.reason ?? "", /METHOD/);
});

test("recovers array and object buffers through the shared context", () => {
  const artifactId = `sha256:${"b".repeat(64)}`;
  const arrayContext = buildRecoveryContextV1(artifactId, [{ rawEntityKey: key, status: "decoded", values: [
    { tag: "STRING", unsignedValue: "1", stringValue: "field" },
    { tag: "INTEGER", unsignedValue: "42", signedValue: "42" },
  ] }]);
  assert.deepEqual(recoverOperationExpressionV1(operation("Definition.ArrayFromBuffer"), reference, arrayContext),
    { kind: "array-literal", elements: [
      { kind: "string-literal", value: "field" }, { kind: "numeric-literal", text: "42" }] });
  assert.deepEqual(recoverOperationExpressionV1(operation("Definition.ObjectFromBuffer"), reference, arrayContext),
    { kind: "object-literal", properties: [{ key: { kind: "string-literal", value: "field" },
      value: { kind: "numeric-literal", text: "42" } }] });
  assert.throws(() => recoverOperationExpressionV1(operation("Definition.ObjectFromBuffer"), reference),
    /requires recovery context/);
});

test("decodes class method buffers with instance and static boundaries", () => {
  const artifactId = `sha256:${"b".repeat(64)}`;
  const constructor = `sha256:${"d".repeat(64)}`; const method = `sha256:${"e".repeat(64)}`;
  const context = buildRecoveryContextV1(artifactId, [{ rawEntityKey: key, status: "decoded", classBuffer: true,
    values: [
      { tag: "STRING", unsignedValue: "1", stringValue: "answer", referenceKind: "string", referenceEntityId: "1" },
      { tag: "METHOD", unsignedValue: "20", referenceKind: "method", referenceEntityId: "20" },
      { tag: "METHODAFFILIATE", unsignedValue: "0" },
      { tag: "INTEGER", unsignedValue: "1", signedValue: "1" },
    ] }], [
    { rawEntityKey: constructor, entityId: "10", functionId: "constructor", moduleName: "entry", name: "Example",
      role: "method", target: "dynamic", parameterCount: 3, definitionSites: [], lexicalAccesses: [], environmentEvents: [] },
    { rawEntityKey: method, entityId: "20", functionId: "method", moduleName: "entry", name: "answer",
      role: "method", target: "dynamic", parameterCount: 3, definitionSites: [], lexicalAccesses: [], environmentEvents: [] },
  ]);
  assert.deepEqual(context.classBuffers, [{ rawEntityKey: key, status: "decoded", instanceMethodCount: 1,
    methods: [{ name: "answer", kind: "method", rawFunctionEntityKey: method, length: 0, static: false }], reason: null }]);
  assert.deepEqual(validateRecoveryContextV1(context), []);
});

test("builds canonical cross-function summaries without inventing a unique parent", () => {
  const artifactId = `sha256:${"b".repeat(64)}`;
  const parent = `sha256:${"d".repeat(64)}`; const child = `sha256:${"e".repeat(64)}`;
  const context = buildRecoveryContextV1(artifactId, [], [
    { rawEntityKey: child, entityId: "20", functionId: "child", moduleName: "entry", name: "nested", role: "nested", target: "dynamic",
      parameterCount: 4,
      definitionSites: [{ ownerRawEntityKey: parent, operationId: "parent@pc:4:op", kind: "function" }],
      lexicalAccesses: [{ operationId: "child@pc:0:op", kind: "load", environmentLevel: 0, slot: 1 }],
      environmentEvents: [] },
    { rawEntityKey: parent, entityId: "3", functionId: "parent", moduleName: "entry", name: "outer", role: "top-level", target: "dynamic",
      parameterCount: 3, definitionSites: [], lexicalAccesses: [],
      environmentEvents: [{ operationId: "parent@pc:0:op", blockId: "parent@block:0", order: 3,
        kind: "push", slotCount: 2 }] },
  ]);
  assert.deepEqual(validateRecoveryContextV1(context), []);
  assert.deepEqual(context.functions.map((item) => item.entityId), ["3", "20"]);
  assert.equal(context.functions[1]?.definitionSites[0]?.ownerRawEntityKey, parent);
  const malformed = structuredClone(context);
  (malformed.functions[1]!.lexicalAccesses[0] as { slot: number }).slot = -1;
  assert.match(validateRecoveryContextV1(malformed).join("; "), /invalid lexical access/);
});

test("keeps exact module table indexes and local live-cell indexes", () => {
  const artifactId = `sha256:${"b".repeat(64)}`;
  const context = buildRecoveryContextV1(artifactId, [], [], [{
    moduleName: "owner", moduleRecordEntityId: "42",
    imports: [{ kind: "regular", recordIndex: 1, localName: "value", importedName: "answer",
      moduleRequest: "target", resolvedModuleName: "target" },
      { kind: "regular", recordIndex: 0, localName: "other", importedName: "other",
        moduleRequest: "target", resolvedModuleName: "target" }],
    exports: [{ kind: "local", recordIndex: 0, localCellIndex: 0, localName: "local",
      exportedName: "answer", importedName: null, moduleRequest: null, resolvedModuleName: "owner" }],
  }]);
  assert.deepEqual(validateRecoveryContextV1(context), []);
  assert.deepEqual(context.modules[0]?.imports.map((item) => item.recordIndex), [0, 1]);
  assert.equal(context.modules[0]?.exports[0]?.localCellIndex, 0);
});

test("recovers same-block lexical class bases, but does not cross calls or branches", () => {
  const base = inheritanceOperation("Definition.Class", "base", [], [], ["base-value"], {
    values: [{ kind: "function", rawEntityKey: key, backendRawName: "Base" }] });
  const immediates = [{ value: "0" }, { value: "2" }];
  const store = inheritanceOperation("Binding.LexicalStore", "store", ["base-value"], ["value"], [], { values: [] }, immediates);
  const load = inheritanceOperation("Binding.LexicalLoad", "load", [], [], ["loaded"], { values: [] }, immediates);
  const child = inheritanceOperation("Definition.Class", "child", ["loaded"], ["baseClass"], ["child"]);
  assert.equal(recoverClassBaseEvidenceV1({ operations: [base, store, load, child] }, child).rawFunctionEntityKey, key);
  const call = inheritanceOperation("Invocation.Call", "call", [], [], []);
  assert.equal(recoverClassBaseEvidenceV1({ operations: [base, store, call, load, child] }, child).certainty, "unresolved");
  const getter = inheritanceOperation("Dyn.Ldobjbyname", "property-read", [], [], []);
  assert.equal(recoverClassBaseEvidenceV1({ operations: [base, store, getter, load, child] }, child).certainty, "unresolved");
  assert.equal(recoverClassBaseEvidenceV1({ operations: [base, { ...store, blockId: "previous" }, load, child] }, child).certainty, "unresolved");
});

test("recovers class inheritance from SIR definitions without guessing names", () => {
  const baseKey = `sha256:${"f".repeat(64)}`;
  const base = inheritanceOperation("Definition.Class", "base-op", [], [], ["base-value"], {
    values: [{ kind: "function", rawEntityKey: baseKey, backendRawName: "Base" }],
  });
  const child = inheritanceOperation("Definition.Class", "child-op", ["base-value"], ["baseClass"], ["child-value"]);
  assert.deepEqual(recoverClassBaseEvidenceV1({ operations: [base, child] }, child), {
    kind: "class", name: "Base", rawFunctionEntityKey: baseKey, valueId: "base-value",
    operationId: "base-op", certainty: "exact",
  });

  const external = inheritanceOperation("Binding.ExternalModuleLoad", "load-op", [], [], ["external-value"],
    { values: [] }, [{ value: "2" }]);
  const externalChild = inheritanceOperation("Definition.Class", "external-child-op", ["external-value"],
    ["baseClass"], ["external-child-value"]);
  const pending = recoverClassBaseEvidenceV1({ operations: [external, externalChild] }, externalChild);
  const resolved = resolveClassBaseEvidenceV1(pending, { moduleName: "owner", moduleRecordEntityId: "1",
    imports: [{ kind: "regular", recordIndex: 2, localName: "UIAbility", importedName: "default",
      moduleRequest: "@ohos.app.ability.UIAbility", resolvedModuleName: null }], exports: [] });
  assert.deepEqual(resolved, { kind: "named", name: "UIAbility", rawFunctionEntityKey: null,
    valueId: "external-value", operationId: "load-op", certainty: "candidate", importSlot: 2 });
});

function operation(kind: string): SirOperation {
  return { operationId: "literal", sourceNodeId: "literal", blockId: "block", order: 0, kind,
    opcode: { isa: "dynamic", value: 0, name: kind.toUpperCase() }, conditionCode: null,
    operandValueIds: [], operandRoles: [], resultValueIds: ["result"], immediates: [],
    payload: { status: "complete", values: [{ kind: "literal-array", rawEntityKey: key,
      evidence: "raw-operand" }], unavailableReason: null }, phiOperands: [], semanticStatus: "lowered", effects,
    lowering: { ruleId: "test", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "fixture" },
    originSetIds: [] };
}

function inheritanceOperation(kind: string, operationId: string, operandValueIds: readonly string[],
                              operandRoles: readonly string[], resultValueIds: readonly string[],
                              payload: unknown = { values: [] }, immediates: readonly unknown[] = []): SirOperation {
  return { ...operation(kind), operationId, kind, operandValueIds, operandRoles, resultValueIds,
    payload, immediates } as unknown as SirOperation;
}

test('object buffers require resolved methods, preserve accessor slots and cannot become arrays',()=>{
 const method=`sha256:${'d'.repeat(64)}`;
 const functions=[{rawEntityKey:method,entityId:'20',functionId:'method',moduleName:'entry',name:'callback',
  role:'nested' as const,target:'dynamic' as const,parameterCount:4,definitionSites:[],lexicalAccesses:[],environmentEvents:[]}];
 const values=[{tag:'STRING',unsignedValue:'1',stringValue:'callback'},
  {tag:'METHOD',unsignedValue:'20',referenceKind:'method',referenceEntityId:'20'},
  {tag:'METHODAFFILIATE',unsignedValue:'1'},
  {tag:'STRING',unsignedValue:'2',stringValue:'value'},{tag:'ACCESSOR',unsignedValue:'0'}];
 const build=(items=values,targets=functions)=>buildRecoveryContextV1(`sha256:${'b'.repeat(64)}`,
  [{rawEntityKey:key,status:'decoded',values:items}],targets);
 const context=build();assert.deepEqual(validateRecoveryContextV1(context),[]);
 assert.deepEqual(context.literalArrays[0]!.objectProperties,[
  {kind:'method',key:{kind:'string-literal',value:'callback'},name:'callback',rawFunctionEntityKey:method,length:1},
  {kind:'accessor',key:{kind:'string-literal',value:'value'}}]);
 assert.equal(recoverOperationExpressionV1(operation('Definition.ObjectFromBuffer'),reference,context).kind,'intrinsic-object-buffer');
 assert.throws(()=>recoverOperationExpressionV1(operation('Definition.ArrayFromBuffer'),reference,context),/cannot be used as an array/);
 assert.equal(build(values,[]).literalArrays[0]!.status,'unsupported');
 assert.equal(build(values.filter(value=>value.tag!=='METHODAFFILIATE')).literalArrays[0]!.status,'unsupported');
 assert.equal(build(values.map(value=>value.tag==='METHOD'?{...value,tag:'GENERATORMETHOD'}:value)).literalArrays[0]!.status,'unsupported');
});

test('module init cleanup requires single-write declarations and preserves early reads, calls and cycles', () => {
  const artifactId = `sha256:${'f'.repeat(64)}`;
  const mainKey = `sha256:${'1'.repeat(64)}`;
  const fnKey = `sha256:${'2'.repeat(64)}`;
  const pure: EffectSummary = { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
    maySuspend: false, allocatesIdentity: false, orderBarrier: false };
  const userCallEff: EffectSummary = { reads: ['unknown'], writes: ['unknown'], mayInvokeUserCode: true, mayThrow: true,
    maySuspend: false, allocatesIdentity: false, orderBarrier: true };

  const runPlan = (variant: 'clean' | 'duplicate-write' | 'reentrant-read' | 'user-call-before-store' | 'cyclic-import') => {
    const defFnOp: SirOperation = {
      ...operation('Definition.Function'), operationId: 'op_def', sourceNodeId: 'op_def', blockId: 'b0', order: 0,
      operandValueIds: [], operandRoles: [], resultValueIds: ['v_fn'], effects: pure,
      payload: { status: 'complete', values: [{ kind: 'function', rawEntityKey: fnKey, backendRawName: 'helper', evidence: 'raw-operand' }], unavailableReason: null },
    };
    const storeOp1: SirOperation = {
      ...operation('Binding.ModuleStore'), operationId: 'op_store1', sourceNodeId: 'op_store1', blockId: 'b0', order: 2,
      operandValueIds: ['v_fn'], operandRoles: ['value'], resultValueIds: [], effects: pure,
      immediates: [{ index: 0, value: '0', bitWidth: 16 }],
    };
    const extraOps: SirOperation[] = [];
    if (variant === 'duplicate-write') {
      extraOps.push({
        ...storeOp1, operationId: 'op_store2', sourceNodeId: 'op_store2', order: 3,
      });
    } else if (variant === 'reentrant-read') {
      extraOps.push({
        ...operation('Binding.LocalModuleLoad'), operationId: 'op_read_early', sourceNodeId: 'op_read_early', blockId: 'b0', order: 1,
        operandValueIds: [], operandRoles: [], resultValueIds: ['v_early'], effects: pure,
        immediates: [{ index: 0, value: '0', bitWidth: 16 }],
      });
    } else if (variant === 'user-call-before-store') {
      extraOps.push({
        ...operation('Dyn.Callarg0'), operationId: 'op_call', sourceNodeId: 'op_call', blockId: 'b0', order: 1,
        operandValueIds: ['v_fn'], operandRoles: ['callee'], resultValueIds: ['v_call'], effects: userCallEff,
      });
    }
    const retOp: SirOperation = {
      ...operation('Control.ReturnUndefined'), operationId: 'op_ret', sourceNodeId: 'op_ret', blockId: 'b0', order: 4,
      operandValueIds: [], operandRoles: [], resultValueIds: [], effects: pure,
    };
    const ops = [defFnOp, ...extraOps, storeOp1, retOp].sort((a, b) => a.order - b.order);
    const fnUsers = ops.filter(o => o.operandValueIds.includes('v_fn')).map(o => o.operationId);
    const mainFn: SirFunction = {
      functionId: 'fn_main', graphRevision: 1, rawFunctionEntityKey: mainKey, moduleName: 'L_entry;', name: 'func_main_0',
      role: 'top-level', target: 'dynamic', importStatus: 'complete', semantics: 'complete',
      entryBlockId: 'b0', endBlockId: 'b0', parameterValueIds: [],
      operations: ops,
      values: [
        { valueId: 'v_fn', sourceNodeId: 'v_fn', typeId: 0, definingOperationId: 'op_def', userOperationIds: fnUsers },
        ...(variant === 'reentrant-read' ? [{ valueId: 'v_early', sourceNodeId: 'v_early', typeId: 0, definingOperationId: 'op_read_early', userOperationIds: [] }] : []),
        ...(variant === 'user-call-before-store' ? [{ valueId: 'v_call', sourceNodeId: 'v_call', typeId: 0, definingOperationId: 'op_call', userOperationIds: [] }] : []),
      ],
      edges: [],
      blocks: [{
        blockId: 'b0', rpoIndex: 0, immediateDominatorBlockId: null,
        flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
        predecessorEdgeIds: [], successorEdgeIds: [], operationIds: ops.map(o => o.operationId),
      }],
    };
    const helperFn: SirFunction = {
      functionId: 'fn_helper', graphRevision: 1, rawFunctionEntityKey: fnKey, moduleName: 'L_entry;', name: 'helper',
      role: 'top-level', target: 'dynamic', importStatus: 'complete', semantics: 'complete',
      entryBlockId: 'hb0', endBlockId: 'hb0', parameterValueIds: [],
      operations: [{ ...retOp, operationId: 'op_hret', sourceNodeId: 'op_hret', blockId: 'hb0', order: 0 }],
      values: [], edges: [],
      blocks: [{
        blockId: 'hb0', rpoIndex: 0, immediateDominatorBlockId: null,
        flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
        predecessorEdgeIds: [], successorEdgeIds: [], operationIds: ['op_hret'],
      }],
    };
    const program: SirProgramV1 = {
      schemaVersion: 1, kind: 'sir-program', canonicalization: 'canonical-json-v1',
      sirId: 'sir:1', artifactId, sourceKind: 'raw-bytecode-cfg', sourceGraphSnapshotId: null,
      sourceBytecodeCfgSnapshotId: 'cfg:1', sourceRawSnapshotId: 'raw:1', importedGraphId: 'ig:1',
      profileId: 'openharmony-7.0-release-p0', status: 'complete', semantics: 'complete',
      functions: [mainFn, helperFn], originSets: [],
      coverage: { functions: 2, completeFunctions: 2, partialFunctions: 0, blocks: 2, edges: 0, operations: ops.length + 1, values: 1, exactOrigins: 0, boundPhiOperands: 0, totalPhiOperands: 0, loweredOperations: ops.length + 1, opaqueOperations: 0, unloweredOperations: 0 },
    };
    const imported = (request: string, target: string) => ({
      kind: 'regular' as const, recordIndex: 0, localName: 'other', importedName: 'other',
      moduleRequest: request, resolvedModuleName: target,
    });
    const context = buildRecoveryContextV1(artifactId, [], [
      { rawEntityKey: mainKey, entityId: '1', functionId: 'fn_main', moduleName: 'L_entry;', name: 'func_main_0',
        role: 'top-level', target: 'dynamic', parameterCount: 3, definitionSites: [], lexicalAccesses: [], environmentEvents: [] },
      { rawEntityKey: fnKey, entityId: '2', functionId: 'fn_helper', moduleName: 'L_entry;', name: 'helper',
        role: 'top-level', target: 'dynamic', parameterCount: 3, definitionSites: [], lexicalAccesses: [], environmentEvents: [] },
    ], [{ moduleName: 'L_entry;', moduleRecordEntityId: '1',
      imports: variant === 'cyclic-import' ? [imported('./dep', 'L_dep;')] : [], exports: [
      { kind: 'local', recordIndex: 0, localName: 'helper', exportedName: 'helper', importedName: null, moduleRequest: null, localCellIndex: 0, resolvedModuleName: 'L_entry;' },
    ] }, ...(variant === 'cyclic-import' ? [{
      moduleName: 'L_dep;', moduleRecordEntityId: '2', imports: [imported('./entry', 'L_entry;')], exports: [],
    }] : [])]);
    const bindingFacts = recoverBindingFacts([program], context, new Set(), undefined, { readable: true });
    return planUnitCreations([program], context, bindingFacts);
  };

  const clean = runPlan('clean');
  assert.deepEqual(new Set(clean.elidedModuleInitByTargetKey?.get(fnKey) ?? []), new Set(['op_store1', 'op_def']));
  assert.equal(runPlan('duplicate-write').elidedModuleInitByTargetKey?.has(fnKey) ?? false, false);
  assert.equal(runPlan('reentrant-read').elidedModuleInitByTargetKey?.has(fnKey) ?? false, false);
  assert.equal(runPlan('user-call-before-store').elidedModuleInitByTargetKey?.has(fnKey) ?? false, false);
  assert.equal(runPlan('cyclic-import').elidedModuleInitByTargetKey?.has(fnKey) ?? false, false);
});

test('pre-escape TDZ proof eliminates guards in hoisted namespace closures and rejects early escape or exception paths', () => {
  const artifactId = `sha256:${'e'.repeat(64)}`;
  const nsKey = `sha256:${'3'.repeat(64)}`;
  const fnKey = `sha256:${'4'.repeat(64)}`;
  const pure: EffectSummary = { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false,
    maySuspend: false, allocatesIdentity: false, orderBarrier: false };
  const userCallEff: EffectSummary = { reads: ['unknown'], writes: ['unknown'], mayInvokeUserCode: true, mayThrow: true,
    maySuspend: false, allocatesIdentity: false, orderBarrier: true };

  const runVariant = (variant: 'clean' | 'escaped-before-store' | 'called-via-slot-before-store' | 'non-readable' | 'exception-edge') => {
    const pushEnv: SirOperation = {
      ...operation('Environment.Push'), operationId: 'op_push', sourceNodeId: 'op_push', blockId: 'b0', order: 0,
      operandValueIds: [], operandRoles: [], resultValueIds: ['v_env'], effects: pure,
      immediates: [{ index: 0, value: '2', bitWidth: 8 }],
    };
    const defFn: SirOperation = {
      ...operation('Definition.Function'), operationId: 'op_def', sourceNodeId: 'op_def', blockId: 'b0', order: 1,
      operandValueIds: [], operandRoles: [], resultValueIds: ['v_fn'], effects: pure,
      payload: { status: 'complete', values: [{ kind: 'function', rawEntityKey: fnKey, backendRawName: 'helper', evidence: 'raw-operand' }], unavailableReason: null },
    };
    const storeFnSlot: SirOperation = {
      ...operation('Binding.LexicalStore'), operationId: 'op_store_fn', sourceNodeId: 'op_store_fn', blockId: 'b0', order: 2,
      operandValueIds: ['v_fn'], operandRoles: ['value'], resultValueIds: [], effects: pure,
      immediates: [{ index: 0, value: '0', bitWidth: 8 }, { index: 1, value: '0', bitWidth: 8 }],
    };
    const litTag: SirOperation = {
      ...operation('Literal.String'), operationId: 'op_lit', sourceNodeId: 'op_lit', blockId: 'b0', order: 5,
      operandValueIds: [], operandRoles: [], resultValueIds: ['v_tag'], effects: pure,
      payload: { status: 'complete', values: [{ kind: 'string', displayText: 'MainAbilityHelper', rawEntityKey: null, evidence: 'raw-operand' }], unavailableReason: null },
    };
    const storeTagSlot: SirOperation = {
      ...operation('Binding.LexicalStore'), operationId: 'op_store_tag', sourceNodeId: 'op_store_tag', blockId: 'b0', order: 6,
      operandValueIds: ['v_tag'], operandRoles: ['value'], resultValueIds: [], effects: pure,
      immediates: [{ index: 0, value: '0', bitWidth: 8 }, { index: 1, value: '1', bitWidth: 8 }],
    };
    const escapeOp: SirOperation = {
      ...operation('Dyn.Stobjbyname'), operationId: 'op_escape', sourceNodeId: 'op_escape', blockId: 'b0',
      order: variant === 'escaped-before-store' ? 3 : 7,
      operandValueIds: ['v_arg0', 'v_fn'], operandRoles: ['receiver', 'value'], resultValueIds: [], effects: userCallEff,
      payload: { status: 'complete', values: [{ kind: 'string', displayText: 'init', rawEntityKey: null, evidence: 'raw-operand' }], unavailableReason: null },
    };
    const extraOps: SirOperation[] = variant === 'called-via-slot-before-store' ? [
      {
        ...operation('Binding.LexicalLoad'), operationId: 'op_load_fn', sourceNodeId: 'op_load_fn', blockId: 'b0', order: 3,
        operandValueIds: [], operandRoles: [], resultValueIds: ['v_fn_loaded'], effects: pure,
        immediates: [{ index: 0, value: '0', bitWidth: 8 }, { index: 1, value: '0', bitWidth: 8 }],
      },
      {
        ...operation('Dyn.Callarg0'), operationId: 'op_call_fn', sourceNodeId: 'op_call_fn', blockId: 'b0', order: 4,
        operandValueIds: ['v_fn_loaded'], operandRoles: ['callee'], resultValueIds: ['v_call_res'], effects: userCallEff,
      },
    ] : [];
    const retOp: SirOperation = {
      ...operation('Control.ReturnUndefined'), operationId: 'op_ret', sourceNodeId: 'op_ret', blockId: 'b0', order: 8,
      operandValueIds: [], operandRoles: [], resultValueIds: [], effects: pure,
    };
    const ops = [pushEnv, defFn, storeFnSlot, ...extraOps, litTag, storeTagSlot, escapeOp, retOp].sort((a, b) => a.order - b.order);
    const nsFn: SirFunction = {
      functionId: 'fn_ns', graphRevision: 1, rawFunctionEntityKey: nsKey, moduleName: 'L_entry;', name: 'MainAbilityHelper',
      role: 'top-level', target: 'dynamic', importStatus: 'complete', semantics: 'complete',
      entryBlockId: 'b0', endBlockId: 'b0', parameterValueIds: ['v_arg0'],
      operations: ops,
      values: [
        { valueId: 'v_arg0', sourceNodeId: 'v_arg0', typeId: 0, definingOperationId: 'param:0', userOperationIds: ['op_escape'] },
        { valueId: 'v_env', sourceNodeId: 'v_env', typeId: 0, definingOperationId: 'op_push', userOperationIds: [] },
        { valueId: 'v_fn', sourceNodeId: 'v_fn', typeId: 0, definingOperationId: 'op_def', userOperationIds: ['op_store_fn', 'op_escape'] },
        { valueId: 'v_tag', sourceNodeId: 'v_tag', typeId: 0, definingOperationId: 'op_lit', userOperationIds: ['op_store_tag'] },
        ...(variant === 'called-via-slot-before-store' ? [
          { valueId: 'v_fn_loaded', sourceNodeId: 'v_fn_loaded', typeId: 0, definingOperationId: 'op_load_fn', userOperationIds: ['op_call_fn'] },
          { valueId: 'v_call_res', sourceNodeId: 'v_call_res', typeId: 0, definingOperationId: 'op_call_fn', userOperationIds: [] },
        ] : []),
      ],
      edges: variant === 'exception-edge' ? [{
        edgeId: 'e_ex', fromBlockId: 'b0', toBlockId: 'b_catch', successorIndex: 0, kind: 'exception', evidence: 'raw-exception-table',
      }] : [],
      blocks: [
        {
          blockId: 'b0', rpoIndex: 0, immediateDominatorBlockId: null,
          flags: { start: true, end: variant !== 'exception-edge', loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
          predecessorEdgeIds: [], successorEdgeIds: variant === 'exception-edge' ? ['e_ex'] : [], operationIds: ops.map(o => o.operationId),
        },
        ...(variant === 'exception-edge' ? [{
          blockId: 'b_catch', rpoIndex: 1, immediateDominatorBlockId: 'b0',
          flags: { start: false, end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: true, catchBody: true },
          predecessorEdgeIds: ['e_ex'], successorEdgeIds: [], operationIds: ['op_catch_ret'],
        }] : []),
      ],
    };
    if (variant === 'exception-edge') {
      (nsFn.operations as SirOperation[]).push({
        ...retOp, operationId: 'op_catch_ret', sourceNodeId: 'op_catch_ret', blockId: 'b_catch', order: 9,
      });
    }
    const helperLoad: SirOperation = {
      ...operation('Binding.LexicalLoad'), operationId: 'op_hload', sourceNodeId: 'op_hload', blockId: 'hb0', order: 0,
      operandValueIds: [], operandRoles: [], resultValueIds: ['v_hval'], effects: pure,
      immediates: [{ index: 0, value: '0', bitWidth: 8 }, { index: 1, value: '1', bitWidth: 8 }],
    };
    const helperGuard: SirOperation = {
      ...operation('Guard.DefinedLexical'), operationId: 'op_hguard', sourceNodeId: 'op_hguard', blockId: 'hb0', order: 1,
      operandValueIds: ['v_hval'], operandRoles: ['value'], resultValueIds: ['v_hchecked'], effects: pure,
      payload: { status: 'complete', values: [{ kind: 'string', displayText: 'TAG', rawEntityKey: null, evidence: 'raw-operand' }], unavailableReason: null },
    };
    const helperRet: SirOperation = {
      ...operation('Control.Return'), operationId: 'op_hret', sourceNodeId: 'op_hret', blockId: 'hb0', order: 2,
      operandValueIds: ['v_hchecked'], operandRoles: ['value'], resultValueIds: [], effects: pure,
    };
    const helperFn: SirFunction = {
      functionId: 'fn_helper', graphRevision: 1, rawFunctionEntityKey: fnKey, moduleName: 'L_entry;', name: 'helper',
      role: 'nested', target: 'dynamic', importStatus: 'complete', semantics: 'complete',
      entryBlockId: 'hb0', endBlockId: 'hb0', parameterValueIds: [],
      operations: [helperLoad, helperGuard, helperRet],
      values: [
        { valueId: 'v_hval', sourceNodeId: 'v_hval', typeId: 0, definingOperationId: 'op_hload', userOperationIds: ['op_hguard'] },
        { valueId: 'v_hchecked', sourceNodeId: 'v_hchecked', typeId: 0, definingOperationId: 'op_hguard', userOperationIds: ['op_hret'] },
      ],
      edges: [],
      blocks: [{
        blockId: 'hb0', rpoIndex: 0, immediateDominatorBlockId: null,
        flags: { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
        predecessorEdgeIds: [], successorEdgeIds: [], operationIds: ['op_hload', 'op_hguard', 'op_hret'],
      }],
    };
    const program: SirProgramV1 = {
      schemaVersion: 1, kind: 'sir-program', canonicalization: 'canonical-json-v1',
      sirId: 'sir:2', artifactId, sourceKind: 'raw-bytecode-cfg', sourceGraphSnapshotId: null,
      sourceBytecodeCfgSnapshotId: 'cfg:2', sourceRawSnapshotId: 'raw:2', importedGraphId: 'ig:2',
      profileId: 'openharmony-7.0-release-p0', status: 'complete', semantics: 'complete',
      functions: [nsFn, helperFn], originSets: [],
      coverage: { functions: 2, completeFunctions: 2, partialFunctions: 0, blocks: nsFn.blocks.length + 1, edges: nsFn.edges.length, operations: nsFn.operations.length + 3, values: nsFn.values.length + 2, exactOrigins: 0, boundPhiOperands: 0, totalPhiOperands: 0, loweredOperations: nsFn.operations.length + 3, opaqueOperations: 0, unloweredOperations: 0 },
    };
    const context = buildRecoveryContextV1(artifactId, [], [
      { rawEntityKey: nsKey, entityId: '1', functionId: 'fn_ns', moduleName: 'L_entry;', name: 'MainAbilityHelper',
        role: 'top-level', target: 'dynamic', parameterCount: 4, definitionSites: [], lexicalAccesses: [], environmentEvents: [] },
      { rawEntityKey: fnKey, entityId: '2', functionId: 'fn_helper', moduleName: 'L_entry;', name: 'helper',
        role: 'nested', target: 'dynamic', parameterCount: 3, definitionSites: [{
          ownerRawEntityKey: nsKey, operationId: 'op_def', kind: 'function',
        }], lexicalAccesses: [], environmentEvents: [] },
    ], []);
    const facts = recoverBindingFacts([program], context, new Set(), undefined, { readable: variant !== 'non-readable' });
    return facts.functions.get('fn_helper')!.initializedGuards.has('op_hguard');
  };

  assert.equal(runVariant('clean'), true);
  assert.equal(runVariant('escaped-before-store'), false);
  assert.equal(runVariant('called-via-slot-before-store'), false);
  assert.equal(runVariant('non-readable'), false);
  assert.equal(runVariant('exception-edge'), false);
});
