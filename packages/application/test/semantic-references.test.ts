import assert from 'node:assert/strict';
import test from 'node:test';
import type { SirFunction, SirOperation, SirPayload, SirProgramV1 } from '@arkreverse/sir';
import { createSemanticReferenceAnalyzer } from '../src/semantic-references.js';
import type { BaselineCatalogInput, BaselineCatalogUnit, BaselineCatalogFunction } from '../src/baseline-indexer.js';
const ref = (key: string): SirPayload => ({ kind: 'function', rawEntityKey: key, backendRawName: key, evidence: 'raw-operand' });
const str = (name: string): SirPayload => ({ kind: 'string', rawEntityKey: null, displayText: name, evidence: 'raw-operand' });
const op = (id: string, kind: string, inputs: Record<string, string> = {}, payload: SirPayload[] = [], slot?: number): SirOperation => ({
  operationId: id, sourceNodeId: id, kind, blockId: 'entry', order: Number(id.replace(/\D/g,'')) || 0,
  opcode: { isa: 'dynamic', value: 0, name: kind }, conditionCode: null, operandRoles: Object.keys(inputs),
  operandValueIds: Object.values(inputs), resultValueIds: [id], immediates: slot === undefined ? [] : [{index:0,value:String(slot),bitWidth:8}],
  payload: { status: 'complete', values: payload, unavailableReason: null }, phiOperands: [], semanticStatus: 'lowered',
  effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false, maySuspend: false, allocatesIdentity: false, orderBarrier: false },
  lowering: { ruleId: 'fixture', catalogOpcodeName: kind, catalogSemanticsStatus: 'official', reason: 'controlled graph' }, originSetIds: [id],
});
const program = (key: string, operations: SirOperation[], parameters: string[] = []): SirProgramV1 => ({
  functions: [{ functionId: key, rawFunctionEntityKey: key, parameterValueIds: parameters, operations, blocks: [], edges: [], values: [] } as unknown as SirFunction],
  originSets: operations.map((op, i) => ({ originSetId: op.operationId, pcRanges: [{ startPc: String(i), endPcExclusive: String(i+1) }] })),
} as unknown as SirProgramV1);
const fn = (key: string, extra: Partial<BaselineCatalogFunction> = {}): BaselineCatalogFunction => ({entityKey:key, originalEntityId:key, displayName:key, hasBody:true,...extra});
const unit = (moduleName: string, functions: BaselineCatalogFunction[] = []): BaselineCatalogUnit => ({
  sourceUnitKey: moduleName, moduleName, logicalPath: moduleName, imports: [], exports: [], classes: [], functions, internalFunctions: [],
});
const catalog = (units: BaselineCatalogUnit[]): BaselineCatalogInput => ({ schemaVersion:1, kind:'source-unit-catalog',
  catalogId:'catalog', artifactId:'artifact', enumerationComplete:true, counts:{functions:0}, units });

test('SSA calls distinguish creation, invocation, branch candidates, loops and unknown inputs', async()=>{
  const u=unit('module',[fn('caller'),fn('a'),fn('b')]);
  const analyze=createSemanticReferenceAnalyzer(catalog([u]),async()=>{throw Error('unexpected load');});
  const p=program('caller',[op('a','Definition.Function',{},[ref('a')]),op('b','Definition.Function',{},[ref('b')]),
    op('phi','Core.Phi',{left:'a',right:'b'}),op('call','Dyn.Callarg0',{callee:'phi'}),
    op('loop','Core.Phi',{entry:'a',back:'loop'}),op('loopCall','Dyn.Callarg0',{callee:'loop'}),
    op('partial','Core.Phi',{known:'a',unknown:'missing'}),op('unknownCall','Dyn.Callarg0',{callee:'partial'})]);
  const result=await analyze(p,u);
  assert.deepEqual(result.filter(r=>r.pc===3).map(r=>[r.targetKey,r.relation,r.certainty]),[['a','call','candidate'],['b','call','candidate']]);
  assert.deepEqual(result.filter(r=>r.pc===5).map(r=>[r.targetKey,r.certainty]),[['a','exact']]);
  assert.deepEqual(result.filter(r=>r.pc===7).map(r=>[r.targetKey,r.certainty]),[['a','candidate'],[null,'unresolved']]);
  assert.ok(result.every(r=>r.pc!==0&&r.pc!==1),'creating a function is not a call');
});

