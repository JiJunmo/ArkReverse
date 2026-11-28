import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as ts from 'typescript';
import { analyzeSir, buildSir, buildSirAst, canonicalHash, lowerSir, scheduleSir, structureSir,
  type AstFunctionPlan, type ImportedGraphV1, type SirAstV1, type SirFunction,
  type SirOperation, type SirOriginSet, type SirProgramV1 } from "@arkreverse/sir";
import { buildRecoveryContextV1, recoverBindingFacts, recoverImportBindings } from "@arkreverse/recover";
import { createImportReadRuntimeHelper, printJavaScriptApplication, printJavaScriptSource, validateJavaScriptSource } from "../src/index.js";

const artifactId = `sha256:${"a".repeat(64)}`;
const sirId = `sha256:${"b".repeat(64)}`;
const origin = makeOrigin();

test("unreachable missing global payload does not invalidate an otherwise complete function", () => {
  const fn = functionFixture("dead-global", "deadGlobal", ["entry", "dead"], [
    stringOperation("alive", "entry", "alive"), operation("return", "entry", "Control.Return", ["alive"], ["value"]),
    operation("missing-global", "dead", "Dyn.Tryldglobalbyname", [], []),
  ], [], []);
  const { program, ast } = sourceFixture(fn, planFixture(fn, []));
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fn.functionId, entityId: "1",
    functionId: fn.functionId, moduleName: "entry", name: "deadGlobal", role: "top-level", target: "dynamic",
    parameterCount: 3, definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.equal(source.functions[0]?.status, "emitted", source.functions[0]?.reasons.join(";"));
  assert.match(source.text, /return "alive"/);
});

test("semantic captures keep initialization checks and join every creation environment", () => {
  const parentKey = "capture-owner", childKey = "capture-child";
  const push = { ...operation("environment", "entry", "Environment.Push", [], []),
    immediates: [{ index: 0, value: "1", bitWidth: 8 }] };
  const create = { ...operation("closure", "entry", "Definition.Function", [], []),
    payload: { status: "complete" as const, values: [{ kind: "function" as const, rawEntityKey: childKey,
      backendRawName: "child", evidence: "raw-operand" as const }], unavailableReason: null } };
  const write = { ...operation("write", "entry", "Binding.LexicalStore", ["text"], ["value"]),
    immediates: [{ index: 0, value: "0", bitWidth: 8 }, { index: 1, value: "0", bitWidth: 8 }] };
  const read = { ...operation("read", "child-entry", "Binding.LexicalLoad", [], []),
    immediates: [{ index: 0, value: "0", bitWidth: 8 }, { index: 1, value: "0", bitWidth: 8 }] };
  const guard = operation("check", "child-entry", "Guard.DefinedLexical", ["read"], ["value"]);
  const child = functionFixture(childKey, "child", ["child-entry"], [read, guard], [], []);
  const context = buildRecoveryContextV1(artifactId, [], [
    { rawEntityKey: parentKey, entityId: "1", functionId: parentKey, moduleName: "entry",
      name: "owner", role: "method", target: "dynamic", parameterCount: 3,
      definitionSites: [], lexicalAccesses: [], environmentEvents: [] },
    { rawEntityKey: childKey, entityId: "2", functionId: childKey, moduleName: "entry",
      name: "child", role: "anonymous", target: "dynamic", parameterCount: 3,
      definitionSites: [{ ownerRawEntityKey: parentKey, operationId: create.operationId, kind: "function" }],
      lexicalAccesses: [], environmentEvents: [] },
  ]);
  const asProgram = (fn: SirFunction) => sourceFixture(fn, planFixture(fn, [])).program;
  const parent = functionFixture(parentKey, "owner", ["entry"],
    [push, create, stringOperation("text", "entry", "capture0"), write], [], []);
  const facts = recoverBindingFacts([asProgram(parent), asProgram(child)], context, new Set(["capture0"]));
  const childPlan = facts.functions.get(childKey)!;
  assert.ok(childPlan.reads.has(read.operationId));
  assert.equal(childPlan.initializedGuards.has(guard.operationId), false);
  assert.notEqual(facts.cells[0]!.name, "capture0");
  const secondPush = { ...push, operationId: "op:second-environment", resultValueIds: ["second-environment"] };
  const secondCreate = { ...create, operationId: "op:second-closure", resultValueIds: ["second-closure"] };
  const changed = { ...parent, operations: [...parent.operations, secondPush, secondCreate],
    blocks: parent.blocks.map(block => ({ ...block, operationIds: [...block.operationIds,
      secondPush.operationId, secondCreate.operationId] })) };
  const ambiguous = recoverBindingFacts([asProgram(changed), asProgram(child)], context);
  assert.equal(ambiguous.functions.get(childKey)!.reads.has(read.operationId), false);
  assert.ok(ambiguous.diagnostics.some(item => item.code === "ENVIRONMENT_JOIN_AMBIGUOUS"));
});

test('an ambiguous writer retains only its possible slot, not a safe sibling', () => {
  const parentKey = 'partial-owner', childKey = 'partial-child';
  const push = { ...operation('partial-env', 'entry', 'Environment.Push', [], []), immediates: [{index:0,value:'2',bitWidth:8}] };
  const create = { ...operation('partial-create', 'entry', 'Definition.Function', [], []), payload: {status:'complete' as const,
    values:[{kind:'function' as const,rawEntityKey:childKey,backendRawName:'child',evidence:'raw-operand' as const}], unavailableReason:null} };
  const store = (id: string, block: string, slot: number, value: string) => ({...operation(id,block,'Binding.LexicalStore',[value],['value']),
    immediates:[{index:0,value:'0',bitWidth:8},{index:1,value:String(slot),bitWidth:8}]});
  const read = {...operation('partial-read','entry','Binding.LexicalLoad',[],[]),immediates:[{index:0,value:'0',bitWidth:8},{index:1,value:'1',bitWidth:8}]};
  const parent = functionFixture(parentKey,'owner',['entry'],[push,stringOperation('partial-text','entry','value'),
    store('partial-bad','entry',0,'partial-text'),store('partial-good','entry',1,'partial-text'),read,create,
    {...push,operationId:'op:partial-env2',resultValueIds:['partial-env2']},
    {...create,operationId:'op:partial-create2',resultValueIds:['partial-create2']}],[],[]);
  const child = functionFixture(childKey,'child',['child-entry'],[stringOperation('child-text','child-entry','changed'),
    store('child-write','child-entry',0,'child-text')],[],[]);
  const context = buildRecoveryContextV1(artifactId,[],[
    {rawEntityKey:parentKey,entityId:'1',functionId:parentKey,moduleName:'entry',name:'owner',role:'method',target:'dynamic',parameterCount:3,
      definitionSites:[],lexicalAccesses:[],environmentEvents:[]},
    {rawEntityKey:childKey,entityId:'2',functionId:childKey,moduleName:'entry',name:'child',role:'anonymous',target:'dynamic',parameterCount:3,
      definitionSites:[{ownerRawEntityKey:parentKey,operationId:create.operationId,kind:'function'}],lexicalAccesses:[],environmentEvents:[]},
  ]);
  const programs = [parent,child].map(fn=>sourceFixture(fn,planFixture(fn,[])).program);
  const facts = recoverBindingFacts(programs,context);
  assert.ok(facts.functions.get(parentKey)!.reads.has(read.operationId));
  assert.ok(facts.cells.some(cell=>cell.slot===1));
  assert.ok(!facts.cells.some(cell=>cell.slot===0));
  assert.ok(!facts.functions.get(childKey)!.writes.size);
});

test('a separated guard keeps error timing and an unknown import slot stays unresolved', () => {
  const load = {...operation('import-read','entry','Binding.ExternalModuleLoad',[],[]),immediates:[{index:0,value:'0',bitWidth:8}]};
  const guard = {...operation('import-guard','entry','Guard.DefinedLexical',['import-read'],['value']),payload:{status:'complete' as const,
    values:[{kind:'string' as const,displayText:'value',rawEntityKey:null,evidence:'raw-operand' as const}],unavailableReason:null}};
  const effects = {...operation('observe','entry','Dyn.Callarg0',[],[]),effects:{reads:[],writes:[],mayInvokeUserCode:true,mayThrow:true,maySuspend:false,allocatesIdentity:false,orderBarrier:true}} as SirOperation;
  const fn = functionFixture('import-owner','read',['entry'],[load,effects,guard],[],[]);
  const context=buildRecoveryContextV1(artifactId,[],[],[{moduleName:'entry',moduleRecordEntityId:'1',moduleRequests:['dep'],imports:[
    {kind:'regular',recordIndex:0,localName:'value',importedName:'value',moduleRequest:'dep',resolvedModuleName:null}],exports:[]}]);
  const plan=recoverImportBindings([sourceFixture(fn,planFixture(fn,[])).program],context,new Set());
  const expression=plan.reads.get(load.operationId)!;
  assert.equal(expression.kind,'intrinsic-import-read');
  assert.ok(!('checkName' in expression)); assert.equal(plan.removedGuards.size,0);
  assert.equal(plan.events[0]!.fusedCheck,false);
  assert.equal(recoverBindingFacts([sourceFixture(fn,planFixture(fn,[])).program],context).functions.get(fn.functionId)!.initializedGuards.has(guard.operationId),false);
  const secondRead = {...load,operationId:'op:second-import-read',resultValueIds:['second-import-read']};
  const secondGuard = {...guard,operationId:'op:second-import-guard',resultValueIds:['second-import-guard'],operandValueIds:['second-import-read']};
  const mixed = functionFixture('import-owner','read',['entry'],[load,effects,guard,secondRead,secondGuard],[],[]);
  const combined = recoverImportBindings([sourceFixture(mixed,planFixture(mixed,[])).program],context,new Set());
  assert.deepEqual(combined.events.map(e=>e.representation),['deferred','native']);
  assert.equal(combined.bindings[0]!.native,true); assert.ok(combined.bindings[0]!.descriptorName);
  const unknown=functionFixture('import-owner','read',['entry'],[{...load,immediates:[{index:0,value:'99',bitWidth:8}]},guard],[],[]);
  const unresolved=recoverImportBindings([sourceFixture(unknown,planFixture(unknown,[])).program],context,new Set());
  assert.equal(unresolved.reads.size,0); assert.equal(unresolved.removedGuards.size,0);
});

test('import checks cross pure branches but not effects, exits, cycles or changed handlers', () => {
  const load = { ...operation('path-load','entry','Binding.ExternalModuleLoad',[],[]), immediates: [{index:0,value:'0',bitWidth:8}] };
  const guard = operation('path-guard','check','Guard.DefinedLexical',['path-load'],['value']);
  const context = buildRecoveryContextV1(artifactId,[],[],[{moduleName:'entry',moduleRecordEntityId:'1',imports:[
    {kind:'regular',recordIndex:0,localName:'value',importedName:'value',moduleRequest:'dep',resolvedModuleName:null}],exports:[]}]);
  const ops = [operation('choice','entry','Core.Parameter',[],[],3),load,
    operation('branch','entry','Control.If',['choice'],['condition']),
    operation('left-jump','left','Control.Jump',[],[]),stringOperation('right-literal','right','pure'),
    operation('right-jump','right','Control.Jump',[],[]),guard,
    operation('path-return','check','Control.Return',['path-load'],['value'])];
  const edges = [edge('yes','entry','left',0,'true'),edge('no','entry','right',1,'false'),
    edge('left-check','left','check',0,'fallthrough'),edge('right-check','right','check',0,'fallthrough')];
  const fn = functionFixture('path-import','read',['entry','left','right','check'],ops,edges,['choice']);
  const recover = (value:SirFunction) => recoverImportBindings([sourceFixture(value,planFixture(value,[])).program],context,new Set());
  assert.equal(recover(fn).reads.get(load.operationId)!.kind,'identifier');
  const effect = {...operation('observe-path','left','Dyn.Callarg0',[],[]),effects:{...load.effects,mayInvokeUserCode:true,mayThrow:true}};
  assert.equal(recover({...fn,operations:[...fn.operations,effect],blocks:fn.blocks.map(block=>block.blockId==='left'?{...block,operationIds:[effect.operationId,...block.operationIds]}:block)}).events[0]!.representation,'deferred');
  const exit = {...fn,edges:fn.edges.filter(edge=>edge.edgeId!=='left-check')};
  assert.equal(recover(exit).events[0]!.representation,'deferred');
  assert.equal(recover({...fn,edges:[...fn.edges,edge('again','left','left',1,'true')]}).events[0]!.representation,'deferred');
  assert.equal(recover({...fn,edges:[...fn.edges,edge('handler','check','catch',2,'exception')]}).events[0]!.representation,'deferred');
  const unknown=operation('mixed-value','check','Core.Phi',['path-load','right-literal'],['value','value']);
  const mixed={...fn,operations:[...fn.operations.map(op=>op===guard?{...op,operandValueIds:['mixed-value']}:op),unknown],
    blocks:fn.blocks.map(block=>block.blockId==='check'?{...block,operationIds:[unknown.operationId,...block.operationIds]}:block)};
  assert.equal(recover(mixed).events[0]!.representation,'deferred');
  const lazy={...fn,operations:fn.operations.map(op=>op===load?{...op,kind:'Binding.LazyModuleLoad'}:op)};
  assert.equal(recover(lazy).bindings[0]!.native,false);
  assert.equal(recover(lazy).events[0]!.lazy,true);
});

test('runtime keeps a separated check after its callback and checks the original snapshot', () => {
  const parameters = Array.from({length:4},(_,i)=>operation('timingP'+i,'entry','Core.Parameter',[],[],i));
  const load = {...operation('timingRead','entry','Binding.ExternalModuleLoad',[],[]),immediates:[{index:0,value:'0',bitWidth:8}],
    effects:{reads:['module'] as const,writes:[],mayInvokeUserCode:true,mayThrow:true,maySuspend:false,allocatesIdentity:false,orderBarrier:true}};
  const call = {...operation('timingCall','entry','Dyn.Callarg0',['timingP3'],['callee']),effects:{reads:[],writes:[],mayInvokeUserCode:true,mayThrow:true,maySuspend:false,allocatesIdentity:false,orderBarrier:true}} as SirOperation;
  const guard = {...operation('timingGuard','entry','Guard.DefinedLexical',['timingRead'],['value']),effects:{reads:['environment'] as const,writes:[],mayInvokeUserCode:false,mayThrow:true,maySuspend:false,allocatesIdentity:false,orderBarrier:true},payload:{status:'complete' as const,
    values:[{kind:'string' as const,displayText:'value',rawEntityKey:null,evidence:'raw-operand' as const}],unavailableReason:null}};
  const fn = functionFixture('timing-owner','timing',['entry'],[...parameters,load,call,guard,
    operation('timingReturn','entry','Control.Return',['timingRead'],['value'])],[],parameters.map(p=>p.resultValueIds[0]!));
  const {program,ast}=sourceFixture(fn,planFixture(fn,[],[{bindingId:'timing-snapshot',name:'snapshot',valueId:'timingRead',kind:'temporary',declarationScopeId:'scope'}]));
  const context=buildRecoveryContextV1(artifactId,[],[{rawEntityKey:fn.functionId,entityId:'1',functionId:fn.functionId,moduleName:'entry',name:'timing',role:'method',target:'dynamic',parameterCount:4,
    definitionSites:[],lexicalAccesses:[],environmentEvents:[]}],[{moduleName:'entry',moduleRecordEntityId:'2',imports:[
    {kind:'regular',recordIndex:0,localName:'value',importedName:'value',moduleRequest:'dep',resolvedModuleName:null}],exports:[]}]);
  const facts=recoverBindingFacts([program],context);
  const source=printJavaScriptApplication([{program,ast}],context,{bindingFacts:facts});
  assert.equal(source.functions[0]!.status,'emitted',source.functions[0]!.reasons.join(';'));
  const helper=ts.createPrinter().printNode(ts.EmitHint.Unspecified,createImportReadRuntimeHelper(),ts.createSourceFile('helper.js','',ts.ScriptTarget.ES2022));
  for(const missing of [false,true]){
    const log:string[]=[];
    const result=runInNewContext(source.text+'\n'+helper+`
const ${facts.imports.bindings[0]!.descriptorName ?? facts.imports.bindings[0]!.name}={owner:'entry',slot:0};
__ark_externalModules.dep={value:${missing?'__ark_hole':'2'}};
let failure, result; try {result=__ark_impl_1(null,null,null,null,()=>{log.push('event');__ark_externalModules.dep.value=9})}catch(e){failure=e}
({failure,result})`,{log});
    assert.deepEqual(log,['event']);
    if(missing){assert.equal(result.failure?.name,'ReferenceError');assert.equal(result.failure.message,'value is not defined')}
    else assert.equal(result.result,2);
  }
});

