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