test('bundle imports and barrel exports resolve namespace methods through their actual property writes',async()=>{
  const ns={...unit('Lapp/Util;'),functions:[],internalFunctions:[fn('ns',{displayName:'Util',originalName:'#&#Util'}),fn('run')],
    exports:[{kind:'local',localName:'Util',exportedName:'Util',localCellIndex:0,moduleRequest:null}]};
  const barrel={...unit('Lapp/index;'),exports:[{kind:'indirect',exportedName:'Alias',importedName:'Util',moduleRequest:'@bundle:app/Util',resolvedModuleName:null}]};
  const caller={...unit('Lapp/Entry;',[fn('caller')]),imports:[{kind:'regular',recordIndex:0,moduleRequest:'@bundle:app/index',importedName:'Alias'}]};
  let loads=0;
  const analyze=createSemanticReferenceAnalyzer(catalog([ns,barrel,caller]),async key=>{
    assert.equal(key,'ns');loads++;
    return program('ns',[op('f','Core.Parameter'),op('n','Core.Parameter'),op('this','Core.Parameter'),op('arg','Core.Parameter'),
      op('method','Definition.Function',{},[ref('run')]),op('store','Dyn.Stobjbyname',{receiver:'arg',value:'method'},[str('run')])],['f','n','this','arg']);
  });
  const p=program('caller',[op('import','Binding.LazyModuleLoad',{},[],0),op('member','Dyn.Ldobjbyname',{receiver:'import'},[str('run')]),
    op('call','Dyn.Callthis0',{callee:'member',receiver:'import'}),op('second','Dyn.Callthis0',{callee:'member',receiver:'import'})]);
  const result=await analyze(p,caller);
  assert.deepEqual(result.filter(r=>r.relation==='call').map(r=>[r.targetKey,r.certainty]),[['run','candidate'],['run','candidate']]);
  assert.ok(result.some(r=>r.relation==='read'&&r.targetKey==='ns'));
  assert.equal(loads,1,'only compact namespace summaries are cached');
});

test('class identity separates static and instance members, inherited methods and unrelated receivers',async()=>{
  const base={classUnitKey:'baseClass',displayName:'Base',constructor:fn('base'),baseClass:null,
    methods:[fn('static',{displayName:'run',memberKind:'static-method',staticMember:true}),fn('instance',{displayName:'run',memberKind:'method'})]};
  const child={classUnitKey:'childClass',displayName:'Child',constructor:fn('child'),methods:[],
    baseClass:{targetClassUnitKey:'baseClass',displayName:'Base',certainty:'exact' as const}};
  const u={...unit('module',[fn('caller')]),classes:[base,child]};
  const analyze=createSemanticReferenceAnalyzer(catalog([u]),async()=>{throw Error('unexpected load');});
  const p=program('caller',[op('cls','Definition.Class',{},[ref('child')]),op('obj','Dyn.Newobjrange',{constructor:'cls'}),
    op('staticGet','Dyn.Ldobjbyname',{receiver:'cls'},[str('run')]),op('staticCall','Dyn.Callthis0',{callee:'staticGet',receiver:'cls'}),
    op('instanceGet','Dyn.Ldobjbyname',{receiver:'obj'},[str('run')]),op('instanceCall','Dyn.Callthis0',{callee:'instanceGet',receiver:'obj'}),
    op('unrelated','Core.Parameter'),op('otherGet','Dyn.Ldobjbyname',{receiver:'unrelated'},[str('run')]),op('otherCall','Dyn.Callthis0',{callee:'otherGet',receiver:'unrelated'})]);
  const result=await analyze(p,u);
  assert.ok(result.some(r=>r.relation==='construct'&&r.targetKey==='child'));
  assert.deepEqual(result.filter(r=>r.relation==='call').map(r=>r.targetKey),['static','instance',null]);
});