test("shared non-adjacent comparison results are evaluated once and remain available to both branches", () => {
  const id = "shared-condition", entry = `${id}:entry`, yes = `${id}:yes`, no = `${id}:no`;
  const parameters = Array.from({ length: 6 }, (_, i) => operation(`sharedP${i}`, entry, "Core.Parameter", [], [], i));
  const comparison: SirOperation = { ...operation("sharedCompare", entry, "Dyn.LessThan", ["sharedP3", "sharedP4"], ["left", "right"]),
    effects: { reads: ["unknown"], writes: ["unknown"], mayInvokeUserCode: true, mayThrow: true,
      maySuspend: false, allocatesIdentity: false, orderBarrier: true } };
  const call: SirOperation = { ...operation("observeCompare", entry, "Dyn.Callarg1", ["sharedP5", "sharedCompare"], ["callee", "argument0"]),
    effects: { reads: ["unknown"], writes: ["unknown"], mayInvokeUserCode: true, mayThrow: true,
      maySuspend: false, allocatesIdentity: false, orderBarrier: true } };
  const branch = operation("sharedBranch", entry, "Control.If", ["sharedCompare"], ["condition"], undefined, 2);
  const fn = functionFixture(id, "sharedCondition", [entry, yes, no], [...parameters, comparison, call, branch,
    operation("sharedYes", yes, "Control.Return", ["sharedCompare"], ["value"]),
    operation("sharedNo", no, "Control.Return", ["sharedCompare"], ["value"])],
    [edge("sharedTrue", entry, yes, 0, "true"), edge("sharedFalse", entry, no, 1, "false")],
    parameters.map(op => op.resultValueIds[0]!));
  const plan = planFixture(fn, [{ edgeId: "sharedTrue", kind: "if-true" }, { edgeId: "sharedFalse", kind: "if-false" }],
    [{ bindingId: "binding:comparison", name: "comparison", valueId: "sharedCompare", kind: "temporary", declarationScopeId: "scope" }]);
  const { program, ast } = sourceFixture(fn, plan), source = printJavaScriptSource(program, ast);
  assert.equal(source.functions[0]?.status, "emitted", source.functions[0]?.reasons.join("; "));
  const restored = runInNewContext(`${source.text}\nsharedCondition`);
  for (const [left, right] of [[1, 2], [3, 2]]) {
    const order: string[] = [];
    const result = restored({ valueOf() { order.push("left"); return left; } },
      { valueOf() { order.push("right"); return right; } }, (value: boolean) => order.push(`observe:${value}`));
    assert.equal(result, left! < right!);
    assert.deepEqual(order, ["left", "right", `observe:${left! < right!}`]);
  }
  const marker = new Error("conversion");
  assert.throws(() => restored({ valueOf() { throw marker; } }, 2, () => assert.fail("observer ran after throw")), error => error === marker);
});

test("acyclic recovery executes degraded two-way branches", () => {
  const fnId = "dispatcher-branch";
  const entry = `${fnId}:entry`; const yes = `${fnId}:yes`; const no = `${fnId}:no`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`p${index}`, entry, "Core.Parameter", [], [], index));
  const truth = operation("truth", entry, "Dyn.IsTrue", ["p3"], ["input"]);
  const branch = operation("branch", entry, "Control.If", ["truth"], ["condition"], undefined, 2);
  const yesText = stringOperation("yesText", yes, "yes");
  const yesReturn = operation("yesReturn", yes, "Control.Return", ["yesText"], ["value"]);
  const noText = stringOperation("noText", no, "no");
  const noReturn = operation("noReturn", no, "Control.Return", ["noText"], ["value"]);
  const operations = [...parameters, truth, branch, yesText, yesReturn, noText, noReturn];
  const edges = [
    edge("edge:true", entry, yes, 0, "true"),
    edge("edge:false", entry, no, 1, "false"),
  ];
  const fn = functionFixture(fnId, "choose", [entry, yes, no], operations, edges, ["p0", "p1", "p2", "p3"]);
  const plan = planFixture(fn, [{ edgeId: "edge:true", kind: "if-true" },
    { edgeId: "edge:false", kind: "if-false" }]);
  const { program, ast } = sourceFixture(fn, plan);
  const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.equal(source.functions[0]?.status, "emitted");
  assert.doesNotMatch(source.text, /__ark_dispatchState|while \(true\)/);
  assert.match(source.text, /if \(arg0\)/);
  assert.doesNotMatch(source.text, /!!arg0|!\s*\(\s*!arg0/);
  const choose = runInNewContext(`${source.text}\nchoose`);
  assert.equal(choose(true), "yes");
  assert.equal(choose(false), "no");
});

test("acyclic recovery simplifies false truth tests", () => {
  const fnId = "dispatcher-false-test";
  const entry = `${fnId}:entry`; const yes = `${fnId}:yes`; const no = `${fnId}:no`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`falseP${index}`, entry,
    "Core.Parameter", [], [], index));
  const falsity = operation("falsity", entry, "Dyn.IsFalse", ["falseP3"], ["input"]);
  const branch = operation("falseBranch", entry, "Control.If", ["falsity"], ["condition"], undefined, 2);
  const yesText = stringOperation("falseYesText", yes, "yes");
  const yesReturn = operation("falseYesReturn", yes, "Control.Return", ["falseYesText"], ["value"]);
  const noText = stringOperation("falseNoText", no, "no");
  const noReturn = operation("falseNoReturn", no, "Control.Return", ["falseNoText"], ["value"]);
  const operations = [...parameters, falsity, branch, yesText, yesReturn, noText, noReturn];
  const edges = [edge("false-edge:true", entry, yes, 0, "true"),
    edge("false-edge:false", entry, no, 1, "false")];
  const fn = functionFixture(fnId, "chooseFalse", [entry, yes, no], operations, edges,
    ["falseP0", "falseP1", "falseP2", "falseP3"]);
  const plan = planFixture(fn, [{ edgeId: "false-edge:true", kind: "if-true" },
    { edgeId: "false-edge:false", kind: "if-false" }]);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /if \(!arg0\)/);
  assert.doesNotMatch(source.text, /!\s*\(\s*!/);
  const chooseFalse = runInNewContext(`${source.text}\nchooseFalse`);
  assert.equal(chooseFalse(false), "yes"); assert.equal(chooseFalse(true), "no");
});

test("structured fallback keeps cross-block temporaries in function scope", () => {
  const fnId = "cross-block-temporary";
  const entry = `${fnId}:entry`; const yes = `${fnId}:yes`; const no = `${fnId}:no`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`crossP${index}`, entry,
    "Core.Parameter", [], [], index));
  const shared = operation("shared", entry, "Core.Move", ["crossP3"], ["source"]);
  const truth = operation("crossTruth", entry, "Dyn.IsTrue", ["crossP3"], ["input"]);
  const branch = operation("crossBranch", entry, "Control.If", ["crossTruth"], ["condition"], undefined, 2);
  const yesReturn = operation("crossYesReturn", yes, "Control.Return", ["shared"], ["value"]);
  const noText = stringOperation("crossNoText", no, "no");
  const noReturn = operation("crossNoReturn", no, "Control.Return", ["crossNoText"], ["value"]);
  const operations = [...parameters, shared, truth, branch, yesReturn, noText, noReturn];
  const edges = [edge("cross-edge:true", entry, yes, 0, "true"),
    edge("cross-edge:false", entry, no, 1, "false")];
  const fn = functionFixture(fnId, "crossBlockValue", [entry, yes, no], operations, edges,
    ["crossP0", "crossP1", "crossP2", "crossP3"]);
  const plan = planFixture(fn, [{ edgeId: "cross-edge:true", kind: "if-true" },
    { edgeId: "cross-edge:false", kind: "if-false" }], [{ bindingId: "binding:shared", name: "shared",
      valueId: "shared", kind: "temporary", declarationScopeId: "scope" }]);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /let shared;/); assert.match(source.text, /shared = arg0;/);
  assert.doesNotMatch(source.text, /const shared = arg0/);
  const crossBlockValue = runInNewContext(`${source.text}\ncrossBlockValue`);
  assert.equal(crossBlockValue("value"), "value"); assert.equal(crossBlockValue(""), "no");
});

test("application edge copies map hidden ABI parameters to runtime names", () => {
  const fnId = "hidden-parameter-copy"; const entry = `${fnId}:entry`; const exit = `${fnId}:exit`;
  const parameters = [0, 1, 2].map((index) => operation(`hiddenP${index}`, entry,
    "Core.Parameter", [], [], index));
  const jump = operation("hiddenJump", entry, "Control.Jump", [], []);
  const phi = { ...operation("hiddenPhi", exit, "Core.Phi", ["hiddenP2"], ["input"]), phiOperands: [{
    operandIndex: 0, valueId: "hiddenP2", kind: "predecessor-edge" as const, edgeId: "hidden-edge",
    throwableOperationId: null, status: "bound" as const,
  }] };
  const returned = operation("hiddenReturn", exit, "Control.Return", ["hiddenPhi"], ["value"]);
  const fn = functionFixture(fnId, "hiddenParameter", [entry, exit], [...parameters, jump, phi, returned],
    [edge("hidden-edge", entry, exit, 0, "unknown")], ["hiddenP0", "hiddenP1", "hiddenP2"]);
  const bindings: AstFunctionPlan["bindings"] = [
    { bindingId: "binding:hiddenP2", name: "arg2", valueId: "hiddenP2", kind: "parameter",
      declarationScopeId: "scope" },
    { bindingId: "binding:hiddenPhi", name: "phi0", valueId: "hiddenPhi", kind: "phi",
      declarationScopeId: "scope" },
  ];
  const base = planFixture(fn, [{ edgeId: "hidden-edge", kind: "unclassified" }], bindings);
  const plan: AstFunctionPlan = { ...base, edgeCopies: [{ edgeId: "hidden-edge", placement: "source-end",
    syntheticBlockId: null, parallelCopies: [{ targetValueId: "hiddenPhi", targetBindingId: "binding:hiddenPhi",
      sourceValueId: "hiddenP2", sourceBindingId: "binding:hiddenP2" }],
    sequentialMoves: [{ targetBindingId: "binding:hiddenPhi",
      source: { kind: "binding", id: "binding:hiddenP2" }, reason: "parallel-copy" }] }] };
  const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "1", functionId: fnId,
    moduleName: "entry", name: "hiddenParameter", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /phi0 = __ark_thisValue/); assert.doesNotMatch(source.text, /\barg2\b/);
  assert.ok(source.functions[0]?.functionSpan);
  assert.equal(source.functions[0]?.operationSpans.length, source.functions[0]?.representedOperationIds.length);
  assert.equal(source.text.slice(source.functions[0]!.functionSpan!.start.offset,
    source.functions[0]!.functionSpan!.end.offset).startsWith("function __ark_impl_1"), true);
  const hiddenParameter = runInNewContext(`${source.text}\n__ark_impl_1`); const marker = { marker: 1 };
  assert.equal(hiddenParameter(null, null, null, marker), marker);
});

test("application printer applies only explicit raw-key name overlays", () => {
  const fnId = "overlay-entry"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`overlayP${index}`, block,
    "Core.Parameter", [], [], index));
  const returned = operation("overlayReturn", block, "Control.ReturnUndefined", [], []);
  const fn = functionFixture(fnId, "compilerName", [block], [...parameters, returned], [],
    ["overlayP0", "overlayP1", "overlayP2"]);
  const plan = planFixture(fn, []); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "91", functionId: fnId,
    moduleName: "entry", name: "compilerName", role: "top-level", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const base = printJavaScriptApplication([{ program, ast }], context);
  const renamed = printJavaScriptApplication([{ program, ast }], context,
    { nameOverlays: new Map([[fnId, "userChosenName"]]) });
  assert.match(base.text, /"compilerName"/);
  assert.match(renamed.text, /"userChosenName"/);
  assert.doesNotMatch(renamed.text, /"compilerName"/);
  assert.equal(base.functions[0]?.emittedName, renamed.functions[0]?.emittedName);
  assert.equal(base.functions[0]?.displayName, "compilerName");
  assert.equal(renamed.functions[0]?.displayName, "userChosenName");
  assert.notEqual(base.sourceId, renamed.sourceId);
});

