import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {readableMetrics} from './lib/readable-metrics.mjs';
import ts from 'typescript';
const [directory='reports/recovery-d6',heldout='reports/recovery-d6-heldout',output='benchmarks/baselines/2026-11-13-recovery-d6.json']=process.argv.slice(2);
const json=async p=>JSON.parse(await readFile(p,'utf8')),hash=x=>createHash('sha256').update(x).digest('hex');
const inherited=await json(join(directory,'inherited-d5.json'));assert.equal(inherited.semanticSignoff,'complete');
const panel=await json('reports/recovery-d6-panel.json'),extra=await json('reports/recovery-d6-heldout-panel.json');
const manifestPath='benchmarks/panels/recovery-d6-heldout.json',manifest=await json(manifestPath);
assert.equal(extra.manifest.sha256,hash(await readFile(manifestPath)));assert.equal(extra.scope.functions,21);
const tests=await readFile('reports/recovery-d6-application.tap','utf8');assert.match(tests,/^# fail 0$/m);assert.match(tests,/^# skipped 0$/m);
const legacyPaths=['packages/source/src/readable-transforms.ts','packages/source/src/readable-analysis.ts'];
const sources=await Promise.all(legacyPaths.map(p=>readFile(p,'utf8')));assert.ok(sources.every(s=>!s.includes('equalBranchCopies')));
assert.ok(!sources[0].includes('const replacements = new Map<ts.Identifier'));
const moduleSource=await readFile('packages/source/src/readable-module.ts','utf8');assert.ok(moduleSource.includes('if (!moduleDeclarationSlots) for'));
const productionPaths=[...new Set([...Object.keys(inherited.implementation),
 'packages/source/src/readable-module.ts','packages/source/src/source-unit-catalog.ts',
 'packages/application/src/headless-application-service.ts','packages/application/src/readable-unit-generation.ts',
 'packages/application/test/recovery-d6.test.ts','scripts/verify-recovery-d6.mjs',manifestPath])].sort();
const implementation=Object.fromEntries(await Promise.all(productionPaths.map(async p=>[p,hash(await readFile(p))])));
const sourceFingerprint='sha256:'+hash(JSON.stringify(implementation));
const perFunction=[],modules=[];
for(const [p,dir,kind]of[[panel,directory,'fixed'],[extra,heldout,'heldout']])for(const record of p.records){
 const input=await json(join(dir,record.label+'.input.json')),trace=await json(join(dir,record.label+'.trace.json'));
 assert.equal(input.readable.generation.fallbackReason,null);assert.equal(input.readable.readableSource.organization.scopeHelperInference,false);
 assert.equal(input.readable.readableSource.metrics.optimizationBudgetHits,0);
 const target=kind==='heldout'?manifest.records.find(r=>r.label===record.label):null;
 if(target)assert.deepEqual(input.readable.functions.map(f=>f.functionId).sort(),target.expectedFunctions);
 const sourceTree=ts.createSourceFile('unit.js',input.readable.text,ts.ScriptTarget.Latest,true,ts.ScriptKind.JS);
 const functionNodes=new Map();const index=node=>{if(ts.isFunctionLike(node)&&node.body)functionNodes.set(node.getStart(sourceTree),node);ts.forEachChild(node,index);};index(sourceTree);
 const rows=input.readable.functions.map(fn=>{
  assert.equal(fn.status,'emitted');assert.ok(fn.functionSpan);
  const text=input.readable.text.slice(fn.functionSpan.start.offset,fn.functionSpan.end.offset),low=input.low.functions.find(f=>f.functionId===fn.functionId);
  const lowText=low?.functionSpan?input.low.text.slice(low.functionSpan.start.offset,low.functionSpan.end.offset):'';
  const t=trace.functions.find(t=>t.fn.functionId===fn.functionId);
  const helperCounts={},tree=functionNodes.get(fn.functionSpan.start.offset);assert.ok(tree,'Exact production function AST missing: '+fn.functionId);
  let expandedModuleReads=0,expandedImportChecks=0;
  const walk=node=>{if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text.startsWith('__ark_')){
    helperCounts[node.expression.text]=(helperCounts[node.expression.text]??0)+1;
    if(node.expression.text==='__ark_readImport'){expandedModuleReads++;if(node.arguments.length===3)expandedImportChecks++;}
   }ts.forEachChild(node,walk);};walk(tree);
  const row={label:record.label,scope:kind,functionEntityKey:fn.functionId,displayName:fn.displayName,status:fn.status,
   originalOperations:t.fn.operations.length,representedOperations:fn.representedOperationIds.length,
   controlFlow:fn.controlFlow,low:readableMetrics(lowText),readable:readableMetrics(text),helperCounts,
   expandedImports:{moduleReads:expandedModuleReads,definedChecks:expandedImportChecks},
   originalImportEvents:input.readable.readableSource.importEvents.filter(event=>event.functionId===fn.functionId),
   replaced:{bindingReads:t.reads.length,bindingWrites:t.writes.length},
   retainedReasons:[...new Set([...(fn.controlFlow?.rejected??[]),...trace.diagnostics.filter(d=>d.functionId===fn.functionId).map(d=>d.code)])]};
  perFunction.push(row);return row;
 });
 const totals={resolvedReads:input.readable.generation.resolvedReads,resolvedGuards:input.readable.generation.resolvedGuards,
  regionFunctions:rows.filter(r=>r.controlFlow.strategy==='region-reduction').length,
  localDispatchers:rows.reduce((n,r)=>n+r.controlFlow.localDispatchers,0),wholeDispatchers:rows.filter(r=>r.controlFlow.strategy==='dispatcher').length};
 modules.push({label:record.label,scope:kind,moduleName:record.moduleName,artifactId:record.artifactId,
  functions:rows.length,sourceHash:hash(input.readable.text),lowHash:hash(input.low.text),totals});
}
assert.equal(perFunction.length,169);assert.ok(modules.filter(r=>r.totals.resolvedReads>0&&r.totals.regionFunctions>0).length>=3);
const noSpecializations=['packages/recover/src/unit-creation-plan.ts','packages/source/src/readable-flow.ts','packages/source/src/readable-values.ts','packages/source/src/readable-copies.ts','packages/source/src/readable-tails.ts'];
for(const path of noSpecializations){const source=await readFile(path,'utf8');assert.doesNotMatch(source,/AccountPluginManager|MainAbility|FileManager|wallet|browser-lazy-wrapper|b836d35507f3/);}
const compatibility=[
 {rule:'creation/scope ownership',active:'planUnitCreations + DirectReadableInput',retired:'Direct path bypasses ReadableScopePlan and helper-identity module joins.',retained:'Explicit legacy engine, missing/invalid direct placement or old string inputs only; reasons surfaced in generation.fallbackReason.',exit:'Remove after old-string/unsupported-creation consumers migrate; not after a calendar deadline.'},
 {rule:'control-flow structuring',active:'planRegionWorkgraph for semantic readable output',retired:'Normal/protected/acyclic/natural-loop sequential planners cannot run when regionRecovery=true.',retained:'Low-level compatibility output only; byte-identical to D0/D23. Unknown subregions keep local state machines.',exit:'Retire low-level planners only with a separate PC/semantics equivalence change.'},
 {rule:'post-structure expression/copies',active:'Revision queue with reaching definitions, effect facts and one-use inlining',retired:'equalBranchCopies, normalizer alias map/inliner and duplicate dead-producer removal deleted.',retained:'Condition/call rendering, declaration cleanup and AST finally compatibility for functions without a native finally reduction.',exit:'Retire remaining finally compatibility after those unknown protocol shapes are structurally covered.'},
];
const report={schemaVersion:1,kind:'recovery-d6-verification',sourceFingerprint,implementation,selection:{path:manifestPath,sha256:hash(await readFile(manifestPath)),rule:manifest.selectionRule},
 semanticSignoff:'complete',inherited:{path:join(directory,'inherited-d5.json'),sha256:hash(await readFile(join(directory,'inherited-d5.json')))},
 controlled:{fixtures:2,compiler:'Official SDK release/debug',passed:true,skipped:0,testOutputHash:hash(tests),scopes:['async mutable closures','independent activations','class getter','iterator close through finally','method receiver and argument order','optional factory and nullish values']},
 scope:{fixedModules:7,fixedFunctions:148,heldoutModules:3,heldoutFunctions:21,applications:3,fullApplicationAnalysis:false,realApplicationBusinessCodeExecuted:false},
 modules,perFunction,compatibility,
 reviewedDifference:{necessarySnapshots:5,previousD5:4,explanation:'One captured argument remains fixed before observable prefixes; owned counterexample verifies the boundary. Frozen 32 recoverable identities remain eliminated.'},
 limitations:['Held-out modules come from the same three ABCs; no claim of a fourth application or universal opcode/protocol coverage.',
 'Each function is emitted but may retain protocol helpers/local dispatchers. Helper counts include nested functions, so totals are not disjoint.',
 'Named import reads are expanded to logical module reads and checks, never counted as eliminated reads.',
 'No official Ark VM execution; owned original source/low/readable traces and original register evidence from D4 are the semantic witnesses.']};
await writeFile(output,JSON.stringify(report,null,2)+'\n');
const evidencePath=join(directory,'stage-evidence.json'),evidence=await json(evidencePath);
evidence.records=evidence.records.filter(r=>r.targetId!=='generality.held-out');
evidence.records.push({targetId:'generality.held-out',passed:true,sourceFingerprint,reportPath:output,
 observations:['Preselected three records / 21 functions: all emitted with direct creation consumption and no fallback or budget exhaustion.',
 'Owned independent release/debug combinations match original/low/readable events.', 'Three production chains have explicit retirement/compatibility boundaries; 169 per-function rows retain unknown reasons.']});
await writeFile(evidencePath,JSON.stringify(evidence,null,2)+'\n');console.log(JSON.stringify({functions:perFunction.length,modules:modules.map(m=>({label:m.label,...m.totals})),output}));