const fnGraph = (
  key: string,
  operations: SirOperation[],
  options: {
    readonly parameters?: readonly string[];
    readonly blocks?: readonly { readonly blockId: string; readonly operationIds: readonly string[]; readonly successorEdgeIds?: readonly string[] }[];
    readonly edges?: readonly { readonly edgeId: string; readonly fromBlockId: string; readonly toBlockId: string; readonly kind: string }[];
  } = {},
): SirProgramV1 => {
  const blocks = options.blocks ?? [{ blockId: 'entry', operationIds: operations.map(o => o.operationId), successorEdgeIds: [] }];
  const edges = options.edges ?? [];
  return {
    functions: [{
      functionId: key,
      rawFunctionEntityKey: key,
      entryBlockId: blocks[0]?.blockId ?? null,
      parameterValueIds: options.parameters ?? [],
      operations,
      blocks: blocks.map(b => ({
        blockId: b.blockId,
        kind: 'normal',
        predecessorEdgeIds: edges.filter(e => e.toBlockId === b.blockId).map(e => e.edgeId),
        successorEdgeIds: b.successorEdgeIds ?? edges.filter(e => e.fromBlockId === b.blockId).map(e => e.edgeId),
        operationIds: b.operationIds,
      })),
      edges: edges.map(e => ({ ...e, conditionValueId: null, branchValue: null })),
      values: [],
    } as unknown as SirFunction],
    originSets: operations.map((item, i) => ({ originSetId: item.operationId, pcRanges: [{ startPc: String(i), endPcExclusive: String(i + 1) }] })),
  } as unknown as SirProgramV1;
};

const lexOp = (
  id: string,
  kind: 'Environment.Push' | 'Environment.Pop' | 'Binding.LexicalStore' | 'Binding.LexicalLoad',
  immediates: readonly number[],
  inputs: Record<string, string> = {},
  blockId = 'entry',
): SirOperation => ({
  ...op(id, kind, inputs),
  blockId,
  immediates: immediates.map((val, index) => ({ index, value: String(val), bitWidth: 8 })),
});