test("exclusive adjacent property loads recover as direct method calls", () => {
  const fnId = "direct-method-call"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3, 4].map((index) => operation(`methodP${index}`, block,
    "Core.Parameter", [], [], index));
  const loaded = { ...operation("loadedMethod", block, "Dyn.Ldobjbyname", ["methodP3"], ["receiver"]),
    payload: { status: "complete" as const, values: [{ kind: "string" as const, rawEntityKey: null,
      displayText: "method", evidence: "abckit-getter" as const }], unavailableReason: null } };
  const called = operation("methodResult", block, "Dyn.Callthis1",
    ["loadedMethod", "methodP3", "methodP4"], ["callee", "receiver", "argument0"]);
  const returned = operation("methodReturn", block, "Control.Return", ["methodResult"], ["value"]);
  const fn = functionFixture(fnId, "invokeMethod", [block], [...parameters, loaded, called, returned], [],
    ["methodP0", "methodP1", "methodP2", "methodP3", "methodP4"]);
  const bindings = ["loadedMethod", "methodResult"].map((valueId) => ({ bindingId: `binding:${valueId}`,
    name: valueId, valueId, kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /const methodResult = arg0\.method\(arg1\)/);
  assert.doesNotMatch(source.text, /loadedMethod|__ark_call/);
  assert.ok(source.functions[0]?.representedOperationIds.includes("op:loadedMethod"));
  let reads = 0; const receiver = { base: 40, get method() { reads++; return function(this: typeof receiver,
    value: number) { return this.base + value; }; } };
  const invokeMethod = runInNewContext(`${source.text}\ninvokeMethod`);
  assert.equal(invokeMethod(receiver, 2), 42); assert.equal(reads, 1);
});

test("application recovery fuses exclusive global receiver method calls", () => {
  const fnId = "global-method-call"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`globalP${index}`, block,
    "Core.Parameter", [], [], index));
  const globalBase = operation("globalReceiver", block, "Dyn.Tryldglobalbyname", [], []);
  const global = { ...globalBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "Widget",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...globalBase.effects, reads: ["global"] as const, mayThrow: true } };
  const receiverMove = operation("globalReceiverMove", block, "Core.Move", ["globalReceiver"], ["source"]);
  const loadedBase = operation("globalMethod", block, "Dyn.Ldobjbyname", ["globalReceiver"], ["receiver"]);
  const loaded = { ...loadedBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "create",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...loadedBase.effects, reads: ["heap"] as const, mayInvokeUserCode: true, mayThrow: true } };
  const called = operation("globalResult", block, "Dyn.Callthis0",
    ["globalMethod", "globalReceiverMove"], ["callee", "receiver"]);
  const returned = operation("globalReturn", block, "Control.Return", ["globalResult"], ["value"]);
  const operations = [...parameters, global, receiverMove, loaded, called, returned];
  const fn = functionFixture(fnId, "invokeGlobalMethod", [block], operations, [],
    ["globalP0", "globalP1", "globalP2"]);
  const bindings = ["globalReceiver", "globalReceiverMove", "globalMethod", "globalResult"]
    .map((valueId) => ({ bindingId: `binding:${valueId}`, name: valueId, valueId,
      kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "1", functionId: fnId,
    moduleName: "entry", name: "invokeGlobalMethod", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.equal(source.status, "complete"); assert.equal(source.syntax.status, "valid");
  assert.match(source.text, /const globalResult = Widget\.create\(\)/);
  assert.doesNotMatch(source.text, /__ark_loadGlobal\("Widget"\)|__ark_call\(/);
  for (const operationId of ["op:globalReceiver", "op:globalReceiverMove", "op:globalMethod", "op:globalResult"])
    assert.ok(source.functions[0]?.representedOperationIds.includes(operationId));
  let reads = 0; const Widget = { get create() { reads++; return function(this: typeof Widget) {
    return this === Widget ? 42 : -1; }; } };
  const invokeGlobalMethod = runInNewContext(`${source.text}\n__ark_impl_1`, { Widget });
  assert.equal(invokeGlobalMethod(null, null, null, null), 42); assert.equal(reads, 1);
});

test("direct method recovery inlines argument work without reordering getters", () => {
  const fnId = "global-method-argument"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`argumentP${index}`, block,
    "Core.Parameter", [], [], index));
  const global = (id: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Tryldglobalbyname", [], []);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["global"], mayThrow: true } };
  };
  const member = (id: string, receiver: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Ldobjbyname", [receiver], ["receiver"]);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const widget = global("argumentWidget", "Widget");
  const method = member("argumentMethod", "argumentWidget", "configure");
  const settings = global("argumentSettings", "Settings");
  const argument = member("argumentValue", "argumentSettings", "value");
  const called = operation("argumentResult", block, "Dyn.Callthis1",
    ["argumentMethod", "argumentWidget", "argumentValue"], ["callee", "receiver", "argument0"]);
  const returned = operation("argumentReturn", block, "Control.Return", ["argumentResult"], ["value"]);
  const operations = [...parameters, widget, method, settings, argument, called, returned];
  const fn = functionFixture(fnId, "invokeGlobalArgument", [block], operations, [],
    ["argumentP0", "argumentP1", "argumentP2"]);
  const bindings = ["argumentWidget", "argumentMethod", "argumentSettings", "argumentValue", "argumentResult"]
    .map((valueId) => ({ bindingId: `binding:${valueId}`, name: valueId, valueId,
      kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "3", functionId: fnId,
    moduleName: "entry", name: "invokeGlobalArgument", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /const argumentResult = Widget\.configure\(Settings\.value\)/);
  assert.doesNotMatch(source.text, /__ark_call|argumentMethod|argumentSettings|argumentValue/);
  for (const operationId of ["op:argumentWidget", "op:argumentMethod", "op:argumentSettings",
    "op:argumentValue", "op:argumentResult"])
    assert.ok(source.functions[0]?.representedOperationIds.includes(operationId));
  const order: string[] = []; const Widget = Object.defineProperty({}, "configure", { get() {
    order.push("method"); return function(this: typeof Widget, value: number) {
      order.push(this === Widget ? "call" : "wrong-this"); return value + 1; }; } });
  const Settings = Object.defineProperty({}, "value", { get() { order.push("argument"); return 41; } });
  const invokeGlobalArgument = runInNewContext(`${source.text}\n__ark_impl_3`, { Widget, Settings });
  assert.equal(invokeGlobalArgument(null, null, null, null), 42);
  assert.deepEqual(order, ["method", "argument", "call"]);
});

test("direct method recovery inlines a nested call with an observable receiver", () => {
  const fnId = "nested-method-argument"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`nestedArgumentP${index}`, block,
    "Core.Parameter", [], [], index));
  const global = (id: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Tryldglobalbyname", [], []);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["global"], mayThrow: true } };
  };
  const member = (id: string, receiver: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Ldobjbyname", [receiver], ["receiver"]);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const widget = global("nestedArgumentWidget", "Widget");
  const method = member("nestedArgumentMethod", "nestedArgumentWidget", "configure");
  const sourceObject = global("nestedArgumentSource", "Source");
  const argumentReceiver = member("nestedArgumentValue", "nestedArgumentSource", "value");
  const nestedMethod = member("nestedArgumentToString", "nestedArgumentValue", "toString");
  const nestedCallBase = operation("nestedArgumentText", block, "Dyn.Callthis0",
    ["nestedArgumentToString", "nestedArgumentValue"], ["callee", "receiver"]);
  const nestedCall = { ...nestedCallBase,
    effects: { ...nestedCallBase.effects, mayInvokeUserCode: true, mayThrow: true } };
  const outerCallBase = operation("nestedArgumentResult", block, "Dyn.Callthis1",
    ["nestedArgumentMethod", "nestedArgumentWidget", "nestedArgumentText"],
    ["callee", "receiver", "argument0"]);
  const outerCall = { ...outerCallBase,
    effects: { ...outerCallBase.effects, mayInvokeUserCode: true, mayThrow: true } };
  const returned = operation("nestedArgumentReturn", block, "Control.Return", ["nestedArgumentResult"], ["value"]);
  const operations = [...parameters, widget, method, sourceObject, argumentReceiver, nestedMethod, nestedCall,
    outerCall, returned];
  const fn = functionFixture(fnId, "invokeNestedArgument", [block], operations, [],
    ["nestedArgumentP0", "nestedArgumentP1", "nestedArgumentP2"]);
  const bindings = operations.filter((item) => !parameters.includes(item) && item.kind !== "Control.Return")
    .map((item) => ({ bindingId: `binding:${item.resultValueIds[0]!}`, name: item.resultValueIds[0]!,
      valueId: item.resultValueIds[0]!, kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "8", functionId: fnId,
    moduleName: "entry", name: "invokeNestedArgument", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /Widget\.configure\(Source\.value\.toString\(\)\)/);
  assert.doesNotMatch(source.text, /__ark_call|nestedArgumentValue|nestedArgumentToString/);
  const order: string[] = [];
  const valueObject = Object.defineProperty({}, "toString", { get() {
    order.push("nested-method"); return function(this: typeof valueObject) {
      order.push(this === valueObject ? "nested-call" : "wrong-nested-this"); return "42"; }; } });
  const Source = Object.defineProperty({}, "value", { get() { order.push("receiver"); return valueObject; } });
  const Widget = Object.defineProperty({}, "configure", { get() {
    order.push("outer-method"); return function(this: typeof Widget, value: string) {
      order.push(this === Widget ? "outer-call" : "wrong-outer-this"); return Number(value); }; } });
  const invokeNestedArgument = runInNewContext(`${source.text}\n__ark_impl_8`, { Widget, Source });
  assert.equal(invokeNestedArgument(null, null, null, null), 42);
  assert.deepEqual(order, ["outer-method", "receiver", "nested-method", "nested-call", "outer-call"]);
});

test("direct method recovery folds an exclusive call result into the next receiver", () => {
  const fnId = "nested-method-receiver"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`nestedReceiverP${index}`, block,
    "Core.Parameter", [], [], index));
  const globalBase = operation("nestedReceiverManager", block, "Dyn.Tryldglobalbyname", [], []);
  const global = { ...globalBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "Manager",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...globalBase.effects, reads: ["global" as const], mayThrow: true } };
  const member = (id: string, receiver: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Ldobjbyname", [receiver], ["receiver"]);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const invoked = (id: string, operands: readonly string[], roles: readonly string[]): SirOperation => {
    const base = operation(id, block, roles.length === 2 ? "Dyn.Callthis0" : "Dyn.Callthis1", operands, roles);
    return { ...base, effects: { ...base.effects, mayInvokeUserCode: true, mayThrow: true } };
  };
  const getMethod = member("nestedReceiverGet", "nestedReceiverManager", "Get");
  const managerAlias = operation("nestedReceiverManagerAlias", block, "Core.Move",
    ["nestedReceiverManager"], ["source"]);
  const instance = invoked("nestedReceiverInstance", ["nestedReceiverGet", "nestedReceiverManagerAlias"],
    ["callee", "receiver"]);
  const instanceAlias = operation("nestedReceiverInstanceAlias", block, "Core.Move",
    ["nestedReceiverInstance"], ["source"]);
  const removeMethod = member("nestedReceiverDelete", "nestedReceiverInstance", "delete");
  const removeAlias = operation("nestedReceiverDeleteAlias", block, "Core.Move",
    ["nestedReceiverDelete"], ["source"]);
  const argument = { ...operation("nestedReceiverArgument", block, "Literal.Integer", [], []),
    immediates: [{ index: 0, value: "42", bitWidth: 32 }] };
  const called = invoked("nestedReceiverResult",
    ["nestedReceiverDeleteAlias", "nestedReceiverInstanceAlias", "nestedReceiverArgument"],
    ["callee", "receiver", "argument0"]);
  const returned = operation("nestedReceiverReturn", block, "Control.Return", ["nestedReceiverResult"], ["value"]);
  const operations = [...parameters, global, managerAlias, getMethod, instance, instanceAlias, removeMethod,
    removeAlias, argument, called, returned];
  const fn = functionFixture(fnId, "invokeNestedReceiver", [block], operations, [],
    ["nestedReceiverP0", "nestedReceiverP1", "nestedReceiverP2"]);
  const bindings = operations.filter((item) => !parameters.includes(item) && item.kind !== "Control.Return")
    .map((item) => ({ bindingId: `binding:${item.resultValueIds[0]!}`, name: item.resultValueIds[0]!,
      valueId: item.resultValueIds[0]!, kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "5", functionId: fnId,
    moduleName: "entry", name: "invokeNestedReceiver", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /const nestedReceiverResult = Manager\.Get\(\)\.delete\(42\)/);
  assert.doesNotMatch(source.text, /__ark_call|nestedReceiverInstance|nestedReceiverDelete/);
  for (const item of operations.filter((operation) =>
    operation.kind !== "Core.Parameter" && operation.kind !== "Control.Return"))
    assert.ok(source.functions[0]?.representedOperationIds.includes(item.operationId), item.operationId);
  const order: string[] = [];
  const instanceValue = Object.defineProperty({}, "delete", { get() {
    order.push("delete-getter"); return function(this: typeof instanceValue, value: number) {
      order.push(this === instanceValue ? "delete-call" : "wrong-delete-this"); return value; }; } });
  const Manager = Object.defineProperty({}, "Get", { get() {
    order.push("get-getter"); return function(this: typeof Manager) {
      order.push(this === Manager ? "get-call" : "wrong-get-this"); return instanceValue; }; } });
  const invokeNestedReceiver = runInNewContext(`${source.text}\n__ark_impl_5`, { Manager });
  assert.equal(invokeNestedReceiver(null, null, null, null), 42);
  assert.deepEqual(order, ["get-getter", "get-call", "delete-getter", "delete-call"]);
});

test("direct method recovery keeps a shared call result materialized", () => {
  const fnId = "shared-method-receiver"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`sharedReceiverP${index}`, block,
    "Core.Parameter", [], [], index));
  const globalBase = operation("sharedReceiverManager", block, "Dyn.Tryldglobalbyname", [], []);
  const global = { ...globalBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "Manager",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...globalBase.effects, reads: ["global" as const], mayThrow: true } };
  const member = (id: string, receiver: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Ldobjbyname", [receiver], ["receiver"]);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const getMethod = member("sharedReceiverGet", "sharedReceiverManager", "Get");
  const getCallBase = operation("sharedReceiverInstance", block, "Dyn.Callthis0",
    ["sharedReceiverGet", "sharedReceiverManager"], ["callee", "receiver"]);
  const getCall = { ...getCallBase,
    effects: { ...getCallBase.effects, mayInvokeUserCode: true, mayThrow: true } };
  const observed = member("sharedReceiverMarker", "sharedReceiverInstance", "marker");
  const removeMethod = member("sharedReceiverDelete", "sharedReceiverInstance", "delete");
  const argument = { ...operation("sharedReceiverArgument", block, "Literal.Integer", [], []),
    immediates: [{ index: 0, value: "42", bitWidth: 32 }] };
  const removeBase = operation("sharedReceiverResult", block, "Dyn.Callthis1",
    ["sharedReceiverDelete", "sharedReceiverInstance", "sharedReceiverArgument"],
    ["callee", "receiver", "argument0"]);
  const remove = { ...removeBase, effects: { ...removeBase.effects, mayInvokeUserCode: true, mayThrow: true } };
  const returned = operation("sharedReceiverReturn", block, "Control.Return", ["sharedReceiverResult"], ["value"]);
  const operations = [...parameters, global, getMethod, getCall, observed, removeMethod, argument, remove, returned];
  const fn = functionFixture(fnId, "invokeSharedReceiver", [block], operations, [],
    ["sharedReceiverP0", "sharedReceiverP1", "sharedReceiverP2"]);
  const bindings = ["sharedReceiverManager", "sharedReceiverGet", "sharedReceiverInstance", "sharedReceiverMarker",
    "sharedReceiverDelete", "sharedReceiverArgument", "sharedReceiverResult"].map((valueId) => ({
      bindingId: `binding:${valueId}`, name: valueId, valueId, kind: "temporary" as const,
      declarationScopeId: "scope",
    }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "6", functionId: fnId,
    moduleName: "entry", name: "invokeSharedReceiver", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /const sharedReceiverInstance = Manager\.Get\(\)/);
  assert.match(source.text, /sharedReceiverInstance\.marker/);
  assert.match(source.text, /sharedReceiverInstance\.delete\(42\)/);
  assert.doesNotMatch(source.text, /Manager\.Get\(\)\.delete/);
});

test("direct method recovery keeps a lexical initialization guard inside an argument", () => {
  const fnId = "guarded-method-argument"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`guardedP${index}`, block,
    "Core.Parameter", [], [], index));
  const globalBase = operation("guardedWidget", block, "Dyn.Tryldglobalbyname", [], []);
  const global = { ...globalBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "Widget",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...globalBase.effects, reads: ["global" as const], mayThrow: true } };
  const methodBase = operation("guardedMethod", block, "Dyn.Ldobjbyname", ["guardedWidget"], ["receiver"]);
  const method = { ...methodBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "create",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...methodBase.effects, reads: ["heap" as const], mayInvokeUserCode: true, mayThrow: true } };
  const lexicalBase = operation("guardedLexical", block, "Binding.LexicalLoad", [], []);
  const lexical = { ...lexicalBase, immediates: [{ index: 0, value: "0", bitWidth: 8 },
    { index: 1, value: "0", bitWidth: 8 }], effects: { ...lexicalBase.effects, reads: ["environment" as const] } };
  const guardBase = operation("guardedCheck", block, "Guard.DefinedLexical", ["guardedLexical"], ["value"]);
  const guard = { ...guardBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "captured",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...guardBase.effects, mayThrow: true } };
  const argumentBase = operation("guardedValue", block, "Dyn.Ldobjbyname", ["guardedLexical"], ["receiver"]);
  const argument = { ...argumentBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "value",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...argumentBase.effects, reads: ["heap" as const], mayInvokeUserCode: true, mayThrow: true } };
  const callBase = operation("guardedResult", block, "Dyn.Callthis1",
    ["guardedMethod", "guardedWidget", "guardedValue"], ["callee", "receiver", "argument0"]);
  const call = { ...callBase, effects: { ...callBase.effects, mayInvokeUserCode: true, mayThrow: true } };
  const returned = operation("guardedReturn", block, "Control.Return", ["guardedResult"], ["value"]);
  const operations = [...parameters, global, method, lexical, guard, argument, call, returned];
  const fn = functionFixture(fnId, "invokeGuardedArgument", [block], operations, [],
    ["guardedP0", "guardedP1", "guardedP2"]);
  const bindings = ["guardedWidget", "guardedMethod", "guardedLexical", "guardedCheck", "guardedValue",
    "guardedResult"].map((valueId) => ({ bindingId: `binding:${valueId}`, name: valueId, valueId,
      kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "7", functionId: fnId,
    moduleName: "entry", name: "invokeGuardedArgument", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text,
    /Widget\.create\(__ark_definedLexical\(__ark_loadLexical\(__ark_env, 0, 0\), "captured"\)\.value\)/);
  assert.doesNotMatch(source.text, /__ark_call|const guardedLexical|const guardedValue/);
  const Widget = { create(value: number) { return value; } };
  const invokeGuardedArgument = runInNewContext(`${source.text}\n__ark_impl_7`, { Widget });
  assert.equal(invokeGuardedArgument({ slots: [{ value: 42 }], parent: null }, null, null, null), 42);
});

test("direct method recovery keeps helper calls when argument getter order differs", () => {
  const fnId = "reordered-method-arguments"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3, 4, 5].map((index) => operation(`reorderedP${index}`, block,
    "Core.Parameter", [], [], index));
  const member = (id: string, receiver: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Ldobjbyname", [receiver], ["receiver"]);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const method = member("reorderedMethod", "reorderedP3", "method");
  const second = member("reorderedSecond", "reorderedP5", "value");
  const first = member("reorderedFirst", "reorderedP4", "value");
  const called = operation("reorderedResult", block, "Dyn.Callthis2",
    ["reorderedMethod", "reorderedP3", "reorderedFirst", "reorderedSecond"],
    ["callee", "receiver", "argument0", "argument1"]);
  const returned = operation("reorderedReturn", block, "Control.Return", ["reorderedResult"], ["value"]);
  const fn = functionFixture(fnId, "preserveArgumentOrder", [block],
    [...parameters, method, second, first, called, returned], [],
    ["reorderedP0", "reorderedP1", "reorderedP2", "reorderedP3", "reorderedP4", "reorderedP5"]);
  const bindings = ["reorderedMethod", "reorderedSecond", "reorderedFirst", "reorderedResult"]
    .map((valueId) => ({ bindingId: `binding:${valueId}`, name: valueId, valueId,
      kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const source = printJavaScriptSource(program, ast);
  assert.match(source.text, /__ark_call\(reorderedMethod, arg0, \[reorderedFirst, reorderedSecond\]\)/);
  const order: string[] = []; const receiver = Object.defineProperty({}, "method", { get() {
    order.push("method"); return function(this: typeof receiver, left: number, right: number) {
      order.push(this === receiver ? "call" : "wrong-this"); return left + right; }; } });
  const firstValue = Object.defineProperty({}, "value", { get() { order.push("first"); return 20; } });
  const secondValue = Object.defineProperty({}, "value", { get() { order.push("second"); return 22; } });
  const preserveArgumentOrder = runInNewContext(`${source.text}\npreserveArgumentOrder`);
  assert.equal(preserveArgumentOrder(receiver, firstValue, secondValue), 42);
  assert.deepEqual(order, ["method", "second", "first", "call"]);
});

test("direct method recovery folds nested fresh object and array builders", () => {
  const fnId = "literal-builder-argument"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2].map((index) => operation(`builderP${index}`, block,
    "Core.Parameter", [], [], index));
  const withGlobal = (id: string, name: string): SirOperation => {
    const base = operation(id, block, "Dyn.Tryldglobalbyname", [], []);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, reads: ["global"], mayThrow: true } };
  };
  const widget = withGlobal("builderWidget", "Widget");
  const methodBase = operation("builderMethod", block, "Dyn.Ldobjbyname", ["builderWidget"], ["receiver"]);
  const method = { ...methodBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "configure",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...methodBase.effects, reads: ["heap" as const], mayInvokeUserCode: true, mayThrow: true } };
  const aggregate = (id: string, kind: "Definition.EmptyObject" | "Definition.EmptyArray") => {
    const base = operation(id, block, kind, [], []);
    return { ...base, effects: { ...base.effects, allocatesIdentity: true } };
  };
  const namedMutation = (id: string, receiver: string, name: string, valueId: string): SirOperation => {
    const base = operation(id, block, "Dyn.DefinePropertyByName", [receiver, valueId], ["receiver", "value"]);
    return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
      displayText: name, evidence: "abckit-getter" }], unavailableReason: null },
      effects: { ...base.effects, writes: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const indexMutation = (id: string, receiver: string, index: number, valueId: string): SirOperation => {
    const base = operation(id, block, "Dyn.Stownbyindex", [valueId, receiver], ["value", "receiver"]);
    return { ...base, immediates: [{ index: 0, value: String(index), bitWidth: 16 }],
      effects: { ...base.effects, writes: ["heap"], mayInvokeUserCode: true, mayThrow: true } };
  };
  const object = aggregate("builderObject", "Definition.EmptyObject");
  const objectAlias = operation("builderObjectAlias", block, "Core.Move", ["builderObject"], ["source"]);
  const direction = { ...operation("builderDirection", block, "Literal.Integer", [], []),
    immediates: [{ index: 0, value: "0", bitWidth: 32 }] };
  const setDirection = namedMutation("builderSetDirection", "builderObjectAlias", "direction", "builderDirection");
  const array = aggregate("builderArray", "Definition.EmptyArray");
  const arrayAlias = operation("builderArrayAlias", block, "Core.Move", ["builderArray"], ["source"]);
  const first = { ...operation("builderFirst", block, "Literal.Integer", [], []),
    immediates: [{ index: 0, value: "0", bitWidth: 32 }] };
  const setFirst = indexMutation("builderSetFirst", "builderArrayAlias", 0, "builderFirst");
  const second = { ...operation("builderSecond", block, "Literal.Integer", [], []),
    immediates: [{ index: 0, value: "1", bitWidth: 32 }] };
  const setSecond = indexMutation("builderSetSecond", "builderArrayAlias", 1, "builderSecond");
  const finalArray = operation("builderFinalArray", block, "Core.Move", ["builderArrayAlias"], ["source"]);
  const setColors = namedMutation("builderSetColors", "builderObjectAlias", "colors", "builderFinalArray");
  const called = operation("builderResult", block, "Dyn.Callthis1",
    ["builderMethod", "builderWidget", "builderObjectAlias"], ["callee", "receiver", "argument0"]);
  const returned = operation("builderReturn", block, "Control.Return", ["builderResult"], ["value"]);
  const operations = [...parameters, widget, method, object, objectAlias, direction, setDirection, array, arrayAlias,
    first, setFirst, second, setSecond, finalArray, setColors, called, returned];
  const fn = functionFixture(fnId, "invokeLiteralBuilder", [block], operations, [],
    ["builderP0", "builderP1", "builderP2"]);
  const bindings = operations.filter((item) => item.resultValueIds[0] !== undefined &&
    !parameters.includes(item) && item.kind !== "Control.Return").map((item) => ({
      bindingId: `binding:${item.resultValueIds[0]!}`, name: item.resultValueIds[0]!,
      valueId: item.resultValueIds[0]!, kind: "temporary" as const, declarationScopeId: "scope",
    }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "4", functionId: fnId,
    moduleName: "entry", name: "invokeLiteralBuilder", role: "method", target: "dynamic", parameterCount: 3,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /Widget\.configure\(\{ "direction": 0, "colors": \[0, 1\] \}\)/);
  assert.doesNotMatch(source.text, /__ark_call|__ark_defineOwn|builderObject|builderArray/);
  const Widget = { configure(value: unknown) { return JSON.stringify(value); } };
  const invokeLiteralBuilder = runInNewContext(`${source.text}\n__ark_impl_4`, { Widget });
  assert.equal(invokeLiteralBuilder(null, null, null), '{"direction":0,"colors":[0,1]}');
});

test("literal builder recovery stays conservative when the identity escapes twice", () => {
  const fnId = "shared-literal-builder"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`sharedP${index}`, block,
    "Core.Parameter", [], [], index));
  const methodBase = operation("sharedMethod", block, "Dyn.Ldobjbyname", ["sharedP3"], ["receiver"]);
  const method = { ...methodBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "configure",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...methodBase.effects, reads: ["heap" as const], mayInvokeUserCode: true, mayThrow: true } };
  const rootBase = operation("sharedObject", block, "Definition.EmptyObject", [], []);
  const root = { ...rootBase, effects: { ...rootBase.effects, allocatesIdentity: true } };
  const value = { ...operation("sharedValue", block, "Literal.Integer", [], []),
    immediates: [{ index: 0, value: "0", bitWidth: 32 }] };
  const mutationBase = operation("sharedMutation", block, "Dyn.DefinePropertyByName",
    ["sharedObject", "sharedValue"], ["receiver", "value"]);
  const mutation = { ...mutationBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "value",
      evidence: "abckit-getter" as const }], unavailableReason: null },
    effects: { ...mutationBase.effects, writes: ["heap" as const], mayInvokeUserCode: true, mayThrow: true } };
  const called = operation("sharedResult", block, "Dyn.Callthis2",
    ["sharedMethod", "sharedP3", "sharedObject", "sharedObject"],
    ["callee", "receiver", "argument0", "argument1"]);
  const returned = operation("sharedReturn", block, "Control.Return", ["sharedResult"], ["value"]);
  const operations = [...parameters, method, root, value, mutation, called, returned];
  const fn = functionFixture(fnId, "invokeSharedLiteral", [block], operations, [],
    ["sharedP0", "sharedP1", "sharedP2", "sharedP3"]);
  const bindings = ["sharedMethod", "sharedObject", "sharedValue", "sharedMutation", "sharedResult"]
    .map((valueId) => ({ bindingId: `binding:${valueId}`, name: valueId, valueId,
      kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const low = printJavaScriptSource(program, ast);
  assert.match(low.text, /__ark_defineOwn\(sharedObject/);
  const context = buildRecoveryContextV1(artifactId, [], [{
    rawEntityKey: fnId, entityId: "1", functionId: fnId, moduleName: fn.moduleName, name: fn.name,
    role: "top-level", target: "dynamic", parameterCount: 4, definitionSites: [], lexicalAccesses: [], environmentEvents: [],
  }]);
  const bindingFacts = recoverBindingFacts([program], context);
  const source = printJavaScriptApplication([{ program, ast }], context, { bindingFacts });
  assert.match(source.text, /const sharedObject = \{ "value": sharedValue \};/);
  assert.match(source.text, /__ark_call\(sharedMethod, arg0, \[sharedObject, sharedObject\]\)/);
  assert.doesNotMatch(source.text, /__ark_defineOwn/);
  const invokeSharedLiteral = runInNewContext(`${source.text}\n${source.functions[0]?.emittedName}`, {});
  assert.equal(invokeSharedLiteral(null, null, undefined, undefined,
    { configure(a: { value: number }, b: { value: number }) { return a === b && a.value === 0; } }), true);
});

test("application recovery keeps helper loads for colliding global names", () => {
  const fnId = "colliding-global"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`collisionP${index}`, block,
    "Core.Parameter", [], [], index));
  const globalBase = operation("collisionGlobal", block, "Dyn.Tryldglobalbyname", [], []);
  const global = { ...globalBase, payload: { status: "complete" as const,
    values: [{ kind: "string" as const, rawEntityKey: null, displayText: "arg0",
      evidence: "abckit-getter" as const }], unavailableReason: null } };
  const returned = operation("collisionReturn", block, "Control.Return", ["collisionGlobal"], ["value"]);
  const fn = functionFixture(fnId, "readCollidingGlobal", [block], [...parameters, global, returned], [],
    ["collisionP0", "collisionP1", "collisionP2", "collisionP3"]);
  const binding = { bindingId: "binding:collisionGlobal", name: "collisionGlobal", valueId: "collisionGlobal",
    kind: "temporary" as const, declarationScopeId: "scope" };
  const plan = planFixture(fn, [], [binding]); const { program, ast } = sourceFixture(fn, plan);
  const context = buildRecoveryContextV1(artifactId, [], [{ rawEntityKey: fnId, entityId: "2", functionId: fnId,
    moduleName: "entry", name: "readCollidingGlobal", role: "method", target: "dynamic", parameterCount: 4,
    definitionSites: [], lexicalAccesses: [], environmentEvents: [] }]);
  const source = printJavaScriptApplication([{ program, ast }], context);
  assert.match(source.text, /__ark_loadGlobal\("arg0"\)/);
  const readCollidingGlobal = runInNewContext(`${source.text}\n__ark_impl_2`, { arg0: "global" });
  assert.equal(readCollidingGlobal(null, null, null, null, "parameter"), "global");
});