test('SourceUnit v4 resolves captured `this`, same-file lexical class static calls, class fields, callback registration, and async await continuations inside closures', async () => {
  const guardClass = {
    classUnitKey: 'guardClassUnit',
    displayName: 'BridgePageUrlGuard',
    constructor: fn('guardCtor', { displayName: 'BridgePageUrlGuard' }),
    baseClass: null,
    methods: [fn('guardCheck', { displayName: 'checkOrigin', memberKind: 'method' })],
  };
  const baseActionClass = {
    classUnitKey: 'baseActionUnit',
    displayName: 'BaseAction',
    constructor: fn('baseActionCtor', { displayName: 'BaseAction' }),
    baseClass: null,
    methods: [],
  };
  const invokerClass = {
    classUnitKey: 'invokerClassUnit',
    displayName: 'BridgeJsInvoker',
    constructor: fn('invokerCtor', { displayName: 'BridgeJsInvoker' }),
    baseClass: null,
    methods: [
      fn('registerActions', { displayName: 'registerActions', memberKind: 'method' }),
      fn('allowSamePageHost', { displayName: 'allowSamePageHost', memberKind: 'method' }),
      fn('readInjectData', { displayName: 'readInjectData', memberKind: 'static-method', staticMember: true }),
    ],
  };
  const u: BaselineCatalogUnit = {
    ...unit('Lthunder/BridgeJsInvoker;', [fn('func_main_0', { originalName: 'func_main_0', displayName: 'func_main_0' })]),
    classes: [guardClass, baseActionClass, invokerClass],
    internalFunctions: [fn('asyncActionClosure', { displayName: 'anonymous' })],
  };

  const analyzer = createSemanticReferenceAnalyzer(
    catalog([u]),
    async () => { throw new Error('unexpected external load'); },
    { maxUnresolvedMemberCandidates: 8 },
  );

  // 1) Module initializer `func_main_0`: pushes module lexical frame (3 slots) and stores Guard, BaseAction, BridgeJsInvoker
  const mainGraph = fnGraph('func_main_0', [
    lexOp('m0', 'Environment.Push', [3]),
    op('m1', 'Definition.Class', {}, [ref('guardCtor')]),
    lexOp('m2', 'Binding.LexicalStore', [0, 0], { value: 'm1' }),
    op('m3', 'Definition.Class', {}, [ref('baseActionCtor')]),
    lexOp('m4', 'Binding.LexicalStore', [0, 1], { value: 'm3' }),
    op('m5', 'Definition.Class', {}, [ref('invokerCtor')]),
    lexOp('m6', 'Binding.LexicalStore', [0, 2], { value: 'm5' }),
  ]);

  // 2) Constructor `invokerCtor`: initializes `this.guard = new BridgePageUrlGuard()`
  const ctorGraph = fnGraph('invokerCtor', [
    op('c0', 'Core.Parameter'),
    op('c1', 'Core.Parameter'),
    op('c2', 'Core.Parameter'), // `this` -> instance of BridgeJsInvoker
    lexOp('c3', 'Binding.LexicalLoad', [0, 0]), // loads Guard class from func_main_0 slot 0
    op('c4', 'Dyn.Newobjrange', { constructor: 'c3' }),
    op('c5', 'Dyn.Stobjbyname', { receiver: 'c2', value: 'c4' }, [str('guard')]),
  ], { parameters: ['c0', 'c1', 'c2'] });

  // 3) Method `registerActions`: stores `const tmp2 = this` into lexical frame, defines `asyncActionClosure`,
  //    and registers `new BaseAction(asyncActionClosure)`!
  const registerGraph = fnGraph('registerActions', [
    op('r0', 'Core.Parameter'),
    op('r1', 'Core.Parameter'),
    op('r2', 'Core.Parameter'), // `this` -> instance of BridgeJsInvoker
    lexOp('r3', 'Environment.Push', [1]),
    lexOp('r4', 'Binding.LexicalStore', [0, 0], { value: 'r2' }), // tmp2 = this
    lexOp('r5', 'Binding.LexicalLoad', [1, 1]), // loads BaseAction from func_main_0 (level 1, slot 1)
    op('r6', 'Definition.Function', {}, [ref('asyncActionClosure')]),
    op('r7', 'Dyn.Newobjrange', { constructor: 'r5', argument0: 'r6' }),
  ], { parameters: ['r0', 'r1', 'r2'] });

  // 4) Inner `async function` closure: suspends/resumes across `await`, then calls:
  //    - `tmp2.allowSamePageHost(...)` (captured outer `this` via level 0, slot 0)
  //    - `BridgeJsInvoker.readInjectData(...)` (same-file lexical class via level 1, slot 2)
  //    - `tmp2.guard.checkOrigin(...)` (instance field flow through captured `this`)
  //    - `arg0.allowSamePageHost(...)` (dynamic untyped parameter -> bounded `unresolved` member fallback)
  const closureOps: SirOperation[] = [
    { ...op('k0', 'Core.Parameter'), blockId: 'b0' },
    { ...op('k1', 'Core.Parameter'), blockId: 'b0' },
    { ...op('k2', 'Core.Parameter'), blockId: 'b0' },
    { ...op('k3', 'Core.Parameter'), blockId: 'b0' }, // arg0 (untyped dynamic input)
    { ...op('k4', 'Async.Enter'), blockId: 'b0' },
    { ...op('k5', 'Async.AwaitUncaught', { promise: 'k3' }), blockId: 'b0' },
    { ...op('k6', 'Generator.Suspend', { value: 'k5' }), blockId: 'b0' },
    { ...op('k7', 'Generator.Resume', { generator: 'k4' }), blockId: 'b1' },
    { ...op('k8', 'Generator.GetResumeMode', { generator: 'k4' }), blockId: 'b1' },
    // After `await`:
    lexOp('k9', 'Binding.LexicalLoad', [0, 0], {}, 'b1'), // tmp2 (outer `this`)
    { ...op('k10', 'Dyn.Ldobjbyname', { receiver: 'k9' }, [str('allowSamePageHost')]), blockId: 'b1' },
    { ...op('k11', 'Dyn.Callthis1', { callee: 'k10', receiver: 'k9', argument0: 'k3' }), blockId: 'b1' },
    lexOp('k12', 'Binding.LexicalLoad', [1, 2], {}, 'b1'), // BridgeJsInvoker class from func_main_0
    { ...op('k13', 'Dyn.Ldobjbyname', { receiver: 'k12' }, [str('readInjectData')]), blockId: 'b1' },
    { ...op('k14', 'Dyn.Callthis1', { callee: 'k13', receiver: 'k12', argument0: 'k3' }), blockId: 'b1' },
    { ...op('k15', 'Dyn.Ldobjbyname', { receiver: 'k9' }, [str('guard')]), blockId: 'b1' },
    { ...op('k16', 'Dyn.Ldobjbyname', { receiver: 'k15' }, [str('checkOrigin')]), blockId: 'b1' },
    { ...op('k17', 'Dyn.Callthis0', { callee: 'k16', receiver: 'k15' }), blockId: 'b1' },
    { ...op('k18', 'Dyn.Ldobjbyname', { receiver: 'k3' }, [str('allowSamePageHost')]), blockId: 'b1' },
    { ...op('k19', 'Dyn.Callthis0', { callee: 'k18', receiver: 'k3' }), blockId: 'b1' },
  ];
  const closureGraph = fnGraph('asyncActionClosure', closureOps, {
    parameters: ['k0', 'k1', 'k2', 'k3'],
    blocks: [
      { blockId: 'b0', operationIds: ['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6'], successorEdgeIds: ['e0'] },
      { blockId: 'b1', operationIds: ['k7', 'k8', 'k9', 'k10', 'k11', 'k12', 'k13', 'k14', 'k15', 'k16', 'k17', 'k18', 'k19'], successorEdgeIds: [] },
    ],
    edges: [{ edgeId: 'e0', fromBlockId: 'b0', toBlockId: 'b1', kind: 'normal' }],
  });

  const { referencesByFunction, closureParents } = await analyzer.analyzeUnit([
    { functionKey: 'invokerCtor', graph: ctorGraph },
    { functionKey: 'registerActions', graph: registerGraph },
    { functionKey: 'func_main_0', graph: mainGraph },
    { functionKey: 'asyncActionClosure', graph: closureGraph },
  ], u);

  assert.equal(closureParents.get('asyncActionClosure'), 'registerActions');

  const regRefs = referencesByFunction.get('registerActions') ?? [];
  assert.ok(regRefs.some(r => r.relation === 'construct' && r.targetKey === 'baseActionCtor'));
  assert.ok(regRefs.some(r => r.relation === 'call' && r.targetKey === 'asyncActionClosure' && r.certainty === 'candidate' && r.targetText === 'callback'),
    'passing closure into new BaseAction(closure) must emit a candidate callback edge');

  const closureRefs = referencesByFunction.get('asyncActionClosure') ?? [];
  // Experiment 1: captured `this` (`tmp2.allowSamePageHost`) inside async closure after `await`
  assert.ok(closureRefs.some(r => r.relation === 'call' && r.targetKey === 'allowSamePageHost' && r.certainty === 'candidate' && r.pc === 11));
  // Experiment 2: same-file class static call (`BridgeJsInvoker.readInjectData`) inside async closure after `await`
  assert.ok(closureRefs.some(r => r.relation === 'call' && r.targetKey === 'readInjectData' && r.certainty === 'candidate' && r.pc === 14));
  // Class field flow (`tmp2.guard.checkOrigin`)
  assert.ok(closureRefs.some(r => r.relation === 'call' && r.targetKey === 'guardCheck' && r.certainty === 'candidate' && r.pc === 17));
  // Unresolved dynamic receiver fallback (`arg0.allowSamePageHost`)
  assert.ok(closureRefs.some(r => r.relation === 'call' && r.targetKey === null && r.certainty === 'unresolved' && r.targetText === 'unresolved:Dyn.Callthis0:allowSamePageHost' && r.pc === 19));
  assert.ok(closureRefs.some(r => r.relation === 'call' && r.targetKey === 'allowSamePageHost' && r.certainty === 'unresolved' && r.targetText === 'member:allowSamePageHost' && r.pc === 19));
});