test("method-call recovery keeps the call helper across an order barrier", () => {
  const fnId = "barrier-method-call"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`barrierP${index}`, block,
    "Core.Parameter", [], [], index));
  const loaded = { ...operation("barrierMethod", block, "Dyn.Ldobjbyname", ["barrierP3"], ["receiver"]),
    payload: { status: "complete" as const, values: [{ kind: "string" as const, rawEntityKey: null,
      displayText: "method", evidence: "abckit-getter" as const }], unavailableReason: null } };
  const plainNop = operation("barrierNop", block, "Core.Nop", [], []);
  const barrier = { ...plainNop, effects: { ...plainNop.effects, orderBarrier: true } };
  const called = operation("barrierResult", block, "Dyn.Callthis0",
    ["barrierMethod", "barrierP3"], ["callee", "receiver"]);
  const returned = operation("barrierReturn", block, "Control.Return", ["barrierResult"], ["value"]);
  const fn = functionFixture(fnId, "invokeAcrossBarrier", [block],
    [...parameters, loaded, barrier, called, returned], [], ["barrierP0", "barrierP1", "barrierP2", "barrierP3"]);
  const bindings = ["barrierMethod", "barrierResult"].map((valueId) => ({ bindingId: `binding:${valueId}`,
    name: valueId, valueId, kind: "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /const barrierMethod = arg0\.method/);
  assert.match(source.text, /__ark_call\(barrierMethod, arg0, \[\]\)/);
});

test("acyclic recovery preserves a shared short-circuit branch", () => {
  const fnId = "acyclic-short-circuit"; const entry = `${fnId}:entry`; const second = `${fnId}:second`;
  const yes = `${fnId}:yes`; const no = `${fnId}:no`;
  const parameters = [0, 1, 2, 3, 4].map((index) => operation(`shortP${index}`, entry,
    "Core.Parameter", [], [], index));
  const firstTruth = operation("firstTruth", entry, "Dyn.IsTrue", ["shortP3"], ["input"]);
  const firstBranch = operation("firstBranch", entry, "Control.If", ["firstTruth"], ["condition"], undefined, 2);
  const secondTruth = operation("secondTruth", second, "Dyn.IsTrue", ["shortP4"], ["input"]);
  const secondBranch = operation("secondBranch", second, "Control.If", ["secondTruth"], ["condition"], undefined, 2);
  const yesText = stringOperation("shortYesText", yes, "yes");
  const yesReturn = operation("shortYesReturn", yes, "Control.Return", ["shortYesText"], ["value"]);
  const noText = stringOperation("shortNoText", no, "no");
  const noReturn = operation("shortNoReturn", no, "Control.Return", ["shortNoText"], ["value"]);
  const edges = [edge("short:first-true", entry, second, 0, "true"),
    edge("short:first-false", entry, no, 1, "false"),
    edge("short:second-true", second, yes, 0, "true"),
    edge("short:second-false", second, no, 1, "false")];
  const fn = functionFixture(fnId, "both", [entry, second, yes, no],
    [...parameters, firstTruth, firstBranch, secondTruth, secondBranch, yesText, yesReturn, noText, noReturn],
    edges, ["shortP0", "shortP1", "shortP2", "shortP3", "shortP4"]);
  const plan = planFixture(fn, edges.map((item) => ({ edgeId: item.edgeId, kind: "unclassified" as const })));
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.doesNotMatch(source.text, /__ark_dispatchState|switch \(/);
  assert.ok((source.text.match(/if \(/g) ?? []).length >= 2);
  const both = runInNewContext(`${source.text}\nboth`);
  assert.equal(both(true, true), "yes"); assert.equal(both(true, false), "no");
  assert.equal(both(false, true), "no"); assert.equal(both(false, false), "no");
});

test("structured loop body polarity survives loop-body transfer classification", () => {
  for (const raw of [true, false]) for (const cc of [1, 2]) for (const bodyTruth of [true, false]) {
    const id = `structured-loop-${raw}-${cc}-${bodyTruth}`, head = `${id}:head`, body = `${id}:body`, exit = `${id}:exit`;
    const parameters = [0, 1, 2, 3].map(i => operation(`p${i}`, head, "Core.Parameter", [], [], i));
    const truth = operation("truth", head, "Dyn.IsTrue", ["p3"], ["input"]);
    const branch = operation("branch", head, "Control.If", ["truth"], ["condition"], undefined, cc);
    const edges = [edge("enter", head, body, 0, bodyTruth ? "true" : "false", raw ? "raw-cfg-branch" : "abckit-successor"),
      edge("exit", head, exit, 1, bodyTruth ? "false" : "true", raw ? "raw-cfg-fallthrough" : "abckit-successor")];
    const fn = functionFixture(id, "loopChoice", [head, body, exit], [...parameters, truth, branch,
      stringOperation("entered", body, "entered"), operation("returnBody", body, "Control.Return", ["entered"], ["value"]),
      stringOperation("skipped", exit, "skipped"), operation("returnExit", exit, "Control.Return", ["skipped"], ["value"])], edges,
      parameters.map(p => p.resultValueIds[0]!));
    const fallback = planFixture(fn, [{ edgeId: "enter", kind: "loop-body" }, { edgeId: "exit", kind: "loop-exit" }]);
    const loop = { ...fallback.regionNodes[0]!, kind: "loop" as const, status: "recovered" as const,
      childNodeIds: [`${body}:ast-block`], joinBlockId: exit,
      arms: [{ kind: "loop-body" as const, edgeIds: ["enter"], blockNodeIds: [`${body}:ast-block`], entryBlockId: body },
        { kind: "loop-exit" as const, edgeIds: ["exit"], blockNodeIds: [], entryBlockId: exit }] };
    const plan: AstFunctionPlan = { ...fallback, regionNodes: [loop],
      rootItems: [{kind:"region",id:"fallback"}, {kind:"block",id:exit}], rootNodeIds: [loop.nodeId, `${exit}:ast-block`] };
    const {program, ast} = sourceFixture(fn, plan), source = printJavaScriptSource(program, ast);
    assert.equal(source.functions[0]?.status, "emitted", source.functions[0]?.reasons.join("; "));
    assert.match(source.text, /while \(/);
    for (const input of [true, false]) {
      const selectedTruth = raw ? input : cc === 2 ? input : !input;
      assert.equal(runInNewContext(`${source.text}\nloopChoice(${input})`, {}, {timeout:300}),
        selectedTruth === bodyTruth ? "entered" : "skipped", `${id}/${input}`);
    }
  }
});

test("natural-loop recovery emits break and continue without state dispatch", () => {
  const fnId = "natural-loop"; const head = `${fnId}:head`; const body = `${fnId}:body`; const exit = `${fnId}:exit`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`loopP${index}`, head,
    "Core.Parameter", [], [], index));
  const truth = operation("loopTruth", head, "Dyn.IsTrue", ["loopP3"], ["input"]);
  const branch = operation("loopBranch", head, "Control.If", ["loopTruth"], ["condition"], undefined, 2);
  const nop = operation("loopNop", body, "Core.Nop", [], []);
  const jump = operation("loopJump", body, "Control.Jump", [], []);
  const exitText = stringOperation("loopExitText", exit, "done");
  const returned = operation("loopReturn", exit, "Control.Return", ["loopExitText"], ["value"]);
  const edges = [edge("loop:body", head, body, 0, "true"), edge("loop:exit", head, exit, 1, "false"),
    edge("loop:back", body, head, 0, "unknown")];
  const fn = functionFixture(fnId, "loopUntilTrue", [head, body, exit],
    [...parameters, truth, branch, nop, jump, exitText, returned], edges,
    ["loopP0", "loopP1", "loopP2", "loopP3"]);
  const plan = planFixture(fn, edges.map((item) => ({ edgeId: item.edgeId, kind: "unclassified" as const })));
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /while \(true\)/); assert.match(source.text, /continue(?: __ark_region\d+)?;/); assert.match(source.text, /break(?: __ark_region\d+)?;/);
  assert.doesNotMatch(source.text, /__ark_dispatchState|switch \(/);
  const loopUntilTrue = runInNewContext(`${source.text}\nloopUntilTrue`);
  assert.equal(loopUntilTrue(false), "done");
});

test("raw CFG truth edges stay semantic after JEQZ normalization", () => {
  const fnId = "dispatcher-raw-branch";
  const entry = `${fnId}:entry`; const yes = `${fnId}:yes`; const no = `${fnId}:no`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`rawP${index}`, entry,
    "Core.Parameter", [], [], index));
  const truth = operation("rawTruth", entry, "Dyn.IsTrue", ["rawP3"], ["input"]);
  const branch = operation("rawBranch", entry, "Control.If", ["rawTruth"], ["condition"], undefined, 1);
  const yesText = stringOperation("rawYesText", yes, "yes");
  const yesReturn = operation("rawYesReturn", yes, "Control.Return", ["rawYesText"], ["value"]);
  const noText = stringOperation("rawNoText", no, "no");
  const noReturn = operation("rawNoReturn", no, "Control.Return", ["rawNoText"], ["value"]);
  const operations = [...parameters, truth, branch, yesText, yesReturn, noText, noReturn];
  const edges = [
    edge("raw-edge:true", entry, yes, 0, "true", "raw-cfg-fallthrough"),
    edge("raw-edge:false", entry, no, 1, "false", "raw-cfg-branch"),
  ];
  const fn = functionFixture(fnId, "chooseRaw", [entry, yes, no], operations, edges,
    ["rawP0", "rawP1", "rawP2", "rawP3"]);
  const plan = planFixture(fn, [{ edgeId: "raw-edge:true", kind: "if-true" },
    { edgeId: "raw-edge:false", kind: "if-false" }]);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  const chooseRaw = runInNewContext(`${source.text}\nchooseRaw`);
  assert.equal(chooseRaw(true), "yes");
  assert.equal(chooseRaw(false), "no");
});

test("async protocol recovers await fulfillment and rejection", async () => {
  const fnId = "async-await"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`asyncP${index}`, block,
    "Core.Parameter", [], [], index));
  const enter = operation("asyncEnter", block, "Async.Enter", [], []);
  const awaited = operation("asyncAwait", block, "Async.AwaitUncaught",
    ["asyncEnter", "asyncP3"], ["asyncContext", "value"]);
  const suspended = operation("asyncSuspend", block, "Generator.Suspend",
    ["asyncEnter", "asyncAwait"], ["generator", "value"]);
  const resumed = operation("asyncResume", block, "Generator.Resume", ["asyncEnter"], ["generator"]);
  const mode = operation("asyncMode", block, "Generator.GetResumeMode", ["asyncEnter"], ["generator"]);
  const resolved = operation("asyncResolve", block, "Async.Resolve",
    ["asyncEnter", "asyncResume"], ["asyncContext", "value"]);
  const returned = operation("asyncReturn", block, "Control.Return", ["asyncResolve"], ["value"]);
  const operations = [...parameters, enter, awaited, suspended, resumed, mode, resolved, returned];
  const fn = functionFixture(fnId, "awaitValue", [block], operations, [],
    ["asyncP0", "asyncP1", "asyncP2", "asyncP3"]);
  const bindings = ["asyncEnter", "asyncAwait", "asyncResume", "asyncMode", "asyncResolve"].map((valueId) => ({
    bindingId: `binding:${valueId}`, name: valueId, valueId, kind: "temporary" as const,
    declarationScopeId: "scope",
  }));
  const plan = planFixture(fn, [], bindings); const { program, ast } = sourceFixture(fn, plan);
  const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /async function awaitValue/); assert.match(source.text, /await arg0/);
  assert.match(source.text, /const asyncEnter = void 0/);
  assert.doesNotMatch(source.text, /let asyncEnter;/);
  const awaitValue = runInNewContext(`${source.text}\nawaitValue`);
  assert.equal(await awaitValue(Promise.resolve(42)), 42);
  const marker = new Error("rejected");
  await assert.rejects(awaitValue(Promise.reject(marker)), (error: unknown) => error === marker);
});

test("async reject terminal becomes a rejected JavaScript promise", async () => {
  const fnId = "async-reject"; const block = `${fnId}:entry`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`rejectP${index}`, block,
    "Core.Parameter", [], [], index));
  const enter = operation("rejectEnter", block, "Async.Enter", [], []);
  const rejected = operation("rejectValue", block, "Async.Reject",
    ["rejectEnter", "rejectP3"], ["asyncContext", "value"]);
  const returned = operation("rejectReturn", block, "Control.Return", ["rejectValue"], ["value"]);
  const operations = [...parameters, enter, rejected, returned];
  const fn = functionFixture(fnId, "rejectValue", [block], operations, [],
    ["rejectP0", "rejectP1", "rejectP2", "rejectP3"]);
  const plan = planFixture(fn, [], [{ bindingId: "binding:rejectEnter", name: "rejectEnter",
    valueId: "rejectEnter", kind: "temporary", declarationScopeId: "scope" }]);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  const rejectValue = runInNewContext(`${source.text}\nrejectValue`); const marker = { rejected: true };
  await assert.rejects(rejectValue(marker), (error: unknown) => error === marker);
});

test("async resume-mode throw branch is folded into await", async () => {
  const fnId = "async-mode-fold"; const entry = `${fnId}:entry`;
  const failure = `${fnId}:failure`; const success = `${fnId}:success`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`foldP${index}`, entry,
    "Core.Parameter", [], [], index));
  const enter = operation("foldEnter", entry, "Async.Enter", [], []);
  const awaited = operation("foldAwait", entry, "Async.AwaitUncaught",
    ["foldEnter", "foldP3"], ["asyncContext", "value"]);
  const suspended = operation("foldSuspend", entry, "Generator.Suspend",
    ["foldEnter", "foldAwait"], ["generator", "value"]);
  const resumed = operation("foldResume", entry, "Generator.Resume", ["foldEnter"], ["generator"]);
  const sentinel = stringOperation("foldSentinel", entry, "throw-mode");
  const mode = operation("foldMode", entry, "Generator.GetResumeMode", ["foldEnter"], ["generator"]);
  const compared = operation("foldCompared", entry, "Dyn.Equal",
    ["foldMode", "foldSentinel"], ["left", "right"]);
  const branch = operation("foldBranch", entry, "Control.If", ["foldCompared"], ["condition"], undefined, 2);
  const failureValue = operation("foldFailureValue", failure, "Core.Move", ["foldResume"], ["source"]);
  const failureThrow = operation("foldFailureThrow", failure, "Control.Throw", ["foldFailureValue"], ["value"]);
  const resolved = operation("foldResolve", success, "Async.Resolve",
    ["foldEnter", "foldResume"], ["asyncContext", "value"]);
  const returned = operation("foldReturn", success, "Control.Return", ["foldResolve"], ["value"]);
  const operations = [...parameters, enter, awaited, suspended, resumed, sentinel, mode, compared, branch,
    failureValue, failureThrow, resolved, returned];
  const edges = [edge("fold-edge:failure", entry, failure, 0, "true"),
    edge("fold-edge:success", entry, success, 1, "false")];
  const fn = functionFixture(fnId, "foldAwaitMode", [entry, failure, success], operations, edges,
    ["foldP0", "foldP1", "foldP2", "foldP3"]);
  const bindings = ["foldEnter", "foldAwait", "foldResume", "foldResolve"].map((valueId) => ({
    bindingId: `binding:${valueId}`, name: valueId, valueId, kind: "temporary" as const,
    declarationScopeId: "scope",
  }));
  const plan = planFixture(fn, [{ edgeId: "fold-edge:failure", kind: "if-true" },
    { edgeId: "fold-edge:success", kind: "if-false" }], bindings);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.equal(source.text.includes(failure), false); assert.doesNotMatch(source.text, /foldMode\s*=/);
  assert.ok(source.functions[0]?.representedOperationIds.includes("op:foldFailureThrow"));
  const foldAwaitMode = runInNewContext(`${source.text}\nfoldAwaitMode`);
  assert.equal(await foldAwaitMode(Promise.resolve(7)), 7);
  const marker = new Error("folded rejection");
  await assert.rejects(foldAwaitMode(Promise.reject(marker)), (error: unknown) => error === marker);
});

test("acyclic async recovery uses native rejection and evaluates an awaited call once", async () => {
  const fnId = "async-acyclic"; const entry = `${fnId}:entry`; const waiting = `${fnId}:waiting`;
  const failure = `${fnId}:failure`; const success = `${fnId}:success`; const handler = `${fnId}:handler`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`acyclicP${index}`, entry,
    "Core.Parameter", [], [], index));
  const enter = operation("acyclicEnter", entry, "Async.Enter", [], []);
  const called = operation("acyclicCall", entry, "Dyn.Callarg0", ["acyclicP3"], ["callee"]);
  const awaited = operation("acyclicAwait", waiting, "Async.AwaitUncaught",
    ["acyclicEnter", "acyclicCall"], ["asyncContext", "value"]);
  const suspended = operation("acyclicSuspend", waiting, "Generator.Suspend",
    ["acyclicEnter", "acyclicAwait"], ["generator", "value"]);
  const resumed = operation("acyclicResume", waiting, "Generator.Resume", ["acyclicEnter"], ["generator"]);
  const sentinel = stringOperation("acyclicSentinel", waiting, "throw-mode");
  const mode = operation("acyclicMode", waiting, "Generator.GetResumeMode", ["acyclicEnter"], ["generator"]);
  const compared = operation("acyclicCompared", waiting, "Dyn.Equal",
    ["acyclicMode", "acyclicSentinel"], ["left", "right"]);
  const branch = operation("acyclicBranch", waiting, "Control.If", ["acyclicCompared"], ["condition"], undefined, 2);
  const failureValue = operation("acyclicFailureValue", failure, "Core.Move", ["acyclicResume"], ["source"]);
  const failureThrow = operation("acyclicFailureThrow", failure, "Control.Throw", ["acyclicFailureValue"], ["value"]);
  const resolved = operation("acyclicResolve", success, "Async.Resolve",
    ["acyclicEnter", "acyclicResume"], ["asyncContext", "value"]);
  const returned = operation("acyclicReturn", success, "Control.Return", ["acyclicResolve"], ["value"]);
  const caught = { ...operation("acyclicCaught", handler, "Core.CatchPhi",
    ["acyclicCall", "acyclicFailureThrow"], ["throwableValue0", "throwableValue1"]), phiOperands: [{
      operandIndex: 0, valueId: "acyclicCall", kind: "throwable" as const, edgeId: null,
      throwableOperationId: "op:acyclicCall", status: "bound" as const,
    }, {
      operandIndex: 1, valueId: "acyclicFailureThrow", kind: "throwable" as const, edgeId: null,
      throwableOperationId: "op:acyclicFailureThrow", status: "bound" as const,
    }] };
  const caughtMove = operation("acyclicCaughtMove", handler, "Core.Move", ["acyclicCaught"], ["source"]);
  const rejected = operation("acyclicRejected", handler, "Async.Reject",
    ["acyclicEnter", "acyclicCaughtMove"], ["asyncContext", "value"]);
  const rejectionReturn = operation("acyclicRejectionReturn", handler, "Control.Return",
    ["acyclicRejected"], ["value"]);
  const operations = [...parameters, enter, called, awaited, suspended, resumed, sentinel, mode, compared, branch,
    failureValue, failureThrow, resolved, returned, caught, caughtMove, rejected, rejectionReturn];
  const edges = [edge("acyclic:next", entry, waiting, 0, "unknown"),
    edge("acyclic:entry-exception", entry, handler, 1, "exception"),
    edge("acyclic:failure", waiting, failure, 0, "true"),
    edge("acyclic:success", waiting, success, 1, "false"),
    edge("acyclic:failure-exception", failure, handler, 0, "exception")];
  const fn = functionFixture(fnId, "awaitCalledOnce", [entry, waiting, failure, success, handler], operations, edges,
    ["acyclicP0", "acyclicP1", "acyclicP2", "acyclicP3"]);
  const bindings = ["acyclicEnter", "acyclicCall", "acyclicAwait", "acyclicResume", "acyclicResolve",
    "acyclicCaught", "acyclicCaughtMove", "acyclicRejected"].map((valueId) => ({
      bindingId: `binding:${valueId}`, name: valueId, valueId, kind: valueId === "acyclicCaught" ?
        "phi" as const : "temporary" as const, declarationScopeId: "scope",
    }));
  const plan = planFixture(fn, edges.map((item) => ({ edgeId: item.edgeId,
    kind: item.kind === "exception" ? "exception" as const : "unclassified" as const })), bindings);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.doesNotMatch(source.text, /__ark_dispatchState|switch \(|catch \(/);
  assert.ok(source.functions[0]?.representedOperationIds.includes("op:acyclicRejected"));
  const awaitCalledOnce = runInNewContext(`${source.text}\nawaitCalledOnce`);
  let calls = 0;
  assert.equal(await awaitCalledOnce(() => { calls++; return Promise.resolve(7); }), 7);
  assert.equal(calls, 1);
  const marker = new Error("native async rejection");
  await assert.rejects(awaitCalledOnce(() => { throw marker; }), (error: unknown) => error === marker);
  assert.equal(calls, 1);
});

test("async business catch blocks remain explicit", async () => {
  const fnId = "async-business-catch"; const entry = `${fnId}:entry`;
  const success = `${fnId}:success`; const handler = `${fnId}:handler`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`businessP${index}`, entry,
    "Core.Parameter", [], [], index));
  const enter = operation("businessEnter", entry, "Async.Enter", [], []);
  const called = operation("businessCall", entry, "Dyn.Callarg0", ["businessP3"], ["callee"]);
  const resolved = operation("businessResolve", success, "Async.Resolve",
    ["businessEnter", "businessCall"], ["asyncContext", "value"]);
  const returned = operation("businessReturn", success, "Control.Return", ["businessResolve"], ["value"]);
  const caught = { ...operation("businessCaught", handler, "Core.CatchPhi", ["businessCall"], ["throwableValue0"]),
    phiOperands: [{ operandIndex: 0, valueId: "businessCall", kind: "throwable" as const, edgeId: null,
      throwableOperationId: "op:businessCall", status: "bound" as const }] };
  const fallback = stringOperation("businessFallback", handler, "fallback");
  const fallbackResolved = operation("businessFallbackResolve", handler, "Async.Resolve",
    ["businessEnter", "businessFallback"], ["asyncContext", "value"]);
  const fallbackReturned = operation("businessFallbackReturn", handler, "Control.Return",
    ["businessFallbackResolve"], ["value"]);
  const operations = [...parameters, enter, called, resolved, returned, caught, fallback,
    fallbackResolved, fallbackReturned];
  const edges = [edge("business:success", entry, success, 0, "unknown"),
    edge("business:exception", entry, handler, 1, "exception")];
  const fn = functionFixture(fnId, "keepBusinessCatch", [entry, success, handler], operations, edges,
    ["businessP0", "businessP1", "businessP2", "businessP3"]);
  const bindings = ["businessEnter", "businessCall", "businessResolve", "businessCaught",
    "businessFallbackResolve"].map((valueId) => ({ bindingId: `binding:${valueId}`, name: valueId, valueId,
      kind: valueId === "businessCaught" ? "phi" as const : "temporary" as const, declarationScopeId: "scope" }));
  const plan = planFixture(fn, [{ edgeId: "business:success", kind: "unclassified" },
    { edgeId: "business:exception", kind: "exception" }], bindings);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /catch \(__ark_recoveredError\)/);
  assert.doesNotMatch(source.text, /__ark_dispatchState|switch \(/);
  const keepBusinessCatch = runInNewContext(`${source.text}\nkeepBusinessCatch`);
  assert.equal(await keepBusinessCatch(() => 9), 9);
  assert.equal(await keepBusinessCatch(() => { throw new Error("handled"); }), "fallback");
});

test("natural-loop recovery consumes folded async resume branches", async () => {
  const fnId = "async-loop-fold"; const head = `${fnId}:head`; const body = `${fnId}:body`;
  const success = `${fnId}:success`; const failure = `${fnId}:failure`; const exit = `${fnId}:exit`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`asyncLoopP${index}`, head,
    "Core.Parameter", [], [], index));
  const enter = operation("asyncLoopEnter", head, "Async.Enter", [], []);
  const truth = operation("asyncLoopTruth", head, "Dyn.IsTrue", ["asyncLoopP3"], ["input"]);
  const headBranch = operation("asyncLoopHeadBranch", head, "Control.If", ["asyncLoopTruth"], ["condition"], undefined, 2);
  const awaited = operation("asyncLoopAwait", body, "Async.AwaitUncaught",
    ["asyncLoopEnter", "asyncLoopP3"], ["asyncContext", "value"]);
  const suspended = operation("asyncLoopSuspend", body, "Generator.Suspend",
    ["asyncLoopEnter", "asyncLoopAwait"], ["generator", "value"]);
  const resumed = operation("asyncLoopResume", body, "Generator.Resume", ["asyncLoopEnter"], ["generator"]);
  const sentinel = stringOperation("asyncLoopSentinel", body, "throw-mode");
  const mode = operation("asyncLoopMode", body, "Generator.GetResumeMode", ["asyncLoopEnter"], ["generator"]);
  const compared = operation("asyncLoopCompared", body, "Dyn.Equal",
    ["asyncLoopMode", "asyncLoopSentinel"], ["left", "right"]);
  const modeBranch = operation("asyncLoopModeBranch", body, "Control.If",
    ["asyncLoopCompared"], ["condition"], undefined, 2);
  const failureValue = operation("asyncLoopFailureValue", failure, "Core.Move", ["asyncLoopResume"], ["source"]);
  const failureThrow = operation("asyncLoopFailureThrow", failure, "Control.Throw", ["asyncLoopFailureValue"], ["value"]);
  const jump = operation("asyncLoopJump", success, "Control.Jump", [], []);
  const exitText = stringOperation("asyncLoopExitText", exit, "done");
  const returned = operation("asyncLoopReturn", exit, "Control.Return", ["asyncLoopExitText"], ["value"]);
  const edges = [edge("async-loop:body", head, body, 0, "true"), edge("async-loop:exit", head, exit, 1, "false"),
    edge("async-loop:failure", body, failure, 0, "true"), edge("async-loop:success", body, success, 1, "false"),
    edge("async-loop:back", success, head, 0, "unknown")];
  const fn = functionFixture(fnId, "asyncLoop", [head, body, success, failure, exit],
    [...parameters, enter, truth, headBranch, awaited, suspended, resumed, sentinel, mode, compared, modeBranch,
      failureValue, failureThrow, jump, exitText, returned], edges,
    ["asyncLoopP0", "asyncLoopP1", "asyncLoopP2", "asyncLoopP3"]);
  const bindings = ["asyncLoopEnter", "asyncLoopAwait", "asyncLoopResume"].map((valueId) => ({
    bindingId: `binding:${valueId}`, name: valueId, valueId, kind: "temporary" as const,
    declarationScopeId: "scope",
  }));
  const plan = planFixture(fn, edges.map((item) => ({ edgeId: item.edgeId, kind: "unclassified" as const })), bindings);
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /async function asyncLoop/); assert.match(source.text, /while \(true\)/);
  assert.doesNotMatch(source.text, /__ark_dispatchState|asyncLoopMode\s*=|async-loop-fold:failure/);
  const asyncLoop = runInNewContext(`${source.text}\nasyncLoop`);
  assert.equal(await asyncLoop(false), "done");
});

test("unreachable degraded blocks do not force a control-flow dispatcher", () => {
  const fnId = "unreachable-dead-code"; const entry = `${fnId}:entry`; const dead = `${fnId}:dead`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`deadP${index}`, entry,
    "Core.Parameter", [], [], index));
  const returned = operation("reachableReturn", entry, "Control.Return", ["deadP3"], ["value"]);
  const deadText = stringOperation("deadText", dead, "unreachable");
  const deadReturn = operation("deadReturn", dead, "Control.Return", ["deadText"], ["value"]);
  const fn = functionFixture(fnId, "withoutDeadCode", [entry, dead],
    [...parameters, returned, deadText, deadReturn], [], ["deadP0", "deadP1", "deadP2", "deadP3"]);
  const base = planFixture(fn, []); const deadNode = `${dead}:ast-block`;
  const plan: AstFunctionPlan = { ...base,
    rootItems: [{ kind: "block", id: entry }, { kind: "region", id: "unreachable" }],
    rootNodeIds: [`${entry}:ast-block`, "unreachable:ast-region"],
    regionNodes: [{ nodeId: "unreachable:ast-region", regionId: "unreachable", kind: "fallback",
      status: "degraded", childNodeIds: [deadNode], headerBlockNodeId: deadNode, joinBlockId: null,
      arms: [], reason: "fixture unreachable block" }],
  };
  const { program, ast } = sourceFixture(fn, plan); const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.doesNotMatch(source.text, /__ark_dispatchState|while \(true\)|unreachable/);
  assert.equal(source.functions[0]?.representedOperationIds.includes("op:deadReturn"), false);
  const withoutDeadCode = runInNewContext(`${source.text}\nwithoutDeadCode`);
  assert.equal(withoutDeadCode(42), 42);
});

test("acyclic exception recovery routes a protected throw through CatchPhi", () => {
  const fnId = "dispatcher-catch"; const protectedBlock = `${fnId}:try`; const handler = `${fnId}:catch`;
  const parameters = [0, 1, 2, 3].map((index) => operation(`p${index}`, protectedBlock,
    "Core.Parameter", [], [], index));
  const throwing = operation("throw", protectedBlock, "Control.Throw", ["p3"], ["value"]);
  const caught = { ...operation("caught", handler, "Core.CatchPhi", ["throw"], ["input"]), phiOperands: [{
    operandIndex: 0, valueId: "throw", kind: "throwable" as const, edgeId: null,
    throwableOperationId: "op:throw", status: "bound" as const,
  }] };
  const returned = operation("return", handler, "Control.Return", ["caught"], ["value"]);
  const operations = [...parameters, throwing, caught, returned];
  const exception = edge("edge:exception", protectedBlock, handler, 0, "exception");
  const fn = functionFixture(fnId, "caughtValue", [protectedBlock, handler], operations, [exception],
    ["p0", "p1", "p2", "p3"]);
  const plan = planFixture(fn, [{ edgeId: exception.edgeId, kind: "exception" }], [{
    bindingId: "binding:caught", name: "caught", valueId: "caught", kind: "phi", declarationScopeId: "scope",
  }], [{ operationId: "op:caught", operandIndex: 0, valueId: "throw", reason: "catch-phi-throwable" }]);
  const { program, ast } = sourceFixture(fn, plan);
  const source = printJavaScriptSource(program, ast);
  assert.deepEqual(validateJavaScriptSource(source, program, ast), []);
  assert.match(source.text, /catch \(__ark_recoveredError\)/);
  assert.doesNotMatch(source.text, /__ark_dispatchState|switch \(/);
  const caughtValue = runInNewContext(`${source.text}\ncaughtValue`);
  const marker = { marker: 42 };
  assert.equal(caughtValue(marker), marker);
});

test("a single protected range emits one catch without swallowing prefix or handler errors", () => {
  const id="ordinary-catch", prefix=id+":prefix", handler=id+":handler", exit=id+":exit";
  const protectedBlocks=Array.from({length:12},(_,index)=>id+":try"+index);
  const parameters=Array.from({length:6},(_,index)=>operation("regionP"+index,prefix,"Core.Parameter",[],[],index));
  const call=(name:string,block:string,callee:string)=>{const value=operation(name,block,"Dyn.Callarg0",[callee],["callee"]);return {...value,effects:{...value.effects,mayInvokeUserCode:true,mayThrow:true,orderBarrier:true}}};
  const prefixCall=call("prefixCall",prefix,"regionP3");
  const calls=protectedBlocks.map((block,index)=>call("regionCall"+index,block,"regionP4"));
  const caught={...operation("regionCaught",handler,"Core.CatchPhi",calls.map(call=>call.resultValueIds[0]!),calls.map(()=>"input")),
    phiOperands:calls.map((call,operandIndex)=>({operandIndex,valueId:call.resultValueIds[0]!,kind:"throwable" as const,edgeId:null,throwableOperationId:call.operationId,status:"bound" as const}))};
  const recover=operation("regionRecover",handler,"Dyn.Callarg1",["regionP5","regionCaught"],["callee","argument0"]);
  const returned=operation("regionReturn",exit,"Control.Return",["regionP4"],["value"]);
  const handlerReturn=operation("regionHandlerReturn",handler,"Control.Return",["regionRecover"],["value"]);
  const edges=[edge("prefixNext",prefix,protectedBlocks[0]!,0,"fallthrough"),...protectedBlocks.flatMap((block,index)=>[
    edge("regionNext"+index,block,protectedBlocks[index+1]??exit,0,"fallthrough"),edge("regionError"+index,block,handler,1,"exception")])];
  const base=functionFixture(id,"singleCatch",[prefix,...protectedBlocks,exit,handler],[...parameters,prefixCall,...calls,returned,caught,recover,handlerReturn],edges,parameters.map(parameter=>parameter.resultValueIds[0]!));
  const fn:SirFunction={...base,exceptionRegions:[{startPc:"1",endPcExclusive:"100",entryBlockId:protectedBlocks[0]!,protectedBlockIds:protectedBlocks,handlerBlockId:handler,catchAll:true}]};
  const plan=planFixture(fn,edges.map(item=>({edgeId:item.edgeId,kind:item.kind==="exception"?"exception":"unclassified"})),[
    {bindingId:"caughtBinding",name:"caught",valueId:"regionCaught",kind:"phi",declarationScopeId:"scope"}],calls.map((call,operandIndex)=>({operationId:caught.operationId,operandIndex,valueId:call.resultValueIds[0]!,reason:"catch-phi-throwable"})));
  const {program,ast}=sourceFixture(fn,plan),source=printJavaScriptSource(program,ast);
  assert.deepEqual(validateJavaScriptSource(source,program,ast),[]);assert.equal((source.text.match(/catch \(/g)??[]).length,1);
  assert.doesNotMatch(source.text,/__ark_dispatchState/);
  const singleCatch=runInNewContext(source.text+'\nsingleCatch');
  for(const failAt of [-1,0,5,11]){
    let calls=0,catches=0;const marker={},recovery={};const action=()=>{const current=calls++;if(current===failAt)throw marker};
    assert.equal(singleCatch(()=>{},action,(error:unknown)=>{catches++;assert.equal(error,marker);return recovery}),failAt<0?action:recovery);
    assert.equal(calls,failAt<0?12:failAt+1);assert.equal(catches,failAt<0?0:1);
  }
  const marker={},handlerMarker={};let bodyCalls=0;
  assert.throws(()=>singleCatch(()=>{throw marker},()=>{bodyCalls++},()=>{throw Error('unexpected handler')}),error=>error===marker);assert.equal(bodyCalls,0);
  assert.throws(()=>singleCatch(()=>{},()=>{throw marker},()=>{throw handlerMarker}),error=>error===handlerMarker);
  // A 12-block shared handler without original range evidence stays within the cloning budget,
  // while an oversized (>64) handler without range evidence keeps the bounded dispatcher.
  const withoutRange=sourceFixture(base,plan),inBudget=printJavaScriptSource(withoutRange.program,withoutRange.ast);
  assert.doesNotMatch(inBudget.text,/__ark_dispatchState/);
  const overBudgetBlocks=Array.from({length:65},(_,index)=>id+":overTry"+index);
  const overBudgetCalls=overBudgetBlocks.map((block,index)=>call("overCall"+index,block,"regionP4"));
  const overBudgetCaught={...caught,operandValueIds:overBudgetCalls.map(item=>item.resultValueIds[0]!),
    operandRoles:overBudgetCalls.map(()=>"input" as const),
    phiOperands:overBudgetCalls.map((item,operandIndex)=>({operandIndex,valueId:item.resultValueIds[0]!,kind:"throwable" as const,edgeId:null,throwableOperationId:item.operationId,status:"bound" as const}))};
  const overBudgetEdges=[edge("overPrefixNext",prefix,overBudgetBlocks[0]!,0,"fallthrough"),...overBudgetBlocks.flatMap((block,index)=>[
    edge("overNext"+index,block,overBudgetBlocks[index+1]??exit,0,"fallthrough"),edge("overError"+index,block,handler,1,"exception")])];
  const overBudgetFn=functionFixture(id+"-over","singleCatch",[prefix,...overBudgetBlocks,exit,handler],
    [...parameters,prefixCall,...overBudgetCalls,returned,overBudgetCaught,recover,handlerReturn],overBudgetEdges,
    parameters.map(parameter=>parameter.resultValueIds[0]!));
  const overBudgetPlan=planFixture(overBudgetFn,overBudgetEdges.map(item=>({edgeId:item.edgeId,kind:item.kind==="exception"?"exception":"unclassified"})),[
    {bindingId:"caughtBinding",name:"caught",valueId:"regionCaught",kind:"phi",declarationScopeId:"scope"}],
    overBudgetCalls.map((item,operandIndex)=>({operationId:overBudgetCaught.operationId,operandIndex,valueId:item.resultValueIds[0]!,reason:"catch-phi-throwable"})));
  const legacy=sourceFixture(overBudgetFn,overBudgetPlan),fallback=printJavaScriptSource(legacy.program,legacy.ast);
  assert.match(fallback.text,/__ark_dispatchState/);
});

test("field definitions create own data properties, bypass inherited setters and yield undefined", () => {
  const id="m1-field", block=`${id}:entry`;
  const parameters=Array.from({length:5},(_,i)=>operation(`fieldP${i}`,block,"Core.Parameter",[],[],i));
  const field={...operation("defineField",block,"Dyn.DefineFieldByName",["fieldP4","fieldP3"],["value","receiver"]),
    payload:stringOperation("fieldName",block,"value").payload};
  const returned=operation("fieldReturn",block,"Control.Return",["defineField"],["value"]);
  const fn=functionFixture(id,"defineField",[block],[...parameters,field,returned],[],parameters.map(p=>p.resultValueIds[0]!));
  const {program,ast}=sourceFixture(fn,planFixture(fn,[]));const source=printJavaScriptSource(program,ast);
  assert.equal(source.functions[0]?.status,"emitted",source.functions[0]?.reasons.join("; "));
  const restored=runInNewContext(`${source.text}\ndefineField`);let setterCalls=0;
  const object=Object.create({set value(_v:unknown){setterCalls++}}), marker={marker:true};
  assert.equal(restored(object,marker),undefined);assert.equal(setterCalls,0);
  assert.deepEqual(Object.getOwnPropertyDescriptor(object,"value"),{value:marker,writable:true,enumerable:true,configurable:true});
  assert.throws(()=>restored(Object.freeze({}),1),e=>(e as Error).name==="TypeError");
  assert.throws(()=>restored(null,1),e=>(e as Error).name==="TypeError");
  const events:string[]=[];const proxy=new Proxy({}, {defineProperty(_target,key,descriptor){events.push(String(key));assert.equal(descriptor.value,marker);return false;}});
  assert.throws(()=>restored(proxy,marker),e=>(e as Error).name==="TypeError");assert.deepEqual(events,["value"]);
});

test("namespace uses the requested-module index, never the namespace-import ordinal", () => {
  const id="m1-namespace", block=`${id}:entry`;
  const parameters=Array.from({length:3},(_,i)=>operation(`namespaceP${i}`,block,"Core.Parameter",[],[],i));
  const namespace={...operation("namespace",block,"Binding.ModuleNamespace",[],[]),immediates:[{index:0,value:"1",bitWidth:8}]};
  const returned=operation("namespaceReturn",block,"Control.Return",["namespace"],["value"]);
  const fn=functionFixture(id,"namespace",[block],[...parameters,namespace,returned],[],parameters.map(p=>p.resultValueIds[0]!));
  const {program,ast}=sourceFixture(fn,planFixture(fn,[]));
  const metadata={rawEntityKey:id,entityId:"1",functionId:id,moduleName:"entry",name:"namespace",role:"method" as const,target:"dynamic" as const,parameterCount:3,definitionSites:[],lexicalAccesses:[],environmentEvents:[]};
  const module={moduleName:"entry",moduleRecordEntityId:"2",imports:[{kind:"namespace" as const,recordIndex:0,localName:"ns",importedName:"*",moduleRequest:"./dependency",resolvedModuleName:null}],exports:[]};
  const legacy=printJavaScriptApplication([{program,ast}],buildRecoveryContextV1(artifactId,[],[metadata],[module]));
  assert.equal(legacy.functions[0]?.status,"unsupported");assert.match(legacy.functions[0]!.reasons.join(";"),/requested-module index 1/);
  const context=buildRecoveryContextV1(artifactId,[],[metadata],[{...module,moduleRequests:["./setup","./dependency"]}]);
  const source=printJavaScriptApplication([{program,ast}],context);assert.equal(source.functions[0]?.status,"emitted");
  const ns={marker:1};const result=runInNewContext(`${source.text}\n__ark_moduleNamespaces.entry={"./dependency":ns};__ark_impl_1(null,null,null,null)`,{ns});
  assert.equal(result,ns);
});

test("rest copies honor SSA frame overrides without padding missing actual arguments", () => {
  const id="m1-rest-frame",block=`${id}:entry`;
  const parameters=Array.from({length:4},(_,i)=>operation(`restP${i}`,block,"Core.Parameter",[],[],i));
  const replacement={...operation("replacement",block,"Literal.Integer",[],[]),immediates:[{index:0,value:"9",bitWidth:32}]};
  const rest={...operation("rest",block,"Dyn.CopyRestArgs",["replacement"],["declaredRest0"]),immediates:[{index:0,value:"0",bitWidth:8}]};
  const returned=operation("restReturn",block,"Control.Return",["rest"],["value"]);
  const fn=functionFixture(id,"rest",[block],[...parameters,replacement,rest,returned],[],parameters.map(p=>p.resultValueIds[0]!));
  const {program,ast}=sourceFixture(fn,planFixture(fn,[]));
  const context=buildRecoveryContextV1(artifactId,[],[{rawEntityKey:id,entityId:"1",functionId:id,moduleName:"entry",name:"rest",role:"method",target:"dynamic",parameterCount:4,definitionSites:[],lexicalAccesses:[],environmentEvents:[]}]);
  const source=printJavaScriptApplication([{program,ast}],context);assert.equal(source.functions[0]?.status,"emitted");
  const restored=runInNewContext(`${source.text}\n__ark_impl_1`);
  assert.deepEqual(Array.from(restored(null,null,null,null,1,2,3)),[9,2,3]);
  assert.deepEqual(Array.from(restored(null,null,null,null)),[]);
  assert.deepEqual(Array.from(restored(null,null,null,null,undefined)),[9]);
});

test("arbitrary array spread emits __ark_arraySpread with iterable semantics", () => {
  const id="m1-arbitrary-spread",block=`${id}:entry`;
  const parameters=Array.from({length:6},(_,i)=>operation(`spreadP${i}`,block,"Core.Parameter",[],[],i));
  const spread=operation("spread",block,"Dyn.ArraySpread",["spreadP3","spreadP4","spreadP5"],["source","destination","index"]);
  const returned=operation("spreadReturn",block,"Control.Return",["spread"],["value"]);
  const fn=functionFixture(id,"spread",[block],[...parameters,spread,returned],[],parameters.map(p=>p.resultValueIds[0]!));
  const {program,ast}=sourceFixture(fn,planFixture(fn,[]));
  const context=buildRecoveryContextV1(artifactId,[],[{rawEntityKey:id,entityId:"1",functionId:id,moduleName:"entry",name:"spread",role:"method",target:"dynamic",parameterCount:6,definitionSites:[],lexicalAccesses:[],environmentEvents:[]}]);
  const source=printJavaScriptApplication([{program,ast}],context);
  assert.equal(source.functions[0]?.status,"emitted");
  assert.match(source.text,/__ark_arraySpread\(/);
  const restored=runInNewContext(`${source.text}\n__ark_functionBodies[${JSON.stringify(id)}]`,{});
  const dest=["a"];
  assert.equal(restored(null,null,null,null,["b","c"],dest,1),3);
  assert.deepEqual(dest,["a","b","c"]);
});

function operation(id: string, blockId: string, kind: string, operands: readonly string[],
                   roles: readonly string[], parameterIndex?: number, conditionCode: number | null = null): SirOperation {
  return { operationId: `op:${id}`, sourceNodeId: `node:${id}`, blockId, order: parameterIndex ?? 0, kind,
    opcode: { isa: "dynamic", value: parameterIndex === undefined ? 1 : -1,
      name: parameterIndex === undefined ? kind : "PARAMETER" }, conditionCode,
    operandValueIds: operands, operandRoles: roles, resultValueIds: [id], immediates: [],
    payload: { status: "none", values: [], unavailableReason: null }, phiOperands: [], semanticStatus: "lowered",
    effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: kind === "Control.Throw",
      maySuspend: false, allocatesIdentity: false, orderBarrier: kind.startsWith("Control.") },
    lowering: { ruleId: "fixture", catalogOpcodeName: kind, catalogSemanticsStatus: "official", reason: "fixture" },
    originSetIds: [origin.originSetId] };
}

function stringOperation(id: string, blockId: string, value: string): SirOperation {
  const base = operation(id, blockId, "Literal.String", [], []);
  return { ...base, payload: { status: "complete", values: [{ kind: "string", rawEntityKey: null,
    displayText: value, evidence: "abckit-getter" }], unavailableReason: null } };
}

function edge(edgeId: string, fromBlockId: string, toBlockId: string, successorIndex: number,
              kind: SirFunction["edges"][number]["kind"],
              evidence: SirFunction["edges"][number]["evidence"] =
                kind === "exception" ? "raw-exception-table" : "sir-explicit"): SirFunction["edges"][number] {
  return { edgeId, fromBlockId, toBlockId, successorIndex, kind,
    evidence };
}

function functionFixture(functionId: string, name: string, blockIds: readonly string[],
                         operations: readonly SirOperation[], edges: SirFunction["edges"],
                         parameterValueIds: readonly string[]): SirFunction {
  const users = new Map<string, string[]>();
  for (const operation of operations) for (const valueId of operation.operandValueIds) {
    const current = users.get(valueId) ?? []; current.push(operation.operationId); users.set(valueId, current);
  }
  return { functionId, graphRevision: 1, rawFunctionEntityKey: functionId, moduleName: "entry", name,
    role: "method", target: "dynamic", importStatus: "complete", semantics: "complete",
    entryBlockId: blockIds[0]!, endBlockId: blockIds.at(-1)!, parameterValueIds,
    blocks: blockIds.map((blockId, rpoIndex) => ({ blockId, rpoIndex, immediateDominatorBlockId: null,
      flags: { start: rpoIndex === 0, end: rpoIndex === blockIds.length - 1, loopHead: false,
        loopPreheader: false, tryBegin: edges.some((item) => item.fromBlockId === blockId && item.kind === "exception"),
        tryBody: edges.some((item) => item.fromBlockId === blockId && item.kind === "exception"), tryEnd: false,
        catchBegin: edges.some((item) => item.toBlockId === blockId && item.kind === "exception"),
        catchBody: edges.some((item) => item.toBlockId === blockId && item.kind === "exception") },
      predecessorEdgeIds: edges.filter((item) => item.toBlockId === blockId).map((item) => item.edgeId),
      successorEdgeIds: edges.filter((item) => item.fromBlockId === blockId)
        .sort((a, b) => a.successorIndex - b.successorIndex).map((item) => item.edgeId),
      operationIds: operations.filter((item) => item.blockId === blockId).map((item) => item.operationId) })),
    edges, operations, values: operations.map((item) => ({ valueId: item.resultValueIds[0]!,
      sourceNodeId: item.sourceNodeId, typeId: 0, definingOperationId: item.operationId,
      userOperationIds: users.get(item.resultValueIds[0]!) ?? [] })) };
}

function planFixture(fn: SirFunction,
                     transfers: readonly { readonly edgeId: string; readonly kind: AstFunctionPlan["transfers"][number]["kind"] }[],
                     bindings: AstFunctionPlan["bindings"] = [],
                     unresolvedPhiOperands: AstFunctionPlan["unresolvedPhiOperands"] = []): AstFunctionPlan {
  const blockNodes = fn.blocks.map((block) => ({ nodeId: `${block.blockId}:ast-block`, blockId: block.blockId,
    operationNodeIds: block.operationIds.map((id) => `${id}:ast-operation`), outgoingTransferIds: block.successorEdgeIds }));
  return { functionId: fn.functionId, graphRevision: 1, sourceOperationCount: fn.operations.length,
    functionScopeId: "scope", rootItems: [{ kind: "region", id: "fallback" }],
    rootNodeIds: ["fallback:ast-region"], scopes: [{ scopeId: "scope", kind: "function", parentScopeId: null,
      regionId: null, declarationBindingIds: bindings.map((item) => item.bindingId) }], bindings, blockNodes,
    regionNodes: [{ nodeId: "fallback:ast-region", regionId: "fallback", kind: "fallback", status: "degraded",
      childNodeIds: blockNodes.map((item) => item.nodeId), headerBlockNodeId: blockNodes[0]?.nodeId ?? null,
      joinBlockId: null, arms: [], reason: "fixture requires dispatcher" }],
    operationNodes: fn.operations.map((item) => ({ nodeId: `${item.operationId}:ast-operation`,
      operationId: item.operationId, kind: item.kind, semanticStatus: "lowered", operands: [],
      results: item.resultValueIds.map((valueId) => ({ valueId,
        representation: bindings.some((binding) => binding.valueId === valueId) ? "binding" as const : "inline" as const,
        bindingId: bindings.find((binding) => binding.valueId === valueId)?.bindingId ?? null })),
      originSetIds: item.originSetIds })),
    transfers: transfers.map((item) => { const source = fn.edges.find((edge) => edge.edgeId === item.edgeId)!;
      return { edgeId: item.edgeId, fromBlockId: source.fromBlockId, toBlockId: source.toBlockId,
        kind: item.kind, regionId: "fallback", evidence: "insufficient-evidence" as const }; }),
    edgeCopies: fn.edges.map((item) => ({ edgeId: item.edgeId, placement: "none", syntheticBlockId: null,
      parallelCopies: [], sequentialMoves: [] })), unresolvedPhiOperands };
}

function sourceFixture(fn: SirFunction, plan: AstFunctionPlan): { program: SirProgramV1; ast: SirAstV1 } {
  const program = { schemaVersion: 1, kind: "sir-program", canonicalization: "canonical-json-v1", sirId,
    artifactId, sourceKind: "raw-bytecode-cfg", sourceGraphSnapshotId: null,
    sourceBytecodeCfgSnapshotId: "cfg", sourceRawSnapshotId: "raw", importedGraphId: "graph",
    profileId: "fixture", status: "complete", semantics: "complete", functions: [fn], originSets: [origin],
    coverage: { functions: 1, completeFunctions: 1, partialFunctions: 0, blocks: fn.blocks.length,
      edges: fn.edges.length, operations: fn.operations.length, values: fn.values.length, exactOrigins: 1,
      boundPhiOperands: fn.operations.reduce((count, item) => count + item.phiOperands.length, 0),
      totalPhiOperands: fn.operations.reduce((count, item) => count + item.phiOperands.length, 0),
      loweredOperations: fn.operations.length, opaqueOperations: 0, unloweredOperations: 0 } } as SirProgramV1;
  const ast = { schemaVersion: 1, kind: "sir-ast", canonicalization: "canonical-json-v1", astId: "ast", sirId,
    analysisId: "analysis", scheduleId: "schedule", structureId: "structure", sirStatus: "complete",
    sirSemantics: "complete", functions: [plan], coverage: { functions: 1, blocks: fn.blocks.length, regions: 1,
      sourceOperations: fn.operations.length, operationNodes: fn.operations.length, bindings: plan.bindings.length,
      phiBindings: plan.bindings.filter((item) => item.kind === "phi").length, edgeCopyPlans: fn.edges.length,
      parallelCopies: 0, criticalEdgeBlocks: 0, scratchBindings: 0,
      unresolvedPhiOperands: plan.unresolvedPhiOperands.length, degradedRegions: 1,
      unclassifiedTransfers: plan.transfers.filter((item) => item.kind === "unclassified").length } } as SirAstV1;
  return { program, ast };
}

function makeOrigin(): SirOriginSet {
  const unsigned = { artifactId, functionEntityKey: "fixture", instructionEntityKeys: ["instruction"],
    pcRanges: [{ startPc: "0", endPcExclusive: "1" }], precision: "instruction_exact" as const,
    pass: "import-graph-v1" as const, parentOriginSetIds: [] as readonly string[], transform: "lowered" as const,
    reason: "fixture" };
  return { ...unsigned, originSetId: canonicalHash(unsigned) };
}

test('irreducible SCC uses a numeric local dispatcher without swallowing prefix/tail or origin mappings', () => {
  const id = 'local-irreducible', blocks = ['entry', 'choose', 'left', 'right', 'tail'].map(name => `${id}:${name}`);
  const [entry, choose, left, right, tail] = blocks as [string, string, string, string, string];
  const parameters = [0, 1, 2, 3].map(i => operation(`localP${i}`, entry, 'Core.Parameter', [], [], i));
  const operations = [...parameters, operation('localEntry', entry, 'Control.Jump', [], [])];
  for (const [i, block] of [choose, left, right].entries()) {
    operations.push(operation(`localCall${i}`, block, 'Dyn.Callarg0', ['localP3'], ['callee']),
      operation(`localTruth${i}`, block, 'Dyn.IsTrue', [`localCall${i}`], ['input']),
      operation(`localIf${i}`, block, 'Control.If', [`localTruth${i}`], ['condition'], undefined, 2));
  }
  operations.push(stringOperation('localDone', tail, 'done'), operation('localReturn', tail, 'Control.Return', ['localDone'], ['value']));
  const edges = [edge('localBegin', entry, choose, 0, 'unknown'), edge('localChooseLeft', choose, left, 0, 'true'),
    edge('localChooseRight', choose, right, 1, 'false'), edge('localLeftRight', left, right, 0, 'true'),
    edge('localLeftTail', left, tail, 1, 'false'), edge('localRightLeft', right, left, 0, 'true'), edge('localRightTail', right, tail, 1, 'false')];
  const fn = functionFixture(id, 'localCycle', blocks, operations, edges, parameters.map(p => p.resultValueIds[0]!));
  const plan = planFixture(fn, edges.map(e => ({edgeId:e.edgeId,kind:'unclassified' as const})),
    [0,1,2].map(i=>({bindingId:`call${i}`,name:`tmp${i}`,valueId:`localCall${i}`,kind:'temporary' as const,declarationScopeId:'scope'})));
  const {program,ast}=sourceFixture(fn,plan),source=printJavaScriptSource(program,ast);
  assert.equal(source.functions[0]?.status,'emitted',source.functions[0]?.reasons.join('; '));
  assert.deepEqual(validateJavaScriptSource(source,program,ast),[]);
  assert.match(source.text,/__ark_regionState_/);assert.doesNotMatch(source.text,/__ark_dispatchState|case "local-irreducible/);
  const restored=runInNewContext(source.text+'\nlocalCycle');
  for(const choices of [[true,true,false],[false,true,false],[true,false]]){
    const pending=[...choices];let calls=0;
    assert.equal(restored(()=>{calls++;assert.ok(pending.length);return pending.shift();}),'done');assert.equal(calls,choices.length);
  }
});

test('lowers and prints ISIN and INSTANCEOF with the right operand order for both Raw CFG and AbcKit graph inputs', () => {
  const catalog = {
    schemaVersion: 1, kind: 'bytecode-semantics-catalog', profileId: 'fixture', isa: 'dynamic', isaVersion: '24.0.0.0',
    source: { authority: 'OpenHarmony', path: 'fixture', sha256: `sha256:${'f'.repeat(64)}` }, instructions: [],
  } as const;
  const compileAndRun = (sourceKind: 'raw-bytecode-cfg' | 'abckit-graph', opcodeName: 'ISIN' | 'INSTANCEOF', fnName: string) => {
    const fnId = `fn:${sourceKind}:${opcodeName}`;
    const blockId = `${fnId}:bb:0`;
    const originUnsigned = {
      artifactId, functionEntityKey: fnId, instructionEntityKeys: [`${fnId}:inst:0`],
      pcRanges: [{ startPc: '0', endPcExclusive: '1' }], precision: 'instruction_exact' as const,
      pass: sourceKind === 'raw-bytecode-cfg' ? 'import-raw-cfg-v1' as const : 'import-graph-v1' as const,
      parentOriginSetIds: [] as readonly string[], transform: 'lowered' as const, reason: 'fixture',
    };
    const fnOrigin: SirOriginSet = { ...originUnsigned, originSetId: canonicalHash(originUnsigned) };
    const baseNode = { conditionCode: null, typeId: -1, immediates: [], phiInputs: [], originSetId: fnOrigin.originSetId };
    const p0 = `${fnId}:p0`, p1 = `${fnId}:p1`, p2 = `${fnId}:p2`, arg0 = `${fnId}:arg0`, arg1 = `${fnId}:arg1`;
    const prop = `${fnId}:prop`, rel = `${fnId}:rel`, ret = `${fnId}:ret`;
    const leftId = opcodeName === 'ISIN' ? prop : arg0;
    const rightId = opcodeName === 'ISIN' ? arg0 : arg1;
    const inputNodeIds = sourceKind === 'raw-bytecode-cfg' ? [leftId, rightId] : [rightId, leftId];
    const params = opcodeName === 'ISIN' ? [p0, p1, p2, arg0] : [p0, p1, p2, arg0, arg1];
    const paramNodes = params.map((nodeId, index) => ({
      ...baseNode, nodeId, backendId: -1 - index,
      opcode: { isa: 'dynamic' as const, value: -1, name: 'PARAMETER' },
      inputNodeIds: [], userNodeIds: nodeId === leftId || nodeId === rightId ? [rel] : [],
      payload: { status: 'none' as const, values: [], unavailableReason: null },
    }));
    const propNodes = opcodeName === 'ISIN' ? [{
      ...baseNode, nodeId: prop, backendId: 1,
      opcode: { isa: 'dynamic' as const, value: 62, name: 'LOADSTRING' },
      inputNodeIds: [], userNodeIds: [rel],
      payload: { status: 'complete' as const, values: [{ kind: 'string' as const, rawEntityKey: null,
        displayText: 'finalizeConstruction', evidence: 'raw-operand' as const }], unavailableReason: null },
    }] : [];
    const relNode = {
      ...baseNode, nodeId: rel, backendId: 2,
      opcode: { isa: 'dynamic' as const, value: opcodeName === 'ISIN' ? 37 : 38, name: opcodeName },
      inputNodeIds, userNodeIds: [ret],
      payload: { status: 'none' as const, values: [], unavailableReason: null },
    };
    const retNode = {
      ...baseNode, nodeId: ret, backendId: 3,
      opcode: { isa: 'dynamic' as const, value: 100, name: 'RETURN' },
      inputNodeIds: [rel], userNodeIds: [],
      payload: { status: 'none' as const, values: [], unavailableReason: null },
    };
    const nodes = [...paramNodes, ...propNodes, relNode, retNode];
    const unsigned = {
      schemaVersion: 1 as const, kind: 'imported-graph' as const, canonicalization: 'canonical-json-v1' as const,
      artifactId, sourceKind,
      sourceGraphSnapshotId: sourceKind === 'abckit-graph' ? `sha256:${'b'.repeat(64)}` : null,
      sourceBytecodeCfgSnapshotId: sourceKind === 'raw-bytecode-cfg' ? `sha256:${'c'.repeat(64)}` : null,
      sourceRawSnapshotId: `sha256:${'d'.repeat(64)}`, profileId: 'fixture', status: 'complete' as const,
      functions: [{
        functionId: fnId, rawFunctionEntityKey: fnId, moduleName: 'pages/Index', name: fnName,
        role: 'top-level' as const, target: 'dynamic' as const, importStatus: 'complete' as const,
        entryBlockId: blockId, endBlockId: blockId, parameterNodeIds: params,
        blocks: [{
          blockId, backendId: 0, rpoIndex: 0, immediateDominatorBlockId: null,
          flags: { start: true, end: true, loopHead: false, loopPreheader: false,
            tryBegin: false, tryBody: false, tryEnd: false, catchBegin: false, catchBody: false },
          predecessorEdgeIds: [], successorEdgeIds: [], nodeIds: nodes.map(node => node.nodeId),
        }],
        edges: [], nodes,
      }],
      originSets: [fnOrigin],
    };
    const imported = { ...unsigned, importedGraphId: canonicalHash(unsigned) } as ImportedGraphV1;
    const lowered = lowerSir(buildSir(imported), catalog);
    const analysis = analyzeSir(lowered);
    const schedule = scheduleSir(lowered, analysis);
    const structure = structureSir(lowered, analysis, schedule);
    const ast = buildSirAst(lowered, analysis, schedule, structure);
    const source = printJavaScriptSource(lowered, ast);
    assert.equal(source.functions[0]?.status, 'emitted', source.functions[0]?.reasons.join('; '));
    assert.deepEqual(validateJavaScriptSource(source, lowered, ast), []);
    return { text: source.text, fn: runInNewContext(`${source.text}\n${fnName}`) };
  };

  for (const sourceKind of ['raw-bytecode-cfg', 'abckit-graph'] as const) {
    const hasProp = compileAndRun(sourceKind, 'ISIN', 'hasFinalizeConstruction');
    assert.match(hasProp.text, /"finalizeConstruction"\s+in\s+arg0/);
    assert.doesNotMatch(hasProp.text, /arg0\s+in\s+"finalizeConstruction"/);
    assert.equal(hasProp.fn({ finalizeConstruction() {} }), true);
    assert.equal(hasProp.fn({}), false);

    const isInst = compileAndRun(sourceKind, 'INSTANCEOF', 'isInstanceOf');
    assert.match(isInst.text, /arg0\s+instanceof\s+arg1/);
    assert.doesNotMatch(isInst.text, /arg1\s+instanceof\s+arg0/);
    assert.equal(isInst.fn(new Date(), Date), true);
    assert.equal(isInst.fn({}, Date), false);
  }
});
